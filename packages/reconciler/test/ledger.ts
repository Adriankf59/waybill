/**
 * A vault and its tokens on a ledger in memory, as the reconciler, the audit
 * and the dashboard see one: through `Vault` and the RPC's events. It keeps
 * the rules of `contracts/invoice_vault/src/lib.rs`, in their order, and emits
 * the same events.
 *
 * Every call closes a ledger of its own, five seconds after the last. A test
 * can also make the RPC forget old ledgers, or have a node answer that is
 * behind the others.
 */
import { Address, nativeToScVal, Networks, StrKey, xdr } from "@stellar/stellar-sdk";

import { comparePositions, ContractError, held, ledgerOf, parseEventId, positionKey, type Invoice, type Position, type Vault } from "../../sdk/src/index.ts";

export const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
/** Someone who pays, or is paid: a real address, a different one for each number. */
export const someone = (n: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));

const [OWNER, PAYOUT, FEE] = [201, 202, 203].map(someone) as [string, string, string];
const CLOSE_SECONDS = 5;

const symbol = (name: string) => xdr.ScVal.scvSymbol(name);
const address = (value: string) => new Address(value).toScVal();
const u64 = (value: bigint) => nativeToScVal(value, { type: "u64" });
const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
/** Struct fields travel as a map sorted by name. */
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: symbol(key), val: fields[key] as xdr.ScVal })),
  );

/** An event as the RPC client gives it. */
interface Emitted {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  contractId: { contractId: () => string };
  topic: xdr.ScVal[];
  value: xdr.ScVal;
}

export class MemoryVault {
  ledger = 1000;
  /** The ledger's clock, in unix seconds. */
  now = 1_800_000_000;
  cursor: Position | null = null;
  readonly invoices = new Map<bigint, Invoice>();
  /** Every transfer that was settled, in the order that was done. */
  readonly settled: { transfer: string; invoice: bigint; amount: bigint }[] = [];
  /** The oldest ledger the RPC still serves. */
  oldest = 1;
  /** How many ledgers the node that answers next is behind. Asked anew for every answer. */
  behind: () => number = () => 0;
  /** While true, no transaction can be sent. */
  down = false;
  private readonly balance = new Map<string, bigint>();
  private readonly allocated = new Map<string, bigint>();
  private readonly events: Emitted[] = [];
  /** What each ledger left behind, for a node that has not got further. */
  private readonly states = new Map<number, { next: bigint; invoices: Map<bigint, Invoice>; outside: Map<string, bigint>; cursor: Position | null }>();

  constructor(
    readonly reconciler: string,
    readonly id = "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5",
    readonly feeBps = 50n,
  ) {
    this.remember();
  }

  /** `ledgers` close, and nothing happens in them. */
  wait(ledgers: number) {
    for (let n = 0; n < ledgers; n++) {
      this.ledger += 1;
      this.now += CLOSE_SECONDS;
      this.remember();
    }
  }

  /** Opens an invoice, for so many seconds when that is more than none, and says its number. */
  open(amount: bigint, lasts = 0, asset = XLM): bigint {
    this.wait(1);
    const id = BigInt(this.invoices.size + 1);
    const expiresAt = lasts === 0 ? 0n : BigInt(this.now + lasts);
    const metaHash = Buffer.alloc(32, 7);
    this.invoices.set(id, { asset, amount, received: 0n, refunded: 0n, paidOut: 0n, expiresAt, metaHash, status: "Open" });
    this.emit("invoice_created", u64(id), { asset: address(asset), amount: i128(amount), expires_at: u64(expiresAt), meta_hash: xdr.ScVal.scvBytes(metaHash) });
    return id;
  }

