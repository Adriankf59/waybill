// The outage on one press (`lib/outage-run.ts` and `components/outage-run.tsx`): what a run does next, that it does each
// thing once whatever happens in between, and that nothing but a press starts one.
//
// Most of it runs against a small shop and wallet made here, on a clock that moves only when a run waits. The last of the
// runs has the shop's real server and the real delivery engine behind it, over a vault made of fixtures.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Deliveries, HOOK_RETRY_MS } from "../../packages/reconciler/src/delivery.ts";
import type { PaidEvent } from "../../packages/reconciler/src/webhook.ts";
import { applyPaid, orderView, OUTAGE_REFUSALS, PRODUCTS, type Order, type Outage } from "../../packages/shop/src/orders.ts";
import { startShop } from "../../packages/shop/src/shop.ts";
import { SimLedger } from "../../packages/shop/src/sim.ts";
import type { Mark } from "../lib/order.ts";
import {
  canRun,
  clockFrom,
  endedByItself,
  isSlow,
  LOOK_MS,
  nextMove,
  NOTHING_YET,
  PRESS_MS,
  REFUSALS_SHOWN,
  RUN_STEPS,
  runOutage,
  stepsOf,
  type RunClock,
  type RunDeps,
  type RunFacts,
  type RunMove,
  type RunStep,
  type RunTimes,
} from "../lib/outage-run.ts";
import { asksForRun, loadOrder, orderPath, placeOrder, switchShop, type OrderView } from "../lib/shop.ts";
import { OwnWords, STRINGS } from "../lib/strings.ts";

// The cards are React components: this file has no JSX of its own, and theirs is compiled to `React.createElement` here.
(globalThis as { React?: unknown }).React = React;
type View = (props: Record<string, unknown>) => React.ReactNode;
const { RunOffer, RunPanel } = (await import(String("../components/outage-run.tsx"))) as Record<"RunOffer" | "RunPanel", View>;

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAYOUT = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const SITE = "https://shop.example";
const T0 = Date.UTC(2026, 11, 24);
const PRICE = PRODUCTS[0]?.prices.XLM ?? 0n;
const TX = "9e".repeat(32);

const at = (ms: number) => new Date(T0 + ms).toISOString();
const newOrder = (): Order => ({
  id: "0123456789abcdef0123456789abcdef",
  product: "icons",
  currency: "XLM",
  asset: XLM,
  amount: PRICE.toString(),
  invoice: "7",
  address: "WAT6N25U",
  details: "{}",
  openTx: "ab".repeat(32),
  createdAt: at(0),
  expiresAt: at(3_600_000),
  delivery: null,
  fulfilledAt: null,
});
const paidEvent: PaidEvent = {
  id: "4294967296-0",
  type: "invoice.paid",
  vault: VAULT,
  invoice: "7",
  asset: XLM,
  amount: PRICE.toString(),
  net: "99500000",
  fee: "500000",
  payout: PAYOUT,
  ledger: 1000,
  tx: "cd".repeat(32),
  paidAt: "2026-12-24T00:00:20Z",
};

/** The order as the shop answers it: `refused` are the seconds at which it turned a webhook away, `taken` the one at which it took it. */
function answer(outage: { on: boolean; refused: number[] } = { on: false, refused: [] }, taken: number | null = null): OrderView {
  const order = newOrder();
  if (taken !== null) assert.equal(applyPaid(order, VAULT, paidEvent, { at: at(taken * 1000), signature: "t=0,v1=00", body: JSON.stringify(paidEvent) }), "fulfilled");
  return orderView(order, VAULT, SITE, { outage: { on: outage.on, refused: outage.refused.map((second) => at(second * 1000)) } });
}
const facts = (order: OrderView | null, more: Partial<RunFacts> = {}): RunFacts => ({ ...NOTHING_YET, order, ...more });
const marksOf = (known: RunFacts, failed = false) => stepsOf(known, failed).map(({ mark }) => mark);

// --- what comes next -----------------------------------------------------------------------

