// The recovery lab's model: which step of a recording the page is at, how
// the buttons move it, and what the screen shows at that step.
//
// No React and nothing from the network: a recording made by
// `packages/shop/src/lab.ts` goes in, and everything shown is read off it.
// Nothing here decides what a payment, a delivery or a shop does. Those
// answers were given by the code that was recorded.
//
// The page can hold two recordings, one per source of its ledger part: a
// real payment from a recording of testnet, and the lab's fixtures. Which
// one is shown is the desk's state (`DeskState`); each keeps its own
// scenarios, and switching starts the other at its opening step.
import {
  parseTrace,
  RECORDED_TRACE_SCHEMA,
  SCENARIOS,
  sourceOf,
  type After,
  type Delivery,
  type Payment,
  type RecordedPayment,
  type Scenario,
  type ScenarioId,
  type SourceKind,
  type Step,
  type Trace,
} from "../../packages/shop/src/trace.ts";
import type { OrderProof } from "../../packages/shop/src/proof.ts";
import { modelOfStep, type OrderModel } from "./order.ts";

export type { After, Delivery, Payment, RecordedPayment, Scenario, ScenarioId, SourceKind, Step, Trace };
export { RECORDED_TRACE_SCHEMA, SCENARIOS, sourceOf };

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
  /** Moving on by itself, one step per tick, up to the end of the story (resume) or of the recording (replay all). */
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
  /** Every recorded repeat left, one per beat, to the end of the recording. */
  | { type: "replayAll" }
  | { type: "reset" };

/** The scenarios a recording holds, in the order the lab offers them. */
export const scenariosOf = (trace: Trace): ScenarioId[] => SCENARIOS.filter((id) => trace.scenarios.some((scenario) => scenario.id === id));

export function scenarioOf(trace: Trace, id: ScenarioId): Scenario {
  const found = trace.scenarios.find((scenario) => scenario.id === id);
  if (found === undefined) throw new Error(`The recording has no ${id} scenario`);
  return found;
}

/** Where the lab opens a scenario: at the step its recording marks, standing still. */
export function begin(trace: Trace, scenario: ScenarioId = scenariosOf(trace)[0] ?? (SCENARIOS[0] as ScenarioId)): LabState {
  return { scenario, at: scenarioOf(trace, scenario).open, playing: false };
}

/**
 * The lab's whole behaviour: a state and a button in, a state out.
 *
 * A replay that plays by itself stops where it was headed, and the state
 * keeps no note of where that is: before the end of the story it is the end
 * of the story (resume), after it the end of the recording (replay all).
 */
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
    case "tick": {
      const goal = state.at < scenario.recovered ? scenario.recovered : end;
      if (!state.playing || state.at >= goal) return state.playing ? { ...state, playing: false } : state;
      return { ...state, at: state.at + 1, playing: state.at + 1 < goal };
    }
    case "next":
      return state.at >= end ? state : { ...state, at: state.at + 1, playing: false };
    case "back":
      return state.at <= 0 ? state : { ...state, at: state.at - 1, playing: false };
    case "replay":
      return state.at < scenario.recovered || state.at >= end ? state : { ...state, at: state.at + 1, playing: false };
    case "replayAll":
      if (state.playing || state.at < scenario.recovered || state.at >= end) return state;
      return { ...state, at: state.at + 1, playing: state.at + 1 < end };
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
  can: { resume: boolean; pause: boolean; replay: boolean; replayAll: boolean; back: boolean; next: boolean; reset: boolean };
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
      replayAll: !story && !atEnd && !state.playing,
      back: index > 0,
      next: !atEnd,
      reset: index !== scenario.open || state.playing,
    },
  };
}

/* ------------------------------------------------------------- two sources */

/** A recording the page may show, and where its ledger part comes from. */
export interface Replay {
  source: SourceKind;
  trace: Trace;
}

/** A recording the page could not show, and why: its reader's own words, or the other source's file in its place. */
export interface Missing {
  source: SourceKind;
  code: "unreadable" | "other-source";
  reason: string;
}

/**
 * The recordings that loaded, the real payment first, and the ones that did
 * not with the reason. A recording that is damaged is never shown in part,
 * and never stands in for the other one without the page saying so.
 */
export function shelfOf(loaded: { recorded: Loaded; fixture: Loaded }): { replays: Replay[]; missing: Missing[] } {
  const replays: Replay[] = [];
  const missing: Missing[] = [];
  for (const [expected, one] of [["recorded-testnet", loaded.recorded], ["fixture", loaded.fixture]] as const) {
    if (!one.ok) missing.push({ source: expected, code: "unreadable", reason: one.reason });
    else if (sourceOf(one.trace) !== expected) missing.push({ source: expected, code: "other-source", reason: `The file holds a recording of another source: ${sourceOf(one.trace)}` });
    else replays.push({ source: expected, trace: one.trace });
  }
  return { replays, missing };
}

export interface DeskState {
  source: SourceKind;
  lab: LabState;
}

export type DeskAction = LabAction | { type: "source"; source: SourceKind };

export function replayOf(replays: Replay[], source: SourceKind): Replay {
  const found = replays.find((replay) => replay.source === source);
  if (found === undefined) throw new Error(`No recording of the ${source} source is loaded`);
  return found;
}

/** Where the page opens: the first recording on the shelf, at its first scenario's opening step. */
export function openDesk(replays: Replay[]): DeskState {
  const first = replays[0];
  if (first === undefined) throw new Error("There is no recording to open");
  return { source: first.source, lab: begin(first.trace) };
}

/** The page's whole behaviour: switching the source starts that recording over; every other button moves the one shown. */
export function reduceDesk(replays: Replay[], state: DeskState, action: DeskAction): DeskState {
  if (action.type === "source") {
    const next = replays.find((replay) => replay.source === action.source);
    return next === undefined || action.source === state.source ? state : { source: next.source, lab: begin(next.trace) };
  }
  const lab = reduce(replayOf(replays, state.source).trace, state.lab, action);
  return lab === state.lab ? state : { ...state, lab };
}

/** An explorer's page for a transaction or a contract of the recorded payment. Only testnet's: a version 3 trace names no other network. */
export const explorer = {
  tx: (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`,
  contract: (id: string) => `https://stellar.expert/explorer/testnet/contract/${id}`,
};

/**
 * The published proof the page links for a recorded payment: only one that
 * is on the list the site ships and names the same paid event of the same
 * invoice. A trace that names any other is not taken at its word.
 */
export function linkedProof(payment: RecordedPayment, proofs: OrderProof[]): string | null {
  if (payment.proof === null) return null;
  const found = proofs.find((proof) => proof.id === payment.proof);
  const event = found?.merchant?.event ?? null;
  const same =
    found !== undefined &&
    found.basis === "testnet" &&
    found.network === payment.network &&
    found.vault === payment.vault &&
    found.invoice === payment.invoice &&
    found.asset === payment.asset &&
    event !== null &&
    event.id === payment.settlement.paid &&
    event.tx === payment.settlement.tx;
  return same ? found.id : null;
}
