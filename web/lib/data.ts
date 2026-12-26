// What the screens show, derived from what the vault and the ledger say.
import { Buffer } from "buffer";
import { hash } from "@stellar/stellar-sdk";

import { decide, openingsOf, sentBack, whyNotCounted, type SkipReason } from "../../packages/reconciler/src/decide.ts";
import {
  aboutInvoice,
  comparePositions,
  depositAddress,
  emittedBy,
  fetchEvents,
  firstInvoiceLedger,
  held,
  ledgerOf,
  MAX_INVOICE_ID,
  mergeEvents,
  mergeRanges,
  parseEventId,
  parseSettlement,
  parseTransfer,
  parseWithdrawal,
  positionKey,
  recordedEvents,
  transfersTo,
  type Invoice,
  type LedgerRange,
  type Position,
  type RawEvent,
  type Recording,
  type Settlement,
  type Transfer,
  type Vault,
  type Withdrawal,
} from "../../packages/sdk/src/index.ts";

/* ------------------------------------------------------- invoice details */

/**
 * The part of an invoice that stays off-chain. The vault stores only its
 * hash, so a pay link can carry the text and the page can prove it is the
 * text the merchant committed to.
 */
export interface Meta {
  merchant: string;
  description: string;
}

/** The exact bytes that are hashed. Field order is part of the format. */
export function encodeMeta(meta: Meta): string {
  return JSON.stringify({ v: 1, merchant: meta.merchant, description: meta.description });
}

export function metaHash(json: string): Buffer {
  return Buffer.from(hash(Buffer.from(json, "utf8")));
}

export function toParam(json: string): string {
  return Buffer.from(json, "utf8").toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromParam(param: string): string | null {
  try {
    return Buffer.from(param.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("utf8");
  } catch {
    return null;
  }
}

/** Nothing that breaks the line or turns the reading direction around: with those a text can rewrite the words beside it. */
const isPlain = (text: string, longest: number) => [...text].length <= longest && !/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(text);
/** Whether `text` can stand on the pay page as a biller's name: something to see, and a line of plain text. */
export const isName = (text: string) => /[^\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/u.test(text) && isPlain(text, 80);
/** The same for what an invoice is about. It can be left empty. */
export const isDescription = (text: string) => isPlain(text, 200);

/**
 * The details in `json`, but only if they hash to what the invoice stores.
 * That says they are what the vault's owner wrote, and not that they are true:
 * anybody can deploy a vault and write any name into its invoices. So whoever
 * shows the name says whose word it is, and one that cannot be read as a plain
 * line of text counts as none.
 */
export function checkedMeta(json: string | null, invoice: Invoice): Meta | null {
  if (json === null || !metaHash(json).equals(invoice.metaHash)) return null;
  try {
    const { merchant, description } = JSON.parse(json) as Partial<Meta>;
    if (typeof merchant !== "string" || typeof description !== "string") return null;
    return isName(merchant) && isDescription(description) ? { merchant, description } : null;
  } catch {
    return null;
  }
}

/**
 * The one of these details that is the invoice's: the text whose hash the
 * vault stores. A shop with a public catalogue writes the same few texts into
 * its invoices, so anyone can tell which of them an invoice is about, and
 * nothing is shown that the vault does not vouch for.
 */
export const matchingMeta = (invoice: Invoice, candidates: string[]): string | null => candidates.find((json) => checkedMeta(json, invoice) !== null) ?? null;

/** Details from a pay link's `d` parameter, still unchecked. */
export const metaFromLink = (param: string | null) => (param === null ? null : fromParam(param));

/** The invoice number in a pay link's `id` parameter, or null when no invoice can have it. The vault's client throws on one that is too large. */
export function idFromLink(param: string | null): bigint | null {
  if (param === null || !/^\d{1,20}$/.test(param)) return null;
  const id = BigInt(param);
  return id >= 1n && id <= MAX_INVOICE_ID ? id : null;
}

/* ------------------------------------------------------------- this device */

function readJson<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? "null") as T | null) ?? fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode: details just don't persist */
  }
}

/** Invoice details the merchant typed on this device, per vault. */
export const localMeta = {
  get: (vault: string, id: bigint): string | null =>
    readJson<Record<string, string>>(`waybill:meta:${vault}`, {})[id.toString()] ?? null,
  set(vault: string, id: bigint, json: string) {
    const all = readJson<Record<string, string>>(`waybill:meta:${vault}`, {});
    all[id.toString()] = json;
    writeJson(`waybill:meta:${vault}`, all);
  },
};

