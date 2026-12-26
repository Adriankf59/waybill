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
import { decide, openingsOf, refusedByVault, type AfterRefusal, type Decision } from "./decide.ts";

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
  /**
   * The payment that comes before any later one, and is not settled. Null when
   * the RPC left out ledgers that can hold one, and when the pass got through
   * all it had read and there is more to read.
   */
  transfer: Transfer | null;
  /** The invoice it names. Null when the network gave no answer about the payment. */
  invoiceId: bigint | null;
  /**
   * What went wrong: trouble on the network, or a `PayoutRefused`, which
   * waits for a person. A `MoreToSettle` is nothing that went wrong: the pass
   * has done its share, and the next one goes on from here.
   */
  error: unknown;
}

/**
 * The transfers a pass read and did not get to, kept in memory for the next
 * pass over the same vault. Without it every pass reads all of the vault's
 * history after its cursor again, which takes seconds per vault once the last
 * settlement is a few days old. It is a cache of what the network says: lose
 * it, and the next pass reads everything again. It also says which ledgers
 * were read, so only a pass that has it can tell that some are missing.
 */
export interface Carry {
  /** The ledger the scan was asked to start at. */
  wanted: number;
  /** First and last ledger that were read. */
  from: number;
  to: number;
  /** The read ended at `to` because it held as many events as a pass does, and there were later ones: ledger `to` is whole. */
  cut?: true;
  /** Every transfer into the vault, as of ledger `to`, that no pass has decided about, in order. */
  transfers: Transfer[];
  /** Where those lie that were decided about in the ledgers the next pass reads again. A decision is made once. */
  decided?: Position[];
  /** What the passes over `transfers` had to know of the vault's own events. */
  openings?: Openings;
  /** What was counted for invoices not long ago, for a node that has not seen it yet. */
  counted?: Map<bigint, Counted>;
  /** How many answers in a row since then left ledgers out. */
  missed?: number;
  /** The invoices that passes over this vault have read, as they were then. */
  readings?: Map<bigint, Reading>;
  /** The vault's cursor as the last pass left it. When it is further on than this, someone else has settled here. */
  left?: Position | null;
  /** The ledger since which nobody else has, as far as that shows. Absent until a pass has read up to the newest one. */
  alone?: number;
}

/** An invoice as a pass read it, and the ledger that pass had got to. */
export interface Reading {
  invoice: Invoice;
  ledger: number;
}

/** The invoices opened in ledgers `from` to `to`, and where. One that the vault has and that is not in it was opened before them. */
export interface Openings {
  from: number;
  to: number;
  at: Map<bigint, Position>;
}

/** What an invoice has received at the least, because this reconciler counted it, and the ledger that was done in. */
export interface Counted {
  received: bigint;
  ledger: number;
}

/** Ledgers read again at the start of a resumed scan, in case the RPC served the newest one before its events. */
const OVERLAP = 3;
/** So many ledgers after a settlement every node that answers at all has seen it. */
const MOST_BEHIND = 100;
/** Of more waiting transfers than this the next pass reads the later ones again. */
const MAX_CARRIED = 1000;
/** What was read of so many invoices is kept between passes, a quarter of a kilobyte each. Past that the ones read first are asked for again. */
const MAX_READINGS = 100_000;
/** No decision looks at the hash of an invoice's details, so that is not kept with the rest. */
const NOT_KEPT = Buffer.alloc(0);
/** So many passes, two minutes or more, wait for ledgers the RPC leaves out. After that it has dropped them. */
const MISSED_PASSES = 40;
/**
 * What a pass over one of several vaults does before it hands on to the
 * others. The settlements of all vaults go out one at a time, and each waits
 * for its ledger, five seconds or more; an invoice is one question to the
 * network; and every event that is read is held in memory. A stranger can
 * cause any of these: the first by paying an invoice in parts, the second
 * with a transfer to every number the vault has given out, the third with as
 * many transfers as they like. With ten settlements a turn, ten vaults that
 * were kept busy made everybody else's customers wait for up to ten minutes.
 */
