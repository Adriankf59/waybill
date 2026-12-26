import assert from "node:assert/strict";
import { Resolver } from "node:dns";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers";
import { Address, Keypair, nativeToScVal, Networks, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";

import type { Invoice, Position, RawEvent, Settlement, Transfer } from "../../sdk/src/index.ts";
import { decide, refusedByVault, smallestPart, type AfterRefusal } from "../src/decide.ts";
import { clientKey, Nonces, RateLimiter, SaidBefore } from "../src/guard.ts";
import {
  follow,
  MoreToSettle,
  PayoutRefused,
  pendingTransfers,
  reconcileOnce,
  resumeScan,
  type Carry,
  type InTurn,
  type ReconcileReport,
} from "../src/reconcile.ts";
import { formatUnits, recordedOnly, reconcileLines, verifyLines } from "../src/report.ts";
import { errorText } from "../src/errors.ts";
import { loadRecordings, maxVaults, parseState, servedText, startService, waitingAfter } from "../src/service.ts";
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
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const OTHER_TOKEN = "CCAT62BEIRIVMCPVL6LYRJNBXHAMD2A37VO7PZ2DKLEEP7LSCW33CVV4";
const NOW = 1_800_000_000;
const [PAYOUT, FEE] = [1, 2].map((seed) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, seed)).publicKey()) as [string, string];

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

