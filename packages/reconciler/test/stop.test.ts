// What "the service is stopped" means: nothing of it runs any more. Until
// `stop` resolves, a pass can still tell a shop and a recording can still be
// written, so whoever starts another service on the same state folder has to
// be able to wait for it. The demo does (`scripts/outage.ts`).
//
// The service is the real one, on a stub of the RPC that holds back its
// answers until the test lets them go.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers";
import { Address, Keypair, nativeToScVal, Networks, xdr } from "@stellar/stellar-sdk";

import type { Chain } from "../../sdk/src/index.ts";
import { startService } from "../src/service.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAYOUT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
const eventId = (ledger: number) => `${BigInt(ledger) << 32n}-0`;
/** The vault's one invoice was opened in the first of these ledgers and paid in the last. The shop was told up to the one between. */
const [OPENED, TOLD, PAID] = [1000, 1004, 1010];

const turn = (ms = 30) => new Promise<void>((resolve) => wait(resolve, ms));
async function until(what: string, done: () => boolean) {
  for (let n = 0; !done(); n++) {
    assert.ok(n < 2000, `never came: ${what}`);
    await turn(5);
  }
}

/** Somewhere a question waits: `reached` once one does, and until `open` is called. */
function gate() {
  let [reached, open] = [false, () => {}];
  const opened = new Promise<void>((resolve) => (open = resolve));
  return {
    pass: () => {
      reached = true;
      return opened;
    },
    reached: () => reached,
    open: () => open(),
  };
}

/** The RPC as this service asks it. `held` is asked before each read of events the vault emitted, with the ledger it starts at. */
function network(key: Keypair, held: (fromLedger: number) => Promise<void> = async () => {}) {
  const net = { asked: 0 };
  const own = (name: string, ledger: number, value: xdr.ScVal) => ({
    ...{ id: eventId(ledger), ledger, ledgerClosedAt: "2026-12-24T00:00:00Z", txHash: "ab".repeat(32) },
    contractId: { contractId: () => VAULT },
    topic: [nativeToScVal(name, { type: "symbol" }), nativeToScVal(1n, { type: "u64" })],
    value,
  });
  const released = { fee: 1n, net: 99n, payout: new Address(PAYOUT) };
  const events = [
    own("invoice_created", OPENED, nativeToScVal(null)),
    own("invoice_paid", PAID, nativeToScVal(released, { type: { fee: ["symbol", "i128"], net: ["symbol", "i128"], payout: ["symbol", "address"] } })),
  ];
  const invoice = { asset: XLM, amount: 100n, received: 100n, refunded: 0n, paid_out: 100n, expires_at: 0n, meta_hash: Buffer.alloc(32, 7), status: ["Paid"] };
  const answers: Record<string, () => xdr.ScVal> = {
    config: () => nativeToScVal({ reconciler: key.publicKey(), payout: PAYOUT, fee_recipient: PAYOUT }),
    cursor: () => nativeToScVal({ event: 0, toid: BigInt(PAID - 1) << 32n }, { type: { event: ["symbol", "u32"], toid: ["symbol", "u64"] } }),
    next_invoice_id: () => nativeToScVal(2n, { type: "u64" }),
    get_invoice: () => nativeToScVal(invoice),
  };
  const chain = {
    networkPassphrase: Networks.TESTNET,
    rpcUrl: "none",
    trustline: async () => ({ balance: 0n, limit: 1n }),
    read: async (_id: string, method: string) => {
      net.asked += 1;
      const answer = answers[method];
      assert.ok(answer !== undefined, `the stub was asked for ${method}`);
      return answer();
    },
    server: {
      getHealth: async () => ({ oldestLedger: 1, latestLedger: PAID + 5 }),
      getEvents: async (ask: { filters: { contractIds?: string[] }[]; startLedger: number; endLedger: number }) => {
        net.asked += 1;
        if (ask.filters[0]?.contractIds === undefined) return { events: [], latestLedger: PAID + 5, cursor: "end" };
        await held(ask.startLedger);
        return { events: events.filter((one) => one.ledger >= ask.startLedger && one.ledger < ask.endLedger), latestLedger: PAID + 5, cursor: "end" };
      },
    },
  };
  return { net, chain: chain as unknown as Chain };
}

