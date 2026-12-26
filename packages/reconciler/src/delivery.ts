/**
 * Telling shops about paid invoices: reads a vault's `invoice_paid` events
 * and posts each one to the vault's webhook, in the order they happened.
 *
 * What is owed is read from the vault's events, not from a queue: the
 * checkpoint (`after`) names the last event the shop acknowledged, and it
 * moves only on a 2xx. So a shop that is down, a timeout after the shop
 * already took the event, or a restart of this service all end the same way:
 * the same event is sent again. A shop must expect repeats; the event's `id`
 * never changes.
 *
 * Three things could make that scheme skip a payment in silence, and each is
 * written down instead:
 *
 * - An event whose invoice cannot be read is tried again, with the
 *   checkpoint held. If it stays unreadable it is set aside (`parked`, in
 *   the same save that moves the checkpoint) so the events after it are not
 *   held up for ever, and it is tried again on every later round.
 * - An event for an invoice the vault does not show as paid is never sent.
 * - When the RPC no longer serves the ledgers after the checkpoint, a
 *   recording that covers all of them fills in; otherwise the stretch is
 *   kept as a `gap`, which the webhook's status shows.
 *
 * For a shop that sells nothing for a while the checkpoint moves on as well,
 * to the end of what a round has read, once all that was paid in it is told.
 * Otherwise every round would read all of it again, and after a week the RPC
 * would drop ledgers that had been read long before.
 *
 * The engine is driven through `DeliveryDeps`, so a test can give it a
 * ledger, a shop and a clock of its own.
 */
import {
  comparePositions,
  ledgerOf,
  mergeEvents,
  mergeRanges,
  parseEventId,
  positionKey,
  type EventScan,
  type Invoice,
  type LedgerRange,
  type Position,
  type RawEvent,
} from "../../sdk/src/index.ts";
import { errorText } from "./errors.ts";
import { paidEvent, signatureHeader, type PaidEvent } from "./webhook.ts";

/** With nothing new settled here, how often a vault's events are still read for paid invoices to tell the shop about. */
export const HOOK_CATCH_UP_MS = 60_000;
/** After a failed delivery the wait doubles each time, from the first to the last of these. A delivery that gets through starts it over. */
export const HOOK_RETRY_MS = 5000;
export const HOOK_RETRY_MAX_MS = 5 * 60_000;
/** How often an event whose invoice cannot be read is tried, checkpoint held, before it is set aside. */
export const UNREADABLE_TRIES = 6;
/** Events set aside per webhook at most. Past that the checkpoint is held, so nothing more can be passed over. */
export const MAX_PARKED = 200;
/**
 * A checkpoint that is more ledgers behind than this, some fourteen hours,
 * moves on also when nothing was paid. The RPC looks through as many for one
 * question, so a round stays one question.
 */
export const FAR_BACK = 10_000;
/** The last ledgers of a read are read again by the next one, in case the RPC served the newest one before its events. */
const OVERLAP = 3;

/** An event's index in the RPC's own cursors that stands for the end of a ledger. */
const LAST_INDEX = 0xffff_ffff;
/** The end of `ledger`, as a checkpoint: after everything in it. */
export const endOfLedger = (ledger: number): string => positionKey({ toid: (BigInt(ledger + 1) << 32n) - 1n, event: LAST_INDEX });
/** The first ledger that can hold an event after `position`: the next one when that is the end of its own. */
const ledgerAfter = ({ toid, event }: Position): number => ledgerOf({ toid: event === LAST_INDEX ? toid + 1n : toid, event });

/**
 * A paid event that could not be turned into a delivery: what the vault
 * emitted, kept so that it can be tried again without the RPC. Amounts are
 * text, as in the webhook's body; null where the event did not carry them.
 */
export interface Parked {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  /** Invoice number, as text. */
  invoice: string;
  net: string | null;
  fee: string | null;
  payout: string | null;
  /** The invoice could not be read, was not paid according to the vault, or the event lacked its amounts. */
  reason: "unreadable";
  tries: number;
  since: string;
}

/** Ledgers after a checkpoint that neither the RPC nor a recording could show. Paid invoices in them may not have been reported. */
export interface Gap {
  from: number;
  to: number;
  since: string;
}

/** Where a vault's owner asked to be told about paid invoices. */
export interface StoredWebhook {
  url: string;
  /** Signs every delivery. Handed to the owner once, when the webhook is set. */
  secret: string;
  /** Id of the last `invoice_paid` event that was delivered or set aside, or the end of a ledger up to which none is owed. Later ones are. */
  after: string;
  /** Events passed over because they could not be delivered. Still owed, and tried again. */
  parked?: Parked[];
  gap?: Gap;
}

