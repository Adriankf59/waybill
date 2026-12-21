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
 * The same runner plays a real payment instead, read from a recording of
 * testnet and checked by `recorded.ts`: then the vault is `RecordedLedger`,
 * which shows the recorded events as the story reaches them, and only the
 * shop, the sender, the door and the clock are this machine's.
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
import { basename, join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";

import { Deliveries, parseWebhook, type StoredWebhook } from "../../reconciler/src/delivery.ts";
import { writeFileAtomic } from "../../reconciler/src/store.ts";
import type { EventScan, Invoice, RawEvent, Transfer } from "../../sdk/src/index.ts";
import { type Currency, type OrderView, productOf, readOrders } from "./orders.ts";
import { RecordedLedger, type CheckedPayment } from "./recorded.ts";
import { startShop } from "./shop.ts";
import { SimLedger } from "./sim.ts";
import {
  parseTrace,
  RECORDED_SCENARIOS,
  RECORDED_TRACE_SCHEMA,
  SCENARIOS,
  TRACE_SCHEMA,
  type After,
  type Delivery,
  type Payment,
  type RecordedTrace,
  type Scenario,
  type ScenarioId,
  type Step,
  type Trace,
} from "./trace.ts";

/** An id for the simulated vault. Nothing is read from the vault of that name on testnet. */
const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
/** Where the lab's clock starts. Only differences from it are kept. */
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
const PRODUCT = "icons";
/** How often the network brings the same request again once the story is over. */
const REPEATS = 3;
/** How long the shop's invoices stay open, as the simulated vault opens them. */
const VALID_FOR_MS = 3_600_000;

type Fault = Delivery["fault"];

/**
 * Ports `fetch` refuses to call, whatever listens there (the Fetch standard's
 * "bad ports" from 1024 up). Where the system's ephemeral range starts low,
 * as it can on Windows, port 0 now and then hands out one of them, and a run
 * would fail for a reason no scenario is about.
 */
const FETCH_BLOCKED = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

/** What the lab needs of a vault. `SimLedger` is one made of fixtures; `RecordedLedger` is a recorded payment. */
interface LabLedger {
  issue(invoice: { asset: string; amount: bigint; metaHash?: Buffer }, validFor?: number): { invoiceId: bigint; txHash: string; expiresAt: bigint };
  pay(invoiceId: bigint, amount: bigint): { status: Invoice["status"] } | { skipped: string };
  cancel(invoiceId: bigint): void;
  read(invoiceId: bigint): Invoice | null;
  scan(fromLedger: number): EventScan;
  all(): RawEvent[];
  incoming(): Transfer[];
  readonly feeBps: bigint;
}

/** Everything about a scenario's world that is not the code under test. */
interface World {
  vault: string;
  /** Where the lab's clock starts. Only differences from it are kept. */
  t0: number;
  /** What the customer pays in. */
  currency: Currency;
  /** The vault, on the lab's clock. */
  ledger(now: () => number): LabLedger;
  /** The sender's checkpoint when its webhook is set: before anything the scenario does. */
  checkpoint: string;
  /** The invoice's amount at the vault for an order of `ordered`. The same, unless the scenario is about that. */
  invoiceAsks: (ordered: bigint) => bigint;
  /** Whether the scenario keeps what the shop read from disk after its last step (version 3 traces do; version 2 stays as it was). */
  keepsReopen: boolean;
}

const same = (ordered: bigint) => ordered;

/** A vault made of fixtures, on a clock that starts at `T0`. */
const fixtureWorld = (invoiceAsks: (ordered: bigint) => bigint = same): World => ({
  vault: VAULT,
  t0: T0,
  currency: "XLM",
  ledger: (now) => new SimLedger(VAULT, now),
  checkpoint: `${(999n << 32n).toString()}-0`,
  invoiceAsks,
  keepsReopen: false,
});

/**
 * A recorded payment's vault. The lab's clock starts when the payment was
 * settled on testnet; from there on it is moved by hand, like the fixtures'.
 */
const recordedWorld = (payment: CheckedPayment): World => ({
  vault: payment.facts.vault,
  t0: Date.parse(payment.paid.ledgerClosedAt),
  currency: payment.facts.currency,
  ledger: () => new RecordedLedger(payment),
  checkpoint: new RecordedLedger(payment).checkpoint(),
  invoiceAsks: same,
  keepsReopen: true,
});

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
 * One order in a world of its own: a vault, a shop, a sender, and the door
 * between them. Everything it wrote is removed by `close`.
 *
 * `invoiceAsks` lets a scenario open the invoice for another amount than the
 * order: a checkout that went wrong, which the shop has to notice.
 */
async function sandbox(world: World) {
  // This world's vault and the start of its clock, under the names the fixtures always had.
  const { vault: VAULT, t0: T0, invoiceAsks } = world;
  const dir = mkdtempSync(join(tmpdir(), "waybill-lab-"));
  /** This run's own name: its state folder's. Told to whoever started the run, never written into a trace. */
  const run = basename(dir).replace(/^waybill-lab-/, "");
  const clock = { now: T0 };
  const ledger = world.ledger(() => clock.now);
  // Signs between the two local processes of this run, and is gone with them.
  const secret = randomBytes(32).toString("hex");
  const keys = { vault: VAULT, invoicerSecret: Keypair.random().secret(), webhookSecret: secret, webhookUrl: "http://127.0.0.1/" };
  const openShop = async () => {
    for (;;) {
      const opened = await startShop({
        port: 0,
        stateDir: dir,
        keys,
        site: "http://localhost",
        issue: async (invoice) => ledger.issue({ ...invoice, amount: invoiceAsks(invoice.amount) }, VALID_FOR_MS / 1000),
        now: () => clock.now,
        log: () => undefined,
      });
      if (!FETCH_BLOCKED.has(opened.port)) return opened;
      await opened.stop();
    }
  };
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
  do {
    if (proxy.listening) await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  } while (FETCH_BLOCKED.has((proxy.address() as AddressInfo).port));
  const doorUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/hook`;

  // The sender's own state file, as the service keeps one.
  const senderFile = join(dir, "sender.json");
  writeFileAtomic(senderFile, JSON.stringify({ [VAULT]: { url: doorUrl, secret, after: world.checkpoint } }));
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
    expect(invoice !== null, "the simulated vault has the invoice");
    const payable = invoice.status === "Open" || invoice.status === "Partial";
    const paid = ledger.all().find((event) => event.topics[0] === "invoice_paid" && event.topics[1] === BigInt(now.invoice));
    const health = sender.status(VAULT);
    // The sender read every ledger after its checkpoint: a gap would be a payment it might never tell.
    expect(health.gap === null, "the sender reads every ledger after its checkpoint");
    return {
      ledger: {
        status: invoice.status,
        expired: payable && invoice.expiresAt !== 0n && BigInt(Math.floor(clock.now / 1000)) > invoice.expiresAt,
        asked: invoice.amount.toString(),
        received: (invoice.received - invoice.refunded).toString(),
        paidOut: invoice.paidOut.toString(),
      },
      shop: { state: now.state, rights: now.entitlements, received: now.attempts, download: file.status, review: now.review?.reason ?? null },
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
    run,
    /** Moves the lab's clock on. */
    wait(ms: number) {
      clock.now += ms;
    },

    /** A customer orders. The shop opens an invoice for it. */
    async order() {
      const product = productOf(PRODUCT);
      expect(product !== undefined, "the shop sells the product");
      const { currency } = world;
      const placed = await call(`${shopUrl()}/shop-api/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ product: PRODUCT, currency }),
      });
      order = JSON.parse(placed.text) as OrderView;
      expect(placed.status === 201 && order.state === "pending", "the order is placed and pending");
      const opened = await record({ kind: "order" });
      expect(opened.shop.rights === 0 && opened.disk.orders === 1 && opened.ledger.status === "Open", "a new order is on disk, unpaid, with no right to its file");
      return { product: PRODUCT, currency, amount: product.prices[currency].toString(), invoice: order.invoice };
    },

    /** A transfer of `amount` to the invoice's address, and what the simulated vault makes of it. */
    async pay(amount: bigint): Promise<Payment> {
      expect(order !== null, "an order was placed");
      const before = ledger.all().length;
      const result = ledger.pay(BigInt(order.invoice), amount);
      const paid = ledger.all().slice(before).find((event) => event.topics[0] === "invoice_paid");
      const data = (paid?.data ?? {}) as { net?: unknown; fee?: unknown };
      const out = typeof data.net === "bigint" && typeof data.fee === "bigint" ? { net: data.net.toString(), fee: data.fee.toString() } : { net: null, fee: null };
      await record({ kind: "payment", amount: amount.toString(), counted: "status" in result, reason: "skipped" in result ? result.skipped : null, ...out });
      return steps[steps.length - 1] as Payment;
    },

    /** Time passes, and the step says so. */
    async pass(ms: number): Promise<After> {
      clock.now += ms;
      return record({ kind: "wait" });
    },

    /** The vault's owner cancels the invoice. */
    async cancel(): Promise<After> {
      expect(order !== null, "an order was placed");
      ledger.cancel(BigInt(order.invoice));
      return record({ kind: "cancel" });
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

    /** The sender is asked while it owes nothing, or before its wait is over. It must send nothing. */
    async idle(why: string) {
      const before = door.requests;
      await sender.deliver(VAULT, false);
      expect(door.requests === before, why);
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

    /**
     * Stops the shop's server and drops the sender's engine, and starts new ones. A new one knows only what the old
     * one wrote to disk. Both are new objects inside this one process: `test/restart.test.ts` plays the same story
     * with every restart a new operating-system process.
     */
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

    /** The shop's server starts anew once more, after the story, and is asked what its files hold. Not a step of the recording. */
    async reopen(): Promise<After> {
      await shop.stop();
      shop = await openShop();
      return after();
    },

    /** The order as the shop answers for it, and all the simulated vault holds: what a published example is made from. */
    async evidence() {
      const now = await view();
      const invoice = ledger.read(BigInt(now.invoice));
      expect(invoice !== null, "the simulated vault has the invoice");
      return { order: now, invoice, events: ledger.all(), transfers: ledger.incoming(), feeBps: Number(ledger.feeBps), at: new Date(clock.now).toISOString() };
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

/** The customer pays the invoice in full, and the simulated vault pays out. */
async function payInFull(lab: Lab, amount: bigint) {
  const paid = await lab.pay(amount);
  expect(paid.counted && paid.net !== null && paid.after.ledger.status === "Paid", "the simulated vault marks the invoice paid and pays out");
  expect(paid.after.shop.rights === 0 && paid.after.sender.owed, "paid on the ledger, the shop not told yet, no right to the file");
}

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

interface Story {
  /** The invoice's amount at the vault for an order of `ordered`. The same, unless the scenario is about that. */
  invoiceAsks?: (ordered: bigint) => bigint;
  /** Whether the order ends with its one right to the file. */
  ships: boolean;
  /** Whether the same request arrives again after the story. */
  repeats: boolean;
  play(lab: Lab, price: bigint): Promise<{ open: number; recovered: number }>;
}

const STORIES: Record<ScenarioId, Story> = {
  /** The receiver answers 503 twice; shop and sender are both restarted in between; the third try gets through. */
  outage: {
    ships: true,
    repeats: true,
    async play(lab, price) {
      await payInFull(lab, price);
      const first = await lab.attempt("initial", "outage");
      expect(first.seen === 503 && first.after.sender.failing && first.after.sender.failures === 1, "the first try fails and is counted");
      expect(first.after.shop.rights === 0 && first.after.shop.state === "pending" && first.after.sender.owed, "paid, not delivered, no right to the file");
      const open = lab.steps.length - 1;

      const due = first.after.sender.nextTryAt;
      expect(due !== null && due > first.at, "the sender says when it will try again");
      lab.wait((due - first.at) / 2);
      await lab.idle("the sender waits out its backoff");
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
  },

  /** Nothing goes wrong: the first try is taken and acknowledged. */
  normal: {
    ships: true,
    repeats: false,
    async play(lab, price) {
      await payInFull(lab, price);
      const open = lab.steps.length - 1;
      const first = await lab.attempt("initial", null);
      expect(first.seen === 204 && first.after.shop.state === "fulfilled" && first.after.shop.rights === 1, "the first try ships the order");
      expect(!first.after.sender.owed && !first.after.sender.failing, "the sender knows the shop has it");
      const kept = await lab.reload();
      expect(kept.shop.rights === 1 && kept.shop.download === 200, "the right to the file is on disk");
      return { open, recovered: lab.steps.length - 1 };
    },
  },

  /** The shop takes the first try, but its answer is lost. The sender tries again, as it must. */
  duplicate: {
    ships: true,
    repeats: true,
    async play(lab, price) {
      await payInFull(lab, price);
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
  },

  /** The customer pays in two parts. Nothing is sent, and nothing released, until the invoice is covered. */
  partial: {
    ships: true,
    repeats: false,
    async play(lab, price) {
      const part = (price * 4n) / 10n;
      const first = await lab.pay(part);
      expect(first.counted && first.net === null && first.after.ledger.status === "Partial", "a part payment is counted and held");
      expect(first.after.ledger.received === part.toString() && first.after.ledger.paidOut === "0", "the vault holds the part and pays nothing out");
      expect(first.after.shop.rights === 0 && !first.after.sender.owed, "no right to the file, and nothing for the sender to tell");
      await lab.idle("nothing is sent for an invoice paid in part");
      const open = lab.steps.length - 1;

      lab.wait(60_000);
      const rest = await lab.pay(price - part);
      expect(rest.counted && rest.net !== null && rest.after.ledger.status === "Paid", "the rest covers the invoice, and the vault pays out");
      expect(rest.after.shop.rights === 0 && rest.after.sender.owed, "paid on the ledger, the shop not told yet");

      const told = await lab.attempt("initial", null);
      expect(told.seen === 204 && told.after.shop.state === "fulfilled" && told.after.shop.rights === 1, "the paid event ships the order");
      const kept = await lab.reload();
      expect(kept.shop.rights === 1 && kept.disk.shipped === 1, "one shipped order on disk");
      return { open, recovered: lab.steps.length - 1 };
    },
  },

  /**
   * The invoice at the vault asks half of what the shop's order asks. The
   * customer pays what the invoice asks, the vault marks it paid, and the
   * event is true. The shop must not ship on it.
   */
  mismatch: {
    invoiceAsks: (ordered) => ordered / 2n,
    ships: false,
    repeats: false,
    async play(lab, price) {
      const paid = await lab.pay(price / 2n);
      expect(paid.counted && paid.after.ledger.status === "Paid" && paid.after.ledger.asked === (price / 2n).toString(), "the vault is paid what its invoice asks");
      const open = lab.steps.length - 1;

      const told = await lab.attempt("initial", null);
      expect(told.reached && told.seen === 204, "the shop takes the event and keeps it");
      expect(told.after.shop.state === "needs_review" && told.after.shop.review === "other-amount", "the shop sees another amount than it asked and holds the order for a person");
      expect(told.after.shop.rights === 0 && told.after.shop.download === 402 && told.after.disk.shipped === 0, "nothing is released");
      expect(!told.after.sender.owed, "the sender has done its part");

      const kept = await lab.reload();
      expect(kept.shop.state === "needs_review" && kept.shop.rights === 0 && kept.shop.review === "other-amount", "the held event is on disk");
      return { open, recovered: lab.steps.length - 1 };
    },
  },

  /** Nobody pays in time. A payment that comes after the invoice expired is not counted. */
  expired: {
    ships: false,
    repeats: false,
    async play(lab, price) {
      const open = lab.steps.length - 1;
      const late = await lab.pass(VALID_FOR_MS + 60_000);
      expect(late.ledger.status === "Open" && late.ledger.expired && late.shop.rights === 0, "the invoice is past its expiry, unpaid");
      const paid = await lab.pay(price);
      expect(!paid.counted && paid.reason === "invoice expired" && paid.after.ledger.received === "0", "a payment after the expiry is not counted");
      expect(paid.after.ledger.status === "Open" && paid.after.shop.rights === 0 && !paid.after.sender.owed, "nothing is paid out and nothing released");
      await lab.idle("nothing is sent for a payment that was not counted");
      return { open, recovered: lab.steps.length - 1 };
    },
  },

  /** The vault's owner cancels the invoice. A payment that comes afterwards is not counted. */
  cancelled: {
    ships: false,
    repeats: false,
    async play(lab, price) {
      const open = lab.steps.length - 1;
      const closed = await lab.cancel();
      expect(closed.ledger.status === "Cancelled" && closed.shop.rights === 0, "the invoice is cancelled");
      const paid = await lab.pay(price);
      expect(!paid.counted && paid.reason === "invoice closed" && paid.after.ledger.status === "Cancelled", "a payment to a cancelled invoice is not counted");
      expect(paid.after.shop.rights === 0 && !paid.after.sender.owed, "nothing is paid out and nothing released");
      await lab.idle("nothing is sent for a payment that was not counted");
      return { open, recovered: lab.steps.length - 1 };
    },
  },
};

/** Plays one scenario in `world`, in a sandbox of its own, and returns what happened. `onRun` is told the run's own name. */
async function play(id: ScenarioId, world: World, onRun?: (run: string) => void): Promise<Scenario> {
  const story = STORIES[id];
  const lab = await sandbox(world);
  onRun?.(lab.run);
  try {
    const order = await lab.order();
    const { open, recovered } = await story.play(lab, BigInt(order.amount));
    if (story.repeats) await repeats(lab);
    const end = last(lab).after;
    if (story.ships) expect(end.shop.rights === 1 && end.disk.shipped === 1 && end.shop.download === 200, "the order ends with one right to its file");
    else expect(end.shop.rights === 0 && end.disk.shipped === 0 && end.shop.download === 402, "the order ends with no right to its file");
    // After the repeats, a new server reads the files once more: still one right, or still none.
    const reopened = await lab.reopen();
    expect(reopened.shop.rights === end.shop.rights && reopened.disk.shipped === end.disk.shipped && reopened.shop.received === end.shop.received, "a new server reads what the last step held");
    return world.keepsReopen ? { id, order, open, recovered, steps: lab.steps, reopened } : { id, order, open, recovered, steps: lab.steps };
  } finally {
    await lab.close();
  }
}

/** Plays one scenario against a vault made of fixtures and returns what happened. */
export async function runScenario(id: ScenarioId): Promise<Scenario> {
  return play(id, fixtureWorld(STORIES[id].invoiceAsks));
}

/**
 * Plays one scenario against a recorded payment: the payment, its settlement
 * and its paid event are testnet's, from the recording; the shop, the sender,
 * the outage and the clock are this machine's.
 */
export async function runRecordedScenario(id: ScenarioId, payment: CheckedPayment, onRun?: (run: string) => void): Promise<Scenario> {
  if (!RECORDED_SCENARIOS.includes(id)) throw new Error(`The ${id} scenario is not replayed with a recorded payment`);
  return play(id, recordedWorld(payment), onRun);
}

/**
 * Plays the payment in two parts to its end, in a sandbox of its own, and
 * returns the order and its simulated ledger. The published example at
 * /proof/ is made from this, so it shows what the engine and the shop did.
 */
export async function playForProof() {
  const story = STORIES.partial;
  const lab = await sandbox(fixtureWorld(story.invoiceAsks));
  try {
    const order = await lab.order();
    await story.play(lab, BigInt(order.amount));
    return await lab.evidence();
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

/**
 * The scenarios a recorded payment is replayed through, as one trace with
 * the payment's public facts as its source. Checked against the schema,
 * which holds every scenario against that source, before it is returned.
 */
export async function recordRecordedTrace(payment: CheckedPayment, onRun?: (scenario: ScenarioId, run: string) => void): Promise<RecordedTrace> {
  const scenarios: Scenario[] = [];
  for (const id of RECORDED_SCENARIOS) scenarios.push(await runRecordedScenario(id, payment, (run) => onRun?.(id, run)));
  const trace = parseTrace(JSON.parse(JSON.stringify({ schema: RECORDED_TRACE_SCHEMA, ledger: "recorded", clock: "virtual", source: payment.facts, scenarios })));
  if (trace.schema !== RECORDED_TRACE_SCHEMA) throw new Error("Unexpected: the trace is not of a recorded payment");
  return trace;
}
