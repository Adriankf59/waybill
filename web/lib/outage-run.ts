// The outage on one press. A run opens an order, takes the shop's server
// offline for it, pays it from the demo wallet, sees the webhook turned away
// twice, brings the server back, and waits for the file.
//
// What comes next is read each time from where the order stands (`nextMove`)
// and not from a script. So a run that was stopped, that failed, or whose
// page was reloaded goes on from there, and a step somebody took by hand is
// not taken again. Every move is a request one of the page's own buttons
// makes; the shop's server cannot tell a run from a visitor.
//
// No React and no network: the shop, the wallet and the clock are handed in,
// and a test hands in its own.
import { errorText } from "../../packages/reconciler/src/errors.ts";
import type { Mark } from "./order.ts";
import type { OrderView } from "./shop.ts";
import { OwnWords } from "./strings.ts";
import { reason } from "./ui.ts";

/** What a run goes through, in the order it happens. */
export const RUN_STEPS = ["order", "offline", "fund", "pay", "unheard", "back", "release"] as const;
export type RunStep = (typeof RUN_STEPS)[number];

/**
 * After how many refusals a run brings the shop back. The first shows the
 * webhook turned away, the second that Waybill tries again by itself. After
 * one more the shop's server would come back on its own.
 */
export const REFUSALS_SHOWN = 2;

/** How long a run waits before it asks the shop about the order again. */
export const LOOK_MS = 1000;
/**
 * How long it holds the switch before it presses, so that whoever watches has
 * seen the shop as it was. The sender's own wait is longer: this delays no try.
 */
export const PRESS_MS = 1500;

/** What a run goes by. */
export interface RunFacts {
  /** The order as the shop last told it, null until it is placed. It alone says how far the outage and the release are. */
  order: OrderView | null;
  /** The shop did not answer when it was last asked. */
  silent: boolean;
  /** Whether the demo wallet held enough, or friendbot filled it. Null until someone looked. */
  purse: "held" | "filled" | null;
  /** Null while the order is not paid. */
  payment: RunPayment | null;
}

export interface RunPayment {
  /** The transaction, or null when somebody else made it and this browser has not seen which. */
  tx: string | null;
  /** This run sent it, just now. One that was found was sent at some time before. */
  fresh: boolean;
}

export const NOTHING_YET: RunFacts = { order: null, silent: false, purse: null, payment: null };

/** A request a run makes. `look` only asks the shop how the order stands. */
export type RunMove = { make: "order" } | { make: "offline" | "fund" | "pay" | "back" | "look"; order: OrderView };

/** What a run does next, or null when there is nothing left to do. */
export function nextMove({ order, purse, payment }: RunFacts): RunMove | null {
  if (order === null) return { make: "order" };
  // Shipped, or held for a person: neither changes any more by waiting.
  if (order.fulfilledAt !== null || order.review != null) return null;
  const { on, refused } = order.outage;
  // A webhook goes out for a paid invoice only, so one that was turned away says as much as a payment seen.
  if (payment !== null || refused.length > 0) return { make: on && refused.length >= REFUSALS_SHOWN ? "back" : "look", order };
  if (!on) return { make: "offline", order };
  return { make: purse === null ? "fund" : "pay", order };
}

/**
 * The steps, each with how it stands. The first that is not through is where
 * the run is: `now`, or `fail` when it did not go through. An order that was
 * paid while the shop was up has no outage left to show: those steps `ended`.
 */
export function stepsOf(facts: RunFacts, failed = false): { key: RunStep; mark: Mark }[] {
  const { order, purse, payment } = facts;
  const { on, refused } = order?.outage ?? { on: false, refused: [] };
  const shipped = order !== null && order.fulfilledAt !== null;
  const paid = payment !== null || refused.length > 0 || shipped;
  const away = on || refused.length > 0;
  const through: Record<RunStep, boolean> = {
    order: order !== null,
    offline: away,
    fund: purse !== null || paid,
    pay: paid,
    unheard: refused.length > 0 && (!on || refused.length >= REFUSALS_SHOWN),
    back: refused.length > 0 && !on,
    release: shipped,
  };
  const missed = (key: RunStep) => paid && !away && (key === "offline" || key === "unheard" || key === "back");
  const at = RUN_STEPS.find((key) => !through[key] && !missed(key));
  return RUN_STEPS.map((key) => ({
    key,
    mark: through[key] ? "done" : missed(key) ? "ended" : key !== at ? "todo" : failed ? "fail" : "now",
  }));
}

/** Whether an order has a run's steps to show, or to take: one that shipped with the shop up all along has not, and a run pays in XLM. */
export const canRun = (order: OrderView): boolean => order.currency === "XLM" && (order.fulfilledAt === null || order.outage.refused.length > 0);

/** Whether an outage was ended by the shop's own limit, before anyone brought the server back. */
export const endedByItself = ({ outage }: OrderView): boolean => !outage.on && outage.refused.length >= outage.most;

/** Whole seconds on a run's clock when each step was through. One that was through before the clock began has none. */
export type RunTimes = Partial<Record<RunStep, number>>;