const isText = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const UNITS = /^\d{1,39}$/;

function parseParked(raw: unknown): Parked | null {
  if (typeof raw !== "object" || raw === null) return null;
  const entry = raw as Record<string, unknown>;
  if (!isText(entry.id, /^\d{1,24}-\d{1,10}$/) || !isText(entry.invoice, /^\d{1,20}$/)) return null;
  if (typeof entry.ledger !== "number" || !Number.isInteger(entry.ledger) || entry.ledger < 0) return null;
  if (typeof entry.ledgerClosedAt !== "string" || Number.isNaN(Date.parse(entry.ledgerClosedAt))) return null;
  if (!isText(entry.txHash, /^[0-9a-f]{64}$/) || typeof entry.since !== "string") return null;
  const units = (value: unknown) => (isText(value, UNITS) ? value : null);
  return {
    id: entry.id,
    ledger: entry.ledger,
    ledgerClosedAt: entry.ledgerClosedAt,
    txHash: entry.txHash,
    invoice: entry.invoice,
    net: units(entry.net),
    fee: units(entry.fee),
    payout: isText(entry.payout, /^[GCM][A-Z2-7]{55,68}$/) ? entry.payout : null,
    reason: "unreadable",
    tries: typeof entry.tries === "number" && entry.tries >= 0 ? Math.floor(entry.tries) : 0,
    since: entry.since,
  };
}

/**
 * A webhook read from the state file, or null when it is not a whole one.
 * Throws when it is one, but an event it had set aside cannot be read back:
 * that is a payment someone is still owed word of, and dropping it, or the
 * webhook with it, would be to forget it in silence.
 */
export function parseWebhook(raw: unknown): StoredWebhook | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { url, secret, after, parked, gap } = raw as Record<string, unknown>;
  if (typeof url !== "string" || typeof secret !== "string" || !isText(after, /^\d+-\d+$/)) return null;
  const hook: StoredWebhook = { url, secret, after };
  if (Array.isArray(parked)) {
    const entries = parked.map(parseParked);
    if (!entries.every((entry): entry is Parked => entry !== null)) {
      throw new Error("holding a webhook whose list of events set aside cannot be read");
    }
    if (entries.length > 0) hook.parked = entries;
  }
  if (typeof gap === "object" && gap !== null) {
    const { from, to, since } = gap as Record<string, unknown>;
    if (typeof from === "number" && typeof to === "number" && Number.isInteger(from) && Number.isInteger(to) && from <= to) {
      hook.gap = { from, to, since: typeof since === "string" ? since : "" };
    }
  }
  return hook;
}

/** What the engine needs from the world. A test passes its own. */
export interface DeliveryDeps {
  /** What the vault emitted from `fromLedger` on, and which ledgers were really read. It may be `cut`: a round then goes on where it ends. */
  ownEvents(vaultId: string, fromLedger: number): Promise<EventScan>;
  /** The invoice as the vault holds it now, or null when the vault says there is none. */
  invoice(vaultId: string, invoiceId: bigint): Promise<Invoice | null>;
  /** POSTs and resolves with the HTTP status. Rejects when nothing answers. */
  post(url: string, headers: Record<string, string>, body: string): Promise<number>;
  /**
   * What a recording of the vault holds: the ledger ranges it read in full
   * and the vault's events in them. Null when there is none.
   */
  recorded?(vaultId: string): { ranges: LedgerRange[]; own: RawEvent[] } | null;
  /** Milliseconds, as `Date.now()` gives them. */
  now(): number;
  /** Writes the webhooks to disk. Throws when that fails. */
  save(): void;
  log(line: string): void;
}

/** What `GET /api/vaults/<id>/webhook` answers. The first three fields are the ones it always had. */
export interface DeliveryStatus {
  set: boolean;
  /** Only the host: the full address is the shop's business, and this answer is public. */
  host: string | null;
  /** The last delivery did not get through; the service keeps trying. */
  failing: boolean;
  /** Tries in a row that did not get through. */
  attempts: number;
  /** When the next try is due, in milliseconds, while one is failing. */
  nextAttemptAt: number | null;
  /** The same as milliseconds from now, for a reader whose clock is not this one's. */
  nextAttemptIn: number | null;
  /** Paid events set aside because they could not be delivered. */
  parked: number;
  /** Ledgers that could not be read, if any: paid invoices in them may not have been reported. */
  gap: { from: number; to: number } | null;
}

const short = (id: string) => `${id.slice(0, 8)}…`;

