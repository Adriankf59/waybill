// Stage 3G, review finding F-02: the outage and the lost answer once more,
// with every restart a new operating-system process (G02, A02).
//
// The lab (`src/lab.ts`) restarts a shop and a sender by starting new ones
// inside its own process. Here each is a process of its own
// (`restart-process.ts`), ended without warning, and whatever comes after it
// is told nothing but the state folder. Between sender and shop stands this
// test's door, which counts every request and can answer 503 or lose the
// shop's answer. The repeats are sent by this test, never by the sender.
//
// What is asserted is read from the files in the folder, as plain JSON, and
// from a shop process that never saw a delivery. The payment is the recorded
// testnet one the lab replays; nothing here reaches a network, a wallet or a
// ledger, and no process outlives its test.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";

import { writeFileAtomic } from "../../reconciler/src/store.ts";
import { parseProofs } from "../src/proof.ts";
import { checkRecordedPayment, RecordedLedger } from "../src/recorded.ts";
import { TESTNET } from "../src/trace.ts";

const VAULT = "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5";
/** The vault's `invoice_paid` event for invoice 1, as testnet's RPC names it. */
const PAID_EVENT = "0027316219635859456-0000000003";
const CHILD = "packages/shop/test/restart-process.ts";
/** How long a process may take to start or to finish. Past it the test fails instead of waiting. */
const PATIENCE_MS = 60_000;

/** One request on a connection of its own. Rejects when no answer comes back. */
function call(method: string, url: string, headers: Record<string, string> = {}, body = ""): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const sent = request(
      { host: target.hostname, port: target.port, path: target.pathname, method, agent: false, headers: { ...headers, Connection: "close", "Content-Length": Buffer.byteLength(body) } },
      (answer) => {
        let text = "";
        answer.on("data", (chunk) => (text += chunk));
        answer.on("end", () => resolve({ status: answer.statusCode ?? 0, text }));
      },
    );
    sent.on("error", reject);
    sent.end(body);
  });
}

/** What the door does with a request: answer 503 itself, pass it on, or pass it on and lose the answer. */
type Door = "shut" | "open" | "lossy";

