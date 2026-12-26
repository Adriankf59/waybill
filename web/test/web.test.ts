import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { Invoice, Position, RawEvent, Transfer, Vault } from "../../packages/sdk/src/index.ts";
import { parseRecording } from "../../packages/sdk/src/index.ts";
import { Account, Asset, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";

import { depositAddress, knownAssets, TESTNET_USDC_ISSUER } from "../../packages/sdk/src/index.ts";
import {
  attentionOf,
  checkedMeta,
  encodeMeta,
  findStrays,
  History,
  idFromLink,
  loadPaidRecord,
  metaFromLink,
  metaHash,
  owesTheSame,
  paidRecord,
  payLink,
  qrWord,
  toParam,
  toView,
  withinFunds,
} from "../lib/data.ts";
import { money, toAmountText, toCsv, toUnits } from "../lib/format.ts";
import { SITE_STRINGS } from "../lib/site-strings.ts";
import { STRINGS } from "../lib/strings.ts";
import { decodeContract, encodeMuxedContract } from "../lib/strkey.ts";
import { describe } from "../lib/tokens.ts";
import { appText, invoiceLabel, reason, translate, whatsappLink } from "../lib/ui.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const NOW = Date.UTC(2026, 11, 15);
const META = encodeMeta({ merchant: "Studio Laras", description: "Design retainer, December" });

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    asset: XLM,
    amount: 100_0000000n,
    received: 0n,
    refunded: 0n,
    paidOut: 0n,
    expiresAt: 0n,
    metaHash: metaHash(META),
    status: "Open",
    ...overrides,
  };
}

// --- amounts -----------------------------------------------------------------

test("amounts show at least two decimals and at most seven", () => {
  assert.equal(money(755000000n), "75.50");
  assert.equal(money(1234_5678900n), "1,234.56789");
  assert.equal(money(751225000n), "75.1225");
  assert.equal(money(1n), "0.0000001");
  assert.equal(money(0n), "0.00");
  assert.equal(money(10_000_000_0000000n), "10,000,000.00");
});

test("typed amounts become whole units, exactly", () => {
  assert.equal(toUnits("75.5"), 755000000n);
  assert.equal(toUnits(" 1,200 "), 12000000000n);
  assert.equal(toUnits("0.0000001"), 1n);
  // No float in between: 0.1 + 0.2 style errors cannot happen.
  assert.equal(toUnits("0.3"), 3000000n);
});

test("anything that is not a positive amount is refused", () => {
  for (const text of ["", "0", "0.00", "-5", "abc", "1.2.3", "1e3", "0.00000001", "12."]) {
    assert.equal(toUnits(text), null, text);
  }
});

test("what is typed and what is shown agree", () => {
  for (const text of ["75.50", "0.0000001", "1,234.56789"]) {
    assert.equal(money(toUnits(text) as bigint), text);
  }
});

// --- invoice details ---------------------------------------------------------

test("details survive the trip through a pay link", () => {
  const param = toParam(META);
  assert.match(param, /^[A-Za-z0-9_-]+$/);
  assert.equal(metaFromLink(param), META);
  assert.equal(metaFromLink(null), null);
});

test("details are shown only when they hash to what the vault stores", () => {
  assert.deepEqual(checkedMeta(META, invoice()), {
    merchant: "Studio Laras",
    description: "Design retainer, December",
  });
  const forged = encodeMeta({ merchant: "Studio Laras", description: "Pay me instead" });
  assert.equal(checkedMeta(forged, invoice()), null);
  assert.equal(checkedMeta(null, invoice()), null);
  assert.equal(checkedMeta("not json", invoice({ metaHash: metaHash("not json") })), null);
});

test("non-Latin text in details is kept intact", () => {
  const json = encodeMeta({ merchant: "Kopi Sénja ☕", description: "請求書 12月" });
  assert.equal(metaFromLink(toParam(json)), json);
  assert.equal(checkedMeta(json, invoice({ metaHash: metaHash(json) }))?.description, "請求書 12月");
});

// --- what a screen shows -----------------------------------------------------

test("an open invoice is awaiting its full amount at its own address", () => {
  const view = toView(VAULT, 1n, invoice(), META, NOW);
  assert.equal(view.status, "awaiting");
  assert.equal(view.due, 100_0000000n);
  assert.equal(view.address, "WAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUAAAAAAAAAAAAAHRUM");
  assert.equal(view.meta?.merchant, "Studio Laras");
  assert.equal(view.expires, null);
});

