import type { Keypair } from "@stellar/stellar-sdk";

import {
  comparePositions,
  ContractError,
  emittedBy,
  fetchEvents,
  firstInvoiceLedger,
  ledgerOf,
  parseTransfer,
  positionKey,
  transfersTo,
  VAULT_ERRORS,
  type Position,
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
  /** Hand it to the next pass over the same vault, which then reads only the ledgers that closed since. */
  carry: Carry | undefined;
}

/**
 * The transfers a pass read and could not settle, kept in memory for the
 * next pass over the same vault. Without it every pass reads all of the
 * vault's history after its cursor again, which takes seconds per vault once
 * the last settlement is a few days old. It is a cache of what the network
 * says: lose it, and the next pass reads everything again. It also says which
 * ledgers were read, so only a pass that has it can tell that some are missing.
 */
export interface Carry {
  /** The ledger the scan was asked to start at. */
  wanted: number;
  /** First and last ledger that were read. */
  from: number;
  to: number;
  /** Every transfer into the vault after its cursor, as of ledger `to`. */
  transfers: Transfer[];
  /** How many answers in a row since then did not join on to ledger `to`. */
  missed?: number;
}

/** Ledgers read again at the start of a resumed scan, in case the RPC served the newest one before its events. */
const OVERLAP = 3;
/** More waiting transfers than this are not carried; the next pass reads them again. */
const MAX_CARRIED = 1000;
/** So many passes, two minutes or more, wait for ledgers the RPC leaves out. After that it has dropped them. */
const MISSED_PASSES = 40;
/** A question a node that is behind answered is asked this often in all: again at once, then this far apart, for longer than a ledger takes. */
const BEHIND_TRIES = 6;
const BEHIND_WAIT_MS = 1500;

/**
 * Where a scan that must cover everything from `wanted` on has to start, and
 * what is already known. A carry counts only if it was read from `wanted` or
 * earlier: a vault's cursor never moves back, so `wanted` never does either.
 */
export function resumeScan(carry: Carry | undefined, wanted: number): { from: number; known: Transfer[]; coveredFrom: number | null } {
  if (carry === undefined || carry.wanted > wanted) return { from: wanted, known: [], coveredFrom: null };
  return { from: Math.max(wanted, carry.from, carry.to + 1 - OVERLAP), known: carry.transfers, coveredFrom: carry.from };
}

/** `known` and `fresh` as one list: each transfer once, only those after `cursor`, in the order they happened. */
export function pendingTransfers(known: Transfer[], fresh: Transfer[], cursor: Position | null): Transfer[] {
  const byPosition = new Map<string, Transfer>();
  for (const transfer of [...known, ...fresh]) byPosition.set(positionKey(transfer.position), transfer);
  return [...byPosition.values()]
    .filter((transfer) => cursor === null || comparePositions(transfer.position, cursor) > 0)
    .sort((a, b) => comparePositions(a.position, b.position));
}

/** Runs jobs one after another. The service passes one in, so settlements of different vaults never overlap. */
export type InTurn = <T>(job: () => Promise<T>) => Promise<T>;

/**
 * What the vault says when `ask`ed about `transfer`. Behind one address there
 * can be several nodes, and the refusal of one that had not got to the
 * transfer's ledger is not the vault's: it is asked again, and then an error.
 * Going on would settle a later transfer, and the vault's cursor would have
 * passed this one for good.
 */
async function upToDate<T>(transfer: Transfer, ask: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await ask();
    } catch (error) {
      if (!(error instanceof ContractError) || error.ledger === undefined || error.ledger >= transfer.ledger) throw error;
      if (tries === BEHIND_TRIES) {
        throw new Error(`The RPC answers as of ledger ${error.ledger}, before the transfer in ledger ${transfer.ledger}`);
      }
      // The second answer mostly comes from another node. After that, give this one time to catch up.
      if (tries > 1) await new Promise((resolve) => setTimeout(resolve, BEHIND_WAIT_MS));
    }
  }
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
 *
 * `options.carry` is the `carry` of the last pass over this vault, if the
 * caller kept it. `options.inTurn` is for a caller that passes over several
 * vaults at once with one key: every settlement is a transaction from that
 * key's account, which sends one at a time.
 */
