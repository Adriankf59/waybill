// One order shown from its two sides (stage 3B): the model both views are
// drawn from and what it refuses to mix (S01), the states it has to tell
// apart and what opens the file (S02), and what the page keeps as it was
// (S03).
//
// The fixtures are not made up. A recorded step is what the real delivery
// engine and the real shop did (`packages/shop/src/lab.ts`); a live order is
// what the shop's own `orderView` answers and what the pay page's `toView`
// reads of an invoice.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { PaidEvent } from "../../packages/reconciler/src/webhook.ts";
import type { Invoice } from "../../packages/sdk/src/index.ts";
import { applyPaid, orderView, PRODUCTS, type InboxEntry, type Order, type OrderView } from "../../packages/shop/src/orders.ts";
import { toView } from "../lib/data.ts";
import {
  ledgerReadingOf,
  modelOf,
  opened,
  outageStage,
  receive,
  shopRecordOf,
  triesOf,
  type LedgerReading,
  type LedgerStatus,
  type Loaded,
  type Mark,
  type OrderModel,
  type ShopRecord,
  type Stage,
} from "../lib/order.ts";
import { loadTrace, viewOf, type ScenarioId, type Trace } from "../lib/recovery.ts";
import { CURRENCY_CHOICES, currencyFrom, loadCatalog, loadOrder, placeOrder, switchShop } from "../lib/shop.ts";
import { STRINGS } from "../lib/strings.ts";
import { reason } from "../lib/ui.ts";

// The views are React components. This file has no JSX of its own, and the
// components' JSX is compiled to `React.createElement` here, which looks for
// React by that name. They are loaded by a name the type checker does not
// follow: it checks them with the web app, where JSX is switched on.
(globalThis as { React?: unknown }).React = React;
type View = (props: Record<string, unknown>) => React.ReactNode;
const { CustomerView, MerchantView, OrderTimeline, OrderViews } = (await import(String("../components/order-views.tsx"))) as Record<
  "CustomerView" | "MerchantView" | "OrderTimeline" | "OrderViews",
  View
>;
const { OutageCard } = (await import(String("../components/outage.tsx"))) as Record<"OutageCard", View>;
const { BuyButton } = (await import(String("../components/shop.tsx"))) as Record<"BuyButton", View>;

const en = (key: string) => STRINGS.en[key] as string;
/** The markup with what React escapes put back, so a line of copy can be looked for as it is written. */
const draw = (view: View, props: Record<string, unknown>) =>
  renderToStaticMarkup(React.createElement(view, props)).replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");

// --- a recorded order ----------------------------------------------------------------------

function recording(): Trace {
  const loaded = loadTrace(JSON.parse(readFileSync("web/lib/recovery-trace.json", "utf8")));
  assert.ok(loaded.ok, loaded.ok ? "" : loaded.reason);
  return loaded.trace;
}
const TRACE = recording();
const recorded = (scenario: ScenarioId, at: number) => viewOf(TRACE, { scenario, at, playing: false });
/** Every step of every recorded scenario. */
const everyStep = () => TRACE.scenarios.flatMap((scenario) => scenario.steps.map((_, at) => ({ id: scenario.id, at, view: recorded(scenario.id, at) })));

const customerOf = (model: OrderModel, more: Record<string, unknown> = {}) => draw(CustomerView, { model, product: "icons", asset: "XLM", who: "test", ...more });
const merchantOf = (model: OrderModel, more: Record<string, unknown> = {}) =>
  draw(MerchantView, { model, asset: "XLM", who: "test", note: "note", ledgerTag: "ledger", shopTag: "shop", ...more });

// --- a live order --------------------------------------------------------------------------

const NETWORK = "Test SDF Network ; September 2015";
const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const OTHER_VAULT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAYOUT = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const SITE = "https://shop.example";
const NOW = Date.UTC(2026, 11, 20);
const PRICE = 100_000_000n;

const invoice = (overrides: Partial<Invoice> = {}): Invoice => ({
  asset: XLM,
  amount: PRICE,
  received: 0n,
  refunded: 0n,
  paidOut: 0n,
  expiresAt: 0n,
  metaHash: Buffer.alloc(32),
  status: "Open",
  ...overrides,
});
const PAID = invoice({ status: "Paid", received: PRICE, paidOut: PRICE });

/** An order as the shop's books hold it, for invoice 7 of its vault. */
const order = (overrides: Partial<Order> = {}): Order => ({
  id: "0123456789abcdef0123456789abcdef",
  product: "icons",
  currency: "XLM",
  asset: XLM,
  amount: PRICE.toString(),
  invoice: "7",
  address: toView(VAULT, 7n, invoice(), null, NOW).address,
  details: "{}",
  openTx: "ab".repeat(32),
  createdAt: "2026-12-20T00:00:00.000Z",
  expiresAt: "2026-12-20T01:00:00.000Z",
  delivery: null,
  fulfilledAt: null,
  ...overrides,
});

const event = (overrides: Partial<PaidEvent> = {}): PaidEvent => ({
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
  paidAt: "2026-12-20T00:00:30Z",
  ...overrides,
});

/** The order after the shop's own code applied a verified event to it. */
function shippedOrder(paid: PaidEvent = event()): Order {
  const one = order();
  assert.equal(applyPaid(one, VAULT, paid, { at: "2026-12-20T00:00:31.000Z", signature: "t=0,v1=00", body: JSON.stringify(paid) }), "fulfilled");
  return one;
}

/** A verified event the shop could not apply, as its inbox keeps it. */
const held = (reason: InboxEntry["reason"], paid: PaidEvent): InboxEntry => ({
  key: `${NETWORK}|${VAULT}|${paid.id}`,
  status: "review",
  reason,
  event: paid,
  signature: "t=0,v1=00",
  body: JSON.stringify(paid),
  firstAt: "2026-12-20T00:00:31.000Z",
  lastAt: "2026-12-20T00:00:31.000Z",
  times: 1,
});

const answer = (one: Order, extras: Parameters<typeof orderView>[3] = {}): OrderView => orderView(one, VAULT, SITE, extras);
/** The model the order page makes: the shop's answer, and what this browser read of the invoice. */
function live(shop: OrderView, ledger: Invoice | null, record: { net: bigint; fee: bigint } | null | undefined = undefined, at: { vault?: string; id?: bigint; sent?: boolean } = {}): OrderModel {
  const view = ledger === null ? null : toView(at.vault ?? VAULT, at.id ?? 7n, ledger, null, NOW);
  return modelOf(shopRecordOf(shop, NETWORK), ledgerReadingOf(shop, NETWORK, view, record), null, at.sent ?? false);
}
const marks = (model: OrderModel) => model.timeline.map((item) => item.mark);

// --- S01: one order, one model -------------------------------------------------------------

