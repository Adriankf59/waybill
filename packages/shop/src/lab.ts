/**
 * The recovery lab's runner. It plays a scenario on this machine and writes
 * down what happened, as the trace the page at /recovery/ replays.
 *
 * What runs is the code that runs on testnet: the service's delivery engine
 * (`Deliveries`) and the shop's server (`startShop`), talking over HTTP on
 * local ports, each with its state in a temporary folder. What is made up is
 * the world around them: the vault is `SimLedger`, the clock is moved by
 * hand, and between the sender and the shop stands a door that this runner
 * can make answer 503, or make lose the shop's answer on the way back.
 *
 * After every step the runner asks each side what it holds: the shop over
 * its own API, the shop's orders file read back from disk, the sender's
 * engine and its state file, the simulated vault. Those answers are the
 * trace. Nothing in it is worked out by the runner, and nothing in it is a
 * key, a signature, a body or an order's id.
 *
 * A step that gives an unexpected result throws: a trace is only ever
 * written from a run that went as the engine and the shop promise.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";

import { Deliveries, parseWebhook, type StoredWebhook } from "../../reconciler/src/delivery.ts";
import { writeFileAtomic } from "../../reconciler/src/store.ts";
import { type OrderView, productOf, readOrders } from "./orders.ts";
import { startShop } from "./shop.ts";
import { SimLedger } from "./sim.ts";
import { parseTrace, SCENARIOS, TRACE_SCHEMA, type After, type Delivery, type Scenario, type ScenarioId, type Step, type Trace } from "./trace.ts";

/** An id for the simulated vault. Nothing is read from the vault of that name on testnet. */
const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
/** Where the lab's clock starts. Only differences from it are kept. */
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
const PRODUCT = "icons";
/** How often the network brings the same request again once the story is over. */
const REPEATS = 3;

type Fault = Delivery["fault"];

function expect(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`Unexpected: ${what}`);
}

/**
 * One request on a connection of its own, closed after the answer. The
 * servers here are stopped and started again, and a connection kept open to
 * the old one would be handed the next request if the new one came up on the
 * same port: that request would then fail for a reason no scenario is about.
 */
async function call(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; text: string }> {
  const answer = await fetch(url, { ...init, headers: { ...init.headers, Connection: "close" } });
  return { status: answer.status, text: await answer.text() };
}

/** A step as the scenario names it: when it happened and what each side held are added by `record`. */
type Without<One> = One extends unknown ? Omit<One, "at" | "after"> : never;
type Told = Without<Step>;

/**
 * One order in a world of its own: a simulated vault, a shop, a sender, and
 * the door between them. Everything it wrote is removed by `close`.
 */