export async function reconcileOnce(
  vault: Vault,
  reconciler: Keypair,
  fromLedger = 0,
  options: { carry?: Carry; inTurn?: InTurn } = {},
): Promise<ReconcileReport> {
  const inTurn: InTurn = options.inTurn ?? ((job) => job());
  const [config, cursor] = await Promise.all([vault.config(), vault.cursor()]);
  if (config.reconciler !== reconciler.publicKey()) {
    throw new NotReconciler(reconciler.publicKey(), config.reconciler);
  }

  const server = vault.chain.server;
  let wanted = fromLedger;
  if (cursor !== null) {
    wanted = ledgerOf(cursor);
  } else if (fromLedger === 0) {
    // No invoice yet means nothing can be paid. Scanning for transfers from
    // any token is the expensive part, so don't start it over the RPC's whole
    // history for a vault that has nothing to settle.
    if ((await vault.nextInvoiceId()) === 1n) {
      return { scannedFrom: 0, scannedTo: 0, resumeFrom: 0, gap: false, outcomes: [], carry: undefined };
    }
    // The vault's own events are cheap to scan, and the first invoice marks
    // the earliest ledger a payment can be in.
    const own = await fetchEvents(server, [emittedBy(vault.id)], 0);
    wanted = firstInvoiceLedger(own.events) ?? own.startLedger;
  }
  const resumed = resumeScan(options.carry, wanted);
  const { events, startLedger, latestLedger } = await fetchEvents(
    server,
    [transfersTo(vault.id)],
    resumed.from,
  );
  // A node with a short history has no ledger to give, or only ones that begin
  // after those the last pass read. Settle nothing then: the vault's cursor
  // would pass ledgers nobody read. The next passes ask again from the same
  // place, and go on without those ledgers once the RPC has clearly dropped them.
  const kept = resumed.coveredFrom === null ? undefined : options.carry;
  const missed = (kept?.missed ?? 0) + 1;
  const hole = kept !== undefined && startLedger > resumed.from;
  if (latestLedger < startLedger || (hole && missed <= MISSED_PASSES)) {
    return {
      scannedFrom: startLedger,
      scannedTo: latestLedger,
      resumeFrom: fromLedger,
      gap: cursor !== null && startLedger > ledgerOf(cursor),
      outcomes: [],
      carry: kept && { ...kept, missed },
    };
  }
  // Set on the caller's own carry: if this pass throws, that is the one it keeps.
  if (kept !== undefined && !hole) kept.missed = 0;
  const scannedFrom = hole ? startLedger : (resumed.coveredFrom ?? startLedger);

  const transfers = pendingTransfers(
    resumed.known,
    events
      .map(parseTransfer)
      .filter((transfer): transfer is Transfer => transfer !== null && transfer.to === vault.id),
    cursor,
  );

  const outcomes: Outcome[] = [];
  for (const transfer of transfers) {
    const { muxId, ledger } = transfer;
    const invoice =
      muxId === null || muxId === 0n ? null : await upToDate(transfer, () => vault.invoice(muxId, ledger));
    const decision = decide(transfer, invoice, await vault.chain.now());
    if (decision.action === "skip") {
      outcomes.push({ transfer, kind: "skipped", reason: decision.reason });
      continue;
    }
    try {
      const { status, receipt } = await upToDate(transfer, () =>
        inTurn(() => vault.settle(reconciler, transfer.position, decision.invoiceId, transfer.amount)),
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
    scannedFrom,
    scannedTo: latestLedger,
    resumeFrom: wanted,
    gap: cursor !== null && scannedFrom > ledgerOf(cursor),
    outcomes,
    // What was settled just now falls away by itself: the next pass keeps
    // only what lies after the vault's cursor.
    carry: transfers.length > MAX_CARRIED ? undefined : { wanted, from: scannedFrom, to: latestLedger, transfers },
  };
}