export interface VaultPrefs {
  /** Business name used in new invoices. */
  name: string;
  /** Ledger the vault was deployed in, when it was deployed from here. */
  fromLedger: number;
}
/** The vault whose id the visitor has just given by hand. */
let typedVault: string | null = null;
export const vaultPrefs = {
  get: (vault: string) => readJson<Partial<VaultPrefs>>(`waybill:vault:${vault}`, {}),
  set: (vault: string, prefs: VaultPrefs) => writeJson(`waybill:vault:${vault}`, prefs),
  /** The vault this browser opens when a link names none: the last one that was deployed here, or opened by hand. */
  last: (): string | null => readJson<string | null>("waybill:last-vault", null),
  setLast: (vault: string | null) => writeJson("waybill:last-vault", vault),
  typed: (vault: string) => {
    typedVault = vault;
  },
  /**
   * What came of opening `vault`: whether there is one. The one that was given
   * by hand is remembered. One that only a link names is not: anybody can
   * deploy a vault that has a merchant for its owner and pays out to somebody
   * else, and this browser would take it for the merchant's own from then on.
   * Nor does a link to nothing make it forget the one it knows.
   */
  opened(vault: string, isThere: boolean) {
    if (isThere && typedVault === vault) vaultPrefs.setLast(vault);
    if (!isThere && vaultPrefs.last() === vault) vaultPrefs.setLast(null);
  },
};

/** Path of the pay page, from the site root. */
export const PAY_PATH = "/pay/";

export function payLink(vault: string, id: bigint, json: string | null, origin = location.origin): string {
  const url = new URL(PAY_PATH, origin);
  url.searchParams.set("vault", vault);
  url.searchParams.set("id", id.toString());
  if (json !== null) url.searchParams.set("d", toParam(json));
  return url.toString();
}

/* ------------------------------------------------------------------ views */

export type ViewStatus = "awaiting" | "partial" | "paid" | "expired" | "cancelled" | "refunded";

export interface InvoiceView {
  id: bigint;
  /** Token contract the invoice is paid in. */
  asset: string;
  amount: bigint;
  /** Received and not sent back. */
  received: bigint;
  /** Still to pay, with `coming` left out; zero once the invoice is closed. */
  due: bigint;
  /** On the ledger for this invoice, and not counted by the vault yet: known only to a page that has looked (`payShown`). */
  coming: bigint;
  /** Inside the vault for this invoice right now. */
  held: bigint;
  /** Released to the merchant, fee included. */
  paidOut: bigint;
  status: ViewStatus;
  /** Expiry in milliseconds, or null when the invoice has none. */
  expires: number | null;
  address: string;
  meta: Meta | null;
  /** The details as hashed, for building pay links. */
  metaJson: string | null;
}

/**
 * What the pay page's box with the QR code says, by the name of its copy.
 * - `qr`: the code can be scanned;
 * - `qrSent`, `qrPaid`: it need not be any more;
 * - `qrClosed`: the invoice was read, and it takes no payment;
 * - `qrWait`: it has not been read yet, or the network is out of reach;
 * - `qrNone`: the link names no invoice, or one its vault does not have.
 */
export type QrWord = "qr" | "qrSent" | "qrPaid" | "qrClosed" | "qrWait" | "qrNone";

/**
 * That an invoice cannot be paid is said only of one that was read and is
 * closed. One that is still on its way may well be open, and a payer who is
 * told otherwise leaves. `status` is null while nothing is read and when
 * there is nothing to read; `sent` says this browser has just paid it.
 */
export function qrWord(page: { named: boolean; loaded: boolean; status: ViewStatus | null; sent: boolean }): QrWord {
  if (!page.named) return "qrNone";
  if (!page.loaded) return "qrWait";
  switch (page.status) {
    case null:
      return "qrNone";
    case "paid":
      return "qrPaid";
    case "expired":
    case "cancelled":
    case "refunded":
      return "qrClosed";
    case "awaiting":
    case "partial":
      return page.sent ? "qrSent" : "qr";
  }
}

/** The last second a `Date` can hold, in the year 275760. The contract takes any later one, and writing it out throws. */
const LAST_SECOND = 8_640_000_000_000n;

/**
 * An invoice as the pages show it. `seen` is what the vault will have received
 * for it by the last look at the ledger, when there was one: a payment is there
 * some seconds before the vault counts it, and is not asked for again.
 */
export function toView(vault: string, id: bigint, invoice: Invoice, json: string | null, now = Date.now(), seen = 0n): InvoiceView {
  const expires = invoice.expiresAt <= 0n || invoice.expiresAt > LAST_SECOND ? null : Number(invoice.expiresAt) * 1000;
  let status: ViewStatus;
  if (invoice.status === "Paid") status = "paid";
  else if (invoice.status === "Cancelled") status = "cancelled";
  else if (invoice.status === "Refunded") status = "refunded";
  else if (expires !== null && now > expires) status = "expired";
  else status = invoice.status === "Partial" ? "partial" : "awaiting";

  const inVault = held(invoice);
  const payable = status === "awaiting" || status === "partial";
  const coming = payable && seen > invoice.received ? seen - invoice.received : 0n;
  const left = invoice.amount - inVault - coming;
  const meta = checkedMeta(json, invoice);
  return {
    id,
    asset: invoice.asset,
    amount: invoice.amount,
    received: invoice.received - invoice.refunded,
    due: payable && left > 0n ? left : 0n,
    coming,
    held: inVault,
    paidOut: invoice.paidOut,
    status,
    expires,
    address: depositAddress(vault, id),
    meta,
    metaJson: meta === null ? null : json,
  };
}

