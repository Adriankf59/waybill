// The recovery lab's page model: the recording it loads, the buttons that
// move through it, and what the screen shows at each step (A04 and A05).
// The page itself only draws what `viewOf` returns, so this is where its
// behaviour is.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { PRODUCTS } from "../../packages/shop/src/orders.ts";
import { money } from "../lib/format.ts";
import {
  begin,
  linkedProof,
  loadTrace,
  openDesk,
  reduce,
  reduceDesk,
  scenarioOf,
  SCENARIOS,
  shelfOf,
  viewOf,
  type DeskAction,
  type DeskState,
  type LabAction,
  type LabState,
  type LabView,
  type Step,
  type Trace,
} from "../lib/recovery.ts";
import { STRINGS } from "../lib/strings.ts";

(globalThis as { React?: unknown }).React = React;
const { Banner } = (await import(String("../components/recovery.tsx"))) as { Banner: (props: { view: LabView }) => React.ReactNode };
/** The banner's words at a step, as a reader has them. */
const said = (view: LabView) =>
  renderToStaticMarkup(React.createElement(Banner, { view }))
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&")
    .replace(/\s+/g, " ")
    .trim();

const SHIPPED = "web/lib/recovery-trace.json";
const PAGE = "web/components/recovery.tsx";
const raw = (): any => JSON.parse(readFileSync(SHIPPED, "utf8"));

function trace(): Trace {
  const loaded = loadTrace(raw());
  assert.ok(loaded.ok, loaded.ok ? "" : loaded.reason);
  return loaded.trace;
}

/** Applies the buttons in turn and returns every state on the way. */
function press(recording: Trace, from: LabState, ...actions: LabAction["type"][]): LabState[] {
  const states = [from];
  for (const type of actions) states.push(reduce(recording, states[states.length - 1] as LabState, { type } as LabAction));
  return states;
}

/** Plays from `state` until the replay stops by itself. */
function play(recording: Trace, state: LabState): LabState {
  let now = reduce(recording, state, { type: "resume" });
  for (let beats = 0; now.playing; beats++) {
    assert.ok(beats < 50, "the replay stops");
    now = reduce(recording, now, { type: "tick" });
  }
  return now;
}

test("A05 a recording that is missing or damaged is not replayed, and the page is told why", () => {
  assert.ok(loadTrace(raw()).ok);
  for (const missing of [undefined, null]) {
    const loaded = loadTrace(missing);
    assert.deepEqual(loaded, { ok: false, reason: "There is no recording." });
  }
  const cut = raw();
  cut.scenarios[0].steps.length = 4;
  const damaged: [unknown, RegExp][] = [
    [{}, /lacks schema/],
    ["not json at all", /not an object/],
    [{ ...raw(), schema: "something-else/1" }, /is not a waybill-recovery-trace\/2/],
    // The recording of the stage before this one is not half-read either.
    [{ ...raw(), schema: "waybill-recovery-trace/1" }, /is not a waybill-recovery-trace\/2/],
    [{ ...raw(), ledger: "testnet" }, /claims a ledger/],
    [{ ...raw(), scenarios: [] }, /does not hold the outage scenario exactly once/],
    [cut, /open and recovered do not point into its steps/],
  ];
  for (const [value, reason] of damaged) {
    const loaded = loadTrace(value);
    assert.equal(loaded.ok, false);
    assert.match(loaded.ok ? "" : loaded.reason, reason);
  }
});

test("the lab opens on the problem: paid, a try made, nothing at the shop", () => {
  const recording = trace();
  const state = begin(recording);
  assert.deepEqual(state, { scenario: "outage", at: scenarioOf(recording, "outage").open, playing: false });
  const view = viewOf(recording, state);
  assert.equal(view.phase, "undelivered");
  assert.equal(view.step.after.ledger.status, "Paid");
  assert.equal(view.model.stage, "paid_pending");
  assert.deepEqual(
    { requests: view.counts.requests, received: view.counts.received, rights: view.counts.rights, failed: view.counts.failed, missed: view.counts.missed },
    { requests: 1, received: 0, rights: 0, failed: 1, missed: 1 },
  );
  assert.deepEqual(
    view.model.timeline.map((item) => item.mark),
    ["done", "done", "done", "fail", "todo"],
  );
  assert.deepEqual(view.can, { resume: true, pause: false, replay: false, replayAll: false, back: true, next: true, reset: false });
});

test("A04 the buttons: resume plays to the end of the story, replay adds one repeat at a time, reset starts over", () => {
  const recording = trace();
  const outage = scenarioOf(recording, "outage");
  const open = begin(recording);

  // Resume moves one step at once and goes on by the timer's beat.
  const resumed = reduce(recording, open, { type: "resume" });
  assert.deepEqual(resumed, { scenario: "outage", at: outage.open + 1, playing: true });
  // A second press while it plays is not a second replay.
  assert.equal(reduce(recording, resumed, { type: "resume" }), resumed);
  // Replay is closed until the notification has got through.
  assert.equal(reduce(recording, resumed, { type: "replay" }), resumed);

  const paused = reduce(recording, resumed, { type: "pause" });
  assert.deepEqual(paused, { ...resumed, playing: false });
  // A beat that arrives after a pause changes nothing: a stray timer cannot move the replay.
  assert.equal(reduce(recording, paused, { type: "tick" }), paused);
  assert.equal(reduce(recording, open, { type: "tick" }), open);

  const recovered = play(recording, paused);
  assert.deepEqual(recovered, { scenario: "outage", at: outage.recovered, playing: false });
  assert.equal(viewOf(recording, recovered).phase, "kept");
  // At the end of the story there is nothing left to resume, and a beat does nothing.
  assert.equal(reduce(recording, recovered, { type: "resume" }), recovered);
  assert.equal(reduce(recording, recovered, { type: "tick" }), recovered);

  // Each press of replay is one recorded repeat. After the last, a press does nothing.
  const repeats = outage.steps.length - 1 - outage.recovered;
  assert.equal(repeats, 3);
  const afterRepeats = press(recording, recovered, "replay", "replay", "replay", "replay", "replay");
  assert.deepEqual(
    afterRepeats.map((state) => state.at),
    [6, 7, 8, 9, 9, 9],
  );
  const last = afterRepeats[afterRepeats.length - 1] as LabState;
  assert.deepEqual(viewOf(recording, last).can, { resume: false, pause: false, replay: false, replayAll: false, back: true, next: false, reset: true });

  // Reset is the opening state again, exactly.
  assert.deepEqual(reduce(recording, last, { type: "reset" }), open);
  assert.deepEqual(reduce(recording, resumed, { type: "reset" }), open);
});

/** Plays a press until the replay stops by itself, and returns every state on the way. */
function pressAndPlay(recording: Trace, from: LabState, type: "resume" | "replayAll"): LabState[] {
  const states = [reduce(recording, from, { type })];
  for (let beats = 0; (states[states.length - 1] as LabState).playing; beats++) {
    assert.ok(beats < 50, "the replay stops");
    states.push(reduce(recording, states[states.length - 1] as LabState, { type: "tick" }));
  }
  return states;
}

