import {
  comparePositions,
  covers,
  emittedBy,
  fetchEvents,
  firstInvoiceLedger,
  held,
  ledgerOf,
  mergeEvents,
  mergeRanges,
  parseEventId,
  parseSettlement,
  parseTransfer,
  parseWithdrawal,
  positionKey,
  recordedEvents,
  transfersTo,
  type EventScan,
  type Invoice,
  type LedgerRange,
  type Position,
  type RawEvent,
  type Recording,
  type Settlement,
  type Transfer,
  type Vault,
  type Withdrawal,
} from "../../sdk/src/index.ts";
import { openingsOf, sentBack, whyNotCounted, type SkipReason } from "./decide.ts";

export interface Finding {
  /** A mismatch means the vault's books disagree with the ledger. */
  level: "mismatch" | "note";
  message: string;
}

export interface AuditInput {
  /** Every token transfer into the vault inside the window. */
  transfers: Transfer[];
  /** Every `invoice_settled` event the vault emitted inside the window. */
  settlements: Settlement[];
  invoices: Map<bigint, Invoice>;
  /** Per asset, what the vault says it holds for invoices. */
  allocated: Map<string, bigint>;
  /** The vault's cursor. */
  cursor: Position | null;
  /** First ledger of the window. */
  scannedFrom: number;
  /**
   * The ledger ranges that were read, when they are not simply everything
   * from `scannedFrom` on: a recording can leave a gap before what the RPC
   * serves.
   */
  ranges?: LedgerRange[];
  /** True when what was read reaches back to the vault's first invoice without a gap. */
  complete: boolean;
  /** When it does not: the ledgers since that invoice that nobody read (`unreadLedgers`). */
  gaps?: LedgerRange[];
  /**
   * What an audit of a whole vault has besides. Left out by one of a single
   * invoice, which then says of a transfer that no settlement counts only
   * whether the cursor has passed it, and checks no totals.
   */
  vault?: VaultReading;
  /** For an audit of a single invoice: what the vault emitted about it, which shows where it was opened. */
  events?: RawEvent[];
  /**
   * True when the vault went on settling while it was read. What it emitted
   * and what it says of itself are then from two moments, and not held
   * against each other: anyone can keep a vault busy with small payments, and
   * that must not look like a fault in its books.
   */
  moving?: boolean;
}

export interface VaultReading {
  /** Everything the vault emitted inside the window. */
  events: RawEvent[];
  /** The ledger clock, in unix seconds. */
  now: number;
  /** Per asset, what the vault holds outside invoices, and the ledger as of which it says so. */
  outside: Map<string, { amount: bigint; ledger: number }>;
}

/**
 * Checks the reconciler's work against the ledger, without trusting it.
 *
 * Every settlement must point at a real transfer that was addressed to that
 * invoice, in that invoice's asset, for that amount. Each invoice's received
 * total and each asset's allocated total must also add up. That takes every
 * settlement there was, and they can all be in view although nobody read some
 * of the ledgers (`unexplained`).
 *
 * All of that can hold and a customer still have paid for nothing: a report
 * that was never made is not a false one. So with `input.vault` it also takes
 * the transfers that no settlement counts, and says of each why, by the rules
 * the reconciler goes by. One that had to be counted, and was passed over, is
 * a mismatch, and so is one that was counted after its money had gone back.
 */
