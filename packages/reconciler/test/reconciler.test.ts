import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers";
import { Address, Keypair, nativeToScVal, Networks, scValToNative, xdr } from "@stellar/stellar-sdk";

import type { Invoice, Position, RawEvent, Settlement, Transfer } from "../../sdk/src/index.ts";
import { decide } from "../src/decide.ts";
import { clientKey, Nonces, RateLimiter } from "../src/guard.ts";
import { pendingTransfers, reconcileOnce, resumeScan, type Carry, type InTurn, type Outcome } from "../src/reconcile.ts";
import { formatUnits, recordedOnly, verifyLines } from "../src/report.ts";
import { errorText } from "../src/errors.ts";
import { loadRecordings, maxVaults, parseState, servedText, startService } from "../src/service.ts";
import { isPublicAddress, paidEvent, post, signatureHeader, webhookUrlProblem } from "../src/webhook.ts";
import { audit, reachesBack, verify, type AuditInput, type VerifyReport } from "../src/verify.ts";
import {
  addToRecording,
  comparePositions,
  ContractError,
  emptyRecording,
  ledgerOf,
  parseEventId,
  parseRecording,
  Vault,
  type Chain,
  type Recording,
} from "../../sdk/src/index.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const OTHER_TOKEN = "CCAT62BEIRIVMCPVL6LYRJNBXHAMD2A37VO7PZ2DKLEEP7LSCW33CVV4";
const NOW = 1_800_000_000;

const at = (ledger: number, event = 0): Position => ({ toid: BigInt(ledger) << 32n, event });

function transfer(overrides: Partial<Transfer> = {}): Transfer {
  return {
    position: at(100),
    ledger: 100,
    txHash: "aa".repeat(32),
    token: XLM,
    from: "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5",
    to: VAULT,
    amount: 100n,
    muxId: 1n,
    ...overrides,
  };
}

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    asset: XLM,
    amount: 100n,
    received: 0n,
    refunded: 0n,
    paidOut: 0n,
    expiresAt: 0n,
    metaHash: Buffer.alloc(32, 7),
    status: "Open",
    ...overrides,
  };
}

function settlement(overrides: Partial<Settlement> = {}): Settlement {
  return {
    txHash: "bb".repeat(32),
    invoiceId: 1n,
    amount: 100n,
    reported: at(100),
    ...overrides,
  };
}

// --- decide ----------------------------------------------------------------

test("a transfer to an open invoice is settled", () => {
  assert.deepEqual(decide(transfer(), invoice(), NOW), { action: "settle", invoiceId: 1n });
  assert.deepEqual(decide(transfer(), invoice({ status: "Partial" }), NOW), {
    action: "settle",
    invoiceId: 1n,
  });
});

test("a transfer without an invoice number is left alone", () => {
  for (const muxId of [null, 0n]) {
    assert.deepEqual(decide(transfer({ muxId }), null, NOW), {
      action: "skip",
      reason: "no invoice number",
    });
  }
});

test("a transfer to a number that names no invoice is left alone", () => {
  assert.deepEqual(decide(transfer({ muxId: 999n }), null, NOW), {
    action: "skip",
    reason: "unknown invoice",
  });
});

test("a look-alike token does not pay an invoice", () => {
  assert.deepEqual(decide(transfer({ token: OTHER_TOKEN }), invoice(), NOW), {
    action: "skip",
    reason: "wrong asset",
  });
});

test("closed invoices are not paid out again", () => {
  for (const status of ["Paid", "Cancelled", "Refunded"] as const) {
    assert.deepEqual(decide(transfer(), invoice({ status }), NOW), {
      action: "skip",
      reason: "invoice closed",
    });
  }
});

test("an invoice is payable up to its expiry second, not after", () => {
  const expiring = invoice({ expiresAt: BigInt(NOW) });
  assert.equal(decide(transfer(), expiring, NOW).action, "settle");
  assert.deepEqual(decide(transfer(), expiring, NOW + 1), {
    action: "skip",
    reason: "invoice expired",
  });
});

// --- audit -----------------------------------------------------------------

function books(overrides: Partial<AuditInput> = {}): AuditInput {
  return {
    transfers: [transfer()],
    settlements: [settlement()],
    invoices: new Map([[1n, invoice({ received: 100n, paidOut: 100n, status: "Paid" })]]),
    allocated: new Map([[XLM, 0n]]),
    cursor: at(100),
    scannedFrom: 50,
    complete: true,
    ...overrides,
  };
}

const mismatches = (input: AuditInput) =>
  audit(input)
    .filter((finding) => finding.level === "mismatch")
    .map((finding) => finding.message);
const notes = (input: AuditInput) =>
  audit(input)
    .filter((finding) => finding.level === "note")
    .map((finding) => finding.message);

test("books that match the ledger pass", () => {
  assert.deepEqual(audit(books()), []);
});

test("a settlement with no transfer behind it is caught", () => {
  const found = mismatches(books({ transfers: [] }));
  assert.equal(found.length, 1);
  assert.match(found[0]!, /no transfer into the vault exists there/);
});

test("a payment attributed to the wrong invoice is caught", () => {
  const input = books({
    transfers: [transfer({ muxId: 2n })],
    invoices: new Map([
      [1n, invoice({ received: 100n, paidOut: 100n, status: "Paid" })],
      [2n, invoice()],
    ]),
  });
  assert.match(mismatches(input)[0]!, /addressed to invoice 2/);
});

test("a stray transfer used to pay an invoice is caught", () => {
  assert.match(mismatches(books({ transfers: [transfer({ muxId: null })] }))[0]!, /no invoice/);
});

test("a wrong amount is caught", () => {
  const found = mismatches(books({ transfers: [transfer({ amount: 60n })] }));
  assert.match(found[0]!, /reports 100, but the transfer moved 60/);
});