test("a transfer of nothing is no payment, whatever number it names", () => {
  for (const amount of [0n, -1n]) {
    for (const named of [invoice(), null]) assert.deepEqual(decide(transfer({ amount }), named, NOW), { action: "skip", reason: "nothing sent" });
  }
  assert.equal(decide(transfer({ amount: 1n }), invoice({ amount: 1n }), NOW).action, "settle");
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

// Found on 2026-12-24 (SC-02): every transfer of one unit or more was settled,
// one ledger after another. Eleven transactions of a stranger's made 704
// settlements, and the customer who paid after them was not counted: the order
// had expired by then. A floor of a hundredth came the same day, and was found
// to be too low where money is free (SRV-02, `flood.test.ts`).
test("a part payment counts from a tenth of the invoice, and whatever covers the rest counts", () => {
  const skipped = { action: "skip", reason: "too small to count" };
  const settled = { action: "settle", invoiceId: 1n };
  const paid = (amount: bigint, overrides: Partial<Invoice>) => decide(transfer({ amount }), invoice(overrides), NOW);
  // Rounded up, so the least there is: a tenth of 10,000 is 1000, and of 10,001 it is 1001.
  for (const [asked, least] of [[10_000n, 1000n], [10_001n, 1001n], [10n, 1n], [9n, 1n], [1n, 1n]] as const) {
    assert.equal(smallestPart(invoice({ amount: asked })), least);
    assert.deepEqual(paid(least, { amount: asked }), settled, `${least} of ${asked}`);
    if (least > 1n) assert.deepEqual(paid(least - 1n, { amount: asked }), skipped, `${least - 1n} of ${asked}`);
  }
  // The rest is what the invoice asks less what is held for it: what went back to a payer is due again.
  const nearly = { amount: 10_000n, received: 9_950n, status: "Partial" } as const;
  assert.deepEqual([paid(50n, nearly), paid(49n, nearly)], [settled, skipped]);
  assert.deepEqual(paid(50n, { ...nearly, refunded: 60n }), skipped);
  // So no invoice takes more than ten settlements, however little each brings.
  for (const asked of [1n, 7n, 100n, 101n, 12_345n, 10n ** 9n]) {
    let [received, settlements] = [0n, 0];
    for (; received < asked; settlements++) received += smallestPart(invoice({ amount: asked }));
    assert.ok(settlements <= 10, `${settlements} for ${asked}`);
  }
  // And whoever pays from a few wallets, or splits a bill, is counted each time: two, three or five, or ten in equal parts.
  for (const [asked, by] of [[100n, 2n], [1000n, 3n], [12_345n, 5n], [250_000_000n, 10n]] as const) {
    let received = 0n;
    for (let n = 1n; n <= by; n++) {
      const amount = n < by ? asked / by : asked - received;
      assert.deepEqual(paid(amount, { amount: asked, received, status: received === 0n ? "Open" : "Partial" }), settled, `${amount} of ${asked}, after ${received}`);
      received += amount;
    }
  }
});

// Found on 2026-12-24 (SC-03), see below at "a transfer from before its invoice was opened".
test("a transfer from before its invoice was opened is no payment of it, by their places on the ledger", () => {
  const sent = transfer({ position: at(100, 4) });
  for (const [opened, action] of [[at(99), "settle"], [at(100, 3), "settle"], [at(100, 5), "skip"], [at(101), "skip"], [null, "settle"]] as const) {
    assert.equal(decide(sent, invoice(), NOW, opened).action, action, String(opened?.toid));
  }
  assert.deepEqual(decide(sent, invoice(), NOW, at(101)), { action: "skip", reason: "sent before the invoice" });
  // What the reconciler can say without asking where the invoice was opened, the dashboard says as well.
  assert.deepEqual(decide(sent, invoice({ status: "Paid" }), NOW, at(101)), { action: "skip", reason: "invoice closed" });
});

// Found on 2026-12-22 (PAYMENT-01): `settle` pays a covered invoice out in the
// same call, and the token's refusal was taken for the vault's own.
test("a refusal is the vault's own only when what the vault holds shows why", () => {
  const after = (overrides: Partial<AfterRefusal> = {}): AfterRefusal => ({ cursor: at(99), invoice: invoice(), now: NOW, unallocated: 100n, ...overrides });
  // Nothing about the vault explains it.
  assert.equal(refusedByVault(transfer(), after()), false);
  assert.equal(refusedByVault(transfer(), after({ cursor: null, unallocated: 101n })), false);

  for (const [reason, changed] of [
    ["settled, or passed, by another copy", { cursor: at(100) }],
    ["no such invoice", { invoice: null }],
    ["paid already", { invoice: invoice({ status: "Paid" }) }],
    ["cancelled meanwhile", { invoice: invoice({ status: "Cancelled" }) }],
    ["expired meanwhile", { invoice: invoice({ expiresAt: BigInt(NOW - 1) }) }],
    ["the money was taken out", { unallocated: 99n }],
  ] as [string, Partial<AfterRefusal>][]) {
    assert.equal(refusedByVault(transfer(), after(changed)), true, reason);
  }
  assert.equal(refusedByVault(transfer({ amount: 0n }), after()), true, "nothing was sent");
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
    numbering: async () => ({ next: 3n, ledger: node.reach }),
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
 * every payment is 100 unless it says otherwise. `opened` says in which ledger
 * each invoice was opened, `assets` what it is billed in when that is not XLM.
 *
 * `behind` holds, for a kind of call, the newest ledger of the node that
 * answers it, one entry per call; once they are used up the node is at `tip`.
 * A node answers as the contract would with only what that node has seen.
 */
function severalNodes(
  opened: Record<string, number>,
  payments: { ledger: number; muxId: bigint; token?: string; index?: number; amount?: bigint; value?: xdr.ScVal }[],
  { futureCursor = true, start = at(1000) as Position | null, assets = {} as Record<string, string>, id: vaultId = VAULT, key = Keypair.random() } = {},
) {
  const payer = new Address(transfer().from).toScVal();
  const transfers = payments.map(({ ledger, muxId, token = XLM, index = 0, amount = 100n, value }) => ({
    id: `${BigInt(ledger) << 32n}-${index}`,
    ledger,
    ledgerClosedAt: "2026-12-22T00:00:00Z",
    txHash: "ab".repeat(32),
    contractId: { contractId: () => token },
    topic: [nativeToScVal("transfer", { type: "symbol" }), payer, new Address(vaultId).toScVal()],
    value: value ?? nativeToScVal({ amount, to_muxed_id: muxId }, { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } }),
  }));

  /** What the vault itself emitted. */
  const emit = (name: string, id: bigint, ledger: number, index: number, value: xdr.ScVal) => ({
    ...{ id: `${(BigInt(ledger) << 32n) + BigInt(index)}-0`, ledger, ledgerClosedAt: "2026-12-22T00:00:00Z", txHash: "ab".repeat(32) },
    contractId: { contractId: () => vaultId },
    topic: [nativeToScVal(name, { type: "symbol" }), nativeToScVal(id, { type: "u64" })],
    value,
  });
  const own = Object.entries(opened).map(([id, ledger]) => emit("invoice_created", BigInt(id), ledger, 0, nativeToScVal(null)));

  const net = {
    tip: 1100,
    now: NOW,
    /** What the owner took out of the vault's XLM. */
    withdrawn: 0n,
    /** While true, no transaction can be sent. */
    down: false,
    /** While set, the contract call that answers anything about an invoice does not. */
    mute: false,
    /** By token: the error it gives when an invoice is paid out in it, as long as that is so. */
    refuses: {} as Record<string, number>,
    /** By invoice: its last second. */
    expires: {} as Record<string, number>,
    cancelled: [] as bigint[],
    /** Runs when a `settle` arrives, after the pass looked at the invoice and before the vault does. */
    meanwhile: () => {},
    behind: { next_invoice_id: [] as number[], get_invoice: [] as number[], unallocated: [] as number[], settle: [] as number[] },
    /** Questions about the vault, by the function called. */
    asked: {} as Record<string, number>,
    /** Oldest and newest ledger of the node that gives the height, one entry per question. */
    health: [] as [oldest: number, latest: number][],
    settled: [] as bigint[],
  };
  let cursor = start;
  const refuse = (code: number, ledger: number) => new ContractError(code, "refused", ledger);
  const paid = (id: bigint) => net.settled.includes(id);
  /** What each invoice has received so far, and what a token brought to the vault as far as `node` has seen. */
  const received = new Map<bigint, bigint>();
  const assetOf = (id: bigint) => assets[id.toString()] ?? XLM;
  const came = (token: string, node: number) =>
    payments.filter((one) => one.ledger <= node && (one.token ?? XLM) === token).reduce((sum, one) => sum + (one.amount ?? 100n), 0n);
  const gone = (token: string) => [...received].reduce((sum, [id, amount]) => (assetOf(id) === token ? sum + amount : sum), token === XLM ? net.withdrawn : 0n);
  const statusOf = (id: bigint) => (net.cancelled.includes(id) ? "Cancelled" : paid(id) ? "Paid" : received.has(id) ? "Partial" : "Open");

  const readAt = async (_id: string, method: string, ...args: xdr.ScVal[]) => {
    net.asked[method] = (net.asked[method] ?? 0) + 1;
    const node = net.behind[method as "get_invoice"]?.shift() ?? net.tip;
    const answer = (value: unknown, type?: string | Record<string, string[]>) => ({
      value: nativeToScVal(value, (type === undefined ? {} : { type }) as Parameters<typeof nativeToScVal>[1]),
      ledger: node,
    });
    if (method === "config") return answer({ reconciler: key.publicKey(), payout: PAYOUT, fee_recipient: FEE });
    if (method === "cursor") return cursor === null ? answer(null) : answer(cursor, { event: ["symbol", "u32"], toid: ["symbol", "u64"] });
    if (net.mute) throw new Error("socket hang up");
    if (method === "next_invoice_id") return answer(BigInt(Object.values(opened).filter((ledger) => ledger <= node).length + 1), "u64");
    if (method === "unallocated") {
      const token = String(scValToNative(args[0] as xdr.ScVal));
      return answer(came(token, node) - gone(token), "i128");
    }
    assert.equal(method, "get_invoice");
    const id = scValToNative(args[0] as xdr.ScVal) as bigint;
    if ((opened[id.toString()] ?? Infinity) > node) throw refuse(4, node);
    return answer({
      ...{ asset: assetOf(id), amount: 100n, received: received.get(id) ?? 0n, refunded: 0n, paid_out: 0n },
      ...{ expires_at: BigInt(net.expires[id.toString()] ?? 0), meta_hash: Buffer.alloc(32, 7), status: [statusOf(id)] },
    });
  };

  const chain = {
    networkPassphrase: Networks.TESTNET,
    now: async () => {
      net.asked.now = (net.asked.now ?? 0) + 1;
      return net.now;
    },
    server: {
      getHealth: async () => {
        const [oldestLedger, latestLedger] = net.health.shift() ?? [1, net.tip];
        return { oldestLedger, latestLedger };
      },
      getEvents: async (ask: { filters: { contractIds?: string[] }[]; startLedger?: number; endLedger?: number; cursor?: string; limit: number }) => {
        const after = ask.cursor === undefined ? null : parseEventId(ask.cursor);
        const events = (ask.filters[0]?.contractIds === undefined ? transfers : own)
          .filter((one) => one.ledger <= net.tip && one.ledger < (ask.endLedger ?? Infinity))
          .filter((one) => (after === null ? one.ledger >= (ask.startLedger ?? 0) : comparePositions(parseEventId(one.id), after) > 0))
          .slice(0, ask.limit);
        return { events, latestLedger: net.tip, cursor: events.length === ask.limit ? events.at(-1)?.id : "end" };
      },
    },
    read: async (id: string, method: string, ...args: xdr.ScVal[]) => (await readAt(id, method, ...args)).value,
    readAt,
    // The checks of `settle` in the contract, in its order, and then the token's own.
    invoke: async (_key: Keypair, _id: string, _method: string, ...args: xdr.ScVal[]) => {
      net.meanwhile();
      const node = net.behind.settle.shift() ?? net.tip;
      const [reported, id, amount] = args.map((arg) => scValToNative(arg)) as [Position, bigint, bigint];
      const has = (received.get(id) ?? 0n) + amount;
      const code = (() => {
        if (amount <= 0n) return 2;
        if (cursor !== null && comparePositions(reported, cursor) <= 0) return 7;
        if (futureCursor && ledgerOf(reported) > node) return 12;
        if ((opened[id.toString()] ?? Infinity) > node) return 4;
        if (!["Open", "Partial"].includes(statusOf(id))) return 5;
        if (net.now > (net.expires[id.toString()] ?? Infinity)) return 6;
        if (amount > came(assetOf(id), node) - gone(assetOf(id))) return 8;
        return has >= 100n ? net.refuses[assetOf(id)] : undefined;
      })();
      if (code !== undefined) throw refuse(code, node);
      if (net.down) throw new Error("Transaction was not accepted");
      cursor = reported;
      received.set(id, has);
      if (has >= 100n) {
        net.settled.push(id);
        const released = nativeToScVal(
          { fee: 0n, net: has, payout: new Address(PAYOUT) },
          { type: { fee: ["symbol", "i128"], net: ["symbol", "i128"], payout: ["symbol", "address"] } },
        );
        own.push(emit("invoice_paid", id, net.tip, net.settled.length, released));
      }
      return { hash: "cd".repeat(32), ledger: net.tip, returnValue: nativeToScVal([statusOf(id)]) };
    },
  };

  const vault = new Vault(chain as unknown as Chain, vaultId);
  let next = follow(vault, key, 0, inTurn);
  return {
    net,
    chain,
    /** One pass, which goes on from what the last one read. */
    pass: () => next(),
    /** The service was started again: the next pass has nothing but the vault. */
    restart: () => {
      next = follow(vault, key, 0, inTurn);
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

const said = (report: ReconcileReport) => [
  ...report.outcomes.map((one) => `${one.transfer.muxId}: ${one.kind === "settled" ? "settled" : one.reason}`),
  ...(report.stopped === null ? [] : [report.stopped.transfer === null ? "ledgers left out" : `${report.stopped.transfer.muxId}: waiting`]),
];

/** What a pass that ended early gives as the reason. */
const why = (report: ReconcileReport) => (report.stopped === null ? "" : errorText(report.stopped.error));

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
      const report = await long.pass();
      assert.deepEqual(said(report), ["1: waiting"]);
      assert.match(why(report), new RegExp(`${node}.*${first}`));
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

/** Invoice 1 is billed in USDC and invoice 2 in XLM. Both are paid, in that order. */
const twoAssets = (payments: Parameters<typeof severalNodes>[1] = []) =>
  severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: 1098, muxId: 1n, token: USDC }, { ledger: 1100, muxId: 2n }, ...payments], { assets: { 1: USDC } });

// Found on 2026-12-22 (PAYMENT-01): the payout account had no trustline for
// USDC. That was logged as the vault's refusal, the XLM payment after it moved
// the cursor, and the USDC invoice could never be paid any more.
test("a payment the token will not pay out waits for the account to be put right, and nothing later passes it", async (t) => {
  const waits = noWaiting(t);
  // The codes the Stellar Asset Contract gives, all the ones the vault gives too, and one of another token's.
  for (const code of [13, 10, 11, 14, 6, 2, 4, 5, 7, 8, 12, 101]) {
    for (const restarted of [false, true]) {
      const { net, pass, restart } = twoAssets();
      net.refuses[USDC] = code;
      for (let n = 0; n < 3; n++) {
        const report = await pass();
        assert.deepEqual([said(report), net.settled], [["1: waiting"], []], `token error #${code}`);
        const error = report.stopped?.error;
        assert.ok(error instanceof PayoutRefused);
        assert.deepEqual([error.invoiceId, error.code, report.stopped?.invoiceId], [1n, code, 1n]);
        if (restarted) restart();
      }
      delete net.refuses[USDC];
      assert.deepEqual(said(await pass()), ["1: settled", "2: settled"]);
      assert.deepEqual(said(await pass()), []);
    }
  }
  assert.deepEqual(waits, [], "every node was up to date: there was nothing to ask twice");
});

test("a node that has not seen the money come in does not make a payment that waits look like one without money", async (t) => {
  const waits = noWaiting(t);
  const { net, pass } = twoAssets();
  // The number is the one the vault has for money that is not there.
  net.refuses[USDC] = 8;
  net.behind.unallocated = [1097, 1096];
  assert.deepEqual([said(await pass()), waits.splice(0)], [["1: waiting"], [1500]]);
  net.behind.unallocated = Array.from({ length: 6 }, () => 1097);
  const report = await pass();
  assert.deepEqual([said(report), net.settled], [["1: waiting"], []]);
  assert.match(why(report), /1097.*1098/, "nobody could say, so the next pass asks again");
  delete net.refuses[USDC];
  assert.deepEqual(said(await pass()), ["1: settled", "2: settled"]);
});

test("a part payment in the same asset, which the token would not stop, does not pass one that waits either", async () => {
  const { net, pass } = severalNodes(
    { 1: 1000, 2: 1000 },
    [{ ledger: 1098, muxId: 1n, token: USDC }, { ledger: 1100, muxId: 2n, token: USDC, amount: 40n }],
    { assets: { 1: USDC, 2: USDC } },
  );
  net.refuses[USDC] = 13;
  assert.deepEqual(said(await pass()), ["1: waiting"]);
  delete net.refuses[USDC];
  assert.deepEqual(said(await pass()), ["1: settled", "2: settled"]);
  assert.deepEqual(net.settled, [1n], "the second is paid in part only");
});

test("what a pass did before a payment that waits is in its report", async () => {
  const { net, pass } = severalNodes(
    { 1: 1000, 2: 1000, 3: 1000 },
    [{ ledger: 1090, muxId: 3n }, { ledger: 1091, muxId: 99n }, { ledger: 1098, muxId: 1n, token: USDC }, { ledger: 1100, muxId: 2n }],
    { assets: { 1: USDC } },
  );
  net.refuses[USDC] = 13;
  assert.deepEqual(said(await pass()), ["3: settled", "99: unknown invoice", "1: waiting"]);
});

test("a payment stops waiting when the owner cancels its invoice, or the invoice expires", async () => {
  const cancelled = twoAssets();
  cancelled.net.refuses[USDC] = 13;
  assert.deepEqual(said(await cancelled.pass()), ["1: waiting"]);
  cancelled.net.cancelled.push(1n);
  assert.deepEqual(said(await cancelled.pass()), ["1: invoice closed", "2: settled"]);

  const expired = twoAssets();
  expired.net.refuses[USDC] = 13;
  expired.net.expires["1"] = NOW + 60;
  assert.deepEqual(said(await expired.pass()), ["1: waiting"]);
  expired.net.now = NOW + 61;
  assert.deepEqual(said(await expired.pass()), ["1: invoice expired", "2: settled"]);
});

test("what the vault itself refuses holds nothing up, also when that only just came to be so", async () => {
  // Closed, or expired, after the pass had read the invoice and before it settled.
  for (const [reason, change] of [
    ["NotPayable", (net) => net.cancelled.push(1n)],
    ["Expired", (net) => (net.now = NOW + 6)],
  ] as [string, (net: ReturnType<typeof severalNodes>["net"]) => void][]) {
    const { net, pass } = severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: 1098, muxId: 1n }, { ledger: 1100, muxId: 2n }]);
    net.expires["1"] = NOW + 5;
    net.meanwhile = () => {
      change(net);
      net.meanwhile = () => {};
    };
    assert.deepEqual(said(await pass()), [`1: refused by vault: ${reason}`, "2: settled"]);
  }
  // A transfer of nothing, which anyone can send.
  const nothing = severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: 1098, muxId: 1n, amount: 0n }, { ledger: 1100, muxId: 2n }]);
  assert.deepEqual(said(await nothing.pass()), ["1: nothing sent", "2: settled"]);
});