export function audit(input: AuditInput): Finding[] {
  const findings: Finding[] = [];
  const mismatch = (message: string) => findings.push({ level: "mismatch", message });
  const note = (message: string) => findings.push({ level: "note", message });

  const transferAt = new Map(input.transfers.map((t) => [positionKey(t.position), t]));
  const openings = openingsOf(input.vault?.events ?? input.events ?? []);
  const settledAt = new Set<string>();

  for (const settlement of input.settlements) {
    const key = positionKey(settlement.reported);
    const label = `Settlement ${settlement.txHash.slice(0, 8)}… for invoice ${settlement.invoiceId}`;

    if (settledAt.has(key)) {
      mismatch(`${label} reports event ${key}, which was already settled.`);
      continue;
    }
    settledAt.add(key);

    const opened = openings.get(settlement.invoiceId);
    if (opened !== undefined && comparePositions(settlement.reported, opened) < 0) {
      mismatch(`${label} reports event ${key}, from before the invoice was opened, which is no payment of it.`);
    }
    const transfer = transferAt.get(key);
    if (transfer === undefined) {
      const ledger = ledgerOf(settlement.reported);
      if (ledger < input.scannedFrom) {
        note(`${label} reports event ${key}, which is older than the window and was not checked.`);
      } else if (input.ranges !== undefined && !covers(input.ranges, ledger)) {
        note(`${label} reports event ${key}, which lies in ledgers that were not read, and was not checked.`);
      } else {
        mismatch(`${label} reports event ${key}, but no transfer into the vault exists there.`);
      }
      continue;
    }
    if (transfer.muxId !== settlement.invoiceId) {
      const target = transfer.muxId === null ? "no invoice" : `invoice ${transfer.muxId}`;
      mismatch(`${label} used a transfer that was addressed to ${target}.`);
    }
    if (transfer.amount !== settlement.amount) {
      mismatch(`${label} reports ${settlement.amount}, but the transfer moved ${transfer.amount}.`);
    }
    const invoice = input.invoices.get(settlement.invoiceId);
    if (invoice !== undefined && invoice.asset !== transfer.token) {
      mismatch(`${label} used a transfer of ${transfer.token}, not the invoice's asset.`);
    }
  }

  const uncounted = input.transfers.filter((transfer) => !settledAt.has(positionKey(transfer.position)));
  if (input.moving === true) {
    note("The vault went on settling payments while it was read, so its totals, and what it did not count, were not checked. Ask again in a quieter moment.");
    return findings;
  }
  if (input.vault !== undefined) findings.push(...auditUncounted(input, input.vault, uncounted));
  else {
    for (const transfer of uncounted) {
      if (transfer.muxId === null || !input.invoices.has(transfer.muxId)) continue;
      const key = positionKey(transfer.position);
      note(
        isPending(transfer, input.cursor)
          ? `Transfer ${key} to invoice ${transfer.muxId} is waiting for the reconciler.`
          : `Transfer ${key} to invoice ${transfer.muxId} was not attributed; it sits in the vault as unallocated funds.`,
      );
    }
  }

  if (!input.complete && input.vault === undefined) {
    note("The window does not reach back to the first invoice, so totals were not checked.");
    return findings;
  }

  const differing = unexplained(input.invoices, input.settlements);
  if (!input.complete) {
    const where = `Ledgers ${inWords(input.gaps ?? [])} were not read.`;
    const [first, ...others] = differing;
    if (first !== undefined) {
      const sums = `${first.settled} of ${first.received}`;
      const which = others.length === 0 ? `invoice ${first.id} received (${sums})` : `${differing.length} invoices received (invoice ${first.id}: ${sums})`;
      note(`${where} The settlements in view do not add up to what the vault says ${which}, so the totals were not checked. A recording of the vault can fill that in (--recording).`);
      return findings;
    }
    note(`${where} No settlement is in them: the ones in view add up to what the vault says each invoice received. A transfer in them that was not counted would not show here.`);
  }
  for (const { id, received, settled } of differing) {
    mismatch(`Invoice ${id} says it received ${received}, but its settlements add up to ${settled}.`);
  }
  const heldByAsset = new Map<string, bigint>();
  for (const invoice of input.invoices.values()) {
    heldByAsset.set(invoice.asset, (heldByAsset.get(invoice.asset) ?? 0n) + held(invoice));
  }
  for (const [asset, expected] of heldByAsset) {
    const actual = input.allocated.get(asset) ?? 0n;
    if (actual !== expected) {
      mismatch(`Vault says ${actual} of ${asset} is allocated, but invoices hold ${expected}.`);
    }
  }
  return findings;
}

/**
 * The invoices whose settlements here do not add up to what the vault says
 * they received. No settlement brings nothing, so one that is missing shows:
 * when there is no such invoice, every settlement the vault ever made is here,
 * whatever ledgers nobody read.
 */
function unexplained(invoices: Map<bigint, Invoice>, settlements: Settlement[]): { id: bigint; received: bigint; settled: bigint }[] {
  const totals = new Map<bigint, bigint>();
  for (const { invoiceId, amount } of settlements) totals.set(invoiceId, (totals.get(invoiceId) ?? 0n) + amount);
  return [...invoices]
    .map(([id, { received }]) => ({ id, received, settled: totals.get(id) ?? 0n }))
    .filter(({ received, settled }) => received !== settled);
}

