// The demo's second act with no network: the story `npm run demo:outage`
// plays on testnet, told here on a vault made of fixtures (`SimLedger`).
//
// First on a world of this test's own. The shop's server is the real one, on a
// local port with its state in a temporary folder, and it is really closed and
// started again. So are the service's delivery engine, its way of posting and
// its state file. The clock is moved, never waited for.
//
// A scoreboard is worth what it takes to fail it. So for every fault that a
// row of the act can name there is a lie here, told by the shop, by the
// service or by the ledger, that this row has to catch.
//
// Then as the command does it: `scripts/outage.ts` sets its own stage, with
// the real service and the real set-up, on a simulation of testnet
// (`simulated-testnet.ts`). After that come the patience and the time-outs of
// `scripts/testnet.ts`, against an RPC on this machine.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers";
import { Account, Asset, Keypair, Networks, Operation, rpc, TransactionBuilder } from "@stellar/stellar-sdk";

import { Deliveries, type StoredWebhook } from "../../reconciler/src/delivery.ts";
import { writeFileAtomic } from "../../reconciler/src/store.ts";
import { audit, type VerifyReport } from "../../reconciler/src/verify.ts";
import { post } from "../../reconciler/src/webhook.ts";
import { FeeTooHigh } from "../../sdk/src/chain.ts";
import { Chain, depositAddress, held, type Invoice, parseSettlement, type RawEvent, type Settlement } from "../../sdk/src/index.ts";
import { complaintIn, filesOf, freePort, outageAct, putOffIn, SERVICE_LIMITS } from "../../../scripts/outage.ts";
import { patient, persist, Testnet, within, withLink } from "../../../scripts/testnet.ts";
import { type ActWorld, allHeld, type Check, heldLine, playOutage, PROMISES, Scorecard, scoreLines, unplayed, verdict } from "../src/act.ts";
import { type OrderView, readOrders } from "../src/orders.ts";
import { startShop } from "../src/shop.ts";
import { SimLedger } from "../src/sim.ts";
import { hashOf, muxIdOf, SimulatedTestnet, VAULT } from "./simulated-testnet.ts";

/** Where `SimLedger` pays out. */
const PAYOUT = "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5";
const SECRET = "a".repeat(64);
const SERVICE_KEY = Keypair.random().secret();
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
/** The service makes a pass over a vault every three seconds, and tells the shop at the end of it. */
const PASS_MS = 3000;

const closed = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

const listening = (server: Server, port: number) =>
  new Promise<void>((resolve, reject) => {
    server.removeAllListeners("error").once("error", reject).listen(port, "127.0.0.1", resolve);
  });

const turn = (ms = 5) => new Promise<void>((resolve) => wait(resolve, ms));

/** `open`, tried anew while the port is taken: for a moment it can be the near end of somebody's connection. */
async function reopened<T>(open: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await open();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || tries === 50) throw error;
      await turn(20);
    }
  }
}

/* ----------------------------------------------------------- the act's world */

const inOneCall = (event: RawEvent): RawEvent => ({ ...event, txHash: hashOf(event.ledger) });

/** The audit of `npm run verify`, on what the simulated vault did. */
function auditOf(ledger: SimLedger, transfers = ledger.incoming()): VerifyReport {
  const settlements = ledger.all().map(parseSettlement).filter((one): one is Settlement => one !== null);
  const invoices = new Map<bigint, Invoice>();
  const allocated = new Map<string, bigint>();
  for (const id of [1n, 2n]) {
    const invoice = ledger.read(id);
    if (invoice === null) continue;
    invoices.set(id, invoice);
    allocated.set(invoice.asset, (allocated.get(invoice.asset) ?? 0n) + held(invoice));
  }
  const findings = audit({ transfers, settlements, invoices, allocated, cursor: settlements.at(-1)?.reported ?? null, scannedFrom: 0, complete: true });
  const { latestLedger } = ledger.scan(0);
  return {
    scannedFrom: 1000,
    scannedTo: latestLedger,
    complete: true,
    invoices,
    transfers: transfers.length,
    settlements: settlements.length,
    findings,
    ok: findings.every((finding) => finding.level !== "mismatch"),
    live: [1000, latestLedger],
    recorded: null,
  };
}

/** What the shop answered, and what whoever asked gets to see of it. */
type Answer = { status: number; text: string };

interface Stage {
  /** Puts something else in the place of a part of the world. The folders are where the service and the shop keep their files. */
  change?: (world: ActWorld, ledger: SimLedger, folders: { service: string; shop: string }) => Partial<ActWorld>;
  /** Changes the shop's answers on their way out, to the buyer and to the service. `asked` is the method and the path. */
  tamper?: (asked: string, answer: Answer) => Answer;
  /** The service's recorder has not been round since the first invoice. */
  unrecorded?: boolean;
}

