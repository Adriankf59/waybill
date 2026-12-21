// The recovery lab's recording: that the runner still plays the outage as
// before, that what it records is the same every time and is the file the
// site ships, and that the recording says what stage 3A asks of it (A01 to
// A03). The four scenarios about the payment itself (in part, for another
// amount, too late, after a cancellation) are the fixtures stage 3B's two
// views are checked with (S02). The runner starts the real delivery engine
// and the real shop server on local ports; nothing here reaches a network,
// a wallet or a ledger.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { recordTrace, runScenario } from "../src/lab.ts";
import { parseTrace, SCENARIOS, TRACE_SCHEMA, type Delivery, type Scenario, type Step, type Trace } from "../src/trace.ts";

/** The recording the site is built with. */
const SHIPPED = "web/lib/recovery-trace.json";
const shipped = (): unknown => JSON.parse(readFileSync(SHIPPED, "utf8"));

const deliveries = (scenario: Scenario): Delivery[] => scenario.steps.filter((step): step is Delivery => step.kind === "delivery");
const scenarioOf = (trace: Trace, id: string): Scenario => {
  const found = trace.scenarios.find((scenario) => scenario.id === id);
  assert.ok(found !== undefined, `the recording holds ${id}`);
  return found;
};

test("A01 the replay of the outage still runs, and still ends with one right to the file", () => {
  const run = spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/recovery.ts"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  // What the replay always said: two failed tries, a restart, the third try through, a repeat that adds nothing.
  assert.match(run.stdout, /^SIMULATED OUTAGE: a local replay\. No ledger, no wallet, no network\./);
  assert.match(run.stdout, /request 1 \(first try\): the receiver answers 503 \(simulated outage\)\. Sender: 1 failed in a row, next try at t\+ 5s\./);
  assert.match(run.stdout, /request 2 \(retry\): the receiver answers 503 \(simulated outage\)\. Sender: 2 failed in a row, next try at t\+15s\./);
  assert.match(run.stdout, /shop and sender restarted; they know only what is on disk\. Shop: pending; deliveries received: 0; rights to the file: 0/);
  assert.match(run.stdout, /request 3 \(retry\): the shop takes it and answers 204\. Shop: fulfilled; deliveries received: 1; rights to the file: 1/);
  assert.match(run.stdout, /request 4 \(repeat by the network\): the shop takes it and answers 204\. Shop: fulfilled; deliveries received: 2; rights to the file: 1/);
  assert.match(run.stdout, /Done: 3 tries by the sender, 2 restarts, 3 repeats, 6 requests in all, and 1 right to the file\. \(Simulated: the ledger part of this run is a fixture\.\)\s*$/);

  // A scenario that does not exist is an error, not a silent default.
  const unknown = spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/recovery.ts", "--scenario", "nonesuch"], { encoding: "utf8" });
  assert.equal(unknown.status, 1);
});

test("A01 two recordings tell the same story, and it is the one the site ships", async (t) => {
  // Nothing but this machine may be asked: any other address fails the run.
  const plain = globalThis.fetch;
  const asked: string[] = [];
  t.after(() => {
    globalThis.fetch = plain;
  });
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(new URL(url).hostname);
    if (new URL(url).hostname !== "127.0.0.1") throw new Error(`the recorder asked ${url}`);
    return plain(input, init);
  };

  const first = await recordTrace();
  const second = await recordTrace();
  assert.ok(asked.length > 0 && asked.every((host) => host === "127.0.0.1"));
  // No field in a recording is random or a wall-clock time, so there is nothing to set aside before comparing.
  assert.deepEqual(second, first);
  assert.equal(first.schema, TRACE_SCHEMA);
  assert.deepEqual(
    first.scenarios.map((scenario) => scenario.id),
    [...SCENARIOS],
  );

  // The file in the repository is this run's output. When the engine or the
  // shop changes what happens, this fails until `npm run trace:recovery` is run again.
  assert.deepEqual(parseTrace(shipped()), first, `${SHIPPED} is not what the runner records now; run npm run trace:recovery`);
  assert.equal(readFileSync(SHIPPED, "utf8"), `${JSON.stringify(first, null, 2)}\n`);
});