/** Why an invoice wants its owner's eye, and the amount it is about. */
export interface Attention {
  /**
   * `short`: paid in part, `amount` is still due.
   * `over`: paid `amount` more than asked; the vault released all of it.
   * `stuck`: closed while `amount` is still in the vault, waiting for a refund.
   */
  kind: "short" | "over" | "stuck";
  amount: bigint;
}

/** What about an invoice needs doing, if anything. An open invoice with nothing paid, or one paid exactly, needs nothing. */
export function attentionOf(invoice: InvoiceView): Attention | null {
  if (invoice.status === "paid") {
    return invoice.received > invoice.amount ? { kind: "over", amount: invoice.received - invoice.amount } : null;
  }
  if (invoice.status === "partial") return { kind: "short", amount: invoice.due };
  if ((invoice.status === "expired" || invoice.status === "cancelled") && invoice.held > 0n) {
    return { kind: "stuck", amount: invoice.held };
  }
  return null;
}

/**
 * Whether an invoice read again just before paying still asks for what the
 * page showed. False once it was paid, closed, or paid in part meanwhile.
 */
export function owesTheSame(shown: InvoiceView, fresh: InvoiceView): boolean {
  return fresh.due > 0n && fresh.due === shown.due;
}

/** The most invoices a page reads of a vault, the newest ones. A contract can say that it has any number of them, and the list would fill the memory. */
export const MOST_INVOICES = 2_000n;
/** The first invoice that is read when `next` is the number the next one gets. */
export const firstRead = (next: bigint): bigint => (next > MOST_INVOICES ? next - MOST_INVOICES : 1n);

/**
 * The invoices of a vault, from `firstRead` on, read a few at a time, given
 * what `vault.numbering` said. A node that is behind it does not know the
 * newest ones: that is an error, or a payment to one of them would pass for
 * one to no invoice.
 */
export async function loadInvoices(vault: Vault, { next, ledger }: { next: bigint; ledger: number }): Promise<Map<bigint, Invoice>> {
  const ids: bigint[] = [];
  for (let id = firstRead(next); id < next; id++) ids.push(id);
  const invoices = new Map<bigint, Invoice>();
  for (let i = 0; i < ids.length; i += 8) {
    const batch = ids.slice(i, i + 8);
    const loaded = await Promise.all(batch.map((id) => vault.invoice(id, ledger)));
    loaded.forEach((invoice, index) => {
      const id = batch[index];
      if (invoice !== null && id !== undefined) invoices.set(id, invoice);
    });
  }
  return invoices;
}

/* --------------------------------------------------------------- activity */

export type Activity =
  | { type: "created"; ledger: number }
  | { type: "received"; ledger: number; amount: bigint; from: string | null }
  | { type: "paid"; ledger: number; net: bigint; fee: bigint }
  | { type: "refunded"; ledger: number; amount: bigint; to: string }
  | { type: "cancelled"; ledger: number };

/** Who paid towards an invoice, as far as this page has read it. */
export interface Payers {
  /** Each sender with the sum of what was counted, the first to pay first. */
  from: { address: string; amount: bigint }[];
  /**
   * What the vault counted for the invoice besides, from a sender that is not
   * known: the transfer was not read, or it is not one that pays this invoice.
   */
  unknown: bigint;
  /**
   * Whether `from` rests on the service's recording: the RPC has dropped a
   * payment in it, or the event that says it was counted. Who runs the service
   * can write any address into that.
   */
  recorded: boolean;
}

/**
 * The one address that paid all that was counted for an invoice, or null when
 * there were several, or one of them is not known, or only the recording says
 * so. Only then does a refund, which sends everything held to one address,
 * have an address to start with: anyone can pay a little towards someone
 * else's invoice.
 */
export const onlyPayer = ({ from, unknown, recorded }: Payers): string | null => (!recorded && unknown === 0n && from.length === 1 ? (from[0]?.address ?? null) : null);

/**
 * A vault's history, read from its own events and the transfers into it.
 * The first read scans back; later ones only read what is new.
 *
 * The two are read apart because they cost so differently. The RPC finds the
 * events of one contract in a second or two, and those say all that happened
 * to each invoice. For the transfers it has to look through every token
 * transfer on the network: twenty seconds the first time, and at times
 * minutes. So nobody who needs only the first waits for the second.
 */
