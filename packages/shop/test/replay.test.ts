// Stage 3G: one real testnet payment, read from a recording, replayed
// through the lab's outages (G01 to G05).
//
// The payment is the demo shop's first order on release v0.1.0 (invoice 1
// of vault CAI7…ODFNM5), as the service's recording of that vault held it on
// 21 December 2026: a copy is kept in `history/replay/`, named by its digest
// below. The shop, the sender, the door that answers 503 and the clock are
// this machine's, as in every scenario of the lab. Nothing here reaches a
// network, a wallet or a ledger.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Address, Asset, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";

import { parseTransfer, rawOf } from "../../sdk/src/index.ts";
import { recordRecordedTrace, runRecordedScenario } from "../src/lab.ts";
import { parseProofs, type OrderProof } from "../src/proof.ts";
import { checkRecordedPayment, RecordedLedger, RecordingRefused, type CheckedPayment } from "../src/recorded.ts";
import { parseTrace, RECORDED_TRACE_SCHEMA, TESTNET, TRACE_SCHEMA, type Delivery, type Scenario } from "../src/trace.ts";

const VAULT = "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5";
/** An example vault (`docs/status.md`): it has an invoice 1 of its own, and a published proof of it (in XLM). */
const OTHER_VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
/** Another example vault, with no published proof. */
const THIRD_VAULT = "CAZWVZDLQV5N4TM4EATMSUY4BNBALJE7QWTN6UDSHJF35WOJ2ZKS4DQK";
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const FILE = `history/replay/${VAULT}.json`;
/** The digest the v4 evidence package names for its copy of the vault's public history. */
const DIGEST = "ffb65d911aa0f1756cef6c389591c3645f74434a0f4bd5ca26345e502eb13cfa";
const SHIPPED = "web/lib/recovery-testnet.json";
const PROOF = "occ6d7d8d9a61b9d7333b169c";
const EXPECTED = { network: TESTNET, vault: VAULT, invoice: 1n };

const published = (): OrderProof[] => parseProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8"))).proofs;
const recording = (): any => JSON.parse(readFileSync(FILE, "utf8"));
const check = (raw: unknown, expected = EXPECTED, proofs = published()): CheckedPayment => checkRecordedPayment(JSON.stringify(raw), expected, proofs);
const checked = (): CheckedPayment => checkRecordedPayment(readFileSync(FILE), EXPECTED, published());
const shipped = (): any => JSON.parse(readFileSync(SHIPPED, "utf8"));

/** Nothing but this machine may be asked while `run` goes: any other address fails it. */
async function offline<T>(run: () => Promise<T>): Promise<T> {
  const plain = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (new URL(url).hostname !== "127.0.0.1") throw new Error(`the replay asked ${url}`);
    return plain(input, init);
  };
  try {
    return await run();
  } finally {
    globalThis.fetch = plain;
  }
}

const sym = (name: string) => xdr.ScVal.scvSymbol(name).toXDR("base64");
const u64 = (value: bigint) => nativeToScVal(value, { type: "u64" }).toXDR("base64");
const address = (id: string) => new Address(id).toScVal().toXDR("base64");
const transferValue = (amount: bigint, mux: bigint) =>
  nativeToScVal({ amount, to_muxed_id: mux }, { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } }).toXDR("base64");
const PAYOUT = "GAAX44XLGXNSTZQYT5EOGQD65ZVUV233JZUET4DRDJ5I3A5VSZA536SP";
const paidValue = (net: bigint, fee: bigint, payout = PAYOUT) =>
  nativeToScVal({ fee, net, payout: new Address(payout) }, { type: { fee: ["symbol", "i128"], net: ["symbol", "i128"], payout: ["symbol", "address"] } }).toXDR("base64");
const settledValue = (amount: bigint, held: bigint, toid: bigint, event = 0) =>
  nativeToScVal({ amount, event, held, toid }, { type: { amount: ["symbol", "i128"], event: ["symbol", "u32"], held: ["symbol", "i128"], toid: ["symbol", "u64"] } }).toXDR("base64");
const createdValue = (amount: bigint, asset: string) =>
  nativeToScVal(
    { amount, asset: new Address(asset), expires_at: 1797827486n, meta_hash: Buffer.alloc(32, 7) },
    { type: { amount: ["symbol", "i128"], asset: ["symbol", "address"], expires_at: ["symbol", "u64"], meta_hash: ["symbol", "bytes"] } },
  ).toXDR("base64");
/** An RPC event id in ledger `ledger`: its operation's place there, and its index. */
const idAt = (ledger: number, operation = 0n, index = 0) => `${((BigInt(ledger) << 32n) + operation).toString().padStart(19, "0")}-${String(index).padStart(10, "0")}`;
const XLM = Asset.native().contractId(TESTNET);
const PUBLIC = "Public Global Stellar Network ; September 2015";

/* ---------------------------------------------------------------- G05 */