const SHARE = { settlements: 3, invoices: 100, events: 10_000 };
/** A pass over the only vault there is keeps nobody waiting. */
const NO_SHARE = { settlements: Infinity, invoices: Infinity, events: Infinity };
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
  const again = carry.cut === true ? 0 : OVERLAP;
  return { from: Math.max(wanted, carry.from, carry.to + 1 - again), known: carry.transfers, coveredFrom: carry.from };
}

/** `known` and `fresh` as one list: each transfer once, only those after `cursor`, in the order they happened. */
export function pendingTransfers(known: Transfer[], fresh: Transfer[], cursor: Position | null): Transfer[] {
  const byPosition = new Map<string, Transfer>();
  for (const transfer of [...known, ...fresh]) byPosition.set(positionKey(transfer.position), transfer);
  return [...byPosition.values()]
    .filter((transfer) => cursor === null || comparePositions(transfer.position, cursor) > 0)
    .sort((a, b) => comparePositions(a.position, b.position));
}

/**
 * What the next pass over the vault starts from. When more waits than is
 * kept, it is cut at the end of a ledger: the later ledgers count as not
 * read, and are read again. To keep nothing would also be to forget which
 * ledgers were read, and a pass that does not know that cannot tell when a
 * node leaves some out.
 */
function carryOn(read: Carry, decided: Position[]): Carry {
  const over = read.transfers[MAX_CARRIED];
  const to = over === undefined ? read.to : over.ledger - 1;
  const again = decided.filter((position) => ledgerOf(position) > to - OVERLAP);
  return {
    ...read,
    to,
    transfers: read.transfers.filter((transfer) => transfer.ledger <= to),
    ...(again.length === 0 ? {} : { decided: again }),
  };
}

/** Runs jobs one after another. The service passes one in, so settlements of different vaults never overlap. */
export type InTurn = <T>(job: () => Promise<T>) => Promise<T>;

/** An answer from a node that has not got far enough to be believed, and its newest ledger when that is known. */
class Behind extends Error {
  constructor(readonly ledger?: number) {
    super("The RPC answers from a node that is behind");
  }
}

/** The answer leaves out ledgers that were asked for, and what decides about a payment can be in them. */
class LeftOut extends Error {
  constructor() {
    super("the RPC leaves out ledgers that can hold a payment; asking again");
  }
}

/**
 * What the network says when `ask`ed about something in `ledger`, a payment
 * mostly. Behind one address there can be several nodes, and the refusal of
 * one that had not got to that ledger is not the vault's: it is asked again,
 * and then an error. Going on would settle a later transfer, and the vault's
 * cursor would have passed this one for good.
 */
async function upToDate<T>(ledger: number, ask: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await ask();
    } catch (error) {
      const behind = error instanceof Behind || (error instanceof ContractError && error.ledger !== undefined && error.ledger < ledger);
      if (!behind) throw error;
      if (tries === BEHIND_TRIES) {
        const asOf = error.ledger === undefined ? "an older ledger" : `ledger ${error.ledger}`;
        throw new Error(`The RPC answers as of ${asOf}, and the question is about ledger ${ledger}`);
      }
      // The second answer mostly comes from another node. After that, give this one time to catch up.
      if (tries > 1) await new Promise((resolve) => setTimeout(resolve, BEHIND_WAIT_MS));
    }
  }
}

/**
 * A vault, as one pass asks about it. Every transfer into the vault is looked
 * at, and anyone can send any number of them. So one question answers for all
 * the numbers the vault has not given out, an invoice is read once, until the
 * pass itself changes it, and what was read of it is kept for later passes.
 */
class Reader {
  private numbered = { next: 1n, ledger: 0 };
  private readonly invoices = new Map<bigint, Invoice>();
  private clock: number | null = null;
  private asked = 0;

