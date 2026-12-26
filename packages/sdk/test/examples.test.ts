// The examples as servers, since people copy them into theirs: what a stranger's
// connection may do to one, what a write that fails may do to an order, and who
// can reach it. Each is started the way its first lines say, as a process of
// its own, in a folder of its own and without a network (`examples-offline.ts`).
// The guide's seven steps have no script that starts them, so their receiver
// runs in this process.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";

import { Orders } from "../../../examples/integration/6-grant-entitlement.ts";
import { createReceiver } from "../../../examples/integration/7-confirm-fulfilment.ts";
import type { PaidEvent } from "../src/index.ts";
import { signWebhook } from "../src/server.ts";

const SECRET = "a shop's signing secret";
/** The demo shop's first order, as its webhook said it. */
const PAID: PaidEvent = {
  id: "0027316219635859456-0000000003",
  type: "invoice.paid",
  vault: "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5",
  invoice: "1",
  asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  amount: "20000000",
  net: "19900000",
  fee: "100000",
  payout: "GAAX44XLGXNSTZQYT5EOGQD65ZVUV233JZUET4DRDJ5I3A5VSZA536SP",
  ledger: 6360053,
  tx: "2142fdc2c621fb007a1c1c1a03d3e9c84a9545885df2f0c2b96c44a756c294ee",
  paidAt: "2026-12-21T03:32:01Z",
};

const TSX = pathToFileURL(resolve("node_modules/tsx/dist/loader.mjs")).href;
const OFFLINE = new URL("./examples-offline.ts", import.meta.url).href;
/** This machine's environment without anything an example reads. */
const ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "PORT" && !name.startsWith("WAYBILL_")));
/** How long a process may take to start, and an answer to come. */
const PATIENCE_MS = 60_000;

/** Whether a server can listen there. It does so for a moment. */
async function isFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  const holder = createServer();
  const free = await new Promise<boolean>((done) => holder.once("error", () => done(false)).listen(port, host, () => done(true)));
  if (free) await new Promise((done) => holder.close(done));
  return free;
}

let next = 20_000 + Math.floor(Math.random() * 10_000);
/**
 * A port nobody listens on. The examples say the one they were given, so 0
 * would not do. It lies below those a system hands out by itself, where the
 * tests that run beside this one get theirs from.
 */
async function freePort(): Promise<number> {
  // Counted on before it is tried, so that two examples started at once never try the same one.
  const port = next++;
  return (await isFree(port)) ? port : freePort();
}

// Found on 2026-12-24 (F-6): the checkout example and the shop of `npm run dev`
// both took port 8790, and whoever was started second ended with EADDRINUSE.
test("an example runs beside `npm run dev`, and the checkout beside the webhook receiver, with the ports they take by themselves", () => {
  const portsIn = (file: string) => [...readFileSync(file, "utf8").matchAll(/PORT \?\? (\d+)\)/g)].map(([, port]) => Number(port));
  const [dev, checkout, receiver, recover] = ["scripts/dev.ts", ...["checkout-server", "webhook-receiver", "recover-from-ledger"].map((name) => `examples/${name}.ts`)].map(portsIn);
  assert.deepEqual([dev?.length, checkout?.length, receiver?.length, recover?.length], [3, 1, 1, 1]);
  assert.equal(new Set([...(dev ?? []), ...(checkout ?? []), ...(receiver ?? [])]).size, 5);
  assert.ok(!dev?.includes(recover?.[0] ?? 0));
});

interface Shop {
  port: number;
  /** Everything the process has printed so far. */
  said: () => string;
  /** Resolves once it has printed `words` that many times. Rejects when it ends first. */
  says: (words: string, times?: number) => Promise<void>;
  /** Whether the process still runs. */
  runs: () => boolean;
  end: () => Promise<void>;
}

type Start = (file: string, env: Record<string, string>, args?: string[]) => Promise<Shop>;