test("G05 the recording is the copy its digest names, and shows one testnet payment from the transfer to the settlement", () => {
  assert.equal(createHash("sha256").update(readFileSync(FILE)).digest("hex"), DIGEST);
  const payment = checked();
  assert.equal(payment.sha256, DIGEST);
  assert.deepEqual(payment.facts, {
    kind: "recorded-testnet",
    network: "Test SDF Network ; September 2015",
    vault: VAULT,
    invoice: "1",
    asset: USDC,
    currency: "USDC",
    recording: { sha256: DIGEST, ranges: [[6360047, 6361081]], recordedAt: "2026-12-21T04:57:44.426Z" },
    opened: { tx: "68828bc4ffa3c2a0a0e662b0b212316a67c0231ab725ff8b2ac76662a946f6b4", ledger: 6360047, at: "2026-12-21T03:31:31Z", event: "0027316193866063872-0000000000", asked: "20000000" },
    payments: [
      { tx: "7be4cff2630aea450ec0462f8aba945956b294990e93da013bf11687c45edf61", ledger: 6360051, at: "2026-12-21T03:31:51Z", event: "0027316211045949440-0000000000", amount: "20000000", muxId: "1" },
    ],
    settlement: {
      tx: "2142fdc2c621fb007a1c1c1a03d3e9c84a9545885df2f0c2b96c44a756c294ee",
      ledger: 6360053,
      at: "2026-12-21T03:32:01Z",
      settled: ["0027316219635859456-0000000000"],
      paid: "0027316219635859456-0000000003",
      net: "19900000",
      fee: "100000",
    },
    proof: PROOF,
  });
  // The settlement points at the transfer by its place on the ledger; the transfer went to the vault's muxed address for invoice 1.
  const [counted] = payment.counted;
  assert.ok(counted !== undefined);
  assert.deepEqual(counted.transfer.position, { toid: 27316211045949440n, event: 0 });
  assert.deepEqual((counted.settled.data as { toid: bigint; event: number }).toid, counted.transfer.position.toid);
  assert.equal(counted.transfer.to, VAULT);
  assert.equal(counted.transfer.token, USDC);
  assert.equal(counted.transfer.muxId, 1n);
  // The paid event is the one the published proof's shop acknowledged: the proof's merchant record is compared, never used.
  const proof = published().find((one) => one.id === PROOF);
  assert.ok(proof?.merchant?.event);
  assert.equal(proof.merchant.event.id, payment.paid.id);
  assert.equal(proof.merchant.event.tx, payment.paid.txHash);
  assert.equal(proof.merchant.event.ledger, payment.paid.ledger);
  assert.equal(proof.merchant.event.net, payment.facts.settlement.net);
  assert.equal(proof.merchant.event.fee, payment.facts.settlement.fee);
});

test("G05 a recording is a copy: the check holds it against itself and the proof's paid event, so a changed transfer hash passes, and only the digest tells", () => {
  // Review finding F-01. Nothing in a copy, and nothing in the published proof, says where the transfer's and the
  // opening's transaction hashes came from: the proof holds the paid event alone.
  const changed = recording();
  changed.transfers[0].txHash = "a".repeat(64);
  changed.own[1].txHash = "b".repeat(64);
  const payment = check(changed);
  assert.equal(payment.facts.payments[0]?.tx, "a".repeat(64));
  assert.equal(payment.facts.opened.tx, "b".repeat(64));
  assert.equal(payment.facts.proof, PROOF, "and it is still linked to the proof, whose paid event it does hold");
  // What tells the true copy from this one is its digest, which the test above pins, and with it the trace the site ships.
  assert.notEqual(payment.sha256, DIGEST);
  assert.notDeepEqual(payment.facts, shipped().source);
  assert.deepEqual(checked().facts, shipped().source);
  // The settlement's hash, which the proof does hold, cannot be changed so.
  const settled = recording();
  settled.own[2].txHash = settled.own[3].txHash = "c".repeat(64);
  assert.throws(() => check(settled), /names another paid event/);
});

/* ---------------------------------------------------------------- G01: the recording */