test("A02 before recovery the order has no right to its file; after two 503s and a delivery it has one, and the disk says so to a new process", async () => {
  const outage = await runScenario("outage");
  const [first, second, third] = deliveries(outage);
  assert.ok(first !== undefined && second !== undefined && third !== undefined);

  // The lab opens on the problem: paid on the ledger, a try made, nothing at the shop.
  const open = outage.steps[outage.open] as Step;
  assert.equal(open, first);
  assert.deepEqual(open.after.ledger, { status: "Paid", expired: false, asked: "100000000", received: "100000000", paidOut: "100000000" });
  assert.deepEqual(open.after.shop, { state: "pending", rights: 0, received: 0, download: 402, review: null });
  assert.deepEqual(open.after.disk, { orders: 1, shipped: 0 });
  assert.equal(open.after.sender.owed, true);
  assert.deepEqual(open.after.sender, { owed: true, failing: true, failures: 1, nextTryAt: 5000 });

  // Two 503s at the receiver's door, neither seen by the shop's server. The second comes when the sender said it would.
  for (const failed of [first, second]) {
    assert.deepEqual([failed.fault, failed.reached, failed.answer, failed.seen], ["outage", false, null, 503]);
    assert.equal(failed.after.shop.rights, 0);
    assert.equal(failed.after.reached, 0);
  }
  assert.deepEqual([first.try, second.try, third.try], ["initial", "retry", "retry"]);
  assert.equal(second.at, 5000);
  assert.deepEqual(second.after.sender, { owed: true, failing: true, failures: 2, nextTryAt: 15000 });

  // Between the second and the third try shop and sender both start anew, and still know.
  const restart = outage.steps[outage.steps.indexOf(second) + 1] as Step;
  assert.equal(restart.kind, "restart");
  assert.deepEqual(restart.kind === "restart" ? restart.who : [], ["shop", "sender"]);
  assert.deepEqual([restart.after.shop.state, restart.after.shop.rights, restart.after.sender.owed, restart.after.disk.orders], ["pending", 0, true, 1]);

  // The third request is the first the shop's server sees, and it ships.
  assert.deepEqual([third.request, third.fault, third.reached, third.answer, third.seen, third.at], [3, null, true, 204, 204, 15000]);
  assert.deepEqual(third.after.shop, { state: "fulfilled", rights: 1, received: 1, download: 200, review: null });
  assert.deepEqual(third.after.sender, { owed: false, failing: false, failures: 0, nextTryAt: null });

  // The story ends with the shop's server started once more, reading one shipped order from its files.
  const kept = outage.steps[outage.recovered] as Step;
  assert.equal(kept.kind, "reload");
  assert.equal(outage.steps.indexOf(kept), outage.steps.indexOf(third) + 1);
  assert.deepEqual(kept.after.shop, { state: "fulfilled", rights: 1, received: 1, download: 200, review: null });
  assert.deepEqual(kept.after.disk, { orders: 1, shipped: 1 });

  // Every step before the delivery has no right; every step from it on has exactly one.
  outage.steps.forEach((step, index) => {
    assert.equal(step.after.shop.rights, index < outage.steps.indexOf(third) ? 0 : 1, `step ${index + 1}`);
    assert.equal(step.after.disk.shipped, step.after.shop.rights, `step ${index + 1}: the disk and the server agree`);
  });
});

test("A03 every repeat is counted and acknowledged, and none adds a right to the file", async () => {
  for (const id of ["outage", "duplicate"] as const) {
    const scenario = await runScenario(id);
    const repeats = scenario.steps.slice(scenario.recovered + 1);
    assert.equal(repeats.length, 3, id);
    let before = (scenario.steps[scenario.recovered] as Step).after;
    for (const step of repeats) {
      assert.ok(step.kind === "delivery" && step.try === "repeat" && step.by === "network", id);
      assert.deepEqual([step.reached, step.answer, step.seen], [true, 204, 204], id);
      // One more request on the network, one more arrival in the shop's own count...
      assert.equal(step.after.requests, before.requests + 1, id);
      assert.equal(step.after.reached, before.reached + 1, id);
      assert.equal(step.after.shop.received, before.shop.received + 1, id);
      // ...and still one right, one shipped order, one order.
      assert.deepEqual([step.after.shop.rights, step.after.disk.shipped, step.after.disk.orders, step.after.shop.download], [1, 1, 1, 200], id);
      before = step.after;
    }
  }

  // A fourth request is a fourth request: three by the sender and one repeat are four on the network, two at the shop.
  const outage = await runScenario("outage");
  const fourth = outage.steps[outage.recovered + 1] as Step;
  assert.ok(fourth.kind === "delivery");
  assert.deepEqual([fourth.request, fourth.after.requests, fourth.after.reached, fourth.after.shop.received], [4, 4, 2, 2]);
});