/** Ledger ranges for a sentence. One that starts where the ledger did says only where it ends. */
const inWords = (ranges: LedgerRange[]): string => ranges.map(([from, to]) => (from <= 1 ? `up to ${to}` : `${from}–${to}`)).join(", ");

const isPending = (transfer: Transfer, cursor: Position | null) => cursor === null || comparePositions(transfer.position, cursor) > 0;

/** Why a transfer was not counted (`whyNotCounted`), for the end of a sentence. */
type Why = SkipReason | "not in view";
const WHY: Record<Why, string> = {
  "nothing sent": "nothing was sent",
  "no invoice number": "no invoice was named",
  "unknown invoice": "there was no such invoice",
  "wrong asset": "that is not the invoice's asset",
  "invoice closed": "the invoice was closed",
  "invoice expired": "the invoice had expired",
  "too small to count": "that is under a tenth of the invoice, and does not cover the rest",
  "sent before the invoice": "it was sent before the invoice was opened",
  "not in view": "too little of the vault's history is in view to say why",
};

const mismatchOf = (message: string): Finding => ({ level: "mismatch", message });
const noteOf = (message: string): Finding => ({ level: "note", message });

/**
 * The transfers no settlement counts, and those that one counts although
 * their money had gone back.
 *
 * The vault does not say what a withdrawal was for. One is first taken for the
 * return of a transfer that was rightly not counted, then of one that should
 * have been, and only then of one that was counted all the same.
 */
function auditUncounted(input: AuditInput, vault: VaultReading, uncounted: Transfer[]): Finding[] {
  const [inViewFrom] = mergeRanges(input.ranges ?? [[input.scannedFrom, Infinity]]).at(-1) ?? [Infinity];
  const reasons = whyNotCounted(uncounted, { invoices: input.invoices, cursor: input.cursor, events: vault.events, now: vault.now, inViewFrom });
  const due = uncounted.filter((transfer) => reasons.get(transfer) === null);
  const strays = uncounted.filter((transfer) => reasons.get(transfer) !== null);
  const withdrawals = vault.events.map(parseWithdrawal).filter((withdrawal): withdrawal is Withdrawal => withdrawal !== null);
  const back = sentBack(strays, withdrawals);
  const backToo = sentBack(due, back.rest);
  // What is outside invoices leaves the vault with a withdrawal, and one that is the return of nothing took somebody's.
  const isThere = (transfer: Transfer) =>
    transfer.ledger >= inViewFrom &&
    transfer.amount <= (vault.outside.get(transfer.token)?.amount ?? transfer.amount) &&
    !backToo.rest.some(({ asset, position }) => asset === transfer.token && comparePositions(transfer.position, position) < 0);
  return [
    ...judgeDue(due, backToo.returned, input.cursor, vault.outside),
    ...explain(strays, reasons, { returned: back.returned, isThere }, input),
    ...countedAfterReturn(vault.events, input.transfers, backToo.rest, input.complete),
  ];
}

const inOrder = (transfers: Transfer[]) => [...transfers].sort((a, b) => comparePositions(a.position, b.position));

/** Of the transfers that have to be counted: they wait, and their money is there; or something is wrong. */
function judgeDue(due: Transfer[], returned: Map<string, Withdrawal>, cursor: Position | null, outside: VaultReading["outside"]): Finding[] {
  const left = new Map([...outside].map(([asset, { amount }]) => [asset, amount]));
  return inOrder(due).map((transfer) => {
    const key = positionKey(transfer.position);
    const what = `Transfer ${key} of ${transfer.amount} to invoice ${transfer.muxId}`;
    const wentBack = returned.has(key);
    if (!isPending(transfer, cursor)) {
      return wentBack
        ? noteOf(`${what} was passed over while the invoice was open, and sent back since.`)
        : mismatchOf(`${what} was passed over while the invoice was open. A later transfer was counted before it, so it never will be.`);
    }
    const waits = `Transfer ${key} to invoice ${transfer.muxId} is waiting for the reconciler.`;
    // An answer from before the transfer says nothing about its money.
    const known = (outside.get(transfer.token)?.ledger ?? 0) >= transfer.ledger;
    const there = left.get(transfer.token) ?? 0n;
    if (!wentBack && !known) return noteOf(waits);
    if (!wentBack && transfer.amount <= there) {
      left.set(transfer.token, there - transfer.amount);
      return noteOf(waits);
    }
    const gone = wentBack ? "it was sent back" : `the vault holds only ${there} outside invoices for it`;
    return mismatchOf(`${what} is waiting for the reconciler, but its money is gone: ${gone}. It can only be counted with what someone else pays.`);
  });
}