test("what a run does next is read from where the order stands, and so is the mark of every step", () => {
  const sent = { payment: { tx: TX, fresh: true } };
  const D = "done";
  const cases: [string, RunFacts, RunMove["make"] | null, Mark[]][] = [
    ["nothing yet", NOTHING_YET, "order", ["now", "todo", "todo", "todo", "todo", "todo", "todo"]],
    ["an order", facts(answer()), "offline", [D, "now", "todo", "todo", "todo", "todo", "todo"]],
    ["the shop off for it", facts(answer({ on: true, refused: [] })), "fund", [D, D, "now", "todo", "todo", "todo", "todo"]],
    ["and the wallet filled", facts(answer({ on: true, refused: [] }), { purse: "filled" }), "pay", [D, D, D, "now", "todo", "todo", "todo"]],
    ["and paid", facts(answer({ on: true, refused: [] }), { purse: "filled", ...sent }), "look", [D, D, D, D, "now", "todo", "todo"]],
    ["turned away once", facts(answer({ on: true, refused: [30] }), sent), "look", [D, D, D, D, "now", "todo", "todo"]],
    ["turned away twice", facts(answer({ on: true, refused: [30, 36] }), sent), "back", [D, D, D, D, D, "now", "todo"]],
    ["brought back", facts(answer({ on: false, refused: [30, 36] }), sent), "look", [D, D, D, D, D, D, "now"]],
    ["shipped", facts(answer({ on: false, refused: [30, 36] }, 48), sent), null, [D, D, D, D, D, D, D]],

    // What a page knows after a reload is the order alone. A webhook that was turned away says that it is paid.
    ["reloaded after the first refusal", facts(answer({ on: true, refused: [30] })), "look", [D, D, D, D, "now", "todo", "todo"]],
    ["reloaded once the shop is back", facts(answer({ on: false, refused: [30, 36] })), "look", [D, D, D, D, D, D, "now"]],
    // Back by itself after the third, or brought back by hand after the first: either way it is back, and is not brought back again.
    ["back by itself", facts(answer({ on: false, refused: [30, 36, 48] }), sent), "look", [D, D, D, D, D, D, "now"]],
    ["brought back by hand", facts(answer({ on: false, refused: [30] }), sent), "look", [D, D, D, D, D, D, "now"]],
    // Paid by hand with the shop up: there is no outage left to show, and the shop is not switched off for nothing.
    ["paid with the shop up", facts(answer(), { payment: { tx: null, fresh: false } }), "look", [D, "ended", D, D, "ended", "ended", "now"]],
    ["and shipped", facts(answer({ on: false, refused: [] }, 40)), null, [D, "ended", D, D, "ended", "ended", D]],
  ];
  for (const [what, known, move, marks] of cases) {
    assert.equal(nextMove(known)?.make ?? null, move, what);
    assert.deepEqual(marksOf(known), marks, what);
    // Failed or not, the same steps are through; the one the run stands at is the one that did not go through.
    assert.deepEqual(marksOf(known, true), marks.map((mark) => (mark === "now" ? "fail" : mark)), what);
    // A run that has something left to do stands at exactly one step.
    assert.equal(marks.filter((mark) => mark === "now").length, move === null ? 0 : 1, what);
  }
  assert.deepEqual(stepsOf(NOTHING_YET).map(({ key }) => key), RUN_STEPS);

  // An order held for a person does not change by waiting.
  const held = { ...answer({ on: false, refused: [30] }), review: { reason: "other-amount", at: at(36_000) } } as OrderView;
  assert.equal(nextMove(facts(held)), null);

  // Two refusals are shown: fewer than the shop's own limit, or it would come back by itself before a run could bring it back.
  assert.deepEqual([REFUSALS_SHOWN, REFUSALS_SHOWN < OUTAGE_REFUSALS], [2, true]);
  // The shop's limit ended an outage only when it was reached: brought back earlier, somebody did it.
  assert.deepEqual([[true, 0], [false, 0], [false, 2], [true, 2], [false, 3]].map(([on, count]) => endedByItself(answer({ on: on as boolean, refused: [30, 36, 48].slice(0, count as number) }))), [false, false, false, false, true]);
  // A run pays in XLM, and has nothing to show of an order that shipped with the shop up all along.
  assert.deepEqual([canRun(answer()), canRun({ ...answer(), currency: "USDC" }), canRun(answer(undefined, 40)), canRun(answer({ on: false, refused: [30] }, 40))], [true, false, false, true]);
});

// --- a shop, a sender and a wallet to run against ------------------------------------------

type Asked = "order" | "off" | "on" | "fill" | "pay" | "look";

/**
 * A shop, the sender behind it and a demo wallet. Time passes while a request is on its way and while a run waits. The
 * sender tells the shop of a payment ten seconds after it, and again 5, 10 and 20 seconds after each refusal; the shop
 * turns three away at most, as the real one does (the test below that runs against the real one holds this to it).
 */
function world({ lookTakes = LOOK_MS }: { lookTakes?: number } = {}) {
  const asked: Asked[] = [];
  let now = 0;
  let order: Order | null = null;
  let outage: Outage | undefined;
  let nextTry: number | null = null;
  const made = { orders: 0, payments: 0 };
  /** What fails, once, the next time it is asked for, and what it fails with: the RPC client throws plain objects too. */
  const broken = new Map<Asked, unknown>();
  /** Called as each request goes out, before it is answered. */
  const onAsk: { call: ((what: Asked) => void) | null } = { call: null };

  const pass = (ms: number) => {
    now += ms;
    while (order !== null && nextTry !== null && nextTry <= now) {
      if (outage?.on === true) {
        outage.refused.push(at(nextTry));
        if (outage.refused.length >= OUTAGE_REFUSALS) outage.on = false;
        nextTry += HOOK_RETRY_MS * 2 ** (outage.refused.length - 1);
      } else {
        applyPaid(order, VAULT, paidEvent, { at: at(nextTry), signature: "t=0,v1=00", body: JSON.stringify(paidEvent) });
        nextTry = null;
      }
    }
  };
  const ask = (what: Asked, ms: number) => {
    asked.push(what);
    onAsk.call?.(what);
    pass(ms);
    if (!broken.has(what)) return;
    const error = broken.get(what);
    broken.delete(what);
    throw error;
  };
  const view = () => orderView(order as Order, VAULT, SITE, { outage });

  const deps: RunDeps = {
    shop: {
      place: async () => {
        ask("order", 8000);
        made.orders += 1;
        order = newOrder();
        return view();
      },
      load: async () => {
        ask("look", 100);
        return view();
      },
      switchShop: async (_id, offline) => {
        ask(offline ? "off" : "on", 200);
        outage = { on: offline, refused: outage?.refused ?? [] };
        return view();
      },
    },
    wallet: {
      fill: async () => {
        ask("fill", 3000);
        return "filled";
      },
      // What was paid is found and not paid again, as `payInvoice` does it. So the count of payments cannot tell whether a run asks for one too many: `asked` does.
      pay: async () => {
        ask("pay", 5000);
        if (made.payments > 0) return { tx: TX, fresh: false };
        made.payments += 1;
        nextTry = now + 10_000;
        return { tx: TX, fresh: true };
      },
    },
    now: () => now,
    pause: async (ms) => pass((ms * lookTakes) / LOOK_MS),
  };
  return { deps, asked, made, broken, onAsk, view, seconds: () => now / 1000 };
}

/** Runs from `from` to the end, and keeps everything the run told on the way. Its seconds are counted on `clock`, or on a new one. */
async function play(on: ReturnType<typeof world>, from: RunFacts = NOTHING_YET, controller = new AbortController(), clock?: RunClock) {
  const told: { facts: RunFacts; times: RunTimes }[] = [];
  const end = await runOutage(from, on.deps, controller.signal, (known, times) => told.push({ facts: known, times }), clock);
  return { end, told, facts: told.at(-1)?.facts ?? from, times: told.at(-1)?.times ?? {} };
}
const without = (asked: Asked[], what: Asked) => asked.filter((one) => one !== what);
const count = (asked: Asked[], what: Asked) => asked.filter((one) => one === what).length;
const once: Asked[] = ["order", "off", "fill", "pay", "on"];

// --- the run -------------------------------------------------------------------------------