/**
 * A folder for one test, with a shop's books in it as `recover-from-ledger.ts`
 * keeps them, and what starts an example there. With the test the processes
 * are ended first and the folder is removed then: Windows removes none that is
 * in use.
 */
function world(t: TestContext): { folder: string; start: Start } {
  const folder = mkdtempSync(join(tmpdir(), "waybill-examples-"));
  const running = new Set<ChildProcess>();
  t.after(async () => {
    await Promise.all([...running].map(endOf));
    // On a machine that is busy with other tests it can take seconds until Windows lets go of the folder.
    // A folder left in the temp directory is no failure of what the test checks.
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 10 });
    } catch {
      /* Windows still held it */
    }
  });
  mkdirSync(join(folder, ".waybill"));
  writeFileSync(booksIn(folder), JSON.stringify({ checkpoint: LEDGER_1, shipped: {}, unread: [] }));
  return { folder, start: (file, env, args = []) => startIn(folder, running, file, env, args) };
}
const booksIn = (folder: string) => join(folder, ".waybill", `example-shop-${PAID.vault}.json`);
/** How far the shop in those books had read when it went down. The RPC it asks no longer has the ten ledgers from there. */
const LEDGER_1 = "0000000004294967296-0000000000";

/** Ends a process without a word, and resolves once it is gone. */
const endOf = (child: ChildProcess) =>
  new Promise<void>((done) => {
    if (child.exitCode !== null || child.signalCode !== null) return done();
    child.on("exit", () => done());
    child.kill("SIGKILL");
  });

const countOf = (words: string, text: string) => text.split(words).length - 1;

/** Starts `examples/<file>` in `folder`, and resolves once it listens. */
async function startIn(folder: string, running: Set<ChildProcess>, file: string, env: Record<string, string>, args: string[]): Promise<Shop> {
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", TSX, "--import", OFFLINE, resolve("examples", file), ...args], {
    cwd: folder,
    env: { ...ENV, PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  let printed = "";
  const waiting = new Set<() => void>();
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      printed += chunk;
      for (const look of waiting) look();
    });
  }
  const ended = new Promise<void>((done) => child.on("exit", () => done()));
  const says = (words: string, times = 1) =>
    new Promise<void>((done, fail) => {
      const over = (why?: string) => {
        clearTimeout(late);
        waiting.delete(look);
        if (why === undefined) done();
        else fail(new Error(`${file} ${why} "${words}": ${printed}`));
      };
      const look = () => {
        if (countOf(words, printed) >= times) over();
      };
      const late = setTimeout(() => over("has yet to say"), PATIENCE_MS);
      waiting.add(look);
      void ended.then(() => over("ended without saying"));
      look();
    });
  await says(`:${port}`);
  return { port, said: () => printed, says, runs: () => child.exitCode === null && child.signalCode === null, end: () => endOf(child) };
}

/** One connection of its own. `talk` gets it once it stands and whenever something has come; resolves with all of that once it is closed. */
function connection(port: number, talk: (socket: ReturnType<typeof connect>, got: string) => void, host = "127.0.0.1"): Promise<string> {
  return new Promise((done, fail) => {
    let got = "";
    const socket = connect(port, host, () => talk(socket, got));
    socket.setTimeout(PATIENCE_MS, () => socket.destroy(new Error(`nothing came back: ${got}`)));
    socket.on("data", (chunk) => {
      got += chunk;
      talk(socket, got);
    });
    // A server that has said its last word may close on somebody who still sends.
    socket.on("error", (error) => (got === "" ? fail(error) : done(got)));
    socket.on("close", () => done(got));
  });
}
const statusOf = (answer: string) => Number(/^HTTP\/1\.1 (\d{3})/.exec(answer)?.[1]);

/** Promises 100 characters, sends one once the server is reading them, and hangs up. */
const hangUp = (port: number, path: string) =>
  connection(port, (socket, got) => {
    // With this header Node answers 100 as it hands the request to the server's own code.
    if (got === "") socket.write(`POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\nExpect: 100-continue\r\n\r\n`);
    else socket.write("{", () => socket.destroy());
  });

