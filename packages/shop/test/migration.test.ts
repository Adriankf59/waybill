// Moving the shop to a new vault, rehearsed on one machine (stage 2B, B03).
//
// A vault's code cannot be changed, so a shop that is to run on a released
// build gets a new vault, and with it a new state folder: an order does not
// say which vault it was made in. This walks that move and the way back
// with two state folders, two vaults made of fixtures whose invoices share
// their numbers, the real delivery engine with a webhook per vault, and one
// address for the shop, as a reverse proxy gives it one. No network.
//
// It shows what the move keeps (both sets of books, every paid event) and
// what it costs (an order's link is served only by the shop that holds it),
// which is what `deploy/RELEASE.md` tells the operator.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";

import { Deliveries, HOOK_RETRY_MS, type StoredWebhook } from "../../reconciler/src/delivery.ts";
import { depositAddress } from "../../sdk/src/index.ts";
import { type OrderView, PRODUCTS, readOrders } from "../src/orders.ts";
import type { ShopKeys } from "../src/setup.ts";
import { startShop } from "../src/shop.ts";
import { SimLedger } from "../src/sim.ts";

// Two ids of the form a contract's has. Nothing is read from a network under them.
const OLD_VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const NEW_VAULT = "CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU";
const T0 = Date.UTC(2026, 11, 21, 12, 0, 0);
const PRICE = PRODUCTS[0]?.prices.XLM ?? 0n;
type Which = "old" | "new";

// A shop stopped and another started gets every request on a connection of its own (see recovery.test.ts).
const fetchOnce = (url: string, init: RequestInit = {}) =>
  fetch(url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Connection: "close" } });
const listening = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