test("a lost answer makes the sender send again, and the shop ships once", async () => {
  const duplicate = await runScenario("duplicate");
  const [first, second] = deliveries(duplicate);
  assert.ok(first !== undefined && second !== undefined);
  // The shop took it and answered; the sender heard nothing and still owes it.
  assert.deepEqual([first.fault, first.reached, first.answer, first.seen], ["lost-answer", true, 204, null]);
  assert.deepEqual(first.after.shop, { state: "fulfilled", rights: 1, received: 1, download: 200, review: null });
  assert.deepEqual(first.after.sender, { owed: true, failing: true, failures: 1, nextTryAt: 5000 });
  // Its retry is a repeat to the shop: acknowledged, counted, nothing new shipped.
  assert.deepEqual([second.try, second.by, second.seen, second.at], ["retry", "sender", 204, 5000]);
  assert.deepEqual(second.after.shop, { state: "fulfilled", rights: 1, received: 2, download: 200, review: null });
  assert.equal(second.after.sender.owed, false);
  assert.deepEqual((duplicate.steps[duplicate.recovered] as Step).after.disk, { orders: 1, shipped: 1 });
});

test("the normal scenario is a recording of its own, with no fault in it", async () => {
  const normal = await runScenario("normal");
  const sent = deliveries(normal);
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0]?.try, sent[0]?.fault, sent[0]?.seen], ["initial", null, 204]);
  assert.equal(normal.steps.length - 1, normal.recovered);
  assert.deepEqual((normal.steps[normal.recovered] as Step).after.shop, { state: "fulfilled", rights: 1, received: 1, download: 200, review: null });
  // Its opening step is the payment: nothing has been sent yet.
  assert.equal((normal.steps[normal.open] as Step).kind, "payment");
});

test("S02 a payment in two parts: the first releases nothing and sends nothing, the second covers the invoice", async () => {
  const partial = await runScenario("partial");
  const [first, second] = partial.steps.filter((step) => step.kind === "payment");
  assert.ok(first?.kind === "payment" && second?.kind === "payment");
  // Four tenths in: counted, held by the vault, nothing paid out and no paid event to send.
  assert.deepEqual([first.amount, first.counted, first.net, first.fee], ["40000000", true, null, null]);
  assert.deepEqual(first.after.ledger, { status: "Partial", expired: false, asked: "100000000", received: "40000000", paidOut: "0" });
  assert.deepEqual([first.after.sender.owed, first.after.requests, first.after.shop.rights, first.after.shop.download], [false, 0, 0, 402]);
  // The rest, a minute later on the lab's clock: paid, and paid out less the fee.
  assert.equal(second.at - first.at, 60_000);
  assert.deepEqual(second.after.ledger, { status: "Paid", expired: false, asked: "100000000", received: "100000000", paidOut: "100000000" });
  assert.equal(BigInt(second.net ?? 0) + BigInt(second.fee ?? 0), 100000000n);
  // Paid out is not shipped: the file opens only with the delivery after it.
  assert.deepEqual([second.after.shop.rights, second.after.shop.download, second.after.sender.owed], [0, 402, true]);
  assert.equal(deliveries(partial).length, 1);
  assert.deepEqual((partial.steps[partial.recovered] as Step).after.shop, { state: "fulfilled", rights: 1, received: 1, download: 200, review: null });
});

test("S02 paid for another amount than the order asks: the shop takes the event, holds it for a person and releases nothing", async () => {
  const mismatch = await runScenario("mismatch");
  // The shop's order asks ten; the invoice the event names asks five.
  assert.equal(mismatch.order.amount, "100000000");
  assert.equal((mismatch.steps[0] as Step).after.ledger.asked, "50000000");
  const [sent] = deliveries(mismatch);
  assert.ok(sent !== undefined && deliveries(mismatch).length === 1);
  // On the ledger the invoice is paid and paid out, and the event is genuine: the shop answers 2xx, so it is not sent for ever.
  assert.deepEqual([sent.after.ledger.status, sent.after.ledger.paidOut], ["Paid", "50000000"]);
  assert.deepEqual([sent.reached, sent.answer, sent.seen, sent.after.sender.owed], [true, 204, 204, false]);
  // And still nothing is released: a settlement alone opens no file.
  assert.deepEqual(sent.after.shop, { state: "needs_review", rights: 0, received: 1, download: 402, review: "other-amount" });
  assert.deepEqual(sent.after.disk, { orders: 1, shipped: 0 });
  // Read back by a new server, the order is still held.
  const kept = mismatch.steps[mismatch.recovered] as Step;
  assert.equal(kept.kind, "reload");
  assert.deepEqual(kept.after.shop, sent.after.shop);
});