test("a payment that waits is said with its invoice, the accounts and the token's reason, as far as the token is known", async () => {
  const { net, pass } = twoAssets();
  net.refuses[USDC] = 13;
  const report = await pass();
  assert.match(why(report), /^invoice 1 cannot be paid out/);
  assert.match(why(report), new RegExp(`${PAYOUT}.*${FEE}.*token error #13: it has no trustline for the asset`));
  assert.match(reconcileLines(report).at(-1) ?? "", /^ {2}waiting {2}0\.00001 at \d+-0: invoice 1 cannot be paid out/);
  assert.ok(!reconcileLines(report).includes("No new transfers."));

  // Another token's numbers mean something else.
  const other = severalNodes({ 1: 1000 }, [{ ledger: 1098, muxId: 1n, token: OTHER_TOKEN }], { assets: { 1: OTHER_TOKEN } });
  other.net.refuses[OTHER_TOKEN] = 13;
  assert.match(why(await other.pass()), /\(token error #13\)/);
});

// Found on 2026-12-22 (PAYMENT-02): two questions for every transfer, on every
// pass, for as long as the RPC served it.
test("a flood of transfers costs a pass a few questions, not some for each of them", async () => {
  const flood = Array.from({ length: 1200 }, (_, index) => ({
    ledger: 1050 + Math.floor(index / 30),
    index: index % 30,
    // To numbers no invoice has, and to one that is there: in a token of their own, or nothing in the right one.
    ...[{ muxId: BigInt(100 + index) }, { muxId: 1n, token: OTHER_TOKEN }, { muxId: 1n, amount: 0n }][index % 3],
  })) as { ledger: number; index: number; muxId: bigint }[];
  const { net, pass } = severalNodes({ 1: 1000 }, [...flood, { ledger: 1099, muxId: 1n }]);
  const first = await pass();
  assert.deepEqual([first.outcomes.length, net.settled], [1201, [1n]]);
  assert.deepEqual(net.asked, { config: 1, cursor: 1, next_invoice_id: 1, get_invoice: 1, now: 1 });

  // None of them is looked at again. Until 2026-12-24 the 400 to numbers no invoice had were, in every pass, because
  // the number could still be given out. It can, and a transfer from before that is no payment (below).
  const idle = severalNodes({ 1: 1000 }, flood);
  assert.equal((await idle.pass()).outcomes.length, 1200);
  const again = await idle.pass();
  assert.deepEqual([again.outcomes, again.carry?.transfers], [[], []]);
  assert.deepEqual(idle.net.asked, { config: 2, cursor: 2, next_invoice_id: 1, get_invoice: 1, now: 1 });
});

// Found on 2026-12-24 (SC-03). Until then this test held the opposite: a
// transfer to a number that was given out only later was settled then. But the
// dashboard shows such a transfer as one that names no invoice, and the owner
// sends it back. Its sender then ordered, got the number, and the next
// customer's money paid the order. Nobody can have been given the address of
// an invoice that is not there yet, so nothing honest is lost.
test("a transfer from before its invoice was opened is never settled, whether a pass sees it before or only afterwards", async () => {
  const network = () => severalNodes({ 1: 1000, 2: 1105, 3: 1106 }, [{ ledger: 1100, muxId: 2n }, { ledger: 1110, muxId: 3n }, { ledger: 1120, muxId: 2n }]);
  // Seen while the number was free, and gone from the list of what waits by the time it is not.
  const seen = network();
  assert.deepEqual(said(await seen.pass()), ["2: unknown invoice"]);
  // Seen only once there is such an invoice: by a service that was down, or was started again.
  const late = network();
  late.net.tip = 1108;
  assert.deepEqual(said(await late.pass()), ["2: sent before the invoice"]);
  late.restart();
  assert.deepEqual(said(await late.pass()), ["2: sent before the invoice"]);

  for (const { net, pass } of [seen, late]) {
    // The owner has sent it back. What another customer pays is that customer's.
    net.withdrawn = 100n;
    net.tip = 1110;
    assert.deepEqual(said(await pass()), ["3: settled"]);
    // The invoice itself is as good as any other: a payment of it counts.
    net.tip = 1120;
    assert.deepEqual(said(await pass()), ["2: settled"]);
  }
});

test("a node that has not seen the invoice being opened is not believed about when that was", async (t) => {
  const waits = noWaiting(t);
  // The vault's numbers come from a node that has the invoice, and the vault's events from one that has not.
  const early = severalNodes({ 1: 1000, 2: 1100 }, [{ ledger: 1098, muxId: 2n }]);
  const whole = early.chain.server.getEvents;
  let answers = 0;
  early.chain.server.getEvents = async (ask) => {
    if (ask.filters[0]?.contractIds === undefined || ++answers > 7) return whole(ask);
    const page = await whole(ask);
    return { ...page, events: page.events.filter((one) => one.ledger < 1100), latestLedger: 1099 };
  };
  const report = await early.pass();
  assert.deepEqual([said(report), early.net.settled, waits.splice(0)], [["2: waiting"], [], [1500, 1500, 1500, 1500]]);
  assert.match(why(report), /1099.*1100/);
  // One more such answer is left for this pass, and then it knows.
  assert.deepEqual(said(await early.pass()), ["2: sent before the invoice"]);
});

/**
 * The service itself, over the networks of the vaults it watches and with a
 * shop's server for the webhooks of the first one, or of the first `hooked`.
 * Its clock is this test's.
 */
async function runningService(t: TestContext, networks: Record<string, ReturnType<typeof severalNodes>>, key: Keypair, passTakes = 0, hooked = 1) {
  const dir = mkdtempSync(join(tmpdir(), "waybill-service-"));
  const ids = Object.keys(networks);
  /** `meanwhile` runs before each answer: a shop is as slow as that. `asked` are the events that reached it, `told` the ones it answered. */
  const shop = { answers: 204, told: [] as string[], asked: [] as string[], meanwhile: async () => {} };
  /** Every pass that began: over which vault, and when. */
  const turns: { id: string; at: number }[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { vault, invoice } = JSON.parse(body) as { vault: string; invoice: string };
    shop.asked.push(`${ids.indexOf(vault)} ${invoice}`);
    await shop.meanwhile();
    shop.told.push(`${invoice}: ${shop.answers}`);
    response.writeHead(shop.answers, { Connection: "close" }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  const hook = { url, secret: "ab".repeat(32), after: `${1000n << 32n}-0` };
  writeFileSync(join(dir, "service.json"), JSON.stringify({ secret: key.secret(), vaults: ids, webhooks: Object.fromEntries(ids.slice(0, hooked).map((id) => [id, hook])) }));

  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  // Every wait ends almost at once: what the service has to wait for is the clock above.
  t.mock.method(globalThis, "setTimeout", ((run: () => void, _ms?: number, ...rest: unknown[]) =>
    (wait(run, 1, ...rest) as unknown as NodeJS.Timeout).unref()) as unknown as typeof setTimeout);

  const of = (id: string) => (networks[id] as ReturnType<typeof severalNodes>).chain;
  const asked = (ask: { filters: { contractIds?: string[]; topics?: string[][] }[] }): string => {
    const [filter] = ask.filters;
    return filter?.contractIds?.[0] ?? Address.fromScVal(xdr.ScVal.fromXDR(filter?.topics?.[0]?.[2] as string, "base64")).toString();
  };
  const chain = {
    networkPassphrase: Networks.TESTNET,
    rpcUrl: "none",
    now: async () => NOW,
    trustline: async () => ({ balance: 0n, limit: 1n }),
    read: async (id: string, method: string, ...args: xdr.ScVal[]) => {
      if (method === "config") {
        turns.push({ id, at: clock });
        clock += passTakes;
        // A real answer takes a while. Without that the workers would leave no time for anything else here.
        await new Promise((resolve) => setImmediate(resolve));
      }
      return of(id).read(id, method, ...args);
    },
    readAt: async (id: string, method: string, ...args: xdr.ScVal[]) => of(id).readAt(id, method, ...args),
    invoke: async (by: Keypair, id: string, method: string, ...args: xdr.ScVal[]) => of(id).invoke(by, id, method, ...args),
    server: {
      getHealth: async () => ({ oldestLedger: 1, latestLedger: Math.max(...ids.map((id) => (networks[id] as ReturnType<typeof severalNodes>).net.tip)) }),
      getEvents: async (ask: Parameters<typeof asked>[0] & Parameters<ReturnType<typeof severalNodes>["chain"]["server"]["getEvents"]>[0]) =>
        of(asked(ask)).server.getEvents(ask),
    },
  } as unknown as Chain;
  const lines: string[] = [];
  const service = await startService({ port: 0, stateDir: dir, chain, allowLocalWebhooks: true, log: (line) => lines.push(line) });
  t.after(() => {
    service.stop();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { port } = service.server.address() as AddressInfo;
  const ask = async (path: string): Promise<unknown> => (await fetch(`http://127.0.0.1:${port}/api/vaults/${path}`, { headers: { Connection: "close" } })).json();
  const status = async (id: string) =>
    (await ask(id)) as { watched: boolean; lastPassAt: number | null; lastError: string | null; waiting: Record<string, string | number> | null };
  return {
    shop,
    lines,
    turns,
    status,
    webhook: async (id: string) => (await ask(`${id}/webhook`)) as { failing: boolean; attempts: number },
    /** The machine's clock is put right. */
    setClock: (by: number) => {
      clock += by;
    },
    /** Moves the clock on, a second at a time, until `done` or for too long. Says how many it took. */
    until: async (what: string, done: () => boolean | Promise<boolean>): Promise<number> => {
      for (let n = 0; n < 2000; n++) {
        if (await done()) return n;
        clock += 1000;
        await new Promise((resolve) => wait(resolve, 1));
      }
      assert.fail(`never came: ${what}`);
    },
  };
}

test("while one payment waits, the service says which, and still tells the shop about the paid ones", async (t) => {
  const key = Keypair.random();
  const network = severalNodes(
    { 1: 1000, 2: 1000, 3: 1000 },
    // The one to a number no invoice has is looked at again in every pass, before the one that waits.
    [{ ledger: 1090, muxId: 3n }, { ledger: 1095, muxId: 99n }, { ledger: 1098, muxId: 1n, token: USDC }, { ledger: 1100, muxId: 2n }],
    { assets: { 1: USDC }, key },
  );
  network.net.refuses[USDC] = 13;
  const { shop, lines, status, until } = await runningService(t, { [VAULT]: network }, key);
  shop.answers = 503;
  await until("a try at the shop, which is down", () => shop.told.length > 0);
  const held = await status(VAULT);
  assert.deepEqual({ ...held.waiting, since: "" }, { invoice: "1", transfer: `${1098n << 32n}-0`, code: 13, since: "" });
  assert.match(held.lastError ?? "", /^invoice 1 cannot be paid out/);
  assert.equal(held.lastPassAt, null, "no pass got to the end");

  // The shop comes back while the payment still waits.
  shop.answers = 204;
  await until("the shop is told", () => shop.told.includes("3: 204"));
  assert.deepEqual(network.net.settled, [3n]);
  assert.deepEqual((await status(VAULT)).waiting, held.waiting, "since when has not moved");

  // Trouble on the network in the meantime does not make the service forget what waits.
  network.net.mute = true;
  await until("a pass without an answer", async () => /socket hang up/.test((await status(VAULT)).lastError ?? ""));
  assert.deepEqual((await status(VAULT)).waiting, held.waiting);
  network.net.mute = false;
  await until("the reason again", async () => (await status(VAULT)).lastError === held.lastError);

  // Once it is settled it does not wait any more, also when the pass gets no answer about the next one.
  delete network.net.refuses[USDC];
  network.net.meanwhile = () => {
    network.net.mute = true;
    network.net.meanwhile = () => {};
  };
  await until("the payment that waited", () => network.net.settled.length === 2);
  await until("the trouble after it", async () => /socket hang up/.test((await status(VAULT)).lastError ?? ""));
  assert.equal((await status(VAULT)).waiting, null);
  network.net.mute = false;
  await until("both are paid", () => network.net.settled.length === 3);
  const seconds = await until("the shop knows", () => shop.told.at(-1) === "2: 204");
  assert.ok(seconds < 30, `told ${seconds} seconds after the payment, as if nothing had been paid just now`);
  assert.deepEqual(network.net.settled, [3n, 1n, 2n]);
  assert.deepEqual(shop.told.filter((one) => one.endsWith("204")), ["3: 204", "1: 204", "2: 204"]);
  const over = await status(VAULT);
  assert.deepEqual([over.waiting, over.lastError, typeof over.lastPassAt], [null, null, "number"]);

  // Said once for as long as it lasts, however many passes there were; and again after the network's trouble.
  assert.equal(lines.filter((line) => line.includes("waiting: invoice 1 cannot be paid out")).length, 2);
  assert.equal(lines.filter((line) => line.includes("settled")).length, 3, lines.join("\n"));
});

test("a payment is said to wait until a pass has got past it, also one that ends because there is more to read", () => {
  const waited = { invoice: "1", transfer: `${1100n << 32n}-0`, code: 13, since: "2026-12-24T00:00:00.000Z" };
  const ended = (error: Error, one: Transfer | null) => waitingAfter(waited, { transfer: one, invoiceId: null, error });
  assert.equal(ended(new Error("socket hang up"), null), waited);
  assert.equal(ended(new Error("socket hang up"), transfer({ position: at(1100) })), waited);
  assert.equal(ended(new MoreToSettle(), transfer({ position: at(1101) })), null);
  assert.equal(ended(new MoreToSettle(), null), null);
  assert.equal(waitingAfter(waited, null), null);
});

test("while the network says nothing about a payment, the shop's webhook is left alone and not counted as failing more", async (t) => {
  const key = Keypair.random();
  const network = severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: 1090, muxId: 1n }, { ledger: 1110, muxId: 2n }], { key });
  const { shop, status, webhook, until, setClock } = await runningService(t, { [VAULT]: network }, key);
  shop.answers = 503;
  await until("a try at the shop, which is down", () => shop.told.length > 0);
  await until("the count of it", async () => (await webhook(VAULT)).attempts > 0);
  network.net.mute = true;
  network.net.tip = 1110;
  await until("a pass without an answer", async () => /socket hang up/.test((await status(VAULT)).lastError ?? ""));
  const { attempts } = await webhook(VAULT);
  for (let n = 0; n < 5; n++) {
    setClock(10 * 60_000);
    await until("a few more passes", () => true);
  }
  assert.equal((await webhook(VAULT)).attempts, attempts);
  shop.answers = 204;
  network.net.mute = false;
  const seconds = await until("the shop is told of both", () => shop.told.filter((one) => one.endsWith("204")).length === 2);
  assert.ok(seconds < 30, `told after ${seconds} seconds`);
});

// Until 2026-12-24 this one held that the log has such a transfer twice, once
// left alone and once settled: that was the way to be paid with the next
// customer's money (SC-03).
test("a running service leaves a transfer alone for good, says so once, and settles the next customer's payment as that customer's", async (t) => {
  const key = Keypair.random();
  const network = severalNodes({ 1: 1000, 2: 1105 }, [{ ledger: 1100, muxId: 2n }, { ledger: 1110, muxId: 1n }], { key });
  const { lines, status, until } = await runningService(t, { [VAULT]: network }, key);
  await until("a pass over it", async () => (await status(VAULT)).lastPassAt !== null);
  // Sent back, and then its sender orders and gets that number.
  network.net.withdrawn = 100n;
  network.net.tip = 1110;
  await until("the customer's payment", () => network.net.settled.length > 0);
  await until("the end of that pass", () => lines.some((line) => line.includes("settled")));
  await until("a few more passes", () => true);
  assert.deepEqual(network.net.settled, [1n]);
  const log = lines.join("\n");
  assert.deepEqual([log.match(/skipped .*/g), log.match(/→ invoice .* is \w+/g)], [["skipped  0.00001 at 4724464025600-0: unknown invoice"], ["→ invoice 1 is Paid"]]);
});

// Found on 2026-12-22 (PAYMENT-02): the round waited for its slowest pass, so
// a flood of transfers into one vault held up the payments of every other.
test("a vault whose pass does not come to an end keeps no other vault waiting", async (t) => {
  const key = Keypair.random();
  const stuck = severalNodes({ 1: 1000 }, [], { key });
  const never = () => new Promise<never>(() => {});
  Object.assign(stuck.chain, { read: never, readAt: never });
  const other = "CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU";
  const network = severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: 1100, muxId: 1n }, { ledger: 1110, muxId: 2n }], { key, id: other });
  const { status, until } = await runningService(t, { [VAULT]: stuck, [other]: network }, key);
  await until("the first payment", () => network.net.settled.length === 1);
  network.net.tip = 1110;
  await until("the next one, in a later pass", () => network.net.settled.length === 2);
  assert.equal((await status(VAULT)).lastPassAt, null);
});

