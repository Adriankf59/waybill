// What the screens show, derived from what the vault and the ledger say.
import { Buffer } from "buffer";
import { hash } from "@stellar/stellar-sdk";

import { decide, type SkipReason } from "../../packages/reconciler/src/decide.ts";
import {
  aboutInvoice,
  comparePositions,
  depositAddress,
  emittedBy,
  fetchEvents,
  firstInvoiceLedger,
  held,
  ledgerOf,
  mergeEvents,
  mergeRanges,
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

/** The details in `json`, but only if they hash to what the invoice stores. */
export function checkedMeta(json: string | null, invoice: Invoice): Meta | null {
  if (json === null || !metaHash(json).equals(invoice.metaHash)) return null;
  try {
    const raw = JSON.parse(json) as Partial<Meta>;
    if (typeof raw.merchant !== "string" || typeof raw.description !== "string") return null;
    return { merchant: raw.merchant, description: raw.description };
  } catch {
    return null;
  }
}

/** Details from a pay link's `d` parameter, still unchecked. */
export const metaFromLink = (param: string | null) => (param === null ? null : fromParam(param));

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
export const vaultPrefs = {
  get: (vault: string) => readJson<Partial<VaultPrefs>>(`waybill:vault:${vault}`, {}),
  set: (vault: string, prefs: VaultPrefs) => writeJson(`waybill:vault:${vault}`, prefs),
  last: (): string | null => readJson<string | null>("waybill:last-vault", null),
  setLast: (vault: string | null) => writeJson("waybill:last-vault", vault),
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
  /** Still to pay; zero once the invoice is closed. */
  due: bigint;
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

export function toView(vault: string, id: bigint, invoice: Invoice, json: string | null, now = Date.now()): InvoiceView {
  const expires = invoice.expiresAt === 0n ? null : Number(invoice.expiresAt) * 1000;
  let status: ViewStatus;
  if (invoice.status === "Paid") status = "paid";
  else if (invoice.status === "Cancelled") status = "cancelled";
  else if (invoice.status === "Refunded") status = "refunded";
  else if (expires !== null && now > expires) status = "expired";
  else status = invoice.status === "Partial" ? "partial" : "awaiting";

  const inVault = held(invoice);
  const payable = status === "awaiting" || status === "partial";
  const meta = checkedMeta(json, invoice);
  return {
    id,
    asset: invoice.asset,
    amount: invoice.amount,
    received: invoice.received - invoice.refunded,
    due: payable && invoice.amount > inVault ? invoice.amount - inVault : 0n,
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

/** Every invoice of a vault, read a few at a time. */
export async function loadInvoices(vault: Vault): Promise<Map<bigint, Invoice>> {
  const next = await vault.nextInvoiceId();
  const ids: bigint[] = [];
  for (let id = 1n; id < next; id++) ids.push(id);
  const invoices = new Map<bigint, Invoice>();
  for (let i = 0; i < ids.length; i += 8) {
    const batch = ids.slice(i, i + 8);
    const loaded = await Promise.all(batch.map((id) => vault.invoice(id)));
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

/**
 * A vault's history, read from its own events and the transfers into it.
 * The first refresh scans back; later ones only read what is new.
 */
export class History {
  private own = new Map<string, RawEvent>();
  private transfers = new Map<string, Transfer>();
  private ownFrom: number;
  private transfersFrom: number | null = null;
  private recording: Recording | null = null;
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
   * refresh after this takes from it what is older than the RPC serves.
   */
  useRecording(recording: Recording | null) {
    this.recording = recording !== null && recording.vault === this.vault.id ? recording : null;
  }

  /** Reads what is new. Resolves true when anything was added. */
  async refresh(): Promise<boolean> {
    const before = this.own.size + this.transfers.size;
    const server = this.vault.chain.server;
    const own = await fetchEvents(server, [emittedBy(this.vault.id)], this.ownFrom);
    for (const event of own.events) this.own.set(event.id, event);
    this.ownFrom = own.latestLedger;

    // For the ledgers the RPC serves, only the RPC is believed. The recording
    // fills in what is older than that, once.
    const recorded = this.recording === null ? null : recordedEvents(this.recording);
    this.recording = null;
    if (recorded !== null) {
      for (const event of recorded.own) {
        if (event.ledger >= own.startLedger || this.own.has(event.id)) continue;
        this.own.set(event.id, event);
        this.recordedBefore = own.startLedger;
      }
    }

    // Nothing has happened in this vault yet: no payment to look for either.
    if (this.own.size === 0) return false;
    this.transfersFrom ??= firstInvoiceLedger([...this.own.values()]) ?? own.startLedger;
    const incoming = await fetchEvents(server, [transfersTo(this.vault.id)], this.transfersFrom);
    for (const event of incoming.events) {
      const transfer = parseTransfer(event);
      if (transfer !== null && transfer.to === this.vault.id) this.transfers.set(positionKey(transfer.position), transfer);
    }
    for (const event of recorded?.transfers ?? []) {
      const transfer = event.ledger < incoming.startLedger ? parseTransfer(event) : null;
      if (transfer === null || transfer.to !== this.vault.id || this.transfers.has(positionKey(transfer.position))) continue;
      this.transfers.set(positionKey(transfer.position), transfer);
      this.recordedBefore = Math.max(this.recordedBefore ?? 0, incoming.startLedger);
    }
    this.transfersFrom = incoming.latestLedger;
    return this.own.size + this.transfers.size !== before;
  }

  /** Everything the vault emitted, as far back as it was read. */
  events(): RawEvent[] {
    return [...this.own.values()];
  }

  /** Every transfer into the vault that was read. */
  incoming(): Transfer[] {
    return [...this.transfers.values()];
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

  /** The address that last paid towards an invoice, if it was seen. */
  lastPayer(invoiceId: bigint): string | null {
    const received = this.of(invoiceId).filter((entry) => entry.type === "received");
    return received.at(-1)?.from ?? null;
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
 * to a number that names no invoice, in another asset, or to an invoice that
 * had closed or expired. They stay in the vault until the owner sends them
 * out, so each withdrawal of the same amount to the sender takes one off the
 * list.
 *
 * `tokens` limits the list to tokens worth showing: anyone can deploy a
 * contract that emits `transfer` events naming the vault.
 */
export function findStrays(input: {
  transfers: Transfer[];
  ownEvents: RawEvent[];
  invoices: Map<bigint, Invoice>;
  cursor: Position | null;
  /** Ledger clock, in unix seconds. */
  now: number;
  tokens: Set<string>;
}): Strays {
  const settled = new Set(
    input.ownEvents
      .map(parseSettlement)
      .filter((settlement): settlement is Settlement => settlement !== null)
      .map((settlement) => positionKey(settlement.reported)),
  );
  const pending = new Map<string, bigint>();
  const open: Stray[] = [];
  const inOrder = [...input.transfers].sort((a, b) => comparePositions(a.position, b.position));
  for (const transfer of inOrder) {
    const key = positionKey(transfer.position);
    // Nothing came with a transfer of nothing, so there is nothing to send back.
    if (!input.tokens.has(transfer.token) || settled.has(key) || transfer.amount <= 0n) continue;
    const invoice = transfer.muxId === null ? null : (input.invoices.get(transfer.muxId) ?? null);
    const decision = decide(transfer, invoice, input.now);
    let reason: StrayReason;
    if (decision.action === "skip") reason = decision.reason as StrayReason;
    // The cursor only moves forward: a transfer behind it will never be settled.
    else if (input.cursor !== null && comparePositions(transfer.position, input.cursor) <= 0) reason = "passed over";
    else {
      pending.set(transfer.token, (pending.get(transfer.token) ?? 0n) + transfer.amount);
      continue;
    }
    open.push({
      key,
      ledger: transfer.ledger,
      txHash: transfer.txHash,
      token: transfer.token,
      from: transfer.from,
      amount: transfer.amount,
      muxId: transfer.muxId,
      reason,
    });
  }

  const withdrawals = input.ownEvents
    .map(parseWithdrawal)
    .filter((withdrawal) => withdrawal !== null)
    .sort((a, b) => comparePositions(a.position, b.position));
  for (const withdrawal of withdrawals) {
    const index = open.findIndex(
      (stray) =>
        stray.token === withdrawal.asset &&
        stray.from === withdrawal.to &&
        stray.amount === withdrawal.amount &&
        stray.ledger <= withdrawal.ledger,
    );
    if (index !== -1) open.splice(index, 1);
  }
  return { strays: open.reverse(), pending };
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
