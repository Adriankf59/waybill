/**
 * The recording the recovery lab replays: what happened, step by step, when
 * the delivery engine and the shop's server were run on one machine against
 * a vault made of fixtures. `lab.ts` writes it; the page at /recovery/ reads
 * it and shows nothing it does not hold.
 *
 * A trace is public. It carries counts, statuses, amounts and times on the
 * lab's own clock. It never carries a key, a signature, a header, a body, an
 * order's id or the address of a file, and `parseTrace` refuses any field it
 * does not know, so none can ride along.
 *
 * This file is bundled for the browser: it imports nothing.
 */
export const TRACE_SCHEMA = "waybill-recovery-trace/2";

/**
 * The first three are about delivery: the shop cannot be reached, nothing
 * goes wrong, the shop's answer is lost. The other four are about the
 * payment: it comes in two parts, it is for another amount than the shop
 * asked, it comes after the invoice expired, the invoice was cancelled.
 */
export type ScenarioId = "outage" | "normal" | "duplicate" | "partial" | "mismatch" | "expired" | "cancelled";
/** In the order the lab offers them. The first is the one it opens with. */
export const SCENARIOS: readonly ScenarioId[] = ["outage", "normal", "duplicate", "partial", "mismatch", "expired", "cancelled"];

/** Where an order stands at the shop, as `OrderView.state` has it. */
export type ShopState = "pending" | "retrying" | "fulfilled" | "needs_review";
const SHOP_STATES: readonly ShopState[] = ["pending", "retrying", "fulfilled", "needs_review"];
export type LedgerState = "Open" | "Partial" | "Paid" | "Cancelled" | "Refunded";
const LEDGER_STATES: readonly LedgerState[] = ["Open", "Partial", "Paid", "Cancelled", "Refunded"];
/** Why an event waits for a person at the shop, as `OrderView.review` has it. */
export type ReviewReason = "no-order" | "other-vault" | "other-asset" | "other-amount";
const REVIEW_REASONS: readonly ReviewReason[] = ["no-order", "other-vault", "other-asset", "other-amount"];

/** What each side held right after a step, read from that side and not worked out. */
export interface After {
  /** The invoice at the simulated vault. Amounts in the asset's smallest unit. */
  ledger: {
    status: LedgerState;
    /** Open or part paid, and past its expiry on the lab's clock: a payment is no longer counted. */
    expired: boolean;
    /** What the invoice asks. The shop's order may say otherwise: see the `mismatch` scenario. */
    asked: string;
    /** Counted for the invoice so far. */
    received: string;
    /** Released by the vault, fee included. */
    paidOut: string;
  };
  /** The shop's own record, as its server answers for the order. */
  shop: {
    state: ShopState;
    /** Rights to the file: none, or the one a paid order gets. */
    rights: 0 | 1;
    /** How often an event about this order reached the shop's server, repeats included. */
    received: number;
    /** What asking for the file answers: 402 while it is locked, 200 once it is released. */
    download: 200 | 402;
    /** Why the order waits for a person, when it does. */
    review: ReviewReason | null;
  };
  /** The shop's orders file, read back from disk. */
  disk: { orders: number; shipped: number };
  /** The sender: Waybill's delivery engine and its checkpoint. */
  sender: {
    /** A paid event the shop has not acknowledged yet. */
    owed: boolean;
    failing: boolean;
    /** Tries in a row that did not get through. */
    failures: number;
    /** When it will try again, on the lab's clock, while one is failing. */
    nextTryAt: number | null;
  };
  /** Requests that arrived at the receiver's door so far, whoever sent them. */
  requests: number;
  /** How many of those reached the shop's server. */
  reached: number;
}

interface Moment {
  /** Milliseconds on the lab's clock since the scenario began. The clock is moved by hand: it measures nothing. */
  at: number;
  after: After;
}

