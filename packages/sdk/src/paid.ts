// Which invoices were paid, read straight from the ledger.
//
// A vault emits one `invoice_paid` event per paid invoice, and a public RPC
// serves those for about seven days, to anyone. The webhook a shop gets is
// that event, brought over by Waybill's service. A shop that was down reads
// what it missed by itself: `paidSince` needs no key and no server of
// Waybill's, and gives the same `PaidEvent`, with the same `id`, as the
// webhook carries. So it goes to the handler the webhook goes to.
//
// It has to be an RPC the shop trusts. The vault's word that an invoice is
// paid comes from the same one as the events, so one that lies can have a shop
// ship what nobody paid for.
//
// The service finds what a webhook is owed in the same way (`Deliveries` in
// the reconciler), and both keep the same rules: an event counts only when the
// vault itself says that the invoice is paid, a recording is believed only for
// ledgers the RPC has dropped, and what could not be read is said, never
// passed over in silence. A test runs the two on one ledger. They differ in
// one thing: a recording with a hole in it is of no use to the service, and
// here it gives what it holds, next to a `gap` for what it does not.
import { rpc, scValToNative, StrKey } from "@stellar/stellar-sdk";

import { MAX_INVOICE_ID } from "./address.ts";
import type { Chain } from "./chain.ts";
import {
  comparePositions,
  emittedBy,
  fetchEvents,
  firstInvoiceLedger,
  ledgerOf,
  parseEventId,
  type Position,
  type RawEvent,
} from "./events.ts";
import { mergeEvents, mergeRanges, recordedEvents, type LedgerRange, type Recording } from "./recording.ts";
import { Vault, type Invoice } from "./vault.ts";

/** What a shop's server is sent when an invoice is paid. Amounts are text, in the asset's smallest unit. */
export interface PaidEvent {
  /** The same for every delivery of this event. Use it to ignore repeats. */
  id: string;
  type: "invoice.paid";
  vault: string;
  /** Invoice number, as text. */
  invoice: string;
  /** Token contract the invoice was paid in. */
  asset: string;
  /**
   * What the invoice asked for. Not what was received: a payer who sent too
   * much paid `net` + `fee`, which is then more than this.
   */
  amount: string;
  /** What was released: `net` to the payout address and `fee` to the fee account. */
  net: string;
  fee: string;
  payout: string;
  ledger: number;
  /** The transaction that marked the invoice paid and released the funds. */
  tx: string;
  paidAt: string;
}

/**
 * The event to send for a vault's `invoice_paid` event, or null when `raw`
 * is not one, lacks its amounts, or `invoice` is not paid according to the
 * vault. The last check is what makes an event from a recording safe to
 * send: the vault itself has to agree that the invoice is paid.
 */
export function paidEvent(vaultId: string, raw: RawEvent, invoice: Invoice): PaidEvent | null {
  const [name, invoiceId] = raw.topics;
  if (name !== "invoice_paid" || typeof invoiceId !== "bigint") return null;
  if (invoice.status !== "Paid") return null;
  if (typeof raw.data !== "object" || raw.data === null) return null;
  const data = raw.data as Record<string, unknown>;
  if (typeof data.net !== "bigint" || typeof data.fee !== "bigint" || typeof data.payout !== "string") return null;
  return {
    id: raw.id,
    type: "invoice.paid",
    vault: vaultId,
    invoice: invoiceId.toString(),
    asset: invoice.asset,
    amount: invoice.amount.toString(),
    net: data.net.toString(),
    fee: data.fee.toString(),
    payout: data.payout,
    ledger: raw.ledger,
    tx: raw.txHash,
    paidAt: raw.ledgerClosedAt,
  };
}

const isText = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const UNITS = /^\d{1,39}$/;

/**
 * The event in a webhook's body, or null when the body is not a whole
 * `invoice.paid` event. Every field is checked, and one that does not belong
 * there is left behind. This says nothing about who sent the body: that is
 * the signature's part (`verifyWebhook` in `server.ts`).
 */