test("G01 a recording that does not show this payment whole is refused, each with its reason", () => {
  const base = recording();
  const cases: [string, (raw: any) => void, RegExp, typeof EXPECTED?][] = [
    ["another network", (raw) => (raw.networkPassphrase = "Public Global Stellar Network ; September 2015"), /another network/],
    ["the expected vault is another", () => undefined, /another vault/, { ...EXPECTED, vault: OTHER_VAULT }],
    ["truncated", (raw) => (raw.truncated = true), /stopped growing/],
    ["an event twice", (raw) => raw.own.push(raw.own[2]), /one event twice/],
    ["a transfer twice", (raw) => raw.transfers.push(structuredClone(raw.transfers[0])), /one event twice/],
    ["an event id spelled another way, for the same place", (raw) => raw.transfers.push({ ...raw.transfers[0], id: "27316211045949440-0", txHash: "e".repeat(64) }), /not written as the RPC writes one/],
    ["no word on whether it was cut short", (raw) => delete raw.truncated, /does not say whether it was cut short/],
    ["a truncation flag that is not yes or no", (raw) => (raw.truncated = "true"), /does not say whether it was cut short/],
    ["an event of the vault's that another contract emitted", (raw) => (raw.own[3].contractId = OTHER_VAULT), /another contract emitted/],
    ["the invoice opened twice", (raw) => raw.own.push({ ...raw.own[1], id: idAt(6360048), ledger: 6360048, ledgerClosedAt: "2026-12-21T03:31:36Z", txHash: "d".repeat(64) }), /2 openings of invoice 1/],
    ["two paid events", (raw) => raw.own.push({ ...raw.own[3], id: "0027316219635859456-0000000004" }), /2 paid events/],
    ["a paid event without its amounts", (raw) => (raw.own[3].value = nativeToScVal({ fee: 100_000n }, { type: { fee: ["symbol", "i128"] } }).toXDR("base64")), /does not carry what it released/],
    ["a settlement that says the vault holds another amount", (raw) => (raw.own[2].value = settledValue(20_000_000n, 1n, 27316211045949440n)), /holds another amount/],
    ["the transfer in the settlement's transaction", (raw) => (raw.transfers[0].txHash = raw.own[2].txHash), /shares a transaction/],
    ["the transfer's ledger closing after the settlement's", (raw) => (raw.transfers[0].ledgerClosedAt = "2026-12-21T05:00:00Z"), /closed at another time/],
    ["the invoice opened in the settlement's transaction", (raw) => (raw.own[1].txHash = raw.own[3].txHash), /opened and settled in one transaction/],
    ["the paid event from another call of the same transaction", (raw) => (raw.own[3].id = "0027316219635863552-0000000003"), /not in the transaction of the last settlement/],
    ["the paid event before the settlement", (raw) => ([raw.own[2].id, raw.own[3].id] = ["0027316219635859456-0000000003", "0027316219635859456-0000000000"]), /comes before the settlement/],
    [
      "a second settlement of the same transfer",
      (raw) => raw.own.push({ ...raw.own[2], id: "0027316219635859456-0000000001", value: settledValue(20_000_000n, 40_000_000n, 27316211045949440n) }),
      /Two settlements count the same transfer/,
    ],
    ["a recording made before the settlement it holds", (raw) => (raw.recordedAt = "2026-12-21T03:00:00Z"), /made before the settlement/],
    ["the paid event's ledger closing twice", (raw) => (raw.own[3].ledgerClosedAt = "2026-12-21T03:32:02Z"), /closed at another time/],
    ["the transfer in the opening's transaction", (raw) => (raw.transfers[0].txHash = raw.own[1].txHash), /shares a transaction/],
    [
      "the transfer placed in the settlement's transaction under another hash",
      (raw) => {
        raw.transfers[0] = { ...raw.transfers[0], id: "0027316219635859456-0000000000", ledger: 6360053, ledgerClosedAt: "2026-12-21T03:32:01Z" };
        raw.own[2] = { ...raw.own[2], id: "0027316219635859456-0000000001", value: settledValue(20_000_000n, 20_000_000n, 27316219635859456n) };
      },
      /do not agree on which transaction they are in/,
    ],
    [
      "a settlement that counts nothing",
      (raw) => {
        raw.transfers.unshift({ ...raw.transfers[0], id: idAt(6360049), ledger: 6360049, ledgerClosedAt: "2026-12-21T03:31:41Z", txHash: "c".repeat(64), value: transferValue(0n, 1n) });
        raw.own.splice(2, 0, { ...raw.own[2], id: idAt(6360050), ledger: 6360050, ledgerClosedAt: "2026-12-21T03:31:46Z", txHash: "b".repeat(64), value: settledValue(0n, 0n, BigInt(6360049) << 32n) });
      },
      /counts nothing/,
    ],
    [
      "a transfer from before the invoice was opened",
      (raw) => {
        raw.transfers[0] = { ...raw.transfers[0], id: idAt(6360046), ledger: 6360046, ledgerClosedAt: "2026-12-21T03:31:26Z" };
        raw.own[2].value = settledValue(20_000_000n, 20_000_000n, BigInt(6360046) << 32n);
      },
      /not between the invoice's opening and its settlement/,
    ],
    ["an event whose XDR is cut", (raw) => (raw.own[3].value = raw.own[3].value.slice(0, 40)), /not a whole recording/],
    ["a field missing", (raw) => delete raw.ranges, /not a whole recording/],
    ["a gap between the payment and the settlement", (raw) => (raw.ranges = [[6360047, 6360052], [6360054, 6361081]]), /gap/],
    ["the paid event in another transaction", (raw) => (raw.own[3].txHash = "0".repeat(64)), /not in the transaction of the last settlement/],
    ["an event in another ledger than its id says", (raw) => (raw.own[2].ledger = 6360052), /says it is in ledger 6360052/],
    ["the transfer in another asset", (raw) => (raw.transfers[0].contractId = Asset.native().contractId(TESTNET)), /in another asset/],
    ["the transfer for another amount", (raw) => (raw.transfers[0].value = transferValue(10_000_000n, 1n)), /another amount than its transfer/],
    ["the transfer to another invoice", (raw) => (raw.transfers[0].value = transferValue(20_000_000n, 2n)), /addressed to another invoice/],
    ["the transfer to another address", (raw) => (raw.transfers[0].topics[2] = address(OTHER_VAULT)), /went to another address/],
    ["no transfer at all", (raw) => (raw.transfers = []), /points at a transfer the recording does not hold/],
    [
      "a second transfer to the invoice that nothing counts",
      (raw) => raw.transfers.push({ ...raw.transfers[0], id: "0027316215340892160-0000000000", ledger: 6360052, txHash: "a".repeat(64) }),
      /no settlement counts/,
    ],
    ["no paid event", (raw) => raw.own.splice(3, 1), /0 paid events/],
    [
      "a cancellation of the invoice",
      (raw) => raw.own.push({ ...raw.own[1], id: "0027316228225794048-0000000000", ledger: 6360055, txHash: "b".repeat(64), topics: [sym("invoice_cancelled"), u64(1n)], value: nativeToScVal({}).toXDR("base64") }),
      /more happening to invoice 1/,
    ],
    ["no opening of the invoice", (raw) => raw.own.splice(1, 1), /0 openings of invoice 1/],
  ];
  for (const [what, mutate, reason, expected] of cases) {
    const raw = structuredClone(base);
    mutate(raw);
    assert.throws(() => check(raw, expected ?? EXPECTED), (error: unknown) => error instanceof RecordingRefused && reason.test(error.message), what);
  }
  assert.throws(() => checkRecordedPayment(readFileSync(FILE).subarray(0, 900), EXPECTED, published()), /not JSON/);
  // Another network is refused even when it is the one asked for: the replay is labelled a testnet payment.
  const elsewhere = structuredClone(base);
  elsewhere.networkPassphrase = PUBLIC;
  assert.throws(() => check(elsewhere, { ...EXPECTED, network: PUBLIC }), /Only a recording of testnet/);
  // The untouched copy still passes: every refusal above is the mutation's doing.
  assert.equal(check(base).facts.invoice, "1");
});