/** The event a parked entry was made from, as far as it was kept. */
function rawOfParked(vaultId: string, entry: Parked): RawEvent {
  const data: Record<string, unknown> = {};
  if (entry.net !== null) data.net = BigInt(entry.net);
  if (entry.fee !== null) data.fee = BigInt(entry.fee);
  if (entry.payout !== null) data.payout = entry.payout;
  return {
    id: entry.id,
    ledger: entry.ledger,
    ledgerClosedAt: entry.ledgerClosedAt,
    txHash: entry.txHash,
    contractId: vaultId,
    topics: ["invoice_paid", BigInt(entry.invoice)],
    data,
  };
}

function parkedOf(event: RawEvent, invoiceId: bigint, tries: number, now: number): Parked {
  const data = typeof event.data === "object" && event.data !== null ? (event.data as Record<string, unknown>) : {};
  return {
    id: event.id,
    ledger: event.ledger,
    ledgerClosedAt: event.ledgerClosedAt,
    txHash: event.txHash,
    invoice: invoiceId.toString(),
    net: typeof data.net === "bigint" ? data.net.toString() : null,
    fee: typeof data.fee === "bigint" ? data.fee.toString() : null,
    payout: typeof data.payout === "string" ? data.payout : null,
    reason: "unreadable",
    tries,
    since: new Date(now).toISOString(),
  };
}

export class Deliveries {
  /** Per vault: how many tries failed in a row, and when to look again. In memory: after a restart the first round simply tries. */
  private readonly health = new Map<string, { failures: number; nextAt: number }>();
  /** Per vault and event: how often its invoice could not be read. */
  private readonly unreadable = new Map<string, number>();

  constructor(
    private readonly hooks: Record<string, StoredWebhook>,
    private readonly deps: DeliveryDeps,
  ) {}

  status(id: string): DeliveryStatus {
    const hook = this.hooks[id];
    if (hook === undefined) return { set: false, host: null, failing: false, attempts: 0, nextAttemptAt: null, nextAttemptIn: null, parked: 0, gap: null };
    const health = this.health.get(id);
    const failing = (health?.failures ?? 0) > 0;
    const next = failing ? (health?.nextAt ?? null) : null;
    return {
      set: true,
      host: new URL(hook.url).host,
      failing,
      attempts: health?.failures ?? 0,
      nextAttemptAt: next,
      nextAttemptIn: next === null ? null : Math.max(0, next - this.deps.now()),
      parked: hook.parked?.length ?? 0,
      gap: hook.gap === undefined ? null : { from: hook.gap.from, to: hook.gap.to },
    };
  }

  /** Forgets what is remembered about a vault's tries: after its webhook was set anew or removed. */
  forget(id: string) {
    this.health.delete(id);
    for (const key of [...this.unreadable.keys()]) if (key.startsWith(`${id}|`)) this.unreadable.delete(key);
  }

  /**
   * Tells a vault's shop about every invoice paid since the last one it
   * acknowledged, oldest first. Never rejects: a round that fails is tried
   * again, later each time, and nothing after the failed event is sent.
   */
  async deliver(id: string, paidJustNow: boolean): Promise<void> {
    const { deps } = this;
    const hook = this.hooks[id];
    if (hook === undefined) return;
    const health = this.health.get(id) ?? { failures: 0, nextAt: 0 };
    if (deps.now() < health.nextAt && !(paidJustNow && health.failures === 0)) return;
    // `send` takes it out again, which shows below whether the shop was told anything in this call.
    this.health.set(id, health);
    try {
      while (await this.round(id, hook));
      if (this.hooks[id] !== hook) return;
      // An invoice was just paid, and there was nothing to tell: a node that is behind has answered. One more look follows soon, and not in a minute.
      const missed = paidJustNow && this.health.get(id) === health;
      this.health.set(id, { failures: 0, nextAt: deps.now() + (missed ? HOOK_RETRY_MS : HOOK_CATCH_UP_MS) });
    } catch (error) {
      // What went wrong at an address that was replaced meanwhile says nothing about the new one.
      if (this.hooks[id] !== hook) return;
      // Counted since the last delivery that got through, which can have been in this very round.
      const failures = (this.health.get(id)?.failures ?? 0) + 1;
      const wait = Math.min(HOOK_RETRY_MS * 2 ** (failures - 1), HOOK_RETRY_MAX_MS);
      this.health.set(id, { failures, nextAt: deps.now() + wait });
      if (failures === 1) deps.log(`${short(id)} webhook not delivered (${errorText(error)}); trying again`);
    }
  }