export function readPaidEvent(body: string): PaidEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const event = raw as Record<string, unknown>;
  if (event.type !== "invoice.paid") return null;
  if (!isText(event.id, /^\d{1,24}-\d{1,10}$/) || !isText(event.invoice, /^\d{1,20}$/)) return null;
  if (typeof event.vault !== "string" || !StrKey.isValidContract(event.vault)) return null;
  if (typeof event.asset !== "string" || !StrKey.isValidContract(event.asset)) return null;
  if (!isText(event.amount, UNITS) || !isText(event.net, UNITS) || !isText(event.fee, UNITS)) return null;
  if (!isText(event.payout, /^[GCM][A-Z2-7]{55,68}$/)) return null;
  if (typeof event.ledger !== "number" || !Number.isInteger(event.ledger) || event.ledger < 0) return null;
  if (!isText(event.tx, /^[0-9a-f]{64}$/)) return null;
  if (!isText(event.paidAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/)) return null;
  return {
    id: event.id,
    type: "invoice.paid",
    vault: event.vault,
    invoice: event.invoice,
    asset: event.asset,
    amount: event.amount,
    net: event.net,
    fee: event.fee,
    payout: event.payout,
    ledger: event.ledger,
    tx: event.tx,
    paidAt: event.paidAt,
  };
}

/* ------------------------------------------------------- from the ledger */

export interface PaidSinceOptions {
  /**
   * A recording of the vault (`recordVault`), for what the RPC no longer
   * serves. One of another vault or network is not used. Take one you trust:
   * of an event in it, the vault confirms that the invoice is paid and no more.
   */
  recording?: Recording | null;
  /** Last ledger to read. The newest one unless given. */
  toLedger?: number;
}

/** What `paidSince` found, and what it could not show. */
export interface PaidSince {
  /** Every invoice paid after the old checkpoint, oldest first. The vault itself shows each one as paid. */
  events: PaidEvent[];
  /**
   * How far this got. Store it once the events are handled, and pass it as
   * `after` next time. It has the form of an event id and moves on also when
   * nothing was paid, so a quiet week does not leave it behind what the RPC
   * serves.
   */
  checkpoint: string;
  /**
   * Ledgers before the new checkpoint that neither the RPC nor the recording
   * could show, from the first such ledger to the last. An invoice paid in
   * them is not in `events`, and no later call will bring it: write this down,
   * and ask the vault (`Vault.invoice`) about the orders still open from then.
   */
  gap: LedgerRange | null;
  /** How many of `events` only the recording vouches for: the RPC has dropped their ledgers. */
  fromRecording: number;
  /**
   * How many events were left out because no paid invoice can be read from
   * them: their data does not decode or lacks the amounts, a field is not
   * what it has to be (`readPaidEvent`), or another contract emitted them. A
   * Waybill vault makes none, so a number here says that the contract, the RPC
   * or the recording is not what it should be.
   */
  unreadable: number;
  /**
   * The first event whose invoice the vault did not show as paid, or null.
   * `events` and the checkpoint end before it, so nothing is lost: the next
   * call starts there again. A node that is behind the others causes this for
   * a moment. If it stays, the recording or the RPC made the event up: a vault
   * never takes back that an invoice is paid.
   */
  unconfirmed: { id: string; invoice: string } | null;
  /** First and last ledger the RPC was read for. Null when it serves none of those asked for. */
  read: LedgerRange | null;
}

/** Before every event there is. */
const BEGINNING: Position = { toid: 0n, event: 0 };
const LAST_INDEX = 0xffff_ffff;
/** Ledgers at the end of a read that the next one reads again, in case the RPC served the newest one before its events. */
const OVERLAP = 3;
/** Invoices the vault is asked about at the same time. */
const ASKED_AT_ONCE = 5;
/** A node can be a few ledgers behind the one a checkpoint came from. One this far behind would not answer at all. */
const MOST_BEHIND = 100;