test("S02 a payment after the invoice expired or was cancelled is not counted, and no event is ever owed", async () => {
  const expired = await runScenario("expired");
  const waited = expired.steps[1] as Step;
  assert.equal(waited.kind, "wait");
  // An hour and a minute on the lab's clock, which nobody waited for.
  assert.equal(waited.at, 3_660_000);
  assert.deepEqual(waited.after.ledger, { status: "Open", expired: true, asked: "100000000", received: "0", paidOut: "0" });

  const cancelled = await runScenario("cancelled");
  assert.equal((cancelled.steps[1] as Step).kind, "cancel");
  assert.equal((cancelled.steps[1] as Step).after.ledger.status, "Cancelled");

  for (const [scenario, reason] of [[expired, "invoice expired"], [cancelled, "invoice closed"]] as const) {
    const late = scenario.steps[2] as Step;
    assert.ok(late.kind === "payment", scenario.id);
    assert.deepEqual([late.amount, late.counted, late.reason, late.net, late.fee], ["100000000", false, reason, null, null], scenario.id);
    // The invoice is as it was before the payment, and nothing went to the shop.
    assert.deepEqual(late.after.ledger, (scenario.steps[1] as Step).after.ledger, scenario.id);
    assert.equal(deliveries(scenario).length, 0, scenario.id);
    for (const step of scenario.steps) {
      assert.deepEqual([step.after.sender.owed, step.after.requests, step.after.shop.rights, step.after.shop.download, step.after.disk.shipped], [false, 0, 0, 402, 0], scenario.id);
    }
    assert.equal(scenario.steps.length - 1, scenario.recovered, scenario.id);
  }
});

test("S02 in every scenario a right to the file follows a delivery the shop took, never the ledger alone", async () => {
  let paidAndLocked = 0;
  for (const id of SCENARIOS) {
    const scenario = await runScenario(id);
    scenario.steps.forEach((step, index) => {
      const where = `${id}, step ${index + 1}`;
      const { ledger, shop, disk } = step.after;
      // Released means: paid on the ledger, an event reached the server, and the disk holds a shipped order.
      if (shop.rights === 1) assert.deepEqual([ledger.status, step.after.reached > 0, disk.shipped, shop.download, shop.review], ["Paid", true, 1, 200, null], where);
      else assert.deepEqual([disk.shipped, shop.download], [0, 402], where);
      if (ledger.status === "Paid" && shop.rights === 0) paidAndLocked += 1;
      // The vault pays out exactly when the invoice is paid.
      assert.equal(ledger.paidOut !== "0", ledger.status === "Paid", where);
    });
  }
  // The other way round does not hold, and the recording shows it: paid out and paid, with the file still locked.
  assert.ok(paidAndLocked >= 8, `only ${paidAndLocked} steps are paid and locked`);
});

test("the shipped recording carries nothing private", () => {
  const text = readFileSync(SHIPPED, "utf8");
  // Not a key, a hash, an order's id, an address, a link, a header or a body.
  assert.doesNotMatch(text, /[0-9a-f]{32}/i);
  assert.doesNotMatch(text, /\b[GCSM][A-Z2-7]{55}\b/);
  assert.doesNotMatch(text, /https?:|\/shop-api\/|localhost|127\.0\.0\.1/);
  assert.doesNotMatch(text, /signature|secret|token|password|authorization|cookie|header|body|txHash|download"\s*:\s*"/i);
  // Every word in it is one the schema names.
  const allowed = new Set([
    "schema", "ledger", "clock", "scenarios", "id", "order", "product", "currency", "amount", "invoice", "open", "recovered", "steps",
    "kind", "at", "after", "shop", "state", "rights", "received", "download", "disk", "orders", "shipped", "sender", "owed", "failing",
    "failures", "nextTryAt", "requests", "reached", "net", "fee", "request", "try", "by", "fault", "answer", "seen", "who",
    "status", "expired", "asked", "paidOut", "review", "counted", "reason",
  ]);
  for (const [, key] of text.matchAll(/"([A-Za-z]+)":/g)) assert.ok(allowed.has(key as string), `an unexpected field: ${key}`);
});