  /** One read of the vault's events, and what is owed of them. True when there are more to read. */
  private async round(id: string, hook: StoredWebhook): Promise<boolean> {
    const { deps } = this;
    let after = parseEventId(hook.after);
    const from = ledgerAfter(after);
    const scan = await deps.ownEvents(id, from);
    let events = scan.events;

    if (scan.startLedger > from) {
      // The RPC no longer serves the ledgers right after the checkpoint.
      const missing: LedgerRange = [from, scan.startLedger - 1];
      const recorded = deps.recorded?.(id) ?? null;
      const covered = recorded !== null && mergeRanges(recorded.ranges).some(([first, last]) => first <= missing[0] && last >= missing[1]);
      if (recorded !== null && covered) {
        events = mergeEvents(
          events,
          recorded.own.filter((event) => event.ledger <= missing[1]),
        );
      } else if (hook.gap === undefined || hook.gap.from > missing[0] || hook.gap.to < missing[1]) {
        // Widened, never narrowed: an earlier gap stays on record.
        hook.gap = {
          from: Math.min(hook.gap?.from ?? missing[0], missing[0]),
          to: Math.max(hook.gap?.to ?? missing[1], missing[1]),
          since: hook.gap?.since ?? new Date(deps.now()).toISOString(),
        };
        deps.save();
        deps.log(`${short(id)} ledgers ${missing[0]}–${missing[1]} could not be read: paid invoices in them may not have been reported to the shop`);
      }
    }

    for (const event of events) {
      const [name, invoiceId] = event.topics;
      // Other events of the vault are no business of the shop's.
      if (name !== "invoice_paid" || typeof invoiceId !== "bigint") continue;
      const position = parseEventId(event.id);
      if (comparePositions(position, after) <= 0) continue;

      const payload = await this.payload(id, event, invoiceId);
      // Its owner has removed it or set another meanwhile. The old address hears no more, and the new one goes on from the same checkpoint.
      if (this.hooks[id] !== hook) return false;
      if (payload === null) {
        const key = `${id}|${event.id}`;
        const tries = (this.unreadable.get(key) ?? 0) + 1;
        this.unreadable.set(key, tries);
        // Held here, checkpoint and all: a moment later the invoice may read.
        if (tries < UNREADABLE_TRIES) throw new Error(`invoice ${invoiceId} of event ${event.id} cannot be read as paid yet`);
        const parked = hook.parked ?? [];
        if (parked.length >= MAX_PARKED) throw new Error(`${parked.length} events are set aside already`);
        // One save writes both: the event is on record before the checkpoint has passed it.
        hook.parked = [...parked, parkedOf(event, invoiceId, tries, deps.now())];
        hook.after = event.id;
        after = position;
        deps.save();
        this.unreadable.delete(key);
        deps.log(`${short(id)} event ${event.id} for invoice ${invoiceId} set aside for review after ${tries} tries; later ones go on`);
        continue;
      }

      await this.send(id, hook, payload);
      hook.after = event.id;
      after = position;
      deps.save();
    }

    // All that was read is told now, or set aside. When the read was cut there is more, and the next one must not begin in the same place.
    const more = scan.cut === true;
    const end = more ? scan.latestLedger : scan.latestLedger - OVERLAP;
    if (more || end - ledgerOf(after) > FAR_BACK) {
      hook.after = endOfLedger(end);
      deps.save();
    }
    if (more) return true;

    // What was set aside is still owed. It is tried after the events that were in order.
    for (const entry of [...(hook.parked ?? [])]) {
      const payload = await this.payload(id, rawOfParked(id, entry), BigInt(entry.invoice));
      if (this.hooks[id] !== hook) return false;
      if (payload === null) continue;
      await this.send(id, hook, payload);
      hook.parked = (hook.parked ?? []).filter((kept) => kept.id !== entry.id);
      deps.save();
    }
    return false;
  }

  /** The webhook's body for a paid event, or null while it cannot be made: no such invoice, not paid, or amounts missing. */
  private async payload(id: string, event: RawEvent, invoiceId: bigint): Promise<PaidEvent | null> {
    const invoice = await this.deps.invoice(id, invoiceId);
    return invoice === null ? null : paidEvent(id, event, invoice);
  }

  /** One POST. Throws unless the shop answers 2xx. */
  private async send(id: string, hook: StoredWebhook, payload: PaidEvent) {
    const { deps } = this;
    const text = JSON.stringify(payload);
    const headers = {
      "Content-Type": "application/json",
      "User-Agent": "Waybill-Webhook/1",
      "Waybill-Signature": signatureHeader(hook.secret, Math.floor(deps.now() / 1000), text),
    };
    const status = await deps.post(hook.url, headers, text);
    if (status < 200 || status >= 300) throw new Error(`the shop's server answered ${status}`);
    // The shop is there. If the next event is turned away, that is the first of a new row, not one more of the last.
    this.health.delete(id);
    deps.log(`${short(id)} told the shop that invoice ${payload.invoice} is paid`);
  }
}
