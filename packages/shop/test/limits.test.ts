// How much of the demo shop one visitor can have, and what becomes of its
// books when somebody tries to fill them.
//
// Until 24 December 2026 one address could shut the shop for a week: 5,000
// unpaid orders took it 20 hours and stayed for eight days, seven minutes
// used up everybody's outage button, and requests that ordered nothing at all
// counted like orders. Each test here fails without the change that ended it.
//
// The shop's server is the real one, on a local port with its state in a
// temporary folder. Its invoices come from a stand-in and its clock is moved
// by hand. No network.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";

import { clientKey } from "../../reconciler/src/guard.ts";
import type { PaidEvent } from "../../reconciler/src/webhook.ts";
import { signWebhook } from "../../sdk/src/server.ts";
import { Shares, visitorOf } from "../src/allowance.ts";
import { applyPaid, Book, LIMITS, type Order, ordersText, type OrderView, readOrders } from "../src/orders.ts";
import { type Issue, ORDERS_ALL, ORDERS_EACH, startShop } from "../src/shop.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SECRET = "a".repeat(64);
const SITE = "https://shop.example";
const T0 = Date.UTC(2026, 11, 24, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ICONS = '{"product":"icons","currency":"XLM"}';

const iso = (at: number) => new Date(at).toISOString();

/** An unpaid order that was made at `at`. */
const orderAt = (index: number, at: number): Order => ({
  id: index.toString(16).padStart(32, "0"),
  product: "icons",
  currency: "XLM",
  asset: XLM,
  amount: "100000000",
  invoice: String(index),
  address: `W-${index}`,
  details: '{"v":1,"merchant":"Waybill Demo Shop","description":"Shipping icon set"}',
  openTx: "ab".repeat(32),
  createdAt: iso(at),
  expiresAt: iso(at + HOUR),
  delivery: null,
  fulfilledAt: null,
});

/** The event that pays for an order, as the service would send it. */
const eventFor = (order: Pick<Order, "invoice" | "asset" | "amount">): PaidEvent => ({
  id: `${(2000n << 32n) + BigInt(order.invoice)}-0`,
  type: "invoice.paid",
  vault: VAULT,
  invoice: order.invoice,
  asset: order.asset,
  amount: order.amount,
  net: "99500000",
  fee: "500000",
  payout: "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5",
  ledger: 2000,
  tx: BigInt(order.invoice).toString(16).padStart(64, "c"),
  paidAt: "2026-12-24T12:00:05Z",
});

function shippedAt(index: number, at: number): Order {
  const order = orderAt(index, at);
  const event = eventFor(order);
  applyPaid(order, VAULT, event, { at: iso(at), signature: "t=1,v1=00", body: JSON.stringify(event) });
  return order;
}

interface Ask {
  /** The visitor's address, as a proxy in front of the shop reports it. */
  from?: string;
  method?: string;
  body?: string;
  headers?: Record<string, string>;
}

type Answer = Partial<OrderView> & { error?: string; inIndonesian?: string };

/** The shop on a folder of its own, with visitors that the test names by their address. */
async function open(t: TestContext, { seed, issue, local }: { seed?: Order[]; issue?: Issue; local?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "waybill-limits-"));
  const ordersFile = join(dir, "shop-orders.json");
  if (seed !== undefined) writeFileSync(ordersFile, ordersText(seed));
  const clock = { now: T0 };
  const logs: string[] = [];
  let invoices = seed?.length ?? 0;
  const start = () =>
    startShop({
      port: 0,
      stateDir: dir,
      trustProxy: true,
      local,
      site: SITE,
      keys: { vault: VAULT, invoicerSecret: Keypair.random().secret(), webhookSecret: SECRET, webhookUrl: `${SITE}/shop-api/webhook` },
      issue: issue ?? (async () => ({ invoiceId: BigInt(++invoices), txHash: "ab".repeat(32), expiresAt: BigInt((clock.now + HOUR) / 1000) })),
      now: () => clock.now,
      log: (line) => logs.push(line),
    });
  let shop = await start();
  t.after(async () => {
    await shop.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const ask = async (path: string, { from = "192.0.2.1", headers, ...rest }: Ask = {}) => {
    // A connection of its own for each: a server that was started anew may have the port of the one before it.
    const answer = await fetch(`http://127.0.0.1:${shop.port}${path}`, { ...rest, headers: { "X-Real-IP": from, Connection: "close", ...headers } });
    const text = await answer.text();
    const json = (answer.headers.get("content-type") ?? "").includes("json") && text !== "";
    return { status: answer.status, headers: answer.headers, text, body: (json ? JSON.parse(text) : {}) as Answer };
  };
  const order = (from?: string, body = ICONS, headers: Record<string, string> = {}) =>
    ask("/shop-api/orders", { method: "POST", from, body, headers: { "Content-Type": "application/json", ...headers } });
  return {
    dir,
    ordersFile,
    clock,
    logs,
    ask,
    order,
    get server() {
      return shop.server;
    },
    /** How many invoices were opened, those of the seeds left out. */
    opened: () => invoices - (seed?.length ?? 0),
    /** Presses the outage switch of an order. */
    press: (id: string | undefined, from?: string, on = true) =>
      ask(`/shop-api/orders/${id}/outage`, { method: "POST", from, body: JSON.stringify({ on }), headers: { "Content-Type": "application/json" } }),
    /** Brings the shop an event, signed with `secret`. */
    tell: (event: PaidEvent, { from, secret = SECRET }: { from?: string; secret?: string } = {}) => {
      const body = JSON.stringify(event);
      return ask("/shop-api/webhook", { method: "POST", from, body, headers: { "Waybill-Signature": signWebhook(secret, Math.floor(clock.now / 1000), body) } });
    },
    onDisk: () => readOrders(readFileSync(ordersFile, "utf8")),
    restart: async () => {
      await shop.stop();
      shop = await start();
    },
  };
}

/* --------------------------------------------------------- the counting */

test("L01 a visitor has so many in so long, and they come free again one by one", () => {
  const shares = new Shares({ many: 3, perMs: 30 * MINUTE }, [{ many: 100, perMs: DAY }]);
  assert.deepEqual([1, 2, 3].map(() => shares.take("a", T0)), [null, null, null]);
  assert.deepEqual(shares.take("a", T0), { why: "own", many: 3, perMs: 30 * MINUTE, waitMs: 10 * MINUTE });
  assert.equal(shares.take("b", T0), null, "another visitor has their own");
  assert.equal(shares.take("a", T0 + 10 * MINUTE - 1000)?.why, "own");
  assert.equal(shares.take("a", T0 + 10 * MINUTE), null);
  assert.equal(shares.take("a", T0 + 10 * MINUTE)?.why, "own", "one came free, and not three");
  // A clock that is set back gives nothing away, and takes nothing back.
  assert.equal(shares.take("b", T0 - DAY), null);
});

test("L01 whoever is refused by one limit uses up nothing of another, and what came to nothing is given back", () => {
  const shares = new Shares({ many: 2, perMs: DAY }, [{ many: 4, perMs: DAY }]);
  assert.deepEqual([shares.take("a", T0), shares.take("a", T0)], [null, null]);
  for (let n = 0; n < 50; n++) assert.equal(shares.take("a", T0)?.why, "own");
  assert.deepEqual([shares.take("b", T0), shares.take("c", T0)], [null, null], "the fifty took nothing of what is shared");
  // All four are had. Being told so costs a visitor nothing of their own.
  for (let n = 0; n < 50; n++) assert.equal(shares.take("d", T0)?.why, "none");
  shares.giveBack("c", T0);
  assert.equal(shares.take("d", T0), null);
  // Given back, it counts as never had: `c` is still a newcomer, for whom the last ones are kept.
  shares.giveBack("d", T0);
  assert.equal(shares.take("b", T0)?.why, "kept");
  assert.equal(shares.take("c", T0), null);
});

test("L01 a few cannot use up what all share: the last quarter is for visitors who have had none lately", () => {
  const shares = new Shares({ many: 10, perMs: HOUR }, [{ many: 40, perMs: HOUR }]);
  let had = 0;
  for (const visitor of ["a", "b", "c", "d", "e", "f"]) while (shares.take(visitor, T0) === null) had += 1;
  // Six who may have ten each: they get the thirty, and one more for each who came when there were no more than ten left.
  assert.equal(had, 33);
  const newcomers = Array.from({ length: 8 }, (_, n) => shares.take(`new-${n}`, T0));
  assert.deepEqual([newcomers.slice(0, 7), newcomers[7]?.why], [Array(7).fill(null), "none"]);
  // Of several limits in the way, the one to wait for longest is named.
  const both = new Shares({ many: 9, perMs: DAY }, [{ many: 1, perMs: HOUR }, { many: 1, perMs: DAY }]);
  assert.equal(both.take("a", T0), null);
  assert.deepEqual(both.take("b", T0), { why: "none", many: 1, perMs: DAY, waitMs: DAY });
});

test("L01 a visitor is an address, and of IPv6 the /48 a home or an office can be given", () => {
  const visitor = (address: string) => visitorOf(clientKey(address));
  assert.equal(visitor("203.0.113.9"), "203.0.113.9");
  assert.equal(visitor("::ffff:203.0.113.9"), "203.0.113.9");
  assert.notEqual(clientKey("2001:db8:77:1::1"), clientKey("2001:db8:77:2::1"), "the limits of a minute tell them apart");
  assert.equal(visitor("2001:db8:77:1::1"), "2001:db8:77::/48");
  assert.equal(visitor("2001:db8:77:ffff:1:2:3:4"), "2001:db8:77::/48");
  assert.notEqual(visitor("2001:db8:78::1"), visitor("2001:db8:77::1"));
  assert.equal(visitor("::1"), "0:0:0::/48");
});

/* ----------------------------------------------------------- the server */

// Found on 2026-12-24 (F-1): behind a proxy that hands on an address of its own,
// all visitors are one, and nothing the shop wrote down showed it.
test("L01 the log says which network an order was counted for, and nobody's whole address", async (t) => {
  const { order, logs } = await open(t);
  for (const from of ["203.0.113.9", "198.51.100.77", "2001:db8:1:2:3:4:5:6"]) assert.equal((await order(from)).status, 201);
  const counted = logs.flatMap((line) => /^Order .* counted for a visitor from (\S+)$/.exec(line)?.[1] ?? []);
  assert.deepEqual(counted, ["203.0.113.0/24", "198.51.100.0/24", "2001:db8:1::/48"]);
  assert.doesNotMatch(logs.join("\n"), /203\.0\.113\.9|198\.51\.100\.77|2001:db8:1:2/);
});

test("L02 one visitor who orders all day gets their thirty and what comes free, and nobody else is refused one", async (t) => {
  const shop = await open(t);
  let had = 0;
  const refused: number[] = [];
  // Three tries every ten minutes, for the 20 hours in which one address used to fill the book.
  for (let n = 0; n < 120; n++) {
    shop.clock.now += 10 * MINUTE;
    for (let k = 0; k < 3; k++) if ((await shop.order("203.0.113.9")).status === 201) had += 1;
    if (n % 4 === 0 && (await shop.order(`198.51.100.${1 + n / 4}`)).status !== 201) refused.push(n);
  }
  assert.deepEqual(refused, []);
  assert.ok(had >= 30 && had <= 55, `${had} orders for one visitor`);
  assert.equal(shop.onDisk().length, had + 30);
});

test("L02 a request that orders nothing uses up nothing of what visitors share", async (t) => {
  const shop = await open(t);
  const nothing = ["x", "", "[]", "null", "{}", '{"product":"icons"}', '{"product":"nothing","currency":"XLM"}', '{"product":"icons","currency":"EUR"}'];
  const answers = new Set<number>();
  // More than all visitors together may order in an hour, and as many as each client may ask in a minute.
  for (let n = 0; n < 252; n++) answers.add((await shop.order(`203.0.113.${Math.floor(n / 6)}`, nothing[n % nothing.length])).status);
  assert.deepEqual([...answers], [400]);
  assert.equal((await shop.order("192.0.2.7")).status, 201);
  assert.equal((await shop.order("203.0.113.0")).status, 429, "though a client who asks that often waits a little");
  assert.equal(shop.opened(), 1);
});

test("L03 nobody can take the outage button from the others: not one visitor, and not five", async (t) => {
  const shop = await open(t);
  /** Orders and presses for as long as the shop lets them, and says how often it did and what it said then. */
  const pressAll = async (from: string) => {
    for (let had = 0; ; had++) {
      shop.clock.now += 10_000;
      const { body } = await shop.order(from);
      const answer = await shop.press(body.id, from);
      if (answer.status !== 200) return { had, answer };
    }
  };
  const first = await pressAll("203.0.113.1");
  assert.deepEqual([first.had, first.answer.status], [8, 429]);
  assert.match(first.answer.body.error ?? "", /^The shop was taken offline 8 times in the last hour from your internet connection, .* Try again in \d minutes\.$/);
  // An order that had its outage before is brought back and pressed again all the same.
  const last = shop.onDisk().at(-2)?.id;
  assert.deepEqual([(await shop.press(last, "203.0.113.1", false)).status, (await shop.press(last, "203.0.113.1")).status], [200, 200]);

  for (const from of ["203.0.113.2", "203.0.113.3", "203.0.113.4"]) assert.equal((await pressAll(from)).had, 8);
  const fifth = await pressAll("203.0.113.5");
  assert.ok(fifth.had < 8, "the fifth comes to where the last quarter begins");
  assert.match(fifth.answer.body.error ?? "", /^The shop was taken offline too often in the last hour\. Try again in/);
  for (let n = 1; n <= 10; n++) {
    const from = `198.51.100.${n}`;
    const { body } = await shop.order(from);
    assert.deepEqual([(await shop.press(body.id, from)).status, n], [200, n], "what is left is kept for whoever has had none");
  }
});

test("L03 where only this machine can reach the shop, its one visitor may have what is meant for all", async (t) => {
  // `npm run dev`: whoever tries the outage there, or films it, does so more than eight times an hour.
  const shop = await open(t, { local: true });
  for (let n = 0; n < 30; n++) {
    shop.clock.now += 10_000;
    const { body } = await shop.order();
    assert.equal((await shop.press(body.id)).status, 200, `outage ${n + 1}`);
  }
});

test("L04 whoever is refused is told until when, in the site's two languages, and the log names each limit once a minute", async (t) => {
  const shop = await open(t);
  for (let n = 0; n < 30; n++) {
    shop.clock.now += 10_000;
    assert.equal((await shop.order()).status, 201);
  }
  shop.logs.length = 0;
  const refused = await shop.order();
  assert.equal(refused.status, 429);
  assert.deepEqual(refused.body, {
    error: "This shop opens 30 orders a day for one internet connection, and yours has had them. Try again in 44 minutes.",
    inIndonesian: "Toko ini membuka 30 pesanan sehari untuk satu koneksi internet, dan jatah koneksi Anda sudah terpakai. Coba lagi dalam 44 menit.",
  });
  const wait = Number(refused.headers.get("retry-after"));
  assert.ok(wait > 43 * 60 && wait <= 44 * 60, `Retry-After ${wait}`);
  const line = "Turned away: an order: one visitor has had the 30 a day that one may have";
  assert.deepEqual(shop.logs, [line]);

  // A flood leaves the log readable: one line for the rest of the minute, and then how many there were.
  for (let n = 0; n < 5; n++) {
    shop.clock.now += 10_000;
    assert.equal((await shop.order()).status, 429);
  }
  assert.deepEqual(shop.logs, [line]);
  shop.clock.now += MINUTE;
  await shop.order();
  assert.deepEqual(shop.logs, [line, `${line} (and 5 more since this was last said)`]);
  // It says nothing of who that was: the proxy's log does.
  assert.equal(shop.logs.join().includes("192.0.2.1"), false);

  // The same for the limit on requests. The site shows the reason in one line of 160 characters.
  shop.logs.length = 0;
  let last = refused;
  for (let n = 0; n < 7; n++) last = await shop.order("192.0.2.2");
  assert.deepEqual([last.status, last.headers.get("retry-after")], [429, "10"]);
  assert.deepEqual(shop.logs.filter((said) => said.startsWith("Turned away")), ["Turned away: an order: one client asked more than 6 times a minute"]);
  for (const { body } of [refused, last]) for (const said of [body.error, body.inIndonesian]) assert.ok(said !== undefined && said.length <= 160 && !said.includes("\n"));
});

test("L05 an order that Stellar did not open is not counted, and neither is one that found the shop busy", async (t) => {
  let down = true;
  /** What an invoice waits for, while the network takes its time. */
  let ledger = Promise.resolve();
  let invoices = 0;
  const shop = await open(t, {
    issue: async () => {
      if (down) throw new Error("fetch failed");
      await ledger;
      return { invoiceId: BigInt(++invoices), txHash: "ab".repeat(32), expiresAt: BigInt((T0 + DAY) / 1000) };
    },
  });
  for (let n = 0; n < 40; n++) {
    shop.clock.now += 10_000;
    const { status, body } = await shop.order();
    assert.equal(status, 503);
    assert.match(body.inIndonesian ?? "", /^Stellar tidak membuka invoice/);
  }
  down = false;
  assert.equal((await shop.order()).status, 201, "forty that came to nothing are none");

  // Nine at once, and room for eight to wait for their invoice: the first to be answered is the one that is sent away.
  let close = () => {};
  ledger = new Promise((resolve) => (close = resolve));
  const nine = Array.from({ length: 9 }, (_, n) => shop.order(`198.51.100.${n + 1}`));
  const busy = await Promise.race(nine);
  assert.deepEqual([busy.status, busy.body.error, busy.body.inIndonesian], [503, "The shop is busy; try again in a moment", "Toko sedang sibuk; tunggu sebentar, lalu coba lagi"]);
  assert.ok(shop.logs.includes("Turned away: an order: 8 are waiting for their invoice already"));
  close();
  assert.deepEqual((await Promise.all(nine)).map(({ status }) => status).sort(), [...Array(8).fill(201), 503]);
});

/* ------------------------------------------------------------ the books */

test("L06 with everybody who can order and nobody paying, the book still has room, and the oldest make it", () => {
  // As many as all visitors together can have within the time that an unpaid order is surely kept: an hour to pay, and the least grace.
  const shares = new Shares(ORDERS_EACH, ORDERS_ALL);
  const made: number[] = [];
  const surely = HOUR + LIMITS.leastGraceMs;
  for (let at = T0; at <= T0 + surely; at += MINUTE) while (shares.take(`visitor ${made.length}`, at) === null) made.push(at);
  assert.ok(made.length > 1500 && made.length < LIMITS.maxUnpaid / 1.5, `${made.length} orders`);

  // The rest of the book is of the days before. It is full to the last place, and takes the next order all the same.
  const older = Array.from({ length: LIMITS.maxUnpaid - made.length }, (_, n) => orderAt(n + 1, T0 - DAY));
  const orders = [...older, ...made.map((at, n) => orderAt(older.length + n + 1, at))];
  const book = new Book({ network: "test", vault: VAULT }, orders);
  const now = T0 + surely + MINUTE;
  assert.deepEqual([book.list().length, book.full(now), book.list().length], [LIMITS.maxUnpaid, false, LIMITS.maxUnpaid], "looking changes nothing");
  book.add(orderAt(9999, now), now);
  assert.equal(book.list().length, LIMITS.maxUnpaid);
  assert.deepEqual([book.byInvoice("1"), book.byInvoice("2")?.invoice, book.byInvoice("9999")?.invoice], [undefined, "2", "9999"], "the oldest one went");
});

test("L06 an unpaid order goes before its grace is over only to make room, and never in its first two days", () => {
  const limits = { ...LIMITS, keepClosed: 1, maxUnpaid: 3, leastGraceMs: 2 * DAY, graceMs: 8 * DAY };
  const shop = { network: "test", vault: VAULT };
  const invoices = (book: Book) => book.list().map(({ invoice }) => invoice);
  // Paid in time, an order can be reported up to a week late. While there is room it waits for that.
  const calm = new Book(shop, [orderAt(1, T0), orderAt(2, T0)], [], limits);
  calm.add(orderAt(3, T0 + 7 * DAY), T0 + 7 * DAY);
  assert.deepEqual(invoices(calm), ["1", "2", "3"]);
  assert.equal(calm.take(eventFor(orderAt(1, T0)), { at: iso(T0 + 7 * DAY), signature: "", body: "" }).outcome, "fulfilled");

  // Crowded, with all of them young: nothing is dropped, and nothing is taken.
  const crowded = new Book(shop, [orderAt(1, T0), orderAt(2, T0), orderAt(3, T0 + DAY)], [], limits);
  const young = T0 + HOUR + 2 * DAY;
  assert.equal(crowded.full(young), true);
  assert.throws(() => crowded.add(orderAt(4, young), young), /the order book is full/);
  assert.deepEqual(invoices(crowded), ["1", "2", "3"]);
  // Two days after they expired the first two can go, and one does for each new one.
  crowded.add(orderAt(4, young + 1000), young + 1000);
  assert.deepEqual(invoices(crowded), ["2", "3", "4"]);
  // A paid order is never in the way, and never goes.
  crowded.take(eventFor(orderAt(3, T0 + DAY)), { at: iso(young), signature: "", body: "" });
  crowded.add(orderAt(5, young + 2000), young + 2000);
  assert.deepEqual(invoices(crowded), ["2", "3", "4", "5"]);
});

test("L06 a full book is said to the buyer and in the log, opens no invoice, and costs the buyer nothing", async (t) => {
  const shop = await open(t, { seed: Array.from({ length: LIMITS.maxUnpaid }, (_, n) => orderAt(n + 1, T0 - 2 * DAY)) });
  const refused = await shop.order();
  assert.deepEqual([refused.status, refused.body.error, refused.body.inIndonesian], [503, "The shop's order book is full; try again later", "Buku pesanan toko sedang penuh; coba lagi nanti"]);
  assert.ok(shop.logs.includes("Turned away: an order: the book is full of unpaid orders that may not go yet"));
  assert.deepEqual([shop.opened(), shop.onDisk().length], [0, LIMITS.maxUnpaid]);
  shop.clock.now += 2 * HOUR;
  assert.equal((await shop.order()).status, 201, "two hours later the oldest have had their two days");
  assert.equal(shop.onDisk().length, LIMITS.maxUnpaid);
});

test("L07 a restart does not hand the day's orders out again", async (t) => {
  // The 500 of a day and the few that came free meanwhile, had in the last minutes by visitors nobody remembers.
  const shop = await open(t, { seed: Array.from({ length: 510 }, (_, n) => orderAt(n + 1, T0 - 510_000 + n * 1000)) });
  for (const round of ["as it was started", "started again"]) {
    const refused = await shop.order(`198.51.100.${round.length}`);
    assert.equal(refused.status, 429, round);
    assert.match(refused.body.error ?? "", /^The orders this shop opens for all its visitors together are used up for now\. Try again in/);
    await shop.restart();
  }
  assert.ok(shop.logs.includes("Turned away: an order: the 500 a day for all visitors together are used up, and nobody gets one"));
  shop.clock.now += 3 * MINUTE;
  assert.equal((await shop.order()).status, 201, "one comes free every three minutes");
});

test("L07 orders from a clock that was a year ahead do not shut the shop until then", async (t) => {
  const shop = await open(t, { seed: Array.from({ length: 510 }, (_, n) => orderAt(n + 1, T0 + 365 * DAY + n * 1000)) });
  assert.equal((await shop.order()).status, 429);
  shop.clock.now += 3 * MINUTE;
  assert.equal((await shop.order()).status, 201);
});

test("L08 shipped orders the book has no room for keep their file, one by one, and a repeat of their event changes nothing", async (t) => {
  const many = LIMITS.keepShipped + 3;
  const seed = Array.from({ length: many }, (_, n) => shippedAt(n + 1, T0 - 30 * DAY + n * MINUTE));
  const shop = await open(t, { seed });
  const folder = join(shop.dir, "shop-shipped");
  assert.deepEqual(readdirSync(folder).sort(), seed.slice(0, 3).map(({ id, invoice }) => `${invoice}-${id}.json`));
  assert.equal(shop.onDisk().length, LIMITS.keepShipped);

  // Read back through servers that know only what is on disk.
  for (let round = 0; round < 2; round++) {
    for (const order of [seed[0], seed[2], seed[3], seed.at(-1)] as Order[]) {
      const { status, body } = await shop.ask(`/shop-api/orders/${order.id}`);
      assert.deepEqual([status, body.state, body.entitlements, body.invoice], [200, "fulfilled", 1, order.invoice]);
      const file = await shop.ask(`/shop-api/orders/${order.id}/download`);
      assert.ok(file.status === 200 && file.text.includes(eventFor(order).tx), "the file names the payment");
    }
    // The service brings old events again when its own state was put back to an earlier day.
    assert.equal((await shop.tell(eventFor(seed[0] as Order))).status, 204);
    assert.equal(existsSync(join(shop.dir, "shop-inbox.json")), false, "it does not wait for an order that has shipped");
    assert.equal((await shop.press(seed[0]?.id)).status, 409, "and there is nothing left to be offline for");
    await shop.restart();
  }

  // One more ships, and one more makes room for it.
  const { body } = await shop.order();
  assert.equal((await shop.tell(eventFor(body as Order))).status, 204);
  assert.deepEqual([readdirSync(folder).length, shop.onDisk().length], [4, LIMITS.keepShipped]);

  // A damaged file is one order's trouble, and the log does not give the order away.
  writeFileSync(join(folder, `1-${seed[0]?.id}.json`), "[{");
  assert.equal((await shop.ask(`/shop-api/orders/${seed[0]?.id}`)).status, 500);
  assert.equal((await shop.ask(`/shop-api/orders/${seed[1]?.id}`)).status, 200);
  assert.equal((await shop.tell(eventFor(seed[0] as Order))).status, 204, "a repeat of its event does not hold up the ones behind it");
  assert.ok(shop.logs.some((line) => line.includes("cannot be used")));
  assert.equal(shop.logs.some((line) => /[0-9a-f]{32}\b/.test(line.replace(/[0-9a-f]{64}/g, ""))), false);
});

/* --------------------------------------------------------- the webhook */

test("L09 deliveries that are not this shop's use up nothing of what its own need", async (t) => {
  const shop = await open(t);
  const { body } = await shop.order();
  const event = eventFor(body as Order);
  // The service tells every shop from one address. Anyone can register a vault with it and name this shop as its webhook.
  const service = "203.0.113.200";
  const answers: number[] = [];
  for (let n = 0; n < 62; n++) answers.push((await shop.tell(event, { from: service, secret: "b".repeat(64) })).status);
  assert.deepEqual([answers.slice(0, 60).every((status) => status === 401), answers.slice(60)], [true, [429, 429]]);
  assert.ok(shop.logs.includes("Turned away: a webhook: one client sent more than 60 a minute whose signature does not check out"));
  assert.equal((await shop.tell(event, { from: service })).status, 204);
  assert.equal((await shop.ask(`/shop-api/orders/${body.id}`)).body.state, "fulfilled");
});

test("L09 a repeat is written down twenty times, and after that acknowledged and nothing more", async (t) => {
  const shop = await open(t);
  const { body } = await shop.order();
  const event = eventFor(body as Order);
  for (let n = 0; n < 21; n++) assert.equal((await shop.tell(event)).status, 204);
  const before = { text: readFileSync(shop.ordersFile, "utf8"), written: statSync(shop.ordersFile).mtimeMs };
  assert.equal(shop.onDisk()[0]?.delivery?.times, 21);
  // Whoever holds the order's link reads the signed event there, and each count writes the whole book.
  for (let n = 0; n < 5; n++) assert.equal((await shop.tell(event)).status, 204);
  assert.deepEqual({ text: readFileSync(shop.ordersFile, "utf8"), written: statSync(shop.ordersFile).mtimeMs }, before);
  assert.equal((await shop.ask(`/shop-api/orders/${body.id}`)).body.entitlements, 1);
});

/* ------------------------------------------------- pages of other sites */

test("L10 a page of another site cannot order through its visitors, and the shop's own page can, on whatever port it is", async (t) => {
  const shop = await open(t);
  // What a browser sends without asking first: no JSON type, and the page's origin.
  const plain = { "Content-Type": "text/plain;charset=UTF-8" };
  for (const origin of ["https://evil.example", "https://shop.example.evil.example", "http://shop.example", "https://shop.example:8443", "null"]) {
    const refused = await shop.order("192.0.2.3", ICONS, { ...plain, Origin: origin });
    assert.deepEqual([refused.status, refused.body.error, refused.headers.get("access-control-allow-origin")], [403, "Orders are placed from the shop's own page", null], origin);
  }
  assert.equal(shop.opened(), 0);
  assert.ok(shop.logs.includes("Turned away: a page of another site than https://shop.example, which is the one this shop was started for"));
  // They were not even counted against the visitor whose browser it was.
  for (let n = 0; n < 6; n++) assert.equal((await shop.order("192.0.2.3")).status, 201);

  const own = await shop.order("192.0.2.4", ICONS, { Origin: SITE });
  assert.deepEqual([own.status, own.headers.get("access-control-allow-origin"), own.headers.get("vary")], [201, SITE, "Origin"]);
  // Asked first, as a browser does for JSON: the shop's own page is let in, and no other.
  const preflight = (origin: string) => shop.ask("/shop-api/orders", { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST" } });
  const [ours, theirs] = [await preflight(SITE), await preflight("https://evil.example")];
  assert.deepEqual([ours.headers.get("access-control-allow-origin"), ours.headers.get("access-control-allow-headers")], [SITE, "Content-Type, Waybill-Signature"]);
  assert.equal(theirs.headers.get("access-control-allow-origin"), null);
  // Nor can another site's page switch an order's server off, or read what the shop says of it.
  const press = await shop.ask(`/shop-api/orders/${own.body.id}/outage`, { method: "POST", body: '{"on":true}', headers: { ...plain, Origin: "https://evil.example" } });
  const read = await shop.ask(`/shop-api/orders/${own.body.id}`, { headers: { Origin: "https://evil.example" } });
  assert.deepEqual([press.status, read.headers.get("access-control-allow-origin")], [403, null]);
});

test("L10 a shop is started for a site, whose address says how it is reached", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "waybill-limits-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const start = (site: string, origins?: string[]) =>
    startShop({
      port: 0,
      stateDir: dir,
      site,
      origins,
      keys: { vault: VAULT, invoicerSecret: Keypair.random().secret(), webhookSecret: SECRET, webhookUrl: `${SITE}/shop-api/webhook` },
      issue: async () => ({ invoiceId: 1n, txHash: "ab".repeat(32), expiresAt: 1n }),
      log: () => undefined,
    });
  // The origin of `localhost:5173` is the word "null", and so is that of a frame a browser keeps from having one.
  for (const site of ["shop.example", "localhost:5173", "file:///shop", ""]) await assert.rejects(start(site), /is not the address of a site: write it with https:\/\/ or http:\/\//, site);
  // `npm run dev` is opened under two addresses, and a slash or a path behind them is no other site.
  const shop = await start("http://localhost:5173/", ["http://127.0.0.1:5173/shop/"]);
  t.after(shop.stop);
  for (const origin of ["http://localhost:5173", "http://127.0.0.1:5173"]) {
    const answer = await fetch(`http://127.0.0.1:${shop.port}/shop-api/catalog`, { headers: { Origin: origin, Connection: "close" } });
    assert.equal(answer.headers.get("access-control-allow-origin"), origin);
  }
});

test("L11 a request that is cut off leaves no order's whole id in the log", async (t) => {
  const shop = await open(t);
  const { body } = await shop.order();
  const socket = connect((shop.server.address() as AddressInfo).port, "127.0.0.1");
  // Hung up once the server waits for the rest of it.
  shop.server.once("request", () => setImmediate(() => socket.destroy()));
  socket.write(`POST /shop-api/orders/${body.id}/outage HTTP/1.1\r\nHost: shop\r\nContent-Length: 100\r\n\r\n{`);
  const limit = Date.now() + 5000;
  const failed = () => shop.logs.find((line) => line.startsWith("Request POST /shop-api/orders/"));
  while (failed() === undefined && Date.now() < limit) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(failed(), `Request POST /shop-api/orders/${body.id?.slice(0, 8)}…/outage failed: aborted`);
});