  constructor(
    private readonly vault: Vault,
    /** What this pass and the last ones counted, by invoice. */
    readonly counted: Map<bigint, Counted>,
    /** What earlier passes read of the vault's own events, and then this one with them. */
    public openings: Openings | undefined,
    /** Whether ledgers the RPC does not serve are given up rather than waited for. */
    private readonly giveUp: boolean,
    /** How many invoices this pass may ask for, and how many events it holds at a time. */
    private readonly most: { invoices: number; events: number },
    /** The invoices that earlier passes read, and then this one with them. */
    readonly readings: Map<bigint, Reading>,
    /** The ledger this pass has read up to. */
    private readonly ledger: number,
    /** A reading from this ledger on shows every payment that others had counted. */
    private readonly settledBy: number,
  ) {}

  /**
   * What to do with `transfer`. Where its invoice was opened is asked only
   * about one that would be settled: every other reason is had without it.
   */
  async decisionOn(transfer: Transfer): Promise<Decision> {
    const known = await this.withoutAsking(transfer);
    if (known !== null) return known;
    const invoice = await this.invoiceOf(transfer);
    const now = await this.now();
    const decision = decide(transfer, invoice, now);
    return decision.action === "skip" ? decision : decide(transfer, invoice, now, await this.openingOf(decision.invoiceId, transfer.ledger));
  }

  /**
   * Why `transfer` does not count, when that shows from what was read before,
   * and otherwise null. Anyone can name every invoice there is, over and over,
   * in a token of their own or with the smallest unit of a real one. To ask
   * for each of them again in every pass took the time of whoever paid next,
   * until their order had expired.
   *
   * An invoice keeps its token, its amount and its expiry, and one that was
   * paid, cancelled or refunded stays so. What is still due on an open one can
   * change. A refund makes it more. A payment that is counted makes it less,
   * and then a small one may be all that is left: what this reconciler counts
   * it knows of (`forget`), and what others did shows in a reading from
   * `settledBy` on. Before that, "too small" is something to ask about.
   */
  private async withoutAsking(transfer: Transfer): Promise<Decision | null> {
    const reading = transfer.muxId === null ? undefined : this.readings.get(transfer.muxId);
    const decision = decide(transfer, reading?.invoice ?? null, reading === undefined ? 0 : await this.now());
    // "Unknown" says no more here than that nobody has read the invoice yet.
    if (decision.action === "settle" || decision.reason === "unknown invoice") return null;
    return decision.reason === "too small to count" && (reading?.ledger ?? 0) < this.settledBy ? null : decision;
  }

  /** The invoice `transfer` names, or null when the vault has none with that number. */
  private async invoiceOf(transfer: Transfer): Promise<Invoice | null> {
    const { muxId, ledger } = transfer;
    if (muxId === null || muxId === 0n) return null;
    const known = this.invoices.get(muxId);
    if (known !== undefined) return known;
    if (muxId >= this.numbered.next && this.numbered.ledger < ledger) {
      this.numbered = await upToDate(ledger, async () => {
        const numbered = await this.vault.numbering();
        if (muxId >= numbered.next && numbered.ledger < ledger) throw new Behind(numbered.ledger);
        return numbered;
      });
    }
    if (muxId >= this.numbered.next) return null;
    if (this.asked++ >= this.most.invoices) throw new MoreToSettle();
    const invoice = await upToDate(ledger, async () => {
      const found = await this.vault.invoice(muxId, ledger);
      // What an invoice has received never gets less. A node that has not seen
      // the last part being counted says that more is due than there is, and a
      // small payment of the rest would pass for one that is too small.
      if (found !== null && found.received < (this.counted.get(muxId)?.received ?? 0n)) throw new Behind();
      return found;
    });
    if (invoice !== null) {
      this.invoices.set(muxId, invoice);
      this.readings.set(muxId, { invoice: { ...invoice, metaHash: NOT_KEPT }, ledger: this.ledger });
      const [oldest] = this.readings.keys();
      if (this.readings.size > MAX_READINGS && oldest !== undefined) this.readings.delete(oldest);
    }
    return invoice;
  }

