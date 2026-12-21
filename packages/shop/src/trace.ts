/**
 * The recordings the recovery lab replays: what happened, step by step, when
 * the delivery engine and the shop's server were run on one machine, against
 * a vault made of fixtures or around one recorded testnet payment. `lab.ts`
 * writes them; the page at /recovery/ reads them and shows nothing they do
 * not hold.
 *
 * A trace is public. It carries counts, statuses, amounts and times on the
 * lab's own clock. It never carries a key, a signature, a header, a body, an
 * order's id or the address of a file, and `parseTrace` refuses any field it
 * does not know, so none can ride along.
 *
 * A trace says where its ledger part comes from, and the two kinds are two
 * versions that are never mixed. Version 2 is the lab's own: a vault made
 * of fixtures, and nothing on any network. Version 3 is one real payment,
 * read from a recording of testnet and checked by `recorded.ts`, run through
 * the same engine and shop with the same outages made by the lab: the
 * payment is testnet's, the outage is this machine's.
 *
 * This file is bundled for the browser: it imports nothing.
 */
export const TRACE_SCHEMA = "waybill-recovery-trace/2";
/** A real payment from a recording of testnet, replayed through an outage the lab made. */
export const RECORDED_TRACE_SCHEMA = "waybill-recovery-trace/3";
/** The only network a version 3 trace may name. */
export const TESTNET = "Test SDF Network ; September 2015";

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
  /** Who sent it. `network` is whoever is not the sender: in every recording so far the lab itself, sending a taken request again. */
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
  /** The shop's server and the sender stopped and started again, as new ones inside the lab's one process. They know only what is on disk. */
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
  /**
   * Version 3 only: what a new shop server read from disk after the last
   * step, repeats and all. Not a step, because only repeats follow the story.
   */
  reopened?: After;
}

/** The lab's own recording: every part of it ran on this machine. */
export interface FixtureTrace {
  schema: typeof TRACE_SCHEMA;
  /** The ledger part is a simulation. A trace of this version never claims a network. */
  ledger: "fixture";
  /** Times are on a clock moved by hand. */
  clock: "virtual";
  scenarios: Scenario[];
}

/** Where an event is on the ledger: its transaction, its ledger and that ledger's close time, and the RPC's id for it. */
export interface LedgerFact {
  tx: string;
  ledger: number;
  at: string;
  event: string;
}

/**
 * The payment a version 3 trace replays, as its recording shows it. Only
 * what anyone can read on the network is here: no payer, no order of the
 * shop's, no webhook. Amounts are in the asset's smallest unit.
 */
export interface RecordedPayment {
  kind: "recorded-testnet";
  /** Always testnet's passphrase. */
  network: string;
  vault: string;
  invoice: string;
  /** Token contract the invoice is in. */
  asset: string;
  /** What the shop's order calls that asset. */
  currency: "XLM" | "USDC";
  /** The file the facts were read from: its SHA-256, the ledgers it holds in full, and when it was last added to. */
  recording: { sha256: string; ranges: [number, number][]; recordedAt: string };
  /** The vault's `invoice_created` event, and what the invoice asks. */
  opened: LedgerFact & { asked: string };
  /** The token transfers the vault counted for the invoice, oldest first, each addressed to it by its mux id. */
  payments: (LedgerFact & { amount: string; muxId: string })[];
  /** The transaction that marked the invoice paid: the `invoice_settled` events in it, one per payment, its `invoice_paid` event and what that released. */
  settlement: { tx: string; ledger: number; at: string; settled: string[]; paid: string; net: string; fee: string };
  /** The published order proof of the same invoice, when there is one. Its merchant record is not this replay's. */
  proof: string | null;
}

/** One real payment, replayed through the lab's outages. Its shop part ran on this machine, like version 2's. */
export interface RecordedTrace {
  schema: typeof RECORDED_TRACE_SCHEMA;
  /** The ledger part was read from a recording of testnet, and is described in `source`. */
  ledger: "recorded";
  /** The shop's and the sender's times are on a clock moved by hand. The ledger's times are in `source`. */
  clock: "virtual";
  source: RecordedPayment;
  scenarios: Scenario[];
}

export type Trace = FixtureTrace | RecordedTrace;

/** Where a trace's ledger part comes from. */
export type SourceKind = "fixture" | "recorded-testnet";
export const sourceOf = (trace: Trace): SourceKind => (trace.schema === RECORDED_TRACE_SCHEMA ? "recorded-testnet" : "fixture");

