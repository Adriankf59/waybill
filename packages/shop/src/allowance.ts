/**
 * How much of the shop one visitor may have, and how much all of them
 * together: orders, each of which is a transaction the shop pays for, and
 * outages, each of which can hold up the orders paid after it.
 *
 * The service's `RateLimiter` counts requests, whatever becomes of them.
 * This counts what was had. A request that any limit refuses uses up none of
 * the others, and what came to nothing is given back. Pure, apart from the
 * clock that is passed in, and in memory only: who had what is written
 * nowhere, so a restart forgets it.
 */

/** So many in so long. They come free again one by one, evenly over that time. */
export interface Rate {
  many: number;
  perMs: number;
}

/** Which limit is in the way of a visitor, and for how long. */
export interface Refusal extends Rate {
  /**
   * - `own`: the visitor has had as many as one may;
   * - `kept`: the rest of what all share is kept for visitors who have had none lately;
   * - `none`: of what all share, nothing is left for anybody.
   */
  why: "own" | "kept" | "none";
  /** Milliseconds until it is worth asking again. */
  waitMs: number;
}

/**
 * The part of what is shared that goes only to visitors who have had none
 * lately. Without it a few of them, each within their own limit, could have
 * all of it, and whoever comes for the first time would find the door shut.
 */
const KEPT_FOR_NEWCOMERS = 1 / 4;

/**
 * Who a limit of hours or days is for: an address, or the network an IPv6
 * address is in. `clientKey` counts an IPv6 client by its /64, which does for
 * a minute. But one home or office can be given a whole /48, and in there
 * are 65,536 of those.
 */
export function visitorOf(client: string): string {
  const network = /^((?:[0-9a-f]+:){2}[0-9a-f]+):[0-9a-f]+::\/64$/.exec(client)?.[1];
  return network === undefined ? client : `${network}::/48`;
}

/**
 * A visitor, for the log: the network they come from. The log is kept, and
 * whose address it was is nobody's business there. But it has to show whether
 * the shop tells its visitors apart: behind a proxy that hands on an address
 * of its own, every order counts for the same few networks.
 */
export const networkOf = (visitor: string): string => visitor.replace(/^(\d+\.\d+\.\d+)\.\d+$/, "$1.0/24");

/** What is left of a rate, for each key by itself. */
class Tally {
  /** By the last time each key had one, oldest first. A key whose time is over has everything again, and is forgotten. */
  private readonly had = new Map<string, { left: number; at: number }>();

  constructor(readonly rate: Rate) {}

  left(key: string, now: number): number {
    const last = this.had.get(key);
    if (last === undefined) return this.rate.many;
    return Math.min(this.rate.many, last.left + (Math.max(0, now - last.at) * this.rate.many) / this.rate.perMs);
  }

  /** Whether `key` has had one within the time the rate is for. */
  hadLately(key: string, now: number): boolean {
    const last = this.had.get(key);
    return last !== undefined && now - last.at < this.rate.perMs;
  }

  /** Milliseconds until `wanted` of them are there for `key`. */
  wait(key: string, wanted: number, now: number): number {
    return Math.ceil(((wanted - this.left(key, now)) * this.rate.perMs) / this.rate.many);
  }

  take(key: string, now: number) {
    const left = this.left(key, now) - 1;
    this.had.delete(key); // put in again below, so the map stays in order
    this.had.set(key, { left, at: now });
    for (const old of this.had.keys()) {
      if (this.hadLately(old, now)) break;
      this.had.delete(old);
    }
  }

  giveBack(key: string, now: number) {
    const last = this.had.get(key);
    if (last === undefined) return;
    if (this.left(key, now) + 1 >= this.rate.many) this.had.delete(key);
    else last.left += 1;
  }
}

/** The key of a tally that everybody is counted in. */
const ALL = "all";

/** Something visitors share: each may have `own` of it, and all of them together every rate in `shared`. */
export class Shares {
  private readonly own: Tally;
  private readonly shared: Tally[];

  constructor(own: Rate, shared: readonly Rate[]) {
    this.own = new Tally(own);
    this.shared = shared.map((rate) => new Tally(rate));
  }

  /** Takes one for `visitor`. When a limit is in the way it takes nothing, and says which: of several, the one to wait for longest. */
  take(visitor: string, now: number): Refusal | null {
    if (this.own.left(visitor, now) < 1) return { why: "own", ...this.own.rate, waitMs: this.own.wait(visitor, 1, now) };
    const kept = this.own.hadLately(visitor, now) ? KEPT_FOR_NEWCOMERS : 0;
    const refusals = this.shared.flatMap((tally): Refusal[] => {
      const left = tally.left(ALL, now);
      const wanted = 1 + tally.rate.many * kept;
      return left >= wanted ? [] : [{ why: left < 1 ? "none" : "kept", ...tally.rate, waitMs: tally.wait(ALL, wanted, now) }];
    });
    if (refusals.length > 0) return refusals.reduce((longest, one) => (one.waitMs > longest.waitMs ? one : longest));

    this.own.take(visitor, now);
    for (const tally of this.shared) tally.take(ALL, now);
    return null;
  }

  /** Gives back one that `visitor` took and that came to nothing. */
  giveBack(visitor: string, now: number) {
    this.own.giveBack(visitor, now);
    for (const tally of this.shared) tally.giveBack(ALL, now);
  }

  /** Counts one that was had at `at`, before this process started: the oldest first. Who had it is not on record. */
  recall(at: number) {
    for (const tally of this.shared) if (tally.left(ALL, at) >= 1) tally.take(ALL, at);
  }
}