/** A transfer to the invoice's address, and what the simulated vault made of it. */
export interface Payment extends Moment {
  kind: "payment";
  amount: string;
  /** Whether the vault counted it for the invoice. One that is not counted stays in the vault as funds outside invoices. */
  counted: boolean;
  /** Why it was not counted, in the reconciler's words. */
  reason: string | null;
  /** What the vault paid out and kept, when this payment covered the invoice. */
  net: string | null;
  fee: string | null;
}

/** One request to the shop's webhook. */
export interface Delivery extends Moment {
  kind: "delivery";
  /** Its number among all requests at the receiver's door, from 1. */
  request: number;
  /** The sender's first try, a later try of the sender's, or the same request arriving again after it was taken. */
  try: "initial" | "retry" | "repeat";
  by: "sender" | "network";
  /** What the lab did to this request: answered 503 at the door, or let the shop's answer get lost. */
  fault: "outage" | "lost-answer" | null;
  /** Whether the shop's server got it. */
  reached: boolean;
  /** The status the shop's server answered with, when it got it. */
  answer: number | null;
  /** The status whoever sent it saw. Null when no answer came back. */
  seen: number | null;
}

export type Step =
  | (Moment & { kind: "order" })
  | Payment
  | Delivery
  /** Processes stopped and started again. They know only what is on disk. */
  | (Moment & { kind: "restart"; who: ("shop" | "sender")[] })
  /** The shop's server started anew, to read its state back from disk. */
  | (Moment & { kind: "reload" })
  /** Time passes on the lab's clock, and nothing else happens. */
  | (Moment & { kind: "wait" })
  /** The vault's owner cancels the invoice. */
  | (Moment & { kind: "cancel" });

export interface Scenario {
  id: ScenarioId;
  /** What the shop's order asks, in the asset's smallest unit; `invoice` is its number at the simulated vault. */
  order: { product: string; currency: "XLM" | "USDC"; amount: string; invoice: string };
  /** The step the lab opens at: everything up to it has happened. */
  open: number;
  /** The last step of the story. After it come only repeats. */
  recovered: number;
  steps: Step[];
}

export interface Trace {
  schema: typeof TRACE_SCHEMA;
  /** The ledger part is a simulation. A trace never claims a network. */
  ledger: "fixture";
  /** Times are on a clock moved by hand. */
  clock: "virtual";
  scenarios: Scenario[];
}

type Json = Record<string, unknown>;

/** `value` as an object with exactly `keys`. Anything missing or extra is damage. */
function shape(value: unknown, what: string, keys: readonly string[]): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  const found = Object.keys(value);
  const extra = found.find((key) => !keys.includes(key));
  if (extra !== undefined) throw new Error(`${what} has a field this lab does not know: ${extra}`);
  const missing = keys.find((key) => !found.includes(key));
  if (missing !== undefined) throw new Error(`${what} lacks ${missing}`);
  return value as Json;
}

function count(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`${what} is not a count`);
  return value;
}

function units(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^\d{1,39}$/.test(value)) throw new Error(`${what} is not an amount`);
  return value;
}

function oneOf<T extends string>(value: unknown, what: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw new Error(`${what} is not one of ${allowed.join(", ")}`);
  return value as T;
}