/**
 * The scenarios a recorded payment is replayed through: the two about
 * delivery that have a fault in them. The payment is the one on record, so
 * scenarios about a payment of another shape would be made up, and one with
 * no fault would only repeat what the real shop's own record already says.
 */
export const RECORDED_SCENARIOS: readonly ScenarioId[] = ["outage", "duplicate"];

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

function parseScenario(raw: unknown, recorded = false): Scenario {
  const scenario = shape(raw, "A scenario", recorded ? ["id", "order", "open", "recovered", "steps", "reopened"] : ["id", "order", "open", "recovered", "steps"]);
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
  const parsed: Scenario = {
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
  if (recorded) parsed.reopened = parseAfter(scenario.reopened, `${what}: reopened`);
  return parsed;
}

/* ------------------------------------------------- a recorded testnet payment */

const CONTRACT = /^C[A-Z2-7]{55}$/;
const HASH = /^[0-9a-f]{64}$/;
/** An event's id as the RPC writes it, and only so: another spelling of the same place could pass for another event. */
const EVENT_ID = /^\d{19}-\d{10}$/;
/** The token contracts the shop sells in on testnet: native XLM's and USDC's (issuer GBBD47IF…LFLA5). */
const TESTNET_ASSETS: Record<"XLM" | "USDC", string> = {
  XLM: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  USDC: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
};
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const DIGITS = /^\d{1,20}$/;

function text(value: unknown, what: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`${what} is missing or malformed`);
  return value;
}

function time(value: unknown, what: string): string {
  const at = text(value, what, TIME);
  // A day that does not exist is rolled over by some parsers; written back, it would not read the same.
  const ms = Date.parse(at);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== at.slice(0, 19)) throw new Error(`${what} is not a time`);
  return at;
}

/** The ledger an RPC event id points into: the id is the event's place, whose upper bits are the ledger. */
const ledgerOfEvent = (id: string): number => Number(BigInt(id.split("-")[0] ?? "0") >> 32n);
/** An event's place: its operation (`toid`), then its index in it. */
const placeOf = (id: string): [bigint, number] => [BigInt(id.split("-")[0] ?? "0"), Number(id.split("-")[1] ?? "0")];
const before = (a: string, b: string): boolean => {
  const [[toidA, indexA], [toidB, indexB]] = [placeOf(a), placeOf(b)];
  return toidA < toidB || (toidA === toidB && indexA < indexB);
};

function parseFact(raw: unknown, what: string, more: readonly string[]): Json & LedgerFact {
  const fact = shape(raw, what, ["tx", "ledger", "at", "event", ...more]);
  const ledger = count(fact.ledger, `${what}: ledger`);
  const event = text(fact.event, `${what}: event`, EVENT_ID);
  // An id names its own ledger. One that names another was not copied from the network.
  if (ledgerOfEvent(event) !== ledger) throw new Error(`${what}: the event ${event} is not in ledger ${ledger}`);
  return { ...fact, tx: text(fact.tx, `${what}: tx`, HASH), ledger, at: time(fact.at, `${what}: at`), event };
}

/**
 * Reads a recorded payment's public facts, checking each against the others.
 * `recorded.ts` runs its facts through this too, so the facts it makes and
 * the trace's reader can never disagree about a payment.
 */