test("a partly paid invoice is due only the rest", () => {
  const view = toView(VAULT, 1n, invoice({ status: "Partial", received: 40_0000000n }), null, NOW);
  assert.equal(view.status, "partial");
  assert.equal(view.held, 40_0000000n);
  assert.equal(view.due, 60_0000000n);
  assert.equal(view.meta, null);
});

test("a refund lowers what counts as received", () => {
  const view = toView(VAULT, 1n, invoice({ received: 40_0000000n, refunded: 40_0000000n }), null, NOW);
  assert.equal(view.received, 0n);
  assert.equal(view.held, 0n);
  assert.equal(view.due, 100_0000000n);
});

test("a paid invoice holds nothing and is due nothing", () => {
  const paid = invoice({ status: "Paid", received: 100_0000000n, paidOut: 100_0000000n });
  const view = toView(VAULT, 1n, paid, null, NOW);
  assert.equal(view.status, "paid");
  assert.equal(view.due, 0n);
  assert.equal(view.held, 0n);
  assert.equal(view.paidOut, 100_0000000n);
});

test("an invoice past its expiry cannot be paid, even with funds held", () => {
  const expiresAt = BigInt(NOW / 1000 - 60);
  const view = toView(VAULT, 1n, invoice({ status: "Partial", received: 10_0000000n, expiresAt }), null, NOW);
  assert.equal(view.status, "expired");
  assert.equal(view.due, 0n);
  // The held part is still there for the owner to refund.
  assert.equal(view.held, 10_0000000n);
  assert.equal(toView(VAULT, 1n, invoice({ expiresAt: expiresAt + 120n }), null, NOW).status, "awaiting");
});

test("closed invoices keep their closing status", () => {
  assert.equal(toView(VAULT, 1n, invoice({ status: "Cancelled" }), null, NOW).status, "cancelled");
  assert.equal(toView(VAULT, 1n, invoice({ status: "Refunded" }), null, NOW).status, "refunded");
  assert.equal(toView(VAULT, 1n, invoice({ status: "Cancelled" }), null, NOW).due, 0n);
});