test("S01 the two sides are joined by network, vault and invoice, and a reading of anything else is left out", () => {
  const shop = shopRecordOf(answer(order()), NETWORK);
  const reading = ledgerReadingOf(answer(order()), NETWORK, toView(VAULT, 7n, PAID, null, NOW), { net: 99_500_000n, fee: 500_000n });
  assert.ok(reading !== null);
  assert.deepEqual({ network: reading.network, vault: reading.vault, invoice: reading.invoice }, { network: NETWORK, vault: VAULT, invoice: "7" });

  // The same invoice on both sides: one model, named by all three.
  const joined = modelOf(shop, reading);
  assert.deepEqual(joined.identity, { network: NETWORK, vault: VAULT, invoice: "7" });
  assert.deepEqual([joined.ledger?.status, joined.ledgerGap, joined.stage], ["paid", null, "paid_pending"]);

  // A reading that differs in any one of the three says "paid" of something else. It is not shown, and it marks nothing.
  const others: Partial<LedgerReading>[] = [{ network: "Public Global Stellar Network ; September 2015" }, { vault: OTHER_VAULT }, { invoice: "8" }];
  for (const other of others) {
    const model = modelOf(shop, { ...reading, ...other });
    assert.deepEqual([model.ledger, model.ledgerGap, model.stage, model.access], [null, "other-invoice", "unknown", "locked"], JSON.stringify(other));
    assert.deepEqual(marks(model), ["done", "now", "todo", "todo", "todo"]);
    assert.deepEqual([model.amountsDiffer, model.paidOver], [false, null]);
    // The merchant's view says a reading was set aside, and shows none of its figures.
    const merchant = merchantOf(model);
    assert.ok(merchant.includes(en("order.otherInvoice")));
    assert.ok(!merchant.includes(en("status.paid")) && !merchant.includes("9.95"));
  }

  // What the page read of an invoice is of this order only when it is at this order's own address.
  assert.equal(live(answer(order()), PAID).ledger?.status, "paid");
  assert.deepEqual([live(answer(order()), PAID, undefined, { id: 8n }).ledger, live(answer(order()), PAID, undefined, { id: 8n }).ledgerGap], [null, "other-invoice"]);
  assert.deepEqual([live(answer(order()), PAID, undefined, { vault: OTHER_VAULT }).ledger, live(answer(order()), PAID, undefined, { vault: OTHER_VAULT }).stage], [null, "unknown"]);
  // Nothing read is its own case, and is said differently.
  const unread = live(answer(order()), null);
  assert.deepEqual([unread.ledger, unread.ledgerGap, unread.stage], [null, "unread", "unknown"]);
  assert.ok(merchantOf(unread).includes(en("order.unread")));
  assert.match(customerOf(unread), /class="msg msg--warn"/);
  // A first reading that has not come back yet is not a failure, and neither side draws it as one.
  const pending = modelOf(shop, null, null, false, true);
  assert.deepEqual([pending.ledger, pending.ledgerGap, pending.stage, pending.access], [null, "reading", "reading", "locked"]);
  assert.ok(customerOf(pending).includes(en("order.c.reading")) && merchantOf(pending).includes(en("order.m.reading")) && merchantOf(pending).includes(en("order.reading")));
  assert.doesNotMatch(customerOf(pending) + merchantOf(pending), /msg--warn|msg--bad/);
  // It says nothing of a reading that did come back: one of this invoice is shown, one of another is still set aside.
  assert.equal(modelOf(shop, reading, null, false, true).stage, "paid_pending");
  assert.deepEqual([modelOf(shop, { ...reading, invoice: "8" }, null, false, true).ledgerGap, modelOf(shop, { ...reading, invoice: "8" }, null, false, true).stage], ["other-invoice", "unknown"]);
  // And a shipped order is shipped while the ledger is still being read.
  assert.deepEqual([modelOf(shopRecordOf(answer(shippedOrder()), NETWORK), null, null, false, true).stage], ["fulfilled"]);
});

test("S01 at every step of every recording the customer's view and the merchant's say the same order", () => {
  const steps = everyStep();
  assert.ok(steps.length >= 37);
  for (const { id, at, view } of steps) {
    const where = `${id}, step ${at + 1}`;
    const { model } = view;
    const customer = customerOf(model, { replay: true });
    const merchant = merchantOf(model);

    // One stage, in each side's words.
    const mine = model.stage === "recovered" ? "fulfilled" : model.stage;
    assert.ok(customer.includes(`<b>${en(`order.c.${mine}`)}</b>`), `${where}: the customer's line`);
    const theirs = en(`order.m.${model.stage}`).replace("{missed}", String(model.sender?.missed)).replace("{received}", "4.00").replace("{asset}", "XLM");
    assert.ok(merchant.includes(`<b>${theirs}</b>`), `${where}: the merchant's line`);

    // One answer to "is the file released", and it is the shop's.
    const released = view.step.after.shop.rights === 1;
    assert.equal(/data-access="released"/.test(customer), released, where);
    assert.equal(/data-access="locked"/.test(customer), !released, where);
    assert.ok(merchant.includes(`<dt>${en("shop.entitlements")}</dt><dd class="mono">${released ? 1 : 0}</dd>`), where);
    assert.ok(merchant.includes(`<dt>${en("shop.deliveries")}</dt><dd class="mono">${view.step.after.shop.received}</dd>`), where);

    // The five steps above them are the same model's.
    const timeline = draw(OrderTimeline, { model, title: "t", who: "w", titles: { opened: "a", payment: "b", settled: "c", webhook: "d", shipped: "e" }, notes: {} });
    assert.deepEqual(
      [...timeline.matchAll(/data-p="(\w+)"/g)].map(([, mark]) => mark),
      marks(model),
      where,
    );
  }
});