test("two presses show the whole result: resume plays to the end of the story, replay all plays every recorded repeat", () => {
  for (const [name, recording] of [["fixtures", trace()], ["recorded testnet payment", recordedTrace()]] as const) {
    for (const id of ["outage", "duplicate"] as const) {
      const scenario = scenarioOf(recording, id);
      const end = scenario.steps.length - 1;
      const open = begin(recording, id);
      // Before the story ends there is nothing to replay, all at once or one at a time.
      assert.equal(reduce(recording, open, { type: "replayAll" }), open, `${name} ${id}`);
      assert.equal(viewOf(recording, open).can.replayAll, false, `${name} ${id}`);

      const story = pressAndPlay(recording, open, "resume");
      const recovered = story[story.length - 1] as LabState;
      assert.deepEqual(recovered, { scenario: id, at: scenario.recovered, playing: false }, `${name} ${id}`);
      assert.equal(viewOf(recording, recovered).can.replayAll, true, `${name} ${id}`);

      // One step at once, then one per beat, through every recorded repeat and no further: each step of the recording is shown on the way.
      const repeats = pressAndPlay(recording, recovered, "replayAll");
      assert.deepEqual(
        repeats.map((state) => state.at),
        Array.from({ length: end - scenario.recovered }, (_, n) => scenario.recovered + 1 + n),
        `${name} ${id}`,
      );
      const last = repeats[repeats.length - 1] as LabState;
      assert.deepEqual(last, { scenario: id, at: end, playing: false }, `${name} ${id}`);
      // The counts at the end are the recording's last step's, whichever buttons brought it there.
      const byOne = press(recording, recovered, ...Array.from({ length: end - scenario.recovered }, () => "replay" as const));
      assert.deepEqual(viewOf(recording, last).counts, viewOf(recording, byOne[byOne.length - 1] as LabState).counts, `${name} ${id}`);
      const step = scenario.steps[end] as Step;
      const counts = viewOf(recording, last).counts;
      assert.deepEqual([counts.requests, counts.received, counts.rights], [step.after.requests, step.after.shop.received, step.after.shop.rights], `${name} ${id}`);
      assert.equal(counts.rights, 1, `${name} ${id}`);
      // At the end of the recording there is nothing left to replay, and a beat does nothing.
      assert.equal(reduce(recording, last, { type: "replayAll" }), last);
      assert.equal(reduce(recording, last, { type: "tick" }), last);
      assert.deepEqual(viewOf(recording, last).can, { resume: false, pause: false, replay: false, replayAll: false, back: true, next: false, reset: true });
    }
  }
  // Around the recorded payment's outage the two presses end on 6 requests, 4 arrivals and 1 right.
  const recording = recordedTrace();
  const story = pressAndPlay(recording, begin(recording, "outage"), "resume");
  const repeats = pressAndPlay(recording, story[story.length - 1] as LabState, "replayAll");
  const end = viewOf(recording, repeats[repeats.length - 1] as LabState);
  assert.deepEqual([end.counts.requests, end.counts.received, end.counts.repeat, end.counts.rights, end.model.access], [6, 4, 3, 1, "released"]);
});

test("replay all can be paused, overtaken by a single replay or reset, and keeps no state of its own", () => {
  const recording = trace();
  const outage = scenarioOf(recording, "outage");
  const recovered = pressAndPlay(recording, begin(recording), "resume").pop() as LabState;
  const playing = reduce(recording, recovered, { type: "replayAll" });
  assert.deepEqual(playing, { scenario: "outage", at: outage.recovered + 1, playing: true });
  // While it plays the first button pauses it, and a second press is not a second replay.
  assert.deepEqual(viewOf(recording, playing).can, { resume: false, pause: true, replay: true, replayAll: false, back: true, next: true, reset: true });
  assert.equal(reduce(recording, playing, { type: "replayAll" }), playing);
  const paused = reduce(recording, playing, { type: "pause" });
  assert.deepEqual(paused, { ...playing, playing: false });
  assert.equal(reduce(recording, paused, { type: "tick" }), paused);
  // A single replay while it plays moves one step and stops the play.
  assert.deepEqual(reduce(recording, playing, { type: "replay" }), { scenario: "outage", at: outage.recovered + 2, playing: false });
  // Stepping back below the end of the story and resuming plays to the end of the story again, never past it.
  const back = reduce(recording, reduce(recording, recovered, { type: "back" }), { type: "resume" });
  assert.deepEqual(back, { scenario: "outage", at: outage.recovered, playing: false });
  assert.deepEqual(reduce(recording, playing, { type: "reset" }), begin(recording));
  assert.deepEqual(Object.keys(playing).sort(), ["at", "playing", "scenario"]);
});

test("A04 reset and run again, twice: every run goes through the same states and counts", () => {
  const recording = trace();
  const run = () => {
    let state = begin(recording);
    const seen: string[] = [];
    const note = () => {
      const view = viewOf(recording, state);
      seen.push(`${state.at}:${view.phase}:${view.counts.requests}/${view.counts.received}/${view.counts.rights}`);
    };
    note();
    state = reduce(recording, state, { type: "resume" });
    note();
    while (state.playing) {
      state = reduce(recording, state, { type: "tick" });
      note();
    }
    for (let n = 0; n < 3; n++) {
      state = reduce(recording, state, { type: "replay" });
      note();
    }
    return { seen, end: state };
  };
  const first = run();
  assert.deepEqual(first.seen, [
    "2:undelivered:1/0/0",
    "3:undelivered:2/0/0",
    "4:undelivered:2/0/0",
    "5:delivered:3/1/1",
    "6:kept:3/1/1",
    "7:repeated:4/2/1",
    "8:repeated:5/3/1",
    "9:repeated:6/4/1",
  ]);
  // Nothing is kept between runs: after a reset the second and the third are the first again.
  assert.deepEqual(reduce(recording, first.end, { type: "reset" }), begin(recording));
  assert.deepEqual(run().seen, first.seen);
  assert.deepEqual(run().seen, first.seen);
});

test("A04 changing the scenario starts it at its own opening step and stops the replay", () => {
  const recording = trace();
  const playing = reduce(recording, begin(recording), { type: "resume" });
  assert.equal(playing.playing, true);
  for (const id of SCENARIOS) {
    const picked = reduce(recording, playing, { type: "pick", scenario: id });
    assert.deepEqual(picked, { scenario: id, at: scenarioOf(recording, id).open, playing: false });
    // A beat left over from the scenario before does nothing here.
    assert.equal(reduce(recording, picked, { type: "tick" }), picked);
  }
  // A name the recording does not hold changes nothing.
  assert.equal(reduce(recording, playing, { type: "pick", scenario: "nonesuch" as never }), playing);

  // The others that end in a shipped order play through as well, and each ends on one right to the file.
  for (const id of ["normal", "duplicate", "partial"] as const) {
    const end = play(recording, begin(recording, id));
    const view = viewOf(recording, end);
    assert.equal(end.at, scenarioOf(recording, id).recovered);
    assert.equal(view.phase, "kept");
    assert.equal(view.counts.rights, 1);
  }
  assert.equal(viewOf(recording, begin(recording, "normal")).phase, "paid");
  // In the duplicate scenario the shop ships on the first try and the sender has not heard.
  const lost = viewOf(recording, reduce(recording, begin(recording, "duplicate"), { type: "next" }));
  assert.equal(lost.phase, "unacknowledged");
  assert.deepEqual([lost.counts.rights, lost.counts.received, lost.step.after.sender.owed], [1, 1, true]);
  // The three that ship nothing play to their end too, and end where the order stands: held, expired, cancelled.
  for (const [id, phase] of [["mismatch", "review"], ["expired", "expired"], ["cancelled", "cancelled"]] as const) {
    const end = play(recording, begin(recording, id));
    const view = viewOf(recording, end);
    assert.equal(end.at, scenarioOf(recording, id).recovered);
    assert.deepEqual([view.phase, view.counts.rights, view.can.replay, view.can.next], [phase, 0, false, false], id);
  }
  // A part payment is its own phase, and the payment that came too late is the last one on record.
  assert.equal(viewOf(recording, begin(recording, "partial")).phase, "partial");
  const late = viewOf(recording, play(recording, begin(recording, "expired")));
  assert.deepEqual([late.lastPayment?.counted, late.lastPayment?.reason, late.lastDelivery, late.firstReached], [false, "invoice expired", null, null]);
  // The normal scenario has no repeat to replay.
  const normalEnd = play(recording, begin(recording, "normal"));
  assert.equal(viewOf(recording, normalEnd).can.replay, false);
  assert.equal(reduce(recording, normalEnd, { type: "replay" }), normalEnd);
});