// Found on 2026-12-24 (SRV-04): a worker told a vault's shop all that it was owed before it went on, up to five seconds an
// event. Four shops that were slow, or back from an outage with a day of orders to hear of, held all four workers, and no
// payment to any vault was settled meanwhile. A server that let a delivery hang stopped the service for good (SRV-01).
test("shops that take long to answer keep no payment waiting, their own ones neither, and hear of each paid invoice once and in order", async (t) => {
  const key = Keypair.random();
  const ids = Array.from({ length: 5 }, (_, n) => StrKey.encodeContract(Buffer.alloc(32, n + 1)));
  const two = [{ ledger: 1090, muxId: 1n }, { ledger: 1110, muxId: 2n }];
  const networks = Object.fromEntries(ids.map((id, n) => [id, severalNodes({ 1: 1000, 2: 1000 }, n < 4 ? two : [{ ledger: 1110, muxId: 1n }], { key, id })]));
  const settled = () => ids.map((id) => networks[id]?.net.settled.length);
  const { shop, until } = await runningService(t, networks, key, 0, 4);
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  shop.meanwhile = () => held;
  await until("four shops that were told and do not answer", () => shop.asked.length === 4);
  assert.deepEqual([settled(), shop.told], [[1, 1, 1, 1, 0], []]);

  for (const id of ids) (networks[id] as ReturnType<typeof severalNodes>).net.tip = 1110;
  const seconds = await until("the payments that came meanwhile", () => settled().join() === "2,2,2,2,1");
  assert.ok(seconds <= 10, `settled after ${seconds} seconds`);
  assert.deepEqual([shop.asked.length, shop.told], [4, []], "nobody has answered yet, and no shop is told twice at a time");

  // The payment that came while a shop was being told is told right after, and not with the next minute's round.
  answer();
  const after = await until("the rest", () => shop.told.length === 8);
  assert.ok(after <= 10, `told after ${after} seconds`);
  for (const n of [0, 1, 2, 3]) assert.deepEqual(shop.asked.filter((one) => one.startsWith(`${n} `)), [`${n} 1`, `${n} 2`]);
});