export class History {
  private own = new Map<string, RawEvent>();
  private transfers = new Map<string, Transfer>();
  private ownFrom: number;
  /** The first ledger the RPC served when the vault's own events were read. */
  private servedFrom = 0;
  private transfersFrom: number | null = null;
  /** What the recording holds, until each half has been taken from it. */
  private recordedOwn: RawEvent[] = [];
  private recordedTransfers: RawEvent[] = [];
  /** The positions of what was taken from it. */
  private readonly recorded = new Set<string>();
  /**
   * Entries from ledgers before this one were not read from the RPC, which
   * no longer serves them, but from a recording. Null when nothing was.
   */
  recordedBefore: number | null = null;

  constructor(
    private readonly vault: Vault,
    fromLedger = 0,
  ) {
    this.ownFrom = fromLedger;
  }

  /**
   * Gives the history a recording of this vault to fall back on. The first
   * reads after this take from it what is older than the RPC serves. One
   * whose events do not decode counts as none.
   */
  useRecording(recording: Recording | null) {
    if (recording === null || recording.vault !== this.vault.id) return;
    try {
      const { own, transfers } = recordedEvents(recording);
      this.recordedOwn = own;
      this.recordedTransfers = transfers;
    } catch {
      /* what the RPC serves is shown without it */
    }
  }

  /** Reads what the vault itself has emitted since the last time: enough for `of`. Resolves true when anything was added. */
  async refreshEvents(): Promise<boolean> {
    const before = this.own.size;
    const scan = await fetchEvents(this.vault.chain.server, [emittedBy(this.vault.id)], this.ownFrom);
    for (const event of scan.events) this.own.set(event.id, event);
    this.ownFrom = scan.latestLedger;
    if (this.servedFrom === 0) this.servedFrom = scan.startLedger;

    // For the ledgers the RPC serves, only the RPC is believed. The recording
    // fills in what is older than that, once.
    for (const event of this.recordedOwn.splice(0)) {
      if (event.ledger >= scan.startLedger || this.own.has(event.id)) continue;
      this.own.set(event.id, event);
      this.recorded.add(positionKey(parseEventId(event.id)));
      this.recordedBefore = Math.max(this.recordedBefore ?? 0, scan.startLedger);
    }
    return this.own.size !== before;
  }

  /**
   * Reads the transfers into the vault since the last time: who paid, and what
   * no invoice took. Resolves true when anything was added. Reads the vault's
   * own events first if nobody has, to know from which ledger on to look.
   */
  async refreshTransfers(): Promise<boolean> {
    if (this.servedFrom === 0) await this.refreshEvents();
    // Nothing has happened in this vault yet: no payment to look for either.
    if (this.own.size === 0) return false;
    const before = this.transfers.size;
    this.transfersFrom ??= firstInvoiceLedger([...this.own.values()]) ?? this.servedFrom;
    const scan = await fetchEvents(this.vault.chain.server, [transfersTo(this.vault.id)], this.transfersFrom);
    for (const event of scan.events) {
      const transfer = parseTransfer(event);
      if (transfer !== null && transfer.to === this.vault.id) this.transfers.set(positionKey(transfer.position), transfer);
    }
    for (const event of this.recordedTransfers.splice(0)) {
      const transfer = event.ledger < scan.startLedger ? parseTransfer(event) : null;
      if (transfer === null || transfer.to !== this.vault.id || this.transfers.has(positionKey(transfer.position))) continue;
      this.transfers.set(positionKey(transfer.position), transfer);
      this.recorded.add(positionKey(transfer.position));
      this.recordedBefore = Math.max(this.recordedBefore ?? 0, scan.startLedger);
    }
    this.transfersFrom = scan.latestLedger;
    return this.transfers.size !== before;
  }

  /** Both, one after the other. Resolves true when anything was added. */
  async refresh(): Promise<boolean> {
    const events = await this.refreshEvents();
    return (await this.refreshTransfers()) || events;
  }

  /** Everything the vault emitted, as far back as it was read. */
  events(): RawEvent[] {
    return [...this.own.values()];
  }

  /** Every transfer into the vault that was read. */
  incoming(): Transfer[] {
    return [...this.transfers.values()];
  }

  /** Whether only the recording shows the event at `position`, given as `positionKey` writes it. */
  isRecorded(position: string): boolean {
    return this.recorded.has(position);
  }