test("A04 stepping by hand stays inside the recording and stops the replay; the model keeps no state of its own", () => {
  const recording = trace();
  const outage = scenarioOf(recording, "outage");
  const first = press(recording, begin(recording), "back", "back", "back", "back");
  assert.deepEqual(
    first.map((state) => state.at),
    [2, 1, 0, 0, 0],
  );
  assert.equal(viewOf(recording, first[2] as LabState).phase, "ordered");
  assert.equal(viewOf(recording, first[1] as LabState).phase, "paid");

  let state = begin(recording);
  for (let n = 0; n < 20; n++) state = reduce(recording, state, { type: "next" });
  assert.equal(state.at, outage.steps.length - 1);
  assert.equal(viewOf(recording, state).can.next, false);

  const playing = reduce(recording, begin(recording), { type: "resume" });
  assert.equal(reduce(recording, playing, { type: "next" }).playing, false);
  assert.equal(reduce(recording, playing, { type: "back" }).playing, false);

  // The recording is only read. Frozen through and through, every button still works.
  const freeze = (value: unknown): unknown => {
    if (typeof value === "object" && value !== null) {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
    return value;
  };
  const frozen = freeze(trace()) as Trace;
  let walk = Object.freeze(begin(frozen)) as LabState;
  for (const type of ["resume", "tick", "pause", "next", "back", "replay", "reset", "tick"] as const) {
    walk = Object.freeze(reduce(frozen, walk, { type } as LabAction)) as LabState;
    viewOf(frozen, walk);
  }
  assert.deepEqual(Object.keys(walk).sort(), ["at", "playing", "scenario"]);
});

test("every number on the screen is the recording's own, at the step shown", () => {
  const recording = trace();
  for (const scenario of recording.scenarios) {
    scenario.steps.forEach((step, at) => {
      const view = viewOf(recording, { scenario: scenario.id, at, playing: false });
      const so = scenario.steps.slice(0, at + 1).flatMap((one) => (one.kind === "delivery" ? [one] : []));
      assert.equal(view.step, step);
      assert.equal(view.counts.requests, step.after.requests);
      assert.equal(view.counts.requests, so.length);
      assert.equal(view.counts.received, step.after.shop.received);
      assert.equal(view.counts.rights, step.after.shop.rights);
      assert.equal(view.counts.missed, so.filter((one) => !one.reached).length);
      // First tries, retries and repeats are told apart and add up to every request.
      assert.equal(view.counts.initial + view.counts.retry + view.counts.repeat, so.length);
      assert.equal(view.counts.repeat, so.filter((one) => one.try === "repeat").length);
      assert.equal(view.counts.failed, so.filter((one) => one.seen !== 204).length);
      assert.equal(view.log.length, at + 1);
      // The file is shown released only while the shop itself says so.
      assert.equal(view.model.timeline[4]?.mark === "done", step.after.shop.download === 200);
      assert.equal(view.model.timeline[3]?.mark === "done", step.after.reached > 0);
      // Both views are drawn from this one model, and it holds the recording's own figures.
      assert.equal(view.model.shop.rights, step.after.shop.rights);
      assert.equal(view.model.shop.received, step.after.shop.received);
      assert.equal(view.model.ledger?.received, BigInt(step.after.ledger.received));
      assert.equal(view.model.ledger?.asked, BigInt(step.after.ledger.asked));
      assert.equal(view.model.access === "released", step.after.shop.download === 200);
    });
  }

  // Three tries by the sender and one repeat are four requests, not three.
  const outage = scenarioOf(recording, "outage");
  const fourth = viewOf(recording, { scenario: "outage", at: outage.recovered + 1, playing: false });
  assert.deepEqual(
    [fourth.counts.requests, fourth.counts.initial, fourth.counts.retry, fourth.counts.repeat, fourth.counts.received, fourth.counts.rights],
    [4, 1, 2, 1, 2, 1],
  );
  // What a step changed is the difference between two steps of the recording.
  assert.deepEqual(fourth.changed, [
    { key: "requests", from: "3", to: "4" },
    { key: "received", from: "1", to: "2" },
  ]);
  const shippedAt = viewOf(recording, { scenario: "outage", at: outage.recovered - 1, playing: false });
  assert.deepEqual(
    shippedAt.changed.map((change) => `${change.key} ${change.from}>${change.to}`),
    ["requests 2>3", "received 0>1", "state pending>fulfilled", "rights 0>1", "download 402>200", "shipped 0>1", "owed true>false"],
  );
  // A payment changes the ledger's side and nothing at the shop.
  const partPaid = viewOf(recording, { scenario: "partial", at: 1, playing: false });
  assert.deepEqual(
    partPaid.changed.map((change) => `${change.key} ${change.from}>${change.to}`),
    ["ledger awaiting>partial", "counted 0>40000000"],
  );
  const held = viewOf(recording, { scenario: "mismatch", at: 2, playing: false });
  assert.deepEqual(
    held.changed.map((change) => `${change.key} ${change.from}>${change.to}`),
    ["requests 0>1", "received 0>1", "state pending>needs_review", "review >other-amount", "owed true>false"],
  );
  // Reading the state back from disk changes nothing, which is the point of that step.
  assert.deepEqual(viewOf(recording, { scenario: "outage", at: outage.recovered, playing: false }).changed, []);
});

test("the banner's sentences hold the recording's figures under the right name: arrivals are a count, money is money", () => {
  const recording = trace();
  const reached = new Set<string>();
  for (const scenario of recording.scenarios) {
    scenario.steps.forEach((_step, at) => {
      const view = viewOf(recording, { scenario: scenario.id, at, playing: false });
      const text = said(view);
      const where = `${scenario.id}, step ${at} (${view.phase}): ${text}`;
      reached.add(view.phase);
      // Nothing is left unfilled, and nothing is filled with nothing.
      assert.doesNotMatch(text, /[{}]|\(\s*\)|\(\s+\w+ so far|: \.|undefined|NaN/, where);
      assert.ok(text.length > 40, where);
      if (view.phase === "kept") {
        // Requests at the door and arrivals at the shop are whole numbers, and the recording's at this step.
        const [, requests, arrivals] = /door: (\S+)\. Through to the shop's server: (\S+)\. /.exec(text) ?? [];
        assert.deepEqual([requests, arrivals], [String(view.counts.requests), String(view.counts.received)], where);
      }
      if (view.phase === "repeated") assert.equal(/\((\S+) so far\)/.exec(text)?.[1], String(view.counts.received), where);
      // What the vault holds is an amount, with its asset.
      if (view.phase === "partial") {
        const held = `${money(view.model.ledger?.received ?? 0n)} of ${money(view.model.shop.asked)} ${scenario.order.currency} is in the vault`;
        assert.ok(text.includes(held), where);
      }
    });
  }
  for (const phase of ["kept", "repeated", "partial"]) assert.ok(reached.has(phase), `no step of the recording is ${phase}`);

  // The end of the outage, as the page says it: six requests, four of them through, one right.
  const outage = scenarioOf(recording, "outage");
  const end = viewOf(recording, { scenario: "outage", at: outage.steps.length - 1, playing: false });
  assert.deepEqual([end.counts.requests, end.counts.failed, end.counts.received, end.counts.repeat, end.counts.rights], [6, 2, 4, 3, 1]);
  assert.ok(said(end).includes("The shop counted every arrival (4 so far) and answered 204 each time."), said(end));
  const kept = viewOf(recording, { scenario: "outage", at: outage.recovered, playing: false });
  assert.ok(said(kept).includes("Requests at the receiver's door: 3. Through to the shop's server: 1."), said(kept));
  // The order was for 10.00, and that figure is nowhere in either sentence.
  assert.equal(money(end.model.shop.asked), "10.00");
  for (const view of [end, kept]) assert.ok(!said(view).includes("10.00"), said(view));

  // Every blank a banner sentence has is one the banner fills, in both languages, and no name in it can mean two things.
  const bag = /export function Banner[\s\S]*?const vars = \{([\s\S]*?)\n  \};/.exec(readFileSync(PAGE, "utf8"))?.[1] ?? "";
  const filled = new Set([...bag.matchAll(/^ {4}(\w+)[:,]/gm)].map(([, name]) => name));
  assert.ok(filled.size >= 14, `only ${filled.size} names were read from the banner`);
  for (const lang of ["en", "id"] as const) {
    for (const [key, text] of Object.entries(STRINGS[lang])) {
      if (!key.startsWith("lab.phase.")) continue;
      for (const [, name] of text.matchAll(/\{(\w+)\}/g)) assert.ok(filled.has(name as string), `${key} (${lang}) has a blank the banner does not fill: {${name}}`);
    }
  }
  for (const vague of ["received", "count", "total", "value"]) assert.ok(!filled.has(vague), `"${vague}" does not say what it counts`);
});

test("the lab speaks for its replay, not for whatever else a host adds to the page", () => {
  // The replay's code sends nothing (a test above reads its imports). A host can add a script of its own to a page it serves,
  // so no line claims the whole page is silent.
  assert.match(STRINGS.en["lab.about.5"] as string, /^The replay sends nothing: no request goes to a shop, a service or a network/);
  assert.match(STRINGS.id["lab.about.5"] as string, /^Putar ulang ini tidak mengirim apa pun/);
  for (const [key, text] of [...Object.entries(STRINGS.en), ...Object.entries(STRINGS.id)]) {
    assert.doesNotMatch(text, /this page sends nothing|halaman ini tidak mengirim/i, key);
  }
});

// --- the page's files ------------------------------------------------------------------

/** Every file of this repository the page pulls in, by following its imports. */
function reachable(entry: string): string[] {
  const seen = new Set<string>();
  const queue = [normalize(entry)];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.endsWith(".json")) continue;
    // An `import type` is gone before anything is bundled; every other import or re-export pulls its file in.
    for (const [, only, target] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(type\s)?[^;]*?"(\.[^"]+)";/gm)) {
      if (only !== undefined) continue;
      const next = normalize(join(dirname(file), target as string));
      assert.ok(existsSync(next), `${file} imports ${target}, which is not there`);
      queue.push(next);
    }
  }
  return [...seen].map((file) => file.replaceAll("\\", "/")).sort();
}