// Found on 2026-12-24 (SC-02): with small payments to four vaults all four workers were busy, for as long as there were any.
// Ten at a time was the first answer to it, and with ten such vaults everybody else still waited for ten minutes (SRV-06).
test("a vault with many payments is served three at a time between the others, and counts as behind until all are settled", async (t) => {
  const key = Keypair.random();
  const ids = Array.from({ length: 5 }, (_, n) => StrKey.encodeContract(Buffer.alloc(32, n + 1)));
  // Five invoices, each paid in as many parts as count.
  const [five, parts] = [{ 1: 1000, 2: 1000, 3: 1000, 4: 1000, 5: 1000 }, Array.from({ length: 50 }, (_, index) => ({ ledger: 1090, muxId: BigInt(1 + Math.floor(index / 10)), index, amount: 10n }))];
  const networks = Object.fromEntries(ids.map((id, n) => [id, severalNodes(five, n < 4 ? parts : [{ ledger: 1090, muxId: 1n }], { key, id })]));
  const settled = (n: number) => networks[ids[n] as string]?.net.settled.length;
  /** Whose settlements went out, one after another: all of them go through one queue. */
  const order: number[] = [];
  for (const [n, id] of ids.entries()) {
    const { chain } = networks[id] as ReturnType<typeof severalNodes>;
    const invoke = chain.invoke;
    chain.invoke = async (...call) => (order.push(n), invoke(...call));
  }
  const { status, until } = await runningService(t, networks, key, 4000);
  let through = 0;
  await until("the one payment of the fifth vault", async () => {
    if ((await status(ids[0] as string)).lastPassAt !== null) through += 1;
    return settled(4) === 1;
  });
  // It came after three or so of each of the others' fifty, and not after them all.
  assert.ok(order.indexOf(4) <= 15, `${order.indexOf(4)} settlements came first`);
  await until("the others", async () => {
    if ((settled(0) as number) < 5 && (await status(ids[0] as string)).lastPassAt !== null) through += 1;
    return [0, 1, 2, 3].every((n) => settled(n) === 5);
  });
  assert.equal(through, 0, "it was said to be through while payments waited");
  await until("a pass that is", async () => (await status(ids[0] as string)).lastPassAt !== null);
});