test("a run opens one order, takes the shop offline for it, pays it once, brings the shop back after two refusals and sees it ship", async () => {
  const on = world();
  const run = await play(on);
  assert.deepEqual(run.end, { state: "done" });
  assert.deepEqual(without(on.asked, "look"), once);
  assert.deepEqual(on.made, { orders: 1, payments: 1 });
  assert.deepEqual([run.facts.order?.entitlements, run.facts.order?.outage.refused.length, run.facts.payment, run.facts.purse], [1, 2, { tx: TX, fresh: true }, "filled"]);
  assert.deepEqual(marksOf(run.facts), RUN_STEPS.map(() => "done"));

  // Every step was seen under way and then through, in the order they are listed.
  const seen = [NOTHING_YET, ...run.told.map((one) => one.facts)].map((known) => stepsOf(known).find(({ mark }) => mark === "now")?.key ?? null);
  assert.deepEqual([...new Set(seen)], [...RUN_STEPS, null]);
  // Each refusal was told as it came: one, then two, before the shop was brought back.
  const refusals = run.told.map(({ facts: known }) => `${known.order?.outage.refused.length} ${known.order?.outage.on ? "off" : "on"}`);
  assert.deepEqual([...new Set(refusals)], ["0 on", "0 off", "1 off", "2 off", "2 on"]);

  // The seconds are the clock's: 8 for the order, a beat and the switch, the faucet, the payment, ten to the first try and
  // five to the second, a beat and the switch again, and ten to the try that is taken. A step's second stays as it is.
  const { order, offline, fund, pay, unheard, back, release } = run.times as Record<RunStep, number>;
  assert.deepEqual([order, offline, fund, pay], [8, 9, 12, 17]);
  assert.ok(unheard >= 32 && unheard <= 34 && back >= unheard + 1 && back <= unheard + 2 && release >= 42 && release <= 44, JSON.stringify(run.times));
  // The beat before it presses is shorter than the sender's wait, so the shop is back well before the next try.
  assert.ok(LOOK_MS + PRESS_MS < HOOK_RETRY_MS);
  for (const { times } of run.told) for (const [step, second] of Object.entries(times)) assert.equal(second, run.times[step as RunStep], step);
  assert.equal(Math.floor(on.seconds()), release);
});

test("an outage that ends by itself is not ended again: a run that looks too rarely finds the shop back, or the order shipped", async () => {
  // A tab in the background is given one tick in a while. The third refusal has ended the outage by then.
  const rarely = world({ lookTakes: 30_000 });
  const run = await play(rarely);
  assert.deepEqual([run.end, without(rarely.asked, "look")], [{ state: "done" }, ["order", "off", "fill", "pay"]]);
  assert.deepEqual([run.facts.order?.outage.refused.length, run.facts.order?.entitlements, rarely.made.payments], [OUTAGE_REFUSALS, 1, 1]);
  // It was seen to be back before the order shipped, and is marked so.
  assert.ok(run.told.some(({ facts: known }) => known.order?.outage.on === false && known.order.outage.refused.length === 3 && marksOf(known).join() === "done,done,done,done,done,done,now"));

  // One that comes back later still finds everything done, and has nothing left to ask.
  const later = world({ lookTakes: 120_000 });
  const late = await play(later);
  assert.deepEqual([late.end, later.asked, marksOf(late.facts)], [{ state: "done" }, ["order", "off", "fill", "pay", "look"], RUN_STEPS.map(() => "done")]);
});

test("a payment that fails ends the run at that step, sends nothing more, and going on pays once", async () => {
  const on = world();
  on.broken.set("pay", { code: -32000, message: "the network is not taking transactions" });
  const failed = await play(on);
  assert.deepEqual(failed.end, { state: "failed", why: "the network is not taking transactions (code -32000)" });
  assert.deepEqual([on.asked, on.made.payments], [["order", "off", "fill", "pay"], 0]);
  assert.deepEqual(marksOf(failed.facts, true), ["done", "done", "done", "fail", "todo", "todo", "todo"]);
  assert.deepEqual([failed.facts.payment, failed.facts.order?.outage.on], [null, true], "nothing was paid, and the shop is as the run left it");

  // Going on opens the wallet again and pays the same order. The clock is a new run's, and only what is done in it has a time.
  const again = await play(on, { ...failed.facts, purse: null });
  assert.deepEqual([again.end, without(on.asked, "look")], [{ state: "done" }, ["order", "off", "fill", "pay", "fill", "pay", "on"]]);
  assert.deepEqual(on.made, { orders: 1, payments: 1 });
  assert.deepEqual(Object.keys(again.times), ["fund", "pay", "unheard", "back", "release"]);
});

test("a run that goes on with its order goes on with its clock: what it took in all is counted from the first press, and after a reload it does not claim to know", async () => {
  const on = world();
  const idle = { ...none, facts: NOTHING_YET };
  // The first press: a clock that begins before there is an order.
  const first = clockFrom(NOTHING_YET, idle, on.deps.now());
  assert.deepEqual(first, { began: 0, times: {}, pressed: 0, whole: true });
  on.broken.set("pay", new Error("the network is not taking transactions"));
  const failed = await play(on, NOTHING_YET, new AbortController(), first);
  assert.deepEqual([failed.end.state, on.seconds()], ["failed", 17.7]);

  // A minute and a half later the visitor lets it go on. The steps that were through keep their seconds, and the pause counts: the order took that long.
  await on.deps.pause(90_000, new AbortController().signal);
  const from = { ...failed.facts, purse: null };
  const clock = clockFrom(from, { ...first, times: failed.times, facts: failed.facts }, on.deps.now());
  assert.deepEqual(clock, { began: 0, times: { order: 8, offline: 9, fund: 12 }, pressed: 107, whole: true });
  const again = await play(on, from, new AbortController(), clock);
  assert.deepEqual([again.end, on.made], [{ state: "done" }, { orders: 1, payments: 1 }]);
  assert.deepEqual([again.times.order, again.times.offline, again.times.fund], [8, 9, 12]);
  assert.ok((again.times.pay ?? 0) >= 110 && (again.times.pay ?? 0) <= 120, JSON.stringify(again.times));
  assert.equal(again.times.release, Math.floor(on.seconds()), "every second since the first press");
  // It has not waited for the sender while it stood still, so it is not slow the moment it goes on.
  const waiting = facts(answer({ on: true, refused: [30] }), { payment: { tx: TX, fresh: true } });
  assert.deepEqual([isSlow(waiting, clock, 108), isSlow(waiting, clock, 107 + 45), isSlow(waiting, clock, 107 + 46)], [false, false, true]);

  // After a reload nobody knows when the order was begun: a new clock, which says that it is not of the whole. The same for another order's run.
  const reloaded: RunClock = { began: 5000, times: {}, pressed: 0, whole: false };
  assert.deepEqual(clockFrom(facts(on.view()), idle, 5000), reloaded);
  assert.deepEqual(clockFrom(facts(on.view()), { ...clock, facts: facts({ ...answer(), id: "f".repeat(32) }) }, 5000), reloaded);
  // Stopped and set going once more on that page, it still is not of the whole. And a new order is a new clock, whatever ran before it.
  assert.equal(clockFrom(facts(on.view()), { ...reloaded, facts: facts(on.view()) }, 9000).whole, false);
  assert.deepEqual(clockFrom(NOTHING_YET, { ...clock, facts: again.facts }, 9000), { began: 9000, times: {}, pressed: 0, whole: true });
  // The page hands a run the clock of the one before it.
  assert.match(readFileSync("web/components/outage-run.tsx", "utf8"), /const clock = clockFrom\(from, run, performance\.now\(\)\);\s+setRun\(\{ \.\.\.NO_RUN, \.\.\.clock, state: "going", facts: from \}\);/);
});