test("S01 changing the order drops what was read for the one before, and an answer that comes late does not overwrite the new one", () => {
  const first = answer(order({ id: "a".repeat(32), invoice: "7" }));
  const second = answer(order({ id: "b".repeat(32), invoice: "8" }));

  // A page opened on an order knows nothing yet: not even what the order before it was.
  const fresh = opened(second.id);
  assert.deepEqual(fresh, { id: second.id, order: undefined, offline: false, asked: 0 });

  // The first order's answer arrives after the page moved on. Nothing changes, not even the object.
  assert.equal(receive(fresh, { id: first.id, asked: 9, order: first }), fresh);
  assert.equal(receive(fresh, { id: first.id, asked: 9, order: null }), fresh);
  assert.equal(receive(fresh, { id: first.id, asked: 9, failed: true }), fresh);

  // The second order's own answer is taken, and a late one for the first still cannot replace it.
  const shown = receive(fresh, { id: second.id, asked: 1, order: second });
  assert.equal(shown.order, second);
  assert.equal(receive(shown, { id: first.id, asked: 9, order: first }), shown);
  assert.equal(receive(shown, { id: first.id, asked: 9, failed: true }).offline, false);

  // For the order on screen: a failed try keeps what was read and says so; the next answer clears it.
  const offline = receive(shown, { id: second.id, asked: 2, failed: true });
  assert.deepEqual([offline.order, offline.offline], [second, true]);
  assert.equal(receive(offline, { id: second.id, asked: 3, failed: true }), offline);
  const back: Loaded = receive(offline, { id: second.id, asked: 4, order: { ...second, attempts: 1 } });
  assert.deepEqual([back.offline, back.order?.attempts], [false, 1]);
  // An order the shop does not know is an answer too.
  assert.equal(receive(shown, { id: second.id, asked: 2, order: null }).order, null);

  // The page polls, and a press of the outage switch asks in between. Whichever answer comes last, the later question's stays:
  // a poll from before the press does not undo it, and the press's answer does not take back what a later poll already read.
  const pressed = receive(back, { id: second.id, asked: 6, order: { ...second, outage: { on: true, refused: [], most: 3 } } });
  assert.equal(pressed.order?.outage.on, true);
  assert.equal(receive(pressed, { id: second.id, asked: 5, order: second }), pressed);
  assert.equal(receive(pressed, { id: second.id, asked: 5, failed: true }), pressed, "nor does an earlier one that failed");
  const shippedSince = receive(pressed, { id: second.id, asked: 8, order: { ...second, entitlements: 1 } });
  assert.equal(receive(shippedSince, { id: second.id, asked: 7, order: second }).order?.entitlements, 1);
  assert.equal(receive(shippedSince, { id: second.id, asked: 9, order: second }).order?.entitlements, 0, "a later one is always taken");

  // The ledger's side of the first order, still in hand when the second is on screen, is not shown as the second's.
  const stale = ledgerReadingOf(first, NETWORK, toView(VAULT, 7n, PAID, null, NOW), null);
  assert.deepEqual([modelOf(shopRecordOf(second, NETWORK), stale).ledger, modelOf(shopRecordOf(second, NETWORK), stale).stage], [null, "unknown"]);

  // The page itself: every order is a page of its own, every answer carries its order's id, and
  // the pay flow that reads the ledger lives inside that page, so it goes when the order does.
  const page = readFileSync("web/components/shop.tsx", "utf8");
  assert.match(page, /<OrderPage key=\{orderId\} id=\{orderId\} run=\{run\} asked=\{asked\} \/>/);
  // What a run on this page was told is taken only when it is of this very order, and goes the same way as every other answer.
  assert.match(page, /const told = run\.facts\.order\?\.id === id \? run\.facts\.order : null;/);
  assert.match(page, /useReducer\(receive, \{ \.\.\.opened\(id\), order: told \?\? undefined \}\)/);
  assert.match(page, /useLayoutEffect\(\(\) => \{\s+if \(told !== null\) dispatch\(\{ id, asked: \(questions\.current \+= 1\), order: told \}\);\s+\}, \[id, told\]\);/);
  // One of them asks at a time, so that no answer is overtaken by an older one: the page is quiet while a run is going.
  assert.match(page, /!settled && !running,/);
  assert.match(page, /dispatch\(\{ id, asked, order: await loadOrder\(id\) \}\)/);
  assert.match(page, /dispatch\(\{ id, asked, failed: true \}\)/);
  // The outage switch answers with the order too, and goes the same way. Each question takes its number before it is asked.
  assert.match(page, /const asked = \(questions\.current \+= 1\);\s+dispatch\(\{ id, asked, order: await switchShop\(id, down\) \}\)/);
  assert.match(page, /const asked = \(questions\.current \+= 1\);\s+try \{\s+dispatch\(\{ id, asked, order: await loadOrder/);
  assert.equal(page.match(/dispatch\(/g)?.length, 4);
  assert.equal(page.match(/questions\.current/g)?.length, 3);
  assert.equal(page.match(/usePayFlow\(/g)?.length, 1);
  assert.ok(page.indexOf("usePayFlow(") > page.indexOf("function OrderBoard("));
  // Both views, the steps above them and the outage between are handed the one model made there.
  assert.equal(page.match(/modelOf\(/g)?.length, 1);
  // "Being read" is said only until the vault has answered once, and never of a read that failed.
  assert.match(page, /const pending = !flow\.data\.loaded && !flow\.data\.offline;/);
  assert.equal(page.match(/model=\{model\}/g)?.length, 4);
  const lab = readFileSync("web/components/recovery.tsx", "utf8");
  assert.equal(lab.match(/model=\{model\}/g)?.length, 3);
});

// --- S02: the states of an order -----------------------------------------------------------

test("S02 partial, paid-but-pending, recovered, review, expired and cancelled each have a recorded fixture, read alike by both sides", () => {
  const fixtures: [ScenarioId, number, Stage, "locked" | "released", LedgerStatus, Mark[]][] = [
    ["outage", 0, "awaiting", "locked", "awaiting", ["done", "now", "todo", "todo", "todo"]],
    ["partial", 1, "partial", "locked", "partial", ["done", "done", "now", "todo", "todo"]],
    // Paid and paid out, the shop not told: before any try, after two that failed, and after a restart that forgot the count.
    ["outage", 1, "paid_pending", "locked", "paid", ["done", "done", "done", "now", "todo"]],
    ["outage", 3, "paid_pending", "locked", "paid", ["done", "done", "done", "fail", "todo"]],
    ["outage", 4, "paid_pending", "locked", "paid", ["done", "done", "done", "fail", "todo"]],
    ["partial", 2, "paid_pending", "locked", "paid", ["done", "done", "done", "now", "todo"]],
    ["outage", 5, "recovered", "released", "paid", ["done", "done", "done", "done", "done"]],
    ["outage", 9, "recovered", "released", "paid", ["done", "done", "done", "done", "done"]],
    ["normal", 2, "fulfilled", "released", "paid", ["done", "done", "done", "done", "done"]],
    // The shop shipped and its answer was lost: nothing failed to reach it, so there was nothing to recover.
    ["duplicate", 2, "fulfilled", "released", "paid", ["done", "done", "done", "done", "done"]],
    ["mismatch", 2, "review", "locked", "paid", ["done", "done", "done", "done", "ended"]],
    ["mismatch", 3, "review", "locked", "paid", ["done", "done", "done", "done", "ended"]],
    ["expired", 1, "expired", "locked", "expired", ["done", "ended", "ended", "ended", "ended"]],
    ["expired", 2, "expired", "locked", "expired", ["done", "ended", "ended", "ended", "ended"]],
    ["cancelled", 1, "cancelled", "locked", "cancelled", ["done", "ended", "ended", "ended", "ended"]],
    ["cancelled", 2, "cancelled", "locked", "cancelled", ["done", "ended", "ended", "ended", "ended"]],
  ];
  for (const [id, at, stage, access, ledger, timeline] of fixtures) {
    const { model } = recorded(id, at);
    assert.deepEqual([model.stage, model.access, model.ledger?.status, marks(model)], [stage, access, ledger, timeline], `${id}, step ${at + 1}`);
  }
  // Every stage a recording can reach is among them.
  assert.deepEqual([...new Set(everyStep().map(({ view }) => view.model.stage))].sort(), [...new Set(fixtures.map(([, , stage]) => stage))].sort());

  // What each side is told, for the six the stage names.
  const part = recorded("partial", 1).model;
  assert.ok(customerOf(part).includes("4.00 of 10.00 XLM is in"));
  assert.ok(merchantOf(part).includes("The vault holds 4.00 XLM and has paid nothing out"));
  assert.deepEqual([part.ledger?.received, part.ledger?.settlement], [40_000_000n, null]);

  const pending = recorded("outage", 3).model;
  assert.deepEqual(pending.ledger?.settlement, { net: 99_500_000n, fee: 500_000n });
  assert.ok(customerOf(pending).includes(en("order.c.paid_pending")) && customerOf(pending).includes(en("order.file.wait")));
  assert.ok(merchantOf(pending).includes(en("order.m.paid_pending")) && merchantOf(pending).includes(en("order.hook.none")));

  // Recovered is the merchant's word. To the customer an order that took three tries is an order that arrived.
  const recovered = recorded("outage", 6).model;
  assert.equal(recovered.sender?.missed, 2);
  assert.ok(merchantOf(recovered).includes("Shipped. Deliveries that did not get through before that: 2."));
  assert.ok(customerOf(recovered, { replay: true }).includes(en("order.c.fulfilled")));
  assert.ok(!customerOf(recovered, { replay: true }).includes("did not get through"));

  // Held for a person: the invoice asked five where the order asks ten, and both figures are shown.
  const review = recorded("mismatch", 3).model;
  assert.deepEqual([review.amountsDiffer, review.shop.review, review.shop.asked, review.ledger?.asked], [true, "other-amount", 100_000_000n, 50_000_000n]);
  assert.ok(merchantOf(review).includes("The invoice at the vault asks 5.00 XLM. The shop's order asks 10.00 XLM."));
  assert.ok(merchantOf(review).includes(en("shop.review.other-amount")) && merchantOf(review).includes(en("order.hook.review")));
  assert.ok(customerOf(review).includes(en("order.c.review")));

  for (const id of ["expired", "cancelled"] as const) {
    const closed = recorded(id, 2).model;
    // The payment that came too late was not counted: the invoice holds nothing and nothing was paid out.
    assert.deepEqual([closed.ledger?.received, closed.ledger?.settlement, closed.shop.received], [0n, null, 0], id);
    assert.ok(customerOf(closed).includes(en(`order.c.${id}`)) && merchantOf(closed).includes(en(`order.m.${id}`)), id);
  }
});

test("S02 a settlement alone opens nothing: the file follows the shop's record, whatever the ledger says", () => {
  const record = (overrides: Partial<ShopRecord> = {}): ShopRecord => ({
    network: NETWORK,
    vault: VAULT,
    invoice: "7",
    asked: PRICE,
    state: "pending",
    rights: 0,
    received: 0,
    refused: 0,
    taken: false,
    review: null,
    told: null,
    ...overrides,
  });
  const reading = (status: LedgerStatus): LedgerReading => ({
    network: NETWORK,
    vault: VAULT,
    invoice: "7",
    status,
    asked: PRICE,
    received: status === "paid" ? PRICE : 0n,
    settlement: status === "paid" ? { net: 99_500_000n, fee: 500_000n } : null,
  });
  const ledgers: (LedgerReading | null)[] = [null, ...(["awaiting", "partial", "paid", "expired", "cancelled", "refunded"] as const).map(reading)];
  for (const ledger of ledgers) {
    // No right at the shop: locked, however paid the invoice is.
    for (const state of ["pending", "retrying", "needs_review"] as const) {
      const locked = modelOf(record({ state, review: state === "needs_review" ? "other-amount" : null }), ledger);
      assert.equal(locked.access, "locked", `${ledger?.status} / ${state}`);
      assert.notEqual(locked.stage, "fulfilled");
      assert.notEqual(locked.stage, "recovered");
      assert.notEqual(locked.timeline[4]?.mark, "done");
      assert.doesNotMatch(customerOf(locked, { file: "/shop-api/orders/x/download" }), /<a |href=/);
    }
    // The shop's one right: released, whatever is read of the ledger, or nothing at all.
    const released = modelOf(record({ state: "fulfilled", rights: 1, received: 1, taken: true }), ledger);
    assert.deepEqual([released.access, released.stage, released.timeline[4]?.mark], ["released", "fulfilled", "done"], String(ledger?.status));
  }

  // The same with a live order, made by the shop's own code. Paid and paid out on the ledger, nothing at the shop:
  const pending = live(answer(order()), PAID, { net: 99_500_000n, fee: 500_000n });
  assert.deepEqual([pending.stage, pending.access, pending.ledger?.settlement?.net, marks(pending)], ["paid_pending", "locked", 99_500_000n, ["done", "done", "done", "now", "todo"]]);
  assert.equal(answer(order()).download, null);

  // What the vault paid out is said only of a paid invoice. A part payment has no payout, whatever record is in hand.
  const partly = live(answer(order()), invoice({ status: "Partial", received: 40_000_000n }), { net: 39_800_000n, fee: 200_000n });
  assert.deepEqual([partly.stage, partly.access, partly.ledger?.received, partly.ledger?.settlement], ["partial", "locked", 40_000_000n, null]);
  assert.ok(!merchantOf(partly).includes("3.98"));

  // A valid event the server could not store: it has arrived twice, and still nothing is released.
  const retrying = live(answer(order(), { failed: 2 }), PAID);
  assert.deepEqual([retrying.stage, retrying.access, retrying.shop.received, retrying.timeline[3]?.mark], ["paid_pending", "locked", 2, "fail"]);
  assert.ok(merchantOf(retrying).includes(en("order.hook.retrying")) && merchantOf(retrying).includes(en("shop.retrying")));

  // An event for another amount, held by the shop.
  const wrong = event({ amount: "50000000", net: "49750000", fee: "250000" });
  const review = live(answer(order(), { review: held("other-amount", wrong) }), invoice({ status: "Paid", amount: 50_000_000n, received: 50_000_000n, paidOut: 50_000_000n }));
  assert.deepEqual([review.stage, review.access, review.amountsDiffer, marks(review)], ["review", "locked", true, ["done", "done", "done", "done", "ended"]]);

  // The event applied by the shop: released. And it stays released while the ledger cannot be read.
  const shipped = answer(shippedOrder());
  assert.deepEqual([live(shipped, PAID).access, live(shipped, PAID).stage], ["released", "fulfilled"]);
  assert.deepEqual([live(shipped, null).access, live(shipped, null).stage, live(shipped, null).ledgerGap], ["released", "fulfilled", "unread"]);
  // Its five steps are then all done: the shop ships on a verified paid event, so the payment and the payout have happened.
  assert.deepEqual(marks(live(shipped, null)), ["done", "done", "done", "done", "done"]);
  // The same holds of an event the shop took and holds for a person: paid and paid out, told, and not shipped.
  assert.deepEqual(marks(live(answer(order(), { review: held("other-amount", wrong) }), null)), ["done", "done", "done", "done", "ended"]);
  // An event the server could not store is not on its disk, and says nothing yet.
  assert.deepEqual(marks(live(answer(order(), { failed: 1 }), null)), ["done", "now", "todo", "fail", "todo"]);
  // That is said of a shipped order only. Unshipped and unread, nothing is known of the payment.
  assert.deepEqual(marks(live(answer(order()), null)), ["done", "now", "todo", "todo", "todo"]);
  // And a reading of the ledger, when there is one, has the word over what the shop's record implies.
  assert.deepEqual(marks(live(shipped, invoice())), ["done", "now", "todo", "done", "done"]);
  // Paid over: what the event released is more than the invoice asked, and the merchant is told the difference is theirs to return.
  const over = live(answer(shippedOrder(event({ net: "119400000", fee: "600000" }))), null);
  assert.equal(over.paidOver, 20_000_000n);
  assert.ok(merchantOf(over).includes("12.00 XLM was paid where 10.00 XLM was asked"));
});

test("S02 a replay draws the download switched off; only a live, released order has a link, and it has one", () => {
  // Every step of every recording, drawn as the lab draws it: no link anywhere, in either view.
  let drawnOff = 0;
  for (const { id, at, view } of everyStep()) {
    const customer = customerOf(view.model, { replay: true });
    const merchant = merchantOf(view.model);
    assert.doesNotMatch(customer + merchant, /<a[\s>]|href=|\sdownload=/, `${id}, step ${at + 1}`);
    if (view.model.access === "released") {
      // The button is there as a picture of itself: not a link, not a button, and said to be off.
      assert.match(customer, /<span class="btn btn--blue" aria-disabled="true">/, `${id}, step ${at + 1}`);
      assert.ok(customer.includes(en("order.file.replay")), `${id}, step ${at + 1}`);
      assert.doesNotMatch(customer, /<button/);
      drawnOff += 1;
    } else {
      assert.doesNotMatch(customer, /aria-disabled|btn--blue/, `${id}, step ${at + 1}`);
    }
  }
  // As often as the recorded shop itself answered 200 for the file: fifteen steps of the thirty-seven.
  assert.equal(drawnOff, everyStep().filter(({ view }) => view.step.after.shop.download === 200).length);
  assert.equal(drawnOff, 15);
  // Even handed a file's address by mistake, a replay links to nothing.
  assert.doesNotMatch(customerOf(recorded("outage", 6).model, { replay: true, file: "/shop-api/orders/x/download" }), /<a[\s>]|href=/);

  // A live order that the shop has shipped: one link, to the address the shop gave, and nothing switched off.
  const shipped = answer(shippedOrder());
  assert.equal(shipped.download, `/shop-api/orders/${shipped.id}/download`);
  const open = customerOf(live(shipped, PAID), { file: shipped.download });
  assert.equal(open.match(/<a[\s>]/g)?.length, 1);
  assert.ok(open.includes(`<a class="btn btn--blue" href="${shipped.download}" download="">`));
  assert.doesNotMatch(open, /aria-disabled/);
  // Without an address there is nothing to link to.
  assert.doesNotMatch(customerOf(live(shipped, PAID), { file: null }), /<a[\s>]|href=/);
  // The lab passes `replay` and no file; the order page passes a file and no `replay`.
  assert.match(readFileSync("web/components/recovery.tsx", "utf8"), /<CustomerView model=\{model\} [^>]*\breplay \/>/);
  assert.doesNotMatch(readFileSync("web/components/recovery.tsx", "utf8"), /file=\{|downloadUrl/);
  // The address is the shop's, null until it has released the file; the steps of a run link to the same one.
  assert.match(readFileSync("web/components/shop.tsx", "utf8"), /const file = downloadUrl\(order\);/);
  assert.match(readFileSync("web/components/shop.tsx", "utf8"), /file=\{file\}/);
  assert.equal(readFileSync("web/components/shop.tsx", "utf8").match(/downloadUrl\(/g)?.length, 1);
  assert.doesNotMatch(readFileSync("web/components/shop.tsx", "utf8"), /\breplay\b/);
});

test("S02 the customer's view holds nothing of the shop's own, and the merchant's reads only what the shop tells any holder of the link", () => {
  // What only the merchant's view names: the webhook, its count, the payout and the fee, the rights.
  const theirs = ["order.webhook", "order.hook.state", "shop.deliveries", "order.ledger.net", "order.ledger.fee", "shop.entitlements", "order.settlement", "order.access", "shop.state"];
  for (const { id, at, view } of everyStep()) {
    const customer = customerOf(view.model, { replay: true });
    for (const key of theirs) assert.ok(!customer.includes(en(key)), `${id}, step ${at + 1}: the customer's view says "${en(key)}"`);
    // The fee the vault kept is the shop's business.
    assert.doesNotMatch(customer, /0\.05|9\.95|0\.025|4\.975/, `${id}, step ${at + 1}`);
    const merchant = merchantOf(view.model);
    for (const key of theirs) assert.ok(merchant.includes(en(key)), `${id}, step ${at + 1}: the merchant's view lacks "${en(key)}"`);
  }

  // The model of a live order reads these fields of the shop's answer and no others: not the order's
  // id, not where its file is, not the pay link.
  const read = new Set<string>();
  const watched = new Proxy(answer(shippedOrder()), {
    get(target, key, receiver) {
      if (typeof key === "string") read.add(key);
      return Reflect.get(target, key, receiver);
    },
  });
  shopRecordOf(watched, NETWORK);
  ledgerReadingOf(watched, NETWORK, toView(VAULT, 7n, PAID, null, NOW), null);
  assert.deepEqual([...read].sort(), ["address", "amount", "attempts", "delivery", "entitlements", "fulfilledAt", "invoice", "outage", "paid", "review", "state", "vault"]);

  // A shop's server from before it reported `state` and its neighbours is read off what it always said.
  const { state, entitlements, attempts, outage, review, paid, ...old } = answer(shippedOrder());
  void [state, entitlements, attempts, outage, review, paid];
  const before = shopRecordOf(old as OrderView, NETWORK);
  assert.deepEqual([before.state, before.rights, before.received, before.refused, before.taken, before.review, before.told], ["fulfilled", 1, 1, 0, true, null, null]);
  const { state: s, entitlements: e, attempts: a, review: r, paid: p, ...oldPending } = answer(order());
  void [s, e, a, r, p];
  assert.deepEqual([shopRecordOf(oldPending as OrderView, NETWORK).state, shopRecordOf(oldPending as OrderView, NETWORK).rights], ["pending", 0]);

  // The hosted pay page is the regular checkout. It knows nothing of the merchant's view.
  for (const file of ["web/components/pay.tsx", "web/app/(app)/pay/page.tsx"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /order-views|lib\/order\.ts|MerchantView|order\.m\.|order\.hook\.|entitlements|attempts/, file);
  }
});

// --- S04: the shop, taken offline for one order --------------------------------------------

/** An outage as the shop reports it: refused at these seconds after the hour. */
const outage = (on: boolean, ...seconds: number[]) => ({ on, refused: seconds.map((at) => new Date(NOW + at * 1000).toISOString()) });
const cardOf = (more: Record<string, unknown>) => draw(OutageCard, { stage: "offer", tries: [], most: 3, next: null, busy: null, error: "", onPress: () => undefined, ...more });

test("S04 the outage is offered before a payment, shown while the shop does not know, and summed up once the order shipped", () => {
  const down = outage(true);
  const twice = outage(true, 40, 46);
  const back = outage(false, 40, 46);
  const shippedLate = answer(shippedOrder(), { outage: back });
  const cases: [string, OrderView, Invoice | null, { sent?: boolean }, ReturnType<typeof outageStage>][] = [
    ["unpaid", answer(order()), invoice(), {}, "offer"],
    ["unpaid, and the ledger cannot be read", answer(order()), null, {}, "offer"],
    ["paid in part", answer(order()), invoice({ status: "Partial", received: PRICE / 2n }), {}, "offer"],
    // The webhook is on its way with the payment: a switch now would come too late to show anything.
    ["the payment was just sent", answer(order()), invoice(), { sent: true }, null],
    ["paid, the shop about to be told", answer(order()), PAID, {}, null],
    ["shipped", answer(shippedOrder()), PAID, {}, null],

    ["switched off", answer(order(), { outage: down }), invoice(), {}, "off"],
    ["switched off, paid in part", answer(order(), { outage: down }), invoice({ status: "Partial", received: PRICE / 2n }), {}, "off"],
    ["switched off, the payment just sent", answer(order(), { outage: down }), invoice(), { sent: true }, "paying"],
    ["switched off and paid, before the first try", answer(order(), { outage: down }), PAID, {}, "unheard"],
    ["turned away twice", answer(order(), { outage: twice }), PAID, {}, "unheard"],
    // A webhook goes out for a paid invoice only, so one that was turned away says it is paid even with the ledger out of reach.
    ["turned away twice, and the ledger cannot be read", answer(order(), { outage: twice }), null, {}, "unheard"],
    ["back, and the next try still to come", answer(order(), { outage: back }), PAID, {}, "back"],
    ["back before anything was paid", answer(order(), { outage: outage(false) }), invoice(), {}, "offer"],
    ["shipped after two refusals", shippedLate, PAID, {}, "recovered"],
    ["the same, and the ledger cannot be read", shippedLate, null, {}, "recovered"],

    ["expired while switched off", answer(order(), { outage: down }), invoice({ expiresAt: 1n }), {}, null],
    ["cancelled while switched off", answer(order(), { outage: down }), invoice({ status: "Cancelled" }), {}, null],
    ["held for a person after a refusal", answer(order(), { outage: outage(false, 40), review: held("other-amount", event({ amount: "1" })) }), PAID, {}, null],
  ];
  for (const [what, shop, ledger, at, stage] of cases) {
    const model = live(shop, ledger, undefined, at);
    assert.equal(outageStage(model, shop.outage), stage, what);
    // Whatever the outage is at, the file follows the shop's one right and nothing else.
    assert.equal(model.access, shop.entitlements === 1 ? "released" : "locked", what);
  }
  // A shop's server from before the switch says nothing of one, and nothing is offered.
  assert.equal(outageStage(live(answer(order()), invoice()), undefined), null);

  // What the two views say of it. The merchant is told of the refusals in their own words, and of a server that could not store in its own.
  const waiting = live(answer(order(), { outage: twice }), PAID);
  assert.deepEqual([waiting.stage, waiting.shop.state, waiting.shop.received, waiting.shop.refused, marks(waiting)], ["paid_pending", "retrying", 2, 2, ["done", "done", "done", "fail", "todo"]]);
  assert.ok(merchantOf(waiting).includes(en("order.hook.refused")) && merchantOf(waiting).includes(en("shop.refused")));
  assert.ok(!merchantOf(waiting).includes(en("shop.retrying")) && !merchantOf(waiting).includes(en("order.hook.retrying")));
  assert.ok(!customerOf(waiting).includes("503"), "the customer's view holds nothing of the shop's own");
  const recovered = live(shippedLate, PAID);
  assert.deepEqual([recovered.stage, recovered.shop.rights, recovered.shop.received, marks(recovered)], ["recovered", 1, 3, ["done", "done", "done", "done", "done"]]);
  assert.ok(merchantOf(recovered).includes("Shipped. Deliveries that did not get through before that: 2."));
  assert.ok(customerOf(recovered, { file: shippedLate.download }).includes(en("order.c.fulfilled")));
});

test("S04 every try on the card is one the shop's server answered, with the seconds between them by its own clock", () => {
  assert.deepEqual(triesOf(answer(order())), []);
  assert.deepEqual(triesOf(answer(order(), { outage: outage(true, 40, 46, 58) })), [
    { answer: 503, after: null },
    { answer: 503, after: 6 },
    { answer: 503, after: 12 },
  ]);
  // Shipped at 31 seconds, after two refusals; and shipped with none, which is one try.
  assert.deepEqual(triesOf(answer(shippedOrder(), { outage: outage(false, 5, 11) })), [
    { answer: 503, after: null },
    { answer: 503, after: 6 },
    { answer: 204, after: 20 },
  ]);
  assert.deepEqual(triesOf(answer(shippedOrder())), [{ answer: 204, after: null }]);
  // A server from before the switch.
  const { outage: gone, ...old } = answer(shippedOrder());
  void gone;
  assert.deepEqual(triesOf(old as OrderView), [{ answer: 204, after: null }]);
});

test("S04 while a run holds the switch the card says the same and offers nothing to press, and shows what the run presses", () => {
  for (const stage of ["offer", "off", "paying", "unheard", "back"] as const) {
    const idle = cardOf({ stage, hands: false });
    assert.ok(idle.includes(`<h2 id="order-outage">${en(`shop.outage.${stage}`)}</h2>`) && !idle.includes("<button"), stage);
  }
  assert.ok(cardOf({ stage: "offer", hands: false, busy: "taking" }).includes(en("shop.outage.taking")));
  assert.ok(cardOf({ stage: "unheard", hands: false, busy: "bringing" }).includes(en("shop.outage.bringing")));
  // "Now pay" is for a visitor who holds the switch. A run pays by itself, and the card says so.
  assert.ok(cardOf({ stage: "off" }).includes(en("shop.outage.off.fine")) && !cardOf({ stage: "off" }).includes(en("run.off.fine")));
  assert.ok(cardOf({ stage: "off", hands: false }).includes(en("run.off.fine")) && !cardOf({ stage: "off", hands: false }).includes("Now pay"));
  // Once the order shipped there is nothing to hold: the card is as anyone finds it.
  assert.equal(cardOf({ stage: "recovered" }).includes(en("shop.outage.lab")), true);
  // The run is there only while it is going, so a run that ended has given the switch back.
  assert.match(readFileSync("web/components/shop.tsx", "utf8"), /run=\{running \? \{ pressing: pressingOf\(run\) \} : undefined\}/);
});

test("S04 the card says what stage it is at, offers the one press that makes sense there, and counts down outside what is read out", () => {
  const tries = triesOf(answer(shippedOrder(), { outage: outage(false, 5, 11) }));
  const stages = ["offer", "off", "paying", "unheard", "back", "recovered"] as const;
  for (const stage of stages) {
    const card = cardOf({ stage, tries: stage === "recovered" ? tries : tries.slice(0, 2), next: stage === "unheard" || stage === "back" ? 7 : null });
    assert.ok(card.includes(`data-stage="${stage}"`) && card.includes(`<h2 id="order-outage">${en(`shop.outage.${stage}`)}</h2>`), stage);
    // One button at most: off when it can be switched off, back while it is off, and none when there is nothing to do but wait.
    const buttons = [...card.matchAll(/<button type="button" class="([^"]*)">([^<]*)<\/button>/g)].map(([, kind, label]) => `${label} / ${kind}`);
    const wanted = {
      offer: [`${en("shop.outage.take")} / btn btn--ghost`],
      off: [`${en("shop.outage.bring")} / btn btn--ghost`],
      paying: [`${en("shop.outage.bring")} / btn btn--ghost`],
      unheard: [`${en("shop.outage.bring")} / btn btn--blue`],
      back: [],
      recovered: [],
    }[stage];
    assert.deepEqual(buttons, wanted, stage);
    // While it is off the card says that it ends by itself, and after how many refusals.
    assert.equal(card.includes("after 3 refusals"), stage === "off" || stage === "paying" || stage === "unheard", stage);
  }
  // Pressed: no button to press twice, and a word on what is happening. The word is the press's own: a poll
  // can move the card on to the next stage before the press is through.
  for (const stage of stages) {
    const taking = cardOf({ stage, busy: "taking" });
    const bringing = cardOf({ stage, busy: "bringing" });
    assert.ok(taking.includes(en("shop.outage.taking")) && !taking.includes(en("shop.outage.bringing")) && !taking.includes("<button"), stage);
    assert.ok(bringing.includes(en("shop.outage.bringing")) && !bringing.includes(en("shop.outage.taking")) && !bringing.includes("<button"), stage);
  }
  assert.match(readFileSync("web/components/outage.tsx", "utf8"), /setBusy\(down \? "taking" : "bringing"\)/);
  assert.ok(cardOf({ error: "The shop was taken offline too often in the last hour; try again later" }).includes("too often in the last hour"));

  // The countdown changes every second, so it stands outside the part a screen reader is told to follow.
  const counting = cardOf({ stage: "unheard", tries: tries.slice(0, 2), next: 7 });
  assert.match(counting, /<p class="outage__next mono" role="timer">Next try in 7 s<\/p>/);
  const spoken = counting.slice(counting.indexOf('aria-live="polite"'), counting.indexOf('class="outage__do"'));
  assert.ok(spoken.includes(en("shop.outage.unheard")) && !spoken.includes("Next try"));
  assert.ok(cardOf({ stage: "back", next: 0 }).includes(en("shop.outage.nextNow")));
  assert.doesNotMatch(cardOf({ stage: "back" }), /role="timer"/, "with no word from the service there is no countdown");

  // The tries as the server answered them, the last of them the one that shipped it.
  const done = cardOf({ stage: "recovered", tries });
  assert.deepEqual([...done.matchAll(/<li data-answer="(\d+)"><b class="mono">(\d+)<\/b><span>([^<]*)<\/span>(?:<small>([^<]*)<\/small>)?<\/li>/g)].map(([, kind, shown, what, later]) => [kind, shown, what, later]), [
    ["503", "503", "turned away", undefined],
    ["503", "503", "turned away", "6 s later"],
    ["204", "204", "stored, file released", "20 s later"],
  ]);
  assert.ok(done.includes("One payment, 3 tries, one right to the file."));
  assert.match(done, /<a class="link" href="\/recovery\/?"/);

  // Every line of it in both languages, with the same values named, and none left over.
  const source = readFileSync("web/components/outage.tsx", "utf8");
  const used = new Set([...source.matchAll(/"(shop\.outage\.\w+)"/g)].map(([, key]) => key as string));
  for (const stage of stages) used.add(`shop.outage.${stage}`).add(`shop.outage.${stage}.fine`);
  for (const key of [...used, "shop.refused", "shop.step.webhookRefused", "order.hook.refused"]) {
    const [english, indonesian] = [STRINGS.en[key] ?? "", STRINGS.id[key] ?? ""];
    assert.ok(english !== "" && indonesian !== "" && english !== indonesian, key);
    const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
    assert.deepEqual(names(indonesian), names(english), key);
  }
  assert.deepEqual(Object.keys(STRINGS.en).filter((key) => key.startsWith("shop.outage.") && !used.has(key)), []);
});

test("S04 the switch is one request about one order, sent by a press and by nothing else", async (t) => {
  const asked: { url: string; method: string; body: unknown }[] = [];
  const plain = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = plain;
  });
  let status = 200;
  globalThis.fetch = async (input, init) => {
    asked.push({ url: String(input), method: init?.method ?? "GET", body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(status === 200 ? answer(order(), { outage: outage(true) }) : { error: "The shop has been told about this order already" }), { status, headers: { "content-type": "application/json" } });
  };
  const id = order().id;
  assert.deepEqual((await switchShop(id, true)).outage, { on: true, refused: [], most: 3 });
  await switchShop(id, false);
  assert.deepEqual(asked, [
    { url: `/shop-api/orders/${id}/outage`, method: "POST", body: { on: true } },
    { url: `/shop-api/orders/${id}/outage`, method: "POST", body: { on: false } },
  ]);
  status = 409;
  await assert.rejects(switchShop(id, true), /The shop has been told about this order already/);

  // It starts at the card's press handler, which only its two buttons call. Opening the page, a poll or a link does not.
  const source = readFileSync("web/components/outage.tsx", "utf8");
  assert.equal(source.match(/\bonSwitch\(/g)?.length, 1);
  assert.match(source, /const press = async \(down: boolean\) => \{[\s\S]*?await onSwitch\(down\)/);
  assert.equal(source.match(/\bpress\(/g)?.length, 1);
  assert.deepEqual(source.match(/onClick=\{[^}]*\}/g), ["onClick={() => onPress(true)}", "onClick={() => onPress(false)}"]);
  // The page hands it on and calls it nowhere, and works no stage out for itself.
  const page = readFileSync("web/components/shop.tsx", "utf8");
  assert.equal(page.match(/switchShop\(/g)?.length, 1);
  assert.doesNotMatch(page, /onSwitch\(|outageStage|\.outage\b/);
  // The lab has no part in this: its outage is a recording's.
  assert.doesNotMatch(readFileSync("web/components/recovery.tsx", "utf8"), /outage\.tsx|outageStage|switchShop/);
});

// --- S03: what the page keeps --------------------------------------------------------------

test("S03 both views are in the page at once: side by side on a wide screen, one at a time by two real buttons on a narrow one", () => {
  const model = recorded("outage", 3).model;
  const both = draw(OrderViews, {
    customer: React.createElement(CustomerView, { model, product: "icons", asset: "XLM", who: "c", replay: true }),
    merchant: React.createElement(MerchantView, { model, asset: "XLM", who: "m", note: "n", ledgerTag: "l", shopTag: "s" }),
  });
  // Both are drawn whichever is shown, so a change on the side not shown is there when it is switched to.
  assert.match(both, /<div class="views" data-show="customer">/);
  assert.equal(both.match(/class="card panel view view--customer"/g)?.length, 1);
  assert.equal(both.match(/class="card panel view view--merchant"/g)?.length, 1);
  assert.ok(both.indexOf("view--customer") < both.indexOf("view--merchant"));
  // The switch: a labelled group of two buttons that say which is pressed. Buttons take the keyboard by themselves.
  assert.ok(both.includes(`<div class="seg views__switch" role="group" aria-label="${en("views.switch")}">`));
  assert.ok(both.includes(`<button type="button" aria-pressed="true">${en("views.customer")}</button><button type="button" aria-pressed="false">${en("views.merchant")}</button>`));
  // Each view is a labelled region that announces a change.
  assert.match(both, /<section class="card panel view view--customer" aria-labelledby="view-customer" aria-live="polite">/);
  assert.match(both, /<section class="card panel view view--merchant" aria-labelledby="view-merchant" aria-live="polite">/);
  assert.match(both, /<h2 id="view-customer">/);
  assert.match(both, /<h2 id="view-merchant">/);

  // The style sheet: two columns; from 980px down one column, the switch shown and the other view hidden.
  const css = readFileSync("web/styles/app.css", "utf8");
  assert.match(css, /\n\.board \{\s*display: grid;\s*grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\);/);
  assert.match(css, /\n\.views__switch \{\s*display: none;\s*\}/);
  const narrow = css.slice(css.lastIndexOf("@media (max-width: 980px)"));
  assert.match(narrow, /\.views__switch \{\s*display: grid;/);
  assert.match(narrow, /\.views\[data-show="customer"\] \.view--merchant,\s*\.views\[data-show="merchant"\] \.view--customer \{\s*display: none;\s*\}/);
  assert.match(css, /@media \(max-width: 980px\) \{\s*\.goods,\s*\.board \{\s*grid-template-columns: minmax\(0, 1fr\);/);
  // The five steps stand in a row only where there is room for them.
  assert.match(css, /@media \(min-width: 981px\) \{[^@]*\.steps--row \{\s*display: grid;\s*grid-template-columns: repeat\(5, minmax\(0, 1fr\)\);/);
});

test("S03 every line of the two views is written in English and in Indonesian, and none is left over", () => {
  const sources = ["web/components/order-views.tsx", "web/components/shop.tsx", "web/components/recovery.tsx"].map((file) => readFileSync(file, "utf8")).join("\n");
  const used = new Set<string>();
  for (const [, key] of sources.matchAll(/"((?:order|views)\.[\w.-]+)"/g)) used.add(key as string);
  for (const stage of ["awaiting", "partial", "paid_pending", "fulfilled", "review", "expired", "cancelled", "reading", "unknown"]) used.add(`order.c.${stage}`).add(`order.c.${stage}.fine`);
  for (const stage of ["awaiting", "partial", "paid_pending", "fulfilled", "recovered", "review", "expired", "cancelled", "reading", "unknown"]) used.add(`order.m.${stage}`);
  for (const hook of ["none", "received", "refused", "retrying", "review"]) used.add(`order.hook.${hook}`);

  assert.ok(used.size >= 50, `only ${used.size} keys were found`);
  for (const key of used) {
    for (const lang of ["en", "id"] as const) assert.ok((STRINGS[lang][key] ?? "").length > 0, `${key} is missing in ${lang}`);
    // "Invoice" and "Webhook" are the words in both languages; anything else left the same was not translated.
    if (key !== "order.ledger.invoice" && key !== "order.webhook") assert.notEqual(STRINGS.en[key], STRINGS.id[key], `${key} is the same text in both languages`);
    // A value a line names is named in both languages.
    const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
    assert.deepEqual(names(STRINGS.id[key] as string), names(STRINGS.en[key] as string), key);
  }
  const written = Object.keys(STRINGS.en).filter((key) => key.startsWith("order.") || key.startsWith("views."));
  assert.deepEqual(written.filter((key) => !used.has(key)), []);
  // What the shop sells has a name in both languages, for the customer's view.
  for (const product of PRODUCTS) for (const lang of ["en", "id"] as const) assert.ok((STRINGS[lang][`shop.product.${product.id}`] ?? "").length > 0);
});

test("S03 a link may choose the currency and nothing more, and opening or refreshing an order's page places no order", async (t) => {
  // XLM, which the test wallet can pay with at once, unless the link names USDC, exactly. Nothing else in a link is a currency.
  assert.equal(currencyFrom(null), "XLM");
  for (const other of ["", "XLM", "usdc", "Usdc", " USDC", "USDC ", "BTC", "XLM,USDC", "1"]) assert.equal(currencyFrom(other), "XLM", JSON.stringify(other));
  assert.equal(currencyFrom("USDC"), "USDC");
  // The storefront offers them in that order, whatever the shop's answer has first.
  assert.deepEqual(CURRENCY_CHOICES, ["XLM", "USDC"]);
  assert.match(readFileSync("web/components/shop.tsx", "utf8"), /const currencies = CURRENCY_CHOICES\.filter\(\(code\) => catalog\.assets\[code\] !== undefined\);/);

  // What the page asks of the shop's server, by kind of request.
  const asked: { url: string; method: string }[] = [];
  const plain = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = plain;
  });
  const shop = answer(order());
  globalThis.fetch = async (input, init) => {
    asked.push({ url: String(input), method: init?.method ?? "GET" });
    const body = String(input).endsWith("/catalog") ? { products: [] } : shop;
    return new Response(JSON.stringify(body), { status: init?.method === "POST" ? 201 : 200, headers: { "content-type": "application/json" } });
  };
  // Opening the storefront and opening an order, as often as the page is refreshed: reads only.
  for (let n = 0; n < 3; n++) {
    await loadCatalog();
    await loadOrder(shop.id);
  }
  assert.deepEqual([...new Set(asked.map((one) => `${one.method} ${one.url}`))], ["GET /shop-api/catalog", `GET /shop-api/orders/${shop.id}`]);
  // An order is placed by the one call that says so.
  asked.length = 0;
  await placeOrder("icons", "XLM");
  assert.deepEqual(asked, [{ url: "/shop-api/orders", method: "POST" }]);

  // And the page makes that call in one place: the handler of a buy button. No effect, no poll and no link does.
  // A run makes it too, and starts in the handler of its own button (`outage-run.test.ts`).
  const page = readFileSync("web/components/shop.tsx", "utf8");
  assert.equal(page.match(/placeOrder\(/g)?.length, 1);
  assert.match(page, /const buy = async \(product: string\) => \{[^}]*await placeOrder\(product, currency\)/);
  assert.equal(page.match(/\bbuy\(/g)?.length, 1);
  assert.match(page, /onClick=\{\(\) => void buy\(product\.id\)\}/);
  const orderPage = page.slice(page.indexOf("function OrderPage("));
  assert.doesNotMatch(orderPage, /placeOrder|router\.push|method:/);
  // The link's currency reaches the storefront as a starting choice, and only there.
  assert.match(page, /<Storefront preferred=\{currencyFrom\(params\.get\("currency"\)\)\} run=\{run\} asked=\{asked\} \/>/);
  assert.match(page, /useState<Currency>\(preferred\)/);
  assert.equal(page.match(/currencyFrom\(/g)?.length, 1);
  // Nothing in the page signs or sends by itself: a payment starts at the pay flow's own buttons, as before.
  assert.doesNotMatch(page, /signTransaction|sendTransaction|\.submit\(/);
});

// Found on 2026-12-24 by the last review. Only the shop knows its limits, so it answers a refusal in both languages. The page took the
// English one for everybody: on an Indonesian page a run that was one too many ended in an English sentence.
test("F-3 the shop's reason for a refusal is shown in the page's language, for an order, for the outage switch and for an order that is read", async (t) => {
  const plain = globalThis.fetch;
  const page = globalThis as { document?: unknown };
  t.after(() => {
    globalThis.fetch = plain;
    delete page.document;
  });
  const said = {
    error: "The shop was taken offline 8 times in the last hour from your internet connection, as often as one may. Try again in 7 minutes",
    inIndonesian: "Toko sudah dibuat offline 8 kali dalam satu jam terakhir dari koneksi internet Anda, sebanyak yang diizinkan. Coba lagi dalam 7 menit",
  };
  let body: unknown = said;
  globalThis.fetch = async () => Response.json(body, { status: 429 });
  const id = order().id;
  /** What the page puts under "could not", whichever button it was. */
  const shown = () =>
    Promise.all([placeOrder("icons", "XLM"), switchShop(id, true), loadOrder(id)].map((asked) => asked.then(() => "no refusal", reason)));

  for (const [lang, words] of [["en", said.error], ["id", said.inIndonesian]] as const) {
    page.document = { documentElement: { lang } };
    assert.deepEqual(await shown(), [words, words, words], lang);
  }
  // A shop that has the reason in English alone is quoted as it is, and one that gives none by its status. Neither says "undefined".
  body = { error: said.error };
  assert.deepEqual(await shown(), [said.error, said.error, said.error]);
  body = {};
  assert.deepEqual(await shown(), ["HTTP 429", "HTTP 429", "HTTP 429"]);
  // The language is the one the page's own switch sets.
  assert.match(readFileSync("web/hooks/language.tsx", "utf8"), /document\.documentElement\.lang = lang;/);
});

// Found on 2026-12-24 by a review with the keyboard. The button that was pressed made way for a line of text while the shop opened the
// invoice. The focus went with it: after a refusal, whoever uses the keyboard began again at the top of the page.
test("W9 the buy button that was pressed stays the same button, does nothing meanwhile, and so keeps the keyboard's focus", () => {
  const button = (opening: boolean, disabled: boolean) => draw(BuyButton, { label: "Buy for 5.00 XLM", opening, disabled, onClick() {} });
  assert.equal(button(false, false), '<button type="button" class="btn btn--blue" aria-disabled="false">Buy for 5.00 XLM</button>');
  // One order at a time: the others are switched off. The focus is on none of them.
  assert.equal(button(false, true), '<button type="button" class="btn btn--blue" disabled="" aria-disabled="false">Buy for 5.00 XLM</button>');
  assert.equal(button(true, true), `<button type="button" class="btn btn--wait" aria-disabled="true"><i class="spinner"></i>${en("shop.opening")}</button>`);
  // One place draws it, before, meanwhile and after, and a press that comes meanwhile orders nothing.
  const page = readFileSync("web/components/shop.tsx", "utf8");
  assert.match(page, /onClick=\{opening \? undefined : onClick\}/);
  assert.match(page, /<BuyButton\s+label=\{t\("shop\.buy"[^\n]*\}\s+opening=\{buying === product\.id\}\s+disabled=\{busy\}\s+onClick=\{\(\) => void buy\(product\.id\)\}\s+\/>/);
  assert.equal(page.match(/<BuyButton/g)?.length, 1);
});