test("a transfer in another token is caught", () => {
  const found = mismatches(books({ transfers: [transfer({ token: OTHER_TOKEN })] }));
  assert.match(found[0]!, /not the invoice's asset/);
});

test("the same event settled twice is caught", () => {
  const input = books({
    settlements: [settlement(), settlement({ txHash: "cc".repeat(32) })],
    invoices: new Map([[1n, invoice({ received: 200n, paidOut: 200n, status: "Paid" })]]),
  });
  assert.match(mismatches(input)[0]!, /already settled/);
});

test("an invoice total that settlements do not explain is caught", () => {
  const input = books({
    invoices: new Map([[1n, invoice({ received: 150n, paidOut: 150n, status: "Paid" })]]),
  });
  assert.match(mismatches(input)[0]!, /received 150, but its settlements add up to 100/);
});

test("an allocated total that invoices do not explain is caught", () => {
  const input = books({
    transfers: [transfer({ amount: 40n })],
    settlements: [settlement({ amount: 40n })],
    invoices: new Map([[1n, invoice({ received: 40n, status: "Partial" })]]),
    allocated: new Map([[XLM, 10n]]),
  });
  assert.match(mismatches(input)[0]!, /10 of .* is allocated, but invoices hold 40/);
});

test("a transfer after the cursor is waiting, one before it was passed over", () => {
  const input = books({
    transfers: [transfer(), transfer({ position: at(90) }), transfer({ position: at(110) })],
  });
  assert.deepEqual(mismatches(input), []);
  const found = notes(input);
  assert.equal(found.length, 2);
  assert.match(found[0]!, /was not attributed/);
  assert.match(found[1]!, /waiting for the reconciler/);
});

test("a partial window checks settlements but not totals", () => {
  const input = books({
    complete: false,
    // The invoice also received 400 before the window.
    invoices: new Map([[1n, invoice({ amount: 500n, received: 500n, paidOut: 500n, status: "Paid" })]]),
  });
  assert.deepEqual(mismatches(input), []);
  assert.match(notes(input).at(-1)!, /totals were not checked/);

  const old = books({ complete: false, transfers: [], settlements: [settlement({ reported: at(40) })] });
  assert.deepEqual(mismatches(old), []);
  assert.match(notes(old)[0]!, /older than the window/);
});

// --- report ----------------------------------------------------------------

// --- recordings ------------------------------------------------------------

test("totals are checked only when what was read reaches from the first invoice to now without a gap", () => {
  assert.equal(reachesBack([[100, 900]], 100, 900), true);
  assert.equal(reachesBack([[100, 400], [401, 900]], 120, 900), true, "a recording and the RPC that meet");
  assert.equal(reachesBack([[100, 400], [450, 900]], 120, 900), false, "a stretch nobody read");
  assert.equal(reachesBack([[300, 900]], 120, 900), false, "the first invoice is older than anything read");
  assert.equal(reachesBack([[100, 900]], null, 900), false);
});

test("a settlement that reports an event in ledgers nobody read is noted, not called a mismatch", () => {
  const gap = books({ transfers: [], ranges: [[50, 80], [200, 900]], complete: false });
  assert.deepEqual(mismatches(gap), []);
  assert.match(notes(gap)[0] ?? "", /lies in ledgers that were not read/);
  // The same settlement with ledger 100 read, and no transfer there, is a mismatch.
  assert.equal(mismatches(books({ transfers: [], ranges: [[50, 900]] })).length, 1);
});

const report = (overrides: Partial<VerifyReport> = {}): VerifyReport => ({
  scannedFrom: 100,
  scannedTo: 900,
  complete: true,
  invoices: new Map(),
  transfers: 3,
  settlements: 3,
  findings: [],
  ok: true,
  live: [500, 900],
  recorded: null,
  ...overrides,
});

test("a verify report says how much of it rests on a recording", () => {
  assert.equal(recordedOnly(report()), 0);
  assert.match(verifyLines(report()).at(-1) ?? "", /^No mismatches: every settlement matches a transfer, and the totals add up\.$/);

  const unused = report({ recorded: { ranges: [[100, 880]], recordedAt: "2026-12-20T06:43:00.000Z", transfers: 0, settlements: 0 } });
  assert.ok(verifyLines(unused).some((line) => line.includes("nothing here rests on the recording")));
  assert.match(verifyLines(unused).at(-1) ?? "", /totals add up\.$/);

  const used = report({ recorded: { ranges: [[100, 880]], recordedAt: "2026-12-20T06:43:00.000Z", transfers: 2, settlements: 1 } });
  assert.equal(recordedOnly(used), 3);
  const lines = verifyLines(used).join("\n");
  assert.match(lines, /Read ledgers 500–900 from the RPC/);
  assert.match(lines, /2 transfers and 1 settlements are older than the RPC serves and come from the recording alone/);
  assert.match(lines, /as far as the recording is true\.$/);
});

test("recordings are served only for the vault they are named after, on this network", () => {
  const dir = mkdtempSync(join(tmpdir(), "waybill-recordings-"));
  try {
    const other = "CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU";
    writeFileSync(join(dir, `${VAULT}.json`), JSON.stringify(emptyRecording(VAULT, Networks.TESTNET)));
    writeFileSync(join(dir, `${other}.json`), JSON.stringify(emptyRecording(VAULT, Networks.TESTNET))); // misnamed
    writeFileSync(join(dir, `${XLM}.json`), JSON.stringify(emptyRecording(XLM, Networks.PUBLIC))); // another network
    writeFileSync(join(dir, `${OTHER_TOKEN}.json`), "not json");
    writeFileSync(join(dir, "notes.txt"), "{}");
    assert.deepEqual([...loadRecordings(dir, Networks.TESTNET).keys()], [VAULT]);
    assert.equal(loadRecordings(join(dir, "missing"), Networks.TESTNET).size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Reported on 2026-12-22 (V3H-01): the service read on every minute, and went on
// serving the text from the last round that had found an event. A week after
// that event its ranges no longer met what the RPC serves, and a proof said
// nobody had read ledgers the service had read.
test("the recording the service serves says how far it has read, also after rounds that found nothing new", () => {
  const start = loadRecordings("history", Networks.TESTNET).get(VAULT) as Recording;
  const [from, end] = start.ranges.at(-1) as [number, number];
  // A round reads a few ledgers again and the ones that closed since. Nothing happened in them.
  const quiet = (held: Recording, to: number, at: string, max?: number) =>
    addToRecording(held, { range: [to - 15, to], own: [], transfers: [] }, new Date(at), max);
  const first = quiet(start, end + 12, "2026-12-22T00:01:00.000Z");
  const second = quiet(first, end + 24, "2026-12-22T00:02:00.000Z");

  let text = servedText(null, start, undefined);
  assert.deepEqual(parseRecording(JSON.parse(text)), start);
  text = servedText(start, first, text);
  text = servedText(first, second, text);
  const served = parseRecording(JSON.parse(text)) as Recording;
  assert.deepEqual(served.ranges, [...start.ranges.slice(0, -1), [from, end + 24]]);
  assert.equal(served.recordedAt, "2026-12-22T00:02:00.000Z");
  assert.deepEqual([served.own, served.transfers], [start.own, start.transfers]);

  // A recording that is full says so and claims no ledger more; from then on a round changes nothing.
  const full = quiet(second, end + 36, "2026-12-22T00:03:00.000Z", 1);
  text = servedText(second, full, text);
  assert.deepEqual(parseRecording(JSON.parse(text)), { ...second, truncated: true });
  assert.equal(servedText(full, quiet(full, end + 48, "2026-12-22T00:04:00.000Z", 1), text), text);
});

/** How often the service carries a recording on. */
const ROUND_MS = 60_000;

/**
 * The service watching VAULT, over an RPC that has a height and no event. The
 * wait between two rounds of recording is held here and ended by `round`, so
 * a test moves from one to the next without sleeping.
 */
async function recordingService(t: TestContext, held: Recording | null, network: { oldest: number; latest: number }) {
  const dir = mkdtempSync(join(tmpdir(), "waybill-service-"));
  const file = join(dir, "history", `${VAULT}.json`);
  mkdirSync(join(dir, "history"));
  writeFileSync(join(dir, "service.json"), JSON.stringify({ secret: Keypair.random().secret(), vaults: [VAULT], webhooks: {} }));
  if (held !== null) writeFileSync(file, JSON.stringify(held));

  const waiting: (() => void)[] = [];
  t.mock.method(globalThis, "setTimeout", ((run: () => void, ms?: number, ...rest: unknown[]) =>
    // Any other wait is a real one, and does not keep this process open.
    ms === ROUND_MS ? waiting.push(run) : (wait(run, ms, ...rest) as unknown as NodeJS.Timeout).unref()) as unknown as typeof setTimeout);
  const recorded = async () => {
    for (const late = Date.now() + 10_000; waiting.length === 0; ) {
      assert.ok(Date.now() < late, "the service did not finish a round of recording");
      await new Promise((resolve) => wait(resolve, 1));
    }
  };

  const chain = {
    networkPassphrase: Networks.TESTNET,
    rpcUrl: "none",
    trustline: async () => ({ balance: 0n, limit: 1n }),
    read: async (_id: string, method: string) => {
      if (method === "next_invoice_id") return nativeToScVal(2n, { type: "u64" });
      throw new Error("the passes are no part of this test");
    },
    server: {
      getHealth: async () => ({ oldestLedger: network.oldest, latestLedger: network.latest }),
      getEvents: async () => ({ events: [] }),
    },
  } as unknown as Chain;
  const service = await startService({ port: 0, stateDir: dir, chain, log: () => {} });
  t.after(() => {
    service.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await recorded(); // the round it starts with

  return {
    file,
    /** `ledgers` close, and the service records again. */
    round: async (ledgers: number) => {
      network.latest += ledgers;
      waiting.shift()?.();
      await recorded();
    },
    history: async () => {
      const { port } = service.server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/api/vaults/${VAULT}/history`, { headers: { Connection: "close" } });
      const body: unknown = await response.json();
      return { status: response.status, recording: parseRecording(body) };
    },
  };
}

// The same report (R3HV-03): the test above holds `servedText`, and nothing held
// that a round of recording uses it.
test("a running service answers with how far its last round read, when no round found an event", async (t) => {
  const start = loadRecordings("history", Networks.TESTNET).get(VAULT) as Recording;
  const [from, end] = start.ranges.at(-1) as [number, number];
  const service = await recordingService(t, start, { oldest: end - 1000, latest: end + 12 });
  for (const read of [end + 24, end + 36]) {
    await service.round(12);
    const { recording } = await service.history();
    assert.deepEqual(recording?.ranges, [...start.ranges.slice(0, -1), [from, read]]);
    assert.deepEqual([recording?.own, recording?.transfers], [start.own, start.transfers]);
  }
});

test("a vault without a recording gets one from the first round that read a ledger, and none before", async (t) => {
  // Six ledgers: fewer than the reader stays clear of.
  const service = await recordingService(t, null, { oldest: 5000, latest: 5005 });
  assert.equal((await service.history()).status, 404);
  assert.equal(existsSync(service.file), false);

  await service.round(12);
  const { status, recording } = await service.history();
  assert.equal(status, 200);
  assert.deepEqual(recording?.ranges, [[5010, 5017]]);
  assert.deepEqual(parseRecording(JSON.parse(readFileSync(service.file, "utf8"))), recording);
});

// --- resuming a scan -------------------------------------------------------

const carry = (overrides: Partial<Carry> = {}): Carry => ({ wanted: 100, from: 100, to: 500, transfers: [], ...overrides });

test("without anything carried over, a pass reads from where the vault's cursor is", () => {
  assert.deepEqual(resumeScan(undefined, 100), { from: 100, known: [], coveredFrom: null });
});

test("a pass after another reads only the ledgers that closed since, plus a few again", () => {
  const waiting = [transfer({ position: at(300), ledger: 300 })];
  const resumed = resumeScan(carry({ transfers: waiting }), 100);
  assert.equal(resumed.from, 498);
  assert.deepEqual(resumed.known, waiting);
  assert.equal(resumed.coveredFrom, 100);
});

test("a cursor that moved past what was read is where the next pass starts", () => {
  assert.equal(resumeScan(carry(), 900).from, 900);
});

test("a carry that starts after the ledger wanted is not used: it may have missed transfers", () => {
  assert.deepEqual(resumeScan(carry({ wanted: 200, from: 200 }), 100), { from: 100, known: [], coveredFrom: null });
});

test("a pass does not ask again for ledgers before the first one that could be read", () => {
  assert.equal(resumeScan(carry({ wanted: 100, from: 500, to: 500 }), 100).from, 500);
});

test("a scan the RPC cut short stays the best there is for the same cursor", () => {
  // Asked for ledger 100, the RPC had nothing before 400. The next pass need not ask for 100 again.
  const resumed = resumeScan(carry({ wanted: 100, from: 400, to: 500 }), 100);
  assert.equal(resumed.from, 498);
  assert.equal(resumed.coveredFrom, 400);
});

test("carried and newly read transfers make one list: each once, after the cursor, in order", () => {
  const early = transfer({ position: at(200), ledger: 200 });
  const late = transfer({ position: at(499, 2), ledger: 499 });
  const later = transfer({ position: at(510), ledger: 510 });
  // Ledger 499 is read twice because of the overlap.
  assert.deepEqual(pendingTransfers([early, late], [later, late], null), [early, late, later]);
  assert.deepEqual(pendingTransfers([early, late], [later], at(200)), [late, later], "the cursor's own transfer is done");
  assert.deepEqual(pendingTransfers([early, late], [later], at(600)), []);
});

// Found on 2026-12-22 (R3HX-01). The height came from one node and the events
// from another that was behind it, which stops at its newest ledger without an
// error. What was carried on said those ledgers were read, so a payment in them
// was not looked for again; and once a later one was settled, the vault's
// cursor had passed it for good.
test("a payment past the ledger where the RPC's answer stopped is settled by the next pass, before a later one", async () => {
  const key = Keypair.random();
  const payer = new Address(transfer().from).toScVal();
  const payment = (ledger: number, invoiceId: bigint) => ({
    id: `${BigInt(ledger) << 32n}-0`,
    ledger,
    ledgerClosedAt: "2026-12-22T00:00:00Z",
    txHash: "ab".repeat(32),
    contractId: { contractId: () => XLM },
    topic: [nativeToScVal("transfer", { type: "symbol" }), payer, new Address(VAULT).toScVal()],
    value: nativeToScVal(
      { amount: 100n, to_muxed_id: invoiceId },
      { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } },
    ),
  });
  const payments = [payment(1090, 1n), payment(1105, 2n)];

  const node = { height: 1100, reach: 1080 };
  let cursor: Position | null = at(1000);
  const settled: bigint[] = [];
  const vault = {
    id: VAULT,
    chain: {
      now: async () => NOW,
      server: {
        getHealth: async () => ({ oldestLedger: 1, latestLedger: node.height }),
        getEvents: async (ask: { startLedger: number; endLedger: number }) => ({
          events: payments.filter((one) => one.ledger >= ask.startLedger && one.ledger < ask.endLedger && one.ledger <= node.reach),
          latestLedger: node.reach,
        }),
      },
    },
    config: async () => ({ reconciler: key.publicKey() }),
    cursor: async () => cursor,
    invoice: async () => invoice(),
    settle: async (_key: Keypair, position: Position, invoiceId: bigint) => {
      cursor = position;
      settled.push(invoiceId);
      return { status: "Paid", receipt: { hash: "cd".repeat(32) } };
    },
  } as unknown as Vault;

  const first = await reconcileOnce(vault, key);
  assert.deepEqual([first.scannedTo, first.carry?.to], [1080, 1080]);
  assert.deepEqual(settled, []);

  node.height = node.reach = 1106;
  await reconcileOnce(vault, key, 0, { carry: first.carry });
  assert.deepEqual(settled, [1n, 2n]);
});

/**
 * A vault on a network whose RPC address has several nodes behind it, run
 * through the real `Vault` and `reconcileOnce`. Every invoice asks for 100 and
 * every payment is 100. `opened` says in which ledger each invoice was opened.
 *
 * `behind` holds, for a kind of call, the newest ledger of the node that
 * answers it, one entry per call; once they are used up the node is at `tip`.
 * A node answers as the contract would with only what that node has seen.
 */
function severalNodes(
  opened: Record<string, number>,
  payments: { ledger: number; muxId: bigint; token?: string; index?: number; value?: xdr.ScVal }[],
  { futureCursor = true, start = at(1000) as Position | null } = {},
) {
  const key = Keypair.random();
  const payer = new Address(transfer().from).toScVal();
  const transfers = payments.map(({ ledger, muxId, token = XLM, index = 0, value }) => ({
    id: `${BigInt(ledger) << 32n}-${index}`,
    ledger,
    ledgerClosedAt: "2026-12-22T00:00:00Z",
    txHash: "ab".repeat(32),
    contractId: { contractId: () => token },
    topic: [nativeToScVal("transfer", { type: "symbol" }), payer, new Address(VAULT).toScVal()],
    value: value ?? nativeToScVal({ amount: 100n, to_muxed_id: muxId }, { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } }),
  }));

  const created = Object.entries(opened).map(([id, ledger]) => ({
    ...{ id: `${BigInt(ledger) << 32n}-0`, ledger, ledgerClosedAt: "2026-12-22T00:00:00Z", txHash: "ab".repeat(32) },
    contractId: { contractId: () => VAULT },
    topic: [nativeToScVal("invoice_created", { type: "symbol" }), nativeToScVal(BigInt(id), { type: "u64" })],
    value: nativeToScVal(null),
  }));

  const net = {
    tip: 1100,
    withdrawn: 0n,
    /** While true, no transaction can be sent. */
    down: false,
    behind: { get_invoice: [] as number[], settle: [] as number[] },
    /** Oldest and newest ledger of the node that gives the height, one entry per question. */
    health: [] as [oldest: number, latest: number][],
    settled: [] as bigint[],
  };
  let cursor = start;
  const refuse = (code: number, ledger: number) => new ContractError(code, "refused", ledger);
  const paid = (id: bigint) => net.settled.includes(id);

  const chain = {
    now: async () => NOW,
    server: {
      getHealth: async () => {
        const [oldestLedger, latestLedger] = net.health.shift() ?? [1, net.tip];
        return { oldestLedger, latestLedger };
      },
      getEvents: async (ask: { filters: { contractIds?: string[] }[]; startLedger?: number; endLedger?: number; cursor?: string; limit: number }) => {
        const after = ask.cursor === undefined ? null : parseEventId(ask.cursor);
        const events = (ask.filters[0]?.contractIds === undefined ? transfers : created)
          .filter((one) => one.ledger <= net.tip && one.ledger < (ask.endLedger ?? Infinity))
          .filter((one) => (after === null ? one.ledger >= (ask.startLedger ?? 0) : comparePositions(parseEventId(one.id), after) > 0))
          .slice(0, ask.limit);
        return { events, latestLedger: net.tip, cursor: events.length === ask.limit ? events.at(-1)?.id : "end" };
      },
    },
    read: async (_id: string, method: string, ...args: xdr.ScVal[]) => {
      if (method === "config") return nativeToScVal({ reconciler: key.publicKey() });
      if (method === "cursor") {
        return cursor === null
          ? nativeToScVal(null)
          : nativeToScVal(cursor, { type: { event: ["symbol", "u32"], toid: ["symbol", "u64"] } });
      }
      if (method === "next_invoice_id") return nativeToScVal(BigInt(created.length + 1), { type: "u64" });
      assert.equal(method, "get_invoice");
      const node = net.behind.get_invoice.shift() ?? net.tip;
      const id = scValToNative(args[0] as xdr.ScVal) as bigint;
      if ((opened[id.toString()] ?? Infinity) > node) throw refuse(4, node);
      return nativeToScVal({
        ...{ asset: XLM, amount: 100n, received: 0n, refunded: 0n, paid_out: 0n, expires_at: 0n },
        ...{ meta_hash: Buffer.alloc(32, 7), status: [paid(id) ? "Paid" : "Open"] },
      });
    },
    // The checks of `settle` in the contract, in its order.
    invoke: async (_key: Keypair, _id: string, _method: string, ...args: xdr.ScVal[]) => {
      const node = net.behind.settle.shift() ?? net.tip;
      const [reported, id, amount] = args.map((arg) => scValToNative(arg)) as [Position, bigint, bigint];
      if (cursor !== null && comparePositions(reported, cursor) <= 0) throw refuse(7, node);
      if (futureCursor && ledgerOf(reported) > node) throw refuse(12, node);
      if ((opened[id.toString()] ?? Infinity) > node) throw refuse(4, node);
      if (paid(id)) throw refuse(5, node);
      // What was paid for an invoice left the vault when it was settled.
      const came = payments.filter((one) => one.ledger <= node && (one.token ?? XLM) === XLM).length;
      if (amount > BigInt(came - net.settled.length) * 100n - net.withdrawn) throw refuse(8, node);
      if (net.down) throw new Error("Transaction was not accepted");
      cursor = reported;
      net.settled.push(id);
      return { hash: "cd".repeat(32), ledger: net.tip, returnValue: nativeToScVal(["Paid"]) };
    },
  };

  const vault = new Vault(chain as unknown as Chain, VAULT);
  let kept: Carry | undefined;
  let from = 0;
  return {
    net,
    /** One pass, which hands on to the next what the service does. */
    pass: async () => {
      const report = await reconcileOnce(vault, key, from, { carry: kept, inTurn });
      kept = report.carry;
      from = report.resumeFrom;
      return report;
    },
  };
}

/** The one queue all vaults' settlements go through. */
const queue = { busy: false };
const inTurn: InTurn = async (job) => {
  queue.busy = true;
  try {
    return await job();
  } finally {
    queue.busy = false;
  }
};

/** Waits end at once. Returns their lengths, as they come. */
function noWaiting(t: TestContext): number[] {
  const waits: number[] = [];
  t.mock.method(globalThis, "setTimeout", ((run: () => void, ms: number) => {
    assert.equal(queue.busy, false, "other vaults can settle in the meantime");
    waits.push(ms);
    return setImmediate(run);
  }) as unknown as typeof setTimeout);
  return waits;
}

const said = (report: { outcomes: Outcome[] }) =>
  report.outcomes.map((one) => `${one.transfer.muxId}: ${one.kind === "settled" ? "settled" : one.reason}`);

// Found on 2026-12-22 (BAYAR-01): `settle` is simulated first, and a node that
// had not got to the payment's ledger refused it. That was taken for the
// vault's last word, and the next payment moved the cursor past it for good.
test("a refusal from a node that is behind the payment is asked again, and nothing later is settled before it", async (t) => {
  const waits = noWaiting(t);
  // Vaults deployed before FutureCursor say something else: to that node the
  // money is not there, or the invoice is not.
  for (const futureCursor of [true, false]) {
    for (const [opened, first, second, node] of [[1000, 1099, 1100, 1098], [1000, 1100, 1100, 1099], [1097, 1099, 1100, 1096]] as const) {
      const network = () => severalNodes({ 1: opened, 2: 1000 }, [{ ledger: first, muxId: 1n }, { ledger: second, muxId: 2n, index: 1 }], { futureCursor });
      const once = network();
      once.net.behind.settle = [node];
      assert.deepEqual(said(await once.pass()), ["1: settled", "2: settled"]);
      assert.deepEqual(waits.splice(0), [], "another node is asked at once");

      // Every node it reaches is behind, for longer than it asks.
      const long = network();
      long.net.behind.settle = Array.from({ length: 6 }, () => node);
      await assert.rejects(long.pass(), new RegExp(`${node}.*${first}`));
      assert.deepEqual(waits.splice(0), [1500, 1500, 1500, 1500]);
      assert.deepEqual(long.net.settled, [], "nothing after it was settled either");
      await long.pass();
      assert.deepEqual(long.net.settled, [1n, 2n]);
    }
  }
});

test("a node that has the payment's ledger is believed, whether it settles or refuses", async (t) => {
  const waits = noWaiting(t);
  const payments = [{ ledger: 1099, muxId: 1n }, { ledger: 1100, muxId: 2n }];
  const one = severalNodes({ 1: 1000, 2: 1000 }, payments);
  one.net.behind.settle = [1099];
  assert.deepEqual(said(await one.pass()), ["1: settled", "2: settled"]);

  // The owner took the money out. The refusal is final, and holds nothing up.
  const two = severalNodes({ 1: 1000, 2: 1000 }, [...payments, { ledger: 1100, muxId: 2n, index: 1 }]);
  two.net.withdrawn = 300n;
  two.net.behind.settle = [1099];
  assert.deepEqual(said(await two.pass()), Array.from(["1", "2", "2"], (id) => `${id}: refused by vault: ExceedsUnallocated`));
  assert.deepEqual(waits, []);
});

// Found on 2026-12-22 (BAYAR-02): the same, one step earlier. The node asked
// for the invoice had not seen it opened, so the payment named no invoice.
test("an invoice that a node behind the payment does not know is asked for again, and nothing later is settled before it", async (t) => {
  noWaiting(t);
  const { net, pass } = severalNodes({ 1: 1000, 2: 1097 }, [{ ledger: 1099, muxId: 2n }, { ledger: 1100, muxId: 1n }]);
  net.behind.get_invoice = Array.from({ length: 7 }, () => 1096);
  await assert.rejects(pass(), /1096.*1099/);
  assert.deepEqual(net.settled, []);
  // One more such answer is left for this pass.
  assert.deepEqual(said(await pass()), ["2: settled", "1: settled"]);
});

test("a payment to a number no invoice has does not hold up the ones after it", async (t) => {
  const waits = noWaiting(t);
  const { net, pass } = severalNodes({ 1: 1000 }, [{ ledger: 1099, muxId: 77n }, { ledger: 1100, muxId: 1n }]);
  net.behind.get_invoice = [1099]; // behind the newest ledger, but it has the payment's own
  assert.deepEqual(said(await pass()), ["77: unknown invoice", "1: settled"]);
  assert.deepEqual(waits, []);
});

// Found on 2026-12-22 (BAYAR-04): 201 transfers in one ledger, of any token,
// made every pass fail for as long as the RPC kept that ledger.
test("a ledger crowded with transfers of a made-up token does not keep later payments from being settled", async () => {
  const flood = Array.from({ length: 201 }, (_, index) => ({ ledger: 1090, muxId: 1n, token: OTHER_TOKEN, index }));
  const { net, pass } = severalNodes({ 1: 1000 }, [...flood, { ledger: 1099, muxId: 1n }]);
  const report = await pass();
  assert.deepEqual([report.outcomes.length, net.settled], [202, [1n]]);
});

// Found on 2026-12-22 (CRITIC-01, R3HY-01): one event did the same, when what
// a made-up token put into it was no mux id, or did not decode at all.
test("one event with nonsense in it does not keep later payments from being settled", async () => {
  const numbered = (type: "i128" | "u128", muxId: bigint) =>
    nativeToScVal({ amount: 1n, to_muxed_id: muxId }, { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", type] } });
  const twice = xdr.ScVal.scvMap(
    [nativeToScVal(1, { type: "u32" }), nativeToScVal(1n, { type: "u64" })].map((key) => new xdr.ScMapEntry({ key, val: key })),
  );
  for (const [value, seen] of [
    [numbered("i128", -1n), ["null: no invoice number"]],
    [numbered("u128", 2n ** 64n), ["null: no invoice number"]],
    [twice, []],
  ] as [xdr.ScVal, string[]][]) {
    const { pass } = severalNodes({ 1: 1000 }, [{ ledger: 1090, muxId: 0n, token: OTHER_TOKEN, value }, { ledger: 1099, muxId: 1n }]);
    assert.deepEqual(said(await pass()), [...seen, "1: settled"]);
  }
});

// Found on 2026-12-22 (BAYAR-03): a node that was just rebuilt holds only the
// newest ledgers. What was carried on from it claimed the ones it never had.
test("ledgers that a node with a short history left out are read by a later pass, before anything after them is settled", async () => {
  // A first pass from a node with too few ledgers to read any, for a vault with a cursor and one without.
  for (const start of [at(1000), null]) {
    const first = severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: 1050, muxId: 1n }, { ledger: 1110, muxId: 2n }], { start });
    first.net.health = [[1095, 1100], [1095, 1100]];
    assert.deepEqual(said(await first.pass()), []);
    first.net.health = [];
    first.net.tip = 1112;
    assert.deepEqual(said(await first.pass()), ["1: settled", "2: settled"]);
  }

  // Later passes, two in a row: from a node that has nothing to read yet, and
  // from nodes that begin after the last pass ended, by one ledger or by many.
  for (const [short, missing] of [[[1115, 1122], 1120], [[1092, 1160], 1101], [[1140, 1160], 1120]] as [[number, number], number][]) {
    const later = severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: missing, muxId: 1n }, { ledger: 1155, muxId: 2n }]);
    await later.pass();
    later.net.tip = 1160;
    later.net.health = [short, short];
    for (let n = 0; n < 2; n++) assert.deepEqual(said(await later.pass()), [], `from a node that holds ${short.join("-")}`);
    assert.deepEqual(said(await later.pass()), ["1: settled", "2: settled"]);
  }
});

test("a node with a short history is not believed for answering often, while others still join on", async () => {
  const { net, pass } = severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: 1120, muxId: 1n }, { ledger: 1155, muxId: 2n }]);
  await pass();
  net.tip = 1160;
  // Nothing can be sent for a while, so the passes that read everything fail.
  net.down = true;
  for (let n = 0; n < 45; n++) {
    net.health = [[1140, 1160]];
    assert.deepEqual(said(await pass()), []);
    await assert.rejects(pass(), /not accepted/);
  }
  net.down = false;
  net.health = [[1140, 1160]];
  assert.deepEqual(said(await pass()), []);
  assert.deepEqual(said(await pass()), ["1: settled", "2: settled"]);
});

test("a vault first read from a node with one ledger to give is not held up after it", async () => {
  const { net, pass } = severalNodes({ 1: 1000 }, [{ ledger: 1101, muxId: 1n }]);
  net.health = [[1090, 1100], [1090, 1101]];
  assert.deepEqual(said(await pass()), []);
  net.tip = 1101;
  assert.deepEqual(said(await pass()), ["1: settled"]);
});

test("ledgers the RPC has really dropped hold a vault up for a while, not for good, and what was read before them is kept", async () => {
  // The first payment cannot be settled while its money is gone, so it waits; by now only the carry knows it.
  const { net, pass } = severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: 1050, muxId: 1n }, { ledger: 200_000, muxId: 2n }]);
  net.withdrawn = 100n;
  assert.deepEqual(said(await pass()), ["1: refused by vault: ExceedsUnallocated"]);
  net.withdrawn = 0n;
  net.tip = 200_010;
  net.health = Array.from({ length: 41 }, () => [79_050, 200_010]);
  for (let n = 0; n < 40; n++) assert.deepEqual(said(await pass()), []);
  const report = await pass();
  assert.deepEqual([said(report), report.gap, report.scannedFrom], [["1: settled", "2: settled"], true, 79_060]);
});

// The same fault seen by "Run verify": the vault's events were read to 1100, the
// transfers to 1080. A settlement whose transfer nobody looked for is no match.
test("verify does not say every settlement matches when it could not look for a transfer", async () => {
  const symbol = (name: string) => nativeToScVal(name, { type: "symbol" });
  const number = (value: bigint) => nativeToScVal(value, { type: "u64" });
  const own = (ledger: number, name: string, value: unknown) => ({
    id: `${BigInt(ledger) << 32n}-0`,
    ledger,
    ledgerClosedAt: "2026-12-22T00:00:00Z",
    txHash: "ab".repeat(32),
    contractId: { contractId: () => VAULT },
    topic: [symbol(name), number(1n)],
    value,
  });
  // It reports a transfer in ledger 1090 that never happened.
  const settled = nativeToScVal(
    { amount: 100n, event: 0, toid: at(1090).toid },
    { type: { amount: ["symbol", "i128"], event: ["symbol", "u32"], toid: ["symbol", "u64"] } },
  );
  const emitted = [own(1000, "invoice_created", number(1n)), own(1092, "invoice_settled", settled)];
  const verified = async (transfersReadTo: number) => {
    const vault = {
      id: VAULT,
      chain: {
        networkPassphrase: Networks.TESTNET,
        server: {
          getHealth: async () => ({ oldestLedger: 1, latestLedger: 1100 }),
          getEvents: async (ask: { filters: { contractIds?: string[] }[] }) =>
            ask.filters[0]?.contractIds === undefined ? { events: [], latestLedger: transfersReadTo } : { events: emitted, latestLedger: 1100 },
        },
      },
      cursor: async () => at(1090),
      nextInvoiceId: async () => 2n,
      invoice: async () => invoice({ received: 100n, paidOut: 100n, status: "Paid" }),
      allocated: async () => 0n,
    } as unknown as Vault;
    const made = await verify(vault);
    return { ok: made.ok, complete: made.complete, says: verifyLines(made).at(-1) };
  };
  assert.deepEqual(await verified(1100), { ok: false, complete: true, says: "1 mismatch found." });
  assert.deepEqual(await verified(1080), { ok: true, complete: false, says: "No mismatches in the settlements that could be checked." });
});

test("amounts print with up to seven decimals", () => {
  assert.equal(formatUnits(250000000n), "25");
  assert.equal(formatUnits(1250000n), "0.125");
  assert.equal(formatUnits(1n), "0.0000001");
  assert.equal(formatUnits(0n), "0");
  assert.equal(formatUnits(-15000000n), "-1.5");
});

// --- service state ---------------------------------------------------------

test("the state file keeps the key and only real, distinct vault ids", () => {
  const text = JSON.stringify({ secret: "S-kept", vaults: [VAULT, "not a vault", 7, null, VAULT, XLM] });
  assert.deepEqual(parseState(text, 10), { secret: "S-kept", vaults: [VAULT, XLM], webhooks: {} });
  assert.deepEqual(parseState(text, 1).vaults, [VAULT]);
  assert.deepEqual(parseState("{}", 10), { secret: undefined, vaults: [], webhooks: {} });
});

test("a damaged state file is an error, never an empty state", () => {
  // An empty state would make a new key and save it over the old one.
  assert.throws(() => parseState('{"secret": "S-ke', 10), /not valid JSON/);
  assert.throws(() => parseState("[]", 10), /not a JSON object/);
  assert.throws(() => parseState('{"secret": 5}', 10), /"secret" is not text/);
});

// --- webhooks ----------------------------------------------------------------

test("only addresses on the public internet count as public", () => {
  for (const address of ["8.8.8.8", "203.0.114.7", "2606:4700:4700::1111"]) assert.equal(isPublicAddress(address), true, address);
  const notPublic = [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.10",
    "192.88.99.1", // 6to4 relays, deprecated
    "169.254.169.254", // cloud metadata
    "100.64.0.1",
    "0.0.0.0",
    "255.255.255.255",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:8.8.8.8",
    "fd00::1",
    "fe80::1",
    "shop.example", // a name is not an address
  ];
  for (const address of notPublic) assert.equal(isPublicAddress(address), false, address);
});

// Reported on 2026-12-21: IPv6 forms that carry an IPv4 address, or that are
// special-purpose, passed as public. Public IPv6 is global unicast (2000::/3)
// less its special blocks; nothing else is unwrapped or let through.
test("an IPv6 form that carries or hides an address is not public", () => {
  const notPublic = [
    "64:ff9b::a9fe:a9fe", // NAT64, well-known prefix
    "64:ff9b:1::a9fe:a9fe", // NAT64, local-use prefix, to 169.254.169.254
    "64:ff9b:1::7f00:1", // ... and to 127.0.0.1
    "::ffff:0:a9fe:a9fe", // SIIT (IPv4-translated), to 169.254.169.254
    "::ffff:0:7f00:1", // ... and to 127.0.0.1
    "::7f00:1", // IPv4-compatible, deprecated
    "fec0::1", // site-local, deprecated but still routed by some networks
    "5f00::1", // SRv6 SIDs
    "100::1", // discard-only
    "2001::1", // Teredo
    "2001:2::1", // benchmarking
    "2001:10::1", // ORCHID
    "2001:20::1", // ORCHIDv2
    "2001:db8::1", // documentation
    "3fff::1", // documentation
    "2002:7f00:1::1", // 6to4, to 127.0.0.1
    "2002:a9fe:a9fe::1", // 6to4, to 169.254.169.254
    "4000::1", // not allocated
    "ff02::1", // multicast
  ];
  for (const address of notPublic) assert.equal(isPublicAddress(address), false, address);
  // Global unicast stays public, including the 2001: blocks outside the special /23.
  for (const address of ["2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001:80b::200e", "2400:cb00:2049:1::a29f:1804", "2001:200:dff:fff1:216:3eff:feb1:44d7"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test("a webhook address written as one of those IPv6 forms is refused before any connection", async () => {
  for (const url of ["https://[64:ff9b:1::a9fe:a9fe]/hook", "https://[::ffff:0:7f00:1]/hook", "https://[fec0::1]/hook", "https://[2002:7f00:1::1]/hook", "https://[5f00::1]/hook"]) {
    assert.equal(webhookUrlProblem(url, false), "must be reachable from the internet", url);
    await assert.rejects(post(url, {}, "{}", false), /must be reachable from the internet/, url);
  }
});

test("errorText says what went wrong, also when the RPC throws a plain object", () => {
  assert.equal(errorText(new Error("socket hang up")), "socket hang up");
  // An error with no message (a failed connect can be one) is named rather than left blank.
  assert.equal(errorText(new AggregateError([], "")), "AggregateError");
  // A JSON-RPC error arrives as an object with a code and a message, not as an Error.
  assert.equal(errorText({ code: -32001, message: "request too large" }), "request too large (code -32001)");
  assert.equal(errorText({ message: "no code here" }), "no code here");
  assert.equal(errorText({ status: 503 }), '{"status":503}');
  assert.equal(errorText("text"), "text");
  assert.equal(errorText(undefined), "undefined");
  // An object that does not turn into JSON is still named, and a long one is cut.
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  for (const odd of [{}, loop, { big: 1n }, Object.create(null) as object]) assert.equal(errorText(odd), "an error object without a message");
  assert.ok(errorText({ text: "a".repeat(1000) }).length <= 301);
  // Every log line of the service and the delivery engine that reports a caught error goes through it.
  for (const file of ["packages/reconciler/src/service.ts", "packages/reconciler/src/delivery.ts"]) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /String\(error\)/, file);
    assert.ok(source.includes("errorText(error)"), file);
  }
});

test("a webhook address must be public https, unless local ones are allowed", () => {
  assert.equal(webhookUrlProblem("https://shop.example/hooks/waybill", false), null);
  assert.equal(webhookUrlProblem("https://shop.example:8443/hooks?k=1", false), null);
  const refused = [
    "http://shop.example/hooks",
    "ftp://shop.example/",
    "shop.example/hooks",
    "https://localhost/hooks",
    "https://api.localhost/hooks",
    "https://127.0.0.1/hooks",
    "https://10.0.0.8/hooks",
    "https://[::1]/hooks",
    "https://169.254.169.254/latest/meta-data",
    "https://user:pass@shop.example/hooks",
    `https://shop.example/${"a".repeat(300)}`,
  ];
  for (const url of refused) assert.notEqual(webhookUrlProblem(url, false), null, url);

  // Development on one machine: the shop's server is next door.
  assert.equal(webhookUrlProblem("http://localhost:8791/hooks", true), null);
  assert.notEqual(webhookUrlProblem("file:///etc/passwd", true), null);
});

test("the signature covers the time and every byte of the body", () => {
  const header = signatureHeader("secret", 1_800_000_000, '{"id":"1"}');
  assert.match(header, /^t=1800000000,v1=[0-9a-f]{64}$/);
  assert.equal(header, signatureHeader("secret", 1_800_000_000, '{"id":"1"}'));
  assert.notEqual(header, signatureHeader("secret", 1_800_000_000, '{"id":"2"}'));
  assert.notEqual(header, signatureHeader("secret", 1_800_000_001, '{"id":"1"}'));
  assert.notEqual(header, signatureHeader("other", 1_800_000_000, '{"id":"1"}'));
});

test("a paid invoice becomes an event a shop can act on", () => {
  const raw: RawEvent = {
    id: `${at(120).toid}-1`,
    ledger: 120,
    ledgerClosedAt: "2026-12-16T15:23:00Z",
    txHash: "cc".repeat(32),
    contractId: VAULT,
    topics: ["invoice_paid", 7n],
    data: { payout: "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5", net: 995n, fee: 5n },
  };
  assert.deepEqual(paidEvent(VAULT, raw, invoice({ amount: 1000n, status: "Paid" })), {
    id: `${at(120).toid}-1`,
    type: "invoice.paid",
    vault: VAULT,
    invoice: "7",
    asset: XLM,
    amount: "1000",
    net: "995",
    fee: "5",
    payout: "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5",
    ledger: 120,
    tx: "cc".repeat(32),
    paidAt: "2026-12-16T15:23:00Z",
  });
  assert.equal(paidEvent(VAULT, { ...raw, topics: ["invoice_settled", 7n] }, invoice()), null);
});

test("a webhook is posted with its headers, and only to an address that may be used", async () => {
  let seen: { signature: string | undefined; body: string } | null = null;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen = { signature: request.headers["waybill-signature"] as string | undefined, body };
      response.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks`;
  try {
    assert.equal(await post(url, { "Waybill-Signature": "t=1,v1=ab" }, '{"id":"1"}', true), 204);
    assert.deepEqual(seen, { signature: "t=1,v1=ab", body: '{"id":"1"}' });
    // The same address is off limits when local ones are not allowed.
    await assert.rejects(post(url, {}, "{}", false), /must start with https/);
  } finally {
    server.close();
  }
});

test("the state file keeps a webhook only for a watched vault, and only when it is whole", () => {
  const hook = { url: "https://shop.example/hooks", secret: "s", after: "515396075520-1" };
  const text = JSON.stringify({
    vaults: [VAULT],
    webhooks: { [VAULT]: hook, [XLM]: hook, broken: { url: 1 } },
  });
  assert.deepEqual(parseState(text, 10).webhooks, { [VAULT]: hook });
  assert.deepEqual(parseState(JSON.stringify({ vaults: [VAULT], webhooks: { [VAULT]: { ...hook, after: "soon" } } }), 10).webhooks, {});
  assert.deepEqual(parseState("{}", 10).webhooks, {});
});

// --- guard -------------------------------------------------------------------

test("clients are counted by address, and IPv6 clients by their /64", () => {
  assert.equal(clientKey("203.0.113.9"), "203.0.113.9");
  assert.equal(clientKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(clientKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(clientKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
  assert.equal(clientKey("2001:db8::7"), "2001:db8:0:0::/64");
  assert.equal(clientKey("::1"), "0:0:0:0::/64");
});

test("a client gets its allowance at once, then one more as each share of the window passes", () => {
  const limiter = new RateLimiter(3, 60_000);
  const start = 1_800_000_000_000;
  for (let i = 0; i < 3; i++) assert.equal(limiter.take("a", start), true);
  assert.equal(limiter.take("a", start), false);
  // Another client is not affected.
  assert.equal(limiter.take("b", start), true);
  // A third of the window gives back one request, not more.
  assert.equal(limiter.take("a", start + 20_000), true);
  assert.equal(limiter.take("a", start + 20_000), false);
});

test("the limiter forgets the clients seen longest ago once it holds too many", () => {
  const limiter = new RateLimiter(1, 60_000, 3);
  const now = 1_800_000_000_000;
  for (const key of ["a", "b", "c", "d"]) limiter.take(key, now);
  assert.equal(limiter.size, 3);
  // "a" was forgotten, so it starts again with a full allowance; "d" was not.
  assert.equal(limiter.take("a", now), true);
  assert.equal(limiter.take("d", now), false);
});

test("a webhook nonce is good once, for its vault, until it expires", () => {
  const nonces = new Nonces(60_000);
  const now = Date.now();
  const nonce = nonces.issue(VAULT, now);
  assert.equal(nonces.valid(nonce, VAULT, now + 1000), true);
  assert.equal(nonces.valid(nonce, XLM, now + 1000), false, "another vault");
  assert.equal(nonces.valid(nonce, VAULT, now + 61_000), false, "expired");
  // Checking does not use it up; only an accepted request does.
  assert.equal(nonces.valid(nonce, VAULT, now + 2000), true);
  nonces.spend(nonce, now + 2000);
  assert.equal(nonces.valid(nonce, VAULT, now + 3000), false, "used");
});

test("a webhook nonce cannot be made up or stretched", () => {
  const nonces = new Nonces(60_000);
  const now = Date.now();
  const [expires, salt, mac] = nonces.issue(VAULT, now).split(".");
  assert.equal(nonces.valid(`${Number(expires) + 3_600_000}.${salt}.${mac}`, VAULT, now), false, "later expiry");
  assert.equal(nonces.valid(`${expires}.${"0".repeat(16)}.${mac}`, VAULT, now), false, "other salt");
  assert.equal(nonces.valid(`${expires}.${salt}.${"0".repeat(64)}`, VAULT, now), false, "made-up signature");
  // Another process holds another key.
  assert.equal(new Nonces(60_000).valid(`${expires}.${salt}.${mac}`, VAULT, now), false);
  for (const junk of ["", "abc", "1.2.3", `${expires}.${salt}`]) assert.equal(nonces.valid(junk, VAULT, now), false, junk);
});

test("the watch list limit comes from the setting only when it is a whole number above zero", () => {
  assert.equal(maxVaults("50"), 50);
  for (const unusable of [undefined, "", "0", "-3", "2.5", "many"]) assert.equal(maxVaults(unusable), 200);
});
