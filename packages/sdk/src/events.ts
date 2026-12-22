import { Address, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";

/**
 * Where an event sits on the network. RPC event ids have the form
 * `<toid>-<index>`; the total order id packs ledger sequence, transaction
 * order and operation index. Positions compare in the order events happened.
 */
export interface Position {
  toid: bigint;
  event: number;
}

export function parseEventId(id: string): Position {
  const match = /^(\d+)-(\d+)$/.exec(id);
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error(`Not an event id: ${id}`);
  }
  return { toid: BigInt(match[1]), event: Number(match[2]) };
}

export function comparePositions(a: Position, b: Position): number {
  if (a.toid !== b.toid) return a.toid < b.toid ? -1 : 1;
  return a.event - b.event;
}

export function positionKey(position: Position): string {
  return `${position.toid}-${position.event}`;
}

/** Ledger sequence a position falls in. */
export function ledgerOf(position: Position): number {
  return Number(position.toid >> 32n);
}

/** The parts of an RPC event the parsers below look at. */
export interface RawEvent {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  /** Contract that emitted the event. */
  contractId: string;
  /** Topics and data, already converted to native values. */
  topics: unknown[];
  data: unknown;
  /**
   * The same topics and data as the network gave them, as base64 XDR. There
   * when the event was read from the RPC or from a recording, so that it can
   * be recorded without losing anything.
   */
  xdr?: { topics: string[]; value: string };
}

/** A token `transfer` event. */
export interface Transfer {
  position: Position;
  ledger: number;
  txHash: string;
  /** Token contract that emitted the event. */
  token: string;
  from: string;
  to: string;
  amount: bigint;
  /** Mux id of the destination, or null when the transfer had none. */
  muxId: bigint | null;
}

/**
 * Reads a token `transfer` event (CAP-67). The data is the bare amount for a
 * plain destination, or `{amount, to_muxed_id}` for a muxed one. Returns null
 * for anything that does not have that shape.
 */
export function parseTransfer(raw: RawEvent): Transfer | null {
  const [name, from, to] = raw.topics;
  if (name !== "transfer" || typeof from !== "string" || typeof to !== "string") {
    return null;
  }

  let amount: unknown = raw.data;
  let muxId: bigint | null = null;
  if (typeof raw.data === "object" && raw.data !== null) {
    const data = raw.data as Record<string, unknown>;
    amount = data.amount;
    // Accounts can also be muxed by text or hash memo; only numbers name invoices.
    if (typeof data.to_muxed_id === "bigint") muxId = data.to_muxed_id;
  }
  if (typeof amount !== "bigint") return null;

  return {
    position: parseEventId(raw.id),
    ledger: raw.ledger,
    txHash: raw.txHash,
    token: raw.contractId,
    from,
    to,
    amount,
    muxId,
  };
}

/** A vault `invoice_settled` event: one transfer attributed to one invoice. */
export interface Settlement {
  txHash: string;
  invoiceId: bigint;
  amount: bigint;
  /** Position of the transfer event that was reported. */
  reported: Position;
}

export function parseSettlement(raw: RawEvent): Settlement | null {
  const [name, invoiceId] = raw.topics;
  if (name !== "invoice_settled" || typeof invoiceId !== "bigint") return null;
  if (typeof raw.data !== "object" || raw.data === null) return null;
  const data = raw.data as Record<string, unknown>;
  if (
    typeof data.amount !== "bigint" ||
    typeof data.toid !== "bigint" ||
    typeof data.event !== "number"
  ) {
    return null;
  }
  return {
    txHash: raw.txHash,
    invoiceId,
    amount: data.amount,
    reported: { toid: data.toid, event: data.event },
  };
}

/** Invoice number announced by a vault `invoice_created` event. */
export function parseCreatedInvoiceId(raw: RawEvent): bigint | null {
  const [name, invoiceId] = raw.topics;
  return name === "invoice_created" && typeof invoiceId === "bigint" ? invoiceId : null;
}

/**
 * Ledger in which the vault's first invoice was created, or null when
 * `ownEvents` do not reach back that far. No transfer before it can pay an
 * invoice, so scans for payments can start there.
 */
export function firstInvoiceLedger(ownEvents: RawEvent[]): number | null {
  const first = ownEvents.find((event) => parseCreatedInvoiceId(event) === 1n);
  return first === undefined ? null : first.ledger;
}

const PAGE_SIZE = 200;
/** Most ledgers the RPC scans in one request. */
const MAX_WINDOW = 10_000;
const MIN_WINDOW = 250;
/** The RPC drops its oldest ledgers as new ones close; stay clear of the edge. */
const RETENTION_MARGIN = 10;
/** JSON-RPC code for "request exceeded processing limit threshold". */
const PROCESSING_LIMIT = -32001;

export interface EventScan {
  events: RawEvent[];
  /** First and last ledger that were read. */
  startLedger: number;
  latestLedger: number;
}

/** Ranges longer than one window are read this many windows at a time. */
const SCANS_AT_ONCE = 3;

/**
 * Reads every event matching `filters` from `fromLedger` up to the ledger
 * that was latest when the scan began, or up to `toLedger` when given,
 * oldest first.
 *
 * A start before the RPC's retention window is moved up to its oldest ledger;
 * the ledger actually used is returned. A range that ends before that window
 * reads nothing. The range is read in windows, a few at a time, and a window
 * the RPC finds too expensive is retried at half the size.
 *
 * Behind one address there can be several nodes, and one that is behind
 * answers with what it has, without an error. The read then ends where that
 * answer stopped: `latestLedger` says so, and no event after it is returned,
 * so a caller never acts on a later event before an earlier one was read.
 */