export function parseRecordedPayment(raw: unknown): RecordedPayment {
  const kind = typeof raw === "object" && raw !== null ? (raw as Json).kind : undefined;
  // The third kind of source there could be: a payment and an outage made on testnet in one experiment. Nothing
  // published records one, and a trace that says so is refused rather than shown with that label.
  if (kind === "controlled-testnet") {
    throw new Error("The recording claims a controlled outage on testnet, and this lab shows one only from that experiment's own record of the payment, the outage and the shop together");
  }
  if (kind !== "recorded-testnet") throw new Error("The recording's source is not a recorded testnet payment");
  const source = shape(raw, "The recording's source", ["kind", "network", "vault", "invoice", "asset", "currency", "recording", "opened", "payments", "settlement", "proof"]);
  if (source.network !== TESTNET) throw new Error("The recording's source names another network than testnet");
  const vault = text(source.vault, "The source's vault", CONTRACT);
  const invoice = text(source.invoice, "The source's invoice", DIGITS);
  const asset = text(source.asset, "The source's asset", CONTRACT);
  const currency = oneOf(source.currency, "The source's currency", ["XLM", "USDC"] as const);
  if (TESTNET_ASSETS[currency] !== asset) throw new Error(`The source's asset is not testnet's ${currency}`);

  const file = shape(source.recording, "The source's recording", ["sha256", "ranges", "recordedAt"]);
  if (!Array.isArray(file.ranges) || file.ranges.length === 0) throw new Error("The source's recording holds no ledgers");
  const ranges = file.ranges.map((range, index): [number, number] => {
    if (!Array.isArray(range) || range.length !== 2) throw new Error(`The source's range ${index + 1} is not a range`);
    const [from, to] = [count(range[0], "A range's first ledger"), count(range[1], "A range's last ledger")];
    if (from > to) throw new Error(`The source's range ${index + 1} ends before it starts`);
    return [from, to];
  });
  ranges.forEach((range, index) => {
    const before = ranges[index - 1];
    if (before !== undefined && range[0] <= before[1] + 1) throw new Error("The source's ranges are out of order, or overlap");
  });

  const opened = parseFact(source.opened, "The source's opening", ["asked"]);
  const asked = units(opened.asked, "The source's asked amount");
  if (!Array.isArray(source.payments) || source.payments.length === 0) throw new Error("The source names no payment");
  const payments = source.payments.map((one, index) => {
    const what = `The source's payment ${index + 1}`;
    const fact = parseFact(one, what, ["amount", "muxId"]);
    // A payment reaches an invoice through the vault's muxed address, whose mux id is the invoice's number.
    if (text(fact.muxId, `${what}: mux id`, DIGITS) !== invoice) throw new Error(`${what} was addressed to another invoice than ${invoice}`);
    return { tx: fact.tx, ledger: fact.ledger, at: fact.at, event: fact.event, amount: units(fact.amount, `${what}: amount`), muxId: invoice };
  });

  const settled = shape(source.settlement, "The source's settlement", ["tx", "ledger", "at", "settled", "paid", "net", "fee"]);
  const settlement = {
    tx: text(settled.tx, "The settlement's tx", HASH),
    ledger: count(settled.ledger, "The settlement's ledger"),
    at: time(settled.at, "The settlement's time"),
    settled: Array.isArray(settled.settled) ? settled.settled.map((id) => text(id, "A settled event", EVENT_ID)) : [],
    paid: text(settled.paid, "The paid event", EVENT_ID),
    net: units(settled.net, "The settlement's net"),
    fee: units(settled.fee, "The settlement's fee"),
  };
  // One settled event per payment; the last of them, and the paid event, are in the settlement's own ledger.
  if (settlement.settled.length !== payments.length) throw new Error("The settlement counts another number of payments than the source names");
  for (const id of [settlement.paid, settlement.settled.at(-1) ?? ""]) {
    if (ledgerOfEvent(id) !== settlement.ledger) throw new Error(`The event ${id} is not in the settlement's ledger`);
  }
  // Each payment is settled after it was made and after the invoice was opened; the paid event comes from the same call as the last settlement, after it.
  payments.forEach((payment, index) => {
    const settledIt = settlement.settled[index] ?? "";
    if (!before(opened.event, payment.event) || !before(payment.event, settledIt)) throw new Error(`The source's payment ${index + 1} is not between the opening and its settlement`);
  });
  const last = settlement.settled.at(-1) ?? "";
  if (placeOf(settlement.paid)[0] !== placeOf(last)[0] || !before(last, settlement.paid)) throw new Error("The paid event is not emitted by the call of the last settlement");
  if (opened.tx === settlement.tx) throw new Error("The invoice is opened and settled in one transaction");
  // An event's id names its transaction too: the upper bits of its operation are the ledger and the transaction's place in it.
  // Two facts in one transaction carry one hash, and two transactions two hashes.
  const slots: [string, string][] = [
    [opened.event, opened.tx],
    ...payments.map((one): [string, string] => [one.event, one.tx]),
    ...settlement.settled.map((id): [string, string] => [id, settlement.tx]),
    [settlement.paid, settlement.tx],
  ];
  for (const [idA, txA] of slots) {
    for (const [idB, txB] of slots) {
      if (placeOf(idA)[0] >> 12n === placeOf(idB)[0] >> 12n && txA !== txB) throw new Error(`The events ${idA} and ${idB} are in one transaction and name two`);
    }
  }

  // The story in order: the invoice is opened, paid, and settled, and every event is told once.
  let previous = opened;
  for (const payment of payments) {
    if (payment.ledger < previous.ledger || Date.parse(payment.at) < Date.parse(previous.at)) throw new Error("A payment comes before what it follows");
    if (payment.tx === settlement.tx || payment.tx === opened.tx) throw new Error("A payment shares a transaction with the invoice's opening or its settlement");
    previous = { ...previous, ledger: payment.ledger, at: payment.at };
  }
  if (settlement.ledger < previous.ledger || Date.parse(settlement.at) < Date.parse(previous.at)) throw new Error("The settlement comes before a payment it counts");
  const ids = [opened.event, ...payments.map((one) => one.event), ...settlement.settled, settlement.paid];
  if (new Set(ids).size !== ids.length) throw new Error("The source names one event twice");
  // What the vault released is what it counted, and at least what the invoice asks. Whole numbers, never rounded.
  const counted = payments.reduce((sum, one) => sum + BigInt(one.amount), 0n);
  if (BigInt(settlement.net) + BigInt(settlement.fee) !== counted) throw new Error("The settlement releases another amount than the payments it counts");
  if (counted < BigInt(asked)) throw new Error("The payments do not cover what the invoice asks");
  // A gap between the opening and the settlement would be ledgers nobody read: the story would not be whole.
  if (!ranges.some(([from, to]) => from <= opened.ledger && to >= settlement.ledger)) throw new Error("The recording does not hold every ledger from the invoice's opening to its settlement");

  // The recording was last added to after the payment it shows.
  const recordedAt = time(file.recordedAt, "The recording's time");
  if (Date.parse(recordedAt) < Date.parse(settlement.at)) throw new Error("The recording says it was made before the settlement it holds");

  return {
    kind: "recorded-testnet",
    network: TESTNET,
    vault,
    invoice,
    asset,
    currency,
    recording: { sha256: text(file.sha256, "The recording's digest", HASH), ranges, recordedAt },
    opened: { tx: opened.tx, ledger: opened.ledger, at: opened.at, event: opened.event, asked },
    payments,
    settlement,
    // Only an order's proof holds the paid event a shop acknowledged, which is what links it to this payment.
    proof: source.proof === null ? null : text(source.proof, "The source's proof", /^o[0-9a-f]{24}$/),
  };
}