/** A state folder, a door, and the processes started on them. Everything is ended and removed with the test. */
async function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "waybill-restart-"));
  const running = new Set<ChildProcess>();
  // Made for this run, kept in its folder, gone with it.
  const secret = randomBytes(32).toString("hex");
  writeFileSync(join(dir, "restart-keys.json"), JSON.stringify({ vault: VAULT, invoicerSecret: Keypair.random().secret(), webhookSecret: secret, webhookUrl: "http://127.0.0.1/" }), { mode: 0o600 });

  const door = {
    mode: "shut" as Door,
    /** The shop process that is up now. */
    shopPort: 0,
    requests: 0,
    reached: 0,
    answers: [] as number[],
    /** The last request the shop took, in memory only, so this test can send it again as it was. */
    held: null as { signature: string; body: string } | null,
  };
  const server = createServer(async (incoming, outgoing) => {
    let body = "";
    for await (const chunk of incoming) body += chunk;
    door.requests += 1;
    if (door.mode === "shut") return outgoing.writeHead(503).end();
    const signature = String(incoming.headers["waybill-signature"] ?? "");
    const answer = await call("POST", `http://127.0.0.1:${door.shopPort}/shop-api/webhook`, { "Content-Type": "application/json", "Waybill-Signature": signature }, body);
    door.reached += 1;
    door.answers.push(answer.status);
    door.held = { signature, body };
    // The shop has dealt with it. Whoever sent it never hears.
    if (door.mode === "lossy") return incoming.socket.destroy();
    outgoing.writeHead(answer.status).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const doorUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;

  t.after(async () => {
    for (const child of running) child.kill("SIGKILL");
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    rmSync(dir, { recursive: true, force: true });
  });

  // The webhook is set, as the service keeps one: where to send, the secret, and the checkpoint before the invoice.
  const proofs = parseProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8"))).proofs;
  const payment = checkRecordedPayment(readFileSync(`history/replay/${VAULT}.json`), { network: TESTNET, vault: VAULT, invoice: 1n }, proofs);
  const before = new RecordedLedger(payment).checkpoint();
  writeFileAtomic(join(dir, "sender.json"), JSON.stringify({ [VAULT]: { url: doorUrl, secret, after: before } }));

  /** Starts a process and resolves with the one line it prints. */
  function start(...args: string[]): { child: ChildProcess; line: Promise<Record<string, unknown>>; ended: Promise<number | null> } {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    running.add(child);
    let out = "";
    let err = "";
    child.stdout?.on("data", (chunk) => (out += chunk));
    child.stderr?.on("data", (chunk) => (err += chunk));
    const ended = new Promise<number | null>((resolve) =>
      child.on("exit", (code) => {
        running.delete(child);
        resolve(code);
      }),
    );
    const line = new Promise<Record<string, unknown>>((resolve, reject) => {
      const late = setTimeout(() => reject(new Error(`a ${args[0]} process printed nothing in time: ${err.split("\n")[0] ?? ""}`)), PATIENCE_MS);
      const look = () => {
        const end = out.indexOf("\n");
        if (end === -1) return;
        clearTimeout(late);
        resolve(JSON.parse(out.slice(0, end)) as Record<string, unknown>);
      };
      child.stdout?.on("data", look);
      void ended.then((code) => {
        clearTimeout(late);
        look();
        reject(new Error(`a ${args[0]} process ended with ${code} and no line: ${err.split("\n")[0] ?? ""}`));
      });
    });
    return { child, line, ended };
  }

  let shop: { child: ChildProcess; ended: Promise<number | null> } | null = null;
  const pids: number[] = [];

  return {
    dir,
    door,
    before,
    pids,

    /** A new shop process on the folder. The one before it, if any, is ended first, without a word. */
    async shopProcess(): Promise<void> {
      if (shop !== null) {
        shop.child.kill("SIGKILL");
        await shop.ended;
      }
      const next = start("shop", dir);
      const ready = await next.line;
      assert.equal(ready.ready, true);
      door.shopPort = ready.port as number;
      pids.push(ready.pid as number);
      shop = next;
    },

    /** A new sender process on the folder: it makes up to `tries` tries and ends. Resolves with what each was answered. */
    async senderProcess(tries: number): Promise<{ saw: (number | null)[]; failing: boolean; failures: number }> {
      const run = start("sender", dir, String(tries));
      const said = await run.line;
      assert.equal(await run.ended, 0);
      assert.equal(said.gap, null, "the sender read every ledger after its checkpoint");
      pids.push(said.pid as number);
      return { saw: said.saw as (number | null)[], failing: said.failing as boolean, failures: said.failures as number };
    },

    /** A customer orders at the shop process that is up. Resolves with the order's id, which stays in this test's memory. */
    async order(): Promise<string> {
      const placed = await call("POST", `http://127.0.0.1:${door.shopPort}/shop-api/orders`, { "Content-Type": "application/json" }, JSON.stringify({ product: "icons", currency: "USDC" }));
      assert.equal(placed.status, 201);
      const order = JSON.parse(placed.text) as { id: string; invoice: string; state: string };
      assert.deepEqual([order.invoice, order.state], ["1", "pending"]);
      return order.id;
    },

    /** The order as the shop process that is up answers for it, and what asking for the file answers. */
    async asked(id: string): Promise<{ state: string; entitlements: number; attempts: number; download: number }> {
      const order = JSON.parse((await call("GET", `http://127.0.0.1:${door.shopPort}/shop-api/orders/${id}`)).text) as { state: string; entitlements: number; attempts: number };
      const file = await call("GET", `http://127.0.0.1:${door.shopPort}/shop-api/orders/${id}/download`);
      return { state: order.state, entitlements: order.entitlements, attempts: order.attempts, download: file.status };
    },

    /** The same signed request the shop last took, sent again by this test through the door. */
    async repeat(): Promise<number> {
      assert.ok(door.held !== null, "the shop has taken a request that can be sent again");
      return (await call("POST", doorUrl, { "Content-Type": "application/json", "Waybill-Signature": door.held.signature }, door.held.body)).status;
    },

    /** The shop's orders file, read as plain JSON by this process, which never ran the shop. */
    disk(): { orders: number; rights: number; arrivals: number; event: string | null } {
      const file = join(dir, "shop-orders.json");
      const orders = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { fulfilledAt: string | null; delivery: { times: number; eventId: string } | null }[]) : [];
      return {
        orders: orders.length,
        rights: orders.filter((order) => order.fulfilledAt !== null).length,
        arrivals: orders.reduce((sum, order) => sum + (order.delivery?.times ?? 0), 0),
        event: orders[0]?.delivery?.eventId ?? null,
      };
    },

    /** The sender's checkpoint on disk: the last paid event the shop acknowledged. */
    checkpoint: (): string => (JSON.parse(readFileSync(join(dir, "sender.json"), "utf8")) as Record<string, { after: string }>)[VAULT]?.after ?? "",
  };
}