/** The act's world without a network. */
async function stage(t: TestContext, { change, tamper, unrecorded = false }: Stage = {}) {
  const dir = mkdtempSync(join(tmpdir(), "waybill-act-"));
  const [serviceDir, shopDir] = [join(dir, "service"), join(dir, "shop")];
  mkdirSync(join(serviceDir, "history"), { recursive: true });
  const clock = { now: T0 };
  const ledger = new SimLedger(VAULT, () => clock.now);
  const lines: string[] = [];

  const port = await freePort();
  /** The shop as the act and the service reach it, on the port it always has: itself, or a front that passes everything on and changes the answers. */
  const openShop = async (): Promise<{ server: Server; stop: () => Promise<void> }> => {
    const own = tamper === undefined ? port : await freePort();
    const shop = await reopened(() =>
      startShop({
        port: own,
        stateDir: shopDir,
        keys: { vault: VAULT, invoicerSecret: Keypair.random().secret(), webhookSecret: SECRET, webhookUrl: `http://127.0.0.1:${port}/shop-api/webhook` },
        site: "http://localhost:5173",
        issue: async (invoice) => ledger.issue(invoice),
        now: () => clock.now,
        log: () => undefined,
      }),
    );
    if (tamper === undefined) return shop;
    const front = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const answer = await fetch(`http://127.0.0.1:${shop.port}${request.url}`, {
        method: request.method,
        headers: { "Content-Type": "application/json", "Waybill-Signature": String(request.headers["waybill-signature"] ?? ""), Connection: "close" },
        body: request.method === "POST" ? body : undefined,
      });
      const { status, text } = tamper(`${request.method} ${request.url}`, { status: answer.status, text: await answer.text() });
      response.writeHead(status).end(text);
    });
    await reopened(() => listening(front, port));
    return { server: front, stop: () => closed(front).then(shop.stop) };
  };
  let shop = await openShop();
  t.after(async () => {
    await shop.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  // The service's state folder, as it is once it has saved twice: the checkpoint is from before anything the act does.
  const stateFile = join(serviceDir, "service.json");
  const hook: StoredWebhook = { url: `http://127.0.0.1:${port}/shop-api/webhook`, secret: SECRET, after: `${999n << 32n}-0` };
  for (let saves = 0; saves < 2; saves++) writeFileAtomic(stateFile, JSON.stringify({ secret: SERVICE_KEY, vaults: [VAULT], unusedSince: {}, webhooks: { [VAULT]: hook } }));
  /** What came of each time the service called the shop: the status, or why there was none. */
  const heard: (number | string)[] = [];
  const logged: string[] = [];
  /** A delivery engine that knows what is in that folder, and nothing else. */
  const startSender = () => {
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as { webhooks: Record<string, StoredWebhook> };
    return new Deliveries(state.webhooks, {
      ownEvents: async (_id, fromLedger) => {
        const scan = ledger.scan(fromLedger);
        return { ...scan, events: scan.events.map(inOneCall) };
      },
      invoice: async (_id, invoiceId) => ledger.read(invoiceId),
      post: async (url, headers, body) => {
        try {
          heard.push(await post(url, headers, body, true));
        } catch (error) {
          heard.push(String((error as NodeJS.ErrnoException).code));
          throw error;
        }
        return heard.at(-1) as number;
      },
      now: () => clock.now,
      save: () => writeFileAtomic(stateFile, JSON.stringify(state)),
      log: (line) => logged.push(line),
    });
  };
  /** Null while there is none. */
  let sender: Deliveries | null = startSender();
  let nextPass = T0;
  let settled = false;

  const whole: ActWorld = {
    shop: { vault: VAULT, port },
    payout: PAYOUT,
    // A transfer and the pass that settles it are one step here.
    pay: async (_asset, address, amount) => {
      ledger.pay(muxIdOf(address), amount);
      settled = true;
      nextPass = clock.now;
      return { tx: "", ledger: ledger.incoming().at(-1)?.ledger ?? 0 };
    },
    invoice: async (id) => ledger.read(id),
    events: async (id) => ledger.all().filter((event) => event.topics[1] === id).map(inOneCall),
    balance: async () =>
      ledger.all().reduce((sum, { topics, data }) => (topics[0] === "invoice_paid" ? sum + (data as { net: bigint }).net : sum), 5_000_000n),
    closeShop: () => shop.stop(),
    openShop: async () => {
      shop = await openShop();
      return shop.server;
    },
    sender: async () => {
      // What `fetch` throws when nobody listens.
      if (sender === null) throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
      return sender.status(VAULT);
    },
    complaint: () => complaintIn(logged),
    stopService: async () => {
      sender = null;
      // By now its recorder has written down what the vault emitted, the payment too.
      const recording = JSON.stringify(ledger.all().map(inOneCall), (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value));
      if (!unrecorded) writeFileSync(join(serviceDir, "history", `${VAULT}.json`), recording);
    },
    startService: async () => {
      sender = startSender();
    },
    disk: () => filesOf(serviceDir),
    deleteRecordings: () => rmSync(join(serviceDir, "history"), { recursive: true, force: true }),
    audit: async () => auditOf(ledger),
    now: () => clock.now,
    wait: async (ms) => {
      const until = clock.now + ms;
      for (; nextPass <= until; nextPass = clock.now + PASS_MS) {
        clock.now = Math.max(clock.now, nextPass);
        await sender?.deliver(VAULT, settled);
        settled = false;
      }
      clock.now = until;
    },
    say: (line) => lines.push(line),
    link: () => null,
  };
  const ordersOnDisk = () => readOrders(readFileSync(join(shopDir, "shop-orders.json"), "utf8"));
  return {
    world: { ...whole, ...change?.(whole, ledger, { service: serviceDir, shop: shopDir }) },
    heard,
    lines,
    ordersOnDisk,
    /** What a new server on the same files answers about every order there is, and for its file. */
    readBack: async () => {
      await shop.stop();
      shop = await openShop();
      const ask = (path: string) => fetch(`http://127.0.0.1:${port}/shop-api/orders/${path}`, { headers: { Connection: "close" } });
      return Promise.all(
        ordersOnDisk().map(async ({ id }) => {
          const { invoice, state, entitlements, attempts } = (await (await ask(id)).json()) as OrderView;
          return { invoice, state, entitlements, attempts, file: (await ask(`${id}/download`)).status };
        }),
      );
    },
  };
}

type Row = keyof typeof PROMISES;
const rowOf = (checks: Check[], row: Row) => checks.find(({ what }) => what === PROMISES[row]) as Check;
/** The rows that did not hold, as "words: what came of it". Null stands for one that was not reached. */
const broken = (checks: Check[]) => checks.filter((check) => check.held !== true).map(({ what, held: holds, found }) => (holds === null ? null : `${what}: ${found}`));

test("the second act, with no network: paid while nobody listens on the shop's port, two tries in vain, both started again, the first try taken, three repeats, one right to the file", async (t) => {
  const act = await stage(t);
  const checks = await playOutage(act.world);

  assert.deepEqual(broken(checks), []);
  assert.equal(heldLine(checks), "12 of 12 checks held");
  assert.deepEqual(act.heard, ["ECONNREFUSED", "ECONNREFUSED", 204], "what came of the service's calls: the repeats are not its own");

  // A server that never saw any of it reads one right to the file, and none for the order nobody paid.
  assert.deepEqual(await act.readBack(), [
    { invoice: "1", state: "fulfilled", entitlements: 1, attempts: 4, file: 200 },
    { invoice: "2", state: "pending", entitlements: 0, attempts: 0, file: 402 },
  ]);

  const told = act.lines.join("\n");
  for (const fact of [
    /the shop opens invoice 1 for 10 XLM, with a deposit address of its own:\n +WAT6N25U/,
    /the file it is for is locked \(402\)/,
    /a second order gets invoice 2\. Nobody will pay it/,
    /its server is closed\. A connection to port \d+, where it listened: refused/,
    /pays the merchant out in the same call: 9\.95 XLM, and 0\.05 XLM fee/,
    /the merchant's account holds 9\.95 XLM more/,
    /try 1: nobody answers\. By the service's count that is 1 in a row, and it tries again in 5 s\n +the reason, from its log: connect ECONNREFUSED 127\.0\.0\.1:\d+/,
    /try 2: nobody answers\. By the service's count that is 2 in a row, and it tries again in \d+ s\n +a connection to the shop, once more: refused/,
    /Waybill's service is ended\. A connection to its port: refused/,
    /a checkpoint from before the payment\.\n +There is no queue, and no word of the payment\n +\(It also had a copy of the vault's events, made for audits\. The demo deleted that/,
    /the shop's server is started again after \d+ s, on the same port and the files it left\n +asked, it has the order as pending, its file locked \(402\), and heard of it 0 times/,
    /a new service is started on that state folder, in this same process\. It counts 0 failed tries/,
    /its first try: the shop answers 204, \d+ s after the payment\n +what it took is the vault's own paid event, \d+-\d+/,
    /the file is released \(200\), and names the transaction.*\n.*as long as the RPC keeps it:\n +http:\/\/localhost:5173\/pay\/\?vault=CAT6N25U\w+&id=1&d=/,
    /the demo sends that signed notification 3 times more, .*: 204, 204, 204/,
    /arrivals the shop counts: 4, of which 4 for one and the same event\. Rights to the file: 1/,
    /at the vault it is Open; the shop heard of it 0 times; its file is locked \(402\)/,
    /No mismatches: every settlement matches a transfer/,
  ]) {
    assert.match(told, fact);
  }
  assert.doesNotMatch(told, /null|undefined|NaN|offline|switch/);
  // An order's id is the buyer's key to its file, the secret signs the shop's webhooks, and the key settles.
  for (const secret of [SECRET, SERVICE_KEY, ...act.ordersOnDisk().map(({ id }) => id)]) assert.equal(told.includes(secret), false);

  // The service makes its copies of the events once a minute. Without one there is none to speak of.
  const early = await stage(t, { unrecorded: true });
  assert.deepEqual(broken(await playOutage(early.world)), []);
  assert.match(early.lines.join("\n"), /There is no queue, and no word of the payment\n +t\+/);
});

test("on a machine so slow that the service has tried more often than twice, the act says how often and still holds", async (t) => {
  // Every wait takes a hundred times as long as asked for. The service goes on meanwhile.
  const act = await stage(t, { change: ({ wait: once }) => ({ wait: (ms) => once(ms * 100) }) });
  assert.deepEqual(broken(await playOutage(act.world)), []);
  const vain = act.heard.length - 1;
  assert.ok(vain > 2, `${vain} tries in vain`);
  assert.deepEqual(act.heard, [...Array<string>(vain).fill("ECONNREFUSED"), 204]);
  assert.match(act.lines.join("\n"), new RegExp(`try 2: nobody answers\\. By the service's count that is ${vain} in a row`));
});

test("a network that goes away in the middle is waited for, and one that stays away is what the act ends with", async (t) => {
  const away = (asks: number): Stage => ({
    change: ({ events }) => {
      let asked = 0;
      return { events: async (id) => (++asked <= asks ? Promise.reject(new TypeError("fetch failed")) : events(id)) };
    },
  });
  const back = await stage(t, away(25));
  assert.deepEqual(broken(await playOutage(back.world)), []);
  const gone = await stage(t, away(Infinity));
  assert.equal(
    broken(await playOutage(gone.world))[0],
    "paid while the shop's server is down: waited 150 s for the vault to settle the payment and pay the merchant out: fetch failed",
  );
});

/* ---------------------------------------------------------------- the lies */

/** Changes what the shop says of an order, wherever it says it. */
const ofOrder = (change: (order: OrderView) => Record<string, unknown>): Stage => ({
  tamper: (asked, answer) => {
    if (!/ \/shop-api\/orders(\/[0-9a-f]{32})?$/.test(asked) || answer.status >= 300) return answer;
    const order = JSON.parse(answer.text) as OrderView;
    return { ...answer, text: JSON.stringify({ ...order, ...change(order) }) };
  },
});
const ofFile = (change: (answer: Answer) => Partial<Answer>): Stage => ({
  tamper: (asked, answer) => (asked.endsWith("/download") ? { ...answer, ...change(answer) } : answer),
});
/** Another status for the `nth` webhook the shop answers. */
const ofWebhook = (nth: number, status: number): Stage => {
  let seen = 0;
  return { tamper: (asked, answer) => (asked === "POST /shop-api/webhook" && ++seen === nth ? { ...answer, status } : answer) };
};
const ofInvoice = (change: (invoice: Invoice, id: bigint) => Partial<Invoice>): Stage => ({
  change: ({ invoice }) => ({
    invoice: async (id) => {
      const read = await invoice(id);
      return read === null ? null : { ...read, ...change(read, id) };
    },
  }),
});
/** Other data in an event of the vault's, or another transaction for it. */
const ofEvent = (name: string, data: Record<string, unknown>, more: Partial<RawEvent> = {}): Stage => ({
  change: ({ events }) => ({
    events: async (id) => (await events(id)).map((event) => (event.topics[0] === name ? { ...event, ...more, data: { ...(event.data as object), ...data } } : event)),
  }),
});
const ofWorld = (change: NonNullable<Stage["change"]>): Stage => ({ change });
/** Something else in the service's state, or in the shop's webhook there. */
const ofState = (file: "service.json" | "service.json.bak", change: (hook: StoredWebhook, paidEvent: RawEvent) => object): Stage =>
  ofWorld(({ disk }, ledger) => ({
    disk: () => {
      const files = disk();
      const state = JSON.parse(files[file] as string) as { webhooks: Record<string, StoredWebhook> };
      const event = ledger.all().find(({ topics }) => topics[0] === "invoice_paid") as RawEvent;
      return { ...files, [file]: JSON.stringify({ ...state, ...change(state.webhooks[VAULT] as StoredWebhook, inOneCall(event)) }) };
    },
  }));
const ofHook = (change: (hook: StoredWebhook, paidEvent: RawEvent) => object) =>
  ofState("service.json", (hook, paidEvent) => ({ webhooks: { [VAULT]: { ...hook, ...change(hook, paidEvent) } } }));
/** What the audit reports, changed. */
const ofAudit = (change: Partial<VerifyReport>): Stage => ofWorld(({ audit: honest }) => ({ audit: async () => ({ ...(await honest()), ...change }) }));

/** A row, a lie, and the fault that the act has to find in that row for it. */
const LIES: [row: Row, fault: string, lie: Stage][] = [
  ["opened", "the address is not this invoice's", ofOrder(() => ({ address: depositAddress(VAULT, 7n) }))],
  ["opened", "the vault asks for another asset", ofInvoice(() => ({ asset: VAULT }))],
  ["opened", "the vault asks for another amount", ofInvoice(({ amount }) => ({ amount: amount + 1n }))],
  ["opened", "the invoice is not open", ofInvoice(() => ({ status: "Cancelled" }))],
  ["opened", "the file is not locked", ofFile(({ status }) => ({ status: status === 402 ? 200 : status }))],

  // The server is closed only once the money is on its way, or opened again as soon as it has arrived.
  ["paid", "the shop was there before the payment", ofWorld(({ closeShop, pay }) => ({ closeShop: async () => {}, pay: async (...sent) => closeShop().then(() => pay(...sent)) }))],
  ["paid", "the shop was there after it", ofWorld(({ openShop, pay }) => ({ pay: async (...sent) => openShop().then(() => pay(...sent)) }))],
  ["paid", "the vault settled another transfer", ofWorld(({ pay }) => ({ pay: async (...sent) => ({ ...(await pay(...sent)), ledger: 1 }) }))],
  ["paid", "the vault settled another amount", ofEvent("invoice_settled", { amount: 1n })],

  ["paidOut", "not in the settling call", ofEvent("invoice_settled", {}, { txHash: "ab".repeat(32) })],
  ["paidOut", "not to the merchant's address", ofWorld(() => ({ payout: Keypair.random().publicKey() }))],
  ["paidOut", "not all of the payment", ofEvent("invoice_paid", { fee: 0n })],
  ["paidOut", "the merchant's balance rose by 10 XLM", ofWorld(({ balance }) => ({ balance: async (...asked) => ((await balance(...asked)) * 200n) / 199n }))],

  // A service that says it finds nobody, with the shop's server up all the time.
  ...(["first", "second"] as const).flatMap((row): (typeof LIES)[number][] => [
    [row, "the shop is there", ofWorld(() => ({ closeShop: async () => {}, sender: async () => ({ attempts: 2, nextAttemptIn: 5000 }) }))],
    [row, "the service gives another reason", ofWorld(() => ({ complaint: () => "No answer in time" }))],
    [row, "the service gives another reason", ofWorld(() => ({ complaint: () => null }))],
  ]),

  ["queue", "the service is still there: answered", ofWorld(() => ({ stopService: async () => {} }))],
  // It hangs up on whoever asks it something. That is not the same as being gone.
  ["queue", "the service is still there: UND_ERR_SOCKET", ofWorld(({ sender, stopService }) => {
    let stopped = false;
    return {
      stopService: async () => stopService().then(() => void (stopped = true)),
      sender: () => (stopped ? Promise.reject(new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } })) : sender()),
    };
  })],
  ["queue", "there is more: queue.json", ofWorld(({ disk }) => ({ disk: () => ({ ...disk(), "queue.json": "[]" }) }))],
  ["queue", "there is more: queue in service.json", ofState("service.json", () => ({ queue: [] }))],
  ["queue", "there is more: queue in service.json.bak", ofState("service.json.bak", () => ({ queue: [] }))],
  ["queue", "there is more: parked in service.json", ofHook(() => ({ parked: [] }))],
  ["queue", `there is more: ${PAYOUT} in service.json`, ofState("service.json", (hook) => ({ webhooks: { [VAULT]: hook, [PAYOUT]: hook } }))],
  ["queue", `there is more: ${PAYOUT} in service.json`, ofState("service.json", () => ({ vaults: [VAULT, PAYOUT] }))],
  ["queue", `there is more: ${PAYOUT} in service.json`, ofState("service.json", () => ({ unusedSince: { [PAYOUT]: T0 } }))],
  ["queue", `there is more: history/${VAULT}.json`, ofWorld(() => ({ deleteRecordings: () => {} }))],
  // Something odd that goes with the recordings has been there all the same.
  ["queue", "there is more: history/queue.json", ofWorld(({ disk, deleteRecordings }) => {
    let deleted = false;
    return {
      disk: () => (deleted ? disk() : { ...disk(), "history/queue.json": "[]" }),
      deleteRecordings: () => {
        deleteRecordings();
        deleted = true;
      },
    };
  })],
  ["queue", "the address is not the shop's", ofHook(({ url }) => ({ url: url.replace("shop-api", "elsewhere") }))],
  ["queue", "the checkpoint has passed the payment", ofHook((_hook, paidEvent) => ({ after: paidEvent.id }))],
  ["queue", "the checkpoint has passed the payment", ofHook(() => ({ after: `${1n << 62n}-0` }))],
  ["queue", "the payment is named there", ofHook((_hook, { txHash }) => ({ secret: txHash }))],

  ["back", "the order is not pending", ofOrder(({ state }) => ({ state: state === "pending" ? "retrying" : state }))],
  ["back", "the file is not locked", ofFile(({ status }) => ({ status: status === 402 ? 200 : status }))],
  ["back", "somebody told it already", ofOrder(({ attempts }) => ({ attempts: attempts + 1 }))],

  // The old one goes on, and with it what it remembers.
  ["taken", "it knows of the old one's tries", ofWorld(({ sender, startService }) => {
    let started = false;
    return {
      startService: async () => {
        await startService();
        started = true;
      },
      sender: async () => ({ ...(await sender()), ...(started ? { attempts: 2 } : {}) }),
    };
  })],
  // The shop comes back and turns the service away once more. The try after that would be taken, and is not the next one.
  ["taken", "it was not taken", ofWebhook(1, 503)],
  ["taken", "it was not taken", ofWebhook(1, 200)],
  ["taken", "what the shop took is not the vault's paid event", ofOrder(({ delivery }) => ({ delivery: delivery && { ...delivery, eventId: "1-0" } }))],
  ["taken", "the shop counts it more than once", ofOrder(({ delivery }) => ({ delivery: delivery && { ...delivery, times: delivery.times + 1 } }))],

  ["released", "it cannot be fetched", ofFile(({ status }) => ({ status: status === 200 ? 500 : status }))],
  ["released", "it does not name the settling transaction", ofFile(() => ({ text: "<svg/>" }))],
  ["released", "the order is not fulfilled", ofOrder(() => ({ state: "pending" }))],
  ["released", "the order has not exactly one right to it", ofOrder(({ entitlements }) => ({ entitlements: entitlements * 2 }))],

  ["repeats", "one was not acknowledged", ofWebhook(3, 500)],
  ["repeats", "the shop does not take them for the same event", ofOrder(({ delivery }) => ({ delivery: delivery && { ...delivery, times: 1 } }))],
  ["repeats", "the shop counts other arrivals than its server answered", ofOrder(({ attempts }) => ({ attempts: attempts * 2 }))],
  ["repeats", "the rights to the file are no longer one", ofOrder(({ entitlements, delivery }) => ({ entitlements: delivery === null ? entitlements : delivery.times }))],
  ["repeats", "the order was released anew", ofOrder(({ fulfilledAt, delivery }) => ({ fulfilledAt: fulfilledAt && `${fulfilledAt} ${delivery?.times}` }))],

  ["control", "the vault has it as paid", ofInvoice((_invoice, id) => (id === 2n ? { status: "Paid" } : {}))],
  ["control", "the vault has money for it", ofInvoice((_invoice, id) => (id === 2n ? { received: 1n } : {}))],
  ["control", "the shop was told something", ofOrder(({ invoice, attempts }) => ({ attempts: invoice === "2" ? 1 : attempts }))],
  ["control", "it has a right to its file", ofOrder(({ invoice, entitlements }) => ({ entitlements: invoice === "2" ? 1 : entitlements }))],
  ["control", "the file is not locked", ofFile(({ status }) => ({ status: status === 402 ? 200 : status }))],

  ["audit", "the books do not match the ledger", ofWorld((_world, ledger) => ({ audit: async () => auditOf(ledger, ledger.incoming().map((transfer) => ({ ...transfer, muxId: 2n }))) }))],
  ["audit", "not all of the vault's history was in view", ofAudit({ complete: false })],
  ["audit", "that is not the one payment there was", ofAudit({ transfers: 2 })],
  ["audit", "it was not settled once", ofAudit({ settlements: 0 })],
];

