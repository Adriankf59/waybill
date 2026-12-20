// The recovery lab's model: which step of a recording the page is at, how
// the buttons move it, and what the screen shows at that step.
//
// No React and nothing from the network: a recording made by
// `packages/shop/src/lab.ts` goes in, and everything shown is read off it.
// Nothing here decides what a payment, a delivery or a shop does. Those
// answers were given by the code that was recorded.
import { parseTrace, SCENARIOS, type After, type Delivery, type Scenario, type ScenarioId, type Step, type Trace } from "../../packages/shop/src/trace.ts";

export type { After, Delivery, Scenario, ScenarioId, Step, Trace };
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
  | "repeated";

export type Mark = "done" | "now" | "todo" | "fail";

export interface LabView {
  scenario: Scenario;
  index: number;
  total: number;
  step: Step;
  /** The steps so far, oldest first. */
  log: Step[];
  phase: Phase;
  /** The five steps of an order, as the shop's order page names them. */
  timeline: { key: "opened" | "payment" | "settled" | "webhook" | "shipped"; mark: Mark }[];
  /** The payment step once it has happened: what was paid, and what the simulated vault paid out. */
  payment: Extract<Step, { kind: "payment" }> | null;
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
  changed: { key: "requests" | "received" | "rights" | "download" | "state" | "failures" | "owed" | "shipped"; from: string; to: string }[];
  can: { resume: boolean; pause: boolean; replay: boolean; back: boolean; next: boolean; reset: boolean };
}

const isDelivery = (step: Step): step is Delivery => step.kind === "delivery";
const ok = (status: number | null) => status !== null && status >= 200 && status < 300;

function phaseOf(scenario: Scenario, index: number, log: Step[]): Phase {
  const { after } = log[index] as Step;
  if (after.ledger !== "Paid") return "ordered";
  if (index > scenario.recovered) return "repeated";
  if (after.shop.rights === 1) {
    if (after.sender.owed) return "unacknowledged";
    return index === scenario.recovered ? "kept" : "delivered";
  }
  return log.some(isDelivery) ? "undelivered" : "paid";
}

function changes(before: After | null, after: After): LabView["changed"] {
  if (before === null) return [];
  const pairs: [LabView["changed"][number]["key"], string, string][] = [
    ["requests", String(before.requests), String(after.requests)],
    ["received", String(before.shop.received), String(after.shop.received)],
    ["state", before.shop.state, after.shop.state],
    ["rights", String(before.shop.rights), String(after.shop.rights)],
    ["download", String(before.shop.download), String(after.shop.download)],
    ["shipped", String(before.disk.shipped), String(after.disk.shipped)],
    ["failures", String(before.sender.failures), String(after.sender.failures)],
    ["owed", String(before.sender.owed), String(after.sender.owed)],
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
  const deliveries = log.filter(isDelivery);
  const payment = log.find((one): one is Extract<Step, { kind: "payment" }> => one.kind === "payment") ?? null;
  const firstReached = deliveries.find((delivery) => delivery.reached) ?? null;
  const shipped = step.after.shop.rights === 1;

  const webhook: Mark = firstReached !== null ? "done" : deliveries.length > 0 ? "fail" : payment !== null ? "now" : "todo";
  const timeline: LabView["timeline"] = [
    { key: "opened", mark: "done" },
    { key: "payment", mark: payment !== null ? "done" : "now" },
    { key: "settled", mark: payment !== null ? "done" : "todo" },
    { key: "webhook", mark: webhook },
    { key: "shipped", mark: shipped ? "done" : firstReached !== null ? "now" : "todo" },
  ];

  const atEnd = index >= end;
  const story = index < scenario.recovered;
  return {
    scenario,
    index,
    total: scenario.steps.length,
    step,
    log,
    phase: phaseOf(scenario, index, log),
    timeline,
    payment,
    lastDelivery: deliveries[deliveries.length - 1] ?? null,
    firstReached,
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
    changed: changes(index === 0 ? null : (scenario.steps[index - 1] as Step).after, step.after),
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