test("with friendbot down nothing is paid and the order stays open; a shop that takes no order leaves nothing behind", async () => {
  const on = world();
  on.broken.set("fill", new Error("Friendbot refused GAAA: HTTP 503"));
  const failed = await play(on);
  assert.deepEqual(failed.end, { state: "failed", why: "Friendbot refused GAAA: HTTP 503" });
  assert.deepEqual([on.asked, on.made], [["order", "off", "fill"], { orders: 1, payments: 0 }]);
  assert.deepEqual(marksOf(failed.facts, true), ["done", "done", "fail", "todo", "todo", "todo", "todo"]);
  const again = await play(on, { ...failed.facts, purse: null });
  assert.deepEqual([again.end, on.made], [{ state: "done" }, { orders: 1, payments: 1 }]);

  // The switch can be refused too: too many outages in an hour. The order is there to be paid by hand.
  const busy = world();
  busy.broken.set("off", new Error("The shop was taken offline too often in the last hour; try again later"));
  const refused = await play(busy);
  assert.deepEqual([refused.end.state, busy.asked, marksOf(refused.facts, true)[1], refused.facts.order?.state], ["failed", ["order", "off"], "fail", "pending"]);

  // With no order there is nothing to go on from but the start.
  const closed = world();
  closed.broken.set("order", new Error("Too many orders; wait a little and try again"));
  const none = await play(closed);
  assert.deepEqual([none.end.state, none.facts.order, closed.asked, closed.made.orders], ["failed", null, ["order"], 0]);
});

test("a run that is stopped makes no further request, whichever it was at, and what was under way is still known", async () => {
  const whole = world();
  await play(whole);
  const length = whole.asked.length;
  assert.ok(length > 20);
  for (let stopAt = 1; stopAt <= length; stopAt++) {
    const on = world();
    const controller = new AbortController();
    on.onAsk.call = () => {
      if (on.asked.length === stopAt) controller.abort();
    };
    const stopped = await play(on, NOTHING_YET, controller);
    const last = on.asked[stopAt - 1] as Asked;
    const where = `stopped at request ${stopAt}, ${last}`;
    // The very last look can find the order shipped: then there is nothing left to stop.
    assert.equal(stopped.end.state, stopAt === length ? "done" : "stopped", where);
    assert.equal(on.asked.length, stopAt, where);
    // The answer to that request is kept: the order that was opened, the payment that was sent.
    if (last === "order") assert.equal(stopped.facts.order?.id, newOrder().id, where);
    if (last === "pay") assert.deepEqual([stopped.facts.payment, on.made.payments], [{ tx: TX, fresh: true }, 1], where);

    // The run can go on from there, and does nothing twice.
    on.onAsk.call = null;
    const again = await play(on, { ...stopped.facts, purse: null });
    assert.deepEqual([again.end, on.made], [{ state: "done" }, { orders: 1, payments: 1 }], where);
    // Asked for once each, the payment too: the page knows of the one that was sent, and does not ask the wallet for another.
    assert.deepEqual([count(on.asked, "order"), count(on.asked, "off"), count(on.asked, "pay"), count(on.asked, "on")], [1, 1, 1, 1], where);
  }

  // Stopped while it waits, it neither presses the switch it was about to press nor looks again.
  const waits: [number, Asked[]][] = [
    [1, ["order"]],
    [2, ["order", "off", "fill", "pay"]],
  ];
  for (const [wait, asked] of waits) {
    const waiting = world();
    const controller = new AbortController();
    let count = 0;
    const deps: RunDeps = {
      ...waiting.deps,
      pause: async (ms, signal) => {
        if ((count += 1) === wait) controller.abort();
        await waiting.deps.pause(ms, signal);
      },
    };
    assert.deepEqual(await runOutage(NOTHING_YET, deps, controller.signal, () => undefined), { state: "stopped" });
    assert.deepEqual(waiting.asked, asked);
  }

  // Stopped before the wallet has signed: the wallet says no, nothing is sent, and that is a stop and not a failure.
  const unsigned = world();
  const early = new AbortController();
  unsigned.onAsk.call = (what) => {
    if (what === "pay") early.abort();
  };
  unsigned.broken.set("pay", new Error("Declined in the wallet"));
  const quiet = await play(unsigned, NOTHING_YET, early);
  assert.deepEqual([quiet.end, quiet.facts.payment, unsigned.made.payments], [{ state: "stopped" }, null, 0]);
});