/** A body that goes on until the server has had enough of it. One that takes a megabyte never has. */
const pour = async (port: number, path: string) =>
  statusOf(
    await connection(port, (socket, got) => {
      if (got !== "") return socket.destroy();
      socket.write(`POST ${path} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n`);
      const piece = `4000\r\n${"x".repeat(0x4000)}\r\n`;
      let left = 64;
      const more = () => {
        if (socket.destroyed) return;
        if (left === 0) return void socket.destroy();
        left -= 1;
        socket.write(piece, () => setTimeout(more, 1));
      };
      more();
    }),
  );

/** One request as it is written here, with an address no browser would send. */
const bare = async (port: number, target: string) =>
  statusOf(await connection(port, (socket, got) => got === "" && socket.write(`POST ${target} HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`)));

/** A webhook, signed a moment ago. Resolves with the status it was answered. */
async function deliver(port: number, event: PaidEvent, secret = SECRET): Promise<number> {
  const body = JSON.stringify(event);
  const headers = { "Waybill-Signature": signWebhook(secret, Math.floor(Date.now() / 1000), body), Connection: "close" };
  return (await fetch(`http://127.0.0.1:${port}/webhook`, { method: "POST", headers, body })).status;
}

test("a sender that hangs up half-way ends none of the receivers, and neither does an odd address or a body without an end", async (t) => {
  const { folder, start } = world(t);
  const env = { WAYBILL_WEBHOOK_SECRET: SECRET };
  const [plain, recovering] = await Promise.all([start("webhook-receiver.ts", env), start("recover-from-ledger.ts", env)]);

  const orders = new Orders(join(folder, "orders.json"), PAID.vault);
  orders.add({ invoice: PAID.invoice, product: "icons", asset: PAID.asset, amount: PAID.amount });
  const guide: Server = createReceiver(orders, SECRET);
  t.after(() => {
    guide.close();
    guide.closeAllConnections();
  });
  const guidePort = await new Promise<number>((done) => guide.listen(0, "127.0.0.1", () => done((guide.address() as AddressInfo).port)));
  // Here a request that nobody catches is this file's own failure. What the receiver says of it is kept off the report.
  const complaints = t.mock.method(console, "error", () => undefined);

  const receivers: [what: string, port: number, runs: () => boolean, odd: number][] = [
    ["webhook-receiver.ts", plain.port, plain.runs, 401],
    ["recover-from-ledger.ts", recovering.port, recovering.runs, 401],
    ["the guide's step 7", guidePort, () => true, 404],
  ];
  for (const [what, port, runs, odd] of receivers) {
    await hangUp(port, "/webhook");
    await hangUp(port, "/webhook");
    assert.equal(await bare(port, "//"), odd, `${what}: POST //`);
    assert.equal(await pour(port, "/webhook"), 413, `${what}: a body without an end`);
    assert.equal(await deliver(port, PAID, "another secret"), 401, `${what}: a forged event`);
    // The webhook those requests were in the way of, and its repeat.
    assert.deepEqual([await deliver(port, PAID), await deliver(port, PAID)], [204, 204], what);
    assert.ok(runs(), `${what} has ended`);
  }

  // Each said that there were two it did not take, and took the one event once.
  await Promise.all([plain, recovering].map((shop) => shop.says("A webhook was not taken: ", 2)));
  await Promise.all([plain.says("Invoice 1 is paid"), recovering.says("Invoice 1 again: its order has shipped already")]);
  assert.deepEqual([countOf("not taken", plain.said()), countOf("Invoice 1 is paid", plain.said())], [2, 1], plain.said());
  assert.deepEqual([countOf("not taken", recovering.said()), countOf("its order ships now", recovering.said())], [2, 1], recovering.said());
  assert.deepEqual([complaints.mock.callCount(), orders.get("1")?.entitlement?.received], [2, 2]);
});