test("A05 the page's bundle holds no server code, and the page asks nothing of a network", () => {
  const files = reachable(PAGE);
  // The recording, its schema and the model; the two views of an order and the model they share;
  // the drawings of what the shop sells; the shared header and copy. Nothing that runs a shop or a sender.
  assert.deepEqual(files, [
    "packages/shop/src/goods.ts",
    "packages/shop/src/proof.ts",
    "packages/shop/src/trace.ts",
    "web/components/order-views.tsx",
    "web/components/recovery.tsx",
    "web/components/ui.tsx",
    "web/hooks/language.tsx",
    "web/lib/format.ts",
    "web/lib/order.ts",
    "web/lib/proofs.json",
    "web/lib/recovery-testnet.json",
    "web/lib/recovery-trace.json",
    "web/lib/recovery.ts",
    "web/lib/strings.ts",
    "web/lib/ui.ts",
  ]);
  for (const file of files.filter((one) => !one.endsWith(".json"))) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /from\s+"node:|require\(/, `${file} imports a Node module`);
  }
  // The lab's own files, and the views and the model it shares with the shop's order page, neither
  // call out nor keep anything in the browser: two tabs cannot affect each other, and no shop can be affected at all.
  for (const file of [PAGE, "web/lib/recovery.ts", "packages/shop/src/trace.ts", "web/lib/order.ts", "web/components/order-views.tsx"]) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|localStorage|sessionStorage|document\.cookie|location\.|rpc\.|Chain\b/, file);
  }
  // One timer, cleared by the effect that set it; no interval that could pile up.
  const page = readFileSync(PAGE, "utf8");
  assert.equal(page.match(/setTimeout\(/g)?.length, 1);
  assert.equal(page.match(/clearTimeout\(/g)?.length, 1);
  assert.doesNotMatch(page, /setInterval\(/);
  // It shows what the file answers, and offers no link to a file.
  assert.doesNotMatch(page, /href=\{?[^>]*download|downloadUrl|\/shop-api\//);
});

test("A05 every line the lab shows is written in English and in Indonesian", () => {
  // The page, and the two views it shares with the shop's order page.
  const sources = [PAGE, "web/components/order-views.tsx"].map((file) => readFileSync(file, "utf8")).join("\n");
  const keys = new Set<string>();
  // Every key written out in full, wherever it stands: in a call, a choice between two, or a table.
  for (const [, key] of sources.matchAll(/"((?:lab|shop|status|common|order|views)\.[\w.-]+)"/g)) keys.add(key as string);
  // Keys built from a value: every value it can take.
  for (const id of SCENARIOS) keys.add(`lab.scenario.${id}`).add(`lab.about.${id}`);
  for (const n of [1, 2, 3, 4, 5]) keys.add(`lab.about.${n}`);
  for (const phase of ["ordered", "paid", "partial", "undelivered", "unacknowledged", "review", "expired", "cancelled", "delivered", "kept", "repeated"]) {
    keys.add(`lab.phase.${phase}`).add(`lab.phase.${phase}.fine`);
  }
  for (const extra of ["lab.phase.expired.late", "lab.phase.cancelled.late", "lab.phase.kept.normal", "lab.phase.kept.duplicate", "lab.phase.kept.partial"]) keys.add(extra);
  for (const kind of ["initial", "retry", "repeat"]) keys.add(`lab.try.${kind}`);
  for (const change of ["requests", "received", "rights", "download", "state", "failures", "owed", "shipped", "ledger", "counted", "review"]) keys.add(`lab.changed.${change}`);
  for (const state of ["pending", "retrying", "fulfilled", "needs_review"]) keys.add(`shop.state.${state}`);
  for (const stage of ["awaiting", "partial", "paid_pending", "fulfilled", "review", "expired", "cancelled", "reading", "unknown"]) keys.add(`order.c.${stage}`).add(`order.c.${stage}.fine`);
  for (const stage of ["awaiting", "partial", "paid_pending", "fulfilled", "recovered", "review", "expired", "cancelled", "reading", "unknown"]) keys.add(`order.m.${stage}`);
  for (const hook of ["none", "received", "retrying", "review"]) keys.add(`order.hook.${hook}`);
  for (const why of ["no-order", "other-vault", "other-asset", "other-amount"]) keys.add(`shop.review.${why}`);
  for (const product of PRODUCTS) keys.add(`shop.product.${product.id}`);

  assert.ok(keys.size > 100, `only ${keys.size} keys were found in the page`);
  for (const key of keys) {
    for (const lang of ["en", "id"] as const) {
      const text = STRINGS[lang][key];
      assert.ok(typeof text === "string" && text.length > 0, `${key} is missing in ${lang}`);
    }
    // A line of the lab's that reads the same in both languages was not translated.
    if (key.startsWith("lab.")) assert.notEqual(STRINGS.en[key], STRINGS.id[key], `${key} is the same text in both languages`);
  }
  // Every key written for the lab is used by it.
  const unused = Object.keys(STRINGS.en).filter((key) => key.startsWith("lab.") && !keys.has(key));
  assert.deepEqual(unused, []);
  // The page says, in both languages, that this is a simulation and not testnet.
  for (const lang of ["en", "id"] as const) {
    assert.match(STRINGS[lang]["lab.notTestnet"] ?? "", /Stellar testnet/);
    assert.match(`${STRINGS[lang]["lab.src.ledger"]} ${STRINGS[lang]["lab.src.outage"]}`, /imula/i);
  }
});

// --- the recorded testnet payment (stage 3G) ---------------------------------------------

const RECORDED = "web/lib/recovery-testnet.json";
const recordedRaw = (): any => JSON.parse(readFileSync(RECORDED, "utf8"));
function recordedTrace(): Trace {
  const loaded = loadTrace(recordedRaw());
  assert.ok(loaded.ok, loaded.ok ? "" : loaded.reason);
  return loaded.trace;
}

test("G04 the page opens on the recorded testnet payment, and the simulated ledger is one switch away; each keeps its own scenarios", () => {
  const { replays, missing } = shelfOf({ recorded: loadTrace(recordedRaw()), fixture: loadTrace(raw()) });
  assert.deepEqual(missing, []);
  assert.deepEqual(replays.map((one) => one.source), ["recorded-testnet", "fixture"]);
  const press = (state: DeskState, ...actions: DeskAction[]) => actions.reduce((now, action) => reduceDesk(replays, now, action), state);

  const opened = openDesk(replays);
  const outage = scenarioOf(recordedTrace(), "outage");
  assert.deepEqual(opened, { source: "recorded-testnet", lab: { scenario: "outage", at: outage.open, playing: false } });
  // The recorded payment has two scenarios; one about the payment's shape cannot be picked there.
  assert.deepEqual(recordedTrace().scenarios.map((one) => one.id), ["outage", "duplicate"]);
  assert.equal(press(opened, { type: "pick", scenario: "partial" }), opened);
  // Playing, then switching: the other recording starts at its own opening, standing still, and a stray beat moves nothing.
  const playing = press(opened, { type: "resume" });
  assert.equal(playing.lab.playing, true);
  const switched = press(playing, { type: "source", source: "fixture" });
  assert.deepEqual(switched, { source: "fixture", lab: begin(trace()) });
  assert.equal(press(switched, { type: "tick" }), switched);
  // There, every scenario of the fixtures is offered again; and back, the recorded payment starts over.
  assert.equal(press(switched, { type: "pick", scenario: "partial" }).lab.scenario, "partial");
  assert.deepEqual(press(switched, { type: "source", source: "recorded-testnet" }), opened);
  assert.equal(press(opened, { type: "source", source: "recorded-testnet" }), opened, "the source shown is not started over by asking for it again");
  // A source that did not load cannot be switched to.
  const alone = shelfOf({ recorded: loadTrace(null), fixture: loadTrace(raw()) }).replays;
  const fixtureOnly = openDesk(alone);
  assert.equal(reduceDesk(alone, fixtureOnly, { type: "source", source: "recorded-testnet" }), fixtureOnly);
});

test("G04 a recorded trace that is damaged, missing or of the other source is not shown, the fixtures stay, and the page is told why", () => {
  const cut = recordedRaw();
  cut.scenarios[0].steps[1].amount = "1";
  for (const [recorded, reason] of [
    [loadTrace(cut), /is not the recorded payment 1/],
    [loadTrace(undefined), /There is no recording/],
    // The fixtures' file where the recorded payment's should be is not taken for it.
    [loadTrace(raw()), /another source: fixture/],
  ] as const) {
    const { replays, missing } = shelfOf({ recorded, fixture: loadTrace(raw()) });
    assert.deepEqual(replays.map((one) => one.source), ["fixture"]);
    assert.equal(missing.length, 1);
    assert.equal(missing[0]?.source, "recorded-testnet");
    assert.match(missing[0]?.reason ?? "", reason);
    // The other source's file is said so in the reader's language; a damaged one keeps its reader's own words.
    assert.equal(missing[0]?.code, /another source/.test(reason.source) ? "other-source" : "unreadable");
    assert.equal(openDesk(replays).source, "fixture");
  }
  // With neither, there is nothing to open.
  const none = shelfOf({ recorded: loadTrace(null), fixture: loadTrace({}) });
  assert.deepEqual(none.replays, []);
  assert.equal(none.missing.length, 2);
  assert.throws(() => openDesk(none.replays), /no recording to open/);
});

test("G03 G04 the recorded replay counts from its own steps: 6 requests, 4 arrivals, 1 right, and the banner never counts money", () => {
  const recording = recordedTrace();
  for (const scenario of recording.scenarios) {
    scenario.steps.forEach((step, at) => {
      const view = viewOf(recording, { scenario: scenario.id, at, playing: false });
      const so = scenario.steps.slice(0, at + 1).flatMap((one) => (one.kind === "delivery" ? [one] : []));
      assert.equal(view.counts.requests, so.length);
      assert.equal(view.counts.received, step.after.shop.received);
      assert.equal(view.counts.rights, step.after.shop.rights);
      assert.equal(view.model.access === "released", step.after.shop.download === 200);
      const text = said(view);
      assert.doesNotMatch(text, /[{}]|undefined|NaN/, text);
    });
  }
  // Resume plays to the 204 and the shop's files read again; each replay adds one arrival and no right.
  let state = begin(recording);
  assert.equal(viewOf(recording, state).phase, "undelivered");
  assert.deepEqual([viewOf(recording, state).counts.requests, viewOf(recording, state).counts.rights], [1, 0]);
  state = play(recording, state);
  const kept = viewOf(recording, state);
  assert.deepEqual([kept.phase, kept.counts.requests, kept.counts.received, kept.counts.rights], ["kept", 3, 1, 1]);
  for (const expected of [2, 3, 4]) {
    state = reduce(recording, state, { type: "replay" });
    assert.deepEqual([viewOf(recording, state).counts.received, viewOf(recording, state).counts.rights], [expected, 1]);
  }
  const end = viewOf(recording, state);
  assert.deepEqual([end.counts.requests, end.counts.failed, end.counts.received, end.counts.repeat, end.counts.rights, end.can.replay], [6, 2, 4, 3, 1, false]);
  assert.ok(said(end).includes("The shop counted every arrival (4 so far) and answered 204 each time."), said(end));
  // The order was for 2.00 USDC, and that figure is nowhere in the banner's counts.
  assert.equal(money(end.model.shop.asked), "2.00");
  assert.ok(!said(end).includes("2.00"), said(end));
});

test("G05 the recorded payment is shown as one, in English and in Indonesian, with its source next to it", () => {
  const label = (lang: "en" | "id") => `${STRINGS[lang]["lab.src.recorded"]} · ${STRINGS[lang]["lab.src.merchantOutage"]}`;
  assert.equal(label("en"), "Recorded testnet payment · Simulated merchant outage");
  assert.equal(label("id"), "Pembayaran testnet direkam · Gangguan toko disimulasikan");
  // The sentences about a simulated ledger are kept for the fixtures, and the recorded payment has its own.
  for (const lang of ["en", "id"] as const) {
    assert.match(STRINGS[lang]["lab.about.2"] ?? "", /simula/i);
    assert.doesNotMatch(STRINGS[lang]["lab.about.recorded"] ?? "", /simulated ledger|ledger simulasi|fixture/i);
    assert.match(STRINGS[lang]["lab.recorded.split"] ?? "", /testnet/i);
    // Where testnet's part ends, and that the shop and its order were simulated too.
    assert.match(STRINGS[lang]["lab.recorded.split"] ?? "", lang === "en" ? /paid event\. The shop, its order, every request and the fault were simulated/ : /event lunas\. Toko, pesanannya, setiap permintaan, dan gangguannya disimulasikan/);
  }
});

/** The lab drawn at a given source, scenario and step, as a reader sees its text. */
async function drawn(start: DeskState, missing: { source: "recorded-testnet" | "fixture"; code: "unreadable" | "other-source"; reason: string }[] = [], replays = shelfOf({ recorded: loadTrace(recordedRaw()), fixture: loadTrace(raw()) }).replays) {
  (globalThis as { React?: unknown }).React = React;
  const { Lab } = (await import(String("../components/recovery.tsx"))) as { Lab: (props: { replays: unknown; missing: unknown; start: DeskState }) => React.ReactNode };
  const html = renderToStaticMarkup(React.createElement(Lab, { replays, missing, start }));
  return { html, text: html.replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replace(/\s+/g, " ") };
}

test("G05 every scenario of the recorded payment carries the same label, with the lost answer named beside it, and the fixtures keep theirs", async () => {
  const recording = recordedTrace();
  const tags = (html: string) => [...(/<p class="lab__sources">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "").matchAll(/<span class="lab__tag[^"]*">([^<]+)<\/span>/g)].map(([, tag]) => tag);
  const duplicate = scenarioOf(recording, "duplicate");
  const end = { source: "recorded-testnet" as const, lab: { scenario: "duplicate" as const, at: duplicate.steps.length - 1, playing: false } };
  const { html, text } = await drawn(end);
  assert.deepEqual(tags(html), ["Recorded testnet payment · Simulated merchant outage", "Answer lost (simulated)"]);
  // The case the page opens on has one label, which says both what is real and what is not.
  const outage = await drawn({ source: "recorded-testnet", lab: begin(recording, "outage") });
  assert.deepEqual(tags(outage.html), ["Recorded testnet payment · Simulated merchant outage"]);
  // Over the fixtures the ledger is simulated and said to be no testnet, and the fault, which that label does not name, stands beside it.
  const fixture = await drawn({ source: "fixture", lab: begin(trace(), "duplicate") });
  assert.deepEqual(tags(fixture.html), ["Simulated ledger · Not Stellar testnet", "Answer lost (simulated)"]);
  assert.deepEqual(tags((await drawn({ source: "fixture", lab: begin(trace(), "outage") })).html), ["Simulated ledger · Not Stellar testnet", "Simulated outage"]);
  assert.deepEqual(tags((await drawn({ source: "fixture", lab: begin(trace(), "normal") })).html), ["Simulated ledger · Not Stellar testnet"]);
  assert.ok(fixture.text.includes("Nothing on this page is a payment"));
  assert.ok(!fixture.text.includes("Recorded testnet payment · Simulated merchant outage"));
  // At the end of the recorded duplicate: the disk read once more, the order line, the invoice's source, the recording's time, and the second note.
  assert.ok(text.includes("After the last step the shop's server started once more and read its files: 5 arrivals counted, 1 right to the file, 1 shipped order on disk."), text);
  assert.ok(text.includes("The shop, new on this machine, takes an order for invoice #0001. The recording shows that invoice opened on testnet."));
  assert.ok(text.includes("2.00 USDC asked · Recorded testnet payment"));
  assert.ok(text.includes("recorded 21 Dec 2026, 11:57 WIB"));
  assert.ok(text.includes(STRINGS.en["lab.about.recorded"] as string));
  assert.ok(!text.includes(STRINGS.en["lab.about.2"] as string));
  // The fixtures never get the recorded payment's lines.
  assert.ok(!fixture.text.includes("After the last step"));
  assert.ok(!fixture.text.includes("The payment, from a recording of testnet"));
});

test("G04 a missing recording is named in the reader's language, and the page draws without a word to the console", async () => {
  const said: unknown[] = [];
  const plain = { error: console.error, warn: console.warn, log: console.log };
  console.error = console.warn = console.log = (...args: unknown[]) => said.push(args);
  try {
    const fixtureOnly = shelfOf({ recorded: loadTrace(raw()), fixture: loadTrace(raw()) });
    assert.equal(fixtureOnly.missing[0]?.code, "other-source");
    const { text } = await drawn(openDesk(fixtureOnly.replays), fixtureOnly.missing, fixtureOnly.replays);
    assert.ok(text.includes("The replay of a recorded testnet payment could not be read, so only the simulated ledger is shown."));
    assert.ok(text.includes("The file holds a recording of the other source."));
    assert.ok(!text.includes("another source: fixture"), "the reason in the reader's language, not the code's");
    assert.ok(!text.includes("Ledger part"), "no switch to a source that did not load");
    await drawn({ source: "recorded-testnet", lab: begin(recordedTrace()) });
  } finally {
    Object.assign(console, plain);
  }
  assert.deepEqual(said, []);
});

test("the scoreboard and the buttons as drawn: every figure from the step shown, one blue button at most, replay-all only where repeats were recorded", async () => {
  const replays = shelfOf({ recorded: loadTrace(recordedRaw()), fixture: loadTrace(raw()) }).replays;
  const en = (key: string, n?: number) => (STRINGS.en[key] as string).replace("{n}", String(n));
  let drawnSteps = 0;
  for (const { source, trace: recording } of replays) {
    for (const scenario of recording.scenarios) {
      const repeats = scenario.steps.length - 1 - scenario.recovered;
      const states: LabState[] = scenario.steps.map((_, at) => ({ scenario: scenario.id, at, playing: false }));
      // A replay-all in the middle of its play, where there are repeats to play.
      if (repeats > 1) states.push(reduce(recording, { scenario: scenario.id, at: scenario.recovered, playing: false }, { type: "replayAll" }));
      for (const state of states) {
        const { html } = await drawn({ source, lab: state }, [], replays);
        const view = viewOf(recording, state);
        const step = view.step;
        const where = `${source} ${scenario.id} at ${state.at}${state.playing ? " playing" : ""}`;
        // The scoreboard: the file's status and the three counts, each the recording's own at this step.
        const score = /<dl class="lab__score"[^>]*>([\s\S]*?)<\/dl>/.exec(html)?.[1] ?? "";
        const figures = [...score.matchAll(/<dd>([^<]*)<\/dd>/g)].map(([, text]) => text ?? "");
        const released = step.after.shop.download === 200;
        assert.deepEqual(figures, [en(released ? "lab.shop.released" : "lab.shop.locked"), String(step.after.requests), String(step.after.shop.received), String(step.after.shop.rights)], where);
        assert.ok(score.includes(`data-access="${released ? "released" : "locked"}"`), where);
        // The buttons: blue only while they can act, so never two at once.
        const controls = /<div class="lab__controls"[\s\S]*?<span class="lab__steps">/.exec(html)?.[0] ?? "";
        const buttons = [...controls.matchAll(/<button type="button" class="(btn[^"]*)" aria-disabled="(true|false)">([^<]*)<\/button>/g)].map(([, cls, disabled, label]) => ({ cls: cls ?? "", disabled: disabled === "true", label: label ?? "" }));
        assert.ok(buttons.filter((button) => button.cls.includes("btn--blue")).length <= 1, where);
        const first = buttons[0];
        assert.ok(first !== undefined && first.disabled === !(view.can.resume || view.can.pause), where);
        const all = buttons.find((button) => /^(Replay notification \d+ times|Replay the last repeat|Replayed \d+ times)$/.test(button.label));
        // The first button and replay-all are blue exactly while they can act; one replay and reset are always secondary.
        for (const button of buttons) {
          const primary: boolean = button === first || button === all;
          assert.equal(button.cls.includes("btn--blue"), primary && !button.disabled, `${where}: ${button.label}`);
        }
        if (repeats < 2) {
          assert.equal(all, undefined, where);
        } else {
          assert.ok(all !== undefined, where);
          assert.equal(all.disabled, !view.can.replayAll, where);
          const left = view.counts.repeatsLeft;
          const label =
            left === 0 && state.at > scenario.recovered ? en("lab.replayAll.done", view.counts.repeat) : left === 1 ? en("lab.replayAll.one") : en("lab.replayAll", left > 0 ? left : repeats);
          assert.equal(all.label, label, where);
        }
        drawnSteps++;
      }
    }
  }
  // Every step of every scenario of both recordings, and one replay-all in play per scenario with repeats.
  const expected = replays.flatMap(({ trace: one }) => one.scenarios).reduce((sum, one) => sum + one.steps.length + (one.steps.length - 1 - one.recovered > 1 ? 1 : 0), 0);
  assert.equal(drawnSteps, expected);
  assert.ok(expected > 50);
  // A rendering holds no handler: the page's source says what each of the two primary buttons does.
  const page = readFileSync(PAGE, "utf8");
  assert.match(page, /aria-disabled=\{!can\.replayAll\} onClick=\{\(\) => dispatch\(\{ type: "replayAll" \}\)\}/);
  assert.match(page, /aria-disabled=\{!can\.resume && !can\.pause\} onClick=\{\(\) => dispatch\(\{ type: can\.pause \? "pause" : "resume" \}\)\}/);
  // The states a judge passes through, as the button reads at each.
  const recording = recordedTrace();
  const outage = scenarioOf(recording, "outage");
  const label = async (at: number) => {
    const { html } = await drawn({ source: "recorded-testnet", lab: { scenario: "outage", at, playing: false } });
    return /class="btn[^"]*" aria-disabled="(true|false)">(Replay notification \d+ times|Replay the last repeat|Replayed \d+ times)</.exec(html)?.slice(1, 3);
  };
  assert.deepEqual(await label(outage.open), ["true", "Replay notification 3 times"]);
  assert.deepEqual(await label(outage.recovered), ["false", "Replay notification 3 times"]);
  assert.deepEqual(await label(outage.recovered + 2), ["false", "Replay the last repeat"]);
  assert.deepEqual(await label(outage.steps.length - 1), ["true", "Replayed 3 times"]);
});

test("the lab opens on the problem: one sentence and one label before the controls, the two views straight under them, one set of counters, and the rest after", async () => {
  const words = (markup: string) => markup.replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").split(/\s+/).filter(Boolean);
  for (const lang of ["en", "id"] as const) assert.equal((STRINGS[lang]["lab.lede"] as string).match(/[.!?](\s|$)/g)?.length, 1, `the lede is one sentence in ${lang}`);
  for (const source of ["recorded-testnet", "fixture"] as const) {
    const { html } = await drawn({ source, lab: begin(source === "fixture" ? trace() : recordedTrace(), "outage") });
    // Before what the buttons move: the heading, the sentence and the label, and no other prose.
    const before = html.slice(html.indexOf("<h1>"), html.indexOf('<div class="lab__console"'));
    assert.ok(words(before).length <= 32, `${words(before).length} words before the story`);
    assert.equal(before.match(/<p[ >]/g)?.length, 2);
    // The story, the controls, both views, then what the step changed, the five steps, the other cases, and what is said of the recording.
    const places = ['class="lab__console"', 'class="lab__controls"', 'class="lab__track"', 'class="views"', 'class="lab__changed"', 'aria-labelledby="order-steps"', 'aria-labelledby="lab-cases"', 'aria-labelledby="lab-log"', 'aria-labelledby="lab-about"'].map((one) => html.indexOf(one));
    assert.ok(places.every((at) => at > 0), JSON.stringify(places));
    assert.deepEqual(places, [...places].sort((a, b) => a - b), "the page's parts are in another order");
    // Nothing stands between the controls and the views but the replay's own bar and its hint.
    assert.match(html, /<\/ol><p class="lab__hint">[^<]*<\/p><div class="views"/);
    // Each count is on the page once as a count. The merchant's own books, in that view, name the rights again: they are what is being shown there.
    const [story, after] = [html.slice(0, html.indexOf('class="views"')), html.slice(html.indexOf('class="lab__changed"'))];
    for (const key of ["lab.m.requests", "lab.m.received", "lab.m.rights"]) {
      assert.deepEqual([story, after].map((part) => part.split(`<dt>${STRINGS.en[key]}</dt>`).length - 1), [1, 0], key);
    }
    assert.equal(html.match(/<dl class="lab__score"/g)?.length, 1);
    // What is real and what is not is still said in full, under the heading about the recording and nowhere before it.
    const about = html.slice(html.indexOf('aria-labelledby="lab-about"')).replaceAll("&#x27;", "'");
    const said = STRINGS.en[source === "fixture" ? "lab.real" : "lab.recorded.split"] as string;
    assert.ok(about.includes(said) && html.replaceAll("&#x27;", "'").split(said).length === 2, source);
  }
  // The two buttons the README and the documents name are called what they are called there.
  assert.deepEqual([STRINGS.en["lab.resume"], (STRINGS.en["lab.replayAll"] as string).replace("{n}", "3")], ["Resume delivery", "Replay notification 3 times"]);
  assert.ok(["Resume delivery", "Replay notification 3 times"].every((name) => readFileSync("docs/recovery-lab.md", "utf8").includes(`**${name}**`)));
  // Another case starts over at the top, and that is where the reader is taken: the switch is further down the page than what it changes.
  const page = readFileSync(PAGE, "utf8");
  assert.match(page, /const openCase = \(action: DeskAction\) => \{\s+dispatch\(action\);\s+story\.current\?\.scrollIntoView\(\{ block: "start" \}\);/);
  assert.equal(page.match(/onClick=\{\(\) => openCase\(/g)?.length, 2);
});

test("G05 the page links a published proof only when it names the same paid event of the same invoice", () => {
  const payment = recordedRaw().source;
  const proofs = (JSON.parse(readFileSync("web/lib/proofs.json", "utf8")) as { proofs: any[] }).proofs;
  assert.equal(linkedProof(payment, proofs), "occ6d7d8d9a61b9d7333b169c");
  assert.equal(linkedProof({ ...payment, proof: null }, proofs), null);
  assert.equal(linkedProof({ ...payment, proof: "o000000000000000000000001" }, proofs), null, "a proof that is not published");
  for (const change of [
    (proof: any) => (proof.merchant.event.id = "0027316219635859456-0000000002"),
    (proof: any) => (proof.merchant.event.tx = "a".repeat(64)),
    (proof: any) => (proof.merchant = null),
    (proof: any) => (proof.vault = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF"),
    (proof: any) => (proof.invoice = "2"),
    (proof: any) => (proof.asset = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"),
  ]) {
    const changed = structuredClone(proofs);
    change(changed.find((proof: any) => proof.id === payment.proof));
    assert.equal(linkedProof(payment, changed), null);
  }
});

test("G04 G05 the page as rendered: the recorded payment's label, links to testnet's explorer for its transactions and its vault only, and nothing private", async () => {
  (globalThis as { React?: unknown }).React = React;
  const { RecoveryPage } = (await import(String("../components/recovery.tsx"))) as { RecoveryPage: () => React.ReactNode };
  const html = renderToStaticMarkup(React.createElement(RecoveryPage));
  const text = html.replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replace(/\s+/g, " ");
  assert.ok(text.includes("Recorded testnet payment · Simulated merchant outage"), "the label is on the page");
  assert.ok(text.includes("Testnet's part is the invoice's opening, the payment, its settlement and the paid event."));
  // Only the recorded payment's two scenarios are offered.
  const scenarios = /aria-labelledby="lab-scenario">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "";
  assert.deepEqual([...scenarios.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(([, label]) => label), ["Shop offline", "Duplicate notification"]);
  // The digest is whole in its title, and the proof link names what it opens.
  assert.ok(html.includes('title="ffb65d911aa0f1756cef6c389591c3645f74434a0f4bd5ca26345e502eb13cfa"'));
  assert.ok(text.includes("Published proof of this payment"));
  assert.ok(!text.includes("This order's proof"));
  assert.ok(!text.includes("Nothing on this page is a payment"), "the fixtures' sentence is not said of a real payment");
  assert.ok(!text.includes("Not Stellar testnet"));
  const links = [...html.matchAll(/href="([^"]+)"/g)].map(([, href]) => href as string).filter((href) => /^https?:/.test(href));
  assert.deepEqual(links.sort(), [
    "https://stellar.expert/explorer/testnet/contract/CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5",
    "https://stellar.expert/explorer/testnet/tx/2142fdc2c621fb007a1c1c1a03d3e9c84a9545885df2f0c2b96c44a756c294ee",
    "https://stellar.expert/explorer/testnet/tx/68828bc4ffa3c2a0a0e662b0b212316a67c0231ab725ff8b2ac76662a946f6b4",
    "https://stellar.expert/explorer/testnet/tx/7be4cff2630aea450ec0462f8aba945956b294990e93da013bf11687c45edf61",
  ]);
  // Outside a build, next/link drops the slash before the query; the built page has it.
  assert.match(html, /href="\/proof\/?\?id=occ6d7d8d9a61b9d7333b169c"/);
  // No account of anyone's, no order id, no file link.
  assert.doesNotMatch(html, /G[A-Z2-7]{55}/);
  assert.doesNotMatch(html, /\b[0-9a-f]{32}\b/);
  assert.doesNotMatch(html, /\/shop-api\/|download=/);
  // Both sources are offered, the recorded one pressed.
  assert.match(html, /aria-pressed="true"[^>]*>Recorded testnet payment</);
  assert.match(html, /aria-pressed="false"[^>]*>Simulated ledger</);
});

// --- review of stage 3G: what the page says of its own evidence ------------------------------

test("G05 the recorded payment's panel says what the check of its recording is, and is not: the copy against itself, not a read of the network", async () => {
  const { text } = await drawn({ source: "recorded-testnet", lab: begin(recordedTrace(), "outage") });
  assert.ok(text.includes("the copy was checked against itself"), text);
  assert.ok(text.includes("That check reads no network, and neither does this page."));
  assert.ok(text.includes("checked for consistency before this replay was made, not against the network"));
  assert.ok(!text.includes("and checked before this replay was made"), "the sentence that did not say against what");
  // Beside the linked proof: what was compared with it, and where the ledger is read.
  assert.ok(text.includes("The recording's paid event was held against that proof's before this replay was made"));
  for (const lang of ["en", "id"] as const) {
    const said = (key: string) => STRINGS[lang][key] ?? "";
    assert.match(said("lab.recorded.fine"), lang === "en" ? /checked against itself.*reads no network/ : /diperiksa terhadap dirinya sendiri.*tidak membaca jaringan/);
    assert.match(said("lab.about.recorded"), lang === "en" ? /checked for consistency[^.]*, not against the network/ : /diperiksa konsistensinya[^.]*, bukan dicocokkan dengan jaringan/);
    assert.match(said("lab.recorded.proofFine"), lang === "en" ? /held against that proof's/ : /dicocokkan dengan event lunas pada bukti itu/);
    // A recording is never called verified: that word is for what was read from a network.
    for (const key of ["lab.recorded.title", "lab.recorded.fine", "lab.about.recorded", "lab.recorded.proofFine", "lab.recorded.split"]) assert.doesNotMatch(said(key), /verif/i, `${key} in ${lang}`);
  }
  // With no proof linked, nothing is said of a comparison with one.
  const alone = recordedRaw();
  alone.source.proof = null;
  const unlinked = await drawn({ source: "recorded-testnet", lab: begin(recordedTrace(), "outage") }, [], shelfOf({ recorded: loadTrace(alone), fixture: loadTrace(raw()) }).replays);
  assert.ok(unlinked.text.includes("the copy was checked against itself"));
  assert.ok(!unlinked.text.includes("held against that proof's"));
  assert.ok(!unlinked.text.includes("Published proof of this payment"));
});

test("G03 around the recorded payment every repeat is said to be sent by the lab, on its line and in the notes; the fixtures keep their word", async () => {
  const tagsOf = (html: string) => [...html.matchAll(/<span class="lab__tag">([^<]+)<\/span>/g)].map(([, tag]) => tag);
  const count = (tags: (string | undefined)[], word: string) => tags.filter((tag) => tag === word).length;
  const recording = recordedTrace();
  const end = await drawn({ source: "recorded-testnet", lab: { scenario: "outage", at: scenarioOf(recording, "outage").steps.length - 1, playing: false } });
  // Three repeats under the lab's name, apart from the sender's first try and its two retries.
  const tags = tagsOf(end.html);
  assert.deepEqual([count(tags, "First try"), count(tags, "Retry"), count(tags, "Repeat, sent by the lab"), count(tags, "Repeat")], [1, 2, 3, 0]);
  assert.ok(end.text.includes(STRINGS.en["lab.about.recorded.door"] as string));
  assert.ok(!end.text.includes(STRINGS.en["lab.about.3"] as string));
  for (const lang of ["en", "id"] as const) {
    assert.match(STRINGS[lang]["lab.about.recorded.door"] ?? "", lang === "en" ? /sent once more by the lab: not by the sender, and not by any network/ : /dikirim sekali lagi oleh lab: bukan oleh pengirim, dan bukan oleh jaringan mana pun/);
    assert.match(STRINGS[lang]["lab.try.repeat.lab"] ?? "", lang === "en" ? /^Repeat, sent by the lab$/ : /^Pengulangan, dikirim lab$/);
  }
  // The duplicate scenario's repeats are the lab's as well; its retry is the sender's.
  const duplicate = await drawn({ source: "recorded-testnet", lab: { scenario: "duplicate", at: scenarioOf(recording, "duplicate").steps.length - 1, playing: false } });
  assert.deepEqual([count(tagsOf(duplicate.html), "Retry"), count(tagsOf(duplicate.html), "Repeat, sent by the lab"), count(tagsOf(duplicate.html), "Repeat")], [1, 3, 0]);
  // Over the simulated ledger the story is a network that repeats itself, and it keeps its own words.
  const fixture = trace();
  const simulated = await drawn({ source: "fixture", lab: { scenario: "outage", at: scenarioOf(fixture, "outage").steps.length - 1, playing: false } });
  assert.deepEqual([count(tagsOf(simulated.html), "Repeat"), count(tagsOf(simulated.html), "Repeat, sent by the lab")], [3, 0]);
  assert.ok(simulated.text.includes(STRINGS.en["lab.about.3"] as string));
  assert.ok(!simulated.text.includes("sent once more by the lab"));
});

test("G02 the lab and the judge's card say what the recording restarted: the shop and the sender, never processes", () => {
  // In the recording a restart is a new server and a new engine inside the lab's one process. Processes of their own are
  // what packages/shop/test/restart.test.ts starts; no sentence here may claim them for the recording.
  for (const lang of ["en", "id"] as const) {
    const about = Object.entries(STRINGS[lang]).filter(([key]) => key.startsWith("lab.") || key.startsWith("judge.path.lab"));
    assert.ok(about.length > 100);
    for (const [key, text] of about) assert.doesNotMatch(text, /\bprocess(es)?\b|\bproses\b/i, `${key} in ${lang}`);
  }
  assert.match(STRINGS.en["lab.phase.undelivered.restart"] ?? "", /Shop and sender have both been stopped and started again since/);
  assert.match(STRINGS.id["lab.phase.undelivered.restart"] ?? "", /Toko dan pengirim sama-sama sudah dimatikan lalu dinyalakan lagi sejak itu/);
  assert.match(STRINGS.en["judge.path.lab.facts"] ?? "", /shop and sender are both restarted/);
  assert.match(STRINGS.id["judge.path.lab.facts"] ?? "", /toko dan pengirim sama-sama dinyalakan ulang/);
  // The command line tells the same recording, in the same words.
  assert.doesNotMatch(readFileSync("scripts/recovery.ts", "utf8"), /"Processes are restarted/);
});
