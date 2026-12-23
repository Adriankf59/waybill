import type { Keypair } from "@stellar/stellar-sdk";

import {
  comparePositions,
  ContractError,
  emittedBy,
  fetchEvents,
  firstInvoiceLedger,
  knownAssets,
  ledgerOf,
  parseTransfer,
  positionKey,
  transfersTo,
  VAULT_ERRORS,
  type Invoice,
  type Position,
  type Status,
  type Transfer,
  type Vault,
} from "../../sdk/src/index.ts";
import { decide, refusedByVault, type AfterRefusal } from "./decide.ts";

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
  /** What ended the pass before the last transfer. Null when it got there. */
  stopped: Stopped | null;
  /** Hand it to the next pass over the same vault, which then reads only the ledgers that closed since. */
  carry: Carry | undefined;
}

/**
 * Where a pass ended early. The vault's cursor only moves forward: to go on
 * would leave a payment behind for good. The next pass starts there again.
 */
export interface Stopped {
  /** The payment that has to be settled before any later one, and could not be. Null when the RPC left out ledgers that can hold one. */
  transfer: Transfer | null;
  /** The invoice being settled. Null when the pass had not got that far: the network gave no answer about the payment. */
  invoiceId: bigint | null;
  /** What went wrong: trouble on the network, or a `PayoutRefused`, which waits for a person. */
  error: unknown;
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
  /** Every transfer into the vault after its cursor, as of ledger `to`, that a later pass could still settle. */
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

/** An answer from a node whose newest ledger is `ledger`, too old to be believed. */
class Behind extends Error {
  constructor(readonly ledger: number) {
    super(`The RPC answers as of ledger ${ledger}`);
  }
}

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
      const asOf = error instanceof ContractError || error instanceof Behind ? error.ledger : undefined;
      if (asOf === undefined || asOf >= transfer.ledger) throw error;
      if (tries === BEHIND_TRIES) {
        throw new Error(`The RPC answers as of ledger ${asOf}, before the transfer in ledger ${transfer.ledger}`);
      }
      // The second answer mostly comes from another node. After that, give this one time to catch up.
      if (tries > 1) await new Promise((resolve) => setTimeout(resolve, BEHIND_WAIT_MS));
    }
  }
}

/**
 * A vault, as one pass asks about it. Every transfer into the vault is looked
 * at, and anyone can send any number of them. So one question answers for all
 * the numbers the vault has not given out, and an invoice is read once, until
 * the pass itself changes it.
 */
class Reader {
  private numbered = { next: 1n, ledger: 0 };
  private readonly invoices = new Map<bigint, Invoice>();
  private clock: number | null = null;

  constructor(private readonly vault: Vault) {}

  /** The invoice `transfer` names, or null when the vault has none with that number. */
  async invoiceOf(transfer: Transfer): Promise<Invoice | null> {
    const { muxId, ledger } = transfer;
    if (muxId === null || muxId === 0n) return null;
    const known = this.invoices.get(muxId);
    if (known !== undefined) return known;
    if (muxId >= this.numbered.next && this.numbered.ledger < ledger) {
      this.numbered = await upToDate(transfer, async () => {
        const numbered = await this.vault.numbering();
        if (muxId >= numbered.next && numbered.ledger < ledger) throw new Behind(numbered.ledger);
        return numbered;
      });
    }
    if (muxId >= this.numbered.next) return null;
    const invoice = await upToDate(transfer, () => this.vault.invoice(muxId, ledger));
    if (invoice !== null) this.invoices.set(muxId, invoice);
    return invoice;
  }

  /** The ledger clock, read once. An old one does no harm: the vault holds an expiry against its own. */
  async now(): Promise<number> {
    return (this.clock ??= await this.vault.chain.now());
  }

  /** To be asked for again: the pass has tried to settle something for this invoice. */
  forget(invoiceId: bigint) {
    this.invoices.delete(invoiceId);
    this.clock = null;
  }

  /**
   * What the vault holds now that it refused to settle `transfer`. An old
   * cursor, clock or status does no harm: with those the payment waits for the
   * next pass. An old balance would, because the money may not be in it yet.
   */
  async afterRefusal(transfer: Transfer, invoiceId: bigint): Promise<AfterRefusal> {
    this.forget(invoiceId);
    const [cursor, invoice, now, unallocated] = await Promise.all([
      this.vault.cursor(),
      upToDate(transfer, () => this.vault.invoice(invoiceId, transfer.ledger)),
      this.now(),
      upToDate(transfer, async () => {
        const { amount, ledger } = await this.vault.unallocatedAt(transfer.token);
        if (ledger < transfer.ledger) throw new Behind(ledger);
        return amount;
      }),
    ]);
    return { cursor, invoice, now, unallocated };
  }
}

/** What an error of the Stellar Asset Contract says about an account it was to pay. */
const CANNOT_RECEIVE: Record<number, string> = {
  10: "it cannot hold that much more",
  11: "it is not authorized to hold the asset",
  13: "it has no trustline for the asset",
  14: "it does not exist yet, and the amount is too small to open it",
};