test("an order whose shipping could not be written down has not shipped, and ships when the event comes again", async (t) => {
  const { folder, start } = world(t);
  const shop = await start("recover-from-ledger.ts", { WAYBILL_WEBHOOK_SECRET: SECRET });
  const onDisk = () => JSON.parse(readFileSync(booksIn(folder), "utf8")) as unknown;
  // It has caught up, and written down how far, and the stretch that nobody could show it.
  const books = { checkpoint: /The next one reads on from (\S+)\.\n/.exec(shop.said())?.[1], shipped: {}, unread: [[1, 10]] };
  assert.ok(books.checkpoint !== undefined && books.checkpoint > LEDGER_1, shop.said());
  assert.deepEqual(onDisk(), books);

  // A folder where the new file is written first: that write now fails, as on a full disk.
  const inTheWay = `${booksIn(folder)}.tmp`;
  mkdirSync(inTheWay);
  assert.deepEqual([await deliver(shop.port, PAID), await deliver(shop.port, PAID)], [503, 503]);
  await shop.says("A webhook was not taken: ", 2);
  assert.deepEqual(onDisk(), books);
  assert.doesNotMatch(shop.said(), /ships now|has shipped already/);

  rmSync(inTheWay, { recursive: true });
  assert.equal(await deliver(shop.port, PAID), 204);
  assert.deepEqual(onDisk(), { ...books, shipped: { "1": PAID.id } });
  await shop.says("Invoice 1 was paid at 2026-12-21T03:32:01Z: its order ships now");
  await shop.end();

  // Started anew it reads that from the file, and goes on from where it had got to: nothing is missing in between.
  const again = await start("recover-from-ledger.ts", { WAYBILL_WEBHOOK_SECRET: SECRET });
  assert.equal(await deliver(again.port, PAID), 204);
  await again.says("Invoice 1 again: its order has shipped already");
  assert.doesNotMatch(again.said(), /ships now|could not be read/);
  assert.deepEqual(onDisk(), { ...books, shipped: { "1": PAID.id } });
});

