// The seven steps, run on this machine against a vault made of fixtures:
//
//   npm run demo:integration
//
// No wallet, no key of yours and no network. The shop's side is the seven
// files beside this one, unchanged. Waybill's side is the service's own
// delivery engine and its own signature. Only the ledger is simulated, so
// nothing here is a payment, and a run proves how the two sides behave
// towards each other, not what the contract does.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Asset, Keypair, Networks, StrKey } from "@stellar/stellar-sdk";

import { Deliveries, HOOK_CATCH_UP_MS, type StoredWebhook } from "../../packages/reconciler/src/delivery.ts";
import { post, signatureHeader } from "../../packages/reconciler/src/webhook.ts";
import type { Vault } from "../../packages/sdk/src/index.ts";
import { SimLedger } from "../../packages/shop/src/sim.ts";
import { createInvoice } from "./1-create-invoice.ts";
import { checkoutLink } from "./2-checkout-link.ts";
import type { Order } from "./5-deduplicate.ts";
import { Orders } from "./6-grant-entitlement.ts";
import { createReceiver } from "./7-confirm-fulfilment.ts";

/** Has the form of a contract ID and is nobody's: a simulation must not point at a real vault. */
export const VAULT = StrKey.encodeContract(createHash("sha256").update("waybill integration example: a vault made of fixtures").digest());
const XLM = Asset.native().contractId(Networks.TESTNET);
const SITE = "http://localhost:5173";
/** The run's clock starts here and is moved by hand, so that two runs say the same. */
const START = Date.parse("2026-01-05T09:00:00Z");

/** One request to the shop's server, and what was on disk once it was over. */
export interface Arrival {
  what: "unanswered" | "delivered" | "duplicate" | "forged";
  /** Seconds on the run's clock since it started. */
  at: number;
  /** The HTTP status the shop's server answered with, or null when nothing answered. */
  status: number | null;
  /** The `Waybill-Signature` header and the body, as they were sent. */
  signature: string;
  body: string;
  /** Read from the shop's file after the request: orders with an entitlement, and how often its event has arrived. */
  entitlements: number;
  received: number;
  /** After a try that failed: how long the engine waits before the next one. */
  retryInSeconds: number | null;
}

export interface Report {
  vault: string;
  /** What steps 1 and 2 gave the customer to pay with. */
  checkout: { invoice: string; address: string; payLink: string };
  /** Made for this run and gone with it. */
  secret: string;
  arrivals: Arrival[];
  /** The order as a server started anew reads it from disk. */
  stored: Order;
}

/** What each request of the run must end in: the answer, and what is on disk afterwards. */
const EXPECTED: Record<Arrival["what"], { status: number | null; entitlements: number; received: number }> = {
  unanswered: { status: null, entitlements: 0, received: 0 },
  delivered: { status: 204, entitlements: 1, received: 1 },
  duplicate: { status: 204, entitlements: 1, received: 2 },
  forged: { status: 401, entitlements: 1, received: 2 },
};