export async function fetchEvents(
  server: rpc.Server,
  filters: rpc.Api.EventFilter[],
  fromLedger: number,
  toLedger?: number,
): Promise<EventScan> {
  const health = await server.getHealth();
  const oldest = health.oldestLedger + RETENTION_MARGIN;
  const latestLedger = Math.min(toLedger ?? health.latestLedger, health.latestLedger);
  if (latestLedger < oldest) return { events: [], startLedger: oldest, latestLedger };
  const startLedger = Math.min(Math.max(fromLedger, oldest), latestLedger);

  // Windows do not overlap, so reading several at once finds each event once.
  const windows: [number, number][] = [];
  for (let first = startLedger; first <= latestLedger; first += MAX_WINDOW) {
    windows.push([first, Math.min(first + MAX_WINDOW - 1, latestLedger)]);
  }
  const found: RawEvent[][] = [];
  for (let index = 0; index < windows.length; index += SCANS_AT_ONCE) {
    const batch = windows.slice(index, index + SCANS_AT_ONCE);
    const scans = await Promise.all(batch.map(([first, last]) => scanWindow(server, filters, first, last)));
    for (const { events, stoppedAt } of scans) {
      found.push(events);
      if (stoppedAt !== null) return { events: found.flat(), startLedger, latestLedger: stoppedAt };
    }
  }
  return { events: found.flat(), startLedger, latestLedger };
}

/**
 * Every matching event in ledgers `first` to `last`, both of which the RPC
 * serves, oldest first. `stoppedAt` is the ledger they end at when a node
 * that had not got to `last` answered, and null when all of them were read.
 */
async function scanWindow(
  server: rpc.Server,
  filters: rpc.Api.EventFilter[],
  first: number,
  last: number,
): Promise<{ events: RawEvent[]; stoppedAt: number | null }> {
  const seen = new Set<string>();
  const events: RawEvent[] = [];
  let start = first;
  let size = MAX_WINDOW;
  while (start <= last) {
    // `endLedger` is exclusive.
    const end = Math.min(start + size, last + 1);
    let page: rpc.Api.GetEventsResponse;
    try {
      page = await server.getEvents({ filters, startLedger: start, endLedger: end, limit: PAGE_SIZE });
    } catch (error) {
      const code = (error as { code?: number } | null)?.code;
      if (code !== PROCESSING_LIMIT || size <= MIN_WINDOW) throw error;
      size = Math.max(MIN_WINDOW, Math.floor(size / 2));
      continue;
    }

    for (const event of page.events) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      events.push({
        id: event.id,
        ledger: event.ledger,
        ledgerClosedAt: event.ledgerClosedAt,
        txHash: event.txHash,
        contractId: event.contractId?.contractId() ?? "",
        topics: event.topic.map((topic) => scValToNative(topic)),
        data: scValToNative(event.value),
        xdr: { topics: event.topic.map((topic) => topic.toXDR("base64")), value: event.value.toXDR("base64") },
      });
    }

    const newest = page.events.at(-1);
    if (page.events.length < PAGE_SIZE || newest === undefined) {
      if (page.latestLedger < end - 1) return { events, stoppedAt: page.latestLedger };
      start = end;
      size = Math.min(MAX_WINDOW, size * 2);
    } else if (newest.ledger > start) {
      // A full page: the window was cut short. Read on from the last ledger
      // seen, which may have more events than fitted on the page.
      start = newest.ledger;
    } else {
      throw new Error(`More than ${PAGE_SIZE} matching events in ledger ${start}`);
    }
  }
  return { events, stoppedAt: null };
}

/** Matches token `transfer` events whose destination is `vaultId`, from any token. */
export function transfersTo(vaultId: string): rpc.Api.EventFilter {
  return {
    type: "contract",
    topics: [
      [
        nativeToScVal("transfer", { type: "symbol" }).toXDR("base64"),
        "*",
        new Address(vaultId).toScVal().toXDR("base64"),
        "**",
      ],
    ],
  };
}

/** Matches everything the vault itself emitted. */
export function emittedBy(vaultId: string): rpc.Api.EventFilter {
  return { type: "contract", contractIds: [vaultId] };
}

/**
 * Matches what the vault emitted about one invoice. Every invoice event has
 * two topics, its name and the invoice number.
 */
export function aboutInvoice(vaultId: string, invoiceId: bigint): rpc.Api.EventFilter {
  return {
    type: "contract",
    contractIds: [vaultId],
    topics: [["*", nativeToScVal(invoiceId, { type: "u64" }).toXDR("base64")]],
  };
}

/** Funds outside of invoices that the owner sent out of the vault. */
export interface Withdrawal {
  position: Position;
  ledger: number;
  txHash: string;
  /** Token contract of the funds. */
  asset: string;
  to: string;
  amount: bigint;
}

/** Reads a vault `unallocated_withdrawn` event. */
export function parseWithdrawal(raw: RawEvent): Withdrawal | null {
  const [name, asset] = raw.topics;
  if (name !== "unallocated_withdrawn" || typeof asset !== "string") return null;
  if (typeof raw.data !== "object" || raw.data === null) return null;
  const data = raw.data as Record<string, unknown>;
  if (typeof data.to !== "string" || typeof data.amount !== "bigint") return null;
  return {
    position: parseEventId(raw.id),
    ledger: raw.ledger,
    txHash: raw.txHash,
    asset,
    to: data.to,
    amount: data.amount,
  };
}