test("whatever a row of the act can find wrong it does find: a lie for every fault it names, told by the shop, by the service or by the ledger", async (t) => {
  const missed: string[] = [];
  await Promise.all(
    LIES.map(async ([row, fault, lie]) => {
      const act = await stage(t, lie);
      const checks = await playOutage(act.world);
      const { held: holds, found } = rowOf(checks, row);
      const wrong = found.split(" (wrong: ")[1] ?? "";
      if (holds !== false || !wrong.includes(fault) || allHeld(checks)) missed.push(`${row}: ${fault} (${holds}, ${found})`);
    }),
  );
  assert.deepEqual(missed, []);

  // And none is left out. The act's own source has them: each a line in the verdict of its row, as far as its words are fixed.
  const inTheAct: [row: Row, fault: string][] = [];
  let rows: Row[] = [];
  for (const line of readFileSync("packages/shop/src/act.ts", "utf8").split(/\r?\n/)) {
    const judged = /card\.judge\((?:"(\w+)"|name),/.exec(line);
    if (judged !== null) rows = judged[1] === undefined ? ["first", "second"] : [judged[1] as Row];
    const fault = /^ +(?:"([^"]+)"|\[`([^`$]+)\$.*`\]): .*,$/.exec(line);
    if (fault !== null) for (const row of rows) inTheAct.push([row, (fault[1] ?? fault[2]) as string]);
  }
  assert.ok(inTheAct.length >= 42, `${inTheAct.length} faults were found in the act`);
  assert.deepEqual(new Set(inTheAct.map(([row]) => row)), new Set(Object.keys(PROMISES)), "every row can find something wrong");
  assert.deepEqual(inTheAct.filter(([row, fault]) => !LIES.some(([told, of]) => told === row && of.startsWith(fault))), []);
});