/** The service on a state folder in which it watches VAULT, whose shop has not heard yet that its invoice was paid. */
async function watching(t: TestContext, held?: (fromLedger: number) => Promise<void>) {
  const key = Keypair.random();
  const told: string[] = [];
  const shop = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    told.push((JSON.parse(body) as { invoice: string }).invoice);
    response.writeHead(204, { Connection: "close" }).end();
  });
  await new Promise<void>((resolve) => shop.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(join(tmpdir(), "waybill-stop-"));
  const stateFile = join(dir, "service.json");
  const hook = { url: `http://127.0.0.1:${(shop.address() as AddressInfo).port}/hook`, secret: "ab".repeat(32), after: eventId(TOLD) };
  writeFileSync(stateFile, JSON.stringify({ secret: key.secret(), vaults: [VAULT], webhooks: { [VAULT]: hook } }));
  const { net, chain } = network(key, held);
  const service = await startService({ port: 0, stateDir: dir, chain, allowLocalWebhooks: true, log: () => {} });
  t.after(async () => {
    await service.stop();
    await new Promise((resolve) => shop.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    service,
    net,
    told,
    recording: join(dir, "history", `${VAULT}.json`),
    /** The last event the service knows the shop has, as it is on its disk. */
    checkpoint: () => (JSON.parse(readFileSync(stateFile, "utf8")) as { webhooks: Record<string, { after: string }> }).webhooks[VAULT]?.after,
    /** Every file of its state folder, with what is in it. */
    disk: () => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => [one.name, readFileSync(join(one.parentPath, one.name), "utf8")]),
  };
}

/** How long the recorder sleeps between two rounds. */
const ROUND_MS = 60_000;

for (const first of ["recording", "delivery"] as const) {
  const last = first === "recording" ? "delivery" : "recording";
  test(`a service has not stopped while a ${last} is under way, also when its ${first} is done, and does nothing once it has`, async (t) => {
    // The clock is moved by hand, and a wait ends almost at once: were anything of the service left, it would show within a moment.
    // Only the recorder's sleep never ends by itself, so that it holds the stop up if nobody ends it.
    let clock = Date.now();
    t.mock.method(Date, "now", () => clock);
    t.mock.method(globalThis, "setTimeout", ((run: () => void, ms: number) => (ms === ROUND_MS ? undefined : wait(run, 1))) as unknown as typeof setTimeout);
    // A delivery reads from its checkpoint on, a first recording from the oldest ledger there is.
    const gates = { delivery: gate(), recording: gate() };
    const { service, net, told, recording, checkpoint, disk } = await watching(t, (from) => gates[from === TOLD ? "delivery" : "recording"].pass());
    /** What the service has come to so far. */
    const done = { delivery: () => told.length === 1 && checkpoint() === eventId(PAID), recording: () => existsSync(recording) };
    await until("a delivery and a recording that are under way", () => gates.delivery.reached() && gates.recording.reached());

    let stopped = false;
    const stopping = service.stop().then(() => (stopped = true));
    await turn();
    assert.equal(service.server.listening, false, "it takes no more requests");
    assert.deepEqual([stopped, done.delivery(), done.recording()], [false, false, false]);
    gates[first].open();
    await until(`the ${first}`, done[first]);
    await turn();
    assert.deepEqual([stopped, done[last]()], [false, false]);
    gates[last].open();
    await stopping;
    assert.deepEqual([done.delivery(), done.recording()], [true, true], "what it had begun is done by the time it has stopped");

    const [asked, left] = [net.asked, disk()];
    for (let n = 0; n < 5; n++) {
      clock += 3_600_000;
      await turn();
    }
    assert.deepEqual([net.asked, told, disk()], [asked, ["1"], left], "nobody asks the RPC, tells the shop or writes a file any more");
  });
}

test("stopping does not wait for the sleep between two recordings, which is a minute, and leaves nothing behind that keeps a process alive", async (t) => {
  /** Timers and servers, once the system had a moment to take back what was closed. */
  const kept = async () => {
    await turn();
    return process.getActiveResourcesInfo().filter((name) => name === "Timeout" || name === "TCPServerWrap").sort();
  };
  const before = await kept();
  const { service, told, recording } = await watching(t);
  await until("the first round of everything", () => told.length === 1 && existsSync(recording));
  await turn(); // by now the recorder sleeps
  const began = Date.now();
  await service.stop();
  assert.ok(Date.now() - began < 10_000, `it took ${Date.now() - began} ms`);
  // The shop of this test is the one server that is left.
  assert.deepEqual(await kept(), [...before, "TCPServerWrap"].sort());
  // Asked again, it has stopped already.
  await service.stop();
});

test("somebody who holds a connection open and asks nothing does not keep the service from stopping", async (t) => {
  const { service } = await watching(t);
  const silent = connect((service.server.address() as AddressInfo).port, "127.0.0.1");
  t.after(() => silent.destroy());
  const hungUp = new Promise<void>((resolve) => silent.once("close", () => resolve()));
  silent.on("error", () => {});
  await new Promise<void>((resolve) => silent.once("connect", () => resolve()));
  await turn();
  // The time a client gets for a whole request, which is what it is given here, is over at once.
  t.mock.method(globalThis, "setTimeout", ((run: () => void) => wait(run, 1)) as unknown as typeof setTimeout);
  await service.stop();
  await hungUp;
});