test("G02 A02 the outage across operating-system processes: two 503s, shop and sender ended and started anew, the third try, three repeats by the test, and a process that only reads finds one right", async (t) => {
  const lab = await world(t);
  await lab.shopProcess();
  const id = await lab.order();
  assert.deepEqual(lab.disk(), { orders: 1, rights: 0, arrivals: 0, event: null }, "a new shop, an unpaid order, no right to the file");

  // The recorded payment is settled, as far as the sender can see. The door answers 503: nothing reaches the shop.
  lab.door.mode = "shut";
  const first = await lab.senderProcess(2);
  assert.deepEqual(first.saw, [503, 503]);
  assert.deepEqual([first.failing, first.failures], [true, 2]);
  assert.deepEqual([lab.door.requests, lab.door.reached], [2, 0]);
  assert.deepEqual(lab.disk(), { orders: 1, rights: 0, arrivals: 0, event: null });
  assert.equal(lab.checkpoint(), lab.before, "the event is still owed: the checkpoint did not move");

  // The shop's process is ended without warning. The sender's has ended already. New ones know only the folder.
  await lab.shopProcess();
  assert.deepEqual(await lab.asked(id), { state: "pending", entitlements: 0, attempts: 0, download: 402 }, "the order, read from disk by a new process, is still unpaid");
  lab.door.mode = "open";
  const second = await lab.senderProcess(1);
  assert.deepEqual(second.saw, [204], "the third try by the sender, the first of a new process, is taken");
  assert.deepEqual([lab.door.requests, lab.door.reached, lab.door.answers.at(-1)], [3, 1, 204]);
  assert.deepEqual(lab.disk(), { orders: 1, rights: 1, arrivals: 1, event: PAID_EVENT });
  assert.equal(lab.checkpoint(), PAID_EVENT, "the checkpoint is on disk before the sender's process ends");

  // The same signed request three times more, brought by this test.
  for (let n = 1; n <= 3; n++) {
    assert.equal(await lab.repeat(), 204, "a repeat is acknowledged");
    assert.deepEqual(lab.disk(), { orders: 1, rights: 1, arrivals: 1 + n, event: PAID_EVENT }, "a repeat is counted and adds no right");
  }
  assert.deepEqual([lab.door.requests, lab.door.reached], [6, 4]);

  // A sender started once more owes nothing and sends nothing.
  const third = await lab.senderProcess(1);
  assert.deepEqual(third.saw, []);
  assert.equal(lab.door.requests, 6);

  // A shop process that never saw a delivery reads the folder: one right, four arrivals, and the file can be fetched.
  await lab.shopProcess();
  assert.deepEqual(await lab.asked(id), { state: "fulfilled", entitlements: 1, attempts: 4, download: 200 });
  assert.deepEqual(lab.disk(), { orders: 1, rights: 1, arrivals: 4, event: PAID_EVENT });
  // Three shops and three senders, each a process of its own, none of them this one.
  assert.equal(new Set([...lab.pids, process.pid]).size, 7);
});

test("G02 the lost answer across operating-system processes: the shop stored the event, the sender never heard, both are ended, and the next sender's try adds no second right", async (t) => {
  const lab = await world(t);
  await lab.shopProcess();
  const id = await lab.order();

  // The shop takes the event and answers 204; the answer is lost on the way back.
  lab.door.mode = "lossy";
  const first = await lab.senderProcess(1);
  assert.deepEqual(first.saw, [null], "the sender got no answer");
  assert.deepEqual([first.failing, first.failures], [true, 1]);
  assert.deepEqual([lab.door.requests, lab.door.reached, lab.door.answers], [1, 1, [204]]);
  assert.deepEqual(lab.disk(), { orders: 1, rights: 1, arrivals: 1, event: PAID_EVENT }, "the shop stored it and released the file");
  assert.equal(lab.checkpoint(), lab.before, "to the sender the event is still owed");

  // Both end here, after the shop's write and before any acknowledgement reached the sender.
  await lab.shopProcess();
  assert.deepEqual(await lab.asked(id), { state: "fulfilled", entitlements: 1, attempts: 1, download: 200 });
  lab.door.mode = "open";
  const second = await lab.senderProcess(1);
  assert.deepEqual(second.saw, [204], "the new sender sends it again, as it must, and is acknowledged");
  assert.deepEqual([lab.door.requests, lab.door.reached], [2, 2]);
  assert.deepEqual(lab.disk(), { orders: 1, rights: 1, arrivals: 2, event: PAID_EVENT }, "counted as a second arrival, and still one right");
  assert.equal(lab.checkpoint(), PAID_EVENT);

  await lab.shopProcess();
  assert.deepEqual(await lab.asked(id), { state: "fulfilled", entitlements: 1, attempts: 2, download: 200 });
  assert.equal(new Set([...lab.pids, process.pid]).size, 6);
});
