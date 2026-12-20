// The recovery lab's model: which step of a recording the page is at, how
// the buttons move it, and what the screen shows at that step.
//
// No React and nothing from the network: a recording made by
// `packages/shop/src/lab.ts` goes in, and everything shown is read off it.
// Nothing here decides what a payment, a delivery or a shop does. Those
// answers were given by the code that was recorded.
import { parseTrace, SCENARIOS, type After, type Delivery, type Payment, type Scenario, type ScenarioId, type Step, type Trace } from "../../packages/shop/src/trace.ts";
import { modelOfStep, type OrderModel } from "./order.ts";

export type { After, Delivery, Payment, Scenario, ScenarioId, Step, Trace };
export { SCENARIOS };

export type Loaded = { ok: true; trace: Trace } | { ok: false; reason: string };

/** A recording as the page may use it, or why it may not: one that is missing or damaged is not replayed in part. */
export function loadTrace(raw: unknown): Loaded {
  if (raw === undefined || raw === null) return { ok: false, reason: "There is no recording." };
  try {
    return { ok: true, trace: parseTrace(raw) };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export interface LabState {
  scenario: ScenarioId;
  /** The last step that has happened. */
  at: number;
  /** Moving on by itself, one step per tick, up to the end of the story. */
  playing: boolean;
}

export type LabAction =
  | { type: "pick"; scenario: ScenarioId }
  /** Play on to the end of the story. */
  | { type: "resume" }
  | { type: "pause" }
  /** The timer's beat while playing. Does nothing otherwise, so a stray one changes nothing. */
  | { type: "tick" }
  | { type: "next" }
  | { type: "back" }
  /** One more arrival of the same request, once the story is over. */
  | { type: "replay" }
  | { type: "reset" };

export function scenarioOf(trace: Trace, id: ScenarioId): Scenario {
  const found = trace.scenarios.find((scenario) => scenario.id === id);
  if (found === undefined) throw new Error(`The recording has no ${id} scenario`);
  return found;
}

/** Where the lab opens a scenario: at the step its recording marks, standing still. */
export function begin(trace: Trace, scenario: ScenarioId = SCENARIOS[0] as ScenarioId): LabState {
  return { scenario, at: scenarioOf(trace, scenario).open, playing: false };
}

/** The lab's whole behaviour: a state and a button in, a state out. */
export function reduce(trace: Trace, state: LabState, action: LabAction): LabState {
  const scenario = scenarioOf(trace, state.scenario);
  const end = scenario.steps.length - 1;
  switch (action.type) {
    case "pick":
      return trace.scenarios.some((one) => one.id === action.scenario) ? begin(trace, action.scenario) : state;
    case "reset":
      return begin(trace, state.scenario);
    case "pause":
      return state.playing ? { ...state, playing: false } : state;
    case "resume":
      if (state.playing || state.at >= scenario.recovered) return state;
      return { ...state, at: state.at + 1, playing: state.at + 1 < scenario.recovered };
    case "tick":
      if (!state.playing || state.at >= scenario.recovered) return state.playing ? { ...state, playing: false } : state;
      return { ...state, at: state.at + 1, playing: state.at + 1 < scenario.recovered };
    case "next":
      return state.at >= end ? state : { ...state, at: state.at + 1, playing: false };
    case "back":
      return state.at <= 0 ? state : { ...state, at: state.at - 1, playing: false };
    case "replay":
      return state.at < scenario.recovered || state.at >= end ? state : { ...state, at: state.at + 1, playing: false };
  }
}

/** Where the order stands, in the words of the banner. */
export type Phase =
  /** Ordered, not paid. */
  | "ordered"
  /** Part of the price is in the vault. */
  | "partial"
  /** Paid on the ledger; nothing sent to the shop yet. */
  | "paid"
  /** Paid, and every try so far stopped short of the shop's server. */
  | "undelivered"
  /** The shop shipped, and the sender has not heard. */
  | "unacknowledged"
  /** The shop took the event and the sender knows. */
  | "delivered"
  /** The story's end: the shop's state read back from disk. */
  | "kept"
  /** The same request has arrived again since. */
  | "repeated"
  /** The shop was told something that does not match its order, and holds it. */
  | "review"
  | "expired"
  | "cancelled";

/** A count or a status the last step changed. */
export type ChangeKey = "requests" | "received" | "state" | "rights" | "download" | "shipped" | "failures" | "owed" | "ledger" | "counted" | "review";

export interface LabView {
  scenario: Scenario;
  index: number;
  total: number;
  step: Step;
  /** The steps so far, oldest first. */
  log: Step[];
  phase: Phase;
  /** The order at this step, as both of its views are drawn. */
  model: OrderModel;
  /** The last payment so far, counted or not. */
  lastPayment: Payment | null;
  /** The last request so far. */
  lastDelivery: Delivery | null;
  /** The first request that reached the shop's server, if one has. */
  firstReached: Delivery | null;
  counts: {
    /** Requests at the receiver's door: every attempt on the network. */
    requests: number;
    /** By kind: the sender's first try, its later tries, and arrivals after the event was taken. */
    initial: number;
    retry: number;
    repeat: number;
    /** Requests whose sender saw no 2xx. */
    failed: number;
    /** Webhooks the shop's own record counts. */
    received: number;
    /** Requests that never reached the shop's server. */
    missed: number;
    rights: 0 | 1;
    /** Repeats still ahead in this recording. */
    repeatsLeft: number;
  };
  /** What the last step changed, as before and after. */
  changed: { key: ChangeKey; from: string; to: string }[];
  can: { resume: boolean; pause: boolean; replay: boolean; back: boolean; next: boolean; reset: boolean };
}

const isDelivery = (step: Step): step is Delivery => step.kind === "delivery";
const isPayment = (step: Step): step is Payment => step.kind === "payment";
const ok = (status: number | null) => status !== null && status >= 200 && status < 300;

function phaseOf(scenario: Scenario, index: number, log: Step[], model: OrderModel): Phase {
  const { after } = log[index] as Step;
  if (index > scenario.recovered) return "repeated";
  if (after.shop.rights === 1) {
    if (after.sender.owed) return "unacknowledged";
    return index === scenario.recovered ? "kept" : "delivered";
  }
  switch (model.stage) {
    case "review":
    case "cancelled":
    case "expired":
    case "partial":
      return model.stage;
    case "paid_pending":
      return log.some(isDelivery) ? "undelivered" : "paid";
    default:
      return "ordered";
  }
}

function changes(before: { after: After; model: OrderModel } | null, after: After, model: OrderModel): LabView["changed"] {
  if (before === null) return [];
  const was = before.after;
  const pairs: [ChangeKey, string, string][] = [
    ["ledger", before.model.ledger?.status ?? "", model.ledger?.status ?? ""],
    ["counted", was.ledger.received, after.ledger.received],
    ["requests", String(was.requests), String(after.requests)],
    ["received", String(was.shop.received), String(after.shop.received)],
    ["state", was.shop.state, after.shop.state],
    ["review", was.shop.review ?? "", after.shop.review ?? ""],
    ["rights", String(was.shop.rights), String(after.shop.rights)],
    ["download", String(was.shop.download), String(after.shop.download)],
    ["shipped", String(was.disk.shipped), String(after.disk.shipped)],
    ["failures", String(was.sender.failures), String(after.sender.failures)],
    ["owed", String(was.sender.owed), String(after.sender.owed)],
  ];
  return pairs.filter(([, from, to]) => from !== to).map(([key, from, to]) => ({ key, from, to }));
}

/** Everything the screen shows for a state. Every number in it is read from the recording. */
export function viewOf(trace: Trace, state: LabState): LabView {
  const scenario = scenarioOf(trace, state.scenario);
  const end = scenario.steps.length - 1;
  const index = Math.min(Math.max(state.at, 0), end);
  const log = scenario.steps.slice(0, index + 1);
  const step = log[index] as Step;
  const model = modelOfStep(scenario, index);
  const deliveries = log.filter(isDelivery);
  const payments = log.filter(isPayment);

  const atEnd = index >= end;
  const story = index < scenario.recovered;
  return {
    scenario,
    index,
    total: scenario.steps.length,
    step,
    log,
    phase: phaseOf(scenario, index, log, model),
    model,
    lastPayment: payments[payments.length - 1] ?? null,
    lastDelivery: deliveries[deliveries.length - 1] ?? null,
    firstReached: deliveries.find((delivery) => delivery.reached) ?? null,
    counts: {
      requests: step.after.requests,
      initial: deliveries.filter((delivery) => delivery.try === "initial").length,
      retry: deliveries.filter((delivery) => delivery.try === "retry").length,
      repeat: deliveries.filter((delivery) => delivery.try === "repeat").length,
      failed: deliveries.filter((delivery) => !ok(delivery.seen)).length,
      received: step.after.shop.received,
      missed: step.after.requests - step.after.reached,
      rights: step.after.shop.rights,
      repeatsLeft: end - Math.max(index, scenario.recovered),
    },
    changed: changes(index === 0 ? null : { after: (scenario.steps[index - 1] as Step).after, model: modelOfStep(scenario, index - 1) }, step.after, model),
    can: {
      resume: story && !state.playing,
      pause: state.playing,
      replay: !story && !atEnd,
      back: index > 0,
      next: !atEnd,
      reset: index !== scenario.open || state.playing,
    },
  };
}