  /**
   * Where an invoice was opened that a transfer in `ledger` names, or null
   * when that was before `ledger`. The vault keeps no record of it, but its
   * events do. One read of those answers for every invoice of the pass, and
   * later passes add only the ledgers that closed since.
   */
  private async openingOf(invoiceId: bigint, ledger: number): Promise<Position | null> {
    // By this ledger the vault had given the number out. A read of its events
    // that ends sooner can miss the newest invoices, and those would then
    // pass for old ones.
    const needed = this.numbered.ledger;
    if (needed < ledger) return null;
    if (this.openings === undefined || this.openings.from > ledger || this.openings.to < needed) {
      this.openings = await upToDate(needed, () => this.readOpenings(ledger, needed));
    }
    return this.openings.at.get(invoiceId) ?? null;
  }

  /** The invoices opened from `ledger` to `needed` or later, read on from what is known where that reaches back far enough. */
  private async readOpenings(ledger: number, needed: number): Promise<Openings> {
    const known = this.openings !== undefined && this.openings.from <= ledger ? this.openings : undefined;
    const at = new Map(known?.at);
    // In as many reads as it takes. A vault can have emitted any number of events, and only where its invoices were opened is kept.
    for (let from = known === undefined ? ledger : known.to + 1 - OVERLAP; ; ) {
      const { events, startLedger, latestLedger, cut } = await fetchEvents(this.vault.chain.server, [emittedBy(this.vault.id)], from, undefined, this.most.events);
      if (latestLedger < needed && cut !== true) throw new Behind(latestLedger);
      if (startLedger > from && !this.giveUp) throw new LeftOut();
      for (const [id, position] of openingsOf(events)) at.set(id, position);
      if (latestLedger >= needed) return { from: known?.from ?? ledger, to: latestLedger, at };
      from = latestLedger + 1;
    }
  }

  /** The ledger clock, read once. An old one does no harm: the vault holds an expiry against its own. */
  async now(): Promise<number> {
    return (this.clock ??= await this.vault.chain.now());
  }

  /** The pass has counted `amount` for an invoice, in `ledger`. */
  count(invoiceId: bigint, amount: bigint, ledger: number) {
    this.counted.set(invoiceId, { received: (this.invoices.get(invoiceId)?.received ?? 0n) + amount, ledger });
  }