test("with more vaults than workers the one that has waited longest is next, and none is passed over again at once", async (t) => {
  const key = Keypair.random();
  const never = () => new Promise<never>(() => {});
  const networks: Record<string, ReturnType<typeof severalNodes>> = {};
  const ids = Array.from({ length: 6 }, (_, n) => StrKey.encodeContract(Buffer.alloc(32, n + 1)));
  for (const id of ids) networks[id] = severalNodes({ 1: 1000 }, [], { key, id });
  // Three of the four workers never come back, and a pass takes longer than the pause between two over one vault.
  for (const id of ids.slice(0, 3)) Object.assign((networks[id] as ReturnType<typeof severalNodes>).chain, { read: never, readAt: never });
  const { turns, until } = await runningService(t, networks, key, 4000);
  await until("a dozen passes", () => turns.length >= 12);
  const rest = turns.slice(3, 12).map(({ id }) => ids.indexOf(id));
  assert.deepEqual(rest, [3, 4, 5, 3, 4, 5, 3, 4, 5]);

  const alone = severalNodes({ 1: 1000 }, [], { key });
  const one = await runningService(t, { [VAULT]: alone }, key);
  await one.until("four passes", () => one.turns.length >= 4);
  for (const [n, { at: began }] of one.turns.slice(1).entries()) assert.ok(began - (one.turns[n]?.at ?? 0) >= 3000);

  // Only one that has more to settle is, and only where nobody waits: it is not slower for its share being small.
  const busy = severalNodes({ 1: 1000 }, Array.from({ length: 10 }, (_, index) => ({ ledger: 1090, muxId: 1n, index, amount: 10n })), { key });
  const only = await runningService(t, { [VAULT]: busy }, key);
  await only.until("all ten parts, and a pass more", () => busy.net.settled.length === 1 && only.turns.length >= 5);
  const gaps = only.turns.slice(1).map(({ at: began }, n) => began - (only.turns[n]?.at ?? 0));
  assert.ok(gaps.slice(0, 3).every((ms) => ms < 3000) && (gaps[3] as number) >= 3000, `the passes began ${gaps.slice(0, 4).join(", ")} ms after one another`);
});