  /** A transfer to the vault, or as many as one transaction holds, with so many bytes in it that say nothing. Says where the first one lies. */
  pay(from: string, muxId: bigint | null, amount: bigint, { times = 1, token = XLM, junk = 0 } = {}): string {
    this.wait(1);
    const at: Emitted[] = [];
    for (let n = 0; n < times; n++) {
      this.balance.set(token, this.balanceOf(token) + amount);
      const ballast: Record<string, xdr.ScVal> = junk === 0 ? {} : { junk: xdr.ScVal.scvBytes(Buffer.alloc(junk, 7)) };
      const value = muxId === null ? i128(amount) : struct({ amount: i128(amount), to_muxed_id: u64(muxId), ...ballast });
      at.push(this.push(token, [symbol("transfer"), address(from), address(this.id), nativeToScVal("native")], value));
    }
    this.remember();
    return positionKey(parseEventId((at[0] as Emitted).id));
  }

  /** The owner closes an invoice. */
  cancel(id: bigint) {
    this.wait(1);
    const invoice = this.invoices.get(id) as Invoice;
    this.invoices.set(id, { ...invoice, status: "Cancelled" });
    this.emit("invoice_cancelled", u64(id), { held: i128(held(invoice)) });
  }

  /** The owner sends all that is held for an invoice to `to`. */
  refund(id: bigint, to: string) {
    this.wait(1);
    const invoice = this.invoices.get(id) as Invoice;
    const amount = held(invoice);
    const status = ({ Partial: "Open", Cancelled: "Refunded" } as const)[invoice.status as "Partial"] ?? invoice.status;
    this.invoices.set(id, { ...invoice, refunded: invoice.refunded + amount, status });
    this.allocated.set(invoice.asset, this.allocatedOf(invoice.asset) - amount);
    this.balance.set(invoice.asset, this.balanceOf(invoice.asset) - amount);
    this.emit("invoice_refunded", u64(id), { to: address(to), amount: i128(amount), held: i128(0n) });
  }

  /** The owner sends funds outside invoices to `to`. */
  withdraw(to: string, amount: bigint, token = XLM) {
    if (amount > this.outside(token)) throw new ContractError(8, "refused", this.ledger);
    this.wait(1);
    this.balance.set(token, this.balanceOf(token) - amount);
    this.emit("unallocated_withdrawn", address(token), { to: address(to), amount: i128(amount) });
  }

  /** What the vault holds outside invoices. */
  outside = (token = XLM): bigint => this.balanceOf(token) - this.allocatedOf(token);

  /** `settle`: the checks of the contract, in its order. */
  settle(reported: Position, id: bigint, amount: bigint): Invoice["status"] {
    const refuse = (code: number) => new ContractError(code, "refused", this.ledger);
    if (amount <= 0n) throw refuse(2);
    if (this.cursor !== null && comparePositions(reported, this.cursor) <= 0) throw refuse(7);
    if (ledgerOf(reported) > this.ledger) throw refuse(12);
    const before = this.invoices.get(id);
    if (before === undefined) throw refuse(4);
    if (before.status !== "Open" && before.status !== "Partial") throw refuse(5);
    if (before.expiresAt !== 0n && BigInt(this.now) > before.expiresAt) throw refuse(6);
    if (amount > this.outside(before.asset)) throw refuse(8);
    if (this.down) throw new Error("Transaction was not accepted");
    this.wait(1);

    const invoice = { ...before, received: before.received + amount };
    const now = held(invoice);
    this.cursor = reported;
    this.settled.push({ transfer: positionKey(reported), invoice: id, amount });
    this.emit("invoice_settled", u64(id), { amount: i128(amount), held: i128(now), toid: u64(reported.toid), event: nativeToScVal(reported.event, { type: "u32" }) });
    if (now >= invoice.amount) {
      const fee = (now * this.feeBps) / 10_000n;
      this.invoices.set(id, { ...invoice, paidOut: now, status: "Paid" });
      this.allocated.set(invoice.asset, this.allocatedOf(invoice.asset) + amount - now);
      this.balance.set(invoice.asset, this.balanceOf(invoice.asset) - now);
      this.emit("invoice_paid", u64(id), { payout: address(PAYOUT), net: i128(now - fee), fee: i128(fee) });
      return "Paid";
    }
    this.invoices.set(id, { ...invoice, status: "Partial" });
    this.allocated.set(invoice.asset, this.allocatedOf(invoice.asset) + amount);
    this.remember();
    return "Partial";
  }