/** Of the transfers that are not to be counted: why, once for all that are alike. Anyone can send thousands. */
function explain(
  strays: Transfer[],
  reasons: Map<Transfer, Why | null>,
  money: { returned: Map<string, Withdrawal>; isThere: (transfer: Transfer) => boolean },
  { invoices, settlements }: AuditInput,
): Finding[] {
  // Of these a settlement can be missing from view, and it can be the one that counts the transfer.
  const open = new Set<bigint | null>(unexplained(invoices, settlements).map(({ id }) => id));
  const alike = new Map<string, Transfer[]>();
  for (const transfer of inOrder(strays)) {
    // Of one that names no invoice there is nothing to say here: it is no order's.
    if (transfer.muxId === null || !invoices.has(transfer.muxId)) continue;
    const key = `invoice ${transfer.muxId} ${WHY[reasons.get(transfer) ?? "not in view"]}`;
    alike.set(key, [...(alike.get(key) ?? []), transfer]);
  }
  return [...alike.values()].map((transfers) => {
    const [first] = transfers as [Transfer];
    const reason = reasons.get(first) ?? "not in view";
    const [which, were] = transfers.length === 1 ? [`Transfer ${positionKey(first.position)}`, "was"] : [`${transfers.length} transfers`, "were"];
    if (reason === "not in view" && open.has(first.muxId)) {
      return noteOf(`${which} to invoice ${first.muxId} may have been counted by a settlement that is not in view.`);
    }
    const left = transfers.filter((transfer) => !money.returned.has(positionKey(transfer.position)));
    return noteOf(`${which} to invoice ${first.muxId} ${were} not counted: ${WHY[reason]}. ${fateOf(transfers.length, left.length, left.every(money.isThere))}`);
  });
}

/**
 * What became of the money of `n` transfers of which `left` were not sent
 * back. The owner can send it anywhere, in one part or in many, and only a
 * withdrawal of a transfer's amount to its sender is taken for its return.
 */
function fateOf(n: number, left: number, isThere: boolean): string {
  const back = n - left;
  if (n === 1) return back === 1 ? "It was sent back." : isThere ? "It is in the vault, outside invoices." : "No return of it to its sender is in view.";
  const some = `${back === 0 ? "None" : back} of them ${back === 1 ? "was" : "were"} sent back.`;
  if (isThere) return some;
  return back === 0 ? "No return of any of them to its sender is in view." : `${some} No return of the others to their senders is in view.`;
}

/** The counted transfers that one of these withdrawals had returned before they were counted, each of them once. */
function countedAfterReturn(events: RawEvent[], transfers: Transfer[], withdrawals: Withdrawal[], complete: boolean): Finding[] {
  const at = new Map(transfers.map((transfer) => [positionKey(transfer.position), transfer]));
  const counts = events
    .map((event) => ({ position: parseEventId(event.id), reported: parseSettlement(event)?.reported }))
    .sort((a, b) => comparePositions(a.position, b.position));
  return withdrawals.flatMap((withdrawal) => {
    const later = counts.filter(({ position }) => comparePositions(withdrawal.position, position) < 0);
    const transfer = later
      .map(({ reported }) => (reported === undefined ? undefined : at.get(positionKey(reported))))
      .find((one) => one !== undefined && sentBack([one], [withdrawal]).returned.size === 1);
    if (transfer === undefined) return [];
    const key = positionKey(transfer.position);
    at.delete(key);
    const what = `Transfer ${key} of ${transfer.amount} to invoice ${transfer.muxId} was counted after`;
    const when = `(transaction ${withdrawal.txHash.slice(0, 8)}…)`;
    // An older transfer of the same amount from the same sender could be the one that went back.
    return complete
      ? [mismatchOf(`${what} it had been sent back ${when}: someone else's money paid that invoice.`)]
      : [noteOf(`${what} the same amount had been sent to its sender ${when}. What that was for is not in view.`)];
  });
}