/** The end of `ledger`, as a position: after everything in it. The RPC's own cursors have this form. */
const endOf = (ledger: number): Position => ({ toid: (BigInt(ledger + 1) << 32n) - 1n, event: LAST_INDEX });

/** The first ledger that can hold an event after `position`. That is the next one when `position` is the end of its own. */
const ledgerAfter = ({ toid, event }: Position): number => ledgerOf({ toid: event === LAST_INDEX ? toid + 1n : toid, event });

const later = (a: Position, b: Position): Position => (comparePositions(a, b) < 0 ? b : a);

/** A position as the RPC writes an event's id. */
const eventId = ({ toid, event }: Position): string => `${toid.toString().padStart(19, "0")}-${event.toString().padStart(10, "0")}`;

/** From the first to the last ledger of `stretch` that `ranges` leave out, or null when they cover all of it. */
function uncovered([first, last]: LedgerRange, ranges: LedgerRange[]): LedgerRange | null {
  const merged = mergeRanges(ranges);
  const holding = (ledger: number) => merged.find(([from, to]) => ledger >= from && ledger <= to);
  const from = (holding(first)?.[1] ?? first - 1) + 1;
  const to = (holding(last)?.[0] ?? last + 1) - 1;
  return from > to ? null : [from, to];
}

function decodes(event: rpc.Api.EventResponse): boolean {
  try {
    for (const value of [...event.topic, event.value]) scValToNative(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * `server`, except that the ids of the events it gives that do not decode go
 * into `odd`. `fetchEvents` leaves those out without a word, because one of
 * them must not end a read. Whoever asked what was paid is told.
 */
function noting(server: rpc.Server, odd: Set<string>): rpc.Server {
  const noted: rpc.Server = Object.create(server);
  noted.getEvents = async (ask) => {
    const page = await server.getEvents(ask);
    for (const event of page.events) if (!decodes(event)) odd.add(event.id);
    return page;
  };
  return noted;
}

/** Where to start without a checkpoint: the first ledger an invoice can have been paid in. None at all for a vault that has no invoice yet. */
async function firstLedger(vault: Vault, known: RawEvent[]): Promise<number> {
  const opened = firstInvoiceLedger(known);
  if (opened !== null) return opened;
  return (await vault.nextInvoiceId()) === 1n ? Infinity : 1;
}

/** The invoice that `raw`, an `invoice_paid` event, names, or null when it is not an event of `vaultId` about one. */
function invoiceNamed(raw: RawEvent, vaultId: string): bigint | null {
  const id = raw.topics[1];
  return raw.contractId === vaultId && typeof id === "bigint" && id >= 1n && id <= MAX_INVOICE_ID ? id : null;
}

/** What `ask` answers for each item, a few of them at a time, in the order of the items. */
async function askAll<T, R>(items: T[], ask: (item: T) => Promise<R>): Promise<R[]> {
  const answers: R[] = [];
  for (let index = 0; index < items.length; index += ASKED_AT_ONCE) {
    answers.push(...(await Promise.all(items.slice(index, index + ASKED_AT_ONCE).map(ask))));
  }
  return answers;
}

/** Asks the vault about each of these `invoice_paid` events, and ends at the first whose invoice it does not call paid. */
async function confirm(vault: Vault, paid: RawEvent[]): Promise<Pick<PaidSince, "events" | "unreadable" | "unconfirmed">> {
  const named = paid.flatMap((raw) => {
    const invoiceId = invoiceNamed(raw, vault.id);
    return invoiceId === null ? [] : [{ raw, invoiceId }];
  });
  const invoices = await askAll(named, ({ invoiceId }) => vault.invoice(invoiceId));

  const events: PaidEvent[] = [];
  let unreadable = paid.length - named.length;
  for (const [index, { raw, invoiceId }] of named.entries()) {
    const invoice = invoices[index];
    if (invoice?.status !== "Paid") return { events, unreadable, unconfirmed: { id: raw.id, invoice: invoiceId.toString() } };
    // Its hash and its time are the RPC's own text. It goes to the handler a webhook's event goes to, so it is checked as one.
    const event = readPaidEvent(JSON.stringify(paidEvent(vault.id, raw, invoice)));
    if (event === null) unreadable += 1;
    else events.push(event);
  }
  return { events, unreadable, unconfirmed: null };
}

/**
 * The invoices of a vault that were paid after `after`, read from the ledger:
 * what a shop that was down has yet to ship. Read-only. Give it an RPC you
 * trust: that one is believed about the events and about the vault alike.
 *
 *   const { events, checkpoint, gap } = await paidSince(new Chain(), VAULT, last);
 *   for (const event of events) await onPaid(event); // what your webhook calls
 *   if (gap !== null) await noteDown(gap); // nobody could show these ledgers: ask the vault about the orders still open from then
 *   await store(checkpoint); // last: no later call brings back what lies before it
 *
 * `after` is the checkpoint of the last call, or the `id` of the last event
 * that was handled; that event is not given again. Null goes back as far as
 * there is something to read. A shop that also has a webhook gets some events
 * both ways, so `onPaid` has to make a repeat harmless, as it does anyway.
 *
 * Rejects when the RPC does not answer. Nothing has moved then: ask again
 * with the same `after`.
 */
export async function paidSince(chain: Chain, vaultId: string, after: string | null, options: PaidSinceOptions = {}): Promise<PaidSince> {
  if (!StrKey.isValidContract(vaultId)) throw new Error(`Not a contract id: ${vaultId}`);
  const vault = new Vault(chain, vaultId);
  const start = after === null ? BEGINNING : parseEventId(after);
  const isNew = (id: string) => comparePositions(parseEventId(id), start) > 0;

  const odd = new Set<string>();
  const live = await fetchEvents(noting(chain.server, odd), [emittedBy(vaultId)], ledgerAfter(start), options.toLedger);
  const { startLedger, latestLedger } = live;
  const served = latestLedger >= startLedger;
  // Nothing in view because the caller asked for older ledgers is an answer. An RPC that was just set up has none to give.
  if (!served && latestLedger !== options.toLedger) throw new Error("The RPC gave no ledger to read; ask again later, or ask another one");
  // Read from there, nothing would ever be new, and nobody would be told why.
  if (options.toLedger === undefined && ledgerOf(start) > latestLedger + MOST_BEHIND) {
    throw new Error(`The checkpoint is in ledger ${ledgerOf(start)} and this network is at ${latestLedger}: it is from another network, or from before a reset`);
  }

  // For the ledgers the RPC serves, only the RPC is believed.
  const { recording } = options;
  const usable = recording?.vault === vaultId && recording.networkPassphrase === chain.networkPassphrase ? recording : null;
  const old = usable === null ? [] : recordedEvents(usable).own.filter((event) => event.ledger < startLedger && event.ledger <= latestLedger);
  const known = mergeEvents(live.events, old);
  const undecoded = [...odd].filter((id) => isNew(id) && ledgerOf(parseEventId(id)) <= latestLedger).length;

  const { events, unreadable, unconfirmed } = await confirm(
    vault,
    known.filter((event) => event.topics[0] === "invoice_paid" && isNew(event.id)),
  );

  // Every ledger up to `end` was read, or lies in the gap.
  const end = unconfirmed === null ? latestLedger : ledgerOf(parseEventId(unconfirmed.id)) - 1;
  const first = after === null ? await firstLedger(vault, known) : ledgerAfter(start);
  const gap = uncovered([first, Math.min(startLedger - 1, end)], usable?.ranges ?? []);

  // Never back: a node that is behind the last one asked has less to show, not more.
  const last = events.at(-1);
  const reached = later(later(start, endOf(Math.min(end, latestLedger - OVERLAP))), last === undefined ? BEGINNING : parseEventId(last.id));

  return {
    events,
    checkpoint: eventId(reached),
    gap,
    fromRecording: events.filter((event) => event.ledger < startLedger).length,
    unreadable: unreadable + undecoded,
    unconfirmed,
    read: served ? [startLedger, latestLedger] : null,
  };
}