  /** The vault as the SDK's `Vault` answers for it, by whichever node is asked. */
  vault(): Vault {
    const node = () => Math.max(1000, this.ledger - this.behind());
    const seen = (ledger: number) => this.states.get(ledger) ?? (this.states.get(1000) as NonNullable<ReturnType<typeof this.states.get>>);
    return {
      id: this.id,
      chain: {
        networkPassphrase: Networks.TESTNET,
        now: async () => this.now,
        server: {
          getHealth: async () => ({ oldestLedger: this.oldest, latestLedger: node() }),
          getEvents: async (ask: { filters: { contractIds?: string[] }[]; startLedger?: number; endLedger?: number; cursor?: string; limit: number }) => {
            const latestLedger = node();
            const after = ask.cursor === undefined ? null : parseEventId(ask.cursor);
            const events = this.events
              .filter((one) => (one.contractId.contractId() === this.id) === (ask.filters[0]?.contractIds !== undefined))
              .filter((one) => one.ledger <= latestLedger && one.ledger >= this.oldest && one.ledger < (ask.endLedger ?? Infinity))
              .filter((one) => (after === null ? one.ledger >= (ask.startLedger ?? 0) : comparePositions(parseEventId(one.id), after) > 0))
              .slice(0, ask.limit);
            return { events, latestLedger, cursor: events.length === ask.limit ? events.at(-1)?.id : "end" };
          },
        },
      },
      config: async () => ({ owner: OWNER, payout: PAYOUT, reconciler: this.reconciler, feeRecipient: FEE, feeBps: Number(this.feeBps) }),
      cursor: async () => seen(node()).cursor,
      nextInvoiceId: async () => seen(node()).next,
      numbering: async () => {
        const ledger = node();
        return { next: seen(ledger).next, ledger };
      },
      invoice: async (id: bigint, asOf = 0) => {
        const ledger = node();
        const invoice = seen(ledger).invoices.get(id);
        if (invoice === undefined && ledger < asOf) throw new ContractError(4, "refused", ledger);
        return invoice ?? null;
      },
      allocated: async (token: string) => this.allocatedOf(token),
      unallocated: async (token: string) => this.outside(token),
      unallocatedAt: async (token: string) => {
        const ledger = node();
        return { amount: seen(ledger).outside.get(token) ?? 0n, ledger };
      },
      settle: async (_key: unknown, reported: Position, id: bigint, amount: bigint) => {
        // Simulated first, by a node that may not have got to the payment.
        const ledger = node();
        if (ledgerOf(reported) > ledger) throw new ContractError(12, "refused", ledger);
        const status = this.settle(reported, id, amount);
        return { status, receipt: { hash: "cd".repeat(32), ledger: this.ledger, returnValue: undefined } };
      },
    } as unknown as Vault;
  }

  private balanceOf = (token: string): bigint => this.balance.get(token) ?? 0n;
  private allocatedOf = (token: string): bigint => this.allocated.get(token) ?? 0n;

  private push(contract: string, topic: xdr.ScVal[], value: xdr.ScVal): Emitted {
    const index = this.events.filter((one) => one.ledger === this.ledger).length;
    const event = {
      id: `${BigInt(this.ledger) << 32n}-${index}`,
      ledger: this.ledger,
      ledgerClosedAt: new Date(this.now * 1000).toISOString(),
      // One call is one transaction, and one ledger here.
      txHash: this.ledger.toString(16).padStart(64, "0"),
      contractId: { contractId: () => contract },
      topic,
      value,
    };
    this.events.push(event);
    return event;
  }

  /** An event of the vault's own, and the state that goes with it. */
  private emit(name: string, about: xdr.ScVal, data: Record<string, xdr.ScVal>) {
    this.push(this.id, [symbol(name), about], struct(data));
    this.remember();
  }

  private remember() {
    const outside = new Map([...this.balance.keys()].map((token) => [token, this.outside(token)]));
    this.states.set(this.ledger, { next: BigInt(this.invoices.size + 1), invoices: new Map(this.invoices), outside, cursor: this.cursor });
  }
}
