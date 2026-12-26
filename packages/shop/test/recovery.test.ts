// Payment recovery, end to end and on one machine: a vault made of fixtures
// (`SimLedger`), the real delivery engine, the real shop server on a local
// port with its state in a temporary folder, and a clock the test moves by
// hand. No network, no key that holds anything, no sleeping.
//
// "Restart" means a new server (or a new engine) that knows only what the
// old one wrote to disk. Each scenario of the stage-1 matrix is named by its
// id, R01 to R15.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Keypair, Networks } from "@stellar/stellar-sdk";

import { Deliveries, HOOK_RETRY_MS, parseWebhook, type StoredWebhook } from "../../reconciler/src/delivery.ts";
import { backupOf, writeFileAtomic } from "../../reconciler/src/store.ts";
import { signatureHeader, type PaidEvent } from "../../reconciler/src/webhook.ts";
import type { LedgerRange, RawEvent } from "../../sdk/src/index.ts";
import { type Order, type OrderView, OUTAGE_REFUSALS, PRODUCTS, readInbox, readOrders } from "../src/orders.ts";
import type { ShopKeys } from "../src/setup.ts";
import { startShop, type Issue } from "../src/shop.ts";
import { SimLedger } from "../src/sim.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const OTHER_VAULT = "CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const SECRET = "a".repeat(64);
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
/** What the icon set costs in XLM, in stroops. */
const PRICE = PRODUCTS[0]?.prices.XLM ?? 0n;

type Step = "pass" | "503" | "drop-after";

// A shop that is restarted and comes up on the port it had would be handed
// the next request on a connection kept open to its old self, and that
// request fails with ECONNRESET about half the time. No scenario is about
// that, so every request here gets a connection of its own.
const fetchOnce = (url: string, init: RequestInit = {}) =>
  fetch(url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Connection: "close" } });

const listening = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

/**
 * Everything one scenario needs. The sender posts to a small local proxy,
 * which passes each request on to the shop unless the scenario's plan says
 * to answer 503 instead, or to pass it on and then hang up without an
 * answer. The outage is the proxy's alone: no control of the shop is used.
 */