test("a clock that is set back does not stop the passes until it has caught up", async (t) => {
  const key = Keypair.random();
  const network = severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: 1100, muxId: 1n }, { ledger: 1110, muxId: 2n }], { key });
  const { until, setClock } = await runningService(t, { [VAULT]: network }, key);
  await until("the first payment", () => network.net.settled.length === 1);
  // The clock stands still, so this pass ends and the next one is not due yet.
  await new Promise((resolve) => wait(resolve, 50));
  setClock(-10 * 60_000);
  network.net.tip = 1110;
  const seconds = await until("the next one", () => network.net.settled.length === 2);
  assert.ok(seconds < 20, `settled after ${seconds} seconds`);
});

// Found on 2026-12-22 (BAYAR-02): the same, one step earlier. The node asked
// for the invoice had not seen it opened, so the payment named no invoice.
test("an invoice that a node behind the payment does not know is asked for again, and nothing later is settled before it", async (t) => {
  noWaiting(t);
  // Asked how many invoices there are, and asked for this one.
  for (const question of ["next_invoice_id", "get_invoice"] as const) {
    const { net, pass } = severalNodes({ 1: 1000, 2: 1097 }, [{ ledger: 1099, muxId: 2n }, { ledger: 1100, muxId: 1n }]);
    net.behind[question] = Array.from({ length: 7 }, () => 1096);
    const report = await pass();
    assert.deepEqual([said(report), net.settled], [["2: waiting"], []]);
    assert.match(why(report), /1096.*1099/);
    // One more such answer is left for this pass.
    assert.deepEqual(said(await pass()), ["2: settled", "1: settled"]);
  }
});

test("a payment to a number no invoice has does not hold up the ones after it", async (t) => {
  const waits = noWaiting(t);
  const { net, pass } = severalNodes({ 1: 1000 }, [{ ledger: 1099, muxId: 77n }, { ledger: 1100, muxId: 1n }]);
  net.behind.next_invoice_id = [1099]; // behind the newest ledger, but it has the payment's own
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
    assert.deepEqual(said(await first.pass()), ["ledgers left out"]);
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
    for (let n = 0; n < 2; n++) assert.deepEqual(said(await later.pass()), ["ledgers left out"], `from a node that holds ${short.join("-")}`);
    assert.deepEqual(said(await later.pass()), ["1: settled", "2: settled"]);
  }
});

test("a node with a short history is not believed for answering often, while others still join on", async () => {
  // Every other answer comes from a node that begins after the ledger the last pass got to.
  const rounds = 45;
  const end = 1100 + rounds * 30;
  const { net, pass } = severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: end - 20, muxId: 1n }, { ledger: end, muxId: 2n }]);
  await pass();
  for (let n = 1; n <= rounds; n++) {
    net.tip += 30;
    net.health = [[net.tip - 15, net.tip]];
    assert.deepEqual(said(await pass()), ["ledgers left out"]);
    assert.deepEqual(said(await pass()), n < rounds ? [] : ["1: settled", "2: settled"]);
  }
});

test("a pass that had to stop hands on what it read, so the next one can go on from a node with a short history", async () => {
  const { net, pass } = severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: 1120, muxId: 1n }, { ledger: 1155, muxId: 2n }]);
  await pass();
  net.tip = 1160;
  net.down = true;
  const report = await pass();
  assert.deepEqual([said(report), why(report)], [["1: waiting"], "Transaction was not accepted"]);
  net.down = false;
  net.health = [[1140, 1160]];
  assert.deepEqual(said(await pass()), ["1: settled", "2: settled"]);
});

test("a vault first read from a node with one ledger to give is not held up after it", async () => {
  const { net, pass } = severalNodes({ 1: 1000 }, [{ ledger: 1101, muxId: 1n }]);
  net.health = [[1090, 1100], [1090, 1101]];
  assert.deepEqual(said(await pass()), []); // nothing is missing, there is only nothing in it yet
  net.tip = 1101;
  assert.deepEqual(said(await pass()), ["1: settled"]);
});