test("a page reloaded at any moment goes on from the order's own state: one order, one payment, one outage", async () => {
  const whole = world();
  await play(whole);
  for (let reloadAt = 1; reloadAt <= whole.asked.length; reloadAt++) {
    const on = world();
    const controller = new AbortController();
    on.onAsk.call = () => {
      if (on.asked.length === reloadAt) controller.abort();
    };
    await play(on, NOTHING_YET, controller);
    on.onAsk.call = null;
    const where = `reloaded at request ${reloadAt}, ${on.asked[reloadAt - 1]}`;
    // All that a new page has is the link, and what the shop says of that order. The payment is not in it until it was turned away.
    const told = on.view();
    const unseen = on.made.payments === 1 && told.outage.refused.length === 0 && told.fulfilledAt === null;
    const again = await play(on, facts(told));
    assert.deepEqual([again.end, on.made], [{ state: "done" }, { orders: 1, payments: 1 }], where);
    // While nothing tells the page of the payment, it asks the wallet once more, which finds the one that was made. Told of it by a refusal, it does not ask.
    assert.deepEqual([count(on.asked, "order"), count(on.asked, "off"), count(on.asked, "pay"), count(on.asked, "on")], [1, 1, unseen ? 2 : 1, 1], where);
    if (unseen) assert.deepEqual(again.facts.payment, { tx: TX, fresh: false }, where);
    assert.deepEqual(marksOf(again.facts), RUN_STEPS.map(() => "done"), where);
    // A payment found from before the reload is not called one of just now, so nobody counts seconds from it.
    if (again.facts.payment !== null && reloadAt > whole.asked.indexOf("pay")) assert.equal(again.facts.payment.fresh, false, where);
  }
});

test("a look the shop does not answer is no failure: the run says so and asks again", async () => {
  const on = world();
  on.onAsk.call = (what) => {
    if (what === "look" && on.asked.filter((one) => one === "look").length <= 3) on.broken.set("look", new Error("fetch failed"));
  };
  const run = await play(on);
  assert.deepEqual([run.end, on.made], [{ state: "done" }, { orders: 1, payments: 1 }]);
  const silent = run.told.map(({ facts: known }) => known.silent);
  assert.deepEqual([silent.filter(Boolean).length, silent.at(-1)], [3, false]);
  assert.ok(run.told.every(({ facts: known }) => known.order !== null), "what was known of the order stays");
  // The same for an order the shop says it does not know: it is not taken for shipped, and nothing else is asked.
  const lost = world();
  const controller = new AbortController();
  let looks = 0;
  const deps: RunDeps = { ...lost.deps, shop: { ...lost.deps.shop, load: async () => ((looks += 1) === 3 ? (controller.abort(), null) : null) } };
  assert.deepEqual(await runOutage(NOTHING_YET, deps, controller.signal, () => undefined), { state: "stopped" });
  assert.equal(looks, 3);
});

test("a run is called slow only while it waits for the sender, and only when that has taken far longer than it does", () => {
  const waiting = facts(answer({ on: true, refused: [30] }), { payment: { tx: TX, fresh: true } });
  const times = { order: 8, offline: 9, fund: 12, pay: 17 };
  // It is counted from the last step that is through, not from the start.
  assert.deepEqual([isSlow(waiting, { times, pressed: 0 }, 62), isSlow(waiting, { times, pressed: 0 }, 63)], [false, true]);
  // An order that is opened slowly, or a payment that is, has nothing to do with the sender.
  for (const other of [NOTHING_YET, facts(answer()), facts(answer({ on: true, refused: [] }), { purse: "held" })]) assert.equal(isSlow(other, { times: {}, pressed: 0 }, 300), false);
});

// --- against the shop's real server --------------------------------------------------------

