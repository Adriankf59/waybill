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
  parseSettlement,
  parseTransfer,
  positionKey,
  recordedEvents,
  transfersTo,
  type Invoice,
  type LedgerRange,
  type Position,
  type Recording,
  type Settlement,
  type Transfer,
  type Vault,
} from "../../sdk/src/index.ts";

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
}

/**
 * Checks the reconciler's work against the ledger, without trusting it.
 *
 * Every settlement must point at a real transfer that was addressed to that
 * invoice, in that invoice's asset, for that amount. When the whole history is
 * in view, each invoice's received total and each asset's allocated total must
 * also add up.
 */
export function audit(input: AuditInput): Finding[] {
  const findings: Finding[] = [];
  const mismatch = (message: string) => findings.push({ level: "mismatch", message });
  const note = (message: string) => findings.push({ level: "note", message });

  const transferAt = new Map(input.transfers.map((t) => [positionKey(t.position), t]));
  const settledAt = new Set<string>();
  const settledTotal = new Map<bigint, bigint>();

  for (const settlement of input.settlements) {
    const key = positionKey(settlement.reported);
    const label = `Settlement ${settlement.txHash.slice(0, 8)}… for invoice ${settlement.invoiceId}`;
    settledTotal.set(
      settlement.invoiceId,
      (settledTotal.get(settlement.invoiceId) ?? 0n) + settlement.amount,
    );

    if (settledAt.has(key)) {
      mismatch(`${label} reports event ${key}, which was already settled.`);
      continue;
    }
    settledAt.add(key);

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

  for (const transfer of input.transfers) {
    if (transfer.muxId === null || !input.invoices.has(transfer.muxId)) continue;
    const key = positionKey(transfer.position);
    if (settledAt.has(key)) continue;
    const pending =
      input.cursor === null || comparePositions(transfer.position, input.cursor) > 0;
    note(
      pending
        ? `Transfer ${key} to invoice ${transfer.muxId} is waiting for the reconciler.`
        : `Transfer ${key} to invoice ${transfer.muxId} was not attributed; it sits in the vault as unallocated funds.`,
    );
  }

  if (!input.complete) {
    note("The window does not reach back to the first invoice, so totals were not checked.");
    return findings;
  }

  const heldByAsset = new Map<string, bigint>();
  for (const [invoiceId, invoice] of input.invoices) {
    const settled = settledTotal.get(invoiceId) ?? 0n;
    if (settled !== invoice.received) {
      mismatch(
        `Invoice ${invoiceId} says it received ${invoice.received}, but its settlements add up to ${settled}.`,
      );
    }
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

export interface VerifyReport {
  scannedFrom: number;
  scannedTo: number;
  /** The whole history was in view, and so was the transfer each settlement reports. */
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
    const report = await snapshot(vault, fromLedger, before, usable);
    const after = await vault.cursor();
    const moved = (before === null) !== (after === null) ||
      (before !== null && after !== null && comparePositions(before, after) !== 0);
    if (!moved || attempt === 3) return report;
  }
}

/**
 * Whether what was read reaches from the vault's first invoice to the newest
 * ledger without a gap. Only then can totals be checked: a settlement in a
 * stretch nobody read would be missing from the sums.
 */
export function reachesBack(ranges: LedgerRange[], firstInvoice: number | null, latest: number): boolean {
  if (firstInvoice === null) return false;
  return mergeRanges(ranges).some(([from, to]) => from <= firstInvoice && to >= latest);
}

async function snapshot(
  vault: Vault,
  fromLedger: number,
  cursor: Position | null,
  recording: Recording | null,
): Promise<VerifyReport> {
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
  // A vault that did nothing in the window has nothing to check transfers
  // against, and scanning every token's transfers that far back is slow.
  const incoming =
    ownEvents.length === 0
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
  for (const asset of new Set([...invoices.values()].map((invoice) => invoice.asset))) {
    allocated.set(asset, await vault.allocated(asset));
  }

  const complete = nextId === 1n || reachesBack(ranges, firstInvoice, scannedTo);
  const scannedFrom = ranges[0]?.[0] ?? live[0];
  const findings = audit({ transfers, settlements, invoices, allocated, cursor, scannedFrom, ranges, complete });
  // The transfers can end before the vault's own events do. The totals still
  // add up then, but not every settlement was held against its transfer.
  const allChecked = settlements.every((settlement) => covers(ranges, ledgerOf(settlement.reported)));

  return {
    scannedFrom: recording === null ? own.startLedger : scannedFrom,
    scannedTo,
    complete: complete && allChecked,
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
}