/** What a run's seconds are counted on. */
export interface RunClock {
  /** When it began, on `RunDeps.now`. */
  began: number;
  times: RunTimes;
  /** The second at which the run was last set going: 0, or a later one when it had stood still. */
  pressed: number;
  /** It began before there was an order, so the seconds it shows at the end are all that the order took. */
  whole: boolean;
}

/**
 * The clock of a run that is set going from `from` at `now`, on a page whose
 * last run stood at `last.facts`. With the same order it is that run's clock,
 * which goes on: the steps keep their seconds, and the time the run stood still
 * counts, because the order took that long. After a reload nobody knows when
 * the order was begun: the clock is then a new one, and not of the whole.
 */
export function clockFrom(from: RunFacts, last: RunClock & { facts: RunFacts }, now: number): RunClock {
  const goesOn = from.order !== null && from.order.id === last.facts.order?.id;
  return goesOn
    ? { began: last.began, times: last.times, pressed: Math.floor((now - last.began) / 1000), whole: last.whole }
    : { began: now, times: {}, pressed: 0, whole: from.order === null };
}

/** A run that has waited for the sender this long is slow. On testnet the two refusals took 16 to 23 seconds to come, and the release 13 after them. */
const SLOW_SECONDS = 45;

/** Whether a run whose clock shows `seconds` waits for the sender and has done so for longer than it usually takes. */
export const isSlow = (facts: RunFacts, { times, pressed }: Pick<RunClock, "times" | "pressed">, seconds: number): boolean =>
  nextMove(facts)?.make === "look" && seconds - Math.max(pressed, ...Object.values(times)) > SLOW_SECONDS;

/** The shop's server, as the page's buttons use it. */
export interface RunShop {
  /** Places the order, as a buy button does. */
  place(): Promise<OrderView>;
  /** The order as the shop has it now. */
  load(id: string): Promise<OrderView | null>;
  /** The switch on the order's page: takes the server offline for this one order, or brings it back. */
  switchShop(id: string, offline: boolean): Promise<OrderView>;
}

export interface RunWallet {
  /** Sees to it that the demo wallet can pay the order, and says who filled it. */
  fill(order: OrderView): Promise<"held" | "filled">;
  /**
   * Pays the order with a plain transfer, from the wallet `fill` looked at.
   * One that is paid already is not paid again: that payment is the answer.
   */
  pay(order: OrderView): Promise<RunPayment>;
}

export interface RunDeps {
  shop: RunShop;
  wallet: RunWallet;
  /** Milliseconds, on a clock that only goes forward. */
  now(): number;
  /** Resolves after `ms`, or at once when `signal` stops the run. */
  pause(ms: number, signal: AbortSignal): Promise<void>;
}

/** Makes one move, and says what is known after it that was not before. */
async function make(move: RunMove, { shop, wallet, pause }: RunDeps, signal: AbortSignal): Promise<Partial<RunFacts>> {
  switch (move.make) {
    case "order":
      return { order: await shop.place() };
    case "offline":
    case "back":
      await pause(PRESS_MS, signal);
      return signal.aborted ? {} : { order: await shop.switchShop(move.order.id, move.make === "offline") };
    case "fund":
      return { purse: await wallet.fill(move.order) };
    case "pay":
      return { payment: await wallet.pay(move.order) };
    case "look": {
      await pause(LOOK_MS, signal);
      if (signal.aborted) return {};
      // No answer is no failure of the run: what was known stays, and it asks again.
      const order = await shop.load(move.order.id).catch(() => null);
      return order === null ? { silent: true } : { silent: false, order };
    }
  }
}

const throughIn = (facts: RunFacts) => stepsOf(facts).flatMap(({ key, mark }) => (mark === "done" ? [key] : []));

/** How a run ended. `why` is the reason the last step did not go through: the key of the app's own line, or the words of whoever refused it. */
export type RunEnd = { state: "done" | "stopped" } | { state: "failed"; why: string };

/**
 * Runs the outage on from where `from` says it stands, and tells `tell` what
 * is known after every move. Stopped through `signal`, it makes no further
 * move. One that is under way is seen through: a payment that was sent
 * cannot be taken back, and its transaction is worth knowing. The steps'
 * seconds are counted on `clock`, by default one that begins now.
 */
export async function runOutage(
  from: RunFacts,
  deps: RunDeps,
  signal: AbortSignal,
  tell: (facts: RunFacts, times: RunTimes) => void,
  { began, times: seen }: Pick<RunClock, "began" | "times"> = { began: deps.now(), times: {} },
): Promise<RunEnd> {
  const before = throughIn(from);
  let facts = from;
  let times = seen;
  for (;;) {
    const move = nextMove(facts);
    if (move === null) return { state: "done" };
    if (signal.aborted) return { state: "stopped" };
    try {
      facts = { ...facts, ...(await make(move, deps, signal)) };
    } catch (error) {
      // A payment that the stop kept from being signed did not fail.
      return signal.aborted ? { state: "stopped" } : { state: "failed", why: error instanceof OwnWords ? error.key : reason(errorText(error)) };
    }
    const seconds = Math.floor((deps.now() - began) / 1000);
    const fresh = throughIn(facts).filter((key) => !before.includes(key) && times[key] === undefined);
    times = { ...times, ...Object.fromEntries(fresh.map((key) => [key, seconds])) };
    tell(facts, times);
  }
}