/** The real shop server and the real delivery engine, over a vault made of fixtures, on a clock this test moves. */
async function realShop(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "waybill-run-"));
  const clock = { now: T0 };
  const ledger = new SimLedger(VAULT, () => clock.now);
  const secret = "a".repeat(64);
  const plain = globalThis.fetch;
  const open = () =>
    startShop({
      port: 0,
      stateDir: dir,
      keys: { vault: VAULT, invoicerSecret: Keypair.random().secret(), webhookSecret: secret, webhookUrl: "http://127.0.0.1/" },
      site: SITE,
      issue: async (invoice) => ledger.issue(invoice),
      now: () => clock.now,
      log: () => undefined,
    });
  // A free port can be one that `fetch` refuses to call. Then another is taken.
  let shop = await open();
  while (!(await plain(`http://127.0.0.1:${shop.port}/shop-api/catalog`).then((response) => response.ok, () => false))) {
    await shop.stop();
    shop = await open();
  }
  const url = `http://127.0.0.1:${shop.port}`;
  const asked: string[] = [];
  // The page calls the shop on its own origin. In here that is the server above, and every call is written down.
  globalThis.fetch = async (input, init) => {
    asked.push(`${init?.method ?? "GET"} ${String(input).replace(/[0-9a-f]{32}/, "<id>")}${typeof init?.body === "string" ? ` ${init.body}` : ""}`);
    return plain(`${url}${String(input)}`, init);
  };
  t.after(async () => {
    globalThis.fetch = plain;
    await shop.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const hooks = { [VAULT]: { url: `${url}/shop-api/webhook`, secret, after: `${(999n << 32n).toString()}-0` } };
  const engine = new Deliveries(hooks, {
    ownEvents: async (_id, fromLedger) => ledger.scan(fromLedger),
    invoice: async (_id, invoiceId) => ledger.read(invoiceId),
    post: async (to, headers, body) => (await plain(to, { method: "POST", headers, body })).status,
    recorded: () => null,
    now: () => clock.now,
    save: () => undefined,
    log: () => undefined,
  });
  return { clock, ledger, engine, asked, status: async (path: string) => (await plain(`${url}${path}`)).status };
}

test("against the shop's real server and the real sender a run makes the requests the page's buttons make, and the order ships once", async (t) => {
  const real = await realShop(t);
  let paid = 0;
  const deps: RunDeps = {
    shop: { place: () => placeOrder("icons", "XLM"), load: loadOrder, switchShop },
    wallet: {
      fill: async () => "held",
      pay: async (order) => {
        paid += 1;
        assert.deepEqual(real.ledger.pay(BigInt(order.invoice), BigInt(order.amount)), { status: "Paid" });
        await real.engine.deliver(VAULT, true);
        return { tx: TX, fresh: true };
      },
    },
    now: () => real.clock.now,
    // The service looks at the vault again and again; the sender's own waits say when it tries.
    pause: async (ms) => {
      real.clock.now += ms;
      await real.engine.deliver(VAULT, false);
    },
  };
  const told: RunFacts[] = [];
  const end = await runOutage(NOTHING_YET, deps, new AbortController().signal, (known) => told.push(known));
  assert.deepEqual([end, paid], [{ state: "done" }, 1]);
  const order = told.at(-1)?.order as OrderView;
  assert.deepEqual([order.state, order.entitlements, order.attempts, order.outage], ["fulfilled", 1, 3, { on: false, refused: [at(1500), at(6500)], most: 3 }]);
  // Five seconds between the refusals and ten to the try that was taken, which the first look past them finds: the
  // sender's own waits, whoever holds the switch.
  assert.equal(order.delivery?.receivedAt, at(17_000));
  assert.equal(await real.status(`/shop-api/orders/${order.id}/download`), 200);

  // Those are the storefront's and the order page's own requests, and there is no other.
  assert.deepEqual(real.asked.filter((one) => !one.startsWith("GET")), [
    'POST /shop-api/orders {"product":"icons","currency":"XLM"}',
    'POST /shop-api/orders/<id>/outage {"on":true}',
    'POST /shop-api/orders/<id>/outage {"on":false}',
  ]);
  assert.deepEqual([...new Set(real.asked.filter((one) => one.startsWith("GET")))], ["GET /shop-api/orders/<id>"]);
});

// --- the page ------------------------------------------------------------------------------

const en = (key: string) => STRINGS.en[key] as string;
const draw = (view: View, props: Record<string, unknown>) =>
  renderToStaticMarkup(React.createElement(view, props)).replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
const none = { state: "none", facts: NOTHING_YET, began: 0, times: {}, pressed: 0, whole: true, why: "", endedAt: null };
const buttonsOf = (markup: string) => [...markup.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(([, label]) => label);
const stepsIn = (markup: string) => [...markup.matchAll(/<li data-p="(\w+)"><span>([^<]*?) <i class="run__mark">\(([^<]*)\)<\/i><\/span>/g)].map(([, mark, , word]) => [mark, word]);

test("the storefront has one button for a run; a link that asks for it shows the steps beside the button, and still waits for the press", () => {
  const offer = (more: Record<string, unknown> = {}) => draw(RunOffer, { run: none, amount: "10.00", open: false, disabled: false, onStart: () => undefined, onStop: () => undefined, ...more });
  const plain = offer();
  assert.deepEqual(buttonsOf(plain), [en("run.start")]);
  assert.ok(plain.includes("pays 10.00 test XLM") && plain.includes("none of your funds") && !plain.includes("<ol"));
  const asked = offer({ open: true });
  assert.deepEqual(buttonsOf(asked), [en("run.start")]);
  assert.deepEqual(stepsIn(asked).map(([mark]) => mark), ["now", "todo", "todo", "todo", "todo", "todo", "todo"]);
  assert.equal(stepsIn(asked)[0]?.[1], "next", "the first step is the next one, and not under way");
  assert.doesNotMatch(asked, /role="timer"|spinner/, "nothing is going");
  assert.match(offer({ disabled: true }), /<button type="button" class="btn btn--blue" disabled="">/);

  // Started, it is opening the order: a clock, a way to stop, and no second button to press.
  const going = offer({ run: { ...none, state: "going" } });
  assert.deepEqual(buttonsOf(going), [en("run.stop")]);
  assert.ok(going.includes(en("shop.opening")) && /role="timer"/.test(going) && going.includes("<ol"));
  // The shop took no order: its reason, and the button again.
  const failed = offer({ run: { ...none, state: "failed", why: "Too many orders; wait a little and try again" } });
  assert.ok(failed.includes(en("shop.openFailed")) && failed.includes("Too many orders"));
  assert.deepEqual(buttonsOf(failed), [en("run.start")]);
  // Its order opened, the run is drawn here until that order's page has come: no button to start another for the blink in between.
  const leaving = offer({ run: { ...none, state: "going", facts: facts(answer()), times: { order: 6 } } });
  assert.deepEqual([buttonsOf(leaving), stepsIn(leaving).map(([mark]) => mark).slice(0, 2)], [[en("run.stop")], ["done", "now"]]);
  // Back from that page there is a button for a new one, and nothing of the old: not its steps, and not what became of it.
  for (const state of ["stopping", "stopped", "failed", "done"]) {
    const back = offer({ run: { ...none, state, facts: facts(answer()), why: "of the other order" } });
    assert.deepEqual([buttonsOf(back), back.includes("<ol"), back.includes("of the other order")], [[en("run.start")], false, false], state);
  }
});

test("an order's page shows the run's steps with their state in words, the seconds and the links, and one way to stop or to go on", () => {
  const paidFacts = facts(answer({ on: true, refused: [30] }), { purse: "filled", payment: { tx: TX, fresh: true } });
  const panel = (more: Record<string, unknown> = {}) =>
    draw(RunPanel, { run: null, facts: paidFacts, notes: { pay: React.createElement("a", { href: `https://explorer.example/tx/${TX}` }, "tx") }, disabled: false, onStop: () => undefined, onGoOn: () => undefined, children: "the outage card", ...more });
  const going = panel({ run: { ...none, state: "going", facts: paidFacts, times: { order: 8, offline: 8, fund: 11, pay: 16 }, began: performance.now() - 31_500 } });
  assert.deepEqual(stepsIn(going), [
    ["done", "done"],
    ["done", "done"],
    ["done", "done"],
    ["done", "done"],
    ["now", "under way"],
    ["todo", "to come"],
    ["todo", "to come"],
  ]);
  assert.match(going, /<p class="run__clock mono" role="timer">31 s<\/p>/);
  assert.deepEqual([...going.matchAll(/<b class="run__at mono">(\d+) s<\/b>/g)].map(([, second]) => second), ["8", "8", "11", "16"]);
  assert.ok(going.includes(`<small><a href="https://explorer.example/tx/${TX}">tx</a></small>`) && going.includes("the outage card"));
  assert.deepEqual(buttonsOf(going), [en("run.stop")]);
  assert.ok(!going.includes(en("run.slow")));
  // A minute at one step: the page says what it may be waiting for.
  assert.ok(panel({ run: { ...none, state: "going", facts: paidFacts, times: { pay: 16 }, began: performance.now() - 80_000 } }).includes(en("run.slow")));

  // Pressed to stop, with something still on its way: said so, and nothing to press.
  const stopping = panel({ run: { ...none, state: "stopping", facts: paidFacts } });
  assert.ok(stopping.includes(en("run.stopping")) && stopping.includes(en("run.stopping.fine")));
  assert.deepEqual(buttonsOf(stopping), []);
  // Stopped, failed, or reloaded: the steps stand where the order does, and the run goes on by a press.
  for (const run of [null, { ...none, state: "stopped", facts: paidFacts, endedAt: 40_000 }]) {
    const still = panel({ run });
    assert.ok(still.includes(en("run.stopped")) && still.includes(en("run.stopped.fine")), "by hand, or by the run");
    assert.deepEqual([buttonsOf(still), stepsIn(still)[4]], [[en("run.continue")], ["now", "next"]]);
    assert.equal(/role="timer">40 s</.test(still), run !== null, "a run that ended keeps its seconds, and one that never was has none");
  }
  // While the visitor approves a payment by hand it is on no ledger yet, and one that was sent and not heard of since may not be: a run that went on then would make another.
  assert.match(panel({ disabled: true }), /<button type="button" class="btn btn--blue btn--small" disabled="">/);
  assert.match(readFileSync("web/components/shop.tsx", "utf8"), /disabled=\{flow\.phase === "confirm" \|\| flow\.phase === "sending" \|\| flow\.phase === "unknown"\}/);
  const open = facts(answer({ on: true, refused: [] }), { purse: "held" });
  const failed = panel({ facts: open, run: { ...none, state: "failed", facts: open, why: "Transaction was not accepted", endedAt: 15_000 } });
  assert.ok(failed.includes(en("run.failed")) && failed.includes("Transaction was not accepted") && failed.includes(en("run.stopped.fine")));
  assert.deepEqual([buttonsOf(failed), stepsIn(failed)[3]], [[en("run.continue")], ["fail", "did not go through"]]);
  // Through: every step done, the time it took in all, and nothing left to press.
  const shipped = facts(answer({ on: false, refused: [30, 36] }, 48), { payment: { tx: TX, fresh: true } });
  const through = { ...none, state: "done", facts: shipped, times: { release: 49 }, endedAt: 49_900 };
  const done = panel({ facts: shipped, run: through });
  assert.deepEqual([buttonsOf(done), new Set(stepsIn(done).map(([mark]) => mark))], [[], new Set(["done"])]);
  assert.match(done, /role="timer">49 s in all</);
  // A run that went on after a reload has not seen the whole of it, and says what its seconds are of.
  assert.match(panel({ facts: shipped, run: { ...through, whole: false } }), /role="timer">49 s since it went on</);
});

test("why a step did not go through is said in the page's language when the app says it, and quoted when the shop, the wallet or the network does", async () => {
  const on = world();
  on.broken.set("pay", new OwnWords("pay.why.expired"));
  const { end, facts: stood } = await play(on);
  assert.deepEqual(end, { state: "failed", why: "pay.why.expired" });

  const english = STRINGS.en;
  for (const lang of ["en", "id"] as const) {
    // Outside a browser the page's language is English, so for Indonesian that catalogue takes its place while the cards are drawn.
    STRINGS.en = STRINGS[lang];
    try {
      for (const [why, said] of [["pay.why.expired", STRINGS[lang]["pay.why.expired"]], ["Friendbot refused GAAA: HTTP 503", "Friendbot refused GAAA: HTTP 503"]]) {
        const [panel, offer] = [
          draw(RunPanel, { run: { ...none, state: "failed", facts: stood, why }, facts: stood, notes: {}, disabled: false, onStop: () => undefined, onGoOn: () => undefined, children: "" }),
          draw(RunOffer, { run: { ...none, state: "failed", why }, amount: "10.00", open: false, disabled: false, onStart: () => undefined, onStop: () => undefined }),
        ];
        assert.ok(panel.includes(`<b>${en("run.failed")}</b><small>${said}</small>`), panel);
        assert.ok(offer.includes(`<b>${en("shop.openFailed")}</b><small>${said}</small>`), offer);
      }
    } finally {
      STRINGS.en = english;
    }
  }
});

test("a run's button goes when it is pressed, and the keyboard's focus goes to the card's heading and not back to the top of the page", () => {
  // The heading of either card can be given the focus and is no stop of its own on the way through the page.
  const offer = draw(RunOffer, { run: none, amount: "10.00", open: false, disabled: false, onStart: () => undefined, onStop: () => undefined });
  const panel = draw(RunPanel, { run: null, facts: facts(answer()), notes: {}, disabled: false, onStop: () => undefined, onGoOn: () => undefined, children: "the outage card" });
  for (const card of [offer, panel]) assert.equal(card.match(/<h2 id="run-title" tabindex="-1">/g)?.length, 1);

  // Played with real key presses in a browser on 24 Dec 2026: start, the order's page, stop and go on each left the focus on
  // that heading with the next button one Tab away, and a reader whose focus was elsewhere kept it. There is no browser here;
  // what is held is what that rested on.
  const source = readFileSync("web/components/outage-run.tsx", "utf8");
  const hook = source.slice(source.indexOf("function useFocusKept("), source.indexOf("const Clock = "));
  // After every drawing, and only if the focus was in the card and is now nowhere.
  assert.match(hook, /useLayoutEffect\(\(\) => \{\s+if \(inside\.current && focusIsLost\(\)\) heading\.current\?\.focus\(\{ preventScroll: true \}\);\s+\}\);/);
  assert.match(source, /const focusIsLost = \(\) => document\.activeElement === null \|\| document\.activeElement === document\.body;/);
  // On the order's page it is taken over from the storefront's button once, as the card comes, and only by a run that is going.
  assert.match(hook, /if \(handed && focusIsLost\(\)\) heading\.current\?\.focus\(\{ preventScroll: true \}\);\s+\}, \[\]\);/);
  assert.deepEqual(source.match(/useFocusKept\([^)]*\);/g), ["useFocusKept();", "useFocusKept(going);"]);
  assert.deepEqual([source.match(/aria-labelledby="run-title" \{\.\.\.card\}>/g)?.length, source.match(/<h2 id="run-title" \{\.\.\.title\}>/g)?.length], [2, 2]);
});