test("the pay page says an invoice cannot be paid only of one it has read and found closed", () => {
  const page = { named: true, loaded: true, status: null, sent: false };
  const statuses = ["awaiting", "partial", "paid", "expired", "cancelled", "refunded"] as const;

  // Not read yet, or the network out of reach: it may well be open, whatever this browser has just done.
  for (const sent of [false, true]) assert.equal(qrWord({ ...page, loaded: false, sent }), "qrWait");
  // A link that names no invoice, and one that names an invoice the vault does not have.
  assert.equal(qrWord({ ...page, named: false, loaded: false }), "qrNone");
  assert.equal(qrWord(page), "qrNone");
  // Read: open, on its way, paid, and closed.
  assert.deepEqual(statuses.map((status) => qrWord({ ...page, status })), ["qr", "qr", "qrPaid", "qrClosed", "qrClosed", "qrClosed"]);
  assert.deepEqual(statuses.map((status) => qrWord({ ...page, status, sent: true })), ["qrSent", "qrSent", "qrPaid", "qrClosed", "qrClosed", "qrClosed"]);

  // Each has its words in both languages, and none of them is another's.
  const words = ["qr", "qrSent", "qrPaid", "qrClosed", "qrWait", "qrNone"].map((word) => `pay.${word}`);
  for (const lang of ["en", "id"] as const) assert.equal(new Set(words.map((key) => STRINGS[lang][key]).filter((text) => (text ?? "") !== "")).size, words.length, lang);

  // The page takes its word from here, starts from nothing else, and says "encodes the address above" only with an address above.
  const source = readFileSync("web/components/pay.tsx", "utf8");
  assert.match(source, /const qr = qrWord\(\{ named: vaultId !== null && invoiceId !== null, loaded: data\.loaded, status: invoice\?\.status \?\? null, sent: isOut\(phase\) \}\);/);
  assert.doesNotMatch(source, /pay\.qr(Closed|Paid|Sent|Wait|None)?"/);
  assert.match(source, /\{invoice === null \? null : <small>\{t\("pay\.qrNote"\)\}<\/small>\}/);
});

test("an invoice needs attention when it is short, paid over, or closed with funds inside", () => {
  const view = (overrides: Partial<Invoice>, now = NOW) => toView(VAULT, 7n, invoice(overrides), null, now);
  // Nothing to do: open and untouched, or paid exactly.
  assert.equal(attentionOf(view({})), null);
  assert.equal(attentionOf(view({ status: "Paid", received: 100_0000000n, paidOut: 100_0000000n })), null);
  // Paid in part: the rest is still due.
  assert.deepEqual(attentionOf(view({ status: "Partial", received: 40_0000000n })), { kind: "short", amount: 60_0000000n });
  // Paid over: the vault released all of it, so only the difference is named.
  assert.deepEqual(attentionOf(view({ status: "Paid", received: 125_0000000n, paidOut: 125_0000000n })), {
    kind: "over",
    amount: 25_0000000n,
  });
  // Closed with money inside: expired after a part payment, or cancelled before a refund.
  const late = NOW + 3 * 86_400_000;
  assert.deepEqual(attentionOf(view({ status: "Partial", received: 40_0000000n, expiresAt: BigInt(NOW / 1000 + 60) }, late)), {
    kind: "stuck",
    amount: 40_0000000n,
  });
  assert.deepEqual(attentionOf(view({ status: "Cancelled", received: 40_0000000n })), { kind: "stuck", amount: 40_0000000n });
  // Once it is refunded, a closed invoice is done.
  assert.equal(attentionOf(view({ status: "Cancelled", received: 40_0000000n, refunded: 40_0000000n })), null);
  assert.equal(attentionOf(view({ status: "Refunded", received: 40_0000000n, refunded: 40_0000000n })), null);
});

test("a payment goes ahead only if the invoice still asks for what the page showed", () => {
  const shown = toView(VAULT, 1n, invoice(), null, NOW);
  assert.equal(owesTheSame(shown, toView(VAULT, 1n, invoice(), null, NOW)), true);

  const paid = invoice({ status: "Paid", received: 100_0000000n, paidOut: 100_0000000n });
  const partPaid = invoice({ status: "Partial", received: 40_0000000n });
  const expired = invoice({ expiresAt: BigInt(Math.floor(NOW / 1000) - 1) });
  for (const changed of [paid, partPaid, expired, invoice({ status: "Cancelled" })]) {
    assert.equal(owesTheSame(shown, toView(VAULT, 1n, changed, null, NOW)), false);
  }
});

test("a pay link opens the static pay page and carries the details it was given", () => {
  const link = new URL(payLink(VAULT, 7n, META, "https://waybill.example"));
  assert.equal(link.origin + link.pathname, "https://waybill.example/pay/");
  assert.equal(link.searchParams.get("vault"), VAULT);
  assert.equal(link.searchParams.get("id"), "7");
  assert.equal(metaFromLink(link.searchParams.get("d")), META);
  assert.equal(new URL(payLink(VAULT, 7n, null, "https://waybill.example")).searchParams.has("d"), false);
});

// Found on 2026-12-26 by the last review: with a number of twenty digits that is too large, the page said for ever that the network was out of reach.
test("a pay link names an invoice only by a number that an invoice can have", () => {
  const largest = 2n ** 64n - 1n;
  assert.deepEqual(["1", "0042", largest.toString()].map(idFromLink), [1n, 42n, largest]);
  for (const none of [(largest + 1n).toString(), "9".repeat(20), "9".repeat(21), "0", "", "-1", "1.5", "1e3", "0x10", " 7", null]) assert.equal(idFromLink(none), null, String(none));
  // A number that is none leaves the page without an invoice, and it says that the link does not say which one.
  assert.match(readFileSync("web/components/pay.tsx", "utf8"), /const invoiceId = idFromLink\(params\.get\("id"\)\);/);
});

test("copy falls back to English, then to the key, and fills in values", () => {
  assert.equal(appText("id", "status.paid"), STRINGS.id["status.paid"]);
  assert.equal(translate({ en: { a: "Hi {name}" }, id: {} }, "id", "a", { name: "Laras" }), "Hi Laras");
  assert.equal(translate({ en: {}, id: {} }, "en", "missing.key"), "missing.key");
  assert.equal(translate({ en: { a: "{amount} {asset}" }, id: {} }, "en", "a", { amount: "1.00", asset: "USDC" }), "1.00 USDC");
  // A value left out stays empty rather than guessing an asset.
  assert.equal(translate({ en: { a: "{amount} {asset}" }, id: {} }, "en", "a", { amount: "1.00" }), "1.00 ");
});

test("both languages have the same keys", () => {
  for (const strings of [STRINGS, SITE_STRINGS]) {
    assert.deepEqual(Object.keys(strings.id).sort(), Object.keys(strings.en).sort());
  }
});

test("every state and review reason the shop's server can report has words in both languages", () => {
  const keys = [
    ...["pending", "retrying", "fulfilled", "needs_review"].map((state) => `shop.state.${state}`),
    ...["no-order", "other-vault", "other-asset", "other-amount"].map((reason) => `shop.review.${reason}`),
    "shop.retrying",
    "shop.paidOver",
    // What the pay flow says when an invoice can no longer be paid, and when it was paid over.
    "pay.expiredMsg",
    "pay.cancelledMsg",
    "pay.paidOver",
  ];
  for (const lang of ["en", "id"] as const) {
    for (const key of keys) assert.ok((STRINGS[lang][key] ?? "").length > 0, `${lang}: ${key}`);
  }
});

test("the landing page's small address encoder matches the SDK", () => {
  const contract = decodeContract(VAULT);
  for (const id of [1n, 41n, 2n ** 64n - 1n]) assert.equal(encodeMuxedContract(contract, id), depositAddress(VAULT, id));
});

test("labels and error reasons stay short", () => {
  assert.equal(invoiceLabel(7n), "#0007");
  assert.equal(reason(new Error("first line\nhost diagnostics")), "first line");
  assert.equal(reason("x".repeat(400)).length, 160);
});

test("amounts become the decimal text Stellar operations take", () => {
  assert.equal(toAmountText(125_000_000n), "12.5000000");
  assert.equal(toAmountText(1n), "0.0000001");
  assert.equal(toAmountText(0n), "0.0000000");
  assert.throws(() => toAmountText(-1n));
});

test("testnet offers USDC first, then XLM, with their contract addresses", () => {
  const [usdc, xlm] = knownAssets(Networks.TESTNET);
  assert.equal(usdc?.code, "USDC");
  assert.equal(usdc?.asset.getIssuer(), TESTNET_USDC_ISSUER);
  assert.equal(usdc?.contract, "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
  assert.equal(usdc?.needsTrustline, true);
  assert.equal(xlm?.code, "XLM");
  assert.equal(xlm?.contract, XLM);
  assert.equal(xlm?.needsTrustline, false);
  // Circle's testnet issuer means nothing on another network.
  assert.deepEqual(knownAssets(Networks.PUBLIC).map((known) => known.code), ["XLM"]);
});

test("the demo wallet's approval names what a transaction does", () => {
  const usdc = new Asset("USDC", TESTNET_USDC_ISSUER);
  const build = (operation: ReturnType<typeof Operation.changeTrust>) =>
    new TransactionBuilder(new Account(TESTNET_USDC_ISSUER, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(operation)
      .setTimeout(0)
      .build();
  assert.deepEqual(describe(build(Operation.changeTrust({ asset: usdc }))), { kind: "trustline", code: "USDC" });
  const swap = Operation.pathPaymentStrictReceive({
    sendAsset: Asset.native(),
    sendMax: "25.0000000",
    destination: TESTNET_USDC_ISSUER,
    destAsset: usdc,
    destAmount: "10.0000000",
    path: [],
  });
  assert.deepEqual(describe(build(swap)), { kind: "swap", code: "USDC", receive: "10.0000000", payAtMost: "25.0000000" });
});

// --- funds outside invoices, receipts, sharing -------------------------------

const PAYER = "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5";
const OTHER_TOKEN = "CCAT62BEIRIVMCPVL6LYRJNBXHAMD2A37VO7PZ2DKLEEP7LSCW33CVV4";
const at = (ledger: number, event = 0): Position => ({ toid: BigInt(ledger) << 32n, event });

function incoming(ledger: number, muxId: bigint | null, amount: bigint, overrides: Partial<Transfer> = {}): Transfer {
  return { position: at(ledger), ledger, txHash: `tx${ledger}`, token: XLM, from: PAYER, to: VAULT, amount, muxId, ...overrides };
}

/** An event of the vault, shaped as the RPC reader hands it over. */
function emitted(ledger: number, topics: unknown[], data: unknown, event = 0): RawEvent {
  return {
    id: `${BigInt(ledger) << 32n}-${event}`,
    ledger,
    ledgerClosedAt: new Date(NOW + ledger * 1000).toISOString(),
    txHash: `own${ledger}`,
    contractId: VAULT,
    topics,
    data,
  };
}
const settledEvent = (ledger: number, id: bigint, amount: bigint, reported: Position) =>
  emitted(ledger, ["invoice_settled", id], { amount, held: amount, toid: reported.toid, event: reported.event });

test("transfers no invoice took are listed with the reason, newest first", () => {
  const invoices = new Map<bigint, Invoice>([
    [1n, invoice({ status: "Paid", received: 100_0000000n, paidOut: 100_0000000n })],
    [2n, invoice()],
  ]);
  const transfers = [
    incoming(100, 1n, 100_0000000n), // paid invoice 1
    incoming(101, null, 5_0000000n), // no number
    incoming(102, 999n, 6_0000000n), // a number that names nothing
    incoming(103, 1n, 7_0000000n), // paid twice
    incoming(104, 2n, 18_0000000n), // behind the cursor, never settled
    incoming(106, 2n, 19_0000000n), // the reconciler has not come to it yet
    incoming(107, null, 1n, { token: OTHER_TOKEN }), // a token nobody asked about
    incoming(99, 2n, 0n), // nothing, which anyone can send
    incoming(108, null, 0n),
  ];
  const found = findStrays({
    transfers,
    ownEvents: [settledEvent(100, 1n, 100_0000000n, at(100))],
    invoices,
    cursor: at(105),
    now: NOW / 1000,
    tokens: new Set([XLM]),
  });
  assert.deepEqual(
    found.strays.map((stray) => [stray.ledger, stray.reason]),
    [
      [104, "passed over"],
      [103, "invoice closed"],
      [102, "unknown invoice"],
      [101, "no invoice number"],
    ],
  );
  assert.deepEqual([...found.pending], [[XLM, 19_0000000n]]);
});

test("a stray transfer leaves the list once the same amount went back to its sender", () => {
  const transfers = [incoming(101, null, 5_0000000n), incoming(102, null, 5_0000000n), incoming(103, 999n, 6_0000000n)];
  const sentBack = emitted(110, ["unallocated_withdrawn", XLM], { to: PAYER, amount: 5_0000000n });
  const elsewhere = emitted(111, ["unallocated_withdrawn", XLM], { to: TESTNET_USDC_ISSUER, amount: 6_0000000n });
  const found = findStrays({
    transfers,
    ownEvents: [sentBack, elsewhere],
    invoices: new Map(),
    cursor: null,
    now: NOW / 1000,
    tokens: new Set([XLM]),
  });
  // One of the two equal transfers was returned; a withdrawal to another address explains nothing.
  assert.deepEqual(found.strays.map((stray) => stray.ledger), [103, 102]);
});

test("strays are shown only while the vault holds the funds to send them back", () => {
  const found = findStrays({
    transfers: [incoming(101, null, 5_0000000n), incoming(102, null, 6_0000000n), incoming(103, 1n, 19_0000000n)],
    ownEvents: [],
    invoices: new Map([[1n, invoice()]]),
    cursor: null,
    now: NOW / 1000,
    tokens: new Set([XLM]),
  });
  // 19 is on its way to invoice 1. Of the other 11, the vault holds 8: the newer stray and 2 nothing explains.
  const fits = withinFunds(found, new Map([[XLM, 27_0000000n]]));
  assert.deepEqual(fits.shown.map((stray) => stray.ledger), [102]);
  assert.deepEqual([...fits.other], [[XLM, 2_0000000n]]);

  // Everything accounted for: both strays, nothing else.
  const all = withinFunds(found, new Map([[XLM, 30_0000000n]]));
  assert.deepEqual(all.shown.map((stray) => stray.ledger), [102, 101]);
  assert.equal(all.other.size, 0);
});

test("a paid invoice's record names each payment and the settlement", () => {
  const events = [
    emitted(90, ["invoice_created", 4n], {}),
    settledEvent(101, 4n, 40_0000000n, at(100)),
    settledEvent(121, 4n, 60_0000000n, at(120)),
    emitted(121, ["invoice_paid", 4n], { payout: PAYER, net: 99_5000000n, fee: 5000000n }, 1),
    settledEvent(130, 5n, 1n, at(129)), // another invoice
  ];
  const record = paidRecord(4n, events, [incoming(100, 4n, 40_0000000n)]);
  assert.deepEqual(record, {
    paidAt: NOW + 121_000,
    settleTx: "own121",
    payout: PAYER,
    net: 99_5000000n,
    fee: 5000000n,
    payments: [
      { amount: 40_0000000n, ledger: 100, from: PAYER, txHash: "tx100" },
      // Its transfer was not read: the amount and ledger still come from the vault.
      { amount: 60_0000000n, ledger: 120, from: null, txHash: null },
    ],
    recorded: false,
  });
  assert.equal(paidRecord(5n, events, []), null);
});

test("CSV cells are quoted when they must be, and never start a formula", () => {
  const csv = toCsv([
    ["Invoice", "Description"],
    ["#0001", 'Logo, "final" version'],
    ["#0002", "=HYPERLINK(\"https://evil.example\")"],
    ["#0003", "line one\nline two"],
  ]);
  assert.equal(
    csv,
    'Invoice,Description\r\n#0001,"Logo, ""final"" version"\r\n#0002,"\'=HYPERLINK(""https://evil.example"")"\r\n#0003,"line one\nline two"\r\n',
  );
});

test("a WhatsApp link carries the whole message", () => {
  const link = new URL(whatsappLink("Invoice #0007: 25.00 USDC\nPay here: https://waybill.example/pay/?vault=C&id=7"));
  assert.equal(link.origin + link.pathname, "https://wa.me/");
  assert.equal(link.searchParams.get("text"), "Invoice #0007: 25.00 USDC\nPay here: https://waybill.example/pay/?vault=C&id=7");
});

// --- what the RPC no longer serves -----------------------------------------

/** The example vault's recording that ships in `history/`: invoices 1 and 2 paid, 3 cancelled. */
const shipped = () => {
  const text = readFileSync(new URL(`../../history/${VAULT}.json`, import.meta.url), "utf8");
  const recording = parseRecording(JSON.parse(text));
  assert.ok(recording !== null, "the shipped recording is a recording");
  return recording;
};
/** A vault whose RPC has dropped everything older than ledger 9,000,010 and has seen nothing since. */
const forgetful = { id: VAULT, chain: { server: { getHealth: async () => ({ oldestLedger: 9_000_000, latestLedger: 9_000_100 }), getEvents: async () => ({ events: [] }) } } } as unknown as Vault;

test("the recordings that ship with the code are whole", () => {
  const recording = shipped();
  assert.equal(recording.vault, VAULT);
  assert.equal(recording.networkPassphrase, Networks.TESTNET);
  assert.equal(recording.truncated, false);
  assert.ok(recording.own.length >= 10 && recording.transfers.length >= 2);
});

test("a receipt older than the RPC serves is read from a recording, and says so", async () => {
  assert.equal(await loadPaidRecord(forgetful, 1n), null, "without a recording there is nothing to show");
  const record = await loadPaidRecord(forgetful, 1n, async () => shipped());
  assert.ok(record !== null);
  assert.equal(record.recorded, true);
  // The settlement and the payment docs/status.md lists for invoice 1.
  assert.equal(record.settleTx, "1fc55ca151dde4b47e373ab23d532d22b09d08db3fdd9d5f1f3f1435ad6385b7");
  assert.equal(record.net + record.fee, 250000000n);
  assert.deepEqual(
    record.payments.map((payment) => [payment.amount, payment.txHash]),
    [[250000000n, "7c64331141a4a42c19bf93521f5df6fd622caf5c289323c30bb620f3881b70b8"]],
  );
  // An invoice that was never paid has no record in the recording either.
  assert.equal(await loadPaidRecord(forgetful, 4n, async () => shipped()), null);
  // A recording of another vault is not used.
  assert.equal(await loadPaidRecord({ ...forgetful, id: "CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU" } as Vault, 1n, async () => shipped()), null);
});

test("a dashboard's history takes from a recording what the RPC no longer serves, and marks where that ends", async () => {
  const bare = new History(forgetful);
  await bare.refresh();
  assert.deepEqual(bare.of(1n), []);
  assert.equal(bare.recordedBefore, null);

  const history = new History(forgetful);
  history.useRecording(shipped());
  assert.equal(await history.refresh(), true);
  assert.deepEqual(history.of(1n).map((entry) => entry.type), ["created", "received", "paid"]);
  assert.deepEqual(history.of(3n).map((entry) => entry.type), ["created", "cancelled"]);
  assert.equal((history.of(1n)[1] as { from: string | null }).from, "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5");
  assert.equal(history.recordedBefore, 9_000_010);
  // Asking again adds nothing: the recording is taken once.
  assert.equal(await history.refresh(), false);
});
