/**
 * Testnet without a network, for the test that plays the demo's second act as
 * the command does. It answers what `scripts/outage.ts`, the reconciler
 * service and the shop's set-up ask of a chain, about one vault, which is a
 * `SimLedger`. Events and entries come in the RPC's own form, so everything
 * above `Chain` is the real code: the vault's client, the event reader, the
 * service with its passes and its recorder, the audit.
 *
 * It is a simulation: no transaction is made, signed or checked, and the
 * hashes are made up.
 */
import { Address, nativeToScVal, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";

import { type Invoice, parseSettlement, PUBLISHED_WASM_HASH, type RawEvent, type Receipt, type Source, type Transfer } from "../../sdk/src/index.ts";
import { type Say, Testnet } from "../../../scripts/testnet.ts";
import { SimLedger } from "../src/sim.ts";

export const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const LEDGERS_PER_DAY = 17_280;
/** What friendbot gives, in stroops. */
const FUNDED = 100_000_000_000n;

/** An event as the RPC gives one. */
interface Served {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  contractId: { contractId: () => string };
  topic: xdr.ScVal[];
  value: xdr.ScVal;
}

const i128 = ["symbol", "i128"];
const u64 = ["symbol", "u64"];
/** How the fields of the events' data travel. */
const FIELDS = { amount: i128, held: i128, net: i128, fee: i128, toid: u64, to_muxed_id: u64, event: ["symbol", "u32"], payout: ["symbol", "address"] };
const mapOf = (data: Record<string, unknown>) =>
  nativeToScVal(data, { type: Object.fromEntries(Object.entries(FIELDS).filter(([key]) => key in data)) } as Parameters<typeof nativeToScVal>[1]);

/** One call of the vault is one ledger here, and the ledger stands for the transaction of all that the call emitted. */
export const hashOf = (ledger: number) => ledger.toString(16).padStart(64, "0");

/** The invoice number that an address of the vault's carries, read out of the address as a ledger would. */
export const muxIdOf = (address: string) => Buffer.from(StrKey.decodeMuxedContract(address)).readBigUInt64BE(32);

export class SimulatedTestnet extends Testnet {
  private readonly ledger = new SimLedger(VAULT, Date.now);
  private roles = { owner: "", payout: "", reconciler: "", feeRecipient: "", feeBps: 0 };
  private invoicer: string | null = null;
  /**
   * `SimLedger` settles a transfer in the call that makes it, and here that is
   * the service's to do. So what comes after the transfer is there and is not
   * shown until the service has reported it: nothing past `tip`, and the
   * invoice as it was before.
   */
  private unsettled: { tip: number; id: bigint; invoice: Invoice | null; transfer: Transfer } | null = null;
  /** The secret keys that something was signed with, for a test to look for where they do not belong. */
  readonly secrets = new Set<string>();

  /**
   * `before` hears of each thing that is asked for: a contract's function by its
   * name, `deploy`, `extend`, `fund`, `trustline`, and `events` when it is the
   * act that looks for an invoice's. It can hold the answer back, or throw.
   */
  constructor(
    say: Say,
    private readonly before: (what: string) => void | Promise<void> = () => undefined,
  ) {
    super(say, { request: 1, step: 1000 });
    Object.assign(this.server, {
      getHealth: async () => ({ status: "healthy", oldestLedger: 1, latestLedger: this.tip, ledgerRetentionWindow: 120_960 }),
      getLatestLedger: async () => ({ sequence: this.tip, closeTime: String(Math.floor(Date.now() / 1000)) }),
      getEvents: (ask: Parameters<SimulatedTestnet["eventsFor"]>[0]) => this.eventsFor(ask),
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
        latestLedger: this.tip,
        entries: keys.map((key) => ({ key, val: SimulatedTestnet.entry(key), liveUntilLedgerSeq: this.tip + 10 * LEDGERS_PER_DAY })),
      }),
    });
  }

  /** The newest ledger there is to see. */
  private get tip(): number {
    return this.unsettled?.tip ?? this.ledger.scan(0).latestLedger;
  }

  /** The vault's own events so far. */
  private own(): RawEvent[] {
    return this.ledger.all().filter((event) => event.ledger <= this.tip);
  }

  private invoiceOf(id: bigint): Invoice | null {
    return this.unsettled?.id === id ? this.unsettled.invoice : this.ledger.read(id);
  }

  /** The transaction in which the service has settled the payment, or null while it has not. */
  get settledIn(): string | null {
    const paid = this.own().find((event) => event.topics[0] === "invoice_paid");
    return paid === undefined ? null : hashOf(paid.ledger);
  }

  private static entry(key: xdr.LedgerKey): unknown {
    if (key.type === "configSetting") return { type: "configSetting", configSetting: { type: "configSettingStateArchival", stateArchivalSettings: { maxEntryTtl: 180 * LEDGERS_PER_DAY } } };
    const executable = { type: "contractExecutableWasm", wasmHash: xdr.Hash.fromXDR(Buffer.from(PUBLISHED_WASM_HASH, "hex")) };
    return { type: "contractData", contractData: { val: { type: "scvContractInstance", instance: { executable } } } };
  }

  private async eventsFor(ask: { filters: { contractIds?: string[]; topics?: string[][] }[]; startLedger: number; endLedger: number }) {
    const [filter = {}] = ask.filters;
    // The act asks about one invoice. The service and the audit ask for all there is.
    if (filter.contractIds !== undefined && filter.topics !== undefined) await this.before("events");
    const at = ({ ledger, ledgerClosedAt = new Date().toISOString() }: { ledger: number; ledgerClosedAt?: string }) => ({ ledger, ledgerClosedAt, txHash: hashOf(ledger) });
    const own = this.own().map((event): Served => {
      const data = event.data as Record<string, unknown>;
      return {
        ...{ id: event.id, ...at(event) },
        contractId: { contractId: () => VAULT },
        topic: [xdr.ScVal.scvSymbol(String(event.topics[0])), nativeToScVal(event.topics[1], { type: "u64" })],
        value: mapOf("payout" in data ? { ...data, payout: this.roles.payout } : data),
      };
    });
    const transfers = this.ledger.incoming().map(
      (one): Served => ({
        ...{ id: `${one.position.toid}-${one.position.event}`, ...at(one) },
        contractId: { contractId: () => one.token },
        topic: [xdr.ScVal.scvSymbol("transfer"), new Address(one.from).toScVal(), new Address(VAULT).toScVal()],
        value: mapOf({ amount: one.amount, ...(one.muxId === null ? {} : { to_muxed_id: one.muxId }) }),
      }),
    );
    const matches = ({ contractId, topic }: Served) =>
      (filter.contractIds?.includes(contractId.contractId()) ?? true) &&
      (filter.topics?.some((wanted) => wanted.every((segment, n) => ["*", "**"].includes(segment) || segment === topic[n]?.toXDR("base64"))) ?? true);
    const events = [...own, ...transfers].filter((event) => event.ledger >= ask.startLedger && event.ledger < ask.endLedger && matches(event));
    return { events, latestLedger: this.tip, cursor: "end" };
  }

  override async fund(): Promise<void> {
    await this.before("fund");
  }

  override async trustline() {
    await this.before("trustline");
    return { balance: 0n, limit: 1n };
  }

  override async price(): Promise<bigint> {
    return 1n;
  }

  override async submitClassic(source: Source): Promise<Receipt> {
    return this.receipt(source);
  }

  private receipt(source: Source, returnValue?: xdr.ScVal): Receipt {
    if ("secret" in source) this.secrets.add(source.secret());
    return { hash: hashOf(this.tip), ledger: this.tip, returnValue };
  }

  override async submit(source: Source, { body }: xdr.Operation): Promise<Receipt> {
    if (body.type === "extendFootprintTtl") {
      await this.before("extend");
      return this.receipt(source);
    }
    const called = body.type === "invokeHostFunction" ? body.value.hostFunction : null;
    if (called?.type === "hostFunctionTypeCreateContractV2") {
      await this.before("deploy");
      const [owner, payout, reconciler, feeRecipient, feeBps] = called.value.constructorArgs.map((arg) => scValToNative(arg)) as [string, string, string, string, number];
      this.roles = { owner, payout, reconciler, feeRecipient, feeBps };
      return this.receipt(source, new Address(VAULT).toScVal());
    }
    if (called?.type !== "hostFunctionTypeInvokeContract") throw new Error(`the simulation was sent ${called?.type ?? body.type}`);
    const { contractAddress, functionName } = called.value;
    const args = called.value.args.map((arg) => scValToNative(arg) as unknown);
    await this.before(String(functionName));
    switch (String(functionName)) {
      case "set_invoicer":
        this.invoicer = args[0] as string;
        return this.receipt(source);
      case "issue_invoice": {
        const { invoiceId } = this.ledger.issue({ asset: args[0] as string, amount: args[1] as bigint, metaHash: Buffer.from(args[3] as Uint8Array) });
        return this.receipt(source, nativeToScVal(invoiceId, { type: "u64" }));
      }
      case "transfer": {
        const id = muxIdOf(args[1] as string);
        const invoice = this.ledger.read(id);
        this.ledger.pay(id, args[2] as bigint, Address.fromScAddress(contractAddress).toString());
        const transfer = this.ledger.incoming().at(-1) as Transfer;
        this.unsettled = { tip: transfer.ledger, id, invoice, transfer };
        return this.receipt(source);
      }
      case "settle": {
        const [reported, id, amount] = args as [{ toid: bigint; event: number }, bigint, bigint];
        const { transfer } = this.unsettled ?? {};
        if (transfer === undefined || reported.toid !== transfer.position.toid || id !== transfer.muxId || amount !== transfer.amount) throw new Error("the service reports a payment there was not");
        this.unsettled = null;
        return this.receipt(source, nativeToScVal(["Paid"]));
      }
      default:
        throw new Error(`the simulation was asked to run ${String(functionName)}`);
    }
  }

  override async readAt(contractId: string, method: string, ...args: xdr.ScVal[]): Promise<{ value: xdr.ScVal; ledger: number }> {
    await this.before(method);
    const answer = (): xdr.ScVal => {
      const { owner, payout, reconciler, feeRecipient, feeBps } = this.roles;
      switch (method) {
        case "config":
          return nativeToScVal({ owner, payout, reconciler, fee_recipient: feeRecipient, fee_bps: feeBps });
        case "invoicer":
          return nativeToScVal(this.invoicer);
        case "cursor": {
          const last = this.own().map(parseSettlement).filter((one) => one !== null).at(-1);
          return last === undefined ? nativeToScVal(null) : mapOf({ ...last.reported });
        }
        case "next_invoice_id":
          return nativeToScVal(BigInt(this.own().filter((event) => event.topics[0] === "invoice_created").length + 1), { type: "u64" });
        case "get_invoice": {
          const invoice = this.invoiceOf(scValToNative(args[0] as xdr.ScVal) as bigint);
          if (invoice === null) throw new Error("no such invoice");
          const { asset, amount, received, refunded, paidOut, expiresAt, metaHash, status } = invoice;
          return nativeToScVal({ asset, amount, received, refunded, paid_out: paidOut, expires_at: expiresAt, meta_hash: metaHash, status: [status] });
        }
        // Whatever came in has gone out by the time anybody asks.
        case "allocated":
        case "unallocated":
          return nativeToScVal(0n, { type: "i128" });
        case "balance": {
          const holder = String(scValToNative(args[0] as xdr.ScVal));
          const net = this.own().map(({ topics, data }) => (topics[0] === "invoice_paid" ? (data as { net: bigint }).net : 0n));
          return nativeToScVal(FUNDED + (holder === payout ? net.reduce((sum, one) => sum + one, 0n) : 0n), { type: "i128" });
        }
        default:
          throw new Error(`the simulation was asked for ${method} of ${contractId}`);
      }
    };
    return { value: answer(), ledger: this.tip };
  }
}
