// A recording of a vault's history: the events the vault emitted and the
// token transfers into it, kept as the RPC gave them.
//
// The RPC serves about seven days of events. After that a vault still says
// which invoices are paid, but the events that show how are gone from it. A
// recording made while they were served keeps them: every event with its
// transaction hash, its topics and value as XDR, and the ledger ranges that
// were read in full.
//
// A recording proves nothing by itself. Whoever made it could have left
// events out or made some up. What it gives is something to check: each
// event names its transaction, which anyone can open in an explorer or ask
// an archive node for. Code that uses a recording says so in its result.
import { rpc, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";

import {
  comparePositions,
  emittedBy,
  fetchEvents,
  firstInvoiceLedger,
  parseEventId,
  parseTransfer,
  transfersTo,
  type RawEvent,
} from "./events.ts";

/** One event as the network gave it. Topics and value are base64 XDR. */
export interface RecordedEvent {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  /** Contract that emitted the event. */
  contractId: string;
  topics: string[];
  value: string;
}

/** First and last ledger of a range, both included. */
export type LedgerRange = [from: number, to: number];

export interface Recording {
  v: 1;
  vault: string;
  networkPassphrase: string;
  /**
   * Ledger ranges that were read in full and are held in full, oldest
   * first. They neither overlap nor touch: a gap between two of them is a
   * stretch nobody recorded.
   */
  ranges: LedgerRange[];
  /** When the recording was last added to. */
  recordedAt: string;
  /** What the vault emitted, oldest first. */
  own: RecordedEvent[];
  /** Token transfers into the vault, from any token, oldest first. */
  transfers: RecordedEvent[];
  /** True once the recording was full and stopped growing. Its ranges end where it stopped. */
  truncated: boolean;
}

/** Events a recording holds at most. A vault that gets more than this is recorded up to here. */
export const MAX_RECORDED_EVENTS = 2000;
/** Ledgers read again when a recording is carried on, in case the RPC served the newest one before its events. */
const OVERLAP = 3;

const MAX_TOPICS = 8;
/** More than an event can have: all those of a transaction come to at most 16,384 bytes on testnet, 21,848 of these. */
const MAX_XDR_CHARS = 65_536;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** `ranges` in order, with those that overlap or touch joined. */
export function mergeRanges(ranges: LedgerRange[]): LedgerRange[] {
  const merged: LedgerRange[] = [];
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last !== undefined && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/** Whether `ledger` lies in one of `ranges`. */
export const covers = (ranges: LedgerRange[], ledger: number): boolean =>
  ranges.some(([from, to]) => ledger >= from && ledger <= to);

/** The event with its topics and value decoded. Throws when they are not XDR. */
export function rawOf(event: RecordedEvent): RawEvent {
  return {
    id: event.id,
    ledger: event.ledger,
    ledgerClosedAt: event.ledgerClosedAt,
    txHash: event.txHash,
    contractId: event.contractId,
    topics: event.topics.map((topic) => scValToNative(xdr.ScVal.fromXDR(topic, "base64"))),
    data: scValToNative(xdr.ScVal.fromXDR(event.value, "base64")),
    xdr: { topics: event.topics, value: event.value },
  };
}

/** The event as a recording keeps it, or null when it does not carry its XDR. */
export function recordedOf(event: RawEvent): RecordedEvent | null {
  if (event.xdr === undefined) return null;
  return {
    id: event.id,
    ledger: event.ledger,
    ledgerClosedAt: event.ledgerClosedAt,
    txHash: event.txHash,
    contractId: event.contractId,
    topics: event.xdr.topics,
    value: event.xdr.value,
  };
}

const byPosition = (a: { id: string }, b: { id: string }) => comparePositions(parseEventId(a.id), parseEventId(b.id));

/** Events from the RPC and from a recording as one list: each once, the RPC's copy kept, in the order they happened. */
export function mergeEvents(live: RawEvent[], recorded: RawEvent[]): RawEvent[] {
  const byId = new Map<string, RawEvent>();
  for (const event of recorded) byId.set(event.id, event);
  for (const event of live) byId.set(event.id, event);
  return [...byId.values()].sort(byPosition);
}

export function emptyRecording(vault: string, networkPassphrase: string): Recording {
  return { v: 1, vault, networkPassphrase, ranges: [], recordedAt: new Date(0).toISOString(), own: [], transfers: [], truncated: false };
}

/**
 * `recording` with what one read found. `range` is the ledgers that read
 * covered in full. Events already held are not added twice. One that could
 * not be read back is left out: with it the whole recording would be refused.
 *
 * A recording that would grow past `max` events is left as it is and marked
 * truncated: it never claims a range it does not hold in full.
 */
export function addToRecording(
  recording: Recording,
  read: { range: LedgerRange; own: RawEvent[]; transfers: RawEvent[] },
  now: Date,
  max = MAX_RECORDED_EVENTS,
): Recording {
  if (recording.truncated) return recording;
  const add = (held: RecordedEvent[], found: RawEvent[]) => {
    const byId = new Map(held.map((event) => [event.id, event]));
    for (const event of found) {
      const recorded = recordedOf(event);
      if (recorded !== null && parseEvent(recorded) !== null) byId.set(recorded.id, recorded);
    }
    return [...byId.values()].sort(byPosition);
  };
  const own = add(recording.own, read.own);
  const transfers = add(recording.transfers, read.transfers);
  if (own.length + transfers.length > max) return { ...recording, truncated: true };
  return {
    ...recording,
    ranges: mergeRanges([...recording.ranges, read.range]),
    recordedAt: now.toISOString(),
    own,
    transfers,
  };
}

function parseEvent(raw: unknown): RecordedEvent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { id, ledger, ledgerClosedAt, txHash, contractId, topics, value } = raw as Record<string, unknown>;
  if (typeof id !== "string" || !/^\d{1,24}-\d{1,10}$/.test(id)) return null;
  if (typeof ledger !== "number" || !Number.isInteger(ledger) || ledger < 0) return null;
  if (typeof ledgerClosedAt !== "string" || ledgerClosedAt.length > 40 || Number.isNaN(Date.parse(ledgerClosedAt))) return null;
  if (typeof txHash !== "string" || !/^[0-9a-f]{64}$/.test(txHash)) return null;
  if (typeof contractId !== "string" || !StrKey.isValidContract(contractId)) return null;
  const isXdr = (text: unknown): text is string => typeof text === "string" && text.length <= MAX_XDR_CHARS && BASE64.test(text);
  if (!Array.isArray(topics) || topics.length > MAX_TOPICS || !topics.every(isXdr) || !isXdr(value)) return null;
  const event: RecordedEvent = { id, ledger, ledgerClosedAt, txHash, contractId, topics, value };
  try {
    rawOf(event); // it has to decode, or nothing can be made of it later
  } catch {
    return null;
  }
  return event;
}

/**
 * A recording read from a file or a server, or null when it is not one. It
 * comes from someone else, so every field is checked, and a recording with
 * even one event that does not decode is refused whole.
 */
export function parseRecording(raw: unknown): Recording | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { v, vault, networkPassphrase, ranges, recordedAt, own, transfers, truncated } = raw as Record<string, unknown>;
  if (v !== 1 || typeof vault !== "string" || !StrKey.isValidContract(vault)) return null;
  if (typeof networkPassphrase !== "string" || networkPassphrase.length > 100) return null;
  if (typeof recordedAt !== "string" || Number.isNaN(Date.parse(recordedAt))) return null;
  if (!Array.isArray(ranges) || ranges.length > 1000 || !Array.isArray(own) || !Array.isArray(transfers)) return null;
  if (own.length + transfers.length > MAX_RECORDED_EVENTS) return null;
  const isRange = (range: unknown): range is LedgerRange =>
    Array.isArray(range) &&
    range.length === 2 &&
    range.every((ledger) => typeof ledger === "number" && Number.isInteger(ledger) && ledger >= 0) &&
    (range[0] as number) <= (range[1] as number);
  if (!ranges.every(isRange)) return null;

  const events = (list: unknown[]): RecordedEvent[] | null => {
    const parsed = list.map(parseEvent);
    return parsed.every((event): event is RecordedEvent => event !== null) ? parsed.sort(byPosition) : null;
  };
  const ownEvents = events(own);
  const transferEvents = events(transfers);
  if (ownEvents === null || transferEvents === null) return null;
  return {
    v: 1,
    vault,
    networkPassphrase,
    ranges: mergeRanges(ranges.map(([from, to]): LedgerRange => [from, to])),
    recordedAt,
    own: ownEvents,
    transfers: transferEvents,
    truncated: truncated === true,
  };
}