test("G01 a published proof that names another payment, or another asset, stops the replay; one of another vault is not linked to it", () => {
  const base = recording();
  const proofs = published();
  const other = (change: (proof: any) => void) =>
    proofs.map((proof) => {
      if (proof.id !== PROOF) return proof;
      const copy = structuredClone(proof) as any;
      change(copy);
      return copy;
    });
  assert.throws(() => check(base, EXPECTED, other((proof) => (proof.merchant.event.tx = "c".repeat(64)))), /names another paid event/);
  assert.throws(() => check(base, EXPECTED, other((proof) => (proof.merchant.event.net = "19800000"))), /names another paid event/);
  assert.throws(() => check(base, EXPECTED, other((proof) => (proof.asset = Asset.native().contractId(TESTNET)))), /another asset/);
  assert.throws(() => check(base, EXPECTED, other((proof) => (proof.merchant.asked = "30000000"))), /asks another amount/);

  // Two vaults, the same invoice number. Made to look like another vault's invoice 1, the payment is held against that vault's
  // own published proof of its invoice 1, which is of another payment in another asset: refused, never joined to this one.
  const as = (vault: string) => {
    const copy = structuredClone(base);
    copy.vault = vault;
    for (const event of copy.own) event.contractId = vault;
    copy.transfers[0].topics[2] = address(vault);
    return copy;
  };
  assert.ok(proofs.some((proof) => proof.vault === OTHER_VAULT && proof.invoice === "1" && proof.id !== PROOF));
  assert.throws(() => check(as(OTHER_VAULT), { ...EXPECTED, vault: OTHER_VAULT }), /l43e9370ea32a493b8bd9db6e names another asset/);
  // Of a vault with no proof it stands on its own, and is not tied to this vault's proof.
  const theirs = check(as(THIRD_VAULT), { ...EXPECTED, vault: THIRD_VAULT });
  assert.equal(theirs.facts.vault, THIRD_VAULT);
  assert.equal(theirs.facts.proof, null);
  // And this vault's recording is never read as another vault's.
  assert.throws(() => check(base, { ...EXPECTED, vault: OTHER_VAULT }), /another vault/);
});

/* ---------------------------------------------------------------- G02 and G03 */

/** What the reference table counts at a step: requests at the receiver's door, arrivals at the shop's server, rights to the file. */
const counts = (scenario: Scenario) => scenario.steps.map((step) => [step.kind, step.after.requests, step.after.reached, step.after.shop.rights] as const);

test("G02 G03 the recorded payment through two 503s, a restart of shop and sender and three repeats: no right before, one after, and the disk keeps it", async () => {
  const scenario = await offline(() => runRecordedScenario("outage", checked()));
  assert.deepEqual(scenario.order, { product: "icons", currency: "USDC", amount: "20000000", invoice: "1" });
  assert.deepEqual(counts(scenario), [
    ["order", 0, 0, 0],
    // Merchant paid, the shop waiting: the vault's events are testnet's, and nothing has been sent.
    ["payment", 0, 0, 0],
    // 503 and 503, both at the door: neither reached the shop's server.
    ["delivery", 1, 0, 0],
    ["delivery", 2, 0, 0],
    // Shop and sender started anew on the same disk, inside the lab's process (restart.test.ts does it with processes of their own).
    ["restart", 2, 0, 0],
    // The next try is taken: HTTP 204, one arrival, one right.
    ["delivery", 3, 1, 1],
    // The shop's server reads its files again.
    ["reload", 3, 1, 1],
    // The same event three times more, brought by the lab, not by the sender's retries.
    ["delivery", 4, 2, 1],
    ["delivery", 5, 3, 1],
    ["delivery", 6, 4, 1],
  ]);
  const [order, paid, first, second, restart, third, reload] = scenario.steps;
  assert.equal(order?.after.disk.orders, 1);
  assert.equal(order?.after.disk.shipped, 0, "a new shop, with no right to any file before the payment");
  assert.ok(paid?.kind === "payment" && paid.counted && paid.net === "19900000" && paid.fee === "100000");
  assert.deepEqual(paid.after.ledger, { status: "Paid", expired: false, asked: "20000000", received: "20000000", paidOut: "20000000" });
  assert.ok(paid.after.sender.owed && paid.after.shop.state === "pending" && paid.after.shop.download === 402);
  for (const step of [first, second]) {
    assert.ok(step?.kind === "delivery");
    assert.deepEqual([step.by, step.fault, step.reached, step.answer, step.seen], ["sender", "outage", false, null, 503]);
  }
  assert.deepEqual([first?.kind === "delivery" && first.try, second?.kind === "delivery" && second.try], ["initial", "retry"]);
  assert.ok(restart?.kind === "restart" && restart.who.includes("shop") && restart.who.includes("sender"));
  assert.ok(restart.after.sender.owed && restart.after.shop.state === "pending" && restart.after.shop.rights === 0, "after the restart the event is still owed, read from disk");
  assert.ok(third?.kind === "delivery" && third.try === "retry" && third.by === "sender" && third.seen === 204 && third.answer === 204);
  assert.ok(!third.after.sender.owed && third.after.shop.state === "fulfilled" && third.after.shop.download === 200);
  assert.ok(reload?.kind === "reload" && reload.after.disk.shipped === 1 && reload.after.shop.rights === 1);
  const repeats = scenario.steps.slice(scenario.recovered + 1);
  assert.equal(repeats.length, 3);
  for (const step of repeats) assert.ok(step.kind === "delivery" && step.try === "repeat" && step.by === "network" && step.seen === 204 && step.after.disk.shipped === 1);

  // Every count is the recording's own: requests are deliveries, arrivals are the ones that reached the shop, and neither is money.
  const deliveries = scenario.steps.filter((step): step is Delivery => step.kind === "delivery");
  const end = scenario.steps[scenario.steps.length - 1]?.after;
  assert.equal(deliveries.length, 6);
  assert.equal(deliveries.filter((step) => step.reached).length, 4);
  assert.deepEqual([end?.requests, end?.shop.received, end?.shop.rights], [6, 4, 1]);
  assert.equal(deliveries.filter((step) => step.by === "sender").length, 3, "three tries by the sender");
  assert.notEqual(String(end?.shop.received), paid.amount);
});