test("nothing but a press starts a run, and it presses what the page's own buttons press", () => {
  // Only this word in a link asks to be shown the run, and the order's page it leads to keeps it.
  for (const other of [null, "", "Outage", "outage ", "1", "true", "all"]) assert.equal(asksForRun(other), false, JSON.stringify(other));
  assert.equal(asksForRun("outage"), true);
  const id = newOrder().id;
  assert.deepEqual([orderPath(id), orderPath(id, true)], [`/shop/?order=${id}`, `/shop/?order=${id}&run=outage`]);

  const page = readFileSync("web/components/shop.tsx", "utf8");
  const run = readFileSync("web/components/outage-run.tsx", "utf8");
  // `start` is called by two handlers: the storefront's button, and the one that goes on with an order. Both are drawn as `onClick` and as nothing else.
  assert.deepEqual(page.match(/\w+=\{\(\) => run\.start\([^}]*\}?\)\}/g), ["onStart={() => run.start()}", "onGoOn={() => run.start({ ...facts, purse: null })}"]);
  assert.equal(page.match(/run\.start\b/g)?.length, 2);
  assert.deepEqual([run.match(/onStart\b(?!:)/g)?.length, run.match(/onClick=\{onStart\}/g)?.length], [2, 1]);
  assert.deepEqual([run.match(/onGoOn\b(?!:)/g)?.length, run.match(/onClick=\{onGoOn\}/g)?.length], [2, 1]);
  assert.doesNotMatch(run, /\bstart\(/);
  // One at a time: a second press while one is going, as a double click makes, starts nothing.
  assert.match(run, /const start = \(from: RunFacts = NOTHING_YET\) => \{\s+if \(running\.current !== null\) return;/);
  // Whoever leaves the order's page or the shop has stopped it, and an order still being opened then does not call them back.
  assert.match(page, /if \(runsOn !== null && runsOn !== orderId\) run\.stop\(\);\s+\}, \[orderId\]\);/);
  assert.match(run, /left\.current = true;\s+running\.current\?\.abort\(\);/);
  assert.match(run, /if \(!left\.current\) onPlaced\(order\);/);
  // What the link asks for reaches the cards as "show it" and nothing else.
  assert.equal(page.match(/asksForRun\(/g)?.length, 1);
  assert.match(page, /open=\{asked\}/);
  assert.doesNotMatch(run, /useSearchParams|location\b|URLSearchParams/);

  // The shop is asked through the same three functions as by hand, each named once, and the wallet is the demo wallet.
  for (const name of ["placeOrder", "loadOrder", "switchShop"]) assert.equal(run.match(new RegExp(`\\b${name}\\b`, "g"))?.length, 2, `${name}: its import and one use`);
  assert.doesNotMatch(run + readFileSync("web/lib/outage-run.ts", "utf8"), /fetch\(|shop-api/);
  // The payment is signed on the press that started the run, and no more once it is stopped.
  assert.match(run, /filledDemoWallet\(walletName, BigInt\(order\.amount\), async \(\) => !signal\.aborted\)/);
});

