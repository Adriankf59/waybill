/**
 * What the service pays to settle. Its own account signs and pays for every
 * settlement, and the contracts that a settlement reaches decide what it
 * costs. One of them is the token the invoice is billed in, which can be
 * anybody's. So one settlement may cost so much and no more, and so may one
 * vault in a day, and both are much less for an invoice in a token this
 * service does not know; and a settlement that fails on the ledger, where it
 * is paid for all the same, is left alone for longer each time.
 *
 * Nothing is given up here. The payment waits, and the ones after it wait
 * with it, because the vault's cursor only moves forward. The error says why
 * in words, and the service puts that into the vault's status.
 */
import { FailedInLedger, FeeTooHigh, payingAtMost } from "../../sdk/src/chain.ts";
import { knownAssets, positionKey, Vault, type Chain, type Invoice, type Position, type Receipt, type Source, type Status } from "../../sdk/src/index.ts";
import { formatUnits } from "./report.ts";

const DAY_MS = 24 * 60 * 60_000;
/** A price that was too high is asked again after this long. */
const PRICE_WAIT_MS = 60_000;
/** After a failure on the ledger a payment is left alone this long, and after each further one twice as long as the time before. */
const FIRST_WAIT_MS = 15_000;
/** So many failures in a row, and the payment is set aside: from then on it is tried once in `ASIDE_MS`. */
const FAILURES_ASIDE = 5;
const ASIDE_MS = 60 * 60_000;

/**
 * The most a settlement may cost, in XLM, unless WAYBILL_MAX_SETTLE_FEE says
 * otherwise. On testnet a usual one is quoted less than a tenth of an XLM. The
 * dearest honest ones it has seen were quoted 47.7, on 22 Dec 2026, when it
 * held more contract data than its target: each a vault's first in an asset.
 */
const DEFAULT_MAX_SETTLE_FEE = 50;
/**
 * The most one vault's settlements may cost in a day, in XLM, unless
 * WAYBILL_MAX_DAILY_FEES says otherwise: four as dear as that, or thousands of
 * usual ones.
 */
const DEFAULT_MAX_DAILY_FEES = 200;
/**
 * The same two for an invoice in a token that `knownAssets` does not list,
 * unless WAYBILL_MAX_SETTLE_FEE_OTHER and WAYBILL_MAX_DAILY_FEES_OTHER say
 * otherwise. Its contract asks what it likes, and it comes out of the one
 * account that settles for every merchant: with the limits above, forty vaults
 * of a stranger's could empty it in a day, and then nobody was settled. The
 * dear honest settlements were all in tokens the service knows. A usual one
 * costs a tenth of the first of these at most, in any token.
 */
const DEFAULT_MAX_SETTLE_FEE_OTHER = 1;
const DEFAULT_MAX_DAILY_FEES_OTHER = 5;
/**
 * What a settlement offers for its place in a ledger, in stroops: a hundredth
 * of an XLM. With room for all the network takes 100 of them. Without, the
 * lowest offers are left out, and whoever offers 100 like everybody else waits
 * a minute in the queue of all vaults and tries again with the same.
 */
const BID = "100000";

/** Both in stroops. */
export interface FeeLimits {
  /** For one settlement. */
  settlement: bigint;
  /** For all the settlements of one vault in a day. */
  day: bigint;
}

/** An amount of XLM in stroops, or `otherwise` when the setting is left out. One that cannot be used is an error: whoever set a limit must not get another. */
function xlmFrom(name: string, setting: string | undefined, otherwise: number): bigint {
  const xlm = setting === undefined || setting.trim() === "" ? otherwise : Number(setting);
  const stroops = Number.isFinite(xlm) ? BigInt(Math.round(xlm * 1e7)) : 0n;
  if (stroops <= 0n) throw new Error(`${name} is "${setting}". It has to be an amount of XLM above zero, such as 5 or 0.5`);
  return stroops;
}