function flag(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${what} is not yes or no`);
  return value;
}

/** An HTTP status, or null. */
function status(value: unknown, what: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 100 || value > 599) throw new Error(`${what} is not an HTTP status`);
  return value;
}

function parseAfter(raw: unknown, what: string): After {
  const after = shape(raw, what, ["ledger", "shop", "disk", "sender", "requests", "reached"]);
  const ledger = shape(after.ledger, `${what}: ledger`, ["status", "expired", "asked", "received", "paidOut"]);
  const shop = shape(after.shop, `${what}: shop`, ["state", "rights", "received", "download", "review"]);
  const disk = shape(after.disk, `${what}: disk`, ["orders", "shipped"]);
  const sender = shape(after.sender, `${what}: sender`, ["owed", "failing", "failures", "nextTryAt"]);
  const rights = count(shop.rights, `${what}: rights`);
  if (rights > 1) throw new Error(`${what}: an order has ${rights} rights to its file, and it can have one at most`);
  const download = status(shop.download, `${what}: download`);
  if (download !== 200 && download !== 402) throw new Error(`${what}: download is neither 200 nor 402`);
  return {
    ledger: {
      status: oneOf(ledger.status, `${what}: ledger status`, LEDGER_STATES),
      expired: flag(ledger.expired, `${what}: expired`),
      asked: units(ledger.asked, `${what}: asked`),
      received: units(ledger.received, `${what}: received`),
      paidOut: units(ledger.paidOut, `${what}: paidOut`),
    },
    shop: {
      state: oneOf(shop.state, `${what}: state`, SHOP_STATES),
      rights: rights as 0 | 1,
      received: count(shop.received, `${what}: received`),
      download,
      review: shop.review === null ? null : oneOf(shop.review, `${what}: review`, REVIEW_REASONS),
    },
    disk: { orders: count(disk.orders, `${what}: orders on disk`), shipped: count(disk.shipped, `${what}: shipped on disk`) },
    sender: {
      owed: flag(sender.owed, `${what}: owed`),
      failing: flag(sender.failing, `${what}: failing`),
      failures: count(sender.failures, `${what}: failures`),
      nextTryAt: sender.nextTryAt === null ? null : count(sender.nextTryAt, `${what}: nextTryAt`),
    },
    requests: count(after.requests, `${what}: requests`),
    reached: count(after.reached, `${what}: reached`),
  };
}

function parseStep(raw: unknown, what: string): Step {
  const kind = typeof raw === "object" && raw !== null ? (raw as Json).kind : undefined;
  const base = ["kind", "at", "after"];
  if (kind === "order" || kind === "reload" || kind === "wait" || kind === "cancel") {
    const step = shape(raw, what, base);
    return { kind, at: count(step.at, `${what}: at`), after: parseAfter(step.after, what) };
  }
  if (kind === "payment") {
    const step = shape(raw, what, [...base, "amount", "counted", "reason", "net", "fee"]);
    const counted = flag(step.counted, `${what}: counted`);
    const reason = step.reason === null ? null : step.reason;
    if (reason !== null && (typeof reason !== "string" || !/^[a-z][a-z ]{1,40}$/.test(reason))) throw new Error(`${what}: reason is not a reason`);
    if (counted !== (reason === null)) throw new Error(`${what}: a payment is counted, or has a reason why not`);
    const net = step.net === null ? null : units(step.net, `${what}: net`);
    const fee = step.fee === null ? null : units(step.fee, `${what}: fee`);
    if ((net === null) !== (fee === null) || (net !== null && !counted)) throw new Error(`${what}: a payout has a net and a fee, and comes of a counted payment`);
    return { kind, at: count(step.at, `${what}: at`), amount: units(step.amount, `${what}: amount`), counted, reason, net, fee, after: parseAfter(step.after, what) };
  }
  if (kind === "restart") {
    const step = shape(raw, what, [...base, "who"]);
    if (!Array.isArray(step.who) || step.who.length === 0) throw new Error(`${what}: who is not a list`);
    return {
      kind,
      at: count(step.at, `${what}: at`),
      who: step.who.map((one) => oneOf(one, `${what}: who`, ["shop", "sender"] as const)),
      after: parseAfter(step.after, what),
    };
  }
  if (kind === "delivery") {
    const step = shape(raw, what, [...base, "request", "try", "by", "fault", "reached", "answer", "seen"]);
    const reached = flag(step.reached, `${what}: reached`);
    const answer = status(step.answer, `${what}: answer`);
    if (reached !== (answer !== null)) throw new Error(`${what}: the shop's server answers exactly the requests that reach it`);
    return {
      kind,
      at: count(step.at, `${what}: at`),
      request: count(step.request, `${what}: request`),
      try: oneOf(step.try, `${what}: try`, ["initial", "retry", "repeat"] as const),
      by: oneOf(step.by, `${what}: by`, ["sender", "network"] as const),
      fault: step.fault === null ? null : oneOf(step.fault, `${what}: fault`, ["outage", "lost-answer"] as const),
      reached,
      answer,
      seen: status(step.seen, `${what}: seen`),
      after: parseAfter(step.after, what),
    };
  }
  throw new Error(`${what} is of a kind this lab does not know`);
}