test("while a run pays, the order's page offers no other way to pay, and it says when the shop does not answer the run", () => {
  const page = readFileSync("web/components/shop.tsx", "utf8");
  // From the moment a run is going until the vault says the invoice is paid, also when it was stopped with its payment on the way.
  assert.match(page, /\) : \(running \|\| byRun !== null\) && !paid \? \(\s+<RunPays tx=\{paymentTx\} \/>\s+\) : \(\s+<PayActions flow=\{flow\} receipt=\{false\} \/>/);
  // The payment a run made is the order's payment, for both views and for the seconds. A payment it only found was sent at some time before, and nothing is counted from it.
  assert.match(page, /const paymentTx = flow\.tx\?\.hash \?\? byRun\?\.tx \?\? null;/);
  assert.match(page, /const justSent = flow\.phase === "sent" \|\| byRun\?\.fresh === true;/);
  // The page asks nothing while a run does, so a shop that does not answer is the run's to notice.
  assert.match(page, /offline=\{offline \|\| \(running && run\.facts\.silent\)\}/);
  // The steps are drawn from the order on the page, whoever moved it on, and a run goes on from those same facts.
  assert.match(page, /const facts: RunFacts = \{ order, silent: false, /);
  assert.match(page, /const showRun = asked && canRun\(order\)/);
});

test("every line of a run is written in English and in Indonesian, with the same values named, and none is left over", () => {
  const source = ["web/components/outage-run.tsx", "web/components/outage.tsx", "web/components/shop.tsx"].map((file) => readFileSync(file, "utf8")).join("\n");
  const used = new Set([...source.matchAll(/"(run\.[\w.]+)"/g)].map(([, key]) => key as string));
  for (const step of RUN_STEPS) used.add(`run.step.${step}`);
  for (const mark of ["done", "now", "todo", "fail", "ended"] satisfies Mark[]) used.add(`run.mark.${mark}`);
  for (const key of used) {
    const [english, indonesian] = [STRINGS.en[key] ?? "", STRINGS.id[key] ?? ""];
    assert.ok(english !== "" && indonesian !== "" && english !== indonesian, key);
    const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
    assert.deepEqual(names(indonesian), names(english), key);
  }
  for (const lang of ["en", "id"] as const) assert.deepEqual(Object.keys(STRINGS[lang]).filter((key) => key.startsWith("run.") && !used.has(key)), [], lang);
  // The button's own words, which the home page, the judge page and the video name.
  assert.deepEqual([STRINGS.en["run.start"], STRINGS.id["run.start"]], ["Run the outage for me", "Jalankan demo gangguan untuk saya"]);
});