/** The limits from WAYBILL_MAX_SETTLE_FEE and WAYBILL_MAX_DAILY_FEES. */
export const feeLimits = (env: Record<string, string | undefined>): FeeLimits => ({
  settlement: xlmFrom("WAYBILL_MAX_SETTLE_FEE", env.WAYBILL_MAX_SETTLE_FEE, DEFAULT_MAX_SETTLE_FEE),
  day: xlmFrom("WAYBILL_MAX_DAILY_FEES", env.WAYBILL_MAX_DAILY_FEES, DEFAULT_MAX_DAILY_FEES),
});

/** The limits for tokens this service does not know. Left out, they are never above the ones for all tokens. */
export function otherFeeLimits(env: Record<string, string | undefined>): FeeLimits {
  const { settlement, day } = feeLimits(env);
  return {
    settlement: xlmFrom("WAYBILL_MAX_SETTLE_FEE_OTHER", env.WAYBILL_MAX_SETTLE_FEE_OTHER, Math.min(DEFAULT_MAX_SETTLE_FEE_OTHER, Number(settlement) / 1e7)),
    day: xlmFrom("WAYBILL_MAX_DAILY_FEES_OTHER", env.WAYBILL_MAX_DAILY_FEES_OTHER, Math.min(DEFAULT_MAX_DAILY_FEES_OTHER, Number(day) / 1e7)),
  };
}

/**
 * What each vault has cost of late, by its id. A limit for one settlement
 * alone would leave the service paying it again and again, for a token that
 * asks just under it. It is paid off evenly over a day, and kept in memory: a
 * restart begins anew.
 */
export class Spending {
  private readonly spent = new Map<string, { stroops: number; at: number }>();

  constructor(readonly limits: FeeLimits) {}

  private owed(id: string, now: number): number {
    const last = this.spent.get(id);
    if (last === undefined) return 0;
    const paidOff = (Math.max(0, now - last.at) * Number(this.limits.day)) / DAY_MS;
    return Math.max(0, last.stroops - paidOff);
  }

  /** What a vault may still cost now, in stroops. */
  left(id: string, now = Date.now()): bigint {
    const left = Math.floor(Number(this.limits.day) - this.owed(id, now));
    return BigInt(Math.max(0, left));
  }

  add(id: string, stroops: bigint, now = Date.now()) {
    this.spent.set(id, { stroops: this.owed(id, now) + Number(stroops), at: now });
    for (const other of [...this.spent.keys()]) if (this.owed(other, now) === 0) this.spent.delete(other);
  }

  /** Vaults that owe something right now, as far as they were looked at. */
  get size(): number {
    return this.spent.size;
  }
}

/**
 * Why a payment is not settled for now: the network asks more for it than the
 * service pays for one settlement (`price`), or than is left of what it pays
 * for this vault in a day (`day`), or it failed on the ledger (`failed`).
 */
export type PutOffBy = "price" | "day" | "failed";

/** A payment the vault may well take, left alone until `until` because of what trying it costs. */
export class PutOff extends Error {
  constructor(
    message: string,
    readonly by: PutOffBy,
    /** In milliseconds, on this machine's clock. */
    readonly until: number,
  ) {
    super(message);
    this.name = "PutOff";
  }
}

const REST_WAITS = "The payments after it wait with it, until it is settled, or the invoice expires or its owner cancels it";

/** A price to three digits: enough to know it by, and not a new line in the log each time a stroop of it moves. */
const about = (stroops: bigint) => Number((Number(stroops) / 1e7).toPrecision(3));

function tooDear(invoiceId: bigint, fee: bigint, limits: FeeLimits, by: "price" | "day", other: boolean): string {
  const [where, setting] = other ? [" in a token it does not know", "_OTHER"] : ["", ""];
  const limit =
    by === "price"
      ? `this service pays at most ${formatUnits(limits.settlement)} for one settlement${where} (WAYBILL_MAX_SETTLE_FEE${setting})`
      : `less than that is left of the ${formatUnits(limits.day)} XLM it pays for one vault in a day${other ? `, for invoices${where}` : ""} (WAYBILL_MAX_DAILY_FEES${setting})`;
  return `invoice ${invoiceId} waits: the network asks about ${about(fee)} XLM in fees to settle it, and ${limit}. Nothing was signed, and the price is asked again every minute. ${REST_WAITS}`;
}