function parseScenario(raw: unknown): Scenario {
  const scenario = shape(raw, "A scenario", ["id", "order", "open", "recovered", "steps"]);
  const id = oneOf(scenario.id, "A scenario's id", SCENARIOS);
  const what = `Scenario ${id}`;
  const order = shape(scenario.order, `${what}: order`, ["product", "currency", "amount", "invoice"]);
  if (typeof order.product !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(order.product)) throw new Error(`${what}: product is not a product's id`);
  if (!Array.isArray(scenario.steps) || scenario.steps.length === 0) throw new Error(`${what} has no steps`);
  const steps = scenario.steps.map((step, index) => parseStep(step, `${what}, step ${index + 1}`));

  // The counters are what the page shows, so they have to agree with the steps they sit on.
  let requests = 0;
  let reached = 0;
  let at = 0;
  steps.forEach((step, index) => {
    const where = `${what}, step ${index + 1}`;
    if (index === 0 && step.kind !== "order") throw new Error(`${what} does not begin with the order`);
    if (step.at < at) throw new Error(`${where} is earlier than the step before it`);
    at = step.at;
    if (step.kind === "delivery") {
      requests += 1;
      if (step.reached) reached += 1;
      if (step.request !== requests) throw new Error(`${where} is request ${step.request} where ${requests} was due`);
    }
    if (step.after.requests !== requests || step.after.reached !== reached) throw new Error(`${where}: the counts of requests do not add up`);
  });

  const open = count(scenario.open, `${what}: open`);
  const recovered = count(scenario.recovered, `${what}: recovered`);
  if (open > recovered || recovered >= steps.length) throw new Error(`${what}: open and recovered do not point into its steps`);
  if (steps.slice(recovered + 1).some((step) => step.kind !== "delivery" || step.try !== "repeat")) {
    throw new Error(`${what}: something other than a repeat comes after the story's end`);
  }
  return {
    id,
    order: {
      product: order.product,
      currency: oneOf(order.currency, `${what}: currency`, ["XLM", "USDC"] as const),
      amount: units(order.amount, `${what}: amount`),
      invoice: units(order.invoice, `${what}: invoice`),
    },
    open,
    recovered,
    steps,
  };
}

/**
 * Reads a trace, checking every field, and returns it rebuilt from the
 * fields it knows. Throws with the reason when the value is not a whole
 * trace: a recording that is damaged is not replayed in part.
 */
export function parseTrace(raw: unknown): Trace {
  const trace = shape(raw, "The recording", ["schema", "ledger", "clock", "scenarios"]);
  if (trace.schema !== TRACE_SCHEMA) throw new Error(`The recording is not a ${TRACE_SCHEMA}`);
  if (trace.ledger !== "fixture") throw new Error("The recording claims a ledger, and this lab replays simulated ones only");
  if (trace.clock !== "virtual") throw new Error("The recording's clock is not the lab's own");
  if (!Array.isArray(trace.scenarios)) throw new Error("The recording has no list of scenarios");
  const scenarios = trace.scenarios.map(parseScenario);
  for (const id of SCENARIOS) {
    if (scenarios.filter((scenario) => scenario.id === id).length !== 1) throw new Error(`The recording does not hold the ${id} scenario exactly once`);
  }
  return { schema: TRACE_SCHEMA, ledger: "fixture", clock: "virtual", scenarios };
}
