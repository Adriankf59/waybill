import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";

import { signatureHeader, type PaidEvent } from "../../reconciler/src/webhook.ts";
import { goodsFile } from "../src/goods.ts";
import {
  applyPaid,
  MAX_AGE_SECONDS,
  Book,
  LIMITS,
  type Order,
  orderView,
  parseOrders,
  PRODUCTS,
  readPaidEvent,
  signedByWaybill,
} from "../src/orders.ts";
import { parseShopKeys } from "../src/setup.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const OTHER_VAULT = "CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU";
const ASSET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SECRET = "a".repeat(64);
const NOW = 1_800_000_000;

const order = (over: Partial<Order> = {}): Order => ({
  id: "0123456789abcdef0123456789abcdef",
  product: "icons",
  currency: "XLM",
  asset: ASSET,
  amount: "100000000",
  invoice: "7",
  address: "WAT6N25U",
  details: '{"v":1,"merchant":"Waybill Demo Shop","description":"Shipping icon set"}',
  openTx: "ab".repeat(32),
  createdAt: "2026-12-20T10:00:00.000Z",
  expiresAt: "2026-12-20T11:00:00.000Z",
  delivery: null,
  fulfilledAt: null,
  ...over,
});

const paid = (over: Partial<PaidEvent> = {}): PaidEvent => ({
  id: "26984476361957376-1",
  type: "invoice.paid",
  vault: VAULT,
  invoice: "7",
  asset: ASSET,
  amount: "100000000",
  net: "99500000",
  fee: "500000",
  payout: "GAJPOXLHTCNRBTTFD5NOERYP5LDZMOGJACRJ4BBCSFWNFI55FBS2BOBX",
  ledger: 6282851,
  tx: "cd".repeat(32),
  paidAt: "2026-12-20T10:05:11Z",
  ...over,
});

const received = (body: string) => ({ at: "2026-12-20T10:05:13.000Z", signature: "t=1,v1=00", body });

test("a webhook is believed only with the service's signature over its exact body", () => {
  const body = JSON.stringify(paid());
  const header = signatureHeader(SECRET, NOW, body);
  assert.equal(signedByWaybill(header, body, SECRET, NOW), true);
  assert.equal(signedByWaybill(header, `${body} `, SECRET, NOW), false, "a changed body");
  assert.equal(signedByWaybill(header, body, "b".repeat(64), NOW), false, "another secret");
  assert.equal(signedByWaybill(undefined, body, SECRET, NOW), false, "no header");
  assert.equal(signedByWaybill("t=1,v1=zz", body, SECRET, NOW), false, "not a signature");
  // A signature of the right length that is simply wrong must not throw.
  assert.equal(signedByWaybill(`t=${NOW},v1=${"0".repeat(64)}`, body, SECRET, NOW), false);
});

test("a signed webhook goes stale: one seen on the wire cannot be sent again much later", () => {
  const body = JSON.stringify(paid());
  const header = signatureHeader(SECRET, NOW, body);
  assert.equal(signedByWaybill(header, body, SECRET, NOW + MAX_AGE_SECONDS), true);
  assert.equal(signedByWaybill(header, body, SECRET, NOW + MAX_AGE_SECONDS + 1), false);
  // The time is part of what is signed, so it cannot be moved forward either.
  const mac = createHmac("sha256", SECRET).update(`${NOW}.${body}`).digest("hex");
  assert.equal(signedByWaybill(`t=${NOW + 1000},v1=${mac}`, body, SECRET, NOW + 1000), false);
});

test("only a whole invoice.paid event is read from a body", () => {
  assert.deepEqual(readPaidEvent(JSON.stringify(paid())), paid());
  assert.equal(readPaidEvent("not json"), null);
  assert.equal(readPaidEvent("[]"), null);
  assert.equal(readPaidEvent(JSON.stringify({ ...paid(), type: "invoice.refunded" })), null);
  assert.equal(readPaidEvent(JSON.stringify({ ...paid(), vault: "C123" })), null);
  assert.equal(readPaidEvent(JSON.stringify({ ...paid(), amount: "1e9" })), null);
  assert.equal(readPaidEvent(JSON.stringify({ ...paid(), tx: "--><script>" })), null);
  assert.equal(readPaidEvent(JSON.stringify({ ...paid(), paidAt: "yesterday -->" })), null);
  const { fee: _fee, ...withoutFee } = paid();
  assert.equal(readPaidEvent(JSON.stringify(withoutFee)), null);
});

test("the first verified event ships the order, and a repeat ships nothing more", () => {
  const mine = order();
  const body = JSON.stringify(paid());
  assert.equal(applyPaid(mine, VAULT, paid(), received(body)), "fulfilled");
  assert.equal(mine.fulfilledAt, "2026-12-20T10:05:13.000Z");
  assert.equal(mine.delivery?.times, 1);
  assert.equal(applyPaid(mine, VAULT, paid(), { ...received(body), at: "2026-12-20T10:09:00.000Z" }), "repeat");
  assert.equal(mine.fulfilledAt, "2026-12-20T10:05:13.000Z", "the first delivery stands");
  assert.equal(mine.delivery?.times, 2);
});

