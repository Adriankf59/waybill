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
import { begin, loadTrace, reduce, scenarioOf, SCENARIOS, viewOf, type LabAction, type LabState, type LabView, type Trace } from "../lib/recovery.ts";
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
  assert.deepEqual(view.can, { resume: true, pause: false, replay: false, back: true, next: true, reset: false });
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
  assert.deepEqual(viewOf(recording, last).can, { resume: false, pause: false, replay: false, back: true, next: false, reset: true });

  // Reset is the opening state again, exactly.
  assert.deepEqual(reduce(recording, last, { type: "reset" }), open);
  assert.deepEqual(reduce(recording, resumed, { type: "reset" }), open);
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
    "packages/shop/src/trace.ts",
    "web/components/order-views.tsx",
    "web/components/recovery.tsx",
    "web/components/ui.tsx",
    "web/hooks/language.tsx",
    "web/lib/format.ts",
    "web/lib/order.ts",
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
