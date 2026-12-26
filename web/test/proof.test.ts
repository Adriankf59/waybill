// The order proof page's model (stage 3C): what a proof shows of an invoice
// and its payment (P01), how far each layer's check got and what Verify
// again does (P02), what happens when the proof, the ledger or the RPC is
// not what was expected (P03), and that the screen, the print and the JSON
// export hold the same allowlisted facts and nothing private (P04), and,
// from stage 3H, what the published order proof says once testnet's RPC has
// dropped its ledgers (R01–R08). V01–V09: what stands on the page before the
// ledger is read, how a layer that lacks the release's signature alone is
// worded, the control that changes one digit, and testnet's other public
// server beside the checks. V10–V12: a proof with no shop order behind it, the
// page's words for a difference in Indonesian, and what can be told by looking.
//
// The ledger in these tests is the simulated vault the shop's own tests use
// (`packages/shop/src/sim.ts`): it emits the events a vault would, by the
// reconciler's own rules, so the page's checks run over real shapes.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Networks, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

import { parseDeployment } from "../../packages/release/src/deployment.ts";
import { parseRecording, parseTransfer, recordedEvents, type Invoice, type LedgerRange, type RawEvent, type Recording, type RecordedEvent, type Vault } from "../../packages/sdk/src/index.ts";
import { SimLedger } from "../../packages/shop/src/sim.ts";
import { loadInvoiceEvents, unreadIn } from "../lib/data.ts";
import { money } from "../lib/format.ts";
import { parseHorizon } from "../lib/horizon.ts";
import {
  alterOneDigit,
  controllable,
  findProof,
  layerCoverage,
  onlySignatureLeft,
  partialReasons,
  publishedOf,
  restsOnRecording,
  settlementNote,
  stampOf,
  fixtureEvidence,
  gather,
  holdsOf,
  loadProofs,
  proofIdFrom,
  receiptOf,
  receiptText,
  summaryOf,
  turn,
  unchecked,
  verdictOf,
  verifyProof,
  type Check,
  type LedgerEvidence,
  type MerchantRecord,
  type OrderProof,
  type PublicReceipt,
  type Readers,
  type Report,
} from "../lib/proof.ts";
import { STRINGS } from "../lib/strings.ts";
import { when } from "../lib/ui.ts";
import { horizonAgrees, transactionsOf, withHorizon, withWitness, type HorizonAnswer, type HorizonTransaction } from "../lib/witness.ts";

(globalThis as { React?: unknown }).React = React;
type View = (props: Record<string, unknown>) => React.ReactNode;
const { PublishedView, ReceiptView, Verdicts, verdictWord } = (await import(String("../components/proof-receipt.tsx"))) as { PublishedView: View; ReceiptView: View; Verdicts: View; verdictWord: (verdict: string, basis: string) => string };

const en = (key: string) => STRINGS.en[key] as string;
const NETWORK = "Test SDF Network ; September 2015";
// A vault the project's deployment manifest lists, and the build the manifest says it runs.
const DEPLOYMENT = parseDeployment(JSON.parse(readFileSync("deployments/testnet.json", "utf8")));
const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const BUILD = DEPLOYMENT.contracts.find((one) => one.id === VAULT)?.build as string;
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const PRICE = 100_000_000n;
/** A payer's address. No proof, receipt or page may hold it. */
const PAYER = "GAAALJSA6X2G6XDLC3EIQPUL4ZH4K5H7Y3CWL6EQTM5NI7PFBQ25SUDJ";
const TX = "ab".repeat(32);

function vaultOf(amount = PRICE) {
  const sim = new SimLedger(VAULT, () => NOW);
  const { invoiceId } = sim.issue({ asset: XLM, amount });
  return { sim, id: invoiceId };
}

/** What the page would have read of the simulated vault for one invoice. */
function evidenceOf(sim: SimLedger, id: bigint, more: Partial<LedgerEvidence> = {}): LedgerEvidence {
  const transfers = sim.incoming().map((transfer) => ({ ...transfer, txHash: TX }));
  return {
    basis: "testnet",
    network: { read: true, value: NETWORK },
    invoice: { read: true, value: sim.read(id) },
    events: {
      read: true,
      // Copies: a test that tampers with what was read must not change the simulated vault itself.
      value: { own: sim.all().filter((event) => event.topics[1] === id).map((event) => ({ ...event, data: { ...(event.data as object) } })), transfers, ledgers: transfers.map((transfer) => [transfer.ledger, transfer.ledger]), complete: true, recorded: false },
    },
    feeBps: { read: true, value: 50 },
    executable: { read: true, value: BUILD },
    ...more,
  };
}

const proofOf = (more: Partial<OrderProof> = {}): OrderProof => ({ id: `l${"0".repeat(24)}`, basis: "testnet", network: NETWORK, vault: VAULT, invoice: "1", asset: XLM, merchant: null, fixture: null, ...more });

/** The shop's record of a shipped order for the invoice, naming the vault's own paid event. */
function merchantOf(sim: SimLedger, id: bigint, more: Partial<MerchantRecord> = {}): MerchantRecord {
  const paid = sim.all().find((event) => event.topics[0] === "invoice_paid" && event.topics[1] === id) as RawEvent;
  const data = paid.data as { net: bigint; fee: bigint };
  return {
    product: "icons",
    currency: "XLM",
    asked: (sim.read(id)?.amount ?? 0n).toString(),
    state: "fulfilled",
    entitlements: 1,
    deliveries: 1,
    acknowledgedAt: "2026-12-20T12:00:05.000Z",
    fulfilledAt: "2026-12-20T12:00:05.000Z",
    review: null,
    event: { id: paid.id, tx: paid.txHash, ledger: paid.ledger, paidAt: paid.ledgerClosedAt, asked: (sim.read(id)?.amount ?? 0n).toString(), net: data.net.toString(), fee: data.fee.toString() },
    recordedAt: "2026-12-20T13:00:00Z",
    ...more,
  };
}

const check = (report: Report, key: string) => report.checks.find((one) => one.key === key) as Check;
const statuses = (report: Report, layer: string) => Object.fromEntries(report.checks.filter((one) => one.layer === layer).map((one) => [one.key, one.status]));
const receipt = (proof: OrderProof, report: Report) => receiptOf(proof, report, "2026-12-20T12:00:00.000Z");
const drawn = (made: PublicReceipt) => renderToStaticMarkup(React.createElement(ReceiptView, { receipt: made })).replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
const draw = (proof: OrderProof, report: Report) => drawn(receipt(proof, report));

// --- P01: what a proof shows ----------------------------------------------------------------

test("P01 a paid invoice: what was asked, the payment seen, net, fee and asset, each with its explorer link on the network it is on", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const proof = proofOf();
  const report = verifyProof(proof, evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual(report.verdicts, { ledger: "VERIFIED", merchant: "UNAVAILABLE", deployment: "PARTIAL" });
  assert.deepEqual(statuses(report, "ledger"), { network: "pass", invoice: "pass", asset: "pass", transfers: "pass", total: "pass", paid: "pass", payout: "pass", fee: "pass" });

  const paid = receipt(proof, report);
  assert.deepEqual(paid.ledger.invoice, { status: "paid", asked: "100000000", received: "100000000", refunded: "0", paidOut: "100000000", source: "ledger" });
  assert.deepEqual(paid.ledger.payments, [{ amount: "100000000", ledger: 1002, tx: TX, source: "ledger" }]);
  assert.deepEqual([paid.ledger.settlement?.net, paid.ledger.settlement?.fee, paid.ledger.feeBps], ["99500000", "500000", 50]);
  assert.match(paid.ledger.settlement?.tx ?? "", /^[0-9a-f]{64}$/);

  const page = draw(proof, report);
  for (const shown of ["10.00 XLM", "9.95 XLM", "0.05 XLM", "0.5%", en("status.paid"), en("proof.verdict.VERIFIED")]) assert.ok(page.includes(shown), shown);
  // Testnet's explorer, for the vault, the payment and the settlement, and for nothing else.
  const links = [...page.matchAll(/href="([^"]+)"/g)].map(([, href]) => href);
  assert.deepEqual(links, [
    `https://stellar.expert/explorer/testnet/contract/${VAULT}`,
    `https://stellar.expert/explorer/testnet/tx/${TX}`,
    `https://stellar.expert/explorer/testnet/tx/${paid.ledger.settlement?.tx}`,
  ]);
  // A proof on another network gets no link to testnet's explorer: its transactions are not there.
  const elsewhere = proofOf({ network: "Public Global Stellar Network ; September 2015" });
  const other = verifyProof(elsewhere, evidenceOf(sim, id, { network: { read: true, value: elsewhere.network } }), DEPLOYMENT, NOW);
  assert.doesNotMatch(draw(elsewhere, other), /href=/);
});

test("P01 partial, overpaid and paid in several transfers: every amount is the ledger's own whole number", () => {
  // In part: counted and held, nothing paid out, so no net, no fee and no settlement to show.
  const part = vaultOf();
  part.sim.pay(part.id, 40_000_000n);
  const partial = verifyProof(proofOf(), evidenceOf(part.sim, part.id), DEPLOYMENT, NOW);
  assert.equal(partial.verdicts.ledger, "PARTIAL");
  assert.deepEqual(statuses(partial, "ledger"), { network: "pass", invoice: "pass", asset: "pass", transfers: "pass", total: "pass", paid: "unavailable", payout: "unavailable", fee: "unavailable" });
  assert.deepEqual([check(partial, "paid").why, check(partial, "payout").why], ["not-paid", "not-paid"]);
  const partReceipt = receipt(proofOf(), partial);
  assert.deepEqual([partReceipt.ledger.invoice?.status, partReceipt.ledger.invoice?.received, partReceipt.ledger.settlement, partReceipt.ledger.payments.length], ["partial", "40000000", null, 1]);
  const partPage = draw(proofOf(), partial);
  assert.ok(partPage.includes(en("status.partial")) && partPage.includes("4.00 XLM") && partPage.includes(en("proof.settlement.none")));
  assert.ok(!partPage.includes(en("proof.verdict.VERIFIED")));

  // Paid over: the vault releases all of it, and net plus fee is what was received, not what was asked.
  const over = vaultOf();
  over.sim.pay(over.id, 120_000_000n);
  const overpaid = verifyProof(proofOf(), evidenceOf(over.sim, over.id), DEPLOYMENT, NOW);
  assert.equal(overpaid.verdicts.ledger, "VERIFIED");
  const overReceipt = receipt(proofOf(), overpaid);
  assert.deepEqual([overReceipt.ledger.invoice?.asked, overReceipt.ledger.invoice?.received, overReceipt.ledger.invoice?.paidOut], ["100000000", "120000000", "120000000"]);
  assert.deepEqual([overReceipt.ledger.settlement?.net, overReceipt.ledger.settlement?.fee], ["119400000", "600000"]);
  assert.ok(draw(proofOf(), overpaid).includes("2.00 XLM more than the invoice asked was paid"));

  // Three transfers: each is shown, in the order it came, and they add up.
  const many = vaultOf();
  for (const amount of [10_000_000n, 25_000_001n, 64_999_999n]) many.sim.pay(many.id, amount);
  const several = verifyProof(proofOf(), evidenceOf(many.sim, many.id), DEPLOYMENT, NOW);
  assert.equal(several.verdicts.ledger, "VERIFIED");
  assert.deepEqual(receipt(proofOf(), several).ledger.payments.map((one) => one.amount), ["10000000", "25000001", "64999999"]);
  const manyPage = draw(proofOf(), several);
  for (const shown of ["1.00 XLM", "2.5000001 XLM", "6.4999999 XLM"]) assert.ok(manyPage.includes(shown), shown);

  // Amounts past what a floating-point number can hold: no digit is lost on the way to the screen or the file.
  const huge = 9_007_199_254_740_993_123n;
  const big = vaultOf(huge);
  big.sim.pay(big.id, huge - 1n);
  big.sim.pay(big.id, 1n);
  const exact = verifyProof(proofOf(), evidenceOf(big.sim, big.id), DEPLOYMENT, NOW);
  assert.equal(exact.verdicts.ledger, "VERIFIED");
  const bigReceipt = receipt(proofOf(), exact);
  const fee = (huge * 50n) / 10_000n;
  assert.deepEqual([bigReceipt.ledger.invoice?.received, bigReceipt.ledger.settlement?.fee, bigReceipt.ledger.settlement?.net], [huge.toString(), fee.toString(), (huge - fee).toString()]);
  assert.notEqual(Number(huge).toString(), huge.toString());
  assert.ok(draw(proofOf(), exact).includes(`${money(huge)} XLM`) && money(huge) === "900,719,925,474.0993123");
  // One unit off in what the vault says it received is a difference, said with both numbers in full.
  const off = evidenceOf(big.sim, big.id);
  if (off.invoice.read && off.invoice.value !== null) off.invoice.value.received += 1n;
  const wrong = verifyProof(proofOf(), off, DEPLOYMENT, NOW);
  assert.deepEqual([wrong.verdicts.ledger, check(wrong, "total").expected, check(wrong, "total").found], ["MISMATCH", (huge + 1n).toString(), huge.toString()]);
});