test("ledgers the RPC has really dropped hold a vault up for a while, not for good, and what was read before them is kept", async () => {
  // The first payment cannot be settled while no transaction gets through, so it waits; by now only the carry knows
  // it. (It used to be one whose money the owner had taken out. That one is given up now, and not paid for with the
  // next customer's money.)
  const { net, pass } = severalNodes({ 1: 1000, 2: 1000 }, [{ ledger: 1050, muxId: 1n }, { ledger: 200_000, muxId: 2n }]);
  net.down = true;
  assert.deepEqual(said(await pass()), ["1: waiting"]);
  net.down = false;
  net.tip = 200_010;
  // One more for the last pass: it also reads on in the vault's own events, and those ledgers are gone as well.
  net.health = Array.from({ length: 42 }, () => [79_050, 200_010]);
  for (let n = 0; n < 40; n++) assert.deepEqual(said(await pass()), ["ledgers left out"]);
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
        now: async () => NOW,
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
      unallocatedAt: async () => ({ amount: 0n, ledger: 1100 }),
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

// Until 2026-12-24 the list was cut here to the most the service takes on, and
// this test held it to that. Whoever had registered a vault past the end had
// been told that it is watched, and after the next start it was not, without a
// word. The limit is for new vaults alone: see `service.test.ts`.
test("the state file keeps the key and every real vault id, each once, and it is said what was passed over", () => {
  const said: string[] = [];
  const text = JSON.stringify({ secret: "S-kept", vaults: [VAULT, "not a vault", 7, null, VAULT, XLM] });
  assert.deepEqual(
    parseState(text, (line) => said.push(line)),
    { secret: "S-kept", vaults: [VAULT, XLM], unusedSince: {}, webhooks: {} },
  );
  assert.deepEqual(said, ["3 of the 6 entries on the vault list are no contract ids; they are passed over"]);
  assert.deepEqual(parseState("{}"), { secret: undefined, vaults: [], unusedSince: {}, webhooks: {} });

  const many = Array.from({ length: 1000 }, (_, n) => StrKey.encodeContract(Buffer.alloc(32, `${n}`)));
  assert.deepEqual(parseState(JSON.stringify({ vaults: many })).vaults, [...new Set(many)]);
});

test("since when a vault is unused is kept for the ones on the list, and one without a time that reads counts as used", () => {
  const text = JSON.stringify({ vaults: [VAULT, XLM], unusedSince: { [VAULT]: 1_800_000_000_000, [XLM]: "yesterday", [USDC]: 1 } });
  assert.deepEqual(parseState(text).unusedSince, { [VAULT]: 1_800_000_000_000 });
});

test("a damaged state file is an error, never an empty state", () => {
  // An empty state would make a new key and save it over the old one.
  assert.throws(() => parseState('{"secret": "S-ke'), /not valid JSON/);
  assert.throws(() => parseState("[]"), /not a JSON object/);
  assert.throws(() => parseState('{"secret": 5}'), /"secret" is not text/);
  // Nor would the next save leave anything of a list that did not read.
  assert.throws(() => parseState('{"vaults": {}}'), /"vaults" is not a list/);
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

// Found on 2026-12-23: the limit was on silence, and a server that sent a byte a second kept a worker of the service busy
// for as long as it liked.
test("a delivery ends in time, also at a server that never stops talking and never answers", async (t) => {
  const sockets: Socket[] = [];
  const drip = (first: string, then: string) =>
    new Promise<string>((resolve) => {
      const server = createTcpServer((socket) => {
        sockets.push(socket);
        socket.on("error", () => {}).write(first);
        const timer = setInterval(() => socket.write(then), 5);
        socket.on("close", () => clearInterval(timer));
      }).listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`));
      t.after(() => server.close());
    });
  const real = AbortSignal.timeout.bind(AbortSignal);
  const limits: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    limits.push(ms);
    return real(100);
  });
  await assert.rejects(post(await drip("HTTP/1.1 200 OK\r\nX-Slow: ", "a"), {}, "{}", true), /^Error: No answer in time$/);
  // With its status it has answered. The rest is cut off, and that is no error of anybody's.
  assert.equal(await post(await drip("HTTP/1.1 204 No Content\r\nTransfer-Encoding: chunked\r\n\r\n", "1\r\na\r\n"), {}, "{}", true), 204);
  assert.equal(await post(await drip("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n", "1\r\na\r\n"), {}, "{}", true), 200);
  await new Promise((resolve) => wait(resolve, 200));
  assert.ok(sockets.every((socket) => socket.destroyed), "no connection is left open");
  assert.deepEqual(limits, [5000, 5000, 5000]);
});

// Found on 2026-12-24 (SRV-10): names were looked up on threads that the whole process shares, two at a time and with no
// limit. A few webhooks at names whose server does not answer kept the service from looking up the RPC's.
test("a webhook's name is asked of the name server itself, and refused when any of its addresses is not public or it has none", async (t) => {
  const names: Record<string, { 4?: string[]; 6?: string[] }> = {
    "both.example": { 4: ["93.184.216.34"], 6: ["2606:2800:220:1::1", "fd00::1"] },
    "local.example": { 4: ["10.0.0.7", "93.184.216.34"] },
    "nowhere.example": {},
  };
  const asked: string[] = [];
  for (const family of [4, 6] as const) {
    t.mock.method(Resolver.prototype, `resolve${family}`, (name: string, done: (error: Error | null, found: string[]) => void) => {
      asked.push(`${name} ${family}`);
      const found = names[name]?.[family];
      setImmediate(() => (found === undefined ? done(new Error("no such address"), []) : done(null, found)));
    });
  }
  for (const name of Object.keys(names)) {
    await assert.rejects(post(`https://${name}/hook`, {}, "{}", false), { message: `${name} is not reachable from the internet` });
  }
  assert.deepEqual(asked.sort(), Object.keys(names).flatMap((name) => [`${name} 4`, `${name} 6`]).sort());
});

// Found on 2026-12-24: Node ends such a request with neither an answer nor an error. The delivery had no end, and neither had
// the worker of the service that waited for it.
test("a shop's server that answers with another protocol has not taken the event, and the delivery ends", async (t) => {
  const server = createTcpServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  const ended = post(url, {}, "{}", true).then((status) => `answered with ${status}`, errorText);
  const later = new Promise<string>((resolve) => wait(resolve, 2000, "still waiting after two seconds"));
  assert.equal(await Promise.race([ended, later]), "The connection ended without an answer");
});

test("the state file keeps a webhook only for a watched vault, and only when it is whole", () => {
  const hook = { url: "https://shop.example/hooks", secret: "s", after: "515396075520-1" };
  const text = JSON.stringify({
    vaults: [VAULT],
    webhooks: { [VAULT]: hook, [XLM]: hook, broken: { url: 1 } },
  });
  assert.deepEqual(parseState(text).webhooks, { [VAULT]: hook });
  const said: string[] = [];
  const broken = JSON.stringify({ vaults: [VAULT], webhooks: { [VAULT]: { ...hook, after: "soon" } } });
  assert.deepEqual(parseState(broken, (line) => said.push(line)).webhooks, {});
  assert.deepEqual(said, [`the webhook of ${VAULT} cannot be read; it is passed over, and its owner has to set it anew`]);
  assert.deepEqual(parseState("{}").webhooks, {});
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

// Beside SRV-05: the log remembered every transfer it had ever named, and anyone can send a vault as many as they like.
test("what the log has said is remembered so far back and no further", () => {
  const said = new SaidBefore(3);
  assert.deepEqual(["a", "b", "a", "c", "b"].map((one) => said.isNew(one)), [true, true, false, true, false]);
  assert.equal(said.isNew("d"), true);
  assert.deepEqual(["b", "c", "d", "a"].map((one) => said.isNew(one)), [false, false, false, true], "the first one is forgotten, and only that");
});

test("a request with a one-time value goes on once, also when two of them were found good at the same moment", () => {
  const nonces = new Nonces(1000);
  const nonce = nonces.issue(VAULT);
  assert.deepEqual([nonces.valid(nonce, VAULT), nonces.valid(nonce, VAULT)], [true, true]);
  assert.deepEqual([nonces.spend(nonce), nonces.spend(nonce)], [true, false]);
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
