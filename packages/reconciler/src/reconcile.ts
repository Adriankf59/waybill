import type { Keypair } from "@stellar/stellar-sdk";

import {
  comparePositions,
  ContractError,
  emittedBy,
  fetchEvents,
  firstInvoiceLedger,
  ledgerOf,
  parseTransfer,
  transfersTo,
  VAULT_ERRORS,
  type Status,
  type Transfer,
  type Vault,
} from "../../sdk/src/index.ts";
import { decide } from "./decide.ts";

export type Outcome =
  | { transfer: Transfer; kind: "settled"; invoiceId: bigint; status: Status; hash: string }
  | { transfer: Transfer; kind: "skipped"; reason: string };

export interface ReconcileReport {
  /** First and last ledger that were read. Both 0 when there was nothing to read. */
  scannedFrom: number;
  scannedTo: number;
  /**
   * Where a pass starts while the vault still has no cursor. Hand it back as
   * `fromLedger` to skip looking it up again. 0 when not known yet.
   */
  resumeFrom: number;
  /** True when the vault's cursor is older than what the RPC still serves. */
  gap: boolean;
  outcomes: Outcome[];
}

/** The vault names another address as its reconciler, so nothing can be settled for it. */
export class NotReconciler extends Error {
  constructor(key: string, named: string) {
    super(`${key} is not this vault's reconciler (${named})`);
    this.name = "NotReconciler";
  }
}

/**
 * One pass: reads every transfer into the vault after the vault's own cursor
 * and reports the ones that pay an invoice.
 *
 * Nothing is stored locally. The starting point is the cursor kept in the
 * vault, and the vault refuses anything at or before it, so running this
 * again, or running two copies at once, cannot settle a transfer twice.
 *
 * Before the first settlement the vault has no cursor. The pass then starts
 * at `fromLedger` if given, otherwise at the ledger the first invoice was
 * created in.
 */
export async function reconcileOnce(
  vault: Vault,
  reconciler: Keypair,
  fromLedger = 0,
): Promise<ReconcileReport> {
  const config = await vault.config();
  if (config.reconciler !== reconciler.publicKey()) {
    throw new NotReconciler(reconciler.publicKey(), config.reconciler);
  }

  const server = vault.chain.server;
  const cursor = await vault.cursor();
  let wanted = fromLedger;
  if (cursor !== null) {
    wanted = ledgerOf(cursor);
  } else if (fromLedger === 0) {
    // No invoice yet means nothing can be paid. Scanning for transfers from
    // any token is the expensive part, so don't start it over the RPC's whole
    // history for a vault that has nothing to settle.
    if ((await vault.nextInvoiceId()) === 1n) {
      return { scannedFrom: 0, scannedTo: 0, resumeFrom: 0, gap: false, outcomes: [] };
    }
    // The vault's own events are cheap to scan, and the first invoice marks
    // the earliest ledger a payment can be in.
    const own = await fetchEvents(server, [emittedBy(vault.id)], 0);
    wanted = firstInvoiceLedger(own.events) ?? own.startLedger;
  }
  const { events, startLedger, latestLedger } = await fetchEvents(
    server,
    [transfersTo(vault.id)],
    wanted,
  );

  const transfers = events
    .map(parseTransfer)
    .filter((transfer): transfer is Transfer => transfer !== null && transfer.to === vault.id)
    .filter((transfer) => cursor === null || comparePositions(transfer.position, cursor) > 0)
    .sort((a, b) => comparePositions(a.position, b.position));

  const outcomes: Outcome[] = [];
  for (const transfer of transfers) {
    const invoice =
      transfer.muxId === null || transfer.muxId === 0n ? null : await vault.invoice(transfer.muxId);
    const decision = decide(transfer, invoice, await vault.chain.now());
    if (decision.action === "skip") {
      outcomes.push({ transfer, kind: "skipped", reason: decision.reason });
      continue;
    }
    try {
      const { status, receipt } = await vault.settle(
        reconciler,
        transfer.position,
        decision.invoiceId,
        transfer.amount,
      );
      outcomes.push({
        transfer,
        kind: "settled",
        invoiceId: decision.invoiceId,
        status,
        hash: receipt.hash,
      });
    } catch (error) {
      // The vault has the last word. A refusal is final for this transfer;
      // anything else (network, RPC) stops the pass so it can be retried.
      if (!(error instanceof ContractError)) throw error;
      const name = VAULT_ERRORS[error.code] ?? `#${error.code}`;
      outcomes.push({ transfer, kind: "skipped", reason: `refused by vault: ${name}` });
    }
  }

  return {
    scannedFrom: startLedger,
    scannedTo: latestLedger,
    resumeFrom: wanted,
    gap: cursor !== null && startLedger > ledgerOf(cursor),
    outcomes,
  };
}