test("P01 the payout and the fee are checked against the vault's own figures, to the last unit", () => {
  const paidEvent = (evidence: LedgerEvidence) => (evidence.events.read ? evidence.events.value.own.find((event) => event.topics[0] === "invoice_paid") : undefined)?.data as { net: bigint; fee: bigint };
  const odd = 100_000_199n;
  const { sim, id } = vaultOf(odd);
  sim.pay(id, odd);
  // The fee is the vault's rate of what it released, rounded down as the contract does: 0.5% of 100000199 is 500000.995.
  const right = verifyProof(proofOf(), evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual([right.verdicts.ledger, receipt(proofOf(), right).ledger.settlement?.fee, receipt(proofOf(), right).ledger.settlement?.net], ["VERIFIED", "500000", "99500199"]);

  // One unit less went to the merchant than the vault says it released: net plus fee no longer adds up.
  const short = evidenceOf(sim, id);
  paidEvent(short).net -= 1n;
  const shorted = verifyProof(proofOf(), short, DEPLOYMENT, NOW);
  assert.deepEqual([shorted.verdicts.ledger, check(shorted, "payout").status, check(shorted, "payout").expected, check(shorted, "payout").found], ["MISMATCH", "mismatch", "100000199", "100000198"]);
  assert.equal(check(shorted, "fee").status, "pass");
  // One unit moved from the merchant to the fee: the sum still adds up, and the fee is no longer the vault's rate.
  const skimmed = evidenceOf(sim, id);
  paidEvent(skimmed).net -= 1n;
  paidEvent(skimmed).fee += 1n;
  const taken = verifyProof(proofOf(), skimmed, DEPLOYMENT, NOW);
  assert.deepEqual([taken.verdicts.ledger, check(taken, "payout").status, check(taken, "fee").status, check(taken, "fee").expected, check(taken, "fee").found], ["MISMATCH", "pass", "mismatch", "500000", "500001"]);
  // Another rate than the vault's own makes the same event wrong.
  const rated = verifyProof(proofOf(), evidenceOf(sim, id, { feeBps: { read: true, value: 100 } }), DEPLOYMENT, NOW);
  assert.deepEqual([check(rated, "fee").status, check(rated, "fee").expected], ["mismatch", "1000001"]);
  // Without the rate the fee is unchecked, not right.
  const unrated = verifyProof(proofOf(), evidenceOf(sim, id, { feeBps: { read: false, why: "timeout" } }), DEPLOYMENT, NOW);
  assert.deepEqual([unrated.verdicts.ledger, check(unrated, "fee").status, check(unrated, "fee").why], ["PARTIAL", "unavailable", "unread"]);
});

// --- P02: the verdicts, and verifying again -----------------------------------------------------

test("P02 a confirmed difference outweighs what is missing; missing makes it partial; nothing read is unavailable; verified takes everything", () => {
  const one = (status: Check["status"], source: Check["source"] = "ledger"): Check => ({ layer: "ledger", key: "invoice", status, source, why: null, expected: null, found: null });
  assert.equal(verdictOf([one("pass"), one("pass")]), "VERIFIED");
  assert.equal(verdictOf([one("pass"), one("unavailable", null)]), "PARTIAL");
  assert.equal(verdictOf([one("unavailable", null), one("unavailable", null)]), "UNAVAILABLE");
  assert.equal(verdictOf([]), "UNAVAILABLE");
  // One difference, among any number of agreements and gaps.
  assert.equal(verdictOf([one("pass"), one("unavailable", null), one("mismatch")]), "MISMATCH");
  assert.equal(verdictOf([one("unavailable", null), one("mismatch")]), "MISMATCH");
  // What agrees but rests on a recording is not the ledger read now: partial, never verified.
  assert.equal(verdictOf([one("pass"), one("pass", "recorded")]), "PARTIAL");

  // With part of the evidence unread and one thing confirmed to differ, the proof is a mismatch, not partial.
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const unread = { read: false, why: "the RPC timed out" } as const;
  const differs = verifyProof(proofOf({ asset: USDC }), evidenceOf(sim, id, { events: unread, feeBps: unread }), DEPLOYMENT, NOW);
  assert.equal(differs.verdicts.ledger, "MISMATCH");
  assert.deepEqual([check(differs, "asset").status, check(differs, "asset").expected, check(differs, "asset").found, check(differs, "transfers").status], ["mismatch", USDC, XLM, "unavailable"]);
  assert.ok(draw(proofOf({ asset: USDC }), differs).includes(en("proof.verdict.MISMATCH")));
  // The same gaps without the difference: partial.
  assert.equal(verifyProof(proofOf(), evidenceOf(sim, id, { events: unread, feeBps: unread }), DEPLOYMENT, NOW).verdicts.ledger, "PARTIAL");
  // Events from a recording: everything agrees, and the ledger's verdict still says it is not all the ledger's word.
  const kept = evidenceOf(sim, id);
  if (kept.events.read) kept.events.value.recorded = true;
  const recorded = verifyProof(proofOf(), kept, DEPLOYMENT, NOW);
  assert.equal(recorded.verdicts.ledger, "PARTIAL");
  assert.ok(recorded.checks.filter((one) => one.layer === "ledger").every((one) => one.status === "pass"));
  assert.deepEqual([check(recorded, "invoice").source, check(recorded, "payout").source, receipt(proofOf(), recorded).ledger.settlement?.source], ["ledger", "recorded", "recorded"]);
  assert.ok(draw(proofOf(), recorded).includes(en("proof.src.recorded")) && draw(proofOf(), recorded).includes(en("proof.recorded")));
});

test("P02 the ledger, the merchant's record and the deployment are judged apart: none stands in for another", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const whole = proofOf({ id: `o${"1".repeat(24)}`, merchant: merchantOf(sim, id) });
  const good = verifyProof(whole, evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual(good.verdicts, { ledger: "VERIFIED", merchant: "VERIFIED", deployment: "PARTIAL" });
  assert.deepEqual(statuses(good, "merchant"), { "order-amount": "pass", event: "pass", "event-amounts": "pass", entitlement: "pass" });
  // The deployment is partial for a reason of its own: the vault runs what the manifest names, and no workflow built it.
  assert.deepEqual(statuses(good, "deployment"), { "dep-network": "pass", "dep-code": "pass", "dep-release": "unavailable" });
  assert.equal(check(good, "dep-release").why, "unattested");

  // The shop's record names another event than the vault's: the merchant's layer differs, the ledger's does not.
  const otherEvent = proofOf({ merchant: merchantOf(sim, id, { event: { ...(merchantOf(sim, id).event as NonNullable<MerchantRecord["event"]>), tx: "ef".repeat(32) } }) });
  const lied = verifyProof(otherEvent, evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual(lied.verdicts, { ledger: "VERIFIED", merchant: "MISMATCH", deployment: "PARTIAL" });
  // A right to the file is not shown as granted on an event the ledger does not have.
  assert.deepEqual([check(lied, "event").status, check(lied, "entitlement").status], ["mismatch", "mismatch"]);
  // The shop's order asks another amount than the invoice.
  const otherAmount = verifyProof(proofOf({ merchant: merchantOf(sim, id, { asked: "200000000" }) }), evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual([otherAmount.verdicts.ledger, otherAmount.verdicts.merchant, check(otherAmount, "order-amount").expected, check(otherAmount, "order-amount").found], ["VERIFIED", "MISMATCH", "200000000", "100000000"]);
  // A right the shop granted while the ledger says the invoice is not paid.
  const unpaid = vaultOf();
  unpaid.sim.pay(unpaid.id, 40_000_000n);
  const early = verifyProof(proofOf({ merchant: merchantOf(sim, id) }), evidenceOf(unpaid.sim, unpaid.id), DEPLOYMENT, NOW);
  assert.deepEqual([early.verdicts.merchant, check(early, "entitlement").status, check(early, "entitlement").found], ["MISMATCH", "mismatch", "Partial"]);

  // The vault runs other code than the manifest names: the deployment differs, and the payment's proof stands as it was.
  const otherCode = verifyProof(whole, evidenceOf(sim, id, { executable: { read: true, value: "f".repeat(64) } }), DEPLOYMENT, NOW);
  assert.deepEqual(otherCode.verdicts, { ledger: "VERIFIED", merchant: "VERIFIED", deployment: "MISMATCH" });
  assert.deepEqual([check(otherCode, "dep-code").expected, check(otherCode, "dep-code").found], [BUILD, "f".repeat(64)]);
  // A vault the manifest does not list: nothing is claimed of its code.
  const stranger = verifyProof(proofOf({ vault: "CA5VSIYZNF72MA5UP5YGMO3GHGYVXGWZWZPVLYAB4MSJALCFB4NW6YLQ" }), evidenceOf(sim, id), null, NOW);
  assert.deepEqual([stranger.verdicts.deployment, check(stranger, "dep-code").why], ["UNAVAILABLE", "not-listed"]);
  // The same with the manifest at hand: a contract it does not list is not judged by it, whatever that contract runs.
  const unlisted = verifyProof(proofOf({ vault: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" }), evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual([unlisted.verdicts.deployment, Object.values(statuses(unlisted, "deployment")), unlisted.checks.filter((one) => one.layer === "deployment").map((one) => one.why)], ["UNAVAILABLE", ["unavailable", "unavailable", "unavailable"], ["not-listed", "not-listed", "not-listed"]]);
  assert.deepEqual([unlisted.facts.code.build, unlisted.facts.code.kind, unlisted.facts.code.runs], [null, null, BUILD]);
  // Without a merchant's record there is nothing to say of a webhook or a right, and the page says that.
  const alone = verifyProof(proofOf(), evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual([alone.verdicts.merchant, alone.checks.filter((one) => one.layer === "merchant").length, alone.model], ["UNAVAILABLE", 0, null]);
  assert.ok(draw(proofOf(), alone).includes(en("proof.merchant.none")));
  // With one, the five steps are the same model the order page draws.
  assert.deepEqual(good.model?.timeline.map((one) => one.mark), ["done", "done", "done", "done", "done"]);
  assert.deepEqual([good.model?.stage, good.model?.access], ["fulfilled", "released"]);
});

test("P02 Verify again reads everything again, and an answer that comes late changes nothing", async () => {
  const { sim, id } = vaultOf();
  let reads = 0;
  let down = false;
  const readers: Readers = {
    network: async () => (reads++, NETWORK),
    invoice: async () => (reads++, sim.read(id)),
    events: async () => {
      reads++;
      if (down) throw new Error("the RPC is not answering");
      return evidenceOf(sim, id).events.read ? (evidenceOf(sim, id).events as { read: true; value: never }).value : (undefined as never);
    },
    feeBps: async () => (reads++, 50),
    executable: async () => (reads++, BUILD),
  };
  // Before the payment: not paid. After it, a second check sees it. Nothing is remembered between the two.
  const before = verifyProof(proofOf(), await gather(readers), DEPLOYMENT, NOW);
  assert.deepEqual([reads, before.verdicts.ledger, check(before, "paid").status], [5, "PARTIAL", "unavailable"]);
  sim.pay(id, PRICE);
  const after = verifyProof(proofOf(), await gather(readers), DEPLOYMENT, NOW);
  assert.deepEqual([reads, after.verdicts.ledger], [10, "VERIFIED"]);
  // A read that fails is kept as not read, with its reason, and is not turned into an answer.
  down = true;
  const partly = await gather(readers);
  assert.deepEqual(partly.events, { read: false, why: "the RPC is not answering" });
  assert.equal(verifyProof(proofOf(), partly, DEPLOYMENT, NOW).verdicts.ledger, "PARTIAL");

  // The page's own state: a press starts a run and keeps the last receipt on screen meanwhile.
  const first = receipt(proofOf(), before);
  const second = receipt(proofOf(), after);
  const idle = unchecked(proofOf().id);
  assert.deepEqual(idle, { id: proofOf().id, run: 0, checking: false, receipt: null, shown: 0 });
  const started = turn(idle, { type: "start", id: idle.id });
  assert.deepEqual([started.run, started.checking, started.receipt], [1, true, null]);
  const shown = turn(started, { type: "done", id: idle.id, run: 1, receipt: first });
  assert.deepEqual([shown.checking, shown.receipt], [false, first]);
  const again = turn(shown, { type: "start", id: idle.id });
  assert.deepEqual([again.run, again.checking, again.receipt], [2, true, first]);
  // What is on screen meanwhile is the first run's still, and the stamp beside the buttons names that one, not the one that is reading.
  assert.deepEqual([shown.shown, again.shown], [1, 1]);
  assert.match(readFileSync("web/components/proof.tsx", "utf8"), /t\("proof\.checked", \{ time: when\(lang, Date\.parse\(receipt\.checkedAt\), true\), n: state\.shown \}\)/);
  // The first run's answer arrives once more, late: it is not the newest run's, and changes nothing.
  assert.equal(turn(again, { type: "done", id: idle.id, run: 1, receipt: first }), again);
  // An answer for another proof changes nothing either, whatever its run.
  assert.equal(turn(again, { type: "done", id: `l${"9".repeat(24)}`, run: 2, receipt: second }), again);
  assert.equal(turn(again, { type: "start", id: `l${"9".repeat(24)}` }), again);
  const newest = turn(again, { type: "done", id: idle.id, run: 2, receipt: second });
  assert.deepEqual([newest.receipt, newest.shown], [second, 2]);
});

// --- P03: when something is not what was expected -------------------------------------------------

test("P03 a wrong id opens nothing: no nearest match, no default, and no other order in its place", () => {
  const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(loaded.ok);
  const { proofs } = loaded;
  const real = proofs.proofs[0] as OrderProof;
  assert.equal(findProof(proofs, proofIdFrom(real.id)), real);
  const wrong = [null, "", real.id.slice(0, -1), `${real.id}0`, real.id.toUpperCase(), ` ${real.id}`, `${real.id} `, real.id.replace(/^./, "x"), "1", "0", "undefined", "../proofs", "%00", "5e".repeat(16), `o${"0".repeat(24)}`];
  for (const id of wrong) assert.equal(findProof(proofs, proofIdFrom(id)), null, JSON.stringify(id));
  // An id of the right form that differs from a published one only in its last digits is another id, and opens nothing.
  for (const tail of ["0000", "ffff"]) {
    const near = `${real.id.slice(0, -4)}${real.id.endsWith(tail) ? "1234" : tail}`;
    assert.deepEqual([proofIdFrom(near), findProof(proofs, near)], [near, null]);
  }
  assert.equal(findProof(proofs, real.id.slice(0, 20)), null);
  // Only the exact form is an id at all; an order's own id is not one.
  assert.equal(proofIdFrom("5e".repeat(16)), null);
  assert.equal(proofIdFrom(real.id), real.id);
  // A list that does not read is not shown in part.
  const damaged = loadProofs({ schema: "waybill-order-proofs/1", proofs: [{ ...real, orderId: "5e".repeat(16) }] });
  assert.deepEqual([damaged.ok, damaged.ok ? "" : damaged.reason], [false, `A proof has a field a proof may not carry: orderId`]);
  assert.equal(loadProofs(undefined).ok, false);
});

test("P03 an invoice that is not there, another invoice's transfer or another network is a mismatch, never somebody else's proof", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  // The vault has no invoice with that number.
  const absent = verifyProof(proofOf({ invoice: "9" }), evidenceOf(sim, 9n), DEPLOYMENT, NOW);
  assert.deepEqual([absent.verdicts.ledger, check(absent, "invoice").status, check(absent, "invoice").why], ["MISMATCH", "mismatch", "no-invoice"]);
  assert.deepEqual([receipt(proofOf({ invoice: "9" }), absent).ledger.invoice, receipt(proofOf({ invoice: "9" }), absent).ledger.payments], [null, []]);
  // Two invoices in one vault: the proof of the first shows only its own payments, whatever else the vault was sent.
  const second = sim.issue({ asset: XLM, amount: 70_000_000n }).invoiceId;
  sim.pay(second, 70_000_000n);
  const mine = verifyProof(proofOf(), evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual([mine.verdicts.ledger, receipt(proofOf(), mine).ledger.payments.map((one) => one.amount), receipt(proofOf(), mine).ledger.invoice?.received], ["VERIFIED", ["100000000"], "100000000"]);
  // A settlement that reports a transfer addressed to the other invoice: the reconciler's own verifier says so.
  const crossed = evidenceOf(sim, id);
  if (crossed.events.read) {
    const stolen = crossed.events.value.transfers.find((transfer) => transfer.muxId === second);
    const settled = crossed.events.value.own.find((event) => event.topics[0] === "invoice_settled") as RawEvent;
    (settled.data as { toid: bigint }).toid = (stolen as { position: { toid: bigint } }).position.toid;
  }
  const taken = verifyProof(proofOf(), crossed, DEPLOYMENT, NOW);
  assert.deepEqual([taken.verdicts.ledger, check(taken, "transfers").status], ["MISMATCH", "mismatch"]);
  assert.match(check(taken, "transfers").found ?? "", /used a transfer that was addressed to invoice 2/);

  // The RPC serves another network: what it holds is not looked at, so nothing of it is shown as this proof's.
  const away = verifyProof(proofOf(), evidenceOf(sim, id, { network: { read: true, value: "Public Global Stellar Network ; September 2015" } }), DEPLOYMENT, NOW);
  assert.equal(away.verdicts.ledger, "MISMATCH");
  assert.deepEqual(Object.values(statuses(away, "ledger")), ["mismatch", "unavailable", "unavailable", "unavailable", "unavailable", "unavailable", "unavailable", "unavailable"]);
  assert.ok(away.checks.filter((one) => one.layer === "ledger" && one.status === "unavailable").every((one) => one.why === "other-network"));
  const awayReceipt = receipt(proofOf(), away);
  assert.deepEqual([awayReceipt.ledger.invoice, awayReceipt.ledger.payments, awayReceipt.ledger.settlement, awayReceipt.ledger.feeBps], [null, [], null, null]);
  assert.equal(away.verdicts.deployment, "MISMATCH");
  // What that RPC says the contract runs is not shown as this vault's code either.
  assert.deepEqual([away.facts.code.runs, awayReceipt.deployment.runs, awayReceipt.timeline], [null, null, null]);
});

// Found on 2026-12-24 (FS-02): `npm run verify` called such a settlement a mismatch, while the proof of the same invoice had every check agree.
test("P03 a payment that was sent before its invoice was opened, and counted for it all the same, is a mismatch", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const evidence = evidenceOf(sim, id);
  assert.equal(check(verifyProof(proofOf(), evidence, DEPLOYMENT, NOW), "transfers").status, "pass");

  // The same payment, and the invoice opened by the next event after it.
  assert.ok(evidence.events.read);
  const [paid] = evidence.events.value.transfers;
  const opening = evidence.events.value.own.find((one) => one.topics[0] === "invoice_created");
  assert.ok(paid !== undefined && opening !== undefined);
  Object.assign(opening, { id: `${paid.position.toid}-${paid.position.event + 1}`, ledger: paid.ledger });
  const report = verifyProof(proofOf(), evidence, DEPLOYMENT, NOW);
  assert.equal(report.verdicts.ledger, "MISMATCH");
  assert.equal(check(report, "transfers").status, "mismatch");
  assert.match(check(report, "transfers").found ?? "", /from before the invoice was opened, which is no payment of it\.$/);
});

test("P03 missing data and an RPC that fails: partial or unavailable, with the reason, and the merchant's record shown as its own word", async () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  // The events do not reach back to the invoice's creation: its total cannot be checked, and is not said to add up.
  const short = evidenceOf(sim, id);
  if (short.events.read) short.events.value.complete = false;
  const window = verifyProof(proofOf(), short, DEPLOYMENT, NOW);
  assert.deepEqual([window.verdicts.ledger, check(window, "total").status, check(window, "total").why], ["PARTIAL", "unavailable", "no-events"]);
  // The ledger a payment was in was not read: that payment is unchecked, not wrong.
  const unseen = evidenceOf(sim, id);
  if (unseen.events.read) Object.assign(unseen.events.value, { transfers: [], ledgers: [] });
  const gap = verifyProof(proofOf(), unseen, DEPLOYMENT, NOW);
  assert.deepEqual([gap.verdicts.ledger, check(gap, "transfers").status, check(gap, "transfers").why], ["PARTIAL", "unavailable", "no-events"]);
  // Paid, and its events gone from the RPC with no recording: the vault's own amounts stay, the payout is unavailable.
  const old = evidenceOf(sim, id);
  if (old.events.read) Object.assign(old.events.value, { own: [], transfers: [], ledgers: [], complete: false });
  const aged = verifyProof(proofOf(), old, DEPLOYMENT, NOW);
  assert.deepEqual([aged.verdicts.ledger, check(aged, "paid").status, check(aged, "payout").status, check(aged, "transfers").why], ["PARTIAL", "pass", "unavailable", "no-events"]);
  assert.ok(draw(proofOf(), aged).includes(en("proof.settlement.old")));

  // Nothing can be read at all.
  const failing = async () => {
    throw new Error("fetch failed");
  };
  const dead = await gather({ network: failing, invoice: failing, events: failing, feeBps: failing, executable: failing });
  const whole = proofOf({ merchant: merchantOf(sim, id) });
  const dark = verifyProof(whole, dead, DEPLOYMENT, NOW);
  assert.deepEqual(dark.verdicts, { ledger: "UNAVAILABLE", merchant: "UNAVAILABLE", deployment: "UNAVAILABLE" });
  assert.ok(dark.checks.filter((one) => one.layer !== "deployment" || one.key !== "dep-release").every((one) => one.status === "unavailable"));
  const darkReceipt = receipt(whole, dark);
  assert.deepEqual([darkReceipt.ledger.invoice, darkReceipt.ledger.settlement, darkReceipt.deployment.runs, darkReceipt.coverage.agree], [null, null, null, 0]);
  // The steps about the ledger are not drawn from the shop's word: with no reading there are no steps at all.
  assert.equal(darkReceipt.timeline, null);
  // The merchant's record is still shown, as the merchant's, and nothing on the page is called verified.
  const page = draw(whole, dark);
  assert.ok(page.includes(en("proof.h.entitlement")) && page.includes(en("proof.unavailable")) && page.includes(en("proof.why.unread")));
  assert.ok(!page.includes(`>${en("proof.verdict.VERIFIED")}<`) && !page.includes(en("status.paid")));
  assert.doesNotMatch(page, /data-p="done"/);
  assert.equal([...page.matchAll(new RegExp(`>${en("proof.verdict.UNAVAILABLE")}<`, "g"))].length, 6);
});

test("P03 a simulated example checks its own fixture, is never called verified, and names no transaction", () => {
  const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(loaded.ok);
  const example = loaded.proofs.proofs.find((one) => one.basis === "fixture") as OrderProof;
  const report = verifyProof(example, fixtureEvidence(example), DEPLOYMENT, NOW);
  // The real checks run over the fixture: two payments that add up, the payout, the fee, the event and the right.
  assert.deepEqual(report.verdicts, { ledger: "VERIFIED", merchant: "VERIFIED", deployment: "UNAVAILABLE" });
  assert.ok(report.checks.filter((one) => one.layer !== "deployment").every((one) => one.status === "pass" && (one.source === "fixture" || one.source === "merchant")));
  assert.equal(check(report, "network"), undefined);
  assert.deepEqual(receipt(example, report).ledger.payments.map((one) => [one.amount, one.tx, one.source]), [["40000000", null, "fixture"], ["60000000", null, "fixture"]]);
  // Its verdict is shown as a match with its fixture. The word "verified" is for what was read from a network.
  assert.deepEqual([verdictWord("VERIFIED", "fixture"), verdictWord("VERIFIED", "testnet"), verdictWord("MISMATCH", "fixture")], ["MATCH", "VERIFIED", "MISMATCH"]);
  const page = draw(example, report);
  assert.ok(page.includes(en("proof.verdict.MATCH")) && !page.includes(`>${en("proof.verdict.VERIFIED")}<`));
  assert.ok(page.includes(en("proof.noTx")) && page.includes(en("proof.dep.fixture")));
  assert.doesNotMatch(page, /href=|[0-9a-f]{64}|stellar\.expert/);
  assert.doesNotMatch(receiptText(receipt(example, report)), /[0-9a-f]{64}|Test SDF/);
  // The file says it the same way the page does: a match with the fixture, and never the word verified.
  assert.deepEqual(receipt(example, report).verdicts, { ledger: "MATCH", merchant: "MATCH", deployment: "UNAVAILABLE" });
  assert.doesNotMatch(receiptText(receipt(example, report)), /VERIFIED/);
  assert.deepEqual(holdsOf(receipt(example, report)), []);
  // A fixture that was changed after it was made no longer matches.
  const forged = JSON.parse(JSON.stringify(example)) as OrderProof;
  (forged.fixture as NonNullable<OrderProof["fixture"]>).transfers[1] = { ...(forged.fixture as NonNullable<OrderProof["fixture"]>).transfers[1], amount: "59999999" } as never;
  assert.equal(verifyProof(forged, fixtureEvidence(forged), DEPLOYMENT, NOW).verdicts.ledger, "MISMATCH");
  assert.throws(() => fixtureEvidence(proofOf()), /carries no fixture/);
});

// --- F03 (stage 3F): the check of an order refuses what does not hold, and says how far it got ---------

const eventOf = (record: MerchantRecord) => record.event as NonNullable<MerchantRecord["event"]>;

test("F03 a shop's record held against a paid event read from a recording is partial, never verified; a difference found there is still one", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const whole = proofOf({ id: `o${"1".repeat(24)}`, merchant: merchantOf(sim, id) });
  const kept = evidenceOf(sim, id);
  if (kept.events.read) kept.events.value.recorded = true;
  const report = verifyProof(whole, kept, DEPLOYMENT, NOW);
  assert.deepEqual(report.verdicts, { ledger: "PARTIAL", merchant: "PARTIAL", deployment: "PARTIAL" });
  // The order's amount is held against the invoice read now; the event, its amounts and the right rest on the recording.
  const merchant = ["order-amount", "event", "event-amounts", "entitlement"].map((key) => [check(report, key).status, check(report, key).source]);
  assert.deepEqual(merchant, [["pass", "merchant"], ["pass", "recorded"], ["pass", "recorded"], ["pass", "recorded"]]);
  assert.deepEqual(holdsOf(receipt(whole, report)), ["ledger-unchecked", "merchant-unchecked"]);
  assert.ok(!draw(whole, report).includes(`>${en("proof.verdict.VERIFIED")}<`));
  // Read live, the same record is verified.
  assert.equal(verifyProof(whole, evidenceOf(sim, id), DEPLOYMENT, NOW).verdicts.merchant, "VERIFIED");
  const lied = proofOf({ merchant: merchantOf(sim, id, { event: { ...eventOf(merchantOf(sim, id)), tx: "ef".repeat(32) } }) });
  assert.equal(verifyProof(lied, kept, DEPLOYMENT, NOW).verdicts.merchant, "MISMATCH");
});

test("F03 the shop's record is held to the vault's own invoice and paid event: asset, an invoice the vault lacks, another vault, the amounts and the moment", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const good = merchantOf(sim, id);

  // The order is in another asset than the invoice: the ledger's asset differs, and so does the shop's order.
  const otherAsset = verifyProof(proofOf({ asset: USDC, merchant: good }), evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual(otherAsset.verdicts, { ledger: "MISMATCH", merchant: "MISMATCH", deployment: "PARTIAL" });
  assert.deepEqual([check(otherAsset, "order-amount").status, check(otherAsset, "order-amount").expected, check(otherAsset, "order-amount").found], ["mismatch", `100000000 ${USDC}`, `100000000 ${XLM}`]);
  assert.equal(check(otherAsset, "entitlement").status, "mismatch");

  // The vault was read and has no invoice 9: the shop's order on it is a difference, and every gap says why.
  const absent = verifyProof(proofOf({ invoice: "9", merchant: good }), evidenceOf(sim, 9n), DEPLOYMENT, NOW);
  assert.deepEqual([absent.verdicts.ledger, absent.verdicts.merchant], ["MISMATCH", "MISMATCH"]);
  assert.deepEqual([check(absent, "order-amount").status, check(absent, "order-amount").why, check(absent, "order-amount").found], ["mismatch", "no-invoice", "none"]);
  for (const key of ["transfers", "total", "payout", "fee", "event", "event-amounts"]) assert.equal(check(absent, key).why, "no-invoice", key);
  assert.equal(check(absent, "entitlement").status, "mismatch");
  // An invoice that could not be read is not a difference: the same record is unchecked.
  const unread = verifyProof(proofOf({ invoice: "9", merchant: good }), evidenceOf(sim, 9n, { invoice: { read: false, why: "timeout" } }), DEPLOYMENT, NOW);
  assert.deepEqual([unread.verdicts.merchant, check(unread, "order-amount").status, check(unread, "order-amount").why], ["UNAVAILABLE", "unavailable", "unread"]);

  // The record names a paid event of another vault, with the same invoice number and amount: not this vault's event.
  const elsewhere = new SimLedger("CA5VSIYZNF72MA5UP5YGMO3GHGYVXGWZWZPVLYAB4MSJALCFB4NW6YLQ", () => NOW, 50n, 5000);
  const theirs = elsewhere.issue({ asset: XLM, amount: PRICE }).invoiceId;
  elsewhere.pay(theirs, PRICE);
  assert.equal(theirs, id);
  const borrowed = verifyProof(proofOf({ merchant: merchantOf(elsewhere, theirs) }), evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual([borrowed.verdicts.ledger, borrowed.verdicts.merchant, check(borrowed, "event").status, check(borrowed, "entitlement").status], ["VERIFIED", "MISMATCH", "mismatch", "mismatch"]);

  // The same transaction, other amounts: one unit moved from the shop to the fee.
  const amounts = verifyProof(proofOf({ merchant: merchantOf(sim, id, { event: { ...eventOf(good), net: String(BigInt(eventOf(good).net) - 1n), fee: String(BigInt(eventOf(good).fee) + 1n) } }) }), evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual([amounts.verdicts.merchant, check(amounts, "event").status, check(amounts, "event-amounts").status, check(amounts, "entitlement").status], ["MISMATCH", "pass", "mismatch", "mismatch"]);
  assert.deepEqual([check(amounts, "event-amounts").expected, check(amounts, "event-amounts").found], ["99499999 + 500001", "99500000 + 500000"]);
  // The event the shop names asked another amount than the invoice.
  const asked = verifyProof(proofOf({ merchant: merchantOf(sim, id, { event: { ...eventOf(good), asked: "100000001" } }) }), evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual([check(asked, "event-amounts").status, check(asked, "event-amounts").expected], ["mismatch", "100000001"]);
  // The same transaction and moment, but another event, or the event in another ledger: not the vault's own paid event.
  for (const other of [{ id: `${eventOf(good).id.split("-")[0]}-7` }, { ledger: eventOf(good).ledger + 1 }]) {
    const named = verifyProof(proofOf({ merchant: merchantOf(sim, id, { event: { ...eventOf(good), ...other } }) }), evidenceOf(sim, id), DEPLOYMENT, NOW);
    assert.deepEqual([named.verdicts.ledger, named.verdicts.merchant, check(named, "event").status, check(named, "entitlement").status], ["VERIFIED", "MISMATCH", "mismatch", "mismatch"], JSON.stringify(other));
    assert.match(check(named, "event").found ?? "", new RegExp(`^${eventOf(good).id} @ ${eventOf(good).ledger}$`));
  }
  // The same transaction a second later: not the moment the vault marked it paid.
  const later = new Date(Date.parse(eventOf(good).paidAt) + 1000).toISOString().replace(/\.000Z$/, "Z");
  const moment = verifyProof(proofOf({ merchant: merchantOf(sim, id, { event: { ...eventOf(good), paidAt: later } }) }), evidenceOf(sim, id), DEPLOYMENT, NOW);
  assert.deepEqual([check(moment, "event").status, check(moment, "event").expected, moment.verdicts.merchant], ["mismatch", later, "MISMATCH"]);
});

test("F03 the layers stay apart: a counted payment that was another invoice's is the ledger's difference, and the shop's agreement with the paid event is reported as it is", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const second = sim.issue({ asset: XLM, amount: 70_000_000n }).invoiceId;
  sim.pay(second, 70_000_000n);
  const crossed = evidenceOf(sim, id);
  if (crossed.events.read) {
    const stolen = crossed.events.value.transfers.find((transfer) => transfer.muxId === second);
    const settled = crossed.events.value.own.find((event) => event.topics[0] === "invoice_settled") as RawEvent;
    (settled.data as { toid: bigint }).toid = (stolen as { position: { toid: bigint } }).position.toid;
  }
  const whole = proofOf({ id: `o${"1".repeat(24)}`, merchant: merchantOf(sim, id) });
  const report = verifyProof(whole, crossed, DEPLOYMENT, NOW);
  assert.deepEqual([report.verdicts.ledger, check(report, "transfers").status, report.verdicts.merchant, check(report, "entitlement").status], ["MISMATCH", "mismatch", "VERIFIED", "pass"]);
  // Such a proof is not one to publish: one difference in any layer holds it back.
  assert.deepEqual(holdsOf(receipt(whole, report)), ["ledger-differs"]);
});

test("F03 a vault that runs the released build: the browser's verdict stays partial and says the release is not checked here", () => {
  const SHOP = DEPLOYMENT.contracts.find((one) => one.role === "demo-shop");
  assert.ok(SHOP !== undefined);
  const release = DEPLOYMENT.builds.find((one) => one.sha256 === SHOP.build);
  assert.ok(release !== undefined && release.kind === "release");
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const proof = proofOf({ vault: SHOP.id });
  const report = verifyProof(proof, evidenceOf(sim, id, { executable: { read: true, value: SHOP.build } }), DEPLOYMENT, NOW);
  assert.deepEqual(statuses(report, "deployment"), { "dep-network": "pass", "dep-code": "pass", "dep-release": "unavailable" });
  assert.deepEqual([report.verdicts.deployment, check(report, "dep-release").why, check(report, "dep-release").source], ["PARTIAL", "release-unchecked", "manifest"]);
  const made = receipt(proof, report);
  assert.deepEqual(made.deployment, { runs: SHOP.build, build: SHOP.build, kind: "release", tag: release.tag, role: "demo-shop" });
  const page = draw(proof, report);
  assert.ok(page.includes(en("proof.why.release-unchecked")) && page.includes(en("proof.dep.release").replace("{tag}", release.tag)));
  assert.ok(!page.includes(`data-layer="deployment"><dt>${en("proof.layer.deployment")}</dt><dd><b data-v="VERIFIED"`));
  // Other code on that vault than the release: a difference, said with both hashes.
  const swapped = verifyProof(proof, evidenceOf(sim, id, { executable: { read: true, value: "f".repeat(64) } }), DEPLOYMENT, NOW);
  assert.deepEqual([swapped.verdicts.deployment, check(swapped, "dep-code").expected, check(swapped, "dep-code").found], ["MISMATCH", SHOP.build, "f".repeat(64)]);
});

/** A vault whose RPC serves the events of a recording from `oldest()` on, in the shape the network sends them. */
function servedFrom(recording: Recording, oldest: () => number, latest: number): Vault {
  const rpc = (event: RecordedEvent) => ({
    id: event.id,
    ledger: event.ledger,
    ledgerClosedAt: event.ledgerClosedAt,
    txHash: event.txHash,
    contractId: { contractId: () => event.contractId },
    topic: event.topics.map((topic) => xdr.ScVal.fromXDR(topic, "base64")),
    value: xdr.ScVal.fromXDR(event.value, "base64"),
  });
  const server = {
    getHealth: async () => ({ oldestLedger: oldest(), latestLedger: latest }),
    getEvents: async ({ filters, startLedger, endLedger }: { filters: { contractIds?: string[]; topics: string[][] }[]; startLedger: number; endLedger: number }) => {
      const filter = filters[0] as { contractIds?: string[]; topics: string[][] };
      const shape = filter.topics[0] as string[];
      // The vault's own events about one invoice, or token transfers addressed to the vault.
      const pool =
        filter.contractIds === undefined
          ? recording.transfers.filter((event) => event.topics[0] === shape[0] && event.topics[2] === shape[2])
          : recording.own.filter((event) => filter.contractIds?.includes(event.contractId) && event.topics[1] === shape[1]);
      return { events: pool.filter((event) => event.ledger >= startLedger && event.ledger < endLedger).map(rpc), latestLedger: latest };
    },
  };
  return { id: recording.vault, chain: { server, networkPassphrase: recording.networkPassphrase } } as unknown as Vault;
}

test("F03 one invoice's events: a recording counts only as far as it reaches, a gap is not read as nothing, and a ledger the RPC dropped meanwhile is not called empty", async () => {
  const shipped = parseRecording(JSON.parse(readFileSync(`history/${VAULT}.json`, "utf8")));
  assert.ok(shipped !== null && shipped.networkPassphrase === Networks.TESTNET);
  // Invoice 1 of the example vault: opened at 6250278, paid by a transfer at 6250281, settled and paid out at 6250288.
  const last = (shipped.ranges.at(-1) as [number, number])[1];
  const paidInvoice: Invoice = { asset: XLM, amount: 250_000_000n, received: 250_000_000n, refunded: 0n, paidOut: 250_000_000n, expiresAt: 0n, metaHash: Buffer.alloc(32), status: "Paid" };
  const evidence = (events: Awaited<ReturnType<typeof loadInvoiceEvents>>): LedgerEvidence => ({
    basis: "testnet",
    network: { read: true, value: NETWORK },
    invoice: { read: true, value: paidInvoice },
    events: { read: true, value: events },
    feeBps: { read: true, value: 50 },
    executable: { read: true, value: BUILD },
  });

  // Everything still served: read from the RPC alone, whole, and nothing rests on a recording.
  const live = await loadInvoiceEvents(servedFrom(shipped, () => 6_250_000, last), 1n);
  assert.deepEqual([live.complete, live.recorded, live.ledgers, live.transfers.length, live.own.length], [true, false, [[6_250_281, 6_250_281]], 1, 3]);
  assert.equal(verifyProof(proofOf(), evidence(live), DEPLOYMENT, NOW).verdicts.ledger, "VERIFIED");

  // The RPC has dropped all of it, and the recording runs on up to where the RPC begins: whole, and partial for resting on it.
  const after = last + 50_000;
  const joined: Recording = { ...shipped, ranges: [[shipped.ranges[0]?.[0] as number, after + 9]] };
  const kept = await loadInvoiceEvents(servedFrom(shipped, () => after, after + 100), 1n, async () => joined);
  assert.deepEqual([kept.complete, kept.recorded, kept.ledgers, kept.transfers.length], [true, true, [[6_250_281, 6_250_281]], 1]);
  const keptReport = verifyProof(proofOf(), evidence(kept), DEPLOYMENT, NOW);
  assert.deepEqual([keptReport.verdicts.ledger, check(keptReport, "total").status, check(keptReport, "total").source], ["PARTIAL", "pass", "recorded"]);

  // The recording stops long before the RPC begins: what happened between was read by nobody, so the events are not whole.
  const gapped = await loadInvoiceEvents(servedFrom(shipped, () => after, after + 100), 1n, async () => shipped);
  assert.deepEqual([gapped.complete, gapped.recorded], [false, true]);
  // Recorded up to the payment only: the settlement fell in the gap. Not a difference, a check that could not be made.
  const early: Recording = { ...shipped, ranges: [[6_250_278, 6_250_285]], own: shipped.own.filter((event) => event.ledger <= 6_250_285), transfers: shipped.transfers.filter((event) => event.ledger <= 6_250_285) };
  const cut = await loadInvoiceEvents(servedFrom(early, () => after, after + 100), 1n, async () => early);
  assert.deepEqual([cut.complete, cut.recorded, cut.own.map((event) => event.topics[0])], [false, true, ["invoice_created"]]);
  const cutReport = verifyProof(proofOf(), evidence(cut), DEPLOYMENT, NOW);
  // Stage 3H: the read now says why, and the reason is the gap, not "no recording covers them" (one does, up to the gap).
  assert.deepEqual([cutReport.verdicts.ledger, check(cutReport, "total").status, check(cutReport, "total").why, check(cutReport, "transfers").why], ["PARTIAL", "unavailable", "archive-gap", "archive-gap"]);
  assert.deepEqual(cut.reading?.gaps, [[6_250_286, after + 9]]);
  // A recording of another vault or another network is not used at all.
  assert.deepEqual(
    [await loadInvoiceEvents(servedFrom(shipped, () => after, after + 100), 1n, async () => ({ ...joined, vault: "CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU" })), await loadInvoiceEvents(servedFrom(shipped, () => after, after + 100), 1n, async () => ({ ...joined, networkPassphrase: Networks.PUBLIC }))].map((one) => [one.recorded, one.complete, one.own.length]),
    [[false, false, 0], [false, false, 0]],
  );

  // The RPC drops the payment's ledger between the first read and the look at that ledger: it was not read, and is not said to hold nothing.
  let healthChecks = 0;
  const slipping = servedFrom(shipped, () => (++healthChecks === 1 ? 6_250_000 : 6_250_290), last);
  const slipped = await loadInvoiceEvents(slipping, 1n);
  assert.deepEqual([slipped.complete, slipped.ledgers, slipped.transfers.length], [true, [], 0]);
  const slippedReport = verifyProof(proofOf(), evidence(slipped), DEPLOYMENT, NOW);
  assert.deepEqual([slippedReport.verdicts.ledger, check(slippedReport, "transfers").status, check(slippedReport, "transfers").why], ["PARTIAL", "unavailable", "no-events"]);
});

test("F03 before a proof is published: any difference holds it back, so does a ledger not read whole, and a shop's record that does not agree", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const order = proofOf({ id: `o${"1".repeat(24)}`, merchant: merchantOf(sim, id) });
  const holds = (proof: OrderProof, more: Partial<LedgerEvidence> = {}) => holdsOf(receipt(proof, verifyProof(proof, evidenceOf(sim, id, more), DEPLOYMENT, NOW)));
  // A shipped order read whole and agreeing, and a payment alone: both may be published. The deployment's partial verdict holds nothing back.
  assert.deepEqual([holds(order), holds(proofOf())], [[], []]);
  const unread = { read: false, why: "timeout" } as const;
  assert.deepEqual(holds(order, { events: unread }), ["ledger-unchecked", "merchant-unchecked"]);
  assert.deepEqual(holds(proofOf(), { events: unread }), ["ledger-unchecked"]);
  assert.deepEqual(holds(proofOf({ merchant: merchantOf(sim, id, { asked: "1" }) })), ["merchant-differs"]);
  assert.deepEqual(holds(order, { executable: { read: true, value: "f".repeat(64) } }), ["deployment-differs"]);
  assert.deepEqual(holds(order, { network: { read: true, value: Networks.PUBLIC } }), ["ledger-differs", "deployment-differs", "merchant-unchecked"]);
  const dead = { network: unread, invoice: unread, events: unread, feeBps: unread, executable: unread };
  assert.deepEqual(holds(order, dead), ["ledger-unchecked", "merchant-unchecked"]);
  // An invoice read whole that is not paid, or was paid in part and sent back: said to be unpaid, not unread.
  const open = vaultOf();
  const refunded = vaultOf();
  refunded.sim.pay(refunded.id, 40_000_000n);
  refunded.sim.refund(refunded.id, 40_000_000n);
  for (const [one, status] of [[open, "awaiting"], [refunded, "refunded"]] as const) {
    const made = receipt(proofOf(), verifyProof(proofOf(), evidenceOf(one.sim, one.id), DEPLOYMENT, NOW));
    assert.deepEqual([made.ledger.invoice?.status, made.verdicts.ledger, holdsOf(made)], [status, "PARTIAL", ["ledger-not-paid"]]);
  }
  // Unpaid and partly unread: both reasons.
  const unpaidUnread = receipt(proofOf(), verifyProof(proofOf(), evidenceOf(open.sim, open.id, { feeBps: unread, events: unread }), DEPLOYMENT, NOW));
  assert.deepEqual(holdsOf(unpaidUnread), ["ledger-not-paid", "ledger-unchecked"]);
});

// --- P04: one allowlist for the screen, the print and the file ----------------------------------

/** Every key a receipt may have, at each place in it. A key that is not listed for its place is one the receipt does not name. */
const RECEIPT_KEYS: Record<string, string[]> = {
  "": ["schema", "id", "basis", "network", "vault", "invoice", "asset", "checkedAt", "ledger", "merchant", "deployment", "verdicts", "timeline", "checks", "coverage", "reading", "horizon"],
  ledger: ["invoice", "payments", "settlement", "feeBps"],
  "ledger.invoice": ["status", "asked", "received", "refunded", "paidOut", "source"],
  "ledger.payments[]": ["amount", "ledger", "tx", "source"],
  "ledger.settlement": ["tx", "ledger", "paidAt", "net", "fee", "payout", "source"],
  merchant: ["product", "currency", "asked", "state", "entitlements", "deliveries", "acknowledgedAt", "fulfilledAt", "review", "event", "recordedAt"],
  "merchant.event": ["id", "tx", "ledger", "paidAt", "asked", "net", "fee"],
  deployment: ["runs", "build", "kind", "tag", "role"],
  verdicts: ["ledger", "merchant", "deployment"],
  "timeline[]": ["key", "mark"],
  "checks[]": ["layer", "key", "status", "source", "why", "expected", "found"],
  coverage: ["checks", "agree", "differ", "unchecked", "horizonDiffers"],
  reading: ["rpc", "archive", "gaps", "fromArchive", "merchantSnapshotAt"],
  "reading.archive": ["state", "ranges", "recordedAt"],
  horizon: ["askedAt", "transactions"],
  "horizon.transactions[]": ["of", "tx", "status", "why", "successful", "ledger", "closedAt", "amount", "fee", "differs", "expected", "found"],
};

/** Walks a receipt as it was written to its file and checks the keys of every object in it against the place it is in. */
function receiptShape(value: unknown, at = ""): void {
  if (Array.isArray(value)) {
    for (const item of value) receiptShape(item, `${at}[]`);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  const keys = RECEIPT_KEYS[at];
  assert.ok(keys !== undefined, `the export has an object where the receipt names none: ${at}`);
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), `the export's ${at || "top"} has other keys than the receipt names there`);
  for (const [key, inner] of Object.entries(value)) receiptShape(inner, at === "" ? key : `${at}.${key}`);
}

test("P04 the receipt is made field by field: nothing private reaches the JSON, the screen or the print", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  // A proof and its evidence with things in them a receipt must not repeat: the payer, and fields no proof should have had, at every depth.
  const loud = { ...proofOf({ id: `o${"1".repeat(24)}`, merchant: merchantOf(sim, id) }), orderId: "5e".repeat(16), download: "/shop-api/orders/5e5e/download", signature: "t=1,v1=SENTINEL" } as OrderProof;
  Object.assign(loud.merchant as object, { webhookBody: "SENTINEL body", payLink: "https://shop.example/pay/?SENTINEL" });
  Object.assign((loud.merchant as MerchantRecord).event as object, { signature: "t=2,v1=SENTINEL", body: "SENTINEL raw body", payer: PAYER, order_id: "5e".repeat(16) });
  const evidence = evidenceOf(sim, id);
  assert.ok(evidence.events.read && evidence.events.value.transfers.every((transfer) => transfer.from === PAYER));
  const report = verifyProof(loud, evidence, DEPLOYMENT, NOW);
  const made = receipt(loud, report);
  const file = receiptText(made);
  const page = draw(loud, report);
  for (const text of [file, page]) {
    for (const secret of [PAYER, "SENTINEL", "5e5e", "shop-api", "/download", "payLink", "signature", "webhookBody", "/pay/", "order_id", '"body"']) assert.ok(!text.includes(secret), secret);
  }
  // The file is the receipt and only the receipt: every key, at every depth, is one the receipt names in that place.
  receiptShape(JSON.parse(file));
  assert.deepEqual(JSON.parse(file), made);
  assert.deepEqual([made.schema, made.id, made.coverage], ["waybill-public-receipt/4", loud.id, { checks: 15, agree: 14, differ: 0, unchecked: 1, horizonDiffers: 0 }]);
  // The order's five steps are in the file, and the page draws those and no others.
  assert.deepEqual(made.timeline?.map((one) => `${one.key}:${one.mark}`), ["opened:done", "payment:done", "settled:done", "webhook:done", "shipped:done"]);
  assert.deepEqual([...page.matchAll(/<li data-p="(\w+)">/g)].map(([, mark]) => mark), made.timeline?.map((one) => one.mark));

  // The screen draws that same object, and offers no way to a file: the only links are the explorer's.
  for (const [, href] of page.matchAll(/href="([^"]+)"/g)) assert.match(href as string, /^https:\/\/stellar\.expert\/explorer\/testnet\/(tx|contract)\//);
  assert.doesNotMatch(page, /\sdownload=|<button|<form|<input/);
  assert.ok(page.includes(en("proof.rights.note")));
  // Every hash and every amount on the screen is one the file holds: the page shows nothing the export leaves out.
  const hashes = [...page.matchAll(/title="([0-9a-f]{64})"/g)].map(([, hash]) => hash as string);
  assert.ok(hashes.length >= 2);
  for (const hash of hashes) assert.ok(file.includes(hash), hash);
  const amounts = new Set([...file.matchAll(/"(\d+)"/g)].map(([, units]) => `${money(BigInt(units as string))} XLM`));
  const shown = [...page.matchAll(/([\d,]+\.\d+) XLM/g)].map(([whole]) => whole as string);
  assert.ok(shown.length >= 4);
  for (const one of shown) assert.ok(amounts.has(one), `${one} is on the page and not in the file`);
  // And the other way: what the file holds of the payment is on the page.
  for (const hash of [made.ledger.settlement?.tx, made.ledger.payments[0]?.tx]) assert.ok(page.includes(`title="${hash}"`));
  const view = readFileSync("web/components/proof-receipt.tsx", "utf8");
  assert.match(view, /export function ReceiptView\(\{ receipt \}: \{ receipt: PublicReceipt \}\)/);
  assert.doesNotMatch(view, /OrderProof|OrderModel|LedgerEvidence|proofs\.json|fetch\(|localStorage|downloadUrl/);
  // The print is that screen: the style sheet takes the buttons and the way back away, and adds nothing.
  const css = readFileSync("web/styles/app.css", "utf8");
  assert.match(css, /@media print \{\s*\.proof__actions,\s*\.proof__line \.btn,\s*\.proof__back,\s*\.proof \.lab__real \{\s*display: none;/);
  const shell = readFileSync("web/components/proof.tsx", "utf8");
  // What is exported and printed is the published proof's own receipt, and never the control's.
  assert.match(shell, /const own = control === null \? receipt : null;/);
  assert.match(shell, /new Blob\(\[receiptText\(own\)\], \{ type: "application\/json" \}\)/);
  assert.equal(shell.match(/receiptText\(/g)?.length, 1);
  assert.equal(shell.match(/aria-disabled=\{own === null\}/g)?.length, 2);
  assert.match(shell, /<ReceiptView receipt=\{receipt\} \/>/);
  assert.equal(shell.match(/window\.print\(\)/g)?.length, 1);
});

test("P04 a refund names nobody: the receipt and the page show what was sent back, not to whom", () => {
  const { sim, id } = vaultOf();
  // Paid in part, then sent back whole by the owner.
  sim.pay(id, 40_000_000n);
  sim.refund(id, 40_000_000n);
  const evidence = evidenceOf(sim, id);
  // The vault's own event says where the refund went: the payer.
  assert.ok(evidence.events.read && evidence.events.value.own.some((event) => event.topics[0] === "invoice_refunded" && JSON.stringify(event.data, (_, value) => (typeof value === "bigint" ? value.toString() : value)).includes(PAYER)));
  const report = verifyProof(proofOf(), evidence, DEPLOYMENT, NOW);
  const made = receipt(proofOf(), report);
  const file = receiptText(made);
  const page = drawn(made);
  assert.deepEqual([made.ledger.invoice?.status, made.ledger.invoice?.refunded], ["refunded", "40000000"]);
  assert.ok(page.includes(en("proof.f.refunded")) && page.includes("4.00 XLM"));
  for (const text of [file, page]) assert.ok(!text.includes(PAYER), "the refund's recipient");
  receiptShape(JSON.parse(file));
});

/** Every file of this repository a page pulls in, by following its imports. Type-only imports are gone before bundling. */
function reachable(entry: string): string[] {
  const seen = new Set<string>();
  const queue = [normalize(entry)];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.endsWith(".json")) continue;
    for (const [, only, target] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(type\s)?[^;]*?"(\.[^"]+)";/gm)) {
      if (only !== undefined) continue;
      const next = normalize(join(dirname(file), target as string));
      assert.ok(existsSync(next), `${file} imports ${target}, which is not there`);
      queue.push(next);
    }
  }
  return [...seen].map((file) => file.replaceAll("\\", "/")).sort();
}

test("P04 the page reads the link's id and nothing else from it, sends it nowhere, and bundles no shop or publisher code", () => {
  const shell = readFileSync("web/components/proof.tsx", "utf8");
  // One thing is read from the address, and it goes through the one check of what an id is.
  assert.equal(shell.match(/\.get\(/g)?.length, 1);
  assert.match(shell, /return <ProofFor asked=\{useSearchParams\(\)\.get\("id"\)\} \/>;/);
  assert.match(shell, /findProof\(PUBLISHED\.proofs, proofIdFrom\(asked\)\)/);
  // What was asked for is not shown back, and no request carries it: the reads name the vault and the invoice.
  assert.doesNotMatch(shell, /\{asked\}|fetch\(|XMLHttpRequest|localStorage|sessionStorage|document\.cookie|sendBeacon/);
  const reads = readFileSync("web/lib/proof-read.ts", "utf8");
  assert.match(reads, /vaultRecording\(proof\.vault\)/);
  assert.doesNotMatch(reads, /proof\.id|fetch\(|localStorage|method:/);
  assert.match(shell, /void followProof\(proof, \(answer\) => \{/);
  // The second server is asked for a transaction by its hash, and for its own front page when it has none, with a plain read, and is told nothing else.
  const second = readFileSync("web/lib/horizon.ts", "utf8");
  assert.equal(second.match(/fetch\(/g)?.length, 1);
  assert.match(second, /fetch\(`\$\{HORIZON\}\$\{path\}`, \{ signal: AbortSignal\.timeout\(LIMIT_MS\) \}\)/);
  assert.deepEqual([...second.matchAll(/await get\((.*?)\);/g)].map(([, path]) => path), ["`/transactions/${hash}/operations?join=transactions&limit=200`", '"/"']);
  assert.doesNotMatch(second, /proof\.id|method:|body:|headers|localStorage/);

  const files = reachable("web/components/proof.tsx");
  // The proofs, their schema, the verifier and what it is built on. No shop server, no publisher, no lab, nothing of Node's.
  for (const needed of ["web/lib/proofs.json", "web/lib/proof.ts", "packages/shop/src/proof.ts", "packages/reconciler/src/verify.ts", "packages/release/src/deployment.ts", "packages/release/src/ledger.ts", "deployments/testnet.json", "web/lib/horizon.ts", "web/lib/witness.ts"]) {
    assert.ok(files.includes(needed), `${needed} is not part of the page`);
  }
  for (const kept of ["web/lib/shop.ts", "web/components/shop.tsx", "packages/shop/src/publish.ts", "packages/shop/src/orders.ts", "packages/shop/src/shop.ts", "packages/shop/src/lab.ts", "packages/shop/src/sim.ts", "packages/release/src/evidence.ts", "packages/reconciler/src/delivery.ts"]) {
    assert.ok(!files.includes(kept), `${kept} is bundled with the proof page`);
  }
  for (const file of files.filter((one) => !one.endsWith(".json"))) assert.doesNotMatch(readFileSync(file, "utf8"), /from\s+"node:|require\(/, `${file} imports a Node module`);
  assert.doesNotMatch(readFileSync("packages/shop/src/proof.ts", "utf8"), /^import /m);
});

test("P04 what the address asks for is never drawn back: a hostile or unknown id shows the list and a fixed line, and a published one its own page, named for what it is", async () => {
  const { ProofFor } = (await import(String("../components/proof.tsx"))) as { ProofFor: View };
  const page = (asked: string | null) => renderToStaticMarkup(React.createElement(ProofFor, { asked })).replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
  const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(loaded.ok);
  const sentinels = ["SENTINEL-QUERY<b>x</b>", `o${"0".repeat(23)}Z`, "5e".repeat(16), "../../shop-api/orders/5e5e/download", `${loaded.proofs.proofs[0]?.id}&download=1`, "javascript:alert(1)"];
  for (const asked of [...sentinels, `o${"0".repeat(24)}`]) {
    const drawn = page(asked);
    assert.ok(!drawn.includes(asked) && !drawn.includes(encodeURIComponent(asked)), `the page drew back ${asked}`);
    assert.doesNotMatch(drawn, /SENTINEL|shop-api|download=|javascript:/);
    // A fixed line says no proof has that id, and the published ones are listed by their own ids.
    assert.ok(drawn.includes(en("proof.none")) && drawn.includes(en("proof.index")));
    // Outside a build the link component leaves out the closing slash the built site serves the page at.
    for (const one of loaded.proofs.proofs) assert.match(drawn, new RegExp(`href="/proof/?\\?id=${one.id}"`), one.id);
  }
  // With no id at all: the list, and no complaint.
  assert.ok(!page(null).includes(en("proof.none")) && page(null).includes(en("proof.index")));
  // A published id opens its own page. A payment alone is headed as a payment, an order and a simulation as an order.
  for (const one of loaded.proofs.proofs) {
    const drawn = page(one.id);
    const kind = one.basis === "fixture" ? "fixture" : one.merchant === null ? "ledger" : "order";
    assert.ok(drawn.includes(`<h1>${en(kind === "ledger" ? "proof.title.payment" : "proof.title")}</h1>`), one.id);
    assert.ok(drawn.includes(en(`proof.kind.${kind}`)) && !drawn.includes(en("proof.none")));
  }
  assert.doesNotMatch(STRINGS.id["proof.title.payment"] as string, /pesanan/);
});

test("P04 every line of the proof page is written in English and in Indonesian, and none is left over", () => {
  // The page's lines, those the model picks for it (a layer's reasons, the note under a settlement, the result in a line),
  // and those the judge page draws of a proof.
  const sources = ["web/components/proof.tsx", "web/components/proof-receipt.tsx", "web/lib/proof.ts", "web/lib/witness.ts", "web/components/judge.tsx", "web/lib/judge.ts"].map((file) => readFileSync(file, "utf8")).join("\n");
  const used = new Set<string>();
  for (const [, key] of sources.matchAll(/"((?:proof|common|lab|shop|status|order|views|pay)\.[\w.-]+)"/g)) used.add(key as string);
  for (const layer of ["ledger", "merchant", "deployment"]) used.add(`proof.layer.${layer}`);
  for (const word of ["VERIFIED", "PARTIAL", "MISMATCH", "UNAVAILABLE", "MATCH"]) used.add(`proof.verdict.${word}`).add(`proof.verdict.${word}.fine`);
  for (const kind of ["fixture", "ledger", "order"]) used.add(`proof.kind.${kind}`);
  for (const status of ["pass", "mismatch", "unavailable"]) used.add(`proof.status.${status}`);
  const keys = ["network", "invoice", "asset", "transfers", "total", "paid", "payout", "fee", "order-amount", "event", "event-amounts", "entitlement", "dep-network", "dep-code", "dep-release"];
  for (const key of keys) used.add(`proof.check.${key}`);
  const whys = ["unread", "other-network", "no-invoice", "not-paid", "no-events", "no-event", "fixture", "not-listed", "unattested", "release-unchecked", "before-rpc", "archive-unavailable", "archive-gap", "archive-short", "recorded", "unnamed"];
  for (const why of whys) used.add(`proof.why.${why}`);
  for (const layer of ["ledger", "merchant", "deployment"]) used.add(`proof.waiting.${layer}`);
  for (const why of ["unread", "not-held", "no-transfer"]) used.add(`proof.horizon.${why}`);
  for (const of of ["payment", "settlement", "event"]) used.add(`proof.horizon.${of}`);
  for (const result of ["succeeded", "failed"]) used.add(`proof.horizon.result.${result}`);
  // Every check and every reason the verifier can give has its line.
  const model = readFileSync("web/lib/proof.ts", "utf8");
  assert.deepEqual([...model.slice(model.indexOf("export type CheckKey"), model.indexOf("/** Why a check")).matchAll(/\| "([\w-]+)"/g)].map(([, key]) => key), keys);
  assert.deepEqual([...model.slice(model.indexOf("export type Why"), model.indexOf("export interface Check")).matchAll(/\| "([\w-]+)"/g)].map(([, why]) => why), whys);

  assert.ok(used.size > 120, `only ${used.size} keys were found`);
  // Words that are the same in both languages: names of things, not sentences left untranslated.
  const same = new Set(["proof.src.ledger", "proof.src.fixture", "proof.src.horizon", "proof.horizon.payment", "proof.horizon.inLedger", "proof.layer.ledger", "proof.layer.deployment", "proof.f.vault", "proof.f.status", "proof.f.payment"]);
  for (const key of used) {
    for (const lang of ["en", "id"] as const) assert.ok((STRINGS[lang][key] ?? "").length > 0, `${key} is missing in ${lang}`);
    if (key.startsWith("proof.") && !same.has(key)) assert.notEqual(STRINGS.en[key], STRINGS.id[key], `${key} is the same text in both languages`);
    const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
    assert.deepEqual(names(STRINGS.id[key] as string), names(STRINGS.en[key] as string), key);
  }
  assert.deepEqual(Object.keys(STRINGS.en).filter((key) => key.startsWith("proof.") && !used.has(key)), []);
  // The page says, in both languages, that a simulation is one, and that a proof opens no file.
  for (const lang of ["en", "id"] as const) {
    assert.match(STRINGS[lang]["proof.simulated"] ?? "", /imula/i);
    assert.match(STRINGS[lang]["proof.verdict.MATCH.fine"] ?? "", /fixture/i);
  }
  // The header's link to the page.
  assert.match(readFileSync("web/components/ui.tsx", "utf8"), /href="\/proof\/" aria-current=\{here\("proof"\)\}/);
});

// --- R01–R08 (stage 3H): the published order proof once testnet's RPC has dropped its ledgers -------
//
// The real proof of the demo shop's first order, checked against the recording its vault was copied
// from (`history/replay/`, named by its SHA-256 in replay.test.ts) through an RPC that serves that
// recording from a chosen first ledger. No network: the boundary is whatever getHealth is made to say.
// The invoice's state is the one the proof names (asked, received and paid out in full); the fee rate
// is the vault's 50 basis points; the code is the manifest's build for the vault.

const LIVE_ID = "occ6d7d8d9a61b9d7333b169c";
/**
 * What testnet's RPC said of itself on 21 Dec 2026, 09:28 UTC (getHealth, read once by hand). The
 * window is a reference for where the boundary falls, not a promise: the code reads `oldestLedger`.
 */
const SEEN = { oldestLedger: 6_243_386, latestLedger: 6_364_345, ledgerRetentionWindow: 120_960 };
/** The ledgers of the order's events: opened, paid by a transfer, settled and marked paid in one transaction. */
const OPENED = 6_360_047;
const PAID_IN = 6_360_051;
const SETTLED = 6_360_053;
/** `fetchEvents` reads from ten ledgers after the RPC's oldest, clear of the edge. */
const MARGIN = 10;

function liveCase() {
  const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(loaded.ok);
  // The old address keeps opening the same proof: the id is looked up exactly, and nothing about the RPC takes part.
  const proof = findProof(loaded.proofs, proofIdFrom(LIVE_ID));
  assert.ok(proof !== null && proof.merchant !== null && proof.merchant.event !== null);
  const replay = parseRecording(JSON.parse(readFileSync("history/replay/CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5.json", "utf8")));
  assert.ok(replay !== null && replay.vault === proof.vault && replay.networkPassphrase === proof.network);
  const event = proof.merchant.event;
  const invoice: Invoice = { asset: proof.asset, amount: BigInt(event.asked), received: BigInt(event.asked), refunded: 0n, paidOut: BigInt(event.net) + BigInt(event.fee), expiresAt: 0n, metaHash: Buffer.alloc(32), status: "Paid" };
  const build = DEPLOYMENT.contracts.find((one) => one.id === proof.vault)?.build ?? null;
  // The payer is in the recording's transfer. No receipt, page or line may hold it.
  const payer = recordedEvents(replay).transfers.map(parseTransfer).find((one) => one !== null)?.from as string;
  assert.match(payer, /^G[A-Z2-7]{55}$/);
  return { proof, replay, invoice, build, payer };
}
type Live = ReturnType<typeof liveCase>;

/**
 * testnet's RPC as `servedFrom` plays it, from `oldest` on, with getHealth answering as the real one
 * does. By default the latest ledger is where the window seen on 21 Dec puts it; offline, getHealth fails.
 */
function retained(recording: Recording, oldest: number, latest = oldest + SEEN.ledgerRetentionWindow - 1, offline = false): Vault {
  const vault = servedFrom(recording, () => oldest, latest);
  (vault.chain.server as unknown as { getHealth: () => Promise<unknown> }).getHealth = async () => {
    if (offline) throw new Error("fetch failed");
    return { status: "healthy", oldestLedger: oldest, latestLedger: latest, ledgerRetentionWindow: SEEN.ledgerRetentionWindow };
  };
  return vault;
}

const CHECKED_AT = "2026-12-28T04:00:00.000Z";

/** The page's check of the live proof, with its events read through `vault` and `archive`. */
async function checkLive(live: Live, vault: Vault, archive?: () => Promise<Recording | null>, more: { proof?: OrderProof; invoice?: Partial<Invoice> } = {}) {
  const proof = more.proof ?? live.proof;
  const evidence = await gather({
    network: async () => NETWORK,
    invoice: async () => ({ ...live.invoice, ...more.invoice }),
    events: () => loadInvoiceEvents(vault, BigInt(proof.invoice), archive),
    feeBps: async () => 50,
    executable: async () => live.build,
  });
  const report = verifyProof(proof, evidence, DEPLOYMENT, Date.parse(CHECKED_AT));
  return { evidence, report, made: receiptOf(proof, report, CHECKED_AT) };
}

/** Every check of a receipt as "status source why", by key. */
const linesOf = (made: PublicReceipt) => Object.fromEntries(made.checks.map((one) => [one.key, `${one.status} ${one.source} ${one.why}`]));
/** The live proof read whole from testnet: the shape every case below is told apart from. */
const WHOLE: Record<string, string> = {
  network: "pass ledger null",
  invoice: "pass ledger null",
  asset: "pass ledger null",
  transfers: "pass ledger null",
  total: "pass ledger null",
  paid: "pass ledger null",
  payout: "pass ledger null",
  fee: "pass ledger null",
  "order-amount": "pass merchant null",
  event: "pass merchant null",
  "event-amounts": "pass merchant null",
  entitlement: "pass merchant null",
  "dep-network": "pass ledger null",
  "dep-code": "pass ledger null",
  "dep-release": "unavailable manifest release-unchecked",
};
const reasonsOf = (made: PublicReceipt, layer: "ledger" | "merchant" | "deployment") => partialReasons(made, layer).map((one) => [one.key, one.values, one.at]);
const cards = (made: PublicReceipt) => renderToStaticMarkup(React.createElement(Verdicts, { receipt: made })).replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
const fill = (key: string, values: Record<string, string | number>) => Object.entries(values).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), en(key));
const at = (iso: string) => when("en", Date.parse(iso), true);
/** Holds what a receipt must never carry, wherever it is shown. */
function privateFree(live: Live, made: PublicReceipt) {
  const file = receiptText(made);
  receiptShape(JSON.parse(file));
  // The deployment's panel speaks of a release's signature as a word; no signature's value is anywhere.
  for (const text of [file, drawn(made)]) for (const secret of [live.payer, "shop-api", "/download", "v1=", "order_id", "orderId", "webhookBody"]) assert.ok(!text.includes(secret), secret);
}

test("R01 the RPC as seen on 21 Dec: the ledger read again and the shop's record held apart as a dated snapshot; the release needs the CLI", async () => {
  const live = liveCase();
  // getHealth's window agrees with its first and latest ledger that day: 120960 ledgers, both ends counted.
  assert.equal(SEEN.latestLedger - SEEN.oldestLedger + 1, SEEN.ledgerRetentionWindow);
  const { made } = await checkLive(live, retained(live.replay, SEEN.oldestLedger, SEEN.latestLedger), async () => live.replay);
  assert.deepEqual(made.verdicts, { ledger: "VERIFIED", merchant: "VERIFIED", deployment: "PARTIAL" });
  assert.deepEqual(linesOf(made), WHOLE);
  // The read reached back to the invoice's opening, so the recording was not asked for.
  assert.deepEqual(made.reading, { rpc: [SEEN.oldestLedger + MARGIN, SEEN.latestLedger], archive: { state: "not-needed", ranges: [], recordedAt: null }, gaps: [], fromArchive: [], merchantSnapshotAt: "2026-12-21T05:30:58Z" });
  assert.deepEqual([holdsOf(made), restsOnRecording(made), settlementNote(made)], [[], false, null]);
  // The ledger is read again; the merchant's record is a snapshot of the day the proof was made.
  assert.deepEqual([stampOf(made, "ledger"), stampOf(made, "merchant"), stampOf(made, "deployment")], [{ kind: "reread", at: CHECKED_AT }, { kind: "snapshot", at: "2026-12-21T05:30:58Z" }, null]);
  const shown = cards(made);
  assert.ok(shown.includes(fill("proof.reread", { time: at(CHECKED_AT) })) && shown.includes(fill("proof.snapshot", { time: at("2026-12-21T05:30:58Z") })));
  // The deployment is partial because who built the code is the CLI's to check. The reason is in the receipt as before.
  assert.deepEqual(reasonsOf(made, "deployment"), [["proof.why.release-unchecked", {}, null]]);
  assert.deepEqual([reasonsOf(made, "ledger"), reasonsOf(made, "merchant")], [[], []]);
  // Its card says how many checks were made and which one is left, once, and still says Partial: the verdict is the same one.
  assert.ok(shown.includes(`<b data-v="PARTIAL" data-left="signature">${fill("proof.left.count", { agree: 2, checks: 3 })}</b><small>${en("proof.left.signature")}</small></dd>`));
  assert.match(en("proof.left.signature"), /^Partial: /);
  assert.match(STRINGS.id["proof.left.signature"] as string, new RegExp(`^${STRINGS.id["proof.verdict.PARTIAL"]}: `));
  privateFree(live, made);
});

test("R02 the opening is older than the RPC serves and the payment is still read: only the opening comes from the recording, and the shop's record stays verified", async () => {
  const live = liveCase();
  const oldest = OPENED - MARGIN + 3; // the first ledger read is 6360050: past the opening, before the payment
  const { made } = await checkLive(live, retained(live.replay, oldest), async () => live.replay);
  // The payment, the settlement, the payout, the fee and the shop's event were all served by the RPC and say so.
  // Only the total rests on the recording: it needs every event back to the opening.
  assert.deepEqual(linesOf(made), { ...WHOLE, total: "pass recorded recorded" });
  assert.deepEqual(made.verdicts, { ledger: "PARTIAL", merchant: "VERIFIED", deployment: "PARTIAL" });
  assert.deepEqual([made.ledger.payments.map((one) => one.source), made.ledger.settlement?.source], [["ledger"], "ledger"]);
  // Which part came from where: the RPC from 6360050 on, the opening's ledger from the recording, joined without a gap.
  assert.deepEqual(made.reading, { rpc: [oldest + MARGIN, oldest + SEEN.ledgerRetentionWindow - 1], archive: { state: "used", ranges: [[OPENED, 6_361_081]], recordedAt: live.replay.recordedAt }, gaps: [], fromArchive: [OPENED], merchantSnapshotAt: "2026-12-21T05:30:58Z" });
  assert.deepEqual(reasonsOf(made, "ledger"), [["proof.partial.archive", { from: oldest + MARGIN }, live.replay.recordedAt]]);
  assert.deepEqual(holdsOf(made), ["ledger-unchecked"]);
  // The notes are true of each event: nothing under the payment or the settlement says it came from a recording.
  const page = drawn(made);
  assert.equal(settlementNote(made), null);
  assert.ok(!page.includes(en("proof.recorded")));
  assert.ok(page.includes(fill("proof.partial.archive", { from: oldest + MARGIN, at: at(live.replay.recordedAt) })));
  assert.ok(restsOnRecording(made));

  // The same boundary with no recording at hand: the total is unchecked, and the reason says what is missing.
  // Here getHealth still says it keeps 120960 ledgers while its first to latest ledger span 50001: a
  // boundary worked out from that number would fall 70959 ledgers earlier and reach the opening. The read goes
  // by `oldestLedger`, ten ledgers clear of it, and by nothing else.
  const latest = oldest + 50_000;
  assert.notEqual(latest - SEEN.ledgerRetentionWindow + 1, oldest);
  const alone = (await checkLive(live, retained(live.replay, oldest, latest))).made;
  assert.deepEqual(alone.reading.rpc, [oldest + MARGIN, latest]);
  assert.deepEqual(linesOf(alone), { ...WHOLE, total: "unavailable null before-rpc" });
  assert.deepEqual([alone.verdicts.ledger, alone.verdicts.merchant, alone.reading.archive?.state], ["PARTIAL", "VERIFIED", "none"]);
  assert.deepEqual(reasonsOf(alone, "ledger"), [["proof.partial.beforeRpc", { from: oldest + MARGIN }, null]]);

  // The payment's ledger dropped as well, the settlement still served: the transfer comes from the recording, the paid event does not.
  const later = (await checkLive(live, retained(live.replay, PAID_IN - MARGIN + 1), async () => live.replay)).made;
  assert.deepEqual(linesOf(later), { ...WHOLE, transfers: "pass recorded recorded", total: "pass recorded recorded" });
  assert.deepEqual([later.verdicts.merchant, later.ledger.payments.map((one) => one.source), later.ledger.settlement?.source, later.reading.fromArchive], ["VERIFIED", ["recorded"], "ledger", [OPENED, PAID_IN]]);
  // Said once, under the payment: the settlement was read from the RPC and has no note.
  assert.deepEqual([drawn(later).split(en("proof.recorded")).length - 1, settlementNote(later)], [1, null]);
  for (const one of [made, alone, later]) privateFree(live, one);
});

test("R03 every event only in the recording: joined to the RPC it agrees and is partial throughout; with the frozen copy and a later RPC it has a gap (the reference of fc3075b)", async () => {
  const live = liveCase();
  // The RPC begins after the settlement, and the recording reaches on to where it begins.
  const oldest = 6_361_000;
  const { made } = await checkLive(live, retained(live.replay, oldest), async () => live.replay);
  const recorded = "pass recorded recorded";
  const onRecording = { ...WHOLE, transfers: recorded, total: recorded, payout: recorded, fee: recorded, event: recorded, "event-amounts": recorded, entitlement: recorded };
  assert.deepEqual(linesOf(made), onRecording);
  assert.deepEqual(made.verdicts, { ledger: "PARTIAL", merchant: "PARTIAL", deployment: "PARTIAL" });
  assert.deepEqual([made.reading.fromArchive, made.reading.gaps, holdsOf(made)], [[OPENED, PAID_IN, SETTLED], [], ["ledger-unchecked", "merchant-unchecked"]]);
  assert.deepEqual(reasonsOf(made, "merchant"), [["proof.partial.merchant", {}, null]]);
  assert.equal(settlementNote(made), "proof.recorded");
  // The payment and the settlement both come from the recording: the page says so once, under the settlement.
  assert.equal(drawn(made).split(en("proof.recorded")).length - 1, 1);
  // Each card says why: the ledger names the first ledger read and the recording's date, the merchant what it was held against.
  const shown = cards(made);
  assert.ok(shown.includes(fill("proof.partial.archive", { from: oldest + MARGIN, at: at(live.replay.recordedAt) })) && shown.includes(en("proof.partial.merchant")));

  // After 28 Dec, with the copy that stopped at 6361081: everything it holds still agrees, and the stretch nobody read is named.
  const far = 6_481_100;
  const gapped = (await checkLive(live, retained(live.replay, far), async () => live.replay)).made;
  assert.deepEqual(linesOf(gapped), { ...onRecording, total: "unavailable null archive-gap" });
  assert.deepEqual(gapped.verdicts, { ledger: "PARTIAL", merchant: "PARTIAL", deployment: "PARTIAL" });
  // The counts fc3075b's reference gives for this case: 13 agree, 2 unchecked, none differ, of 15.
  assert.deepEqual(gapped.coverage, { checks: 15, agree: 13, differ: 0, unchecked: 2, horizonDiffers: 0 });
  assert.deepEqual(gapped.reading.gaps, [[6_361_082, far + MARGIN - 1]]);
  assert.deepEqual(reasonsOf(gapped, "ledger"), [
    ["proof.partial.archive", { from: far + MARGIN }, live.replay.recordedAt],
    ["proof.partial.gap", { from: 6_361_082, to: far + MARGIN - 1 }, null],
  ]);
  assert.ok(cards(gapped).includes(fill("proof.partial.gap", { from: 6_361_082, to: far + MARGIN - 1 })));
  // A recording that runs on to the RPC's start closes the gap, and the total agrees again, on the recording.
  const joined = (await checkLive(live, retained(live.replay, far), async () => ({ ...live.replay, ranges: [[OPENED, far + MARGIN - 1]] }))).made;
  assert.deepEqual([linesOf(joined).total, joined.reading.gaps], [recorded, []]);
  for (const one of [made, gapped, joined]) privateFree(live, one);
  // How the stretches nobody read are found: every part of the span that no range covers, ends included.
  assert.deepEqual(unreadIn([[1, 5], [10, 12]], 3, 15), [[6, 9], [13, 15]]);
  assert.deepEqual([unreadIn([], 1, 3), unreadIn([[0, 100]], 3, 15), unreadIn([[1, 5]], 6, 5), unreadIn([[4, 4]], 3, 5)], [[[1, 3]], [], [], [[3, 3], [5, 5]]]);
});

test("R04 the RPC offline: every layer says it could not be read and offers to read again; the proof shown is still the one asked for", async () => {
  const live = liveCase();
  const failing = async (): Promise<never> => {
    throw new Error("fetch failed");
  };
  const evidence = await gather({
    network: failing,
    invoice: failing,
    events: () => loadInvoiceEvents(retained(live.replay, SEEN.oldestLedger, SEEN.latestLedger, true), 1n, async () => live.replay),
    feeBps: failing,
    executable: failing,
  });
  assert.deepEqual(evidence.events, { read: false, why: "fetch failed" });
  const made = receiptOf(live.proof, verifyProof(live.proof, evidence, DEPLOYMENT, Date.parse(CHECKED_AT)), CHECKED_AT);
  assert.deepEqual(made.verdicts, { ledger: "UNAVAILABLE", merchant: "UNAVAILABLE", deployment: "UNAVAILABLE" });
  assert.deepEqual([made.id, made.vault, made.invoice], [LIVE_ID, live.proof.vault, live.proof.invoice]);
  assert.deepEqual([made.reading.rpc, made.reading.archive, made.reading.merchantSnapshotAt], [null, null, "2026-12-21T05:30:58Z"]);
  // Nothing was read again, so the ledger carries no date; the merchant's record is still the snapshot it was.
  assert.deepEqual([stampOf(made, "ledger"), stampOf(made, "merchant")?.kind], [null, "snapshot"]);
  // The cards are drawn on the judge page too, whose button is "Read again": their reason names no button.
  for (const layer of ["ledger", "merchant"] as const) assert.deepEqual(reasonsOf(made, layer), [["proof.partial.unread", {}, null]]);
  assert.deepEqual(reasonsOf(made, "deployment")[0], ["proof.partial.unread", {}, null]);
  const shown = cards(made);
  assert.equal(shown.split(en("proof.partial.unread")).length - 1, 3);
  for (const lang of ["en", "id"] as const) assert.ok(!(STRINGS[lang]["proof.partial.unread"] as string).includes(STRINGS[lang]["proof.again"] as string), lang);
  assert.ok(!shown.includes(en("proof.again")) && !shown.includes(en("proof.why.unread")));
  // The proof page's own lines for each check still point at its Verify again button, which is right there.
  const page = drawn(made);
  assert.match(en("proof.why.unread"), /Verify again/);
  assert.ok(page.includes(`<small class="proof__why">${en("proof.why.unread")}</small>`));
  assert.ok(!shown.includes('data-stamp="reread"') && shown.includes('data-stamp="snapshot"'));
  privateFree(live, made);
});

test("R05 the recording cannot be had, or its loader fails: what the RPC served is kept, and each check left open says the recording is what is missing", async () => {
  const live = liveCase();
  // Every event older than the RPC serves, and the service gives nothing: unchecked, and why.
  const gone = (await checkLive(live, retained(live.replay, 6_361_000), async () => null)).made;
  const down = "unavailable null archive-unavailable";
  assert.deepEqual(linesOf(gone), { ...WHOLE, transfers: down, total: down, payout: down, fee: down, event: down, "event-amounts": down, entitlement: "unavailable merchant archive-unavailable" });
  assert.deepEqual([gone.verdicts.ledger, gone.verdicts.merchant, gone.reading.archive?.state, gone.ledger.settlement], ["PARTIAL", "PARTIAL", "unavailable", null]);
  assert.deepEqual(reasonsOf(gone, "ledger"), [["proof.partial.archiveDown", { from: 6_361_010 }, null]]);
  assert.equal(settlementNote(gone), "proof.settlement.down");
  assert.ok(drawn(gone).includes(en("proof.settlement.down")) && cards(gone).includes(fill("proof.partial.archiveDown", { from: 6_361_010 })));

  // A loader that throws, or gives a recording whose events do not decode, is a recording that could not be had.
  // The payment and the settlement the RPC served are kept and checked; only the total waits for the opening.
  const broken: Recording = { ...live.replay, own: live.replay.own.map((one) => ({ ...one, value: "AAAA" })) };
  for (const archive of [
    async () => {
      throw new Error("the service is down");
    },
    async () => broken,
  ]) {
    const { evidence, made } = await checkLive(live, retained(live.replay, OPENED - MARGIN + 3), archive);
    assert.ok(evidence.events.read, "the RPC's part was thrown away with the recording");
    assert.deepEqual(linesOf(made), { ...WHOLE, total: "unavailable null archive-unavailable" });
    assert.deepEqual([made.verdicts.ledger, made.verdicts.merchant, made.reading.archive, made.ledger.payments.map((one) => one.source)], ["PARTIAL", "VERIFIED", { state: "unavailable", ranges: [], recordedAt: null }, ["ledger"]]);
    privateFree(live, made);
  }
  // A recording of another vault is not used, and the reason is the same: no other order's events stand in.
  const other = (await checkLive(live, retained(live.replay, 6_361_000), async () => ({ ...live.replay, vault: VAULT }))).made;
  assert.deepEqual([other.reading.archive?.state, other.reading.fromArchive, linesOf(other).payout], ["unavailable", [], down]);
});

test("R06 a confirmed difference stays a mismatch while the rest is partial: a payout the vault does not hold across a gap, a shop's event the recording does not show", async () => {
  const live = liveCase();
  // Across the gap: the vault now says it paid out one unit more than the recorded paid event released.
  const off = (await checkLive(live, retained(live.replay, 6_481_100), async () => live.replay, { invoice: { paidOut: live.invoice.paidOut + 1n } })).made;
  assert.deepEqual([off.verdicts.ledger, linesOf(off).payout, linesOf(off).total], ["MISMATCH", "mismatch recorded null", "unavailable null archive-gap"]);
  assert.deepEqual([off.checks.find((one) => one.key === "payout")?.expected, off.checks.find((one) => one.key === "payout")?.found], ["20000001", "20000000"]);
  assert.ok(holdsOf(off).includes("ledger-differs"));
  // The card shows the mismatch and its meaning, and lists no partial reasons over it: the check that differs says what it is.
  const shown = cards(off);
  assert.ok(shown.includes(`<b data-v="MISMATCH">${en("proof.verdict.MISMATCH")}</b><small>${en("proof.verdict.MISMATCH.fine")}</small></dd>`));

  // On the recording: the shop's record names another transaction than the recorded paid event.
  const event = live.proof.merchant?.event as NonNullable<MerchantRecord["event"]>;
  const lied = { ...live.proof, merchant: { ...(live.proof.merchant as MerchantRecord), event: { ...event, tx: "ef".repeat(32) } } };
  const made = (await checkLive(live, retained(live.replay, 6_361_000), async () => live.replay, { proof: lied })).made;
  assert.deepEqual([made.verdicts.ledger, made.verdicts.merchant, linesOf(made).event, linesOf(made).entitlement], ["PARTIAL", "MISMATCH", "mismatch recorded null", "mismatch merchant null"]);
  assert.deepEqual(holdsOf(made), ["merchant-differs", "ledger-unchecked"]);
});

test("R07 every new line is in English and Indonesian with the same blanks, and the page's lede says when part of it is the recording's", () => {
  const added = [
    "proof.live.recorded",
    "proof.snapshot",
    "proof.reread",
    "proof.settlement.gap",
    "proof.settlement.down",
    "proof.why.before-rpc",
    "proof.why.archive-unavailable",
    "proof.why.archive-gap",
    "proof.why.recorded",
    "proof.partial.archive",
    "proof.partial.recorded",
    "proof.partial.merchant",
    "proof.partial.gap",
    "proof.partial.beforeRpc",
    "proof.partial.archiveDown",
    "proof.partial.archiveShort",
    "proof.partial.unread",
    "proof.why.archive-short",
    "proof.settlement.short",
  ];
  const blanks = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
  for (const key of added) {
    const [english, indonesian] = [STRINGS.en[key] as string, STRINGS.id[key] as string];
    assert.ok(english?.length > 0 && indonesian?.length > 0 && english !== indonesian, key);
    assert.deepEqual(blanks(indonesian), blanks(english), key);
  }
  // The ledger card's chip is drawn a few lines above the judge page's "Read again" button: it must not read as that button.
  for (const lang of ["en", "id"] as const) {
    const chip = (STRINGS[lang]["proof.reread"] as string).replace("{time}", "").toLowerCase();
    assert.ok(!chip.includes((STRINGS[lang]["judge.live.again"] as string).toLowerCase()), `${lang}: the chip reads like the judge page's button`);
  }
  // The label of a check that rests on the recording is the service's, not the recovery lab's replay.
  assert.deepEqual([STRINGS.en["proof.src.recorded"], STRINGS.id["proof.src.recorded"]], ["Service recording", "Rekaman layanan"]);
  assert.doesNotMatch(`${STRINGS.en["proof.src.recorded"]} ${STRINGS.id["proof.src.recorded"]}`, /replay|putar ulang/i);
  // No line promises when the RPC will drop anything: dates and durations stay in the operator's guide.
  for (const lang of ["en", "id"] as const) for (const key of added) assert.doesNotMatch(STRINGS[lang][key] as string, /\b(day|days|week|hari|minggu|Dec|Des|2026)\b/i, key);
  const shell = readFileSync("web/components/proof.tsx", "utf8");
  assert.match(shell, /const recorded = receipt !== null && restsOnRecording\(receipt\);/);
  assert.match(shell, /recorded \? "proof\.live\.recorded" : "proof\.live"/);
  // The page's sources name the service's recording beside testnet, once a receipt rests on it.
  assert.match(shell, /\{recorded \? <span className="lab__tag">\{t\("proof\.src\.recorded"\)\}<\/span> : null\}/);
  // `npm run proof:publish -- --check` reads the RPC alone: the address of the service is cleared before the module that
  // reads it (`web/lib/config.ts`, through `proof-read.ts`) is loaded, and nothing the command imports up front loads it.
  const script = readFileSync("scripts/proof.ts", "utf8");
  const cleared = script.indexOf("delete process.env.NEXT_PUBLIC_WAYBILL_API;");
  const loaded = script.indexOf('await import(String("../web/lib/proof-read.ts"))');
  assert.ok(cleared > 0 && loaded > cleared, "the service's address is cleared after the page's reads are loaded");
  for (const early of reachable("scripts/proof.ts")) assert.ok(!["web/lib/config.ts", "web/lib/proof-read.ts"].includes(early), `the command loads ${early} before it clears the address`);
});

test("R08 the recording was used and still lacks an event a check needs: the card says so, and nothing on the page says no recording reaches back", async () => {
  const live = liveCase();
  const recorded = "pass recorded recorded";
  const short = "unavailable null archive-short";
  /** A page that rests on the recording never also says that no recording reaches back to the events. */
  const consistent = (made: PublicReceipt) => {
    assert.equal(made.reading.archive?.state, "used");
    const page = drawn(made);
    for (const key of ["proof.why.before-rpc", "proof.partial.beforeRpc", "proof.settlement.old"]) assert.ok(!page.includes(en(key)), key);
    assert.ok(!page.includes("no recording reaches back"));
  };

  // The opening and the payment dropped, the settlement still served; the recording holds the opening but not the transfer.
  const oldest = PAID_IN - MARGIN + 1; // the first ledger read is 6360052
  const noTransfer = (await checkLive(live, retained(live.replay, oldest), async () => ({ ...live.replay, transfers: [] }))).made;
  assert.deepEqual(linesOf(noTransfer), { ...WHOLE, transfers: short, total: recorded });
  assert.deepEqual([noTransfer.verdicts.ledger, noTransfer.verdicts.merchant, noTransfer.reading.fromArchive, noTransfer.reading.gaps], ["PARTIAL", "VERIFIED", [OPENED], []]);
  assert.deepEqual(reasonsOf(noTransfer, "ledger"), [
    ["proof.partial.archiveShort", {}, null],
    ["proof.partial.archive", { from: oldest + MARGIN }, live.replay.recordedAt],
  ]);
  assert.ok(cards(noTransfer).includes(en("proof.partial.archiveShort")) && drawn(noTransfer).includes(en("proof.why.archive-short")));
  consistent(noTransfer);

  // The recording starts after the opening, and the RPC serves nothing of the invoice: everything else agrees on the recording.
  const late: Recording = { ...live.replay, ranges: [[OPENED + 3, 6_361_081]], own: live.replay.own.filter((one) => one.ledger >= OPENED + 3) };
  const opened = (await checkLive(live, retained(live.replay, 6_361_000), async () => late)).made;
  assert.deepEqual(linesOf(opened), { ...WHOLE, transfers: recorded, total: short, payout: recorded, fee: recorded, event: recorded, "event-amounts": recorded, entitlement: recorded });
  assert.deepEqual([opened.verdicts.ledger, opened.verdicts.merchant, opened.reading.fromArchive, opened.reading.gaps, settlementNote(opened)], ["PARTIAL", "PARTIAL", [PAID_IN, SETTLED], [], "proof.recorded"]);
  assert.deepEqual(reasonsOf(opened, "ledger"), [
    ["proof.partial.archive", { from: 6_361_010 }, live.replay.recordedAt],
    ["proof.partial.archiveShort", {}, null],
  ]);
  consistent(opened);

  // A recording that runs on to the RPC and still lacks the paid event: no settlement is shown, and its note says the recording does not hold it.
  const paid = recordedEvents(live.replay).own.find((one) => one.topics[0] === "invoice_paid" && one.topics[1] === BigInt(live.proof.invoice));
  assert.ok(paid !== undefined);
  const unpaid: Recording = { ...live.replay, own: live.replay.own.filter((one) => one.id !== paid.id) };
  const lacking = (await checkLive(live, retained(live.replay, 6_361_000), async () => unpaid)).made;
  assert.deepEqual(linesOf(lacking), { ...WHOLE, transfers: recorded, total: recorded, payout: short, fee: short, event: short, "event-amounts": short, entitlement: "unavailable merchant archive-short" });
  assert.deepEqual([lacking.ledger.settlement, settlementNote(lacking), reasonsOf(lacking, "merchant")], [null, "proof.settlement.short", [["proof.partial.archiveShort", {}, null]]]);
  assert.ok(drawn(lacking).includes(en("proof.settlement.short")));
  consistent(lacking);
  for (const one of [noTransfer, opened, lacking]) privateFree(live, one);
});

// --- V01–V09: before the ledger is read, the control, and the second public server ----------------
//
// What stands on the page while testnet is read is the published record, and it must not be taken for
// a result. The words around the verdicts may get kinder; the verdicts may not get stronger.

const VERDICT_WORDS = ["VERIFIED", "PARTIAL", "MISMATCH", "UNAVAILABLE", "MATCH"].map((word) => `proof.verdict.${word}`);
const clean = (markup: string) => markup.replaceAll("&#x27;", "'").replaceAll("&amp;", "&").replaceAll("&quot;", '"');
const { ControlWords, ProofFor, ProofPage } = (await import(String("../components/proof.tsx"))) as { ControlWords: View; ProofFor: View; ProofPage: View };
const opening = (asked: string | null) => clean(renderToStaticMarkup(React.createElement(ProofFor, { asked })));

test("V01 a proof's page shows the published record at once, under a label that calls it that, and no verdict on it", () => {
  const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(loaded.ok);
  for (const proof of loaded.proofs.proofs) {
    // The first drawing of the page, before any read has begun.
    const page = opening(proof.id);
    const fixture = proof.basis === "fixture";
    assert.ok(page.includes(en(fixture ? "proof.published.reading.fixture" : "proof.published.reading")) && page.includes(en("proof.published.unchecked")), proof.id);
    // Nothing has been checked, so no verdict stands on it: not as a word, not as a colour, and no check is listed.
    assert.doesNotMatch(page, /data-v=|data-status=|proof__checks|msg--good/, proof.id);
    for (const key of VERDICT_WORDS) assert.ok(!page.includes(`>${en(key)}<`), `${proof.id}: ${key}`);
    assert.ok(!page.includes(en("status.paid")), "the record's payment is not shown as the ledger's word");
    assert.equal(page.split(`<b data-waiting="true">${en("proof.waiting")}</b>`).length - 1, 3, proof.id);
    // There is no receipt to export, print or alter yet.
    for (const key of ["proof.export", "proof.print"]) assert.ok(page.includes(`aria-disabled="true">${en(key)}</button>`), key);
    assert.ok(!page.includes(en("proof.control")));
    // What the proof says is there, with the way to look at its transaction.
    const event = proof.merchant?.event ?? null;
    if (event === null) {
      assert.ok(page.includes(en("proof.published.alone")) && page.includes(en("proof.merchant.none")));
      continue;
    }
    const code = proof.merchant?.currency;
    for (const units of [event.asked, event.net, event.fee]) assert.ok(page.includes(`${money(BigInt(units))} ${code}`), `${proof.id}: ${units}`);
    // The shop's record is said to be unchecked, not "checked below".
    const copied = when("en", Date.parse(proof.merchant?.recordedAt ?? ""), true);
    assert.ok(page.includes(fill("proof.merchant.lede.unread", { time: copied })) && !page.includes(fill("proof.merchant.lede", { time: copied })));
    assert.equal(page.includes(`href="https://stellar.expert/explorer/testnet/tx/${event.tx}"`), !fixture, "a simulation names no transaction and links none");
  }
  // Both languages say that nothing is checked yet, and neither borrows a verdict's word for it.
  for (const lang of ["en", "id"] as const) {
    for (const key of ["proof.published.reading", "proof.published.unchecked", "proof.waiting", "proof.waiting.ledger", "proof.waiting.merchant", "proof.waiting.deployment", "proof.merchant.lede.unread"]) {
      assert.doesNotMatch(STRINGS[lang][key] as string, /verified|terverifikasi|agrees|cocok\./i, `${key} ${lang}`);
    }
    assert.match(STRINGS[lang]["proof.published.unchecked"] as string, lang === "en" ? /Nothing below has been checked yet/ : /belum diperiksa/);
  }
});

test("V01 the published record is made field by field: what rode along with a proof is not in it, nor on the screen", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const loud = { ...proofOf({ id: `o${"1".repeat(24)}`, merchant: merchantOf(sim, id) }), orderId: "5e".repeat(16), signature: "SENTINEL" } as OrderProof;
  Object.assign(loud.merchant as object, { payLink: "https://shop.example/pay/?SENTINEL", payer: PAYER });
  Object.assign((loud.merchant as MerchantRecord).event as object, { body: "SENTINEL raw body", payer: PAYER });
  const record = publishedOf(loud);
  assert.deepEqual(Object.keys(record).sort(), ["asset", "basis", "id", "invoice", "merchant", "network", "vault"]);
  assert.deepEqual(Object.keys(record.merchant as object).sort(), [...(RECEIPT_KEYS.merchant as string[])].sort());
  assert.deepEqual(Object.keys(record.merchant?.event as object).sort(), [...(RECEIPT_KEYS["merchant.event"] as string[])].sort());
  const page = renderToStaticMarkup(React.createElement(PublishedView, { record }));
  for (const text of [JSON.stringify(record), page]) for (const secret of [PAYER, "SENTINEL", "5e5e"]) assert.ok(!text.includes(secret), secret);
  // It has no place for a verdict, and the view of it is given nothing else.
  assert.match(readFileSync("web/components/proof-receipt.tsx", "utf8"), /export function PublishedView\(\{ record \}: \{ record: PublishedRecord \}\)/);
});

test("V02 the page as it is served has a heading, and for a reader without scripts every published record with the command that checks it", () => {
  const served = clean(renderToStaticMarkup(React.createElement(ProofPage, {})));
  assert.ok(served.includes(`<h1>${en("proof.title")}</h1>`) && served.includes(en("proof.lede")));
  const plain = /<noscript>([\s\S]*)<\/noscript>/.exec(served)?.[1] ?? "";
  assert.ok(plain.includes(en("proof.noscript")) && /not checked/.test(en("proof.noscript")) && /belum diperiksa/.test(STRINGS.id["proof.noscript"] as string));
  const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(loaded.ok);
  for (const proof of loaded.proofs.proofs) {
    assert.ok(plain.includes(`npm run proof:publish -- --check ${proof.id}`), proof.id);
    if (proof.merchant?.event?.tx) assert.ok(plain.includes(`title="${proof.merchant.event.tx}"`), "the whole hash is in the page");
  }
  // Nothing on it was read or checked, and nothing on it says otherwise.
  assert.doesNotMatch(served, /data-v=|data-status=/);
  for (const key of VERDICT_WORDS) assert.ok(!served.includes(`>${en(key)}<`), key);
});

/** Receipts of the demo shop's first order in every state the reads can leave it in, by name. */
async function states(live: Live) {
  const check = async (oldest: number, archive?: () => Promise<Recording | null>, more: Parameters<typeof checkLive>[3] = {}) => (await checkLive(live, retained(live.replay, oldest), archive, more)).made;
  const failing = async (): Promise<never> => {
    throw new Error("fetch failed");
  };
  const dead = await gather({ network: failing, invoice: failing, events: failing, feeBps: failing, executable: failing });
  return {
    whole: await check(SEEN.oldestLedger),
    recorded: await check(6_361_000, async () => live.replay),
    gapped: await check(6_481_100, async () => live.replay),
    unread: await check(6_361_000, async () => null),
    differs: await check(SEEN.oldestLedger, undefined, { invoice: { paidOut: live.invoice.paidOut + 1n } }),
    dead: receiptOf(live.proof, verifyProof(live.proof, dead, DEPLOYMENT, Date.parse(CHECKED_AT)), CHECKED_AT),
  };
}

test("V03 a layer that lacks the release's signature alone counts its checks and names the one left; the verdict is the same Partial, and no other partial layer is worded that way", async () => {
  const live = liveCase();
  const made = await states(live);
  assert.deepEqual([made.whole.verdicts.deployment, onlySignatureLeft(made.whole, "deployment"), layerCoverage(made.whole, "deployment")], ["PARTIAL", true, { checks: 3, agree: 2, differ: 0, unchecked: 1 }]);
  // The export says PARTIAL as before: only the page's words are other ones.
  assert.match(receiptText(made.whole), /"deployment": "PARTIAL"/);
  const page = drawn(made.whole);
  // The word stays beside the count, on the card and over the list of checks, and the check itself is still not made.
  assert.equal(page.split('data-v="PARTIAL" data-left="signature"').length - 1, 2);
  assert.ok(page.includes(en("proof.left.signature")) && page.includes(en("proof.why.release-unchecked")));
  assert.ok(!page.includes(`<b data-v="PARTIAL">`));
  // Partial for another reason is still said to be Partial, with why: a ledger on the recording, a build nothing attests, a read that failed.
  for (const layer of ["ledger", "merchant"] as const) assert.equal(onlySignatureLeft(made.recorded, layer), false, layer);
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const unattested = receipt(proofOf(), verifyProof(proofOf(), evidenceOf(sim, id), DEPLOYMENT, NOW));
  assert.deepEqual([unattested.verdicts.deployment, onlySignatureLeft(unattested, "deployment")], ["PARTIAL", false]);
  assert.ok(cards(unattested).includes(`<b data-v="PARTIAL">${en("proof.verdict.PARTIAL")}</b><small>${en("proof.verdict.PARTIAL.fine")}</small>`));
  assert.deepEqual([made.dead.verdicts.deployment, onlySignatureLeft(made.dead, "deployment")], ["UNAVAILABLE", false]);
  // Other code than the manifest names is a mismatch, whatever the signature is.
  const swapped = receiptOf(live.proof, verifyProof(live.proof, evidenceOf(sim, id, { executable: { read: true, value: "f".repeat(64) } }), DEPLOYMENT, NOW), CHECKED_AT);
  assert.deepEqual([swapped.verdicts.deployment, onlySignatureLeft(swapped, "deployment")], ["MISMATCH", false]);
  // A layer that is verified or matches its fixture has nothing left.
  assert.equal(onlySignatureLeft(made.whole, "ledger"), false);
});

test("V04 the result in one line counts the checks, and says verified only when all but the signature was read from the network and agrees", async () => {
  const live = liveCase();
  const made = await states(live);
  assert.deepEqual(
    Object.fromEntries(Object.entries(made).map(([name, one]) => [name, summaryOf(one)])),
    {
      whole: { key: "proof.sum.signature", values: { agree: 14, checks: 15 } },
      recorded: { key: "proof.sum.recorded", values: { agree: 14, checks: 15, recorded: 7 } },
      gapped: { key: "proof.sum.recorded", values: { agree: 13, checks: 15, recorded: 6 } },
      unread: { key: "proof.sum.open", values: { agree: 7, checks: 15, unchecked: 8 } },
      differs: { key: "proof.sum.differ", values: { differ: 1, checks: 15 } },
      dead: { key: "proof.sum.unread", values: { checks: 15 } },
    },
  );
  const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(loaded.ok);
  const example = loaded.proofs.proofs.find((one) => one.basis === "fixture") as OrderProof;
  assert.deepEqual(summaryOf(receipt(example, verifyProof(example, fixtureEvidence(example), DEPLOYMENT, NOW))), { key: "proof.sum.fixture", values: { agree: 11, checks: 14 } });
  // The word is in one of the lines and in no other, in both languages; each names only what it is given.
  const lines = Object.keys(STRINGS.en).filter((key) => key.startsWith("proof.sum."));
  assert.equal(lines.length, 7);
  for (const key of lines) for (const lang of ["en", "id"] as const) assert.equal(/verified|terverifikasi/i.test(STRINGS[lang][key] as string), key === "proof.sum.signature", `${key} ${lang}`);
  // A line that offers to read again names no button: each page has its own.
  for (const lang of ["en", "id"] as const) assert.ok(!(STRINGS[lang]["proof.sum.unread"] as string).includes(STRINGS[lang]["proof.again"] as string), lang);
});

test("V05 the control changes one digit of the amount and nothing else, and the same check answers MISMATCH; it is labelled, never exported, and there is a way back", async () => {
  const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(loaded.ok);
  const live = liveCase();
  for (const proof of loaded.proofs.proofs) {
    const altered = alterOneDigit(proof);
    // A proof of the ledger alone names no amount, so there is nothing to alter and no button for it.
    if (proof.merchant === null) {
      assert.equal(altered, null);
      continue;
    }
    assert.ok(altered !== null);
    // One digit, in one place, and the altered proof is still one the strict reader takes: only the check can refuse it.
    assert.equal(altered.from, proof.merchant.asked);
    assert.equal([...altered.to].filter((digit, at) => digit !== altered.from[at]).length, 1);
    assert.equal(altered.to.length, altered.from.length);
    assert.deepEqual({ ...altered.proof, merchant: { ...altered.proof.merchant, asked: altered.from } }, proof);
    assert.ok(loadProofs({ schema: "waybill-order-proofs/1", proofs: [altered.proof] }).ok);
    const evidence = proof.basis === "fixture" ? fixtureEvidence(proof) : (await checkLive(live, retained(live.replay, SEEN.oldestLedger))).evidence;
    const own = receipt(proof, verifyProof(proof, evidence, DEPLOYMENT, NOW));
    assert.equal(controllable(own), true);
    const changed = receipt(altered.proof, verifyProof(altered.proof, evidence, DEPLOYMENT, NOW));
    // The merchant's layer differs; the ledger's and the deployment's are what they were.
    assert.deepEqual(changed.verdicts, { ...own.verdicts, merchant: "MISMATCH" }, proof.id);
    const amount = changed.checks.find((one) => one.key === "order-amount");
    assert.deepEqual([amount?.status, amount?.expected, amount?.found], ["mismatch", altered.to, altered.from]);
    const words = clean(renderToStaticMarkup(React.createElement(ControlWords, { altered, receipt: changed })));
    assert.ok(words.includes(fill("proof.control.title", { from: money(BigInt(altered.from)), to: money(BigInt(altered.to)), asset: proof.merchant.currency })));
    assert.ok(words.includes(fill("proof.control.caught", { verdict: en("proof.verdict.MISMATCH") })));
    // Were the check ever not to notice, the page would say that instead of claiming that it did.
    const missed = clean(renderToStaticMarkup(React.createElement(ControlWords, { altered, receipt: own })));
    assert.ok(missed.includes("It should have found the difference.") && !missed.includes(en("proof.verdict.MISMATCH")));
  }
  // A nine goes down and any other digit up: the amount never gets a digit more or less, and never becomes nought.
  const first = loaded.proofs.proofs.find((one) => one.merchant !== null) as OrderProof;
  const of = (asked: string) => alterOneDigit({ ...first, merchant: { ...(first.merchant as MerchantRecord), asked } })?.to;
  assert.deepEqual([of("90000000"), of("1"), of("9"), of("20000000")], ["80000000", "2", "8", "30000000"]);
  // Where the amount could not be held against the ledger, or already differs, a control would show nothing.
  const made = await states(live);
  assert.deepEqual([controllable(made.whole), controllable(made.recorded), controllable(made.dead)], [true, true, false]);

  // What Horizon said of the published proof's transactions stands beside the control too, and weighs there what it weighs beside
  // the proof's own receipt: a ledger it contradicts is not "Verified" again because an amount in the shop's record was changed.
  const { made: seen, ask } = await horizonCase(SEEN.oldestLedger);
  const denied = ask({ payment: (one) => ({ ...one, successful: false }) });
  assert.deepEqual([seen.verdicts.ledger, denied.verdicts.ledger], ["VERIFIED", "MISMATCH"]);
  const changed = alterOneDigit(live.proof) as { proof: OrderProof };
  const rechecked = receiptOf(changed.proof, verifyProof(changed.proof, (await checkLive(live, retained(live.replay, SEEN.oldestLedger))).evidence, DEPLOYMENT, NOW), CHECKED_AT);
  assert.deepEqual(rechecked.verdicts, { ledger: "VERIFIED", merchant: "MISMATCH", deployment: "PARTIAL" });
  const control = withWitness(rechecked, denied.horizon);
  assert.deepEqual([control.verdicts, control.horizon, control.coverage.horizonDiffers], [{ ledger: "MISMATCH", merchant: "MISMATCH", deployment: "PARTIAL" }, denied.horizon, 1]);
  assert.ok(!cards(control).includes(en("proof.verdict.VERIFIED")));
  // Where it agreed, or was not asked, the control's receipt is the check's own and nothing more.
  assert.deepEqual(withWitness(rechecked, ask().horizon).verdicts, rechecked.verdicts);
  assert.deepEqual(withWitness(rechecked, null), rechecked);

  const shell = readFileSync("web/components/proof.tsx", "utf8");
  // It runs the verifier over the reading on screen, is said to be a control in both languages, and a new check or its own button leads back.
  assert.match(shell, /setControl\(\{ altered, receipt: withWitness\(recheck\.current\(altered\.proof\), receipt\.horizon\) \}\);/);
  assert.match(shell, /button=\{controllable\(receipt\) \? t\("proof\.control"\) : undefined\} onPress=\{runControl\}/);
  assert.match(shell, /<Line kind="control" button=\{t\("proof\.control\.back"\)\} onPress=\{\(\) => setControl\(null\)\}>/);
  assert.match(shell, /const run = \+\+runs\.current;\s+setControl\(null\);/);
  assert.match(en("proof.control.title"), /^Control, not the published record/);
  assert.match(STRINGS.id["proof.control.title"] as string, /^Uji kontrol, bukan catatan yang diterbitkan/);
});

test("V06 a column names its source once: a group of facts says where it is from only when that is somewhere else", async () => {
  const made = await states(liveCase());
  const column = (page: string, id: string) => page.slice(page.indexOf(`aria-labelledby="${id}"`), page.indexOf("</section>", page.indexOf(`aria-labelledby="${id}"`)));
  const labels = (markup: string) => [...markup.matchAll(/<span class="panel__who"[^>]*>([^<]+)<\/span>/g)].map(([, label]) => label);
  const whole = drawn(made.whole);
  assert.deepEqual(labels(column(whole, "proof-ledger")), [en("proof.src.ledger")]);
  // The merchant's column is headed with the name of its source, and needs no label of it besides.
  assert.deepEqual(labels(column(whole, "proof-merchant")), []);
  assert.ok(column(whole, "proof-merchant").includes(`<h2 id="proof-merchant">${en("proof.src.merchant")}</h2>`));
  // Two sources in one group are both named, where neither is the column's label.
  assert.deepEqual(labels(column(whole, "proof-deployment")), [en("proof.src.ledger"), en("proof.src.manifest")]);
  // Once part of the ledger's side comes from the recording, each group that rests on it says so: none of it passes for a read of testnet.
  const recorded = labels(column(drawn(made.recorded), "proof-ledger"));
  assert.deepEqual(recorded, [en("proof.src.ledger"), en("proof.src.ledger"), en("proof.src.recorded"), en("proof.src.recorded"), en("proof.src.recorded"), en("proof.src.recorded")]);
});

/** Horizon's answer about one transaction, in the shape it had on 24 Dec 2026, with only the fields that are read. */
function answered(hash: string, ledger: number, at: string, moves: { from: string; to: string; amount: string; mux?: string }[], more: Record<string, unknown> = {}) {
  return {
    _embedded: {
      records: [
        {
          type: "invoke_host_function",
          transaction_hash: hash,
          transaction: { hash, successful: true, ledger, created_at: at, ...more },
          asset_balance_changes: moves.map(({ from, to, amount, mux }) => ({
            asset_type: "credit_alphanum4",
            asset_code: "USDC",
            asset_issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
            type: "transfer",
            from,
            to,
            amount,
            ...(mux === undefined ? {} : { destination_muxed_id: mux }),
          })),
        },
      ],
    },
  };
}

/** The demo shop's first order, checked, and Horizon's two answers about it as testnet's Horizon gave them. */
async function horizonCase(oldest = 6_361_000) {
  const live = liveCase();
  const made = (await checkLive(live, retained(live.replay, oldest), async () => live.replay)).made;
  const [payment, settlement] = transactionsOf(made) as [string, string];
  const payout = made.ledger.settlement?.payout as string;
  const answers = new Map<string, HorizonAnswer>([
    [payment, parseHorizon(answered(payment, PAID_IN, "2026-12-21T03:31:51Z", [{ from: live.payer, to: live.proof.vault, amount: "2.0000000", mux: "1" }]), payment)],
    [
      settlement,
      parseHorizon(
        answered(settlement, SETTLED, "2026-12-21T03:32:01Z", [
          { from: live.proof.vault, to: "GAJPOXLHTCNRBTTFD5NOERYP5LDZMOGJACRJ4BBCSFWNFI55FBS2BOBX", amount: "0.0100000" },
          { from: live.proof.vault, to: payout, amount: "1.9900000" },
        ]),
        settlement,
      ),
    ],
  ]);
  const ask = (change: Partial<Record<"payment" | "settlement", (one: HorizonTransaction) => HorizonAnswer>> = {}, of = made, history: LedgerRange | null = null) => {
    const changed = new Map(answers);
    for (const [key, hash] of [["payment", payment], ["settlement", settlement]] as const) {
      const edit = change[key];
      if (edit !== undefined) changed.set(hash, edit(structuredClone(answers.get(hash)) as HorizonTransaction));
    }
    return withHorizon(of, changed, CHECKED_AT, history);
  };
  return { live, made, payment, settlement, payout, ask };
}

test("V07 testnet's other public server confirms the same transactions beside the checks, by name, and raises no verdict", async () => {
  const { live, made, payment, settlement, ask } = await horizonCase();
  // Every event of the order is on the recording: partial throughout, and it stays that way whatever Horizon confirms.
  const seen = ask();
  assert.deepEqual([made.verdicts, seen.verdicts], [{ ledger: "PARTIAL", merchant: "PARTIAL", deployment: "PARTIAL" }, made.verdicts]);
  assert.deepEqual([seen.checks, seen.coverage, holdsOf(seen)], [made.checks, made.coverage, holdsOf(made)]);
  assert.deepEqual(seen.horizon, {
    askedAt: CHECKED_AT,
    transactions: [
      { of: "payment", tx: payment, status: "pass", why: null, successful: true, ledger: PAID_IN, closedAt: "2026-12-21T03:31:51Z", amount: "20000000", fee: null, differs: null, expected: null, found: null },
      { of: "settlement", tx: settlement, status: "pass", why: null, successful: true, ledger: SETTLED, closedAt: "2026-12-21T03:32:01Z", amount: "19900000", fee: "100000", differs: null, expected: null, found: null },
    ],
  });
  assert.equal(horizonAgrees(seen), true);
  // On the page it is a source of its own, named, with its own record one click away; the ledger's card adds one line about it.
  const page = drawn(seen);
  assert.ok(page.includes(en("proof.h.horizon")) && page.includes(`data-src="horizon">${en("proof.src.horizon")}</span>`) && page.includes(en("proof.horizon.fine")));
  assert.ok(page.includes(`${fill("proof.horizon.succeeded", { what: "Transfer 1", ledger: PAID_IN, time: at("2026-12-21T03:31:51Z") })} ${fill("proof.horizon.toInvoice", { amount: "2.00 USDC" })}`));
  assert.ok(page.includes(fill("proof.horizon.toPayout", { amount: "1.99 USDC", fee: "0.01 USDC" })));
  for (const hash of [payment, settlement]) assert.ok(page.includes(`href="https://horizon-testnet.stellar.org/transactions/${hash}"`));
  assert.ok(cards(seen).includes(en("proof.horizon.card")) && !cards(made).includes(en("proof.horizon.card")));
  // The words say what it cannot do, in both languages.
  assert.match(en("proof.horizon.fine"), /raises no verdict/);
  assert.match(STRINGS.id["proof.horizon.fine"] as string, /tidak menaikkan status apa pun/);
  // Nothing of the payer is kept, though Horizon names it, and before it is asked the receipt says that with null.
  privateFree(live, seen);
  assert.equal(made.horizon, null);
  assert.ok(!drawn(made).includes(en("proof.h.horizon")));
  // Beside a ledger read whole and live, the card needs no second word.
  const whole = (await checkLive(live, retained(live.replay, SEEN.oldestLedger))).made;
  assert.deepEqual([ask({}, whole).verdicts.ledger, cards(ask({}, whole)).includes(en("proof.horizon.card"))], ["VERIFIED", false]);
});

test("V07 a difference on Horizon is one, whichever fact it is; an answer that is missing or lists nothing of the asset changes nothing", async () => {
  const { live, made, payout, ask } = await horizonCase(SEEN.oldestLedger);
  assert.equal(made.verdicts.ledger, "VERIFIED");
  const line = (one: PublicReceipt, of: "payment" | "settlement") => one.horizon?.transactions.find((found) => found.of === of);
  type Edit = (one: HorizonTransaction) => HorizonAnswer;
  const moved = (edit: (one: HorizonTransaction["transfers"][number]) => void): Edit => (one) => (one.transfers.forEach(edit), one);
  const wrong: [string, "payment" | "settlement", Edit, string, string, string][] = [
    ["a transaction that failed", "payment", (one) => ({ ...one, successful: false }), "result", "succeeded", "failed"],
    ["another ledger", "payment", (one) => ({ ...one, ledger: PAID_IN + 1 }), "ledger", `${PAID_IN}`, `${PAID_IN + 1}`],
    ["one unit less", "payment", moved((one) => (one.amount -= 1n)), "amount", "20000000", "19999999"],
    ["another invoice's number", "payment", moved((one) => (one.muxId = "2")), "amount", "20000000", "0"],
    ["no invoice's number", "payment", moved((one) => (one.muxId = null)), "amount", "20000000", "0"],
    ["another vault", "payment", moved((one) => (one.to = VAULT)), "amount", "20000000", "0"],
    ["a settlement that failed", "settlement", (one) => ({ ...one, successful: false }), "result", "succeeded", "failed"],
    ["another moment", "settlement", (one) => ({ ...one, closedAt: "2026-12-21T03:32:02Z" }), "time", "2026-12-21T03:32:01.000Z", "2026-12-21T03:32:02.000Z"],
    ["less to the merchant", "settlement", moved((one) => (one.to === payout ? (one.amount -= 1n) : undefined)), "amount", "19900000", "19899999"],
    ["another payout address", "settlement", moved((one) => (one.to === payout ? (one.to = live.payer) : undefined)), "amount", "19900000", "0"],
    ["another fee", "settlement", moved((one) => (one.to === payout ? undefined : (one.amount += 1n))), "fee", "100000", "100001"],
  ];
  for (const [what, of, edit, differs, expected, found] of wrong) {
    const said = ask({ [of]: edit });
    assert.deepEqual([line(said, of)?.status, line(said, of)?.differs, line(said, of)?.expected, line(said, of)?.found], ["mismatch", differs, expected, found], what);
    // One difference read from a public server outweighs what agreed before it, in the verdict and in the line over the layers.
    assert.deepEqual([said.verdicts.ledger, said.verdicts.merchant, summaryOf(said).key, horizonAgrees(said)], ["MISMATCH", "VERIFIED", "proof.sum.horizon", false], what);
    assert.ok(holdsOf(said).includes("ledger-differs"), what);
    // It is no check, so the checks are counted as they were, and the count beside them says that there is one more thing.
    assert.deepEqual(said.coverage, { ...made.coverage, horizonDiffers: 1 }, what);
    const page = drawn(said);
    assert.ok(page.includes(`${fill("proof.coverage.line", { ...made.coverage })} ${fill("proof.coverage.horizon", { count: 1 })}`), what);
    const word = (side: string) => (differs === "result" ? en(`proof.horizon.result.${side}`) : differs === "ledger" ? fill("proof.horizon.inLedger", { ledger: side }) : side);
    assert.ok(page.includes(fill("proof.diff", { expected: word(expected), found: word(found) })), what);
    assert.ok(!page.includes(`<b data-v="VERIFIED">${en("proof.verdict.VERIFIED")}</b></dd>`));
  }
  // It does not answer, has no such transaction and does not show that it has the ledger, or lists no transfer of the asset (it does so only for classic ones): not a difference.
  const missing: [Edit, string, LedgerRange | null][] = [
    [() => "unread", "unread", [128, SETTLED + 1]],
    [() => "not-held", "not-held", null],
    [() => "not-held", "not-held", [PAID_IN + 1, SETTLED + 1]],
    [() => "not-held", "not-held", [128, PAID_IN - 1]],
    [(one) => ({ ...one, transfers: [] }), "no-transfer", null],
  ];
  for (const [edit, why, history] of missing) {
    const said = ask({ payment: edit }, made, history);
    assert.deepEqual([line(said, "payment")?.status, line(said, "payment")?.why, line(said, "payment")?.differs, line(said, "settlement")?.status], ["unavailable", why, null, "pass"]);
    assert.deepEqual([said.verdicts, said.coverage, horizonAgrees(said)], [made.verdicts, made.coverage, false], why);
    assert.ok(drawn(said).includes(en(`proof.horizon.${why}`)) && !drawn(said).includes(en("proof.coverage.horizon").slice(0, 20)), why);
  }
  // A transaction whose transfers it does not list is still said to have succeeded, and in another ledger is still a difference.
  assert.equal(line(ask({ payment: (one) => ({ ...one, transfers: [], ledger: 1 }) }), "payment")?.status, "mismatch");
  // Never asked about a transaction, never said to agree.
  assert.equal(horizonAgrees(withHorizon({ ...made, ledger: { ...made.ledger, payments: [], settlement: null }, merchant: null }, new Map(), CHECKED_AT)), false);
});

test("V07 Horizon's own word that there is no such transaction, in a history that covers its ledger, is a difference: in the layer, in the line over the layers and in the count", async () => {
  // Every event of the order is on the service's recording. Were a transaction in it made up, Horizon alone could say so.
  const { live, made, payment, settlement, ask } = await horizonCase();
  assert.deepEqual([made.verdicts, summaryOf(made).key], [{ ledger: "PARTIAL", merchant: "PARTIAL", deployment: "PARTIAL" }, "proof.sum.recorded"]);
  const none = (): HorizonAnswer => "not-held";
  const neither = { payment: none, settlement: none };
  const both = ask(neither, made, [128, SETTLED + 50_000]);
  assert.deepEqual(both.horizon?.transactions, [
    { of: "payment", tx: payment, status: "mismatch", why: null, successful: null, ledger: null, closedAt: null, amount: null, fee: null, differs: "missing", expected: payment, found: "none" },
    { of: "settlement", tx: settlement, status: "mismatch", why: null, successful: null, ledger: null, closedAt: null, amount: null, fee: null, differs: "missing", expected: settlement, found: "none" },
  ]);
  assert.deepEqual([both.verdicts, summaryOf(both).key, both.coverage.horizonDiffers, horizonAgrees(both)], [{ ledger: "MISMATCH", merchant: "PARTIAL", deployment: "PARTIAL" }, "proof.sum.horizon", 2, false]);
  assert.ok(holdsOf(both).includes("ledger-differs"));
  // The page names the transaction that is missing, and does not say that Horizon still has these transactions.
  const page = drawn(both);
  for (const tx of [payment, settlement]) assert.ok(page.includes(`title="${tx}">${fill("proof.diff", { expected: `${tx.slice(0, 4)}…${tx.slice(-6)}`, found: en("proof.horizon.missing") })}</small>`), tx);
  assert.ok(page.includes(fill("proof.coverage.horizon", { count: 2 })) && !page.includes(en("proof.horizon.card")));
  assert.ok(cards(both).includes(`<b data-v="MISMATCH">${en("proof.verdict.MISMATCH")}</b>`));
  // The first and the last ledger of its history count as covered. One transaction missing is enough, beside one that is there.
  assert.equal(ask({ payment: () => "not-held" }, made, [PAID_IN, SETTLED]).verdicts.ledger, "MISMATCH");
  assert.equal(ask({ settlement: () => "not-held" }, made, [PAID_IN, SETTLED]).verdicts.ledger, "MISMATCH");
  // When only the shop's record names the transaction, it is the shop's word that is contradicted.
  const bare = (await checkLive(live, retained(live.replay, 6_361_000), async () => null)).made;
  const alone = ask(neither, bare, [128, SETTLED]);
  assert.deepEqual([alone.horizon?.transactions.map((one) => [one.of, one.differs]), alone.verdicts.ledger, alone.verdicts.merchant], [[["event", "missing"]], bare.verdicts.ledger, "MISMATCH"]);
  privateFree(live, both);
});

test("V07 with the events dropped and no recording to be had, Horizon is still asked about the transaction the shop's record names", async () => {
  const { live, payment, settlement, ask } = await horizonCase(SEEN.oldestLedger);
  // The RPC has dropped the order and the service gives nothing: no payment and no settlement are shown, and the checks on them are open.
  const bare = (await checkLive(live, retained(live.replay, 6_361_000), async () => null)).made;
  assert.deepEqual([bare.ledger.payments, bare.ledger.settlement, transactionsOf(bare)], [[], null, [settlement]]);
  const seen = ask({}, bare);
  assert.deepEqual(seen.horizon?.transactions.map((one) => [one.of, one.tx, one.status, one.ledger, one.amount, one.fee]), [["event", settlement, "pass", SETTLED, "19900000", "100000"]]);
  // It is said whose word was held against Horizon, and no verdict is raised by it.
  assert.deepEqual([seen.verdicts, seen.checks, holdsOf(seen)], [bare.verdicts, bare.checks, holdsOf(bare)]);
  // The shop's record does not say where its money went, so the line does not say it reached the payout address.
  const page = drawn(seen);
  assert.ok(page.includes(`${fill("proof.horizon.succeeded", { what: en("proof.horizon.event"), ledger: SETTLED, time: at("2026-12-21T03:32:01Z") })} ${fill("proof.horizon.outOfVault", { amount: "1.99 USDC", fee: "0.01 USDC" })}`));
  assert.ok(!page.includes("to the payout address"));
  assert.ok(cards(seen).includes(en("proof.horizon.card")));
  // Not even the invoice could be read: the same line, beside a ledger that stays unavailable.
  const dead = (await states(live)).dead;
  assert.deepEqual([transactionsOf(dead), ask({}, dead).verdicts, cards(ask({}, dead)).includes(en("proof.horizon.card"))], [[settlement], dead.verdicts, true]);
  // What differs from the shop's word is the shop's difference and not the ledger's.
  const wrong = ask({ settlement: (one) => (one.transfers.forEach((moved) => (moved.amount += 1n)), one) }, bare);
  assert.deepEqual([wrong.verdicts.ledger, wrong.verdicts.merchant, summaryOf(wrong).key], [bare.verdicts.ledger, "MISMATCH", "proof.sum.horizon"]);
  // While the ledger's own settlement is there, that is the one held against Horizon, and the shop's is not asked for twice.
  assert.deepEqual(ask().horizon?.transactions.map((one) => one.of), ["payment", "settlement"]);
  assert.deepEqual(transactionsOf(ask()), [payment, settlement]);
  privateFree(live, seen);
});

// Found on 2026-12-26 by the last review: "Transfer 1 succeeded", said of the second one, passed for a word about the first, which nobody had asked about.
test("PROOF-1 Horizon's line about a transfer has the number the transfer has among the payments, also when one before it has no transaction to ask about", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, 40_000_000n);
  sim.pay(id, 60_000_000n);
  const whole = evidenceOf(sim, id);
  const read = whole.events.read ? whole.events.value : assert.fail();
  const [first, second] = [0, 1].map((at) => ({ ...(read.transfers[at] ?? assert.fail()), txHash: ["a1", "b2"][at]?.repeat(32) as string })) as [(typeof read.transfers)[number], (typeof read.transfers)[number]];
  /** The receipt of what was read of the transfers, and the page with Horizon's word on each that has a transaction. */
  const seen = (...transfers: typeof read.transfers) => {
    const events = { ...read, transfers, ledgers: transfers.map(({ ledger }): LedgerRange => [ledger, ledger]), complete: transfers.length === 2 };
    const made = receipt(proofOf(), verifyProof(proofOf(), { ...whole, events: { read: true, value: events } }, DEPLOYMENT, NOW));
    const answers = new Map<string, HorizonAnswer>(
      transfers.map((one) => [one.txHash, { successful: true, ledger: one.ledger, closedAt: "2026-12-20T11:59:00Z", transfers: [{ asset: XLM, from: PAYER, to: VAULT, amount: one.amount, muxId: id.toString() }] }]),
    );
    const said = [...drawn(withHorizon(made, answers, CHECKED_AT)).matchAll(/<p>(Transfer \d) succeeded in ledger .*? It moved ([\d.]+ XLM) to this invoice's address\./g)].map(([, name, moved]) => `${name}: ${moved}`);
    return { payments: made.ledger.payments.map(({ amount, tx }) => [amount, tx]), said };
  };
  assert.deepEqual(seen(first, second), { payments: [["40000000", first.txHash], ["60000000", second.txHash]], said: ["Transfer 1: 4.00 XLM", "Transfer 2: 6.00 XLM"] });
  // The first part was paid in a ledger that neither the RPC nor a recording has any more.
  assert.deepEqual(seen(second), { payments: [["40000000", null], ["60000000", second.txHash]], said: ["Transfer 2: 6.00 XLM"] });
});

test("V08 what Horizon sends is read strictly: another transaction, another shape or half an answer is no answer", async () => {
  const hash = "7be4cff2630aea450ec0462f8aba945956b294990e93da013bf11687c45edf61";
  const good = () => answered(hash, PAID_IN, "2026-12-21T03:31:51Z", [{ from: PAYER, to: VAULT, amount: "2.0000000", mux: "1" }]);
  const read = parseHorizon(good(), hash);
  assert.deepEqual(read, { successful: true, ledger: PAID_IN, closedAt: "2026-12-21T03:31:51Z", transfers: [{ asset: USDC, from: PAYER, to: VAULT, amount: 20_000_000n, muxId: "1" }] });
  const record = (edit: (one: Record<string, any>) => void) => {
    const copy = structuredClone(good());
    edit(copy._embedded.records[0] as Record<string, any>);
    return copy;
  };
  // XLM is named by its kind and not by an issuer, and its contract is the one invoices name.
  assert.equal(parseHorizon(record((one) => Object.assign(one.asset_balance_changes[0], { asset_type: "native", asset_code: undefined, asset_issuer: undefined })), hash).transfers[0]?.asset, XLM);
  // An entry that is no transfer is left out, and a transaction with none has none.
  assert.deepEqual(parseHorizon(record((one) => void (one.asset_balance_changes[0].type = "mint")), hash).transfers, []);
  assert.deepEqual(parseHorizon(record((one) => void delete one.asset_balance_changes), hash).transfers, []);
  const bad: [unknown, RegExp][] = [
    [null, /holds no transaction/],
    [{ _embedded: { records: [] } }, /holds no transaction/],
    [good()._embedded, /holds no transaction/],
    [record((one) => void (one.transaction.hash = "a".repeat(64))), /another transaction/],
    [record((one) => void (one.transaction_hash = "a".repeat(64))), /another transaction/],
    [record((one) => void delete one.transaction.successful), /whether it succeeded/],
    [record((one) => void (one.transaction.ledger = "6360051")), /no ledger/],
    [record((one) => void (one.transaction.created_at = "yesterday")), /time is missing or malformed/],
    [record((one) => void (one.asset_balance_changes[0].amount = "2")), /amount is missing or malformed/],
    [record((one) => void (one.asset_balance_changes[0].amount = "-2.0000000")), /amount is missing or malformed/],
    [record((one) => void (one.asset_balance_changes[0].destination_muxed_id = "1; 2")), /mux id is missing or malformed/],
    [record((one) => void (one.asset_balance_changes[0].asset_issuer = "nobody")), /asset issuer is missing or malformed/],
  ];
  for (const [raw, reason] of bad) assert.throws(() => parseHorizon(raw, hash), reason);
});

test("V09 the second server is asked only for the receipt's own transactions, after the first result stands, and a server that never answers ends as unread", async (t) => {
  const { askHorizon, followProof } = (await import(String("../lib/proof-read.ts"))) as { askHorizon: (receipt: PublicReceipt) => Promise<PublicReceipt>; followProof: (proof: OrderProof, show: (check: { receipt: PublicReceipt; recheck: (proof: OrderProof) => PublicReceipt }) => void) => Promise<void> };
  const { live, made, payment, settlement, payout } = await horizonCase(SEEN.oldestLedger);
  const asked: { url: string; init: RequestInit | undefined }[] = [];
  const plain = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = plain;
  });
  let answer = (hash: string): Response =>
    hash === payment
      ? Response.json(answered(hash, PAID_IN, "2026-12-21T03:31:51Z", [{ from: live.payer, to: live.proof.vault, amount: "2.0000000", mux: "1" }]))
      : Response.json(
          answered(hash, SETTLED, "2026-12-21T03:32:01Z", [
            { from: live.proof.vault, to: payout, amount: "1.9900000" },
            { from: live.proof.vault, to: PAYER, amount: "0.0100000" },
          ]),
        );
  globalThis.fetch = async (input, init) => {
    asked.push({ url: String(input), init });
    return answer(/transactions\/([0-9a-f]{64})\//.exec(String(input))?.[1] ?? "");
  };
  const NO_SUCH = "https://stellar.org/horizon-errors/not_found";
  const seen = await askHorizon(made);
  assert.equal(horizonAgrees(seen), true);
  // Two reads, each naming a transaction and nothing of the proof, the order or the reader.
  assert.deepEqual(asked.map((one) => one.url).sort(), [payment, settlement].map((hash) => `https://horizon-testnet.stellar.org/transactions/${hash}/operations?join=transactions&limit=200`).sort());
  for (const one of asked) assert.deepEqual([one.init?.method, one.init?.body, one.init?.headers], [undefined, undefined, undefined]);
  // It fails; it sends something else; it cannot be reached. And a "not found" that is not its own word, as from a proxy before it, says nothing of the transaction.
  const right = answer;
  const lines = async () => (await askHorizon(made)).horizon?.transactions.map((one) => one.why ?? one.differs ?? one.status);
  for (const broken of [
    () => new Response("busy", { status: 503 }),
    () => new Response("<html>"),
    () => Response.json({}),
    () => { throw new Error("fetch failed"); },
    () => new Response("{}", { status: 404 }),
    () => new Response("<h1>Not Found</h1>", { status: 404 }),
    () => Response.json({ type: "about:blank", title: "Not Found", status: 404 }, { status: 404 }),
    () => Response.json({ type: NO_SUCH, status: 503 }, { status: 503 }),
  ]) {
    answer = broken;
    asked.length = 0;
    assert.deepEqual(await lines(), ["unread", "unread"]);
    assert.equal(asked.length, 2, "nothing more is asked of a server that did not answer");
  }
  // Its own word that it has none with that hash. How far its history goes is then its own word too, and it is asked for the transaction once more after that.
  const none = () => Response.json({ type: NO_SUCH, title: "Resource Missing", status: 404 }, { status: 404 });
  const root = { network_passphrase: NETWORK, history_elder_ledger: 128, history_latest_ledger: SETTLED + 9 };
  const base = "https://horizon-testnet.stellar.org/";
  answer = (hash) => (hash === "" ? Response.json(root) : none());
  asked.length = 0;
  assert.deepEqual(await lines(), ["missing", "missing"]);
  assert.deepEqual([asked.filter((one) => one.url === base).length, asked.length, asked.findIndex((one) => one.url === base)], [1, 5, 2]);
  for (const one of asked) assert.deepEqual([one.init?.method, one.init?.body, one.init?.headers], [undefined, undefined, undefined]);
  // It had not taken that ledger in when it was asked, and has by the time it says how far it goes: found then, and no difference.
  const late = new Set<string>();
  answer = (hash) => (hash === "" ? Response.json(root) : late.has(hash) ? right(hash) : (late.add(hash), none()));
  assert.deepEqual(await lines(), ["pass", "pass"]);
  // A history that stops before the ledger, starts after it, is another network's, or is not told: it is said not to have it, and that is no difference.
  for (const other of [{ ...root, history_latest_ledger: PAID_IN - 1 }, { ...root, history_elder_ledger: SETTLED + 1 }, { ...root, network_passphrase: Networks.PUBLIC }, { ...root, history_elder_ledger: undefined }, { ...root, history_latest_ledger: "6410497" }, null]) {
    answer = (hash) => (hash !== "" ? none() : other === null ? new Response("busy", { status: 503 }) : Response.json(other));
    assert.deepEqual(await lines(), ["not-held", "not-held"], JSON.stringify(other));
  }
  answer = right;
  // A receipt that names no transaction, or one of another network, asks nothing and is the same receipt.
  asked.length = 0;
  const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(loaded.ok);
  const example = loaded.proofs.proofs.find((one) => one.basis === "fixture") as OrderProof;
  const simulated = receipt(example, verifyProof(example, fixtureEvidence(example), DEPLOYMENT, NOW));
  assert.equal(await askHorizon(simulated), simulated);
  const away = { ...made, network: Networks.PUBLIC };
  assert.equal(await askHorizon(away), away);
  // A page follows a simulated proof with one answer and no request at all, and can hold another version of it against the same reading.
  const shown: PublicReceipt[] = [];
  await followProof(example, ({ receipt: one, recheck }) => {
    shown.push(one);
    assert.equal(recheck((alterOneDigit(example) as { proof: OrderProof }).proof).verdicts.merchant, "MISMATCH");
  });
  assert.deepEqual([shown.length, shown[0]?.verdicts.ledger, asked.length], [1, "MATCH", 0]);

  // The page's state takes a run's second answer in place of its first, and never one of a run before.
  const first = turn(turn(unchecked(made.id), { type: "start", id: made.id }), { type: "done", id: made.id, run: 1, receipt: made });
  assert.equal(turn(first, { type: "done", id: made.id, run: 1, receipt: seen }).receipt, seen);
  const next = turn(first, { type: "start", id: made.id });
  assert.equal(turn(next, { type: "done", id: made.id, run: 1, receipt: seen }), next);

  // Testnet itself never answering: each read is given up after its limit and the check ends, with nothing verified.
  const never = () => new Promise<never>(() => undefined);
  const silent = await gather({ network: never, invoice: never, events: never, feeBps: never, executable: never }, 20);
  assert.deepEqual(silent.invoice, { read: false, why: "no answer within 0.02 s" });
  assert.deepEqual(Object.values(verifyProof(live.proof, silent, DEPLOYMENT, NOW).verdicts), ["UNAVAILABLE", "UNAVAILABLE", "UNAVAILABLE"]);
});

test("V10 a proof with no shop order behind it says so on the merchant's card, before the ledger is read and after, and gives it no verdict", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const alone = receipt(proofOf(), verifyProof(proofOf(), evidenceOf(sim, id), DEPLOYMENT, NOW));
  // In the file the layer is what it was: there was nothing to check, and nothing was.
  assert.deepEqual([alone.merchant, alone.verdicts.merchant, layerCoverage(alone, "merchant").checks], [null, "UNAVAILABLE", 0]);
  const cardOf = (page: string) => /<div class="card" data-layer="merchant">(.*?)<\/div>/s.exec(page)?.[1] ?? "";
  const before = cardOf(renderToStaticMarkup(React.createElement(PublishedView, { record: publishedOf(proofOf()) })));
  const after = cardOf(cards(alone));
  for (const card of [before, after]) assert.ok(card.includes(`<small>${en("proof.merchant.none")}</small>`), card);
  // Not the words of a read that failed, and no word or colour of a verdict.
  for (const key of [...VERDICT_WORDS, "proof.verdict.UNAVAILABLE.fine"]) assert.ok(!after.includes(en(key)), key);
  assert.doesNotMatch(after, /data-v=|data-stamp=/);
  // The other two cards have theirs. With a shop's record there is a verdict on it, also when nothing could be read.
  assert.equal(cards(alone).split(/<b data-v="/).length - 1, 2);
  const dark = verifyProof(proofOf({ merchant: merchantOf(sim, id) }), evidenceOf(sim, id, { network: { read: false, why: "down" } }), DEPLOYMENT, NOW);
  assert.ok(cardOf(cards(receipt(proofOf({ merchant: merchantOf(sim, id) }), dark))).includes(`<b data-v="UNAVAILABLE">${en("proof.verdict.UNAVAILABLE")}</b>`));
});

test("V11 on the Indonesian page a difference with Horizon is told in Indonesian, and what is the same in every language is left as it is", async () => {
  const { payment, made, ask } = await horizonCase(SEEN.oldestLedger);
  /** Outside a browser the page's language is English: for the time of one drawing the Indonesian catalogue takes its place. */
  const inIndonesian = (one: PublicReceipt) => {
    const english = STRINGS.en;
    STRINGS.en = STRINGS.id;
    try {
      return drawn(one);
    } finally {
      STRINGS.en = english;
    }
  };
  const differenceIn = (page: string) => /<small class="proof__diff"[^>]*>([^<]*)<\/small>/.exec(page)?.[1];
  const failed = ask({ payment: (one) => ({ ...one, successful: false }) });
  const moved = ask({ payment: (one) => ({ ...one, ledger: PAID_IN + 1 }) });
  const short = ask({ payment: (one) => (one.transfers.forEach((transfer) => (transfer.amount -= 1n)), one) });
  const gone = ask({ payment: () => "not-held" }, made, [128, SETTLED]);
  const hash = `${payment.slice(0, 4)}…${payment.slice(-6)}`;
  assert.deepEqual([failed, moved, short, gone].map((one) => differenceIn(inIndonesian(one))), [
    "Diklaim: berhasil. Terbaca: gagal.",
    `Diklaim: ledger ${PAID_IN}. Terbaca: ledger ${PAID_IN + 1}.`,
    "Diklaim: 20000000. Terbaca: 19999999.",
    `Diklaim: ${hash}. Terbaca: tidak ada transaksi itu, dalam riwayat yang mencakup ledger-nya.`,
  ]);
  assert.deepEqual([failed, moved, short, gone].map((one) => differenceIn(drawn(one))), [
    "Claimed: succeeded. Read: failed.",
    `Claimed: ledger ${PAID_IN}. Read: ledger ${PAID_IN + 1}.`,
    "Claimed: 20000000. Read: 19999999.",
    `Claimed: ${hash}. Read: no such transaction, in a history that covers that ledger.`,
  ]);
  // The receipt itself speaks no language: what it holds of a difference is a name for the fact and two values.
  assert.doesNotMatch(readFileSync("web/lib/witness.ts", "utf8"), /`ledger \$\{|no such transaction`/);
  assert.ok(inIndonesian(failed).includes("Di samping pemeriksaan itu, Horizon membantah kuitansi ini pada 1 transaksinya."));
});

test("V12 a button that does nothing looks it and says why, and the words of a verdict can be read on white", () => {
  const css = readFileSync("web/styles/app.css", "utf8");
  const rule = (selector: string) => {
    const start = css.indexOf(`\n${selector} {`);
    assert.ok(start >= 0, selector);
    return css.slice(start, css.indexOf("}", start));
  };
  // Before there is a receipt, and while the control is on screen, there is nothing to export or print: both buttons are kept, dimmed, and carry the reason.
  assert.match(rule('.proof__actions .btn[aria-disabled="true"]'), /cursor: default;/);
  assert.match(rule('.proof__actions .btn--ghost[aria-disabled="true"]:hover'), /border-color: var\(--line-strong\);\s*opacity: 0\.35;/);
  assert.ok(css.includes('.proof__actions .btn--ghost[aria-disabled="true"],\n.proof__actions .btn--ghost[aria-disabled="true"]:hover {'), "with the pointer on it and without");
  const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(loaded.ok);
  const page = opening(loaded.proofs.proofs[0]?.id ?? "");
  for (const key of ["proof.export", "proof.print"]) assert.ok(page.includes(`title="${en("proof.actions.off")}" aria-disabled="true">${en(key)}</button>`), key);

  // WCAG's contrast of each colour a verdict is written in, against the card it stands on: 4.5 to 1 for text of the judge page's size.
  const hex = (name: string): string => new RegExp(`\\n  --${name}: #([0-9a-f]{3,6});`).exec(css)?.[1] ?? "";
  const light = (colour: string) => {
    const pairs = colour.length === 3 ? [...colour].map((digit) => digit + digit) : (colour.match(/../g) ?? []);
    const [red, green, blue] = pairs.map((pair) => Number.parseInt(pair, 16) / 255).map((one) => (one <= 0.04045 ? one / 12.92 : ((one + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const contrast = (one: string, other: string) => {
    const [high, low] = [light(one), light(other)].sort((a, b) => b - a) as [number, number];
    return (high + 0.05) / (low + 0.05);
  };
  assert.equal(contrast("000000", "fff"), 21);
  const colours = [...css.matchAll(/\n(\.proof \[data-v="\w+"\](?:\[data-left="signature"\])?) \{\n {2}color: var\(--([\w-]+)\);/g)].map(([, selector, name]) => [selector, name] as [string, string]);
  assert.equal(colours.length, 4, "verified, a mismatch, partial, and partial for the signature alone");
  for (const [selector, name] of colours) {
    const ratio = contrast(hex(name), hex("paper"));
    assert.ok(ratio >= 4.5, `${selector}: ${ratio.toFixed(2)} to 1`);
  }
  // The same green wherever else a text is written in it: the "Paid" chip on its own ground, a webhook that was taken, and the lab's score.
  for (const [selector, ground] of [['.status[data-s="paid"]', "green-soft"], ['.outage__tries li[data-answer="204"] b', "paper"], ['.lab__score [data-rights="1"] dd', "paper"]] as const) {
    const name = /\n {2}color: var\(--([\w-]+)\);/.exec(rule(selector))?.[1] ?? "";
    const ratio = contrast(hex(name), hex(ground));
    assert.ok(ratio >= 4.5, `${selector}: ${ratio.toFixed(2)} to 1`);
  }
  assert.doesNotMatch(css, /\n {2}color: var\(--green\);/, "the lighter green is for marks and grounds, not for text");
});

// Found on 2026-12-24 by a security audit. Horizon is asked about the transactions the RPC names, so that one source can
// contradict the other. An RPC that left them out got VERIFIED twice, and Horizon was asked for nothing.
test("W-10 an event the RPC gives without its transaction verifies nothing, and Horizon is asked about the one the shop's record names", () => {
  const { sim, id } = vaultOf();
  sim.pay(id, PRICE);
  const proof = proofOf({ merchant: merchantOf(sim, id) });
  const whole = evidenceOf(sim, id);
  const read = whole.events.read ? whole.events.value : assert.fail();
  /** The same reading, with these words in place of the transactions of the payment and of the vault's own events. */
  const naming = (payment: string, own: string) =>
    verifyProof(
      proof,
      { ...whole, events: { read: true, value: { ...read, transfers: read.transfers.map((one) => ({ ...one, txHash: payment })), own: read.own.map((one) => ({ ...one, txHash: own })) } } },
      DEPLOYMENT,
      NOW,
    );
  const paid = proof.merchant?.event?.tx as string;
  const honest = naming(TX, paid);
  assert.deepEqual([honest.verdicts.ledger, honest.verdicts.merchant, transactionsOf(receipt(proof, honest))], ["VERIFIED", "VERIFIED", [TX, paid]]);

  for (const nameless of ["", "0x", "unknown", paid.toUpperCase().replace(/0/g, "O"), `${paid}0`]) {
    const report = naming(nameless, nameless);
    assert.deepEqual([report.verdicts.ledger, report.verdicts.merchant], ["PARTIAL", "PARTIAL"], nameless);
    for (const key of ["transfers", "payout", "fee", "event", "event-amounts"]) assert.deepEqual([check(report, key).status, check(report, key).why], ["unavailable", "unnamed"], key);
    // What such an RPC says went out is not shown as read either. The shop's record names a transaction, and that one can be asked about.
    const made = receipt(proof, report);
    assert.deepEqual([made.ledger.settlement, made.ledger.payments.map((one) => one.tx), transactionsOf(made)], [null, [null], [paid]]);
  }
  // One of the two without its transaction is enough to leave the layer open.
  assert.deepEqual([naming("", paid).verdicts.ledger, check(naming("", paid), "transfers").why, check(naming("", paid), "payout").status], ["PARTIAL", "unnamed", "pass"]);
  assert.deepEqual([naming(TX, "").verdicts.ledger, check(naming(TX, ""), "transfers").status, check(naming(TX, ""), "payout").why], ["PARTIAL", "pass", "unnamed"]);
  // A simulated vault has no transactions to name, and what it is compared with is its own fixture.
  const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(loaded.ok);
  const example = loaded.proofs.proofs.find((one) => one.basis === "fixture") as OrderProof;
  assert.ok(verifyProof(example, fixtureEvidence(example), DEPLOYMENT, NOW).checks.every((one) => one.why !== "unnamed"));
});