  /** What happened to one invoice, oldest first. */
  of(invoiceId: bigint): Activity[] {
    const activity: Activity[] = [];
    for (const event of this.own.values()) {
      const [name, id] = event.topics;
      if (id !== invoiceId) continue;
      const data = (event.data ?? {}) as Record<string, unknown>;
      const ledger = event.ledger;
      if (name === "invoice_created") activity.push({ type: "created", ledger });
      if (name === "invoice_cancelled") activity.push({ type: "cancelled", ledger });
      if (name === "invoice_paid") {
        activity.push({ type: "paid", ledger, net: data.net as bigint, fee: data.fee as bigint });
      }
      if (name === "invoice_refunded") {
        activity.push({ type: "refunded", ledger, amount: data.amount as bigint, to: String(data.to) });
      }
      const settlement = parseSettlement(event);
      if (settlement !== null) {
        const from = this.transfers.get(positionKey(settlement.reported))?.from ?? null;
        activity.push({ type: "received", ledger, amount: settlement.amount, from });
      }
    }
    return activity;
  }

  /**
   * Who paid towards `invoice`. The vault keeps no payer, only what it counted
   * and the place of the transfer that brought it. So the transfer there has
   * to be a payment of this invoice, in its asset and of that amount: any
   * contract can emit one that names whom it likes. What the vault received
   * beyond those is `unknown`.
   */
  payers(invoiceId: bigint, invoice: Invoice): Payers {
    const settlements = [...this.own.values()].flatMap((event) => {
      const settlement = parseSettlement(event);
      return settlement?.invoiceId === invoiceId ? [{ ...settlement, at: positionKey(parseEventId(event.id)) }] : [];
    });
    const sums = new Map<string, bigint>();
    let unknown = invoice.received;
    let recorded = false;
    for (const settlement of settlements.sort((a, b) => comparePositions(a.reported, b.reported))) {
      const paid = positionKey(settlement.reported);
      const transfer = this.transfers.get(paid);
      if (transfer?.token !== invoice.asset || transfer.muxId !== invoiceId || transfer.amount !== settlement.amount) continue;
      sums.set(transfer.from, (sums.get(transfer.from) ?? 0n) + transfer.amount);
      unknown -= transfer.amount;
      recorded ||= this.isRecorded(paid) || this.isRecorded(settlement.at);
    }
    return { from: [...sums].map(([address, amount]) => ({ address, amount })), unknown, recorded };
  }
}

/* ------------------------------------------------- funds outside invoices */

/** Why a transfer into the vault was not counted for any invoice. */
export type StrayReason = Exclude<SkipReason, "nothing sent"> | "passed over";

/** A transfer that reached the vault, that no invoice took, and that was not sent back. */
export interface Stray {
  /** Position of the transfer event, as text. */
  key: string;
  ledger: number;
  txHash: string;
  /** Token contract of the funds. */
  token: string;
  from: string;
  amount: bigint;
  /** The invoice number the transfer named, if it named one. */
  muxId: bigint | null;
  reason: StrayReason;
  /** Whether only the service's recording shows it, and with it who sent it. */
  recorded: boolean;
}

export interface Strays {
  /** Newest first. */
  strays: Stray[];
  /**
   * Per token: transfers the reconciler has yet to settle. They sit outside
   * invoices for a moment, and are not the owner's to send away.
   */
  pending: Map<string, bigint>;
}

/**
 * The transfers into the vault that no invoice took: sent without a number,
 * to a number that names no invoice, in another asset, before the invoice was
 * opened, too small to count, or to an invoice that had closed or expired.
 * They stay in the vault until the owner sends them out, so each withdrawal
 * of the same amount to the sender takes one off the list.
 *
 * The owner can send each of them back, so a transfer is on the list only
 * when the reconciler will never count it, by the rules it goes by itself
 * (`whyNotCounted`). Counted after it went back, it would be paid for with the
 * next customer's money. One that may still be counted is `pending`.
 *
 * `tokens` limits the list to tokens worth showing: anyone can deploy a
 * contract that emits `transfer` events naming the vault.
 */