function failedAgain(invoiceId: bigint, { hash, ledger }: FailedInLedger, failures: number, waitMs: number): string {
  const aside = failures >= FAILURES_ASIDE;
  return (
    `invoice ${invoiceId} ${aside ? "is set aside" : "waits"}: its settlement has failed on the ledger ${failures === 1 ? "once" : `${failures} times in a row`}, ` +
    `and every try is paid for (the last was transaction ${hash} in ledger ${ledger}). ` +
    `${aside ? "From now on it is tried once an hour" : `It is tried again after ${waitMs / 1000} seconds`}. ${REST_WAITS}`
  );
}

/** A vault, as the service settles for it: within the limits above, and with patience for a payment that keeps failing. */
export class ServedVault extends Vault {
  /** The payment that was put off last, and how often in a row it has failed on the ledger. */
  private last: { payment: string; failures: number; since: number; error: PutOff } | null = null;
  /** The invoice that was read last. A pass reads one right before it settles for it. */
  private read: { invoiceId: bigint; asset: string } | null = null;

  constructor(
    chain: Chain,
    id: string,
    private readonly spending: Spending,
    /** What it has cost for invoices in tokens this service does not know. Left out by whoever settles for a vault of their own. */
    private readonly spendingOnOthers: Spending = spending,
  ) {
    super(chain, id);
  }

  override async invoice(invoiceId: bigint, asOf = 0): Promise<Invoice | null> {
    const invoice = await super.invoice(invoiceId, asOf);
    if (invoice !== null) this.read = { invoiceId, asset: invoice.asset };
    return invoice;
  }

  /** The limits that settling for this invoice falls under: by its token, whose contract has a say in what that costs. */
  private async spendingFor(invoiceId: bigint): Promise<Spending> {
    if (this.spendingOnOthers === this.spending) return this.spending;
    const asset = this.read?.invoiceId === invoiceId ? this.read.asset : (await this.invoice(invoiceId))?.asset;
    return knownAssets(this.chain.networkPassphrase).some(({ contract }) => contract === asset) ? this.spending : this.spendingOnOthers;
  }

  override async settle(reconciler: Source, reported: Position, invoiceId: bigint, amount: bigint): Promise<{ status: Status; receipt: Receipt }> {
    const payment = positionKey(reported);
    const before = this.last?.payment === payment ? this.last : null;
    const now = Date.now();
    // Not asked about at all while it waits. A clock that was set back ends the wait.
    if (before !== null && now >= before.since && now < before.error.until) throw before.error;

    const spending = await this.spendingFor(invoiceId);
    const { limits } = spending;
    const left = spending.left(this.id);
    const signer = payingAtMost(reconciler, left < limits.settlement ? left : limits.settlement, BID);
    let signedFor = 0n;
    const counting: typeof signer = {
      ...signer,
      signTransaction: (tx, networkPassphrase) => {
        signedFor += BigInt(tx.fee);
        return signer.signTransaction(tx, networkPassphrase);
      },
    };
    try {
      const settled = await super.settle(counting, reported, invoiceId, amount);
      spending.add(this.id, signedFor);
      this.last = null;
      return settled;
    } catch (error) {
      if (error instanceof FeeTooHigh) {
        const by = error.fee > limits.settlement ? "price" : "day";
        const words = tooDear(invoiceId, error.fee, limits, by, spending !== this.spending);
        throw this.putOff(payment, before?.failures ?? 0, new PutOff(words, by, Date.now() + PRICE_WAIT_MS));
      }
      if (error instanceof FailedInLedger) {
        spending.add(this.id, signedFor);
        const failures = (before?.failures ?? 0) + 1;
        const waitMs = failures < FAILURES_ASIDE ? FIRST_WAIT_MS * 2 ** (failures - 1) : ASIDE_MS;
        throw this.putOff(payment, failures, new PutOff(failedAgain(invoiceId, error, failures, waitMs), "failed", Date.now() + waitMs));
      }
      throw error;
    }
  }

  private putOff(payment: string, failures: number, error: PutOff): PutOff {
    this.last = { payment, failures, since: Date.now(), error };
    return error;
  }
}