test("one promise that does not hold is one row, said with what is wrong, and the act goes on to the others", async (t) => {
  // The money for the fee went missing on its way.
  const act = await stage(t, ofEvent("invoice_paid", { fee: 0n }));
  const checks = await playOutage(act.world);
  assert.deepEqual(broken(checks), ["merchant paid out in the settling call: 9.95 XLM, and 0 XLM fee (wrong: not all of the payment)"]);
  assert.equal(heldLine(checks), "11 of 12 checks held");

  // A shop that gives the file to whoever asks. Every row that asked for it says so.
  const open = await stage(t, ofFile(({ status }) => ({ status: status === 402 ? 200 : status })));
  const asked = (await playOutage(open.world)).filter((check) => check.found.includes("the file is not locked")).map(({ what }) => what);
  assert.deepEqual(asked, [PROMISES.opened, PROMISES.back, PROMISES.control]);

  // Somebody pays the order that was to stay unpaid. The merchant's account shows it, and so do the shop's server, the order and the books.
  const both = await stage(t, {
    change: ({ pay }, ledger) => ({
      pay: async (...sent) => {
        const first = await pay(...sent);
        ledger.pay(2n, sent[2]);
        return first;
      },
    }),
  });
  assert.deepEqual(broken(await playOutage(both.world)), [
    "merchant paid out in the settling call: 9.95 XLM, and 0.05 XLM fee (wrong: the merchant's balance rose by 19.9 XLM)",
    "3 repeats, sent by the demo: 204, 204, 204: 4 arrivals in all, 1 right to the file (wrong: the shop counts other arrivals than its server answered)",
    "an order that nobody paid: file released (200), 1 arrival (wrong: the vault has it as paid, the vault has money for it, the shop was told something, it has a right to its file, the file is not locked)",
    "the vault's books, from the ledger: 2 payments in, 2 settlements, no mismatch (wrong: that is not the one payment there was, it was not settled once)",
  ]);
});