/**
 * A scenario of a recorded payment has to be about that payment: the order is
 * for its invoice, amount and currency, the payments are the recorded ones in
 * their order, and what the ledger held after each step is what they add up
 * to. Nothing in it happens to the invoice that the recording does not show.
 */
function checkRecorded(scenario: Scenario, source: RecordedPayment) {
  const what = `Scenario ${scenario.id}`;
  if (!RECORDED_SCENARIOS.includes(scenario.id)) throw new Error(`${what} is not replayed with a recorded payment`);
  const { order } = scenario;
  if (order.invoice !== source.invoice || order.amount !== source.opened.asked || order.currency !== source.currency) {
    throw new Error(`${what} is about another order than the recorded payment`);
  }
  // The fault the scenario is about is the one in it: the outage's 503s, or the duplicate's lost answer.
  const faults = new Set(scenario.steps.flatMap((step) => (step.kind === "delivery" && step.fault !== null ? [step.fault] : [])));
  const fault = scenario.id === "outage" ? "outage" : "lost-answer";
  if (faults.size !== 1 || !faults.has(fault)) throw new Error(`${what} does not hold its own fault, and only it`);
  let paid = 0;
  let received = 0n;
  scenario.steps.forEach((step, index) => {
    const where = `${what}, step ${index + 1}`;
    if (step.kind === "wait" || step.kind === "cancel") throw new Error(`${where} does something to the invoice that the recording does not show`);
    if (step.kind === "order" && index !== 0) throw new Error(`${where} places a second order`);
    // Before the vault has settled the payment, nothing is sent and nothing is released.
    if (paid < source.payments.length && (step.kind === "delivery" || step.after.shop.rights !== 0 || step.after.disk.shipped !== 0 || step.after.requests !== 0)) {
      throw new Error(`${where} tells the shop, or releases the file, before the recorded payment is settled`);
    }
    // A repeat is the lab's: the sender only ever makes first tries and retries.
    if (step.kind === "delivery" && (step.try === "repeat") !== (step.by === "network")) throw new Error(`${where} mixes up the sender's tries and the lab's repeats`);
    if (step.kind === "delivery") {
      // A fault is what it did: an outage answers 503 at the door, a lost answer reaches the shop and comes back to nobody, and with no fault the sender sees the shop's answer.
      const fits = step.fault === "outage" ? !step.reached && step.seen === 503 : step.fault === "lost-answer" ? step.reached && step.seen === null : step.reached && step.seen === step.answer;
      if (!fits) throw new Error(`${where}: what the request met is not what its fault says`);
      // The sender's first try comes first, once; the lab brings repeats only after the story's end.
      const deliveries = scenario.steps.slice(0, index).filter((one) => one.kind === "delivery").length;
      if ((step.try === "initial") !== (deliveries === 0)) throw new Error(`${where} is not where a first try belongs`);
      if ((step.try === "repeat") !== index > scenario.recovered) throw new Error(`${where} is a repeat inside the story, or a try after it`);
    }
    if (step.kind === "payment") {
      const recorded = source.payments[paid];
      if (recorded === undefined || step.amount !== recorded.amount || !step.counted) throw new Error(`${where} is not the recorded payment ${paid + 1}`);
      paid += 1;
      received += BigInt(step.amount);
      const settles = paid === source.payments.length;
      const out = settles ? { net: source.settlement.net, fee: source.settlement.fee } : { net: null, fee: null };
      if (step.net !== out.net || step.fee !== out.fee) throw new Error(`${where} releases another amount than the recorded settlement`);
    }
    const settled = paid === source.payments.length;
    const ledger = step.after.ledger;
    const expected = { status: settled ? "Paid" : received > 0n ? "Partial" : "Open", asked: source.opened.asked, received: received.toString(), paidOut: settled ? received.toString() : "0" };
    if (ledger.expired || ledger.status !== expected.status || ledger.asked !== expected.asked || ledger.received !== expected.received || ledger.paidOut !== expected.paidOut) {
      throw new Error(`${where}: the invoice is not what the recorded payments make it`);
    }
  });
  if (paid !== source.payments.length) throw new Error(`${what} does not replay every recorded payment`);
  // What a new server read from disk after the last step is what that step held.
  const end = scenario.steps[scenario.steps.length - 1]?.after;
  const kept = scenario.reopened;
  if (kept === undefined || end === undefined) throw new Error(`${what} does not say what the shop read from disk at the end`);
  if (kept.shop.rights !== end.shop.rights || kept.shop.received !== end.shop.received || kept.shop.state !== end.shop.state || kept.disk.shipped !== end.disk.shipped || kept.disk.orders !== end.disk.orders || kept.requests !== end.requests || kept.reached !== end.reached) {
    throw new Error(`${what}: the shop read another state from disk at the end than its last step held`);
  }
}

