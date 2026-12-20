/**
 * A vault made of fixtures, for tests and for the local recovery replay.
 *
 * It keeps invoices in memory and emits the events a real vault would, by
 * the same rules: the reconciler's own `decide` says whether a transfer pays
 * an invoice, and an invoice is paid, fee taken, once what it holds covers
 * what it asked. That is enough to drive the delivery engine and the shop
 * end to end without a network.
 *
 * It is a simulation. Nothing it produces is on any ledger, its transaction
 * hashes are made up, and a run against it proves how the off-chain parts
 * behave, not what the contract does: the contract's own tests do that.
 */
import { decide } from "../../reconciler/src/decide.ts";
import type { EventScan, Invoice, RawEvent, Transfer } from "../../sdk/src/index.ts";

const PAYOUT = "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5";
const PAYER = "GAAALJSA6X2G6XDLC3EIQPUL4ZH4K5H7Y3CWL6EQTM5NI7PFBQ25SUDJ";
const BPS = 10_000n;

export class SimLedger {
  private ledger: number;
  private nextId = 1n;
  private readonly invoices = new Map<bigint, Invoice>();
  private readonly events: RawEvent[] = [];
  private readonly transfers: Transfer[] = [];
  /** Before this ledger the pretend RPC serves nothing, as a real one drops what is older than a week. */
  oldest = 0;
  /** Invoices whose lookup answers "no such invoice" for now, as a node that lags behind would. */
  readonly hidden = new Set<bigint>();

  constructor(
    readonly vault: string,
    /** Milliseconds. The ledger's clock is this one. */
    private readonly now: () => number,
    readonly feeBps = 50n,
    firstLedger = 1000,
  ) {
    this.ledger = firstLedger;
  }

  private emit(name: string, invoiceId: bigint, data: Record<string, unknown>): RawEvent {
    const sameLedger = this.events.filter((event) => event.ledger === this.ledger).length;
    const event: RawEvent = {
      id: `${(BigInt(this.ledger) << 32n).toString()}-${sameLedger}`,
      ledger: this.ledger,
      ledgerClosedAt: new Date(this.now()).toISOString().replace(/\.\d{3}Z$/, "Z"),
      // Not a transaction: a number that only tells one simulated step from another.
      txHash: `${this.ledger.toString(16)}${sameLedger.toString(16)}`.padStart(64, "0"),
      contractId: this.vault,
      topics: [name, invoiceId],
      data,
    };
    this.events.push(event);
    return event;
  }

  /** Opens an invoice, as the checkout key would. `validFor` is in seconds; 0 means no expiry. */
  issue(invoice: { asset: string; amount: bigint; metaHash?: Buffer }, validFor = 3600): { invoiceId: bigint; txHash: string; expiresAt: bigint } {
    this.ledger += 1;
    const invoiceId = this.nextId++;
    const expiresAt = validFor === 0 ? 0n : BigInt(Math.floor(this.now() / 1000) + validFor);
    this.invoices.set(invoiceId, {
      asset: invoice.asset,
      amount: invoice.amount,
      received: 0n,
      refunded: 0n,
      paidOut: 0n,
      expiresAt,
      metaHash: invoice.metaHash ?? Buffer.alloc(32),
      status: "Open",
    });
    const event = this.emit("invoice_created", invoiceId, { amount: invoice.amount });
    return { invoiceId, txHash: event.txHash, expiresAt };
  }

  /**
   * A transfer of `amount` to the invoice's address, and the reconciler's
   * report of it, in one step. Says what came of it: the invoice's new
   * status, or why the transfer was not counted (it then stays in the vault
   * as funds outside invoices, as on the real one).
   */
  pay(invoiceId: bigint, amount: bigint, token?: string): { status: Invoice["status"] } | { skipped: string } {
    this.ledger += 1;
    const invoice = this.invoices.get(invoiceId) ?? null;
    const position = { toid: BigInt(this.ledger) << 32n, event: 0 };
    const transfer: Transfer = { position, ledger: this.ledger, txHash: "", token: token ?? invoice?.asset ?? "", from: PAYER, to: this.vault, amount, muxId: invoiceId };
    this.transfers.push(transfer);
    const decision = decide(transfer, invoice, Math.floor(this.now() / 1000));
    if (decision.action === "skip" || invoice === null) return { skipped: decision.action === "skip" ? decision.reason : "unknown invoice" };

    this.ledger += 1;
    invoice.received += amount;
    const held = invoice.received - invoice.refunded - invoice.paidOut;
    this.emit("invoice_settled", invoiceId, { amount, held, toid: position.toid, event: position.event });
    if (held >= invoice.amount) {
      // All of it leaves the vault, more than was asked included: the contract's rule for an overpayment.
      const fee = (held * this.feeBps) / BPS;
      invoice.paidOut = held;
      invoice.status = "Paid";
      this.emit("invoice_paid", invoiceId, { payout: PAYOUT, net: held - fee, fee });
    } else {
      invoice.status = "Partial";
    }
    return { status: invoice.status };
  }

  /** The owner closes an invoice that is not paid. Funds it holds stay until they are refunded. */
  cancel(invoiceId: bigint) {
    const invoice = this.invoices.get(invoiceId);
    if (invoice === undefined || (invoice.status !== "Open" && invoice.status !== "Partial")) throw new Error("NotCancellable");
    this.ledger += 1;
    invoice.status = "Cancelled";
    this.emit("invoice_cancelled", invoiceId, {});
  }

  /** The owner sends back funds the vault still holds for an invoice. */
  refund(invoiceId: bigint, amount: bigint) {
    const invoice = this.invoices.get(invoiceId);
    if (invoice === undefined || amount <= 0n || amount > invoice.received - invoice.refunded - invoice.paidOut) throw new Error("ExceedsHeld");
    this.ledger += 1;
    invoice.refunded += amount;
    if (invoice.status === "Partial" && invoice.received === invoice.refunded) invoice.status = "Refunded";
    this.emit("invoice_refunded", invoiceId, { amount, to: PAYER });
  }

  /** What `fetchEvents` would return for the vault's own events. */
  scan(fromLedger: number): EventScan {
    const startLedger = Math.max(fromLedger, this.oldest);
    return { events: this.events.filter((event) => event.ledger >= startLedger), startLedger, latestLedger: this.ledger };
  }

  /** What `Vault.invoice` would return. */
  read(invoiceId: bigint): Invoice | null {
    if (this.hidden.has(invoiceId)) return null;
    const invoice = this.invoices.get(invoiceId);
    return invoice === undefined ? null : { ...invoice };
  }

  /** Every transfer sent to the vault so far, counted or not: what the token's own events would show. */
  incoming(): Transfer[] {
    return this.transfers.map((transfer) => ({ ...transfer }));
  }

  /** Every event so far, for a test that wants to count them. */
  all(): RawEvent[] {
    return [...this.events];
  }
}