async function rig(t: TestContext, options: { issue?: Issue; seed?: Order[]; recorded?: { ranges: LedgerRange[]; own: RawEvent[] } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "waybill-recovery-"));
  const clock = { now: T0 };
  const ledger = new SimLedger(VAULT, () => clock.now);
  const keys: ShopKeys = { vault: VAULT, invoicerSecret: Keypair.random().secret(), webhookSecret: SECRET, webhookUrl: "http://127.0.0.1/" };
  const logs: string[] = [];
  const ordersFile = join(dir, "shop-orders.json");
  const inboxFile = join(dir, "shop-inbox.json");
  if (options.seed !== undefined) writeFileSync(ordersFile, JSON.stringify(options.seed));

  const open = () =>
    startShop({
      port: 0,
      stateDir: dir,
      keys,
      site: "http://localhost:5173",
      // A request that names no visitor counts by its own address, which here is the same for all of them.
      trustProxy: true,
      issue: options.issue ?? (async (invoice) => ledger.issue(invoice)),
      now: () => clock.now,
      log: (line) => logs.push(line),
    });
  let shop = await open();
  const shopUrl = () => `http://127.0.0.1:${shop.port}`;

  const plan: Step[] = [];
  const seen: Step[] = [];
  const proxy = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const step = plan.shift() ?? "pass";
    seen.push(step);
    if (step === "503") return response.writeHead(503).end();
    const answer = await fetchOnce(`${shopUrl()}/shop-api/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Waybill-Signature": String(request.headers["waybill-signature"] ?? "") },
      body,
    });
    // The shop has dealt with it. The sender never hears.
    if (step === "drop-after") return request.socket.destroy();
    response.writeHead(answer.status).end();
  });
  const proxyUrl = `http://127.0.0.1:${await listening(proxy)}/hook`;

  // The sender's own state file, as the service keeps one.
  const senderFile = join(dir, "sender.json");
  writeFileAtomic(senderFile, JSON.stringify({ [VAULT]: { url: proxyUrl, secret: SECRET, after: `${(999n << 32n).toString()}-0` } }));
  const senderLogs: string[] = [];
  const startSender = () => {
    const stored = JSON.parse(readFileSync(senderFile, "utf8")) as Record<string, unknown>;
    const hooks: Record<string, StoredWebhook> = {};
    for (const [id, value] of Object.entries(stored)) {
      const hook = parseWebhook(value);
      assert.ok(hook !== null, "the sender's file reads back");
      hooks[id] = hook;
    }
    const engine = new Deliveries(hooks, {
      ownEvents: async (_id, fromLedger) => ledger.scan(fromLedger),
      invoice: async (_id, invoiceId) => ledger.read(invoiceId),
      post: async (url, headers, body) => (await fetchOnce(url, { method: "POST", headers, body })).status,
      recorded: () => options.recorded ?? null,
      now: () => clock.now,
      save: () => writeFileAtomic(senderFile, JSON.stringify(hooks)),
      log: (line) => senderLogs.push(line),
    });
    return { engine, hooks };
  };
  let sender = startSender();

  t.after(async () => {
    await shop.stop();
    await new Promise<void>((resolve) => {
      proxy.close(() => resolve());
      proxy.closeAllConnections();
    });
    rmSync(dir, { recursive: true, force: true });
  });

  const json = async <T>(path: string, init?: RequestInit) => {
    const response = await fetchOnce(`${shopUrl()}${path}`, init);
    return { status: response.status, body: (response.status === 204 ? null : await response.json()) as T };
  };
  /** Places an order over HTTP, as the shop page does. */
  const place = (product = "icons", currency = "XLM") =>
    json<OrderView & { error?: string }>("/shop-api/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product, currency }),
    });
  return {
    dir,
    clock,
    ledger,
    logs,
    senderLogs,
    plan,
    seen,
    ordersFile,
    inboxFile,
    get sender() {
      return sender.engine;
    },
    get hook() {
      return sender.hooks[VAULT] as StoredWebhook;
    },
    /** A new shop server that knows only what is on disk. */
    restartShop: async () => {
      await shop.stop();
      shop = await open();
    },
    /** A new delivery engine that knows only what is on disk. */
    restartSender: () => {
      sender = startSender();
    },
    stopShop: () => shop.stop(),
    openShop: open,
    place,
    order: async (product = "icons", currency = "XLM") => {
      const made = await place(product, currency);
      assert.equal(made.status, 201);
      return made.body;
    },
    view: async (id: string) => (await json<OrderView>(`/shop-api/orders/${id}`)).body,
    /** Presses the outage switch of an order, as its page does, from the address of `visitor` if one is given. Anything but a boolean is sent as it is. */
    outage: (id: string, on: unknown, visitor?: string) =>
      json<OrderView & { error?: string }>(`/shop-api/orders/${id}/outage`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(visitor === undefined ? {} : { "X-Real-IP": visitor }) },
        body: typeof on === "string" ? on : JSON.stringify({ on }),
      }),
    download: async (id: string) => (await fetchOnce(`${shopUrl()}/shop-api/orders/${id}/download`)).status,
    /** Posts a body straight to the shop, signed with `secret` at the clock's time unless told otherwise. */
    post: async (event: Partial<PaidEvent> | string, secret = SECRET, at = clock.now) => {
      const body = typeof event === "string" ? event : JSON.stringify(event);
      const response = await fetchOnce(`${shopUrl()}/shop-api/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Waybill-Signature": signatureHeader(secret, Math.floor(at / 1000), body) },
        body,
      });
      return response.status;
    },
    /** One round of the sender, as the service runs one after every pass over the vault. */
    round: (paidJustNow = false) => sender.engine.deliver(VAULT, paidJustNow),
    /** What a new process would find on disk. A file that was never written is an empty one. */
    disk: () => {
      const stored = <T>(file: string, parse: (text: string) => T[]): T[] => {
        try {
          return parse(readFileSync(file, "utf8"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
      };
      return { orders: stored(ordersFile, readOrders), inbox: stored(inboxFile, readInbox) };
    },
  };
}

/** An event as the service would send it for `order`, with what was asked and nothing more paid. */
const eventFor = (order: Pick<Order, "invoice" | "asset" | "amount">, overrides: Partial<PaidEvent> = {}): PaidEvent => ({
  id: `${(2000n << 32n).toString()}-0`,
  type: "invoice.paid",
  vault: VAULT,
  invoice: order.invoice,
  asset: order.asset,
  amount: order.amount,
  net: ((BigInt(order.amount) * 199n) / 200n).toString(),
  fee: (BigInt(order.amount) / 200n).toString(),
  payout: "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5",
  ledger: 2000,
  tx: "cd".repeat(32),
  paidAt: "2026-12-20T12:00:05Z",
  ...overrides,
});

const seeded = (index: number, overrides: Partial<Order> = {}): Order => ({
  id: index.toString(16).padStart(32, "0"),
  product: "icons",
  currency: "XLM",
  asset: XLM,
  amount: PRICE.toString(),
  invoice: String(index),
  address: `W-${index}`,
  details: '{"v":1,"merchant":"Waybill Demo Shop","description":"Shipping icon set"}',
  openTx: "ab".repeat(32),
  createdAt: new Date(T0 - 60_000).toISOString(),
  expiresAt: new Date(T0 + 3_600_000).toISOString(),
  delivery: null,
  fulfilledAt: null,
  ...overrides,
});

test("R01: a payment of exactly what was asked is one settlement, one entitlement and a download", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  assert.deepEqual([order.state, order.entitlements, await world.download(order.id)], ["pending", 0, 402]);

  assert.deepEqual(world.ledger.pay(BigInt(order.invoice), PRICE), { status: "Paid" });
  await world.round(true);

  const paid = await world.view(order.id);
  assert.deepEqual([paid.state, paid.entitlements, paid.attempts], ["fulfilled", 1, 1]);
  assert.equal(await world.download(order.id), 200);
  assert.deepEqual(paid.paid, { asked: PRICE.toString(), received: PRICE.toString(), net: ((PRICE * 199n) / 200n).toString(), fee: (PRICE / 200n).toString() });
  const names = world.ledger.all().map((event) => event.topics[0]);
  assert.deepEqual(names, ["invoice_created", "invoice_settled", "invoice_paid"]);

  // A new process reads the same from disk.
  await world.restartShop();
  assert.deepEqual([(await world.view(order.id)).state, world.disk().orders.filter((entry) => entry.fulfilledAt !== null).length], ["fulfilled", 1]);
});

test("R02: 40% and then 60% of the price give no entitlement before it is paid, and exactly one after", async (t) => {
  const world = await rig(t);
  const order = await world.order();

  assert.deepEqual(world.ledger.pay(BigInt(order.invoice), (PRICE * 40n) / 100n), { status: "Partial" });
  await world.round(true);
  world.clock.now += 5 * 60_000;
  await world.round();
  assert.deepEqual([(await world.view(order.id)).state, (await world.view(order.id)).entitlements, await world.download(order.id)], ["pending", 0, 402]);
  assert.equal(world.seen.length, 0, "a part payment is not reported to the shop at all");

  assert.deepEqual(world.ledger.pay(BigInt(order.invoice), (PRICE * 60n) / 100n), { status: "Paid" });
  await world.round(true);
  const paid = await world.view(order.id);
  assert.deepEqual([paid.state, paid.entitlements, paid.attempts], ["fulfilled", 1, 1]);
  assert.equal(paid.paid?.received, PRICE.toString());
  assert.equal(world.disk().orders.filter((entry) => entry.fulfilledAt !== null).length, 1);
});

test("R03: a receiver that answers 503 twice and then takes the event gets three tries, and the order one entitlement", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  world.ledger.pay(BigInt(order.invoice), PRICE);
  world.plan.push("503", "503");

  const tries: number[] = [];
  const watch = async (paidJustNow: boolean) => {
    const before = world.seen.length;
    await world.round(paidJustNow);
    if (world.seen.length > before) tries.push(world.clock.now - T0);
  };
  await watch(true);
  assert.equal((await world.view(order.id)).state, "pending");
  // The service looks every three seconds. Only the rounds the backoff allows send anything.
  for (let step = 0; step < 6; step++) {
    world.clock.now += 3000;
    await watch(false);
  }
  assert.deepEqual(tries, [0, 6000, 18_000]);
  assert.deepEqual(world.seen, ["503", "503", "pass"]);
  const paid = await world.view(order.id);
  assert.deepEqual([paid.state, paid.entitlements, paid.attempts], ["fulfilled", 1, 1], "the shop saw it once: the two 503s never reached it");
});

test("R04: a timeout after the receiver stored the event is tried again and acknowledged, without a second entitlement", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  world.ledger.pay(BigInt(order.invoice), PRICE);
  world.plan.push("drop-after");

  await world.round(true);
  const first = await world.view(order.id);
  assert.equal(first.state, "fulfilled", "the shop has it");
  assert.equal(world.sender.status(VAULT).failing, true, "the sender does not know that");

  world.clock.now += HOOK_RETRY_MS;
  await world.round();
  assert.equal(world.sender.status(VAULT).failing, false);
  const second = await world.view(order.id);
  assert.deepEqual([second.entitlements, second.attempts, second.fulfilledAt], [1, 2, first.fulfilledAt], "a repeat is counted and changes nothing else");
  await world.restartShop();
  assert.equal(world.disk().orders.filter((entry) => entry.fulfilledAt !== null).length, 1);
});

test("R05: sender and receiver both restart in the middle, and the work carries on from disk", async (t) => {
  const world = await rig(t);
  const first = await world.order("icons");
  const second = await world.order("label");
  world.ledger.pay(BigInt(first.invoice), PRICE);
  await world.round(true);
  assert.equal((await world.view(first.id)).state, "fulfilled");

  world.ledger.pay(BigInt(second.invoice), BigInt(second.amount));
  world.plan.push("503");
  await world.round(true); // the second order's event is on its way and not acknowledged

  await world.restartShop();
  world.restartSender();
  await world.round();

  const views = [await world.view(first.id), await world.view(second.id)];
  assert.deepEqual(views.map((view) => [view.state, view.entitlements, view.attempts]), [
    ["fulfilled", 1, 1],
    ["fulfilled", 1, 1],
  ]);
  assert.equal(world.seen.filter((step) => step === "pass").length, 2, "neither event was sent to the shop twice");
  assert.deepEqual(world.disk().orders.map((entry) => entry.fulfilledAt !== null), [true, true]);
});

test("R06: an invoice the node cannot find for a moment holds its event back, and the event goes out when it can", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  world.ledger.pay(BigInt(order.invoice), PRICE);
  world.ledger.hidden.add(BigInt(order.invoice));

  await world.round(true);
  assert.equal(world.seen.length, 0);
  assert.equal((await world.view(order.id)).state, "pending");

  world.ledger.hidden.clear();
  world.clock.now += HOOK_RETRY_MS;
  await world.round();
  assert.deepEqual([(await world.view(order.id)).state, world.seen.length], ["fulfilled", 1]);
});

test("R07: a valid event that comes before its order is kept, and ships the order once the order is there", async (t) => {
  // The invoice is opened and paid before the shop has written the order down.
  let opened: Awaited<ReturnType<Issue>> | null = null;
  const world = await rig(t, { issue: async () => opened as Awaited<ReturnType<Issue>> });
  opened = world.ledger.issue({ asset: XLM, amount: PRICE });
  world.ledger.pay(opened.invoiceId, PRICE);

  await world.round(true);
  assert.equal(world.sender.status(VAULT).failing, false, "the shop took it: it is on disk there");
  await world.restartShop();
  assert.deepEqual(world.disk().inbox.map((entry) => [entry.status, entry.reason, entry.event.invoice]), [["waiting", "no-order", "1"]]);

  const order = await world.order();
  assert.deepEqual([order.invoice, order.state, order.entitlements], ["1", "fulfilled", 1]);
  assert.equal(await world.download(order.id), 200);
  await world.restartShop();
  assert.deepEqual([world.disk().inbox.length, (await world.view(order.id)).state], [0, "fulfilled"]);
});

test("R08: an event that names another amount, asset or vault opens no download, and the reason is on record", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  const cases: [Partial<PaidEvent>, string][] = [
    [{ id: "1-0", amount: "1" }, "other-amount"],
    [{ id: "2-0", asset: USDC }, "other-asset"],
    [{ id: "3-0", vault: OTHER_VAULT }, "other-vault"],
  ];
  for (const [change] of cases) assert.equal(await world.post(eventFor(order, change)), 204, "taken: it is on record, and sending it again would change nothing");

  const view = await world.view(order.id);
  assert.deepEqual([view.state, view.entitlements, view.download, await world.download(order.id)], ["needs_review", 0, null, 402]);
  assert.ok(view.review !== null && ["other-amount", "other-asset"].includes(view.review.reason));

  await world.restartShop();
  assert.deepEqual(
    world.disk().inbox.map((entry) => [entry.status, entry.reason]),
    cases.map(([, reason]) => ["review", reason]),
  );
  assert.equal((await world.view(order.id)).state, "needs_review");
  // The reason is a word from a fixed list. Nothing of the secret is written with it.
  assert.equal(readFileSync(world.inboxFile, "utf8").includes(SECRET), false);

  // The right event still ships the order afterwards.
  assert.equal(await world.post(eventFor(order, { id: "4-0" })), 204);
  assert.deepEqual([(await world.view(order.id)).state, (await world.view(order.id)).entitlements], ["fulfilled", 1]);
});

test("R09: ten deliveries of the same event at once leave one entitlement, also after a restart", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  const event = eventFor(order);

  const answers = await Promise.all(Array.from({ length: 10 }, () => world.post(event)));
  assert.deepEqual(answers, Array<number>(10).fill(204));

  await world.restartShop();
  const view = await world.view(order.id);
  assert.deepEqual([view.state, view.entitlements, view.attempts], ["fulfilled", 1, 10]);
  const onDisk = world.disk().orders;
  assert.equal(onDisk.length, 1);
  assert.equal(onDisk[0]?.delivery?.times, 10);
  assert.equal(await world.download(order.id), 200);
});

test("R10: when the event cannot be stored there is no acknowledgement and no download, and the retry after that is safe", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  const before = readFileSync(world.ordersFile, "utf8");
  // The disk refuses: where the new file would be written, a folder is in the way.
  mkdirSync(`${world.ordersFile}.tmp`);

  assert.equal(await world.post(eventFor(order)), 503);
  const failed = await world.view(order.id);
  assert.deepEqual([failed.state, failed.entitlements, failed.download, await world.download(order.id)], ["retrying", 0, null, 402]);
  assert.equal(readFileSync(world.ordersFile, "utf8"), before, "the file is as it was");

  rmSync(`${world.ordersFile}.tmp`, { recursive: true });
  assert.equal(await world.post(eventFor(order)), 204);
  await world.restartShop();
  const view = await world.view(order.id);
  assert.deepEqual([view.state, view.entitlements], ["fulfilled", 1]);
  assert.equal(world.disk().orders.filter((entry) => entry.fulfilledAt !== null).length, 1);
});

test("R11: past the old limit of 300 orders the first one, still payable, can still be paid and shipped", async (t) => {
  const many = Array.from({ length: 301 }, (_, index) => seeded(index + 1));
  const world = await rig(t, { seed: many });
  const first = many[0] as Order;

  assert.equal((await world.view(first.id)).state, "pending", "it was not dropped when the file was read");
  assert.equal(await world.post(eventFor(first)), 204);
  assert.deepEqual([(await world.view(first.id)).state, await world.download(first.id)], ["fulfilled", 200]);

  // The shop still takes orders, and none of the others is gone.
  world.ledger.issue({ asset: XLM, amount: PRICE }); // keeps the simulated vault's numbers apart from the seeded ones
  const next = await world.order();
  assert.equal(next.state, "pending");
  await world.restartShop();
  assert.equal(world.disk().orders.length, 302);
});

test("R12: when the ledgers after the checkpoint are gone, a recording fills them in, or the gap is on record and nothing is called done", async (t) => {
  // Without a recording.
  const bare = await rig(t);
  const lost = await bare.order();
  bare.ledger.pay(BigInt(lost.invoice), PRICE);
  bare.ledger.oldest = 5000; // the node has dropped everything so far
  await bare.round(true);
  assert.deepEqual(bare.sender.status(VAULT).gap, { from: 999, to: 4999 });
  assert.deepEqual([(await bare.view(lost.id)).state, (await bare.view(lost.id)).entitlements, await bare.download(lost.id)], ["pending", 0, 402]);
  bare.restartSender();
  assert.deepEqual(bare.sender.status(VAULT).gap, { from: 999, to: 4999 }, "the gap is on disk");

  // The way back: with a recording that covers the stretch, the same event is delivered.
  const recorded = { ranges: [[900, 4999]] as LedgerRange[], own: [] as RawEvent[] };
  const kept = await rig(t, { recorded });
  const order = await kept.order();
  kept.ledger.pay(BigInt(order.invoice), PRICE);
  recorded.own.push(...kept.ledger.all());
  kept.ledger.oldest = 5000;
  await kept.round(true);
  assert.equal(kept.sender.status(VAULT).gap, null);
  assert.deepEqual([(await kept.view(order.id)).state, (await kept.view(order.id)).entitlements], ["fulfilled", 1]);
});

test("R13: the same event id from another vault neither ships this vault's order nor stands in the way of the event that does", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  const id = `${(2000n << 32n).toString()}-0`;

  assert.equal(await world.post(eventFor(order, { id, vault: OTHER_VAULT })), 204);
  assert.deepEqual([(await world.view(order.id)).state, await world.download(order.id)], ["pending", 402]);

  assert.equal(await world.post(eventFor(order, { id })), 204);
  assert.deepEqual([(await world.view(order.id)).state, (await world.view(order.id)).entitlements], ["fulfilled", 1]);
  await world.restartShop();
  const inbox = world.disk().inbox;
  assert.deepEqual(inbox.map((entry) => [entry.reason, entry.key]), [["other-vault", `${Networks.TESTNET}|${OTHER_VAULT}|${id}`]]);
});

test("R14: cancel, expiry, refund and overpayment keep the contract's rules, and the shop follows them", async (t) => {
  const world = await rig(t);
  const paidOver = await world.order("icons");
  const cancelled = await world.order("label");
  const expired = await world.order("stamp");
  const refunded = await world.order("icons");

  // Paid over: the vault releases all of it, and the order ships. What was asked and what was paid are told apart.
  assert.deepEqual(world.ledger.pay(BigInt(paidOver.invoice), (PRICE * 125n) / 100n), { status: "Paid" });
  // Cancelled: a transfer after that is not counted.
  world.ledger.cancel(BigInt(cancelled.invoice));
  assert.deepEqual(world.ledger.pay(BigInt(cancelled.invoice), BigInt(cancelled.amount)), { skipped: "invoice closed" });
  // Refunded after a part payment: closed, and a later transfer is not counted either.
  world.ledger.pay(BigInt(refunded.invoice), PRICE / 2n);
  world.ledger.refund(BigInt(refunded.invoice), PRICE / 2n);
  assert.deepEqual(world.ledger.pay(BigInt(refunded.invoice), PRICE), { skipped: "invoice closed" });
  // Expired: a transfer that comes too late is not counted.
  world.clock.now += 2 * 3_600_000;
  assert.deepEqual(world.ledger.pay(BigInt(expired.invoice), BigInt(expired.amount)), { skipped: "invoice expired" });

  await world.round(true);
  const over = await world.view(paidOver.id);
  assert.deepEqual([over.state, over.entitlements], ["fulfilled", 1]);
  assert.deepEqual([over.paid?.asked, over.paid?.received], [PRICE.toString(), ((PRICE * 125n) / 100n).toString()]);
  assert.equal(BigInt(over.paid?.net ?? 0) + BigInt(over.paid?.fee ?? 0), (PRICE * 125n) / 100n, "net and fee are of what was really paid");
  for (const order of [cancelled, expired, refunded]) {
    const view = await world.view(order.id);
    assert.deepEqual([view.state, view.entitlements, await world.download(order.id)], ["pending", 0, 402], `order for invoice ${order.invoice}`);
  }
  assert.equal(world.seen.length, 1, "only the paid invoice was reported");
});

test("R15: a wrong signature, or one older than five minutes, changes nothing", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  const before = readFileSync(world.ordersFile, "utf8");

  assert.equal(await world.post(eventFor(order), "b".repeat(64)), 401, "another secret");
  assert.equal(await world.post(eventFor(order), SECRET, world.clock.now - 301_000), 401, "signed more than five minutes ago");
  assert.equal(await world.post("not json at all", "b".repeat(64)), 401);

  assert.equal(readFileSync(world.ordersFile, "utf8"), before);
  assert.equal(world.disk().inbox.length, 0);
  assert.deepEqual([(await world.view(order.id)).state, (await world.view(order.id)).attempts, await world.download(order.id)], ["pending", 0, 402]);
  // A signed body that is not an event the shop acts on is acknowledged and dropped: sending it again would change nothing.
  assert.equal(await world.post('{"type":"invoice.refunded"}'), 204);
  assert.equal(readFileSync(world.ordersFile, "utf8"), before);
});

// The outage a buyer can switch on for their own order. Unlike the proxy's above it is a control of the
// shop's: its own server refuses the event, and nothing stands in front of it.

test("R16: with the server switched off for an order its paid event is turned away, three times at most, and then ships it once", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  assert.deepEqual(order.outage, { on: false, refused: [], most: OUTAGE_REFUSALS });
  assert.equal(OUTAGE_REFUSALS, 3);
  const before = readFileSync(world.ordersFile, "utf8");

  const off = await world.outage(order.id, true);
  assert.deepEqual([off.status, off.body.id, off.body.outage, off.body.state], [200, order.id, { on: true, refused: [], most: 3 }, "pending"]);
  world.ledger.pay(BigInt(order.invoice), PRICE);

  // The buyer never comes back to switch it on again. The service looks every three seconds.
  const seen: [number, string, number, number, boolean][] = [];
  for (let step = 0; step <= 14; step++) {
    const tried = world.seen.length;
    await world.round(step === 0);
    if (world.seen.length > tried) {
      const now = await world.view(order.id);
      seen.push([world.clock.now - T0, now.state, now.entitlements, now.attempts, now.outage.on]);
      if (now.entitlements === 0) {
        assert.deepEqual([now.download, await world.download(order.id)], [null, 402], "nothing is released");
        assert.equal(readFileSync(world.ordersFile, "utf8"), before, "and nothing was written");
        assert.equal(world.disk().inbox.length, 0);
      }
    }
    world.clock.now += 3000;
  }
  // The sender's own backoff, on its first round past each wait: 5, 10 and 20 seconds.
  assert.deepEqual(seen, [
    [0, "retrying", 0, 1, true],
    [6000, "retrying", 0, 2, true],
    [18_000, "retrying", 0, 3, false], // the third refusal ends the outage
    [39_000, "fulfilled", 1, 4, false],
  ]);
  assert.deepEqual(world.seen, ["pass", "pass", "pass", "pass"], "the proxy let every request through: the refusals are the shop's");

  const shipped = await world.view(order.id);
  assert.deepEqual(shipped.outage, { on: false, refused: [0, 6000, 18_000].map((at) => new Date(T0 + at).toISOString()), most: 3 });
  assert.deepEqual([shipped.delivery?.times, shipped.delivery?.receivedAt, await world.download(order.id)], [1, new Date(T0 + 39_000).toISOString(), 200]);
  assert.equal(world.logs.filter((line) => /has the server switched off.*turned away \(\d of 3 at most\)/.test(line)).length, 3);

  // The outage was never on disk. A new process has the order and its one right, and no trace of the tries.
  await world.restartShop();
  const after = await world.view(order.id);
  assert.deepEqual([after.state, after.entitlements, after.attempts, after.outage], ["fulfilled", 1, 1, { on: false, refused: [], most: 3 }]);
  assert.equal(readFileSync(world.ordersFile, "utf8").includes("outage"), false);
});

test("R16: brought back early, the next try ships the order, and the sender is not hurried", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  await world.outage(order.id, true);
  world.ledger.pay(BigInt(order.invoice), PRICE);
  await world.round(true);
  assert.equal(world.sender.status(VAULT).nextAttemptIn, HOOK_RETRY_MS);

  const back = await world.outage(order.id, false);
  assert.deepEqual([back.status, back.body.outage.on, back.body.outage.refused.length, back.body.state, back.body.entitlements], [200, false, 1, "retrying", 0], "switching it on ships nothing by itself");
  world.clock.now += 3000;
  await world.round();
  assert.deepEqual([world.seen.length, world.sender.status(VAULT).nextAttemptIn], [1, 2000], "the page says how long is left of the wait");
  world.clock.now += 3000;
  assert.equal(world.sender.status(VAULT).nextAttemptIn, 0, "due, and never less than nothing");
  await world.round();
  const shipped = await world.view(order.id);
  assert.deepEqual([shipped.state, shipped.entitlements, shipped.attempts, world.sender.status(VAULT).nextAttemptIn], ["fulfilled", 1, 2, null]);
});

test("R16: an outage is one order's. The orders behind it wait their turn, and a second outage gets waits of its own", async (t) => {
  const world = await rig(t);
  const first = await world.order("icons");
  const second = await world.order("icons");
  const third = await world.order("icons");
  await world.outage(first.id, true);
  await world.outage(second.id, true);
  for (const order of [first, second, third]) world.ledger.pay(BigInt(order.invoice), PRICE);

  // A webhook for an order nobody switched off is taken while another's is refused.
  assert.equal(await world.post(eventFor(first)), 503);
  assert.equal(await world.post(eventFor(third)), 204);
  assert.deepEqual([(await world.view(first.id)).state, (await world.view(second.id)).attempts, (await world.view(third.id)).state], ["retrying", 0, "fulfilled"]);

  const shipped = new Map<string, number>();
  for (let step = 0; step <= 30; step++) {
    await world.round(step === 0);
    for (const order of [first, second, third]) {
      const view = await world.view(order.id);
      if (view.attempts > (order === third ? 1 : 0) && view.entitlements === 1 && !shipped.has(order.id)) shipped.set(order.id, world.clock.now - T0);
    }
    world.clock.now += 3000;
  }
  // The first had one refusal already, so two tries of the sender were turned away: at 0 and 6 seconds.
  // The second's three start with the try that shipped the first, and wait 5, 10 and 20 seconds again
  // instead of carrying the first one's row on.
  assert.deepEqual([shipped.get(first.id), shipped.get(second.id), shipped.get(third.id)], [18_000, 57_000, 57_000]);
  for (const order of [first, second, third]) assert.deepEqual([(await world.view(order.id)).entitlements, (await world.view(order.id)).delivery?.times], [1, order === third ? 2 : 1]);
  assert.equal(world.hook.after, world.ledger.all().at(-1)?.id, "and the sender owes nothing");
});

test("R16: the switch works on an open order only, says why when it does not, and always switches back", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  const nobody = "0".repeat(32);

  assert.equal((await world.outage(nobody, true)).status, 404);
  for (const body of ["not json", "[]", "null", '"on"', "{}", '{"on":"yes"}', '{"on":1}', '{"on":null}']) {
    const answer = await world.outage(order.id, body);
    assert.deepEqual([answer.status, typeof answer.body.error], [400, "string"], body);
  }
  assert.equal((await world.outage(order.id, `{"on":true,"x":"${"y".repeat(400)}"}`)).status, 413);
  assert.deepEqual((await world.view(order.id)).outage, { on: false, refused: [], most: 3 }, "none of them switched anything");
  world.clock.now += 60_000; // past the limit on presses, which is a test of its own below

  // There and back, as often as one likes; pressed twice it is still one outage.
  for (const on of [true, true, false, false, true]) assert.deepEqual([(await world.outage(order.id, on)).status, (await world.view(order.id)).outage.on], [200, on]);

  // Three refusals in all, however often it is switched: between them the orders behind it would wait again each time.
  for (let n = 1; n <= OUTAGE_REFUSALS; n++) {
    assert.equal((await world.outage(order.id, true)).status, 200);
    assert.equal(await world.post(eventFor(order)), 503);
    await world.outage(order.id, false);
  }
  const more = await world.outage(order.id, true);
  assert.deepEqual([more.status, (await world.view(order.id)).outage.on], [409, false]);
  assert.match(more.body.error ?? "", /offline for this order long enough/);

  // Shipped: there is nothing left to turn away. Switching back stays harmless.
  assert.equal(await world.post(eventFor(order)), 204);
  const late = await world.outage(order.id, true);
  assert.deepEqual([late.status, late.body.error], [409, "The shop has been told about this order already"]);
  assert.deepEqual([(await world.outage(order.id, false)).status, (await world.view(order.id)).state], [200, "fulfilled"]);
  // A repeat of the event still counts as one, as for any shipped order.
  assert.equal(await world.post(eventFor(order)), 204);
  assert.deepEqual([(await world.view(order.id)).entitlements, (await world.view(order.id)).delivery?.times], [1, 2]);

  // Held for a person: the shop has the event, so switching it off would be for show.
  const held = await world.order();
  await world.post(eventFor(held, { id: "1-0", amount: "1" }));
  assert.equal((await world.outage(held.id, true)).status, 409);
});

test("R16: an outage is no way past a check, and a restart ends it", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  await world.outage(order.id, true);

  // Forged, too old, of another vault, or about nothing of this shop's: answered as ever, and not counted.
  assert.equal(await world.post(eventFor(order), "b".repeat(64)), 401);
  assert.equal(await world.post(eventFor(order), SECRET, world.clock.now - 301_000), 401);
  assert.equal(await world.post('{"type":"invoice.refunded"}'), 204);
  assert.equal(await world.post(eventFor(order, { id: "1-0", vault: OTHER_VAULT })), 204);
  assert.deepEqual([(await world.view(order.id)).outage, (await world.view(order.id)).attempts], [{ on: true, refused: [], most: 3 }, 0]);

  // One of another amount is turned away while the server is off, and held for a person once it is back.
  const wrong = eventFor(order, { id: "2-0", amount: "1" });
  assert.equal(await world.post(wrong), 503);
  assert.equal(world.disk().inbox.filter((entry) => entry.reason === "other-amount").length, 0);
  await world.outage(order.id, false);
  assert.equal(await world.post(wrong), 204);
  assert.deepEqual([(await world.view(order.id)).state, (await world.view(order.id)).entitlements, (await world.view(order.id)).attempts], ["needs_review", 0, 2]);

  // A server that was started again is up.
  const other = await world.order();
  await world.outage(other.id, true);
  assert.equal(await world.post(eventFor(other, { id: "3-0" })), 503);
  await world.restartShop();
  assert.deepEqual((await world.view(other.id)).outage, { on: false, refused: [], most: 3 });
  assert.equal(await world.post(eventFor(other, { id: "3-0" })), 204);
  assert.equal((await world.view(other.id)).entitlements, 1);
});

test("R16: the switch is limited per client, and new outages for everyone together", async (t) => {
  const world = await rig(t, { seed: Array.from({ length: 45 }, (_, index) => seeded(index + 1)) });
  // One order, pressed twenty times in a minute, there and back. The twenty-first press has to wait.
  const answers: number[] = [];
  for (let n = 0; n < 21; n++) answers.push((await world.outage(seeded(1).id, n % 2 === 0)).status);
  assert.deepEqual([answers.slice(0, 20).every((status) => status === 200), answers[20]], [true, 429]);

  // Forty orders in an hour, the first one among them, whoever presses. Each press is of a visitor of its own: until
  // 2026-12-24 one visitor could have all forty, and the button was gone for everybody else (`limits.test.ts`). In these
  // two minutes one more comes free, so the forty-second is the first turned down.
  const down: number[] = [];
  for (let index = 2; index <= 45; index++) {
    world.clock.now += 3000;
    const answer = await world.outage(seeded(index).id, true, `198.51.100.${index}`);
    if (answer.status === 200) continue;
    down.push(index);
    assert.equal(answer.status, 429);
    assert.match(answer.body.error ?? "", /too often in the last hour/);
    assert.equal((await world.view(seeded(index).id)).outage.on, false);
  }
  assert.deepEqual(down, [42, 43, 44, 45]);
  // An order that had its outage already is not a new one, and bringing it back is never refused for that.
  world.clock.now += 6000;
  assert.equal((await world.outage(seeded(1).id, true)).status, 200);
  assert.equal((await world.outage(seeded(1).id, false)).status, 200);
});

test("a state file that is damaged stops the start instead of becoming an empty book", async (t) => {
  const world = await rig(t);
  const order = await world.order();
  await world.post(eventFor(order));
  await world.stopShop();
  const good = readFileSync(world.ordersFile, "utf8");

  writeFileSync(world.ordersFile, good.slice(0, good.length / 2));
  await assert.rejects(world.openShop(), /cannot be used.*not replaced with an empty one/s);
  // One entry that does not read is as bad as a file that does not: an order would go missing.
  writeFileSync(world.ordersFile, JSON.stringify([...(JSON.parse(good) as unknown[]), { id: "nope" }]));
  await assert.rejects(world.openShop(), /1 of its 2 orders cannot be read/);

  // The way back: the file from before the last save is beside it.
  const backup = readFileSync(backupOf(world.ordersFile), "utf8");
  assert.equal((JSON.parse(backup) as Order[]).length, 1);
  writeFileSync(world.ordersFile, good);
  await world.restartShop();
  assert.equal((await world.view(order.id)).state, "fulfilled");
});

test("orders written by the version before this one are read as they are, and the file is not rewritten for it", async (t) => {
  // The shape `shop-orders.json` has had since the shop was built: a bare list, with one order shipped.
  const shipped = seeded(2, {
    delivery: { eventId: "8589934592-0", receivedAt: "2026-12-20T11:00:00.000Z", signature: "t=1,v1=00", body: JSON.stringify(eventFor(seeded(2))), times: 1 },
    fulfilledAt: "2026-12-20T11:00:00.000Z",
  });
  const old = JSON.stringify([seeded(1), shipped]);
  const world = await rig(t, { seed: [seeded(1), shipped] });
  // Started twice, and nothing was changed: the file is byte for byte the old one, and no inbox was made.
  await world.restartShop();
  assert.equal(readFileSync(world.ordersFile, "utf8"), old);
  assert.equal(world.disk().orders.length, 2);
  assert.throws(() => readFileSync(world.inboxFile, "utf8"), /ENOENT/);
  assert.deepEqual([(await world.view(seeded(1).id)).state, (await world.view(shipped.id)).state, await world.download(shipped.id)], ["pending", "fulfilled", 200]);
  // The first change writes the file in the same shape, so the version before this one can still read it.
  assert.equal(await world.post(eventFor(seeded(1), { id: "9-0" })), 204);
  const after = JSON.parse(readFileSync(world.ordersFile, "utf8")) as Order[];
  assert.ok(Array.isArray(after) && after.length === 2 && after.every((entry) => entry.fulfilledAt !== null));
  assert.equal(readFileSync(backupOf(world.ordersFile), "utf8"), old, "and what was there before is kept beside it");
});

test("an invoice that Stellar does not open makes no order, and the buyer is told so without the reason", async (t) => {
  let down = true;
  const world: Awaited<ReturnType<typeof rig>> = await rig(t, {
    issue: async (invoice) => {
      if (down) throw new Error("Transaction was not accepted: ERROR txInsufficientBalance AAAA\nat https://rpc.internal");
      return world.ledger.issue(invoice);
    },
  });
  const refused = await world.place();
  assert.equal(refused.status, 503);
  assert.match(refused.body.error ?? "", /Stellar did not open an invoice .* nothing to pay/);
  assert.doesNotMatch(JSON.stringify(refused.body), /txInsufficientBalance|rpc\.internal/);
  // Whoever runs the shop reads the reason in its log.
  assert.ok(world.logs.some((line) => /^No invoice was opened for Shipping icon set, XLM: .*txInsufficientBalance/.test(line)));
  assert.deepEqual(world.disk().orders, []);

  down = false;
  assert.equal((await world.order()).state, "pending", "the next order goes through");
});
