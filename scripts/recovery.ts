/**
 * A replay of a receiver outage, on this machine only:
 *
 *   npm run demo:recovery
 *
 * SIMULATED OUTAGE. Nothing here is on a ledger. The vault is made of
 * fixtures (`packages/shop/src/sim.ts`), the clock is moved by hand, and the
 * shop runs on a local port with its state in a temporary folder that is
 * removed at the end. What is real is the code under test: the service's
 * delivery engine and the shop's server, the same that run on testnet.
 *
 * The story: an order is paid; the shop's receiver answers 503 twice; in
 * between, both the sender and the shop are restarted; the third try gets
 * through; the event is then delivered once more for good measure. At the
 * end the order must have exactly one right to its file.
 *
 * Exits non-zero if any step gives an unexpected result.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";

import { Deliveries, parseWebhook, type StoredWebhook } from "../packages/reconciler/src/delivery.ts";
import { writeFileAtomic } from "../packages/reconciler/src/store.ts";
import { type OrderView, PRODUCTS, readOrders } from "../packages/shop/src/orders.ts";
import { startShop } from "../packages/shop/src/shop.ts";
import { SimLedger } from "../packages/shop/src/sim.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const SECRET = "0".repeat(64); // signs between two local processes of this replay only
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

const dir = mkdtempSync(join(tmpdir(), "waybill-replay-"));
const clock = { now: T0 };
const at = () => `t+${String((clock.now - T0) / 1000).padStart(2, " ")}s`;
const say = (line: string) => console.log(`  ${at()}  ${line}`);
function expect(condition: boolean, what: string): asserts condition {
  if (!condition) {
    console.error(`\nUnexpected: ${what}`);
    rmSync(dir, { recursive: true, force: true });
    process.exit(1);
  }
}

console.log("SIMULATED OUTAGE: a local replay. No ledger, no wallet, no network.\n");

const ledger = new SimLedger(VAULT, () => clock.now);
const keys = { vault: VAULT, invoicerSecret: Keypair.random().secret(), webhookSecret: SECRET, webhookUrl: "http://127.0.0.1/" };
const openShop = () =>
  startShop({ port: 0, stateDir: dir, keys, site: "http://localhost:5173", issue: async (invoice) => ledger.issue(invoice), now: () => clock.now, log: () => undefined });
let shop = await openShop();
const shopUrl = () => `http://127.0.0.1:${shop.port}`;

// The receiver as the sender reaches it. It is this proxy that has the outage, not the shop.
const outage = ["503", "503"];
const proxy = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  if (outage.shift() === "503") {
    say("receiver answers 503 (simulated)");
    return response.writeHead(503).end();
  }
  const answer = await fetch(`${shopUrl()}/shop-api/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Waybill-Signature": String(request.headers["waybill-signature"] ?? "") },
    body,
  });
  say(`receiver takes the event and answers ${answer.status}`);
  response.writeHead(answer.status).end();
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const hookUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/hook`;

const senderFile = join(dir, "sender.json");
writeFileAtomic(senderFile, JSON.stringify({ [VAULT]: { url: hookUrl, secret: SECRET, after: `${(999n << 32n).toString()}-0` } }));
function startSender() {
  const hooks: Record<string, StoredWebhook> = {};
  for (const [id, value] of Object.entries(JSON.parse(readFileSync(senderFile, "utf8")) as Record<string, unknown>)) {
    const hook = parseWebhook(value);
    expect(hook !== null, "the sender's state file reads back");
    hooks[id] = hook;
  }
  return new Deliveries(hooks, {
    ownEvents: async (_id, fromLedger) => ledger.scan(fromLedger),
    invoice: async (_id, invoiceId) => ledger.read(invoiceId),
    post: async (url, headers, body) => (await fetch(url, { method: "POST", headers, body })).status,
    now: () => clock.now,
    save: () => writeFileAtomic(senderFile, JSON.stringify(hooks)),
    log: () => undefined,
  });
}
let sender = startSender();
const view = async (id: string) => (await (await fetch(`${shopUrl()}/shop-api/orders/${id}`)).json()) as OrderView;

console.log("1. A customer orders, and pays the invoice in full");
const price = PRODUCTS[0]?.prices.XLM ?? 0n;
const placed = await fetch(`${shopUrl()}/shop-api/orders`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ product: "icons", currency: "XLM" }),
});
const order = (await placed.json()) as OrderView;
expect(placed.status === 201 && order.state === "pending", "the order is placed and pending");
say(`order ${order.id.slice(0, 8)}… is invoice ${order.invoice}; status at the shop: ${order.state}`);
const settled = ledger.pay(BigInt(order.invoice), price);
expect("status" in settled && settled.status === "Paid", "the simulated vault marks the invoice paid");
say("the simulated vault marks the invoice paid and emits invoice_paid");

console.log("\n2. The sender tries to tell the shop, and the receiver is down");
await sender.deliver(VAULT, true);
let status = sender.status(VAULT);
expect(status.failing && status.attempts === 1, "the first try fails and is counted");
say(`sender: try 1 failed; next try at t+${((status.nextAttemptAt ?? 0) - T0) / 1000}s. Shop: ${(await view(order.id)).state}, rights to the file: ${(await view(order.id)).entitlements}`);

clock.now += 5000;
await sender.deliver(VAULT, false);
status = sender.status(VAULT);
expect(status.failing && status.attempts === 2, "the second try fails and is counted");
say(`sender: try 2 failed; next try at t+${((status.nextAttemptAt ?? 0) - T0) / 1000}s`);

console.log("\n3. Both processes are restarted. They know only what is on disk");
await shop.stop();
shop = await openShop();
sender = startSender();
expect((await view(order.id)).state === "pending", "the shop still has the order, unpaid");
say("shop and sender are back; the order is still pending, the event still owed");

console.log("\n4. The receiver is up again");
clock.now += 10_000;
await sender.deliver(VAULT, false);
let now = await view(order.id);
expect(!sender.status(VAULT).failing && now.state === "fulfilled" && now.entitlements === 1, "the third try ships the order");
say(`shop: ${now.state}; deliveries received: ${now.attempts}; rights to the file: ${now.entitlements}`);

console.log("\n5. The same event arrives once more");
const body = now.delivery?.body ?? "";
const again = await fetch(`${shopUrl()}/shop-api/webhook`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "Waybill-Signature": now.delivery?.signature ?? "" },
  body,
});
now = await view(order.id);
expect(again.status === 204 && now.entitlements === 1 && now.attempts === 2, "a repeat is acknowledged and adds no right");
say(`shop answers ${again.status}; deliveries received: ${now.attempts}; rights to the file: ${now.entitlements}`);

const download = await fetch(`${shopUrl()}/shop-api/orders/${order.id}/download`);
const onDisk = readOrders(readFileSync(join(dir, "shop-orders.json"), "utf8"));
expect(download.status === 200 && onDisk.filter((entry) => entry.fulfilledAt !== null).length === 1, "one shipped order on disk, and its file can be fetched");

await shop.stop();
await new Promise<void>((resolve) => {
  proxy.close(() => resolve());
  proxy.closeAllConnections();
});
rmSync(dir, { recursive: true, force: true });
console.log("\nDone: three tries, two restarts, one repeat, and one right to the file. (Simulated: the ledger part of this run is a fixture.)");