/** A recording's events, decoded. */
export function recordedEvents(recording: Recording): { own: RawEvent[]; transfers: RawEvent[] } {
  return { own: recording.own.map(rawOf), transfers: recording.transfers.map(rawOf) };
}

/**
 * Records a vault from the network: makes a recording, or carries `existing`
 * on from where it stopped. Read-only, and anyone can record any vault.
 *
 * The first read goes back to the vault's first invoice, or as far as the
 * RPC serves. Later ones read only what closed since. A recording that was
 * not carried on for longer than the RPC keeps events gets a gap, which its
 * ranges show. When no ledger could be read, the recording comes back as it
 * was; a new one then has no ranges.
 */
export async function recordVault(
  server: rpc.Server,
  networkPassphrase: string,
  vaultId: string,
  existing: Recording | null = null,
  now = new Date(),
): Promise<Recording> {
  const base = existing ?? emptyRecording(vaultId, networkPassphrase);
  if (base.truncated) return base;
  const last = base.ranges.at(-1);
  const own = await fetchEvents(server, [emittedBy(vaultId)], last === undefined ? 0 : Math.max(0, last[1] + 1 - OVERLAP));
  // No payment can be older than the first invoice, so the first read of
  // transfers starts there when that ledger is in view.
  const transfersFrom = last === undefined ? (firstInvoiceLedger(own.events) ?? own.startLedger) : own.startLedger;
  const incoming = await fetchEvents(server, [transfersTo(vaultId)], transfersFrom, own.latestLedger);
  // Only the ledgers both reads covered. The second can be answered by a node
  // that is behind the first, and an RPC that was just built serves none yet.
  const from = Math.max(own.startLedger, incoming.startLedger);
  const to = Math.min(own.latestLedger, incoming.latestLedger);
  if (to < from) return base;
  return addToRecording(
    base,
    {
      range: [from, to],
      own: own.events,
      transfers: incoming.events.filter((event) => parseTransfer(event)?.to === vaultId),
    },
    now,
  );
}