export interface VerifyReport {
  scannedFrom: number;
  scannedTo: number;
  /**
   * Every settlement the vault ever made was in view, and so was the transfer
   * each of them reports, so the totals were checked. Of every transfer to an
   * invoice that was not counted, the reason was in view as well. There can be
   * ledgers that nobody read all the same: a note names them.
   */
  complete: boolean;
  invoices: Map<bigint, Invoice>;
  transfers: number;
  settlements: number;
  findings: Finding[];
  /** True when there is no mismatch. */
  ok: boolean;
  /** The ledgers this run read from the RPC itself. */
  live: LedgerRange;
  /**
   * Set when a recording was used: its ranges, when it was made, and how
   * many of the transfers and settlements above are older than the RPC
   * serves and so come from the recording alone. Those rest on whoever made
   * the recording; their transactions can be checked in an explorer.
   */
  recorded: { ranges: LedgerRange[]; recordedAt: string; transfers: number; settlements: number } | null;
}

/**
 * Replays the vault's history from the network and audits it. Read-only; no
 * key is needed, so anyone can run it against any vault.
 *
 * Everything the RPC still serves is read from it. A `recording` of the same
 * vault fills in what is older; the report says how much of the result rests
 * on it.
 */
export async function verify(vault: Vault, fromLedger = 0, recording: Recording | null = null): Promise<VerifyReport> {
  // A recording of another vault, or of another network, says nothing here.
  const usable =
    recording !== null && recording.vault === vault.id && recording.networkPassphrase === vault.chain.networkPassphrase
      ? recording
      : null;
  // A settlement that lands while the snapshot is being taken would make the
  // pieces disagree. Every settlement moves the cursor, so a cursor that is
  // the same before and after means the snapshot is consistent.
  for (let attempt = 1; ; attempt++) {
    const before = await vault.cursor();
    const judge = await snapshot(vault, fromLedger, before, usable);
    const after = await vault.cursor();
    const moved = (before === null) !== (after === null) ||
      (before !== null && after !== null && comparePositions(before, after) !== 0);
    if (!moved || attempt === 3) return judge(moved);
  }
}

/**
 * The ledgers from the vault's first invoice to the newest one that are in
 * none of `ranges`. From the first ledger there was, when nothing in view
 * shows where that invoice was opened. A settlement in them would be missing
 * from the sums, and a transfer that was not counted from the notes.
 */
export function unreadLedgers(ranges: LedgerRange[], firstInvoice: number | null, latest: number): LedgerRange[] {
  const unread: LedgerRange[] = [];
  let next = firstInvoice ?? 1;
  for (const [from, to] of mergeRanges(ranges)) {
    if (from > next) unread.push([next, from - 1]);
    next = Math.max(next, to + 1);
  }
  if (next <= latest) unread.push([next, latest]);
  return unread;
}

/** Whether what was read reaches from the vault's first invoice to the newest ledger without a gap. */
export const reachesBack = (ranges: LedgerRange[], firstInvoice: number | null, latest: number): boolean =>
  unreadLedgers(ranges, firstInvoice, latest).length === 0;