test("a step that does not get through in time ends the act under its own name, and what comes after was not reached", async (t) => {
  const late = "not done after 60 s";
  /** The row it ends in, what that row says, and what went wrong. */
  const ends: [row: Row, found: string, stage: Stage][] = [
    // Stellar opens no invoice, however often the shop is asked.
    ["opened", "waited 150 s for the shop to open an invoice", ofWorld((_world, ledger) => {
      ledger.issue = () => {
        throw new Error("txInsufficientBalance");
      };
      return {};
    })],
    ["opened", "waited 150 s for the shop to open an invoice: the shop answered the order with HTTP 500", { tamper: (asked, answer) => (asked === "POST /shop-api/orders" ? { ...answer, status: 500 } : answer) }],
    ["opened", "waited 20 s for the vault to show invoice 1", ofWorld(() => ({ invoice: async () => null }))],
    // The shop orders once and then no more.
    ["control", "waited 150 s for the shop to open an invoice", ofWorld((_world, ledger) => {
      const issue = ledger.issue.bind(ledger);
      ledger.issue = (...asked) => {
        if (ledger.read(1n) !== null) throw new Error("txInsufficientBalance");
        return issue(...asked);
      };
      return {};
    })],
    ["paid", "closing the shop's server: not done after 60 s", ofWorld(() => ({ closeShop: () => Promise.reject(new Error(`closing the shop's server: ${late}`)) }))],
    // The buyer's wallet fails, with an error that is no `Error`. Or the payment never arrives.
    ["paid", "no such luck (code -32603)", ofWorld(() => ({ pay: () => Promise.reject({ code: -32603, message: "no such luck" }) }))],
    ["paid", "waited 150 s for the vault to settle the payment and pay the merchant out", ofWorld(() => ({ pay: async () => ({ tx: "", ledger: 1 }) }))],
    ["paid", "the vault's settled event cannot be read", ofEvent("invoice_settled", { amount: "10" })],
    ["paidOut", "the vault's paid event lacks its amounts", ofEvent("invoice_paid", { net: "9.95" })],
    ["paidOut", "waited 20 s for the payout to show in the merchant's balance", ofWorld(() => ({ balance: async () => 5n }))],
    // The service never tells the shop, or stops after once.
    ["first", "waited 120 s for try 1 of the service", ofWorld(() => ({ sender: async () => ({ attempts: 0, nextAttemptIn: null }) }))],
    ["second", "waited 90 s for try 2 of the service", ofWorld(({ sender }) => ({ sender: async () => ({ attempts: Math.min((await sender()).attempts, 1), nextAttemptIn: 5000 }) }))],
    ["queue", `ending Waybill's service: ${late}`, ofWorld(() => ({ stopService: () => Promise.reject(new Error(`ending Waybill's service: ${late}`)) }))],
    ["queue", "the service's state folder has no webhook for the shop's vault", ofState("service.json", () => ({ webhooks: {} }))],
    ["back", "listen EADDRINUSE", ofWorld(() => ({ openShop: () => Promise.reject(new Error("listen EADDRINUSE")) }))],
    // The shop's files are gone, and its server starts with an empty book.
    ["back", "the shop answered HTTP 404 when asked about the order", ofWorld(({ openShop }, _ledger, { shop }) => ({
      openShop: () => {
        for (const name of readdirSync(shop)) rmSync(join(shop, name), { recursive: true });
        return openShop();
      },
    }))],
    ["taken", "no room", ofWorld(() => ({ startService: () => Promise.reject(new Error("no room")) }))],
    // The new service starts from now on instead of from its checkpoint, so it finds nothing it has to tell.
    ["taken", "waited 90 s for the new service's first try", ofWorld(({ startService }, _ledger, { service }) => ({
      startService: () => {
        const file = join(service, "service.json");
        writeFileAtomic(file, readFileSync(file, "utf8").replace(/"after":"[^"]+"/, `"after":"${1n << 62n}-0"`));
        return startService();
      },
    }))],
    // It hears that the shop has the event, and does not write that down.
    ["taken", "waited 20 s for the service to move its checkpoint", ofWorld(({ disk }, _ledger, { service }) => {
      const state = readFileSync(join(service, "service.json"), "utf8");
      return { disk: () => ({ ...disk(), "service.json": state }) };
    })],
  ];
  await Promise.all(
    ends.map(async ([row, found, lie]) => {
      const act = await stage(t, lie);
      const checks = await playOutage(act.world);
      assert.deepEqual(rowOf(checks, row), { what: PROMISES[row], held: false, found });
      assert.equal(act.lines.at(-1), `\n  The act ends here: ${found}`);
      // Every row before it holds, and none after it was reached. The order that nobody will pay is placed right after the first one.
      const before = row === "control" ? 1 : checks.findIndex(({ what }) => what === PROMISES[row]);
      assert.deepEqual([checks.filter((check) => check.held === true).length, checks.filter((check) => check.held === null).length], [before, checks.length - before - 1], found);
    }),
  );
});

/* ---------------------------------------- scripts/outage.ts, as it is run */

/**
 * Time goes so many times as fast for whoever asks for it here, the service
 * and the shop too. What goes over this machine's own network takes as long
 * as ever.
 */
function hurry(t: TestContext, times: number) {
  const [from, began] = [Date.now(), performance.now()];
  t.mock.method(Date, "now", () => Math.round(from + (performance.now() - began) * times));
  t.mock.method(globalThis, "setTimeout", ((run: () => void, ms = 0, ...rest: unknown[]) => wait(run, ms / times, ...rest)) as unknown as typeof setTimeout);
}

async function come(what: string, done: () => boolean) {
  for (const late = performance.now() + 60_000; !done(); await turn()) assert.ok(performance.now() < late, `never came: ${what}`);
}

/** What the demo leaves behind: files where the system keeps temporary ones, for which it gets a folder of its own here, and servers and timers. */
async function traces(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), "waybill-temp-"));
  const names = ["TMPDIR", "TEMP", "TMP"];
  const before = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = temp;
  t.after(() => {
    for (const [n, name] of names.entries()) {
      if (before[n] === undefined) delete process.env[name];
      else process.env[name] = before[n];
    }
    rmSync(temp, { recursive: true, force: true });
  });
  const running = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout" || name === "TCPServerWrap").length;
  await turn(50); // for the servers of the tests before this one
  const atFirst = running();
  /** Everything under the folder, by its path from there. */
  const files = () => readdirSync(temp, { recursive: true, withFileTypes: true }).map((one) => join(one.parentPath, one.name));
  return { files, gone: () => files().length === 0 && running() <= atFirst };
}