test("the checkout asks the price in its own list, whatever the caller writes", async (t) => {
  const { folder, start } = world(t);
  const shop = await start("checkout-server.ts", { WAYBILL_INVOICER_SECRET: Keypair.random().secret() }, [PAID.vault]);
  const at = `http://127.0.0.1:${shop.port}/orders`;
  const order = async (body: string) => {
    const answer = await fetch(at, { method: "POST", headers: { "Content-Type": "application/json", Connection: "close" }, body });
    return { status: answer.status, said: (await answer.json()) as Record<string, unknown> };
  };
  const invoices = () => [...shop.said().matchAll(/vault: invoice \d+ opened for (\d+)/g)].map(([, amount]) => amount);

  const first = await order('{"product": "icons"}');
  assert.deepEqual([first.status, first.said.invoice], [201, 1]);
  // 12.5 XLM, under the name in the list, also for a caller who names another price.
  const details = JSON.parse(Buffer.from(new URL(String(first.said.payLink)).searchParams.get("d") ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
  assert.equal(details.description, "Shipping icon set");
  assert.equal((await order('{"product": "icons", "amount": "0.0000001", "price": 1, "description": "Order 1042"}')).status, 201);
  await shop.says("vault: invoice 2 opened");
  assert.deepEqual(invoices(), ["125000000", "125000000"]);
  const status = (await (await fetch(`${at}/2`, { headers: { Connection: "close" } })).json()) as Record<string, unknown>;
  assert.deepEqual([status.status, status.paid, status.due], ["Open", false, "125000000"]);

  // An amount alone is no order, and neither is anything else that is not in the list. None of them opens an invoice.
  for (const body of ['{"amount": "0.0000001", "description": "Order 1042"}', '{"product": "constructor"}', '{"product": ["icons"]}', "null", '"icons"', "{", ""]) {
    const { status, said } = await order(body);
    assert.deepEqual([status, said.error], [400, "product must be one of: icons, label"], body);
  }
  assert.equal((await order(JSON.stringify({ product: "icons", note: "x".repeat(2000) }))).status, 413);
  for (const number of ["3", "99999999999999999999"]) assert.equal((await fetch(`${at}/${number}`, { headers: { Connection: "close" } })).status, 404);

  // What goes wrong behind it is for its own log, not for whoever asks.
  writeFileSync(join(folder, "refuse"), "");
  const refused = await order('{"product": "label"}');
  assert.equal(refused.status, 500);
  assert.doesNotMatch(JSON.stringify(refused.said), /GBAD|rpc\.internal/);
  await shop.says("A request failed: the checkout key GBAD has no account on rpc.internal.example");
  rmSync(join(folder, "refuse"));

  // While the vault is slow, eight wait and the rest are turned away at once.
  writeFileSync(join(folder, "hold"), "");
  const many = Array.from({ length: 12 }, () => order('{"product": "label"}').then(({ status }) => status));
  assert.deepEqual(await soonest(many, 4), [503, 503, 503, 503]);
  rmSync(join(folder, "hold"));
  assert.deepEqual((await Promise.all(many)).sort(), [...Array.from({ length: 8 }, () => 201), 503, 503, 503, 503]);
  // Two before and eight now, so none of the refused ones came to the vault.
  await shop.says("vault: invoice 10 opened");
  assert.deepEqual(invoices().slice(2), Array.from({ length: 8 }, () => "150000000"));

  await hangUp(shop.port, "/orders");
  assert.equal(await bare(shop.port, "//"), 404);
  assert.equal(await pour(shop.port, "/orders"), 413);
  assert.deepEqual([(await order('{"product": "icons"}')).status, shop.runs()], [201, true]);
});

/** What the first `count` of these resolve with. Rejects when so many are not there in time. */
const soonest = <T>(all: Promise<T>[], count: number) =>
  new Promise<T[]>((done, fail) => {
    const got: T[] = [];
    const late = setTimeout(() => fail(new Error(`${got.length} of ${count} were answered in time`)), 15_000);
    const take = (value: T) => {
      if (got.push(value) !== count) return;
      clearTimeout(late);
      done([...got]);
    };
    for (const one of all) void one.then(take, () => undefined);
  });

test("every example listens on this machine alone, unless it is told another address", async (t) => {
  // Another address of this same machine. A server that listens everywhere answers there too.
  const OTHER = "127.0.0.2";
  if (!(await isFree(0, OTHER))) return t.skip(`this system does not listen on ${OTHER}`);

  const { start } = world(t);
  const examples: [file: string, env: Record<string, string>, args: string[]][] = [
    ["webhook-receiver.ts", { WAYBILL_WEBHOOK_SECRET: SECRET }, []],
    ["recover-from-ledger.ts", { WAYBILL_WEBHOOK_SECRET: SECRET }, []],
    ["checkout-server.ts", { WAYBILL_INVOICER_SECRET: Keypair.random().secret() }, [PAID.vault]],
  ];
  const reached = (port: number, host: string) => connection(port, (socket) => socket.end(), host).then(() => true, () => false);
  await Promise.all(
    examples.map(async ([file, env, args]) => {
      const alone = await start(file, env, args);
      assert.deepEqual([await reached(alone.port, "127.0.0.1"), await reached(alone.port, OTHER)], [true, false], file);
      assert.ok(alone.said().includes(`on http://127.0.0.1:${alone.port}`), alone.said());
    }),
  );
  await Promise.all(
    examples.map(async ([file, env, args]) => {
      const told = await start(file, { ...env, WAYBILL_HOST: OTHER }, args);
      assert.deepEqual([await reached(told.port, "127.0.0.1"), await reached(told.port, OTHER)], [false, true], file);
    }),
  );
});