test("an event about another vault, asset or amount releases nothing", () => {
  for (const wrong of [paid({ vault: OTHER_VAULT }), paid({ asset: OTHER_VAULT }), paid({ amount: "1" }), paid({ invoice: "8" })]) {
    const mine = order();
    assert.equal(applyPaid(mine, VAULT, wrong, received("{}")), "mismatch");
    assert.equal(mine.fulfilledAt, null);
    assert.equal(mine.delivery, null);
  }
  assert.equal(applyPaid(undefined, VAULT, paid(), received("{}")), "unknown");
});

test("orders are found by id and by invoice, and only ones nobody can pay any more are ever forgotten", () => {
  const shop = { network: "Test SDF Network ; September 2015", vault: VAULT };
  const limits = { ...LIMITS, keepClosed: 1 };
  const NOW = Date.parse("2026-12-20T10:00:00.000Z");
  const longAgo = "2026-11-01T00:00:00.000Z";
  const book = new Book(shop, [], [], limits);
  book.add(order({ id: "1".repeat(32), invoice: "1", expiresAt: longAgo }), NOW);
  book.add(order({ id: "2".repeat(32), invoice: "2", expiresAt: longAgo }), NOW);
  book.add(order({ id: "3".repeat(32), invoice: "3" }), NOW); // still payable
  book.add(order({ id: "4".repeat(32), invoice: "4", expiresAt: longAgo, fulfilledAt: longAgo, delivery: { eventId: "1-0", receivedAt: longAgo, signature: "", body: "{}", times: 1 } }), NOW);
  book.prune(NOW);
  // Two orders are long expired and unpaid; one of those may stay. The payable one and the paid one are not candidates.
  assert.equal(book.get("1".repeat(32)), undefined);
  assert.equal(book.byInvoice("1"), undefined);
  assert.equal(book.byInvoice("3")?.id, "3".repeat(32));
  assert.deepEqual(book.list().map((entry) => entry.invoice), ["2", "3", "4"]);
  // Inside its grace an expired order is kept whatever the count: its payment may be reported late.
  const fresh = new Book(shop, [], [], limits);
  for (const id of ["5", "6", "7"]) fresh.add(order({ id: id.repeat(32), invoice: id, expiresAt: "2026-12-19T00:00:00.000Z" }), NOW);
  assert.equal(fresh.list().length, 3);
});

test("the orders file survives a round trip, and a damaged entry is dropped", () => {
  const shipped = order({ id: "f".repeat(32), invoice: "9" });
  applyPaid(shipped, VAULT, paid({ invoice: "9" }), received(JSON.stringify(paid({ invoice: "9" }))));
  const text = JSON.stringify([order(), shipped, { ...order(), id: "nope" }, "junk", { ...order(), openTx: 5 }]);
  assert.deepEqual(parseOrders(text), [order(), shipped]);
  assert.deepEqual(parseOrders("{}"), []);
  assert.deepEqual(parseOrders("not json"), []);
});

test("an order read from disk is shipped only if the webhook that paid for it is there", () => {
  const forged = { ...order(), fulfilledAt: "2026-12-20T10:05:13.000Z" };
  assert.equal(parseOrders(JSON.stringify([forged]))[0]?.fulfilledAt, null);
});

test("the buyer's view carries a pay link with the invoice's details, and a download only once paid", () => {
  const mine = order();
  const open = orderView(mine, VAULT, "https://waybill.example");
  const link = new URL(open.payLink);
  assert.equal(link.origin + link.pathname, "https://waybill.example/pay/");
  assert.equal(link.searchParams.get("vault"), VAULT);
  assert.equal(link.searchParams.get("id"), "7");
  assert.equal(Buffer.from(link.searchParams.get("d") ?? "", "base64url").toString(), mine.details);
  assert.equal(open.download, null);

  applyPaid(mine, VAULT, paid(), received(JSON.stringify(paid())));
  assert.equal(orderView(mine, VAULT, "https://waybill.example").download, `/shop-api/orders/${mine.id}/download`);
});

test("every product has a price in both currencies and a file that names the payment", () => {
  for (const product of PRODUCTS) {
    assert.ok(product.prices.USDC > 0n && product.prices.XLM > 0n, product.id);
    const file = goodsFile(order({ product: product.id }), paid());
    assert.ok(file !== null, product.id);
    assert.match(file.name, /^waybill-demo-[a-z]+\.svg$/);
    assert.match(file.body, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.ok(file.body.includes(`transaction ${"cd".repeat(32)}`), "the licence names the settlement");
    assert.equal(/<script|onload=|href=/i.test(file.body), false);
  }
  assert.equal(goodsFile(order({ product: "nothing" }), paid()), null);
});

test("shop.json is whole only with a vault, a checkout key and a webhook", () => {
  const keys = parseShopKeys({
    vault: VAULT,
    invoicerSecret: Keypair.random().secret(),
    webhookSecret: SECRET,
    webhookUrl: "https://waybill.example/shop-api/webhook",
  });
  assert.equal(keys.vault, VAULT);
  assert.ok(keys.invoicerSecret !== undefined);
  assert.equal(parseShopKeys({ vault: "nope", invoicerSecret: "S123" }).vault, undefined);
  assert.equal(parseShopKeys({ vault: "nope", invoicerSecret: "S123" }).invoicerSecret, undefined);
});