async function rig(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "waybill-move-"));
  const dirs: Record<Which, string> = { old: join(root, "shop"), new: join(root, "shop-v0.1.0") };
  const clock = { now: T0 };
  const ledgers: Record<string, SimLedger> = {
    [OLD_VAULT]: new SimLedger(OLD_VAULT, () => clock.now),
    [NEW_VAULT]: new SimLedger(NEW_VAULT, () => clock.now),
  };
  // Each set-up makes its own checkout key and is given its own signing secret.
  const keys: Record<Which, ShopKeys> = {
    old: { vault: OLD_VAULT, invoicerSecret: Keypair.random().secret(), webhookSecret: "a".repeat(64), webhookUrl: "http://127.0.0.1/" },
    new: { vault: NEW_VAULT, invoicerSecret: Keypair.random().secret(), webhookSecret: "b".repeat(64), webhookUrl: "http://127.0.0.1/" },
  };
  const open = (which: Which) =>
    startShop({
      port: 0,
      stateDir: dirs[which],
      keys: keys[which],
      site: "http://localhost:5173",
      issue: async (invoice) => (ledgers[keys[which].vault] as SimLedger).issue(invoice),
      now: () => clock.now,
      log: () => undefined,
    });
  let serving = await open("old");
  const shopUrl = () => `http://127.0.0.1:${serving.port}`;

  // The shop's one address. It leads to whichever shop is running, as the proxy in front of it does.
  const door = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const answer = await fetchOnce(`${shopUrl()}/shop-api/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Waybill-Signature": String(request.headers["waybill-signature"] ?? "") },
      body,
    });
    response.writeHead(answer.status).end();
  });
  const doorUrl = `http://127.0.0.1:${await listening(door)}/shop-api/webhook`;

  // The service: one engine, and a webhook per vault with its own secret and its own checkpoint. Both go to the same address.
  const start = `${(999n << 32n).toString()}-0`;
  const hooks: Record<string, StoredWebhook> = {
    [OLD_VAULT]: { url: doorUrl, secret: keys.old.webhookSecret, after: start },
    [NEW_VAULT]: { url: doorUrl, secret: keys.new.webhookSecret, after: start },
  };
  const engine = new Deliveries(hooks, {
    ownEvents: async (id, fromLedger) => (ledgers[id] as SimLedger).scan(fromLedger),
    invoice: async (id, invoiceId) => (ledgers[id] as SimLedger).read(invoiceId),
    post: async (url, headers, body) => (await fetchOnce(url, { method: "POST", headers, body })).status,
    now: () => clock.now,
    save: () => undefined,
    log: () => undefined,
  });

  t.after(async () => {
    await serving.stop();
    await new Promise<void>((resolve) => {
      door.close(() => resolve());
      door.closeAllConnections();
    });
    rmSync(root, { recursive: true, force: true });
  });

  const read = async (path: string) => {
    const response = await fetchOnce(`${shopUrl()}${path}`);
    return { status: response.status, body: (response.headers.get("content-type") ?? "").includes("json") ? ((await response.json()) as OrderView & { vault: string }) : null };
  };
  return {
    dirs,
    clock,
    ledgers,
    hooks,
    engine,
    /** Stops the shop that runs and starts the other, which knows only its own folder. */
    serve: async (which: Which) => {
      await serving.stop();
      serving = await open(which);
    },
    catalog: async () => (await read("/shop-api/catalog")).body?.vault,
    order: async () => {
      const response = await fetchOnce(`${shopUrl()}/shop-api/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ product: "icons", currency: "XLM" }),
      });
      assert.equal(response.status, 201);
      return (await response.json()) as OrderView;
    },
    view: (id: string) => read(`/shop-api/orders/${id}`),
    download: async (id: string) => (await fetchOnce(`${shopUrl()}/shop-api/orders/${id}/download`)).status,
    /** Every file of a state folder, as text. */
    files: (which: Which) => Object.fromEntries(readdirSync(dirs[which]).sort().map((name) => [name, readFileSync(join(dirs[which], name), "utf8")])),
    books: (which: Which) => readOrders(readFileSync(join(dirs[which], "shop-orders.json"), "utf8")),
  };
}

test("B03 a shop moved to a new vault keeps both sets of books apart, and the way back loses no paid event", async (t) => {
  const s = await rig(t);
  const [oldLedger, newLedger] = [s.ledgers[OLD_VAULT] as SimLedger, s.ledgers[NEW_VAULT] as SimLedger];

  // Before the move: one order paid and shipped, one still waiting for its payment.
  assert.equal(await s.catalog(), OLD_VAULT);
  const shipped = await s.order();
  oldLedger.pay(BigInt(shipped.invoice), PRICE);
  await s.engine.deliver(OLD_VAULT, true);
  assert.deepEqual([(await s.view(shipped.id)).body?.state, await s.download(shipped.id)], ["fulfilled", 200]);
  const waiting = await s.order();
  assert.deepEqual([shipped.invoice, waiting.invoice, (await s.view(waiting.id)).body?.state], ["1", "2", "pending"]);
  const oldBooks = s.files("old");

  // The move: the old shop is stopped and its folder left alone; a shop with the new vault and a new folder takes the address.
  await s.serve("new");
  assert.equal(await s.catalog(), NEW_VAULT);
  // An order made before the move is not served by the new shop: no status, and above all no file.
  assert.deepEqual([(await s.view(shipped.id)).status, await s.download(shipped.id), (await s.view(waiting.id)).status], [404, 404, 404]);
  assert.deepEqual(s.files("old"), oldBooks);

  // A new checkout works, and its invoice has the number the old vault's first one had.
  const fresh = await s.order();
  assert.deepEqual([fresh.invoice, fresh.vault, fresh.address], ["1", NEW_VAULT, depositAddress(NEW_VAULT, 1n)]);
  assert.notEqual(fresh.address, shipped.address);
  newLedger.pay(1n, PRICE);
  await s.engine.deliver(NEW_VAULT, true);
  assert.deepEqual([(await s.view(fresh.id)).body?.state, await s.download(fresh.id)], ["fulfilled", 200]);
  // The two vaults' paid events for invoice 1 carry the same id. Each shipped its own order, and neither touched the other's.
  const paidId = (ledger: SimLedger) => ledger.all().find((event) => event.topics[0] === "invoice_paid" && event.topics[1] === 1n)?.id;
  assert.equal(paidId(oldLedger), paidId(newLedger));
  assert.deepEqual(s.books("new").map((order) => [order.id, order.invoice, order.fulfilledAt !== null]), [[fresh.id, "1", true]]);
  assert.deepEqual(s.files("old"), oldBooks);

  // The backlog: the order that was waiting is paid in the old vault after the move. The service brings its event to the
  // shop's address, signed with the old vault's secret. The new shop does not know that secret: it answers 401 and keeps nothing.
  const newBooks = s.files("new");
  oldLedger.pay(BigInt(waiting.invoice), PRICE);
  const checkpoint = s.hooks[OLD_VAULT]?.after;
  await s.engine.deliver(OLD_VAULT, true);
  const stuck = s.engine.status(OLD_VAULT);
  assert.deepEqual([stuck.failing, stuck.attempts, stuck.parked], [true, 1, 0]);
  // Nothing was released and nothing was mixed in; the event is still owed, and the new vault's deliveries are not held up.
  assert.deepEqual(s.files("new"), newBooks);
  assert.equal(s.hooks[OLD_VAULT]?.after, checkpoint);
  assert.equal(s.engine.status(NEW_VAULT).failing, false);

  // The way back: the old shop is started on its own folder again. It finds what it had, and the event it is still owed arrives.
  await s.serve("old");
  assert.equal(await s.catalog(), OLD_VAULT);
  assert.deepEqual([(await s.view(shipped.id)).body?.state, await s.download(shipped.id)], ["fulfilled", 200]);
  assert.equal((await s.view(waiting.id)).body?.state, "pending");
  s.clock.now += HOOK_RETRY_MS;
  await s.engine.deliver(OLD_VAULT, false);
  assert.deepEqual([(await s.view(waiting.id)).body?.state, (await s.view(waiting.id)).body?.entitlements, s.engine.status(OLD_VAULT).failing], ["fulfilled", 1, false]);
  // Now it is the new vault's order that is not served, and its record is where it was written.
  assert.deepEqual([(await s.view(fresh.id)).status, await s.download(fresh.id)], [404, 404]);
  assert.deepEqual(s.files("new"), newBooks);
  assert.deepEqual(s.books("old").map((order) => [order.invoice, order.fulfilledAt !== null]), [["1", true], ["2", true]]);
  // No order is in both folders.
  const [oldIds, newIds] = [s.books("old").map((order) => order.id), s.books("new").map((order) => order.id)];
  assert.deepEqual(oldIds.filter((id) => newIds.includes(id)), []);
});

test("B03 the release guide tells the operator what the move costs and when it is safe", () => {
  const guide = readFileSync("deploy/RELEASE.md", "utf8").replace(/\s+/g, " ");
  // What the rehearsal above shows, in the guide's own words.
  for (const said of [
    "an order does not say which vault it was made in",
    "moved to a new vault with a new state folder, never by changing the vault under the orders it has",
    "Wait until no order is waiting for payment",
    "Links to orders made before the move stop being served",
    "To go back, point the unit at the old folder again",
  ]) {
    assert.ok(guide.includes(said), said);
  }
});