function parseRecordedTrace(raw: unknown): RecordedTrace {
  const trace = shape(raw, "The recording", ["schema", "ledger", "clock", "source", "scenarios"]);
  if (trace.ledger !== "recorded") throw new Error("The recording does not say its ledger part was recorded");
  if (trace.clock !== "virtual") throw new Error("The recording's clock is not the lab's own");
  const source = parseRecordedPayment(trace.source);
  if (!Array.isArray(trace.scenarios)) throw new Error("The recording has no list of scenarios");
  const scenarios = trace.scenarios.map((scenario) => parseScenario(scenario, true));
  for (const scenario of scenarios) checkRecorded(scenario, source);
  for (const id of RECORDED_SCENARIOS) {
    if (scenarios.filter((scenario) => scenario.id === id).length !== 1) throw new Error(`The recording does not hold the ${id} scenario exactly once`);
  }
  return { schema: RECORDED_TRACE_SCHEMA, ledger: "recorded", clock: "virtual", source, scenarios };
}

/**
 * Reads a trace, checking every field, and returns it rebuilt from the
 * fields it knows. Throws with the reason when the value is not a whole
 * trace: a recording that is damaged is not replayed in part.
 *
 * Version 2 is read as it always was. Version 3 is read with its source,
 * and every scenario in it is held against that source.
 */
export function parseTrace(raw: unknown): Trace {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && (raw as Json).schema === RECORDED_TRACE_SCHEMA) return parseRecordedTrace(raw);
  const trace = shape(raw, "The recording", ["schema", "ledger", "clock", "scenarios"]);
  if (trace.schema !== TRACE_SCHEMA) throw new Error(`The recording is not a ${TRACE_SCHEMA} or a ${RECORDED_TRACE_SCHEMA}`);
  if (trace.ledger !== "fixture") throw new Error("The recording claims a ledger, and this lab replays simulated ones only");
  if (trace.clock !== "virtual") throw new Error("The recording's clock is not the lab's own");
  if (!Array.isArray(trace.scenarios)) throw new Error("The recording has no list of scenarios");
  const scenarios = trace.scenarios.map((scenario) => parseScenario(scenario));
  for (const id of SCENARIOS) {
    if (scenarios.filter((scenario) => scenario.id === id).length !== 1) throw new Error(`The recording does not hold the ${id} scenario exactly once`);
  }
  return { schema: TRACE_SCHEMA, ledger: "fixture", clock: "virtual", scenarios };
}