/** Reads everything once. What comes back makes the report of it, given whether the vault settled anything meanwhile. */
async function snapshot(
  vault: Vault,
  fromLedger: number,
  cursor: Position | null,
  recording: Recording | null,
): Promise<(moving: boolean) => VerifyReport> {
  const server = vault.chain.server;
  const recorded = recording === null ? { own: [], transfers: [] } : recordedEvents(recording);
  // The vault's events first: every settlement found here points at a
  // transfer that is older, so the second read is sure to include it.
  const own = await fetchEvents(server, [emittedBy(vault.id)], fromLedger);
  // For the ledgers the RPC serves, only the RPC is believed: a recorded
  // event it does not show there is not an event.
  const ownEvents = mergeEvents(
    own.events,
    recorded.own.filter((event) => event.ledger < own.startLedger),
  );
  const firstInvoice = firstInvoiceLedger(ownEvents);
  // A vault without an invoice has nothing to check transfers against, and
  // scanning every token's transfers that far back is slow.
  const incoming: EventScan =
    ownEvents.length === 0 && (await vault.nextInvoiceId()) === 1n
      ? { events: [], startLedger: own.startLedger, latestLedger: own.latestLedger }
      : await fetchEvents(server, [transfersTo(vault.id)], Math.max(fromLedger, firstInvoice ?? own.startLedger));
  const scannedTo = Math.min(incoming.latestLedger, own.latestLedger);
  const live: LedgerRange = [incoming.startLedger, scannedTo];
  const ranges = mergeRanges([...(recording?.ranges ?? []), live]);

  const transfers = mergeEvents(
    incoming.events,
    recorded.transfers.filter((event) => event.ledger < incoming.startLedger),
  )
    .map(parseTransfer)
    .filter((transfer): transfer is Transfer => transfer !== null && transfer.to === vault.id);
  const settlementEvents = ownEvents.filter((event) => parseSettlement(event) !== null);
  const settlements = settlementEvents
    .map(parseSettlement)
    .filter((settlement): settlement is Settlement => settlement !== null);

  const nextId = await vault.nextInvoiceId();
  const invoices = new Map<bigint, Invoice>();
  for (let id = 1n; id < nextId; id++) {
    const invoice = await vault.invoice(id);
    if (invoice !== null) invoices.set(id, invoice);
  }
  const allocated = new Map<string, bigint>();
  const reading: VaultReading = { events: ownEvents, now: await vault.chain.now(), outside: new Map() };
  const unread: string[] = [];
  for (const asset of new Set([...invoices.values()].map((invoice) => invoice.asset))) {
    allocated.set(asset, await vault.allocated(asset));
    // This one is the token's to answer, and an invoice can be in a token that does not.
    const outside = await vault.unallocatedAt(asset).catch(() => null);
    if (outside === null) unread.push(asset);
    else reading.outside.set(asset, outside);
  }

  const complete = nextId === 1n || reachesBack(ranges, firstInvoice, scannedTo);
  const gaps = unreadLedgers(ranges, firstInvoice, scannedTo);
  const scannedFrom = ranges[0]?.[0] ?? live[0];
  const asides: Finding[] = unread.map((asset) =>
    noteOf(`The token ${asset} does not say what the vault holds of it, so payments that wait in it were not held against that.`),
  );
  // The same ones whoever reads them, so that a recording and the RPC never differ over them.
  const oversized = new Set([
    ...(own.oversized ?? []),
    ...(incoming.oversized ?? []),
    ...(recording?.leftOut ?? []).filter((id) => ledgerOf(parseEventId(id)) < live[0]),
  ]).size;
  if (oversized > 0) {
    asides.push(
      noteOf(
        `${oversized} event${oversized === 1 ? " that names" : "s that name"} this vault ${oversized === 1 ? "is" : "are"} larger than any payment's. The reconciler, a recording and this audit all leave such events out.`,
      ),
    );
  }
  // Without a gap every settlement is in view. With one, the sums say whether they are.
  const allInView = complete || unexplained(invoices, settlements).length === 0;
  // The transfers can end before the vault's own events do. The totals still
  // add up then, but not every settlement was held against its transfer.
  const allChecked = settlements.every((settlement) => covers(ranges, ledgerOf(settlement.reported)));

  return (moving) => {
    const findings = [...audit({ transfers, settlements, invoices, allocated, cursor, scannedFrom, ranges, complete, gaps, vault: reading, moving }), ...asides];
    // Why a transfer was not counted can be out of view. It may have been passed over then: no mismatch, and no clearance either.
    const unjudged = findings.some(({ message }) => message.includes(WHY["not in view"]));
    return {
      scannedFrom: recording === null ? own.startLedger : scannedFrom,
      scannedTo,
      complete: allInView && allChecked && !unjudged && !moving,
      invoices,
      transfers: transfers.length,
      settlements: settlements.length,
      findings,
      ok: findings.every((finding) => finding.level !== "mismatch"),
      live,
      recorded:
        recording === null
          ? null
          : {
              ranges: recording.ranges,
              recordedAt: recording.recordedAt,
              // Older than this run read from the RPC itself: only the recording says they happened.
              transfers: transfers.filter((transfer) => transfer.ledger < live[0]).length,
              settlements: settlementEvents.filter((event) => event.ledger < own.startLedger).length,
            },
    };
  };
}