export function findStrays(input: {
  transfers: Transfer[];
  ownEvents: RawEvent[];
  invoices: Map<bigint, Invoice>;
  cursor: Position | null;
  /**
   * Ledger clock, in unix seconds, and not this device's: by a clock that is
   * ahead an invoice has expired while the vault still takes its payment.
   */
  now: number;
  tokens: Set<string>;
  /** The ledger as of which `invoices` are all there were. A later transfer can be for one that was opened since. */
  asOf?: number;
  /** The first invoice that was read. The vault has those before it too, and nothing here says how they stand. */
  from?: bigint;
  /** Which of the transfers come from a recording, by position (`History.isRecorded`). None unless given. */
  isRecorded?: (position: string) => boolean;
}): Strays {
  const settlements = input.ownEvents.map(parseSettlement).filter((settlement): settlement is Settlement => settlement !== null);
  const settled = new Set(settlements.map((settlement) => positionKey(settlement.reported)));
  // Nothing came with a transfer of nothing, so there is nothing to send back.
  const uncounted = input.transfers.filter(
    ({ token, position, amount }) => input.tokens.has(token) && !settled.has(positionKey(position)) && amount > 0n,
  );
  const why = whyNotCounted(uncounted, { invoices: input.invoices, cursor: input.cursor, events: input.ownEvents, now: input.now });
  /** Why the reconciler will never count a transfer. Null while it may. */
  const reasonFor = (transfer: Transfer): StrayReason | null => {
    const { muxId } = transfer;
    const unread = muxId !== null && muxId > 0n && muxId < (input.from ?? 1n);
    const reason = unread ? null : (why.get(transfer) ?? null);
    if (input.cursor === null || comparePositions(transfer.position, input.cursor) > 0) {
      return reason === "unknown invoice" && transfer.ledger > (input.asOf ?? Infinity) ? null : (reason as StrayReason | null);
    }
    // The cursor only moves forward: a transfer behind it will never be settled.
    if (muxId === null || reason !== "not in view") return (reason as StrayReason | null) ?? "passed over";
    // These events do not show yet what passed it. Until they do, there is only the invoice as it is now to go by.
    const decision = decide(transfer, input.invoices.get(muxId) ?? null, input.now, openingsOf(input.ownEvents).get(muxId));
    return decision.action === "skip" ? (decision.reason as StrayReason) : "passed over";
  };

  const pending = new Map<string, bigint>();
  const taken = new Map<Transfer, StrayReason>();
  // Oldest first.
  for (const transfer of why.keys()) {
    const reason = reasonFor(transfer);
    if (reason !== null) taken.set(transfer, reason);
    else pending.set(transfer.token, (pending.get(transfer.token) ?? 0n) + transfer.amount);
  }

  const withdrawals = input.ownEvents.map(parseWithdrawal).filter((withdrawal): withdrawal is Withdrawal => withdrawal !== null);
  const { returned } = sentBack([...taken.keys()], withdrawals);
  const strays = [...taken]
    .filter(([transfer]) => !returned.has(positionKey(transfer.position)))
    .map(([{ position, ledger, txHash, token, from, amount, muxId }, reason]): Stray => {
      const key = positionKey(position);
      return { key, ledger, txHash, token, from, amount, muxId, reason, recorded: input.isRecorded?.(key) ?? false };
    });
  return { strays: strays.reverse(), pending };
}

/**
 * What the owner can act on, given what the vault holds outside invoices
 * right now (`outside`, per token, pending transfers included).
 *
 * Funds can leave in ways the list cannot follow, such as a withdrawal to
 * another address. So a stray is shown only while the funds to send it back
 * are there, newest first; whatever is left after that and no transfer
 * explains comes back as `other`.
 */
export function withinFunds(found: Strays, outside: Map<string, bigint>): { shown: Stray[]; other: Map<string, bigint> } {
  const left = new Map<string, bigint>();
  for (const [token, amount] of outside) left.set(token, amount - (found.pending.get(token) ?? 0n));
  const shown = found.strays.filter((stray) => {
    const available = left.get(stray.token) ?? 0n;
    if (stray.amount > available) return false;
    left.set(stray.token, available - stray.amount);
    return true;
  });
  return { shown, other: new Map([...left].filter(([, amount]) => amount > 0n)) };
}

/* ----------------------------------------------------------------- receipt */

/** One transfer that was counted for an invoice. */
export interface PaymentRecord {
  amount: bigint;
  ledger: number;
  /** Who sent it and in which transaction, when the transfer itself was read. */
  from: string | null;
  txHash: string | null;
}

/** What the ledger says about a paid invoice. */
export interface PaidRecord {
  /** When the vault marked the invoice paid, in milliseconds. */
  paidAt: number;
  /** The transaction that marked it paid and released the funds. */
  settleTx: string;
  payout: string;
  /** Sent to the payout address, and kept as the fee. */
  net: bigint;
  fee: bigint;
  /** Oldest first. */
  payments: PaymentRecord[];
  /**
   * True when the RPC no longer serves this payment's events and the record
   * was read from a recording instead. Whoever shows it says so.
   */
  recorded: boolean;
}

/**
 * The record of a paid invoice, from the vault's events about it and the
 * transfers those events point at. Null when the events do not show it paid,
 * which is also the case once they are older than the RPC still serves.
 */