/** Throws on a run that went another way than the guide says it does, so that no telling or recording of it can show a broken example. */
export function expectRun(report: Report) {
  const order = report.arrivals.map((arrival) => arrival.what).join(", ");
  if (order !== Object.keys(EXPECTED).join(", ")) throw new Error(`The run made other requests than expected: ${order}`);
  for (const arrival of report.arrivals) {
    const expected = EXPECTED[arrival.what];
    const got = { status: arrival.status, entitlements: arrival.entitlements, received: arrival.received };
    if (JSON.stringify(got) !== JSON.stringify(expected)) throw new Error(`${arrival.what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
  }
  if (report.stored.entitlement?.received !== 2) throw new Error("The file read anew does not hold one entitlement whose event arrived twice");
}

const listen = (server: Server, port: number) =>
  new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
const close = (server: Server) =>
  new Promise<void>((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeAllConnections();
  });

export async function simulate(): Promise<Report> {
  let clock = START;
  const now = () => clock;
  const folder = mkdtempSync(join(tmpdir(), "waybill-integration-"));
  const file = join(folder, "orders.json");
  const secret = randomBytes(32).toString("hex");

  const ledger = new SimLedger(VAULT, now);
  // Stands in for the SDK's `Vault`: the one call step 1 makes, answered by the fixture.
  const vault: Pick<Vault, "issueInvoice"> = {
    async issueInvoice(_checkoutKey, invoice) {
      const validFor = Number((invoice.expiresAt ?? 0n) - BigInt(Math.floor(now() / 1000)));
      const opened = ledger.issue(invoice, validFor);
      return { invoiceId: opened.invoiceId, receipt: { hash: opened.txHash, ledger: ledger.scan(0).latestLedger, returnValue: undefined } };
    },
  };

  const orders = new Orders(file, VAULT);
  const receiver = createReceiver(orders, secret, now);
  // The shop's server is given an address and then stopped: Waybill's first try finds nobody there.
  const port = await listen(receiver, 0);
  await close(receiver);
  const url = `http://127.0.0.1:${port}/webhook`;

  try {
    // Steps 1 and 2: the shop opens an invoice and hands the customer a way to pay it.
    const amount = 10_0000000n; // 10 XLM
    const opened = await createInvoice(vault, Keypair.random(), { asset: XLM, amount, merchant: "Studio Laras", description: "Shipping icon set" }, Math.floor(now() / 1000));
    const checkout = checkoutLink(SITE, VAULT, opened.invoiceId, opened.details);
    orders.add({ invoice: checkout.invoice, product: "icons", asset: XLM, amount: amount.toString() });

    // The customer pays. On a network this is a transfer to `checkout.address`, which the reconciler settles.
    ledger.pay(opened.invoiceId, amount);

    // Waybill's side: the engine that reads the vault's paid events and posts each one, signed, until it is answered 2xx.
    const hooks: Record<string, StoredWebhook> = { [VAULT]: { url, secret, after: "0-0" } };
    let sent: { signature: string; body: string; status: number | null } | null = null;
    const carry = async (target: string, headers: Record<string, string>, body: string) => {
      sent = { signature: headers["Waybill-Signature"] ?? "", body, status: null };
      sent.status = await post(target, headers, body, true);
      return sent.status;
    };
    const engine = new Deliveries(hooks, {
      ownEvents: async (_vault, fromLedger) => ledger.scan(fromLedger),
      invoice: async (_vault, invoiceId) => ledger.read(invoiceId),
      post: carry,
      now,
      save: () => undefined,
      log: () => undefined,
    });

    const arrivals: Arrival[] = [];
    /** Makes one request happen and writes down what came of it, reading the shop's file rather than asking its server. */
    const arrival = async (what: Arrival["what"], request: () => Promise<unknown>) => {
      sent = null;
      await request().catch(() => undefined);
      const made = sent as { signature: string; body: string; status: number | null } | null;
      if (made === null) throw new Error(`${what}: no request was made`);
      const onDisk = (JSON.parse(readFileSync(file, "utf8")) as { orders: Order[] }).orders;
      const next = engine.status(VAULT).nextAttemptAt;
      arrivals.push({
        what,
        at: (now() - START) / 1000,
        status: made.status,
        signature: made.signature,
        body: made.body,
        entitlements: onDisk.filter((order) => order.entitlement !== null).length,
        received: onDisk.reduce((sum, order) => sum + (order.entitlement?.received ?? 0), 0),
        retryInSeconds: next === null ? null : (next - now()) / 1000,
      });
      return made;
    };

    // Step 3, first try: the shop's server is down. Nothing is granted, and the engine will be back.
    const failed = await arrival("unanswered", () => engine.deliver(VAULT, true));
    const wait = arrivals[0]?.retryInSeconds ?? 0;

    // The server comes up, and the engine's wait is over. Steps 3 to 7 happen in this one request.
    await listen(receiver, port);
    clock += wait * 1000;
    await arrival("delivered", () => engine.deliver(VAULT, false));

    // Step 5: the service stopped before it wrote down that the shop had answered, so it sends the event again.
    (hooks[VAULT] as StoredWebhook).after = "0-0";
    clock += HOOK_CATCH_UP_MS;
    await arrival("duplicate", () => engine.deliver(VAULT, false));

    // Step 4: someone who knows the address and the event, but not the secret.
    const forged = signatureHeader(randomBytes(32).toString("hex"), Math.floor(now() / 1000), failed.body);
    await arrival("forged", () => carry(url, { "Content-Type": "application/json", "Waybill-Signature": forged }, failed.body));

    // Step 7, from the shop's side: a server started anew reads the same order from the file.
    const stored = new Orders(file, VAULT).get(checkout.invoice);
    if (stored === undefined) throw new Error("The order is not in the file");
    const report: Report = { vault: VAULT, checkout, secret, arrivals, stored };
    expectRun(report);
    return report;
  } finally {
    await close(receiver);
    rmSync(folder, { recursive: true, force: true });
  }
}