  /** To be asked for again: the pass has tried to settle something for this invoice. */
  forget(invoiceId: bigint) {
    this.invoices.delete(invoiceId);
    this.readings.delete(invoiceId);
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
      upToDate(transfer.ledger, () => this.vault.invoice(invoiceId, transfer.ledger)),
      this.now(),
      upToDate(transfer.ledger, async () => {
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

/**
 * A pass over one of several vaults has done its share, and there is more to
 * settle here. Nothing was passed over: the next pass goes on with the
 * transfer this one ended at.
 */
export class MoreToSettle extends Error {
  constructor() {
    super("more waits here than one pass settles; the next pass goes on with it, after other vaults had their turn");
    this.name = "MoreToSettle";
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
 * Every transfer it looks at is decided about for good: it is settled, or it
 * is skipped and never counted. So the pass takes them in order, and where it
 * cannot settle one it ends and says so in `stopped`; what it had done by
 * then is in `outcomes`. It throws only when the vault or its transfers
 * cannot be read at all.
 *
 * `options.carry` is the `carry` of the last pass over this vault: whoever
 * makes more than one goes through `follow`, which hands it on.
 * `options.inTurn` is for a caller that passes over several vaults at once
 * with one key: every settlement is a transaction from that key's account,
 * which sends one at a time. A pass of theirs also ends when it has done its
 * `SHARE`, with a `MoreToSettle` in `stopped`, so that no vault keeps the
 * others waiting for long, or fills the memory, however much a stranger sends
 * it.
 */
export async function reconcileOnce(
  vault: Vault,
  reconciler: Keypair,
  fromLedger = 0,
  options: { carry?: Carry; inTurn?: InTurn } = {},
): Promise<ReconcileReport> {
  const inTurn: InTurn = options.inTurn ?? ((job) => job());
  const share = options.inTurn === undefined ? NO_SHARE : SHARE;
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
    const own = await fetchEvents(server, [emittedBy(vault.id)], 0, undefined, share.events);
    wanted = firstInvoiceLedger(own.events) ?? own.startLedger;
  }
  const resumed = resumeScan(options.carry, wanted);
  const { events, startLedger, latestLedger, cut } = await fetchEvents(server, [transfersTo(vault.id)], resumed.from, undefined, share.events);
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
      stopped: { transfer: null, invoiceId: null, error: new LeftOut() },
      carry: kept && { ...kept, missed },
    };
  }
  const scannedFrom = hole ? startLedger : (resumed.coveredFrom ?? startLedger);

  const before = kept?.decided ?? [];
  const known = new Set(before.map(positionKey));
  const transfers = pendingTransfers(
    resumed.known,
    events
      .map(parseTransfer)
      .filter((transfer): transfer is Transfer => transfer !== null && transfer.to === vault.id && !known.has(positionKey(transfer.position))),
    cursor,
  );

  // Another copy of this reconciler may be at work too, or was until this one
  // began. Neither tells this one what it counted.
  const others = kept?.left === undefined || (cursor !== null && (kept.left === null || comparePositions(cursor, kept.left) > 0));
  // A read that was cut ends long before the newest ledger, and says nothing about when that is.
  const alone = (others ? undefined : kept?.alone) ?? (cut === true ? undefined : latestLedger);
  const settledBy = alone === undefined ? Infinity : alone + MOST_BEHIND;
  let left = others ? cursor : (kept?.left ?? null);

  const reader = new Reader(vault, new Map(kept?.counted), kept?.openings, missed > MISSED_PASSES, share, new Map(kept?.readings), latestLedger, settledBy);
  /** Settles a payment, or finds that the vault never will. Throws when neither: then it has to wait. */
  const settle = async (transfer: Transfer, invoiceId: bigint): Promise<Outcome> => {
    try {
      const { status, receipt } = await upToDate(transfer.ledger, () =>
        inTurn(() => vault.settle(reconciler, transfer.position, invoiceId, transfer.amount)),
      );
      reader.count(invoiceId, transfer.amount, receipt.ledger);
      left = transfer.position;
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
  let stopped: Stopped | null = null;
  let tried = 0;
  for (const transfer of transfers) {
    let invoiceId: bigint | null = null;
    try {
      const decision = await reader.decisionOn(transfer);
      if (decision.action === "skip") {
        outcomes.push({ transfer, kind: "skipped", reason: decision.reason });
        continue;
      }
      invoiceId = decision.invoiceId;
      // Counted before it is tried: a refusal takes the network's time as well.
      if (tried++ >= share.settlements) throw new MoreToSettle();
      outcomes.push(await settle(transfer, invoiceId));
    } catch (error) {
      // Its share is done, and the network did answer: that is not to pass for silence.
      stopped = { transfer, invoiceId: error instanceof MoreToSettle ? transfer.muxId : invoiceId, error };
      break;
    }
  }
  // It has got through what it read, and there are later ledgers to read.
  if (cut === true) stopped ??= { transfer: null, invoiceId: null, error: new MoreToSettle() };
  // One outcome for each transfer looked at, in order. The rest is what the next pass begins with.
  const waiting = transfers.slice(outcomes.length);
  const decided = [...before, ...outcomes.map((outcome) => outcome.transfer.position)];
  const counted = new Map([...reader.counted].filter(([, { ledger }]) => ledger > latestLedger - MOST_BEHIND));

  return {
    scannedFrom,
    scannedTo: latestLedger,
    resumeFrom: wanted,
    gap: cursor !== null && scannedFrom > ledgerOf(cursor),
    outcomes,
    stopped,
    carry: carryOn(
      {
        ...{ wanted, from: scannedFrom, to: latestLedger, transfers: waiting },
        ...(cut === undefined ? {} : { cut }),
        // Of no use once nothing waits: the next payment is newer than all of it.
        ...(waiting.length === 0 || reader.openings === undefined ? {} : { openings: reader.openings }),
        ...(counted.size === 0 ? {} : { counted }),
        ...(stopped?.error instanceof LeftOut ? { missed } : {}),
        ...{ readings: reader.readings, left },
        ...(alone === undefined ? {} : { alone }),
      },
      decided,
    ),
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