test("the command's own stage, with no network: the real service and the real set-up, every row held, and nothing left running or on the disk", async (t) => {
  const left = await traces(t);
  hurry(t, 10);
  const lines: string[] = [];
  const say = (line: string) => void lines.push(line);
  // The service's recorder goes round once a minute. The act is shown the payment only when the recorder has seen it too, so
  // that by the time the service is ended its own disk has the payment on it.
  const recorded = (hash: string) => left.files().some((file) => file.endsWith(`${VAULT}.json`) && readFileSync(file, "utf8").includes(hash));
  const chain: SimulatedTestnet = new SimulatedTestnet(say, async (what) => {
    const hash = what === "events" ? chain.settledIn : null;
    if (hash !== null) await come("a recording with the payment in it", () => recorded(hash));
  });
  // Found on 2026-12-26 (DEMO-1): the act ran within the limits a service has unless told otherwise. Testnet had asked nearly as much for
  // such a settlement on the 22nd, and with a little more every run would have ended there. Here it asks more, and the demo lets it.
  for (const [name, limit] of Object.entries(SERVICE_LIMITS)) process.env[name] = limit;
  t.after(() => Object.keys(SERVICE_LIMITS).forEach((name) => delete process.env[name]));
  const submit = chain.submit.bind(chain);
  chain.submit = async (source, operation) => {
    const { maxFee } = source as { maxFee?: bigint };
    if (maxFee !== undefined && maxFee < 600_000_000n) throw new FeeTooHigh(600_000_000n, maxFee);
    return submit(source, operation);
  };
  const act = outageAct(chain, say);
  const checks = await act.play();

  assert.deepEqual(broken(checks), []);
  assert.equal(heldLine(checks), "12 of 12 checks held");
  const told = lines.join("\n");
  for (const fact of [
    /on this machine the shop's server and Waybill's service, both inside this demo's own process/,
    /Waybill's service may pay up to 1000 XLM in network fees for one settlement, .*\n +\(unless told otherwise a service stops at 50, /,
    /its storage, paid for ahead from the faucet\. Extended CAT6N25U\w+ to 30\.0 days\n +https:\/\/stellar\.expert\/explorer\/testnet\/tx\/[0-9a-f]{64}/,
    /Waybill's service will tell http:\/\/127\.0\.0\.1:\d+\/shop-api\/webhook/,
    /the reason, from its log: connect ECONNREFUSED 127\.0\.0\.1:\d+/,
    /\(It also had a copy of the vault's events, made for audits\. The demo deleted that: now only the ledger knows of the payment\)/,
    /It counts 0 failed tries\n +t\+ *\d+s  its first try: the shop answers 204/,
    /npm run verify -- --vault CAT6N25U\w+ .*\n +npm run recover -- --vault CAT6N25U/,
  ]) {
    assert.match(told, fact);
  }
  assert.doesNotMatch(told, /trying again|left behind|What the service and the shop logged/);
  assert.equal(chain.secrets.size, 6, "the merchant's, the payout account's, the checkout key, the reconciler's, the buyer's, and that of the account that paid for the storage");
  for (const secret of chain.secrets) assert.equal(told.includes(secret), false);
  await come("the end of all that was started", left.gone);
  assert.equal(act.close(), act.close(), "closing it again, as Ctrl+C at the last moment does, waits for the same end");
});

test("the reader is sent to look up a payment only when there was one, and a stage that cannot be set says at which step", async (t) => {
  const left = await traces(t);
  hurry(t, 40);
  const played = async (before: (what: string) => void) => {
    const lines: string[] = [];
    const say = (line: string) => void lines.push(line);
    const checks = await outageAct(new SimulatedTestnet(say, before), say).play();
    await come("the end of all that was started", left.gone);
    return { held: heldLine(checks), told: lines.join("\n") };
  };

  const shut = await played((what) => {
    if (what === "issue_invoice") throw new Error("txInsufficientBalance");
  });
  assert.equal(shut.held, "0 of 12 checks held");
  assert.match(shut.told, /The act ends here: waited 150 s for the shop to open an invoice\n\nThe vault of this run: https:\/\/stellar\.expert\/explorer\/testnet\/contract\/CAT6N25U/);
  assert.match(shut.told, /What the service and the shop logged last:\n(.*\n)*.*No invoice was opened for .*txInsufficientBalance/);
  assert.doesNotMatch(shut.told, /npm run/);

  const bare = await played((what) => {
    if (what === "deploy") throw new Error("no such code");
  });
  assert.equal(bare.held, "0 of 12 checks held");
  assert.equal(bare.told.match(/\(deploying the shop's vault: no such code; trying again\)/g)?.length, 2);
  assert.match(bare.told, /The stage could not be set: deploying the shop's vault: no such code/);
});

// Found on 2026-12-24 (F-2): on 22 December testnet asked 47.7 XLM for a
// settlement, and the service pays at most 50. Past that the payment waits, and
// all the demo had to say was that it had run out of time: run it once more.
test("a settlement that the service has put off is named, with the reason, and does not pass for a slow testnet", async (t) => {
  const left = await traces(t);
  hurry(t, 40);
  const lines: string[] = [];
  const say = (line: string) => void lines.push(line);
  const chain = new SimulatedTestnet(say, (what) => {
    if (what === "settle") throw new FeeTooHigh(520_000_000n, 500_000_000n);
  });
  const act = outageAct(chain, say);
  const checks = await act.play();
  await come("the end of all that was started", left.gone);
  assert.match(checks.find(({ held }) => held === false)?.found ?? "", /^waited 150 s for the vault to settle the payment/);
  assert.match(lines.at(-1) ?? "", /The payment was not settled, because the service put that off\. In its own words: invoice 1 waits: the network asks about 52 XLM in fees to settle it, and this service pays at most 50 /);
  assert.equal(act.putOff(), true);

  // Whatever put it off, the newest reason counts, and none once the payment is settled. A webhook that waits is not one.
  const log = [
    "[service] CAT6N25U… waiting: invoice 1 waits: its settlement has failed on the ledger once, and more",
    "[service] CAT6N25U… webhook not delivered (HTTP 503); trying again",
    "[service] CAT6N25U… waiting: invoice 1 is set aside: its settlement has failed on the ledger 5 times in a row",
  ];
  assert.equal(putOffIn(log), "invoice 1 is set aside: its settlement has failed on the ledger 5 times in a row");
  assert.equal(putOffIn([...log, "[service] CAT6N25U…   settled  10 at 1-0 → invoice 1 is Paid  (tx ab)"]), null);
  assert.equal(putOffIn(log.slice(1, 2)), null);
});

/** The second act on an RPC that keeps one question to itself until `answer` is called. */
function waitingFor(question: string) {
  const lines: string[] = [];
  const say = (line: string) => void lines.push(line);
  let [asked, answer] = [0, () => {}];
  const answered = new Promise<void>((resolve) => (answer = resolve));
  const chain = new SimulatedTestnet(say, (what) => {
    if (what !== question) return;
    asked += 1;
    return answered;
  });
  return { act: outageAct(chain, say), lines, asked: () => asked, answer: () => answer() };
}

test("a service that comes up only when the demo was closed already is ended at once, and nothing more is begun", async (t) => {
  const left = await traces(t);
  // Before it listens, the service asks whether its account can take a fee in every currency.
  const { act, lines, asked, answer } = waitingFor("trustline");
  await come("a start that is under way", () => asked() === 1);
  await act.close();
  answer();
  await come("the end of all that was started", left.gone);
  await turn(300);
  assert.ok(left.gone());
  assert.deepEqual([asked(), lines], [1, []]);
});

test("closing the demo in the middle of it waits for what the service is doing, and only then takes its files away", async (t) => {
  const left = await traces(t);
  // Where the vault's cursor is, is what a pass over it asks first.
  const { act, lines, asked, answer } = waitingFor("cursor");
  await come("a pass that is under way", () => asked() === 1);
  let closed = false;
  const closing = act.close().then(() => (closed = true));
  await turn(200);
  assert.deepEqual([closed, left.files().some((file) => file.endsWith("service.json"))], [false, true]);
  answer();
  await closing;
  await come("the end of all that was started", left.gone);
  assert.deepEqual(lines, []);
});

test("the ports the demo takes are free, can be called, and are never the same twice", async () => {
  const ports = await Promise.all(Array.from({ length: 30 }, freePort));
  assert.equal(new Set(ports).size, ports.length);
  // Where no system picks one by itself, so that the shop's is still there when its server comes back.
  assert.ok(ports.every((port) => port > 10_080 && port < 32_768), ports.join(", "));
  // One that is in use is passed over: whoever holds it answers for it.
  const next = Math.max(...ports) + 1;
  const holder = createServer();
  await listening(holder, next);
  assert.notEqual(await freePort(), next);
  await closed(holder);
});

test("every command the demo tells its reader to run is one package.json has", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  const named = ["scripts/demo.ts", "scripts/outage.ts", "packages/shop/src/act.ts"].flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/npm run ([a-z][\w:-]*)/g)].map(([, name]) => name as string),
  );
  assert.ok(["demo", "demo:outage", "demo:recovery:testnet", "verify", "recover"].every((name) => named.includes(name)), named.join(", "));
  assert.deepEqual(named.filter((name) => !(name in scripts)), []);
});

test("the demo leaves out every setting of a real service, and then lets its own pay more, before anything is started", () => {
  const source = readFileSync("scripts/demo.ts", "utf8");
  const steps = ['if (name.startsWith("WAYBILL_")) delete process.env[name];', "Object.assign(process.env, SERVICE_LIMITS);", "= outageAct(chain, say);"].map((step) => source.indexOf(step));
  assert.ok(steps.every((at, n) => at > (steps[n - 1] ?? 0)), steps.join(", "));
});

test("the first act calls a report that was only simulated just that, where it is made and on the scoreboard", () => {
  const source = readFileSync("scripts/demo.ts", "utf8");
  assert.equal(source.match(/await expectRefusal\(/g)?.length, 3);
  assert.match(source, /refused by the vault's code when simulated on testnet: .* Nothing was sent`/);
  assert.match(source, /verdict\(`refused in simulation, none sent: /);
});

test("a scoreboard says ok, NO or not reached, and holds only when every row does", async () => {
  const card = new Scorecard({ one: "the first", two: "the second one", three: "the third" });
  assert.deepEqual(scoreLines(card.checks), ["  --  the first       not reached", "  --  the second one  not reached", "  --  the third       not reached"]);
  await card.judge("one", async () => verdict("as promised", { "too late": false }));
  await card.judge("two", async () => verdict("5 of them", { "too late": true, "too few": false, "too many": true }));
  await assert.rejects(card.judge("three", () => Promise.reject(new Error("no answer"))), /no answer/);
  assert.deepEqual(scoreLines(card.checks), ["  ok  the first       as promised", "  NO  the second one  5 of them (wrong: too late, too many)", "  NO  the third       no answer"]);
  assert.deepEqual([heldLine(card.checks), allHeld(card.checks), allHeld(card.checks.slice(0, 1))], ["1 of 3 checks held", false, true]);
  // An act that never began has promised as much as one that was played, and kept none of it.
  assert.deepEqual([heldLine(unplayed()), allHeld(unplayed())], ["0 of 12 checks held", false]);
});

/* -------------------------------------------- scripts/testnet.ts: patience */

type Reply = number | "hang up" | { result: unknown } | { error: { code: number; message: string } };

/** An RPC on this machine that gives the replies it was told to, one per question, and keeps what it was asked. */
async function rpcOf(t: TestContext, ...replies: Reply[]) {
  const asked: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    asked.push(body);
    const reply = replies.shift() ?? 500;
    if (reply === "hang up") return request.socket.destroy();
    if (typeof reply === "number") return response.writeHead(reply).end("busy");
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...reply }));
  });
  const port = await freePort();
  await listening(server, port);
  t.after(() => closed(server));
  const client = new rpc.Server(`http://127.0.0.1:${port}/`, { allowHttp: true });
  patient(client, { tries: 4, pauseMs: 1 });
  return { client, asked };
}

const HEALTHY = { result: { status: "healthy", latestLedger: 9, oldestLedger: 1, ledgerRetentionWindow: 8 } };

test("the demo's RPC client asks again when nobody answers or the node is overloaded, and only then", async (t) => {
  const busy = await rpcOf(t, 503, "hang up", 429, HEALTHY);
  assert.equal((await busy.client.getHealth()).latestLedger, 9);
  assert.equal(busy.asked.length, 4);

  const away = await rpcOf(t, 503, 503, 503, 503, HEALTHY);
  await assert.rejects(away.client.getHealth());
  assert.equal(away.asked.length, 4, "it gives up after as many tries as it was given");

  // A refusal is an answer.
  const refused = await rpcOf(t, 400, HEALTHY);
  await assert.rejects(refused.client.getHealth());
  const mistaken = await rpcOf(t, { error: { code: -32602, message: "invalid parameters" } }, HEALTHY);
  await assert.rejects(mistaken.client.getHealth(), (error: { code?: number }) => error.code === -32602);
  assert.deepEqual([refused.asked.length, mistaken.asked.length], [1, 1]);
});

test("a transaction whose answer got lost is sent again as it was signed, and found when it is in a ledger by then", async (t) => {
  const buyer = Keypair.random();
  const payment = new TransactionBuilder(new Account(buyer.publicKey(), "7"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "10" }))
    .setTimeout(300)
    .build();
  payment.sign(buyer);
  const said = (status: string) => ({ result: { status, hash: "ab".repeat(32), latestLedger: 9, latestLedgerCloseTime: "1" } });

  // Still on its way: the second time it is taken for what it is, and it is still one transaction.
  const quick = await rpcOf(t, "hang up", said("PENDING"));
  assert.equal((await quick.client.sendTransaction(payment)).status, "PENDING");
  assert.equal(quick.asked.length, 2);
  assert.equal(quick.asked[0], quick.asked[1]);
  assert.ok(quick.asked[0]?.includes(payment.toXDR()));

  // In a ledger already. Testnet's RPC says "try again later" to that one, which reads as if it had not been taken.
  const late = await rpcOf(t, "hang up", said("TRY_AGAIN_LATER"), said("SUCCESS"));
  assert.equal((await late.client.sendTransaction(payment)).status, "DUPLICATE");
  assert.deepEqual(late.asked.map((body) => (JSON.parse(body) as { method: string }).method), ["sendTransaction", "sendTransaction", "getTransaction"]);

  // Not in a ledger: then the RPC means what it says. So it does when no answer was lost, and nobody looks.
  const full = await rpcOf(t, "hang up", said("TRY_AGAIN_LATER"), said("NOT_FOUND"));
  assert.equal((await full.client.sendTransaction(payment)).status, "TRY_AGAIN_LATER");
  const heard = await rpcOf(t, said("TRY_AGAIN_LATER"));
  assert.equal((await heard.client.sendTransaction(payment)).status, "TRY_AGAIN_LATER");
  assert.equal(heard.asked.length, 1);
});

test("a step that hangs ends with its name on it, and one that fails is tried again before it does", async () => {
  let given: AbortSignal | undefined;
  const hanging = (over: AbortSignal) => {
    given = over;
    return new Promise(() => undefined);
  };
  await assert.rejects(within("naming the checkout key", 0.01, hanging), /^Error: naming the checkout key: not done after 0\.01 s$/);
  assert.equal(given?.aborted, true, "the job is told that nobody waits for it");
  await assert.rejects(within("naming the checkout key", 5, () => Promise.reject({ code: 7, message: "refused" })), /^Error: naming the checkout key: refused \(code 7\)$/);

  let tries = 0;
  const said: string[] = [];
  const third = await persist("deploying", async () => (++tries < 3 ? Promise.reject(new Error(`no. ${tries}`)) : "a vault"), { pauseMs: 1, say: (line) => said.push(line) });
  assert.deepEqual([third, tries], ["a vault", 3]);
  assert.deepEqual(said, ["  (deploying: no. 1; trying again)", "  (deploying: no. 2; trying again)"]);
  await assert.rejects(persist("deploying", () => Promise.reject(new Error(`no. ${++tries}`)), { pauseMs: 1, tries: 2 }), /^Error: deploying: no\. 5$/);
  assert.equal(
    withLink(`Extended the code 3604827f7b29… to 30.0 days: ${"ab".repeat(32)}`),
    `Extended the code 3604827f7b29… to 30.0 days\n    https://stellar.expert/explorer/testnet/tx/${"ab".repeat(32)}`,
  );
});

test("a try of a step that is not done in time is never joined by a second one, and what it comes to later begins nothing more", async () => {
  const said: string[] = [];
  const slow = { begun: 0, fail: () => {} };
  const step = persist(
    "setting the shop's webhook",
    () => {
      slow.begun += 1;
      return new Promise<never>((_resolve, reject) => (slow.fail = () => reject(new Error("no answer"))));
    },
    { seconds: 0.05, pauseMs: 1, say: (line) => said.push(line) },
  );
  await assert.rejects(step, /^Error: setting the shop's webhook: not done after 0\.05 s$/);
  slow.fail();
  await turn(30);
  assert.deepEqual([slow.begun, said], [1, []]);

  // Nor does one that is given up by whoever asked for it, before a try or after one.
  const over = new AbortController();
  let tries = 0;
  const failing = () => {
    if (++tries === 1) over.abort();
    return Promise.reject(new Error("no answer"));
  };
  await assert.rejects(persist("deploying", failing, { pauseMs: 1, over: over.signal, say: (line) => said.push(line) }), /^Error: deploying: no answer$/);
  await assert.rejects(persist("deploying", failing, { pauseMs: 1, over: over.signal, say: (line) => said.push(line) }), /^Error: deploying: given up$/);
  assert.deepEqual([tries, said], [1, []]);
});

test("an account counts as funded once the RPC shows it, also when friendbot's answer was lost, and a busy friendbot is asked again", async (t) => {
  const key = Keypair.random().publicKey();
  const net = { made: false, faucet: [] as ("busy" | "lost" | "ok")[], asked: 0, said: [] as string[] };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, `https://friendbot.stellar.org?addr=${key}`);
    net.asked += 1;
    const answer = net.faucet.shift() ?? "busy";
    if (answer === "busy") return new Response("", { status: 503 });
    net.made = true;
    if (answer === "lost") throw new TypeError("fetch failed");
    return new Response("{}");
  });
  const chain = new Testnet((line) => net.said.push(line), { request: 1, step: 1 });
  t.mock.method(chain.server, "getAccount", async () => (net.made ? new Account(key, "1") : Promise.reject(new Error("Account not found"))));

  net.faucet = ["lost"];
  await chain.fund(key);
  assert.deepEqual([net.asked, net.said], [1, []], "the account is there: friendbot is not asked twice");

  Object.assign(net, { made: false, asked: 0, faucet: ["busy", "busy", "ok"] });
  await chain.fund(key);
  assert.equal(net.asked, 3);
  assert.deepEqual(net.said, ["  (friendbot, testnet's faucet: Friendbot refused: HTTP 503; trying again)"], "said once, however often and for how many accounts");

  Object.assign(net, { made: false, asked: 0, faucet: [] });
  await assert.rejects(chain.fund(key), /^Error: friendbot, testnet's faucet: Friendbot refused: HTTP 503$/);
  assert.equal(net.asked, 4);
});

test("a transaction turned away because a node was a ledger behind is made anew, and any other refusal is final", async (t) => {
  const refusals = ["Transaction was not accepted: ERROR txBadSeq AAAA", "Account not found: G…", null, "Transaction was not accepted: ERROR txInsufficientBalance AAAA"];
  let asked = 0;
  t.mock.method(Chain.prototype, "submitClassic", async () => {
    asked += 1;
    const refusal = refusals.shift();
    if (typeof refusal === "string") throw new Error(refusal);
    return { hash: "ab".repeat(32), ledger: 9, returnValue: undefined };
  });
  const chain = new Testnet(() => undefined, { request: 1, step: 1 });
  assert.equal((await chain.submitClassic(Keypair.random(), [])).ledger, 9);
  assert.equal(asked, 3);
  await assert.rejects(chain.submitClassic(Keypair.random(), []), /txInsufficientBalance/);
  assert.equal(asked, 4);
});