/**
 * The money for an invoice is there, and the token will not pay it out to the
 * merchant or to the fee account. That is for someone to put right. Until
 * then the payment waits, or until the invoice expires or is cancelled: after
 * that it no longer counts.
 */
export class PayoutRefused extends Error {
  constructor(
    readonly invoiceId: bigint,
    /** The token contract's own error code. */
    readonly code: number,
    /** Why, when the token is one whose codes are known. */
    why: string | undefined,
    { payout, feeRecipient }: { payout: string; feeRecipient: string },
  ) {
    super(
      `invoice ${invoiceId} cannot be paid out: its token refuses to pay the payout account ${payout} or the fee account ${feeRecipient} ` +
        `(token error #${code}${why === undefined ? "" : `: ${why}`}). This payment and the ones after it wait until that is put right, or the invoice expires or is cancelled`,
    );
    this.name = "PayoutRefused";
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
 * A pass that cannot settle a payment ends there and says so in `stopped`;
 * what it had done by then is in `outcomes`. It throws only when the vault or
 * its transfers cannot be read at all.
 *
 * `options.carry` is the `carry` of the last pass over this vault: whoever
 * makes more than one goes through `follow`, which hands it on.
 * `options.inTurn` is for a caller that passes over several vaults at once
 * with one key: every settlement is a transaction from that key's account,
 * which sends one at a time.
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
      return { scannedFrom: 0, scannedTo: 0, resumeFrom: 0, gap: false, outcomes: [], stopped: null, carry: undefined };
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
      stopped: { transfer: null, invoiceId: null, error: new Error("the RPC leaves out ledgers that can hold a payment; asking again") },
      carry: kept && { ...kept, missed },
    };
  }
  const scannedFrom = hole ? startLedger : (resumed.coveredFrom ?? startLedger);

  const transfers = pendingTransfers(
    resumed.known,
    events
      .map(parseTransfer)
      .filter((transfer): transfer is Transfer => transfer !== null && transfer.to === vault.id),
    cursor,
  );

  const reader = new Reader(vault);
  /** Settles a payment, or finds that the vault never will. Throws when neither: then it has to wait. */
  const settle = async (transfer: Transfer, invoiceId: bigint): Promise<Outcome> => {
    try {
      const { status, receipt } = await upToDate(transfer, () =>
        inTurn(() => vault.settle(reconciler, transfer.position, invoiceId, transfer.amount)),
      );
      return { transfer, kind: "settled", invoiceId, status, hash: receipt.hash };
    } catch (error) {
      // Not a contract's word at all: the network, the RPC, or this key's own account.
      if (!(error instanceof ContractError)) throw error;
      if (!refusedByVault(transfer, await reader.afterRefusal(transfer, invoiceId))) {
        const known = knownAssets(vault.chain.networkPassphrase).some((asset) => asset.contract === transfer.token);
        throw new PayoutRefused(invoiceId, error.code, known ? CANNOT_RECEIVE[error.code] : undefined, config);
      }
      return { transfer, kind: "skipped", reason: `refused by vault: ${VAULT_ERRORS[error.code] ?? `#${error.code}`}` };
    } finally {
      reader.forget(invoiceId);
    }
  };

  const outcomes: Outcome[] = [];
  /** What no later pass can settle either. */
  const never = new Set<Transfer>();
  let stopped: Stopped | null = null;
  for (const transfer of transfers) {
    let invoiceId: bigint | null = null;
    try {
      const decision = decide(transfer, await reader.invoiceOf(transfer), await reader.now());
      if (decision.action === "skip") {
        outcomes.push({ transfer, kind: "skipped", reason: decision.reason });
        // An invoice can still be opened under that number. Every other reason stays true.
        if (decision.reason !== "unknown invoice") never.add(transfer);
        continue;
      }
      invoiceId = decision.invoiceId;
      outcomes.push(await settle(transfer, invoiceId));
    } catch (error) {
      stopped = { transfer, invoiceId, error };
      break;
    }
  }
  const waiting = transfers.filter((transfer) => !never.has(transfer));

  return {
    scannedFrom,
    scannedTo: latestLedger,
    resumeFrom: wanted,
    gap: cursor !== null && scannedFrom > ledgerOf(cursor),
    outcomes,
    stopped,
    // What was settled just now falls away by itself: the next pass keeps
    // only what lies after the vault's cursor.
    carry: waiting.length > MAX_CARRIED ? undefined : { wanted, from: scannedFrom, to: latestLedger, transfers: waiting },
  };
}

/**
 * Follows one vault: every call is a pass that goes on from what the last one
 * read. Without that each pass reads everything again, and cannot see that
 * the RPC left ledgers out.
 */
export function follow(vault: Vault, reconciler: Keypair, fromLedger = 0, inTurn?: InTurn): () => Promise<ReconcileReport> {
  let from = fromLedger;
  let carry: Carry | undefined;
  return async () => {
    const report = await reconcileOnce(vault, reconciler, from, { carry, inTurn });
    from = report.resumeFrom;
    carry = report.carry;
    return report;
  };
}