async function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "waybill-lab-"));
  const clock = { now: T0 };
  const ledger = new SimLedger(VAULT, () => clock.now);
  // Signs between the two local processes of this run, and is gone with them.
  const secret = randomBytes(32).toString("hex");
  const keys = { vault: VAULT, invoicerSecret: Keypair.random().secret(), webhookSecret: secret, webhookUrl: "http://127.0.0.1/" };
  const openShop = () =>
    startShop({ port: 0, stateDir: dir, keys, site: "http://localhost", issue: async (invoice) => ledger.issue(invoice), now: () => clock.now, log: () => undefined });
  let shop = await openShop();
  const shopUrl = () => `http://127.0.0.1:${shop.port}`;

  // The receiver as the sender reaches it. Any trouble is this door's: no control of the shop is used.
  const faults: Fault[] = [];
  const door = {
    requests: 0,
    reached: 0,
    last: null as { fault: Fault; reached: boolean; answer: number | null } | null,
    /** The last request the shop took, kept in memory so the network can bring it again. Never written anywhere. */
    held: null as { signature: string; body: string } | null,
  };
  const proxy = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const fault = faults.shift() ?? null;
    door.requests += 1;
    if (fault === "outage") {
      door.last = { fault, reached: false, answer: null };
      return response.writeHead(503).end();
    }
    const signature = String(request.headers["waybill-signature"] ?? "");
    const answer = await call(`${shopUrl()}/shop-api/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Waybill-Signature": signature },
      body,
    });
    door.reached += 1;
    door.held = { signature, body };
    door.last = { fault, reached: true, answer: answer.status };
    // The shop has dealt with it. Whoever sent it never hears.
    if (fault === "lost-answer") return request.socket.destroy();
    response.writeHead(answer.status).end();
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const doorUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/hook`;

  // The sender's own state file, as the service keeps one.
  const senderFile = join(dir, "sender.json");
  writeFileAtomic(senderFile, JSON.stringify({ [VAULT]: { url: doorUrl, secret, after: `${(999n << 32n).toString()}-0` } }));
  const storedHook = (): StoredWebhook => {
    const hook = parseWebhook((JSON.parse(readFileSync(senderFile, "utf8")) as Record<string, unknown>)[VAULT]);
    expect(hook !== null, "the sender's state file reads back");
    return hook;
  };
  /** What the sender saw of its last request: a status, or null when no answer came. */
  let seen: number | null = null;
  const startSender = () => {
    const hooks = { [VAULT]: storedHook() };
    return new Deliveries(hooks, {
      ownEvents: async (_id, fromLedger) => ledger.scan(fromLedger),
      invoice: async (_id, invoiceId) => ledger.read(invoiceId),
      post: async (url, headers, body) => {
        seen = null;
        seen = (await call(url, { method: "POST", headers, body })).status;
        return seen;
      },
      now: () => clock.now,
      save: () => writeFileAtomic(senderFile, JSON.stringify(hooks)),
      log: () => undefined,
    });
  };
  let sender = startSender();

  let order: OrderView | null = null;
  const steps: Step[] = [];

  /** The order as the shop's server answers for it right now. */
  const view = async (): Promise<OrderView> => {
    expect(order !== null, "an order was placed");
    return JSON.parse((await call(`${shopUrl()}/shop-api/orders/${order.id}`)).text) as OrderView;
  };

  /** Asks every side what it holds. */
  const after = async (): Promise<After> => {
    const now = await view();
    const file = await call(`${shopUrl()}/shop-api/orders/${now.id}/download`);
    expect(file.status === 200 || file.status === 402, "asking for the file answers 200 or 402");
    const onDisk = readOrders(readFileSync(join(dir, "shop-orders.json"), "utf8"));
    const invoice = ledger.read(BigInt(now.invoice));
    expect(invoice !== null && (invoice.status === "Open" || invoice.status === "Partial" || invoice.status === "Paid"), "the simulated vault has the invoice");
    const paid = ledger.all().find((event) => event.topics[0] === "invoice_paid" && event.topics[1] === BigInt(now.invoice));
    const health = sender.status(VAULT);
    return {
      ledger: invoice.status,
      shop: { state: now.state, rights: now.entitlements, received: now.attempts, download: file.status },
      disk: { orders: onDisk.length, shipped: onDisk.filter((entry) => entry.fulfilledAt !== null).length },
      sender: {
        owed: paid !== undefined && storedHook().after !== paid.id,
        failing: health.failing,
        failures: health.attempts,
        nextTryAt: health.nextAttemptAt === null ? null : health.nextAttemptAt - T0,
      },
      requests: door.requests,
      reached: door.reached,
    };
  };

  const record = async (told: Told): Promise<After> => {
    const held = await after();
    steps.push({ ...told, at: clock.now - T0, after: held } as Step);
    return held;
  };

  return {
    steps,
    /** Moves the lab's clock on. */
    wait(ms: number) {
      clock.now += ms;
    },

    /** A customer orders, and pays the invoice in full. */
    async checkout() {
      const product = productOf(PRODUCT);
      expect(product !== undefined, "the shop sells the product");
      const placed = await call(`${shopUrl()}/shop-api/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ product: PRODUCT, currency: "XLM" }),
      });
      order = JSON.parse(placed.text) as OrderView;
      expect(placed.status === 201 && order.state === "pending", "the order is placed and pending");
      const opened = await record({ kind: "order" });
      expect(opened.shop.rights === 0 && opened.disk.orders === 1, "a new order is on disk and has no right to its file");

      const before = ledger.all().length;
      const price = product.prices.XLM;
      const settled = ledger.pay(BigInt(order.invoice), price);
      expect("status" in settled && settled.status === "Paid", "the simulated vault marks the invoice paid");
      const paid = ledger.all().slice(before).find((event) => event.topics[0] === "invoice_paid");
      const data = (paid?.data ?? {}) as { net?: unknown; fee?: unknown };
      expect(typeof data.net === "bigint" && typeof data.fee === "bigint", "the simulated vault says what it paid out");
      const held = await record({ kind: "payment", amount: price.toString(), net: data.net.toString(), fee: data.fee.toString() });
      expect(held.ledger === "Paid" && held.shop.rights === 0 && held.sender.owed, "paid on the ledger, the shop not told yet, no right to the file");
      return { product: PRODUCT, currency: "XLM" as const, amount: price.toString(), invoice: order.invoice };
    },

    /** The sender looks at what it owes and, when a try is due, makes one request. */
    async attempt(kind: "initial" | "retry", fault: Fault): Promise<Delivery> {
      const before = door.requests;
      faults.push(fault);
      await sender.deliver(VAULT, kind === "initial");
      expect(door.requests === before + 1 && door.last !== null, "the sender makes exactly one request");
      const { reached, answer } = door.last;
      await record({ kind: "delivery", request: door.requests, try: kind, by: "sender", fault, reached, answer, seen });
      return steps[steps.length - 1] as Delivery;
    },

    /** The sender is asked before its wait is over. It must send nothing. */
    async tooEarly() {
      const before = door.requests;
      await sender.deliver(VAULT, false);
      expect(door.requests === before, "the sender waits out its backoff");
    },

    /** The same request the shop already took arrives again, as it was. */
    async repeat(): Promise<Delivery> {
      expect(door.held !== null, "the shop has taken a request that can come again");
      faults.push(null);
      const answer = await call(doorUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Waybill-Signature": door.held.signature },
        body: door.held.body,
      });
      expect(door.last !== null && door.last.reached, "the repeat reaches the shop's server");
      await record({ kind: "delivery", request: door.requests, try: "repeat", by: "network", fault: null, reached: true, answer: door.last.answer, seen: answer.status });
      return steps[steps.length - 1] as Delivery;
    },

    /** Stops and starts processes. A new one knows only what the old one wrote to disk. */
    async restart(who: ("shop" | "sender")[]): Promise<After> {
      if (who.includes("shop")) {
        await shop.stop();
        shop = await openShop();
      }
      if (who.includes("sender")) sender = startSender();
      return record({ kind: "restart", who });
    },

    /** The shop's server alone starts anew, to show what its files hold. */
    async reload(): Promise<After> {
      await shop.stop();
      shop = await openShop();
      return record({ kind: "reload" });
    },

    async close() {
      await shop.stop();
      await new Promise<void>((resolve) => {
        proxy.close(() => resolve());
        proxy.closeAllConnections();
      });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type Lab = Awaited<ReturnType<typeof sandbox>>;
const last = (lab: Lab): Step => lab.steps[lab.steps.length - 1] as Step;

/** The network brings the taken request again, a few times. Each must be acknowledged and add nothing. */
async function repeats(lab: Lab) {
  const before = last(lab).after;
  for (let n = 1; n <= REPEATS; n++) {
    lab.wait(2000);
    const again = await lab.repeat();
    expect(again.seen === 204, "a repeat is acknowledged");
    expect(again.after.shop.received === before.shop.received + n, "a repeat is counted by the shop");
    expect(again.after.shop.rights === 1 && again.after.disk.shipped === 1, "a repeat adds no right to the file");
  }
}

const STORIES: Record<ScenarioId, (lab: Lab) => Promise<{ open: number; recovered: number }>> = {
  /** Nothing goes wrong: the first try is taken and acknowledged. */
  async normal(lab) {
    const open = lab.steps.length - 1;
    const first = await lab.attempt("initial", null);
    expect(first.seen === 204 && first.after.shop.state === "fulfilled" && first.after.shop.rights === 1, "the first try ships the order");
    expect(!first.after.sender.owed && !first.after.sender.failing, "the sender knows the shop has it");
    const kept = await lab.reload();
    expect(kept.shop.rights === 1 && kept.shop.download === 200, "the right to the file is on disk");
    return { open, recovered: lab.steps.length - 1 };
  },

  /** The receiver answers 503 twice; both processes are restarted in between; the third try gets through. */
  async outage(lab) {
    const first = await lab.attempt("initial", "outage");
    expect(first.seen === 503 && first.after.sender.failing && first.after.sender.failures === 1, "the first try fails and is counted");
    expect(first.after.shop.rights === 0 && first.after.shop.state === "pending" && first.after.sender.owed, "paid, not delivered, no right to the file");
    const open = lab.steps.length - 1;

    const due = first.after.sender.nextTryAt;
    expect(due !== null && due > first.at, "the sender says when it will try again");
    lab.wait((due - first.at) / 2);
    await lab.tooEarly();
    lab.wait(due - first.at - (due - first.at) / 2);
    const second = await lab.attempt("retry", "outage");
    expect(second.seen === 503 && second.after.sender.failures === 2 && second.after.shop.rights === 0, "the second try fails and is counted");

    const back = await lab.restart(["shop", "sender"]);
    expect(back.shop.state === "pending" && back.sender.owed && back.disk.orders === 1, "after a restart the order is still pending and the event still owed");

    const waited = second.after.sender.nextTryAt;
    expect(waited !== null, "the sender had said when it would try again");
    lab.wait(waited - second.at);
    const third = await lab.attempt("retry", null);
    expect(third.seen === 204 && third.after.shop.state === "fulfilled" && third.after.shop.rights === 1, "the third try ships the order");
    expect(third.after.shop.received === 1 && !third.after.sender.owed && !third.after.sender.failing, "the shop took it once, and the sender knows");

    const kept = await lab.reload();
    expect(kept.shop.rights === 1 && kept.disk.shipped === 1 && kept.shop.download === 200, "one shipped order on disk, and its file can be fetched");
    return { open, recovered: lab.steps.length - 1 };
  },

  /** The shop takes the first try, but its answer is lost. The sender tries again, as it must. */
  async duplicate(lab) {
    const open = lab.steps.length - 1;
    const first = await lab.attempt("initial", "lost-answer");
    expect(first.reached && first.answer === 204 && first.seen === null, "the shop takes the event and the sender never hears");
    expect(first.after.shop.rights === 1 && first.after.sender.owed && first.after.sender.failing, "shipped at the shop, still owed as far as the sender knows");

    const due = first.after.sender.nextTryAt;
    expect(due !== null && due > first.at, "the sender says when it will try again");
    lab.wait(due - first.at);
    const second = await lab.attempt("retry", null);
    expect(second.seen === 204 && second.after.shop.received === 2, "the second try is taken as a repeat and acknowledged");
    expect(second.after.shop.rights === 1 && !second.after.sender.owed, "still one right to the file, and the sender knows");

    const kept = await lab.reload();
    expect(kept.shop.rights === 1 && kept.disk.shipped === 1, "one shipped order on disk");
    return { open, recovered: lab.steps.length - 1 };
  },
};

/** Plays one scenario in a sandbox of its own and returns what happened. */
export async function runScenario(id: ScenarioId): Promise<Scenario> {
  const lab = await sandbox();
  try {
    const order = await lab.checkout();
    const { open, recovered } = await STORIES[id](lab);
    if (id !== "normal") await repeats(lab);
    const end = last(lab).after;
    expect(end.shop.rights === 1 && end.disk.shipped === 1 && end.shop.download === 200, "the order ends with one right to its file");
    return { id, order, open, recovered, steps: lab.steps };
  } finally {
    await lab.close();
  }
}

/** Every scenario, each recorded on its own, as one trace. Checked against the schema before it is returned. */
export async function recordTrace(): Promise<Trace> {
  const scenarios: Scenario[] = [];
  for (const id of SCENARIOS) scenarios.push(await runScenario(id));
  return parseTrace(JSON.parse(JSON.stringify({ schema: TRACE_SCHEMA, ledger: "fixture", clock: "virtual", scenarios })));
}