test("G02 the shop's answer is lost after it stored the event: the sender sends again, and the shop still ships once", async () => {
  const scenario = await offline(() => runRecordedScenario("duplicate", checked()));
  const deliveries = scenario.steps.filter((step): step is Delivery => step.kind === "delivery");
  const [lost, again] = deliveries;
  assert.ok(lost !== undefined && again !== undefined);
  // Stored and shipped at the shop; the sender heard nothing and still owes it.
  assert.deepEqual([lost.fault, lost.reached, lost.answer, lost.seen], ["lost-answer", true, 204, null]);
  assert.ok(lost.after.shop.rights === 1 && lost.after.disk.shipped === 1 && lost.after.sender.owed);
  assert.deepEqual([again.try, again.seen, again.after.shop.received, again.after.shop.rights, again.after.sender.owed], ["retry", 204, 2, 1, false]);
  const end = scenario.steps[scenario.steps.length - 1]?.after;
  assert.deepEqual([end?.requests, end?.shop.received, end?.shop.rights, end?.disk.shipped], [5, 5, 1, 1]);
});

test("a recorded payment is replayed only through scenarios about delivery: the payment's own shape is the recording's", async () => {
  await assert.rejects(() => runRecordedScenario("partial", checked()), /not replayed with a recorded payment/);
  await assert.rejects(() => runRecordedScenario("normal", checked()), /not replayed with a recorded payment/);
});

/* ---------------------------------------------------------------- the shipped trace */

test("A01 G01 the recorded trace is made again the same, and it is the one the site ships", async () => {
  const first = await offline(() => recordRecordedTrace(checked()));
  const second = await offline(() => recordRecordedTrace(checked()));
  assert.deepEqual(first, second);
  assert.deepEqual(parseTrace(shipped()), first);
  assert.equal(readFileSync(SHIPPED, "utf8"), `${JSON.stringify(first, null, 2)}\n`, "regenerate it with npm run trace:recovery:testnet");
  assert.equal(first.schema, RECORDED_TRACE_SCHEMA);
  assert.equal(first.source.recording.sha256, DIGEST);
});