export function paidRecord(invoiceId: bigint, ownEvents: RawEvent[], transfers: Transfer[]): PaidRecord | null {
  const mine = ownEvents.filter((event) => event.topics[1] === invoiceId);
  const paid = mine.find((event) => event.topics[0] === "invoice_paid");
  if (paid === undefined) return null;
  const data = (paid.data ?? {}) as Record<string, unknown>;
  if (typeof data.net !== "bigint" || typeof data.fee !== "bigint") return null;

  const byPosition = new Map(transfers.map((transfer) => [positionKey(transfer.position), transfer]));
  const payments = mine
    .map(parseSettlement)
    .filter((settlement): settlement is Settlement => settlement !== null)
    .sort((a, b) => comparePositions(a.reported, b.reported))
    .map((settlement): PaymentRecord => {
      const transfer = byPosition.get(positionKey(settlement.reported));
      return {
        amount: settlement.amount,
        ledger: ledgerOf(settlement.reported),
        from: transfer?.from ?? null,
        txHash: transfer?.txHash ?? null,
      };
    });
  return {
    paidAt: Date.parse(paid.ledgerClosedAt),
    settleTx: paid.txHash,
    payout: String(data.payout ?? ""),
    net: data.net,
    fee: data.fee,
    payments,
    recorded: false,
  };
}

/**
 * Reads a paid invoice's record from the ledger: the vault's events about
 * that one invoice, then only the ledgers its payments were in.
 *
 * When the RPC no longer serves those events, `recording` is asked for one
 * of the vault, and the record is read from that and marked as recorded.
 */
export async function loadPaidRecord(
  vault: Vault,
  invoiceId: bigint,
  recording?: () => Promise<Recording | null>,
): Promise<PaidRecord | null> {
  const server = vault.chain.server;
  const own = await fetchEvents(server, [aboutInvoice(vault.id, invoiceId)], 0);
  const ledgers = new Set<number>();
  for (const event of own.events) {
    const settlement = parseSettlement(event);
    if (settlement !== null) ledgers.add(ledgerOf(settlement.reported));
  }
  const transfers: Transfer[] = [];
  for (const ledger of ledgers) {
    const scan = await fetchEvents(server, [transfersTo(vault.id)], ledger, ledger);
    for (const event of scan.events) {
      const transfer = parseTransfer(event);
      if (transfer !== null && transfer.to === vault.id) transfers.push(transfer);
    }
  }
  const live = paidRecord(invoiceId, own.events, transfers);
  if (live !== null || recording === undefined) return live;

  const kept = await recording();
  if (kept === null || kept.vault !== vault.id) return null;
  const recorded = recordedEvents(kept);
  const fromRecording = paidRecord(
    invoiceId,
    recorded.own,
    recorded.transfers.map(parseTransfer).filter((transfer): transfer is Transfer => transfer !== null && transfer.to === vault.id),
  );
  return fromRecording === null ? null : { ...fromRecording, recorded: true };
}

/* ----------------------------------------------------- one invoice's events */

/**
 * What came of the service's recording, for a read of one invoice's events:
 *
 * - `not-needed`: the RPC reached back to the invoice's creation, so none was asked for.
 * - `used`: one of this vault and network was read, and something about the invoice was taken from it.
 * - `no-cover`: one was read, and it holds nothing about the invoice older than the RPC serves.
 * - `unavailable`: one was needed and none could be used: the service gave none, could not be
 *   reached, failed, or gave one of another vault or network, or one whose events do not decode.
 * - `none`: one was needed and the caller offers no way to ask for it.
 */
export type ArchiveState = "not-needed" | "used" | "no-cover" | "unavailable" | "none";

/**
 * Where a read of one invoice's events came from, so a check can say which
 * of its parts rest on the recording and why the rest could not be made.
 */
export interface EventsReading {
  /** The ledgers the RPC was read over: from the first it still served, plus a margin, to the latest when the read began. */
  rpc: LedgerRange;
  archive: ArchiveState;
  /** The recording's ranges and when it was last added to, when one was read; empty and null otherwise. */
  ranges: LedgerRange[];
  recordedAt: string | null;
  /** Taken from the recording: the ids of the invoice's own events, and the ledgers whose transfers were read there. */
  archived: { events: string[]; ledgers: number[] };
  /**
   * Stretches from the invoice's creation up to the RPC's first ledger that
   * neither the recording nor the RPC covers. An event in one would not be
   * seen. Known only when the recording holds the creation.
   */
  gaps: LedgerRange[];
}

/** What was read about one invoice: the vault's events that name it, and the transfers its settlements point at. */
export interface InvoiceEvents {
  /** The vault's events about the invoice, oldest first. */
  own: RawEvent[];
  /** Every transfer into the vault in the ledgers below. */
  transfers: Transfer[];
  /** The ledgers whose transfers were read. A settlement that reports one outside them could not be checked. */
  ledgers: LedgerRange[];
  /** The events reach back to the invoice's creation, so every one about it is here. */
  complete: boolean;
  /** Some of this is older than the RPC serves and comes from a recording. Whoever shows it says so. */
  recorded: boolean;
  /**
   * Which part came from where. Absent from a read made without it (a
   * fixture, an older caller): then `recorded` speaks for the whole read.
   */
  reading?: EventsReading;
}