test("A05 a recording that is damaged is refused whole, with the reason", () => {
  const good = () => shipped() as Record<string, any>;
  assert.doesNotThrow(() => parseTrace(good()));
  const damage: [RegExp, (trace: Record<string, any>) => void][] = [
    [/is not a waybill-recovery-trace\/2/, (trace) => (trace.schema = "waybill-recovery-trace/1")],
    [/claims a ledger/, (trace) => (trace.ledger = "testnet")],
    [/clock is not the lab's own/, (trace) => (trace.clock = "wall")],
    [/does not hold the normal scenario exactly once/, (trace) => (trace.scenarios = trace.scenarios.filter((one: any) => one.id !== "normal"))],
    [/does not hold the outage scenario exactly once/, (trace) => trace.scenarios.push(trace.scenarios[0])],
    [/a field this lab does not know: signature/, (trace) => (trace.scenarios[0].steps[2].signature = "t=1,v1=00")],
    [/a field this lab does not know: orderId/, (trace) => (trace.scenarios[0].order.orderId = "x")],
    [/lacks seen/, (trace) => delete trace.scenarios[0].steps[2].seen],
    [/rights to its file, and it can have one at most/, (trace) => (trace.scenarios[0].steps[5].after.shop.rights = 2)],
    [/counts of requests do not add up/, (trace) => (trace.scenarios[0].steps[5].after.requests = 2)],
    [/counts of requests do not add up/, (trace) => (trace.scenarios[0].steps[5].after.reached = 0)],
    [/is request 9 where 3 was due/, (trace) => (trace.scenarios[0].steps[5].request = 9)],
    [/answers exactly the requests that reach it/, (trace) => (trace.scenarios[0].steps[2].answer = 204)],
    [/of a kind this lab does not know/, (trace) => (trace.scenarios[0].steps[4].kind = "refund")],
    [/earlier than the step before it/, (trace) => (trace.scenarios[0].steps[2].at = 9000)],
    [/does not begin with the order/, (trace) => trace.scenarios[0].steps.shift()],
    [/open and recovered do not point into its steps/, (trace) => (trace.scenarios[0].recovered = 99)],
    [/something other than a repeat comes after the story's end/, (trace) => (trace.scenarios[0].recovered = 3)],
    [/download is neither 200 nor 402/, (trace) => (trace.scenarios[0].steps[0].after.shop.download = 500)],
    [/is not an amount/, (trace) => (trace.scenarios[0].order.amount = "10.5")],
    [/has no steps/, (trace) => (trace.scenarios[0].steps = [])],
    // What stage 3B added to a step: the invoice's own figures, why an order is held, and what became of a payment.
    [/does not hold the cancelled scenario exactly once/, (trace) => (trace.scenarios = trace.scenarios.filter((one: any) => one.id !== "cancelled"))],
    [/ledger status is not one of/, (trace) => (trace.scenarios[0].steps[1].after.ledger.status = "Settled")],
    [/ledger is not an object/, (trace) => (trace.scenarios[0].steps[1].after.ledger = "Paid")],
    [/expired is not yes or no/, (trace) => (trace.scenarios[0].steps[0].after.ledger.expired = "no")],
    [/paidOut is not an amount/, (trace) => (trace.scenarios[0].steps[1].after.ledger.paidOut = -1)],
    [/review is not one of/, (trace) => (trace.scenarios[0].steps[5].after.shop.review = "whim")],
    [/lacks review/, (trace) => delete trace.scenarios[0].steps[5].after.shop.review],
    [/a payment is counted, or has a reason why not/, (trace) => (trace.scenarios[0].steps[1].reason = "because")],
    [/a payment is counted, or has a reason why not/, (trace) => (trace.scenarios[0].steps[1].counted = false)],
    [/reason is not a reason/, (trace) => (trace.scenarios[0].steps[1].reason = "<b>")],
    [/a payout has a net and a fee/, (trace) => (trace.scenarios[0].steps[1].fee = null)],
    [/a field this lab does not know: txHash/, (trace) => (trace.scenarios[0].steps[1].txHash = "00")],
  ];
  for (const [reason, change] of damage) {
    const trace = good();
    change(trace);
    assert.throws(() => parseTrace(trace), reason);
  }
  for (const nothing of [null, undefined, "", [], 7]) assert.throws(() => parseTrace(nothing), /The recording is not an object/);
});