test("G01 the trace's reader tells the sources apart, holds each scenario against its payment, and reads version 2 as it was", () => {
  const good = shipped();
  assert.equal(parseTrace(good).schema, RECORDED_TRACE_SCHEMA);
  const fixture = JSON.parse(readFileSync("web/lib/recovery-trace.json", "utf8"));
  assert.equal(parseTrace(fixture).schema, TRACE_SCHEMA);

  const cases: [string, (raw: any) => void, RegExp][] = [
    ["a controlled outage on testnet, with no experiment's record", (raw) => (raw.source.kind = "controlled-testnet"), /controlled outage on testnet/],
    ["a fixture under version 3", (raw) => (raw.source.kind = "fixture"), /not a recorded testnet payment/],
    ["another network", (raw) => (raw.source.network = "Public Global Stellar Network ; September 2015"), /another network than testnet/],
    ["a payer's address riding along", (raw) => (raw.source.payments[0].from = "GBUJYMRXNRZGUTFMFIQE3WVF36QP5VEPCIX35OPJWJH2TOWAU4QIULOU"), /does not know: from/],
    ["a payment to another mux id", (raw) => (raw.source.payments[0].muxId = "2"), /another invoice than 1/],
    ["a settlement that releases more", (raw) => (raw.source.settlement.net = "19900001"), /releases another amount/],
    ["an event id in another ledger", (raw) => (raw.source.payments[0].ledger = 6360052), /is not in ledger 6360052/],
    ["one event named twice", (raw) => (raw.source.settlement.settled = [raw.source.payments[0].event]), /not in the settlement's ledger|twice/],
    ["a gap in the recording", (raw) => (raw.source.recording.ranges = [[6360047, 6360050], [6360052, 6361081]]), /does not hold every ledger/],
    ["a scenario of another order", (raw) => (raw.scenarios[0].order.invoice = "2"), /about another order/],
    ["a scenario in another currency", (raw) => (raw.scenarios[0].order.currency = "XLM"), /about another order/],
    ["a payment the recording does not hold", (raw) => (raw.scenarios[0].steps[1].amount = "10000000"), /is not the recorded payment 1/],
    ["an invoice the payments do not make", (raw) => (raw.scenarios[0].steps[1].after.ledger.paidOut = "19900000"), /not what the recorded payments make it/],
    ["a scenario about the payment's shape", (raw) => (raw.scenarios[1].id = "partial"), /not replayed with a recorded payment/],
    ["a missing scenario", (raw) => raw.scenarios.pop(), /duplicate scenario exactly once/],
    ["no source", (raw) => delete raw.source, /lacks source/],
    ["a ledger part that is not said to be recorded", (raw) => (raw.ledger = "fixture"), /does not say its ledger part was recorded/],
  ];
  for (const [what, mutate, reason] of cases) {
    const raw = structuredClone(good);
    mutate(raw);
    assert.throws(() => parseTrace(raw), reason, what);
  }
  // Version 2 does not take a source, so a fixture can never be dressed as a testnet payment, nor the other way round.
  assert.throws(() => parseTrace({ ...fixture, source: good.source }), /does not know: source/);
  assert.throws(() => parseTrace({ ...good, schema: TRACE_SCHEMA }), /does not know: source/);
  assert.throws(() => parseTrace({ ...fixture, ledger: "recorded" }), /claims a ledger/);
});

test("the shipped recorded trace carries nothing private: no payer, no recording's XDR, no key, signature or order id", () => {
  const text = readFileSync(SHIPPED, "utf8");
  const raw = recording();
  // The payer is in the recording, which anyone can read on testnet. The page has no need of it, and does not get it.
  const payer = parseTransfer(rawOf(raw.transfers[0]))?.from;
  assert.ok(payer !== undefined && payer.startsWith("G"));
  assert.ok(!text.includes(payer));
  // The merchant's payout address is in the paid event; the lab shows the amounts, not where they went.
  const payout = (rawOf(raw.own[3]).data as { payout: string }).payout;
  assert.ok(!text.includes(payout));
  for (const event of [...raw.own, ...raw.transfers]) for (const piece of [...event.topics, event.value]) assert.ok(!text.includes(piece), "no XDR of the recording");
  // No account at all, no 32-hex order id, no signature or secret shape.
  assert.doesNotMatch(text, /"G[A-Z2-7]{55}"/);
  assert.doesNotMatch(text, /"[0-9a-f]{32}"/);
  assert.doesNotMatch(text, /v1=|signature|secret|webhook|\/shop-api\//i);
  // Every 64-hex value is a transaction of the payment or the recording's digest.
  const hashes = new Set([...text.matchAll(/"([0-9a-f]{64})"/g)].map((match) => match[1]));
  assert.deepEqual([...hashes].sort(), [
    "2142fdc2c621fb007a1c1c1a03d3e9c84a9545885df2f0c2b96c44a756c294ee",
    "68828bc4ffa3c2a0a0e662b0b212316a67c0231ab725ff8b2ac76662a946f6b4",
    "7be4cff2630aea450ec0462f8aba945956b294990e93da013bf11687c45edf61",
    DIGEST,
  ]);
});

test("G01 amounts are checked whole, with or without a published proof to hold them against", () => {
  const base = recording();
  const cases: [string, (raw: any) => void, RegExp][] = [
    ["a paid event that releases less than it counted", (raw) => (raw.own[3].value = paidValue(19_800_000n, 100_000n)), /releases another amount than the transfers counted/],
    ["a negative fee", (raw) => (raw.own[3].value = paidValue(20_000_001n, -1n)), /less than nothing/],
    [
      "payments that do not cover the invoice",
      (raw) => {
        raw.transfers[0].value = transferValue(10_000_000n, 1n);
        raw.own[2].value = settledValue(10_000_000n, 10_000_000n, 27316211045949440n);
        raw.own[3].value = paidValue(9_950_000n, 50_000n);
      },
      /do not cover what the invoice asks/,
    ],
    [
      "an invoice in an asset the shop does not sell",
      (raw) => {
        raw.own[1].value = createdValue(20_000_000n, OTHER_VAULT);
        raw.transfers[0].contractId = OTHER_VAULT;
      },
      /does not sell in/,
    ],
  ];
  for (const [what, mutate, reason] of cases) {
    const raw = structuredClone(base);
    mutate(raw);
    assert.throws(() => check(raw, EXPECTED, []), (error: unknown) => error instanceof RecordingRefused && reason.test(error.message), what);
  }
  // A payment in XLM reads as one: the currency is the asset's, not a guess.
  const inXlm = structuredClone(base);
  inXlm.own[1].value = createdValue(20_000_000n, XLM);
  inXlm.transfers[0].contractId = XLM;
  const xlm = check(inXlm, EXPECTED, []);
  assert.deepEqual([xlm.facts.currency, xlm.facts.asset, xlm.facts.proof], ["XLM", XLM, null]);
  // The settlement finds its transfer by its place on the ledger, not by its order in the file.
  const another = structuredClone(base);
  another.transfers.unshift({ ...base.transfers[0], id: idAt(6360049), ledger: 6360049, ledgerClosedAt: "2026-12-21T03:31:41Z", txHash: "f".repeat(64), value: transferValue(5n, 2n) });
  assert.equal(check(another).facts.payments[0]?.tx, "7be4cff2630aea450ec0462f8aba945956b294990e93da013bf11687c45edf61");
});

test("G01 every field of the proof's paid event is held against the recording, and a proof with none is not linked", () => {
  const base = recording();
  const changed = (change: (proof: any) => void) =>
    published().map((proof) => {
      if (proof.id !== PROOF) return proof;
      const copy = structuredClone(proof) as any;
      change(copy);
      return copy;
    });
  for (const [field, change] of [
    ["id", (proof: any) => (proof.merchant.event.id = "0027316219635859456-0000000002")],
    ["ledger", (proof: any) => (proof.merchant.event.ledger = 6360054)],
    ["fee", (proof: any) => (proof.merchant.event.fee = "100001")],
    ["paidAt", (proof: any) => (proof.merchant.event.paidAt = "2026-12-21T03:32:06Z")],
    ["asked", (proof: any) => (proof.merchant.event.asked = "20000001")],
  ] as const) {
    assert.throws(() => check(base, EXPECTED, changed(change)), /names another paid event/, field);
  }
  // Two proofs of one invoice are not chosen between.
  const twice = [...published(), { ...(published().find((proof) => proof.id === PROOF) as OrderProof), id: "o000000000000000000000001" }];
  assert.throws(() => check(base, EXPECTED, twice), /More than one published proof/);
  // A proof whose record holds no paid event, or no record at all, says nothing of this payment: it is not linked.
  for (const change of [(proof: any) => (proof.merchant.event = null), (proof: any) => (proof.merchant = null)]) {
    assert.equal(check(base, EXPECTED, changed(change)).facts.proof, null);
  }
});

test("RecordedLedger shows only what the replay has reached, and takes only the recorded invoice and payment", () => {
  const payment = checked();
  const ledger = new RecordedLedger(payment);
  assert.equal(ledger.checkpoint(), `${(6360047n << 32n).toString()}-0`);
  assert.equal(ledger.read(1n), null, "no invoice before the shop opens it");
  assert.deepEqual(ledger.all(), []);
  assert.throws(() => ledger.issue({ asset: USDC, amount: 30_000_000n }), /not for the recorded invoice's asset and amount/);
  assert.throws(() => ledger.issue({ asset: XLM, amount: 20_000_000n }), /not for the recorded invoice's asset and amount/);
  assert.deepEqual(ledger.issue({ asset: USDC, amount: 20_000_000n }), { invoiceId: 1n, txHash: "68828bc4ffa3c2a0a0e662b0b212316a67c0231ab725ff8b2ac76662a946f6b4", expiresAt: 1797827486n });
  assert.throws(() => ledger.issue({ asset: USDC, amount: 20_000_000n }), /open already/);
  assert.equal(ledger.read(1n)?.status, "Open");
  assert.equal(ledger.read(2n), null);
  assert.deepEqual(ledger.scan(6360047).events.map((event) => event.topics[0]), ["invoice_created"]);
  assert.throws(() => ledger.pay(1n, 10_000_000n), /not the next one on record/);
  assert.throws(() => ledger.pay(2n, 20_000_000n), /not the next one on record/);
  assert.deepEqual(ledger.pay(1n, 20_000_000n), { status: "Paid" });
  const paid = ledger.read(1n);
  assert.deepEqual([paid?.status, paid?.received, paid?.paidOut, paid?.refunded, paid?.amount], ["Paid", 20_000_000n, 20_000_000n, 0n, 20_000_000n]);
  const scan = ledger.scan(6360047);
  assert.deepEqual([scan.startLedger, scan.latestLedger], [6360047, 6360053]);
  assert.deepEqual(scan.events.map((event) => event.topics[0]), ["invoice_created", "invoice_settled", "invoice_paid"]);
  assert.deepEqual(ledger.scan(6360050).events.map((event) => event.id), ["0027316219635859456-0000000000", "0027316219635859456-0000000003"]);
  assert.throws(() => ledger.pay(1n, 20_000_000n), /not the next one on record/);
  assert.throws(() => ledger.cancel(), /no cancellation/);
});

test("G01 the trace's reader holds each fact of the source against the others, and each step against the payment", () => {
  const good = shipped();
  const cases: [string, (raw: any) => void, RegExp][] = [
    ["an event id spelled another way", (raw) => (raw.source.settlement.paid = "27316219635859456-3"), /paid event is missing or malformed/],
    ["one settled event too many", (raw) => raw.source.settlement.settled.push("0027316219635859456-0000000001"), /another number of payments/],
    ["the paid event in another ledger", (raw) => (raw.source.settlement.paid = idAt(6360054, 0n, 3)), /not in the settlement's ledger/],
    ["the paid event from another call", (raw) => (raw.source.settlement.paid = "0027316219635863552-0000000003"), /not emitted by the call of the last settlement/],
    ["a payment before the opening", (raw) => Object.assign(raw.source.payments[0], { event: idAt(6360046), ledger: 6360046 }), /not between the opening and its settlement/],
    ["a payment whose ledger closed before the opening's", (raw) => (raw.source.payments[0].at = "2026-12-21T03:31:00Z"), /comes before what it follows/],
    ["a payment in the opening's transaction", (raw) => (raw.source.payments[0].tx = raw.source.opened.tx), /shares a transaction/],
    ["a settlement whose ledger closed before the payment's", (raw) => (raw.source.settlement.at = "2026-12-21T03:31:50Z"), /settlement comes before a payment/],
    ["the opening in the settlement's transaction", (raw) => (raw.source.opened.tx = raw.source.settlement.tx), /opened and settled in one transaction/],
    ["payments that do not cover the invoice", (raw) => (raw.source.opened.asked = "30000000"), /do not cover what the invoice asks/],
    ["ranges that overlap", (raw) => raw.source.recording.ranges.push([6361000, 6362000]), /out of order, or overlap/],
    ["a recording made before the settlement", (raw) => (raw.source.recording.recordedAt = "2026-12-21T03:00:00Z"), /made before the settlement/],
    ["a day that does not exist", (raw) => (raw.source.recording.recordedAt = "2026-02-30T00:00:00Z"), /is not a time/],
    ["USDC's contract called XLM", (raw) => (raw.source.currency = "XLM"), /not testnet's XLM/],
    [
      "net and fee that do not add up, in the source and every step alike",
      (raw) => {
        raw.source.settlement.net = "19900001";
        for (const scenario of raw.scenarios) for (const step of scenario.steps) if (step.kind === "payment") step.net = "19900001";
      },
      /releases another amount than the payments it counts/,
    ],
    ["a step that releases another amount", (raw) => (raw.scenarios[0].steps[1].net = "19800000"), /releases another amount than the recorded settlement/],
    ["a payment the vault did not count", (raw) => Object.assign(raw.scenarios[0].steps[1], { counted: false, reason: "invoice closed", net: null, fee: null }), /is not the recorded payment 1/],
    ["an invoice that received another amount", (raw) => (raw.scenarios[0].steps[3].after.ledger.received = "10000000"), /not what the recorded payments make it/],
    [
      "time passing on the invoice",
      (raw) => {
        const step = raw.scenarios[0].steps[4];
        delete step.who;
        step.kind = "wait";
      },
      /does something to the invoice that the recording does not show/,
    ],
    [
      "a second order",
      (raw) => {
        const step = raw.scenarios[0].steps[4];
        delete step.who;
        step.kind = "order";
      },
      /places a second order/,
    ],
    ["a right to the file before the payment", (raw) => (raw.scenarios[0].steps[0].after.shop.rights = 1), /before the recorded payment is settled/],
    ["a repeat the sender made", (raw) => (raw.scenarios[0].steps[7].by = "sender"), /mixes up the sender's tries and the lab's repeats/],
    ["an outage with no outage in it", (raw) => raw.scenarios[0].steps.forEach((step: any) => step.kind === "delivery" && (step.fault = null)), /its own fault, and only it/],
    ["a duplicate with an outage in it", (raw) => (raw.scenarios[1].steps[2].fault = "outage"), /its own fault, and only it/],
    ["no word on what the disk held at the end", (raw) => delete raw.scenarios[0].reopened, /lacks reopened/],
    ["other requests counted at the end", (raw) => (raw.scenarios[0].reopened.requests = 7), /read another state from disk/],
    ["other arrivals counted at the end", (raw) => (raw.scenarios[0].reopened.reached = 9), /read another state from disk/],
    ["a payment after its settlement", (raw) => Object.assign(raw.source.payments[0], { event: "0027316219635863552-0000000000", ledger: 6360053, at: "2026-12-21T03:32:01Z" }), /not between the opening and its settlement/],
    ["the paid event before the last settlement in one call", (raw) => ([raw.source.settlement.settled[0], raw.source.settlement.paid] = ["0027316219635859456-0000000003", "0027316219635859456-0000000000"]), /not emitted by the call of the last settlement/],
    [
      "one transfer counted as two payments",
      (raw) => {
        const [payment] = raw.source.payments;
        raw.source.payments = [{ ...payment, amount: "10000000" }, { ...payment, amount: "10000000" }];
        raw.source.settlement.settled = [idAt(6360052), "0027316219635859456-0000000000"];
      },
      /names one event twice/,
    ],
    ["a payment in the settlement's transaction under its own hash", (raw) => Object.assign(raw.source.payments[0], { event: "0027316219635859456-0000000001", ledger: 6360053, at: "2026-12-21T03:32:01Z" }), /not between the opening and its settlement|in one transaction and name two/],
    ["a payment in the opening's transaction under its own hash", (raw) => Object.assign(raw.source.payments[0], { event: "0027316193866063872-0000000001", ledger: 6360047, at: "2026-12-21T03:31:31Z" }), /in one transaction and name two/],
    ["a ledger-only proof", (raw) => (raw.source.proof = "l43e9370ea32a493b8bd9db6e"), /source's proof is missing or malformed/],
    ["a file shipped before the payment", (raw) => (raw.scenarios[0].steps[0].after.disk.shipped = 1), /before the recorded payment is settled/],
    ["a duplicate with an outage beside its lost answer", (raw) => Object.assign(raw.scenarios[1].steps[3], { fault: "outage" }), /its own fault, and only it/],
    [
      "a cancellation of the invoice",
      (raw) => {
        const step = raw.scenarios[0].steps[4];
        delete step.who;
        step.kind = "cancel";
      },
      /does something to the invoice that the recording does not show/,
    ],
    ["a 204 that ships the order, called an outage", (raw) => (raw.scenarios[0].steps[5].fault = "outage"), /not what its fault says/],
    ["a 503 the sender saw as 204", (raw) => (raw.scenarios[0].steps[2].seen = 204), /not what its fault says/],
    ["a lost answer the sender heard", (raw) => (raw.scenarios[1].steps[2].seen = 204), /not what its fault says/],
    ["a second first try", (raw) => (raw.scenarios[0].steps[3].try = "initial"), /not where a first try belongs/],
    ["a repeat inside the story", (raw) => Object.assign(raw.scenarios[0].steps[3], { try: "repeat", by: "network" }), /a repeat inside the story/],
    ["another state read from disk at the end", (raw) => (raw.scenarios[0].reopened.shop.rights = 0), /read another state from disk/],
  ];
  for (const [what, mutate, reason] of cases) {
    const raw = structuredClone(good);
    mutate(raw);
    assert.throws(() => parseTrace(raw), reason, what);
  }
  // The proof the source names is the published proof of the same invoice, on the same network.
  const proof = published().find((one) => one.id === good.source.proof);
  assert.ok(proof !== undefined);
  assert.deepEqual([proof.basis, proof.network, proof.vault, proof.invoice, proof.asset], ["testnet", TESTNET, good.source.vault, good.source.invoice, good.source.asset]);
});

test("the recorded path carries no sentinel: a payer and a payout planted in a recording go nowhere near the trace", async () => {
  // Synthetic accounts, made for this test: if either reached the trace, the trace would carry what it must not.
  const payer = Keypair.random().publicKey();
  const payout = Keypair.random().publicKey();
  const raw = recording();
  raw.transfers[0].topics[1] = new Address(payer).toScVal().toXDR("base64");
  raw.own[3].value = paidValue(19_900_000n, 100_000n, payout);
  const payment = check(raw, EXPECTED, []);
  assert.equal(parseTransfer(rawOf(raw.transfers[0]))?.from, payer, "the sentinel is in the recording");
  const trace = await offline(() => recordRecordedTrace(payment));
  const text = JSON.stringify(trace);
  for (const sentinel of [payer, payout]) assert.ok(!text.includes(sentinel), "a planted account reached the trace");
  assert.equal(trace.source.proof, null);
});

test("each recorded run is told its own name, which never reaches the trace", async () => {
  const names: string[] = [];
  const payment = checked();
  const first = await offline(() => runRecordedScenario("outage", payment, (run) => names.push(run)));
  const second = await offline(() => runRecordedScenario("outage", payment, (run) => names.push(run)));
  assert.equal(names.length, 2);
  assert.ok(names.every((name) => /^[A-Za-z0-9]{6,}$/.test(name)));
  assert.notEqual(names[0], names[1], "every run has a state of its own");
  assert.deepEqual(first, second);
  for (const name of names) assert.ok(!JSON.stringify(first).includes(name));
});