/** The stretches of `from`…`to` that none of `ranges` covers. */
export function unreadIn(ranges: LedgerRange[], from: number, to: number): LedgerRange[] {
  const gaps: LedgerRange[] = [];
  let next = from;
  for (const [start, end] of mergeRanges(ranges)) {
    if (end < next) continue;
    if (start > to) break;
    if (start > next) gaps.push([next, start - 1]);
    next = Math.max(next, end + 1);
  }
  if (next <= to) gaps.push([next, to]);
  return gaps;
}

/**
 * The recording `recording` gives, decoded, when it is one of this vault and
 * network; null otherwise. A loader that fails, or a recording whose events
 * do not decode, counts as none: what the RPC served is kept either way.
 */
async function recordingOf(vault: Vault, recording: () => Promise<Recording | null>): Promise<{ kept: Recording; events: ReturnType<typeof recordedEvents> } | null> {
  try {
    const asked = await recording();
    if (asked === null || asked.vault !== vault.id || asked.networkPassphrase !== vault.chain.networkPassphrase) return null;
    return { kept: asked, events: recordedEvents(asked) };
  } catch {
    return null;
  }
}

/**
 * Reads the events about one invoice, for a check of that invoice alone.
 * Everything the RPC still serves comes from it. When that does not reach
 * back to the invoice's creation, `recording` is asked for one of the same
 * vault and network, and only what is older than the RPC serves is taken
 * from it. `reading` says which events and ledgers those were.
 */
export async function loadInvoiceEvents(vault: Vault, invoiceId: bigint, recording?: () => Promise<Recording | null>): Promise<InvoiceEvents> {
  const server = vault.chain.server;
  const live = await fetchEvents(server, [aboutInvoice(vault.id, invoiceId)], 0);
  const created = (events: RawEvent[]) => events.some((event) => event.topics[0] === "invoice_created" && event.topics[1] === invoiceId);

  let own = live.events;
  let recorded = false;
  let complete = created(own);
  let kept: ReturnType<typeof recordedEvents> | null = null;
  const reading: EventsReading = {
    rpc: [live.startLedger, live.latestLedger],
    archive: complete ? "not-needed" : recording === undefined ? "none" : "unavailable",
    ranges: [],
    recordedAt: null,
    archived: { events: [], ledgers: [] },
    gaps: [],
  };
  if (!complete && recording !== undefined) {
    const asked = await recordingOf(vault, recording);
    if (asked !== null) {
      kept = asked.events;
      reading.archive = "no-cover";
      reading.ranges = asked.kept.ranges.map(([from, to]): LedgerRange => [from, to]);
      reading.recordedAt = asked.kept.recordedAt;
      const older = kept.own.filter((event) => event.topics[1] === invoiceId && event.ledger < live.startLedger);
      if (older.length > 0) {
        own = mergeEvents(live.events, older);
        recorded = true;
        reading.archived.events = older.map((event) => event.id);
        // Every event about the invoice is here only if what was recorded and what the RPC serves
        // run on without a gap from its creation to now. A stretch nobody recorded may hold some.
        const creation = older.find((event) => event.topics[0] === "invoice_created")?.ledger;
        complete =
          creation !== undefined &&
          mergeRanges([...asked.kept.ranges, [live.startLedger, live.latestLedger]]).some(([from, to]) => from <= creation && to >= live.latestLedger);
        // Where it does not, say which ledgers nobody read, so a check left open can name them.
        if (creation !== undefined) reading.gaps = unreadIn(asked.kept.ranges, creation, live.startLedger - 1);
      }
    }
  }

  const wanted = new Set<number>();
  for (const event of own) {
    const settlement = parseSettlement(event);
    if (settlement !== null) wanted.add(ledgerOf(settlement.reported));
  }
  const transfers: Transfer[] = [];
  const ledgers: LedgerRange[] = [];
  for (const ledger of wanted) {
    if (ledger >= live.startLedger) {
      const scan = await fetchEvents(server, [transfersTo(vault.id)], ledger, ledger);
      for (const event of scan.events) {
        const transfer = parseTransfer(event);
        if (transfer !== null && transfer.to === vault.id) transfers.push(transfer);
      }
      // The RPC may have dropped that ledger since the first read. Then it was not read, and nothing in it is known.
      if (scan.startLedger <= ledger && ledger <= scan.latestLedger) ledgers.push([ledger, ledger]);
    } else if (kept !== null) {
      const found = kept.transfers.filter((event) => event.ledger === ledger).map(parseTransfer);
      for (const transfer of found) if (transfer !== null && transfer.to === vault.id) transfers.push(transfer);
      // A recording that holds nothing for that ledger has not shown there was nothing in it.
      if (found.length > 0) {
        ledgers.push([ledger, ledger]);
        recorded = true;
        reading.archived.ledgers.push(ledger);
      }
    }
  }
  if (recorded) reading.archive = "used";
  return { own, transfers, ledgers, complete, recorded, reading };
}
