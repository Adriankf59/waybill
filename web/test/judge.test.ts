// The judge page (stage 3D, reordered in 3H): that a finished order's proof
// is one click away and needs no wallet (J01), that its states are said in
// words and its structure is one a keyboard and a screen reader can use
// (J02), that it shows every verifier status and a ledger out of reach, links
// nowhere that is not there and claims no verified deployment (J03), that
// nothing private is on it (J04), and that the old ways in are where they
// were (J05). Stage 3H: the first screen says the buyer's problem with a
// still from the lab's opening and offers the ways in in the order asked for
// (H01), and the known limits follow the proof the page opens.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { parseDeployment } from "../../packages/release/src/deployment.ts";
import { SimLedger } from "../../packages/shop/src/sim.ts";
import { GUIDE } from "../lib/docs-content.ts";
import { money } from "../lib/format.ts";
import { checkOf, CI_RUN, ciRunUrl, DEPLOYMENT_CHECK, featured, firstProof, kindOf, limitOf, linksOf, noProofLine, openingOf, PATHS, proofPath, quickStart, recoveryFacts, releaseOf, tourOf, VIDEO, WORDS, wordsOf, type DeploymentCheck, type Featured } from "../lib/judge.ts";
import { loadProofs, receiptOf, verifyProof, type LedgerEvidence, type OrderProof, type Proofs, type PublicReceipt, type Verdict } from "../lib/proof.ts";
import { loadTrace, scenarioOf, shelfOf, viewOf, type Replay } from "../lib/recovery.ts";
import { currencyFrom } from "../lib/shop.ts";
import { STRINGS } from "../lib/strings.ts";

(globalThis as { React?: unknown }).React = React;
type View = (props: Record<string, unknown>) => React.ReactNode;
const { JudgePage, JudgeView, ProofStatus } = (await import(String("../components/judge.tsx"))) as { JudgePage: View; JudgeView: View; ProofStatus: View };

const en = (key: string) => STRINGS.en[key] as string;
const clean = (markup: string) => markup.replaceAll("&#x27;", "'").replaceAll("&amp;", "&").replaceAll("&quot;", '"');
const PAGE = clean(renderToStaticMarkup(React.createElement(JudgePage, {})));
// Outside a build, the link component writes a page's address without the closing slash the built site serves it at
// (`trailingSlash` is the build's setting). The addresses are compared as the site has them.
const local = (href: string) => (href.startsWith("/") ? href.replace(/^(\/[\w-]+)(?=\?|#|$)/, "$1/") : href);
const hrefs = (markup: string) => [...markup.matchAll(/href="([^"]*)"/g)].map(([, href]) => local(href as string));

const DEPLOYMENT = parseDeployment(JSON.parse(readFileSync("deployments/testnet.json", "utf8")));
/** What the page ranks proofs by: the network it reads and the manifest's vaults. */
const SITE = { network: DEPLOYMENT.network.passphrase, contracts: DEPLOYMENT.contracts };
const published = (): Proofs => {
  const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(loaded.ok);
  return loaded.proofs;
};
/** The lab's recordings as the lab and the judge page load them: the recorded testnet payment first. */
const SHELF = shelfOf({ recorded: loadTrace(JSON.parse(readFileSync("web/lib/recovery-testnet.json", "utf8"))), fixture: loadTrace(JSON.parse(readFileSync("web/lib/recovery-trace.json", "utf8"))) });
/** The page's data, made in the test from the same sources the page reads. */
const BASE = {
  found: featured(published(), SITE),
  published: { ok: true, count: published().proofs.length, fixtures: published().proofs.filter((one) => one.basis === "fixture").length },
  replays: SHELF.replays,
  release: releaseOf(DEPLOYMENT),
  check: checkOf(releaseOf(DEPLOYMENT), DEPLOYMENT_CHECK),
  onTestnet: true,
};
const view = (data: Record<string, unknown>) => clean(renderToStaticMarkup(React.createElement(JudgeView, { data })));
/** The first screen: the heading, the still from the lab's opening and the ways in, before the cards. */
const topOf = (markup: string) => markup.slice(markup.indexOf('<div class="judge__top">'), markup.indexOf('<ol class="judge__paths"'));
/** The pages the site is built with, as the addresses they are served at. */
const ROUTES = ["/", ...readdirSync("web/app/(app)", { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(`web/app/(app)/${entry.name}/page.tsx`)).map((entry) => `/${entry.name}/`)];

// --- J01 ------------------------------------------------------------------------------------

test("J01 the published proof is one click from the judge page, by a link that needs no wallet and no login, and is called what it is", () => {
  const found = featured(published(), SITE);
  const first = firstProof(found) as OrderProof;
  // What was read from a network comes before what was simulated; both are published, by their own ids.
  assert.deepEqual([first.basis, found.simulated?.basis, found.ledger?.merchant], ["testnet", "fixture", null]);
  assert.equal(first, found.order ?? found.ledger);
  // The page features what the site reads: the list it ships with gives the same answer with and without the manifest.
  assert.deepEqual(featured(published()), found);
  assert.match(proofPath(first), /^\/proof\/\?id=[osl][0-9a-f]{24}$/);
  // The page links straight to it three times (the first screen's way in, its card, and the proof it has already checked), and to the simulated whole order.
  assert.equal(hrefs(PAGE).filter((href) => href === proofPath(first)).length, 3);
  assert.ok(hrefs(PAGE).includes(proofPath(found.simulated as OrderProof)));
  assert.ok(PAGE.includes(en("judge.path.proof.go")) && PAGE.includes(en("judge.live.open")) && PAGE.includes(en("judge.path.proof.simulated")));
  // The three ways in, in the order asked for (H01): the recovery demo, the proof, the live checkout. The second is called
  // what its proof is: with no order of the live shop published, a payment, never an order, and nothing on the page says completed.
  const paths = [...PAGE.matchAll(/<li class="card">.*?<h2>(.*?)<\/h2>/gs)].map(([, title]) => title);
  assert.equal(kindOf(first), found.order === null ? "ledger" : "order");
  assert.deepEqual(paths, [en("judge.path.lab"), en(found.order === null ? "judge.path.payment" : "judge.path.proof"), en("judge.path.checkout")]);
  if (found.order === null) {
    for (const key of ["judge.path.proof", "judge.live.title", "judge.path.proof.order"]) assert.ok(!PAGE.includes(en(key)), key);
    assert.ok(PAGE.includes(`<h2 id="judge-proof">${en("judge.live.title.payment")}</h2>`) && PAGE.includes(en("judge.path.proof.noOrder")));
    // Its tags name the ledger and not a merchant's record, which it does not have.
    const card = PAGE.slice(PAGE.indexOf(`<h2>${en("judge.path.payment")}`), PAGE.indexOf("</li>", PAGE.indexOf(`<h2>${en("judge.path.payment")}`)));
    assert.ok(card.includes(en("proof.src.ledger")) && !card.includes(en("proof.src.merchant")));
  }
  for (const href of [PATHS.xlm, PATHS.usdc, PATHS.lab]) assert.ok(hrefs(PAGE).includes(href), href);
  // The page is drawn at build time: it reads no address, so a direct visit and a refresh need nothing but the file.
  const shell = readFileSync("web/components/judge.tsx", "utf8");
  assert.doesNotMatch(shell, /useSearchParams|useHydrated|location\.|localStorage|sessionStorage/);
  assert.doesNotMatch(readFileSync("web/app/(app)/judge/page.tsx", "utf8"), /Suspense|searchParams/);
  assert.ok(PAGE.includes(en("judge.title")) && PAGE.includes(en("judge.lede")));
  // With nothing published, "verify" still leads somewhere that exists, and no proof is invented.
  assert.equal(firstProof(featured({ schema: "waybill-order-proofs/1", proofs: [] })), null);
  const onlySimulated = featured({ schema: "waybill-order-proofs/1", proofs: [found.simulated as OrderProof] });
  assert.equal(firstProof(onlySimulated), found.simulated);
  // An order whose file the shop did not release is not offered as a finished order, published or not.
  const held: OrderProof = {
    ...first,
    id: `o${"1".repeat(24)}`,
    merchant: { product: "icons", currency: "XLM", asked: "100000000", state: "needs_review", entitlements: 0, deliveries: 1, acknowledgedAt: "2026-12-20T00:00:00Z", fulfilledAt: null, review: "other-amount", event: null, recordedAt: "2026-12-20T00:00:00Z" },
  };
  const withHeld = featured({ schema: "waybill-order-proofs/1", proofs: [held, found.simulated as OrderProof] });
  assert.deepEqual([withHeld.order, withHeld.ledger, firstProof(withHeld)], [null, null, found.simulated]);
  // A shipped order of the shop's on a network is, and it then comes before a proof of the ledger alone.
  const shipped: OrderProof = {
    ...held,
    id: `o${"2".repeat(24)}`,
    merchant: {
      ...(held.merchant as NonNullable<OrderProof["merchant"]>),
      state: "fulfilled",
      entitlements: 1,
      fulfilledAt: "2026-12-20T00:00:05Z",
      review: null,
      event: { id: "4294967296-0", tx: "cd".repeat(32), ledger: 1000, paidAt: "2026-12-20T00:00:00Z", asked: "100000000", net: "99500000", fee: "500000" },
    },
  };
  assert.equal(firstProof(featured({ schema: "waybill-order-proofs/1", proofs: [found.ledger as OrderProof, held, shipped, found.simulated as OrderProof] })), shipped);
});

test("J01 of several proofs the page features a shipped order on the network it reads: the demo shop's vault first, then the newest payment, whatever the list's order", () => {
  const vaultOf = (role: string) => (DEPLOYMENT.contracts.find((contract) => contract.role === role) as { id: string }).id;
  const [shop, legacy, example] = [vaultOf("demo-shop"), vaultOf("legacy"), vaultOf("example")];
  const proofs = (list: OrderProof[]): Proofs => ({ schema: "waybill-order-proofs/1", proofs: list });
  const shipped = (id: string, vault: string, paidAt: string, more: Partial<OrderProof> = {}): OrderProof => ({
    id,
    basis: "testnet",
    network: NETWORK,
    vault,
    invoice: "1",
    asset: XLM,
    fixture: null,
    merchant: {
      product: "icons",
      currency: "XLM",
      asked: "100000000",
      state: "fulfilled",
      entitlements: 1,
      deliveries: 1,
      acknowledgedAt: paidAt,
      fulfilledAt: paidAt,
      review: null,
      event: { id: "4294967296-0", tx: "cd".repeat(32), ledger: 1000, paidAt, asked: "100000000", net: "99500000", fee: "500000" },
      recordedAt: paidAt,
    },
    ...more,
  });
  const both = (list: OrderProof[]) => [featured(proofs(list), SITE), featured(proofs([...list].reverse()), SITE)];

  // An order of the demo shop's vault comes before one of the shop's old vault, even one paid later.
  const oldShop = shipped(`o${"1".repeat(24)}`, legacy, "2026-12-21T05:00:00Z");
  const newShop = shipped(`o${"f".repeat(24)}`, shop, "2026-12-21T03:32:01Z");
  for (const found of both([oldShop, newShop])) assert.equal(found.order, newShop);
  // Two of the same vault: the newer payment, which the RPC is likelier still to serve.
  const earlier = shipped(`o${"0".repeat(24)}`, shop, "2026-12-21T01:00:00Z");
  for (const found of both([earlier, newShop])) assert.equal(found.order, newShop);
  // A vault the manifest lists comes before one it does not.
  const stranger = shipped(`o${"2".repeat(24)}`, "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA", "2026-12-22T00:00:00Z");
  for (const found of both([stranger, oldShop])) assert.equal(found.order, oldShop);
  // The same payment time: the id decides, so the same list always gives the same proof.
  const twin = shipped(`o${"e".repeat(24)}`, shop, "2026-12-21T03:32:01Z");
  for (const found of both([newShop, twin])) assert.equal(found.order, twin);

  // An order on another network than the site reads is not featured, even alone: the payment proof comes first then.
  const payment: OrderProof = { id: `l${"1".repeat(24)}`, basis: "testnet", network: NETWORK, vault: example, invoice: "1", asset: XLM, merchant: null, fixture: null };
  const away = shipped(`o${"3".repeat(24)}`, shop, "2026-12-23T00:00:00Z", { network: "Public Global Stellar Network ; September 2015" });
  for (const found of both([away, payment])) assert.deepEqual([found.order, found.ledger, firstProof(found)], [null, payment, payment]);
  // An order whose file the shop holds back is not a completed order, published or not.
  const held = shipped(`o${"4".repeat(24)}`, shop, "2026-12-23T00:00:00Z");
  held.merchant = { ...(held.merchant as NonNullable<OrderProof["merchant"]>), state: "needs_review", entitlements: 0, fulfilledAt: null, review: "other-amount", event: null };
  for (const found of both([held, payment])) assert.deepEqual([found.order, firstProof(found)], [null, payment]);
  // Payments alone: the demo shop's vault before an example vault, and of one vault the later invoice, whatever the ids.
  const shopPayment: OrderProof = { ...payment, id: `l${"f".repeat(24)}`, vault: shop };
  for (const found of both([payment, shopPayment])) assert.equal(found.ledger, shopPayment);
  // The earlier invoice has the id that sorts first, so only the invoice's number can put the later one first.
  const laterPayment: OrderProof = { ...shopPayment, id: `l${"9".repeat(24)}`, invoice: "50" };
  const earlierPayment: OrderProof = { ...shopPayment, id: `l${"0".repeat(24)}`, invoice: "2" };
  for (const found of both([earlierPayment, laterPayment])) assert.equal(found.ledger, laterPayment);
  // An empty list features nothing, and the page then says so.
  assert.deepEqual(featured(proofs([]), SITE), { order: null, ledger: null, simulated: null });
});

test("J01 the checked proof's heading says what it is: a completed order, a payment alone, or a simulation", () => {
  const order: OrderProof = { ...proof, id: `o${"5".repeat(24)}`, merchant: { product: "icons", currency: "XLM", asked: "100000000", state: "fulfilled", entitlements: 1, deliveries: 1, acknowledgedAt: "2026-12-20T00:00:05Z", fulfilledAt: "2026-12-20T00:00:05Z", review: null, event: { id: "4294967296-0", tx: "cd".repeat(32), ledger: 1000, paidAt: "2026-12-20T00:00:00Z", asked: "100000000", net: "99500000", fee: "500000" }, recordedAt: "2026-12-20T01:00:00Z" } };
  const simulated = (published().proofs.find((one) => one.basis === "fixture") as OrderProof);
  for (const [one, title, kind] of [[proof, "judge.live.title.payment", "ledger"], [order, "judge.live.title", "order"], [simulated, "judge.live.title.simulated", "fixture"]] as const) {
    const drawn = clean(renderToStaticMarkup(React.createElement(ProofStatus, { proof: one, receipt: null, checking: true, onAgain: () => undefined })));
    assert.equal(kindOf(one), kind);
    assert.ok(drawn.includes(`<h2 id="judge-proof">${en(title)}</h2>`), title);
    assert.ok(drawn.includes(en(`proof.kind.${kind}`)), kind);
    // Only a shipped order of the shop's is called completed, in either language.
    assert.equal(drawn.includes(en("judge.live.title")), kind === "order", kind);
    for (const lang of ["en", "id"] as const) {
      const said = STRINGS[lang][title] as string;
      assert.ok(said.length > 0, `${title} ${lang}`);
      assert.equal(said === STRINGS[lang]["judge.live.title"], kind === "order", `${kind} ${lang}`);
      assert.equal(/completed|selesai/i.test(said), kind === "order", `${kind} ${lang}: ${said}`);
    }
  }
  assert.match(STRINGS.id["judge.live.title.payment"] as string, /pembayaran/i);
  assert.doesNotMatch(STRINGS.id["judge.live.title.payment"] as string, /pesanan|selesai/i);
  assert.doesNotMatch(en("judge.live.title.payment"), /order|complete/i);
});

test("J01 every kind of proof has its own words on the third way in, and with none the way in is the list", () => {
  const order: OrderProof = { ...proof, id: `o${"6".repeat(24)}`, merchant: { product: "icons", currency: "XLM", asked: "1", state: "fulfilled", entitlements: 1, deliveries: 1, acknowledgedAt: "2026-12-20T00:00:05Z", fulfilledAt: "2026-12-20T00:00:05Z", review: null, event: { id: "4294967296-0", tx: "cd".repeat(32), ledger: 1000, paidAt: "2026-12-20T00:00:00Z", asked: "1", net: "1", fee: "0" }, recordedAt: "2026-12-20T01:00:00Z" } };
  const simulated = published().proofs.find((one) => one.basis === "fixture") as OrderProof;
  assert.deepEqual([wordsOf(order), wordsOf(proof), wordsOf(simulated), wordsOf(null)], [WORDS.order, WORDS.ledger, WORDS.fixture, WORDS.none]);
  // An order names the ledger and the merchant's record; a payment the ledger alone; a simulation its fixture; no proof, nothing.
  assert.deepEqual(
    Object.fromEntries(Object.entries(WORDS).map(([kind, words]) => [kind, [words.path, words.note, words.title, words.tags, words.limit]])),
    {
      order: ["judge.path.proof", "judge.path.proof.order", "judge.live.title", ["proof.src.ledger", "proof.src.merchant"], "judge.limits.3.order"],
      ledger: ["judge.path.payment", "judge.path.proof.noOrder", "judge.live.title.payment", ["proof.src.ledger"], "judge.limits.3.ledger"],
      fixture: ["judge.path.simulated", "judge.path.proof.simulatedOnly", "judge.live.title.simulated", ["proof.src.fixture"], "judge.limits.3.fixture"],
      none: ["proof.index", null, "judge.live.none", [], null],
    },
  );
  // The words of a shipped order are its own: no other kind says "Verify an order", "Completed order" or that a shipped order is published.
  for (const [kind, words] of Object.entries(WORDS)) {
    if (kind === "order") continue;
    for (const key of [words.path, words.note, words.title, words.limit]) {
      for (const lang of ["en", "id"] as const) {
        const said = key === null ? "" : (STRINGS[lang][key] as string);
        assert.ok(key === null || said.length > 0, `${key} ${lang}`);
        assert.doesNotMatch(said, /completed|selesai|Verify an order|Verifikasi (sebuah )?pesanan|is a shipped order|sudah terkirim|An order of the demo shop is published|Sebuah pesanan toko demo diterbitkan/i, `${kind} ${key} ${lang}`);
      }
    }
  }
  // A simulation's way in says what it is, not that it was read from the ledger.
  assert.equal(WORDS.fixture.fine, "proof.simulated");
  // With nothing to check: a list that does not read, an empty list, or proofs of another network only, each said for what it is.
  assert.deepEqual([noProofLine({ ok: false, count: 0 }), noProofLine({ ok: true, count: 0 }), noProofLine({ ok: true, count: 2 })], ["proof.broken", "judge.live.none", "judge.live.elsewhere"]);
  for (const key of ["judge.live.none", "judge.live.elsewhere", "proof.broken"]) for (const lang of ["en", "id"] as const) assert.ok((STRINGS[lang][key] ?? "").length > 0, `${key} ${lang}`);
});

// --- J02 ------------------------------------------------------------------------------------

test("J02 the page is one a keyboard and a screen reader can use, and every line is in both languages", () => {
  // One heading for the page, and every part under a heading of its own that names it.
  assert.equal(PAGE.match(/<h1[ >]/g)?.length, 1);
  const labelled = [...PAGE.matchAll(/aria-labelledby="([\w-]+)"/g)].map(([, id]) => id);
  assert.deepEqual(labelled, ["judge-state", "judge-proof", "judge-demo", "judge-dep", "judge-ci", "judge-dev", "judge-limits"]);
  for (const id of labelled) assert.match(PAGE, new RegExp(`<h2 id="${id}">`));
  // The ways in are a numbered list with a name, on the first screen as a named navigation; what changes after loading is announced.
  assert.ok(PAGE.includes(`<ol class="judge__paths" aria-label="${en("judge.paths")}">`));
  assert.ok(PAGE.includes(`<nav class="judge__tour" aria-label="${en("judge.tour")}"><ol>`));
  assert.match(PAGE, /<div aria-live="polite">/);
  // Every control is a link or a button, so each takes the keyboard by itself; none is a div with a handler.
  assert.doesNotMatch(readFileSync("web/components/judge.tsx", "utf8"), /<div[^>]*onClick|<span[^>]*onClick|tabIndex=\{-1\}/);
  assert.match(PAGE, /<button type="button" class="btn btn--ghost" aria-disabled="false">/);
  // A link that leaves the site opens beside it and gives the new page no handle on this one.
  for (const [tag] of PAGE.matchAll(/<a [^>]*target="_blank"[^>]*>/g)) assert.match(tag, /rel="noopener"/);
  // The code sample can be reached and scrolled without a mouse.
  assert.match(PAGE, /<pre tabindex="0">/);

  const sources = ["web/components/judge.tsx", "web/lib/judge.ts"].map((file) => readFileSync(file, "utf8")).join("\n");
  const used = new Set<string>();
  for (const [, key] of sources.matchAll(/"((?:judge|common|proof|lab|shop|pay)\.[\w.-]+)"/g)) used.add(key as string);
  for (const role of ["demo-shop", "example", "legacy"]) used.add(`judge.dep.role.${role}`);
  used.add(`judge.ci.${CI_RUN.conclusion}`);
  for (const kind of ["fixture", "ledger", "order"]) used.add(`proof.kind.${kind}`);
  assert.ok(used.size > 80, `only ${used.size} keys were found`);
  // Names that are the same in both languages; everything else left the same was not translated.
  const same = new Set(["judge.ci.commit", "judge.state.merchant", "judge.state.file"]);
  for (const key of used) {
    for (const lang of ["en", "id"] as const) assert.ok((STRINGS[lang][key] ?? "").length > 0, `${key} is missing in ${lang}`);
    if (key.startsWith("judge.") && !same.has(key)) assert.notEqual(STRINGS.en[key], STRINGS.id[key], `${key} is the same text in both languages`);
    const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
    assert.deepEqual(names(STRINGS.id[key] as string), names(STRINGS.en[key] as string), key);
  }
  assert.deepEqual(Object.keys(STRINGS.en).filter((key) => key.startsWith("judge.") && !used.has(key)), []);
  // No line promises a duration: how long the tour takes is measured, not written into the page.
  for (const lang of ["en", "id"] as const) {
    for (const key of Object.keys(STRINGS[lang]).filter((one) => one.startsWith("judge."))) assert.doesNotMatch(STRINGS[lang][key] as string, /\b(minutes?|menit|seconds?|detik)\b/i, key);
  }
});

// --- J03 ------------------------------------------------------------------------------------

const NETWORK = "Test SDF Network ; September 2015";
const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const proof: OrderProof = { id: `l${"0".repeat(24)}`, basis: "testnet", network: NETWORK, vault: VAULT, invoice: "1", asset: XLM, merchant: null, fixture: null };

/** A receipt for each thing the ledger's check can come to, made by the verifier itself from a simulated vault. */
function receipts(): Record<Verdict, PublicReceipt> {
  const sim = new SimLedger(VAULT, () => Date.UTC(2026, 11, 20));
  const { invoiceId } = sim.issue({ asset: XLM, amount: 100_000_000n });
  sim.pay(invoiceId, 100_000_000n);
  const transfers = sim.incoming();
  const read: LedgerEvidence = {
    basis: "testnet",
    network: { read: true, value: NETWORK },
    invoice: { read: true, value: sim.read(invoiceId) },
    events: { read: true, value: { own: sim.all(), transfers, ledgers: transfers.map((one) => [one.ledger, one.ledger]), complete: true, recorded: false } },
    feeBps: { read: true, value: 50 },
    executable: { read: true, value: DEPLOYMENT.contracts.find((one) => one.id === VAULT)?.build ?? null },
  };
  const failed = { read: false, why: "fetch failed" } as const;
  const of = (one: OrderProof, evidence: LedgerEvidence) => receiptOf(one, verifyProof(one, evidence, DEPLOYMENT), "2026-12-20T12:00:00.000Z");
  return {
    VERIFIED: of(proof, read),
    PARTIAL: of(proof, { ...read, events: failed }),
    MISMATCH: of({ ...proof, asset: VAULT }, read),
    UNAVAILABLE: of(proof, { basis: "testnet", network: failed, invoice: failed, events: failed, feeBps: failed, executable: failed }),
  };
}

test("J03 the checked proof is shown in each of the four statuses and with the ledger out of reach, always in words", () => {
  const status = (receipt: PublicReceipt | null, checking = false) => clean(renderToStaticMarkup(React.createElement(ProofStatus, { proof, receipt, checking, onAgain: () => undefined })));
  const made = receipts();
  for (const verdict of ["VERIFIED", "PARTIAL", "MISMATCH", "UNAVAILABLE"] as const) {
    assert.equal(made[verdict].verdicts.ledger, verdict);
    const drawn = status(made[verdict]);
    // The word for the verdict, and what the word means: the colour only repeats it.
    assert.ok(drawn.includes(`<b data-v="${verdict}">${en(`proof.verdict.${verdict}`)}</b><small>${en(`proof.verdict.${verdict}.fine`)}</small>`), verdict);
    assert.ok(drawn.includes(`${made[verdict].coverage.agree} of ${made[verdict].coverage.checks} checks agree`), verdict);
    // The three layers stay apart here too: the ledger's word is not the deployment's or the merchant's.
    assert.equal(drawn.match(/<div class="card" data-layer="/g)?.length, 3);
    assert.equal(drawn.includes(en("judge.live.offline")), verdict === "UNAVAILABLE", verdict);
  }
  // Out of reach: said plainly, with what still works and how to check on one's own machine, and a way to read again.
  const dark = status(made.UNAVAILABLE);
  assert.ok(dark.includes(en("judge.live.offline.fine")) && dark.includes("npm run demo:recovery") && dark.includes(`>${en("judge.live.again")}</button>`));
  assert.ok(!dark.includes(`>${en("proof.verdict.VERIFIED")}<`));
  // The way to read again is this page's own button, and it can be pressed; no line sends the reader to the
  // proof page's "Verify again", which is not on this page.
  assert.match(dark, new RegExp(`<button type="button" class="btn btn--ghost" aria-disabled="false">${en("judge.live.again")}</button>`));
  assert.ok(!dark.includes(en("proof.again")), "the judge page tells the reader to press a button it does not have");
  // Still reading: a line that says so, no verdict yet, and the way to the full proof already there.
  const waiting = status(null, true);
  assert.ok(waiting.includes(en("judge.live.reading")) && !waiting.includes("data-v=") && hrefs(waiting).includes(proofPath(proof)));
  assert.match(waiting, /aria-disabled="true"[^>]*>Reading…<\/button>/);
  // The page as built shows that state: nothing on it is a verdict nobody has read yet.
  assert.ok(PAGE.includes(en("judge.live.reading")) && !PAGE.includes("data-v="));
});

test("J03 the page names the release the manifest lists and the command that checks it, calls nothing verified by itself, and CI is not passed off as a deployment", () => {
  const release = releaseOf(DEPLOYMENT);
  // The manifest as it stands: new vaults are made from release v0.1.0, which the release workflow built and attested.
  assert.deepEqual([release.state, release.releases, release.current.kind, release.current.tag], ["recorded", 1, "release", "v0.1.0"]);
  // Vaults made before the release keep the builds they were made with, and each is listed as what it is.
  assert.ok(release.contracts.filter((contract) => contract.kind === "unattested").length >= 4);
  for (const contract of release.contracts) assert.equal(contract.kind === "release", contract.build === release.current.sha256, contract.id);
  const section = PAGE.slice(PAGE.indexOf('aria-labelledby="judge-dep"'), PAGE.indexOf('aria-labelledby="judge-ci"'));
  assert.ok(section.includes("npm run verify:deployment -- --strict") && !section.includes(en("judge.dep.none")));
  // The page checks no signature, so nothing on it is drawn as a verdict of its own.
  assert.doesNotMatch(section, /data-v="VERIFIED"/);
  assert.match(en("judge.dep.recorded.fine"), /does not check that signature, and does not call the deployment verified/);
  assert.match(en("judge.dep.checked.fine"), /a record of that run: the page itself checks no signature, so run the command/);

  // "Verified" is said only as a record of the command's own run, and only while that record is of the manifest as it stands.
  const shown = checkOf(release, DEPLOYMENT_CHECK);
  const released = release.contracts.filter((contract) => contract.kind === "release").map((contract) => contract.id);
  // A record that ships is of the manifest that ships with it. One made for another manifest is renewed or taken out, not left to go quiet.
  assert.ok(DEPLOYMENT_CHECK === null || shown !== null, "the recorded check is of another manifest than this one");
  // The page draws it through that one gate, and has no other way to the word.
  const page = readFileSync("web/components/judge.tsx", "utf8");
  assert.match(page, /check: RELEASE === null \? null : checkOf\(RELEASE, DEPLOYMENT_CHECK\),/);
  assert.match(page, /\) : check !== null \? \(\s*<Message\s+kind="good"\s+title=\{t\("judge\.dep\.checked"/);
  assert.equal(page.split('"judge.dep.checked').length - 1, 2);
  assert.equal(page.split('kind="good"').length - 1, 1);
  if (shown === null) {
    // No such run is recorded for this manifest: the page names the release and the command, as plain text.
    assert.ok(section.includes(en("judge.dep.recorded").replace("{tag}", "v0.1.0")) && section.includes(en("judge.dep.recorded.fine")));
    assert.doesNotMatch(section, /msg--good/);
    assert.ok(!section.includes("Verified on testnet"));
  } else {
    // The record names exactly the contracts the manifest has on a released build, and the demo shop's vault is one of them.
    assert.deepEqual([...shown.contracts].sort(), [...released].sort());
    assert.ok(release.contracts.some((contract) => contract.role === "demo-shop" && contract.kind === "release"));
    assert.match(shown.at, /^2026-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.ok(section.includes("Verified on testnet: release v0.1.0, as the command below printed on") && section.includes(en("judge.dep.checked.fine").replace("{contracts}", String(released.length))));
    assert.ok(!section.includes(en("judge.dep.recorded.fine")));
  }
  // A record goes quiet the moment the manifest it was made for changes: another contract on a release, one fewer, none, or no release.
  const record: DeploymentCheck = { at: "2026-12-21T00:00:00Z", contracts: [VAULT] };
  const state = (contracts: { id: string; kind: "release" | "unattested" }[], current: "release" | "unattested" = "release") => ({
    ...release,
    state: current === "release" ? ("recorded" as const) : ("none" as const),
    contracts: contracts.map((contract) => ({ id: contract.id, role: "demo-shop", build: "a".repeat(64), kind: contract.kind })),
  });
  const other = DEPLOYMENT.contracts.find((contract) => contract.id !== VAULT)?.id as string;
  assert.ok(typeof other === "string" && other !== VAULT);
  assert.equal(checkOf(state([{ id: VAULT, kind: "release" }]), record), record);
  assert.equal(checkOf(state([{ id: VAULT, kind: "release" }, { id: other, kind: "unattested" }]), record), record);
  assert.equal(checkOf(state([{ id: VAULT, kind: "release" }, { id: other, kind: "release" }]), record), null);
  assert.equal(checkOf(state([{ id: other, kind: "release" }]), record), null);
  assert.equal(checkOf(state([{ id: VAULT, kind: "unattested" }]), record), null);
  assert.equal(checkOf(state([{ id: VAULT, kind: "release" }], "unattested"), record), null);
  assert.equal(checkOf(state([{ id: VAULT, kind: "release" }]), null), null);
  assert.equal(checkOf(state([{ id: VAULT, kind: "release" }]), { ...record, contracts: [] }), null);
  // A record that names a contract more than the manifest has on a release, or names none where there is none, says nothing either.
  assert.equal(checkOf(state([{ id: VAULT, kind: "release" }]), { ...record, contracts: [VAULT, other] }), null);
  // Whichever way the extra one sorts.
  const later = DEPLOYMENT.contracts.map((contract) => contract.id).find((id) => id > VAULT) as string;
  assert.ok(typeof later === "string" && later > VAULT);
  assert.equal(checkOf(state([{ id: VAULT, kind: "release" }]), { ...record, contracts: [VAULT, later] }), null);
  assert.equal(checkOf(state([{ id: VAULT, kind: "unattested" }]), { ...record, contracts: [] }), null);
  assert.equal(checkOf(state([]), { ...record, contracts: [] }), null);
  // With no release in the manifest it says so, as a warning. That branch is in the page for a manifest that has none.
  assert.match(readFileSync("web/components/judge.tsx", "utf8"), /release\.state === "none" \? \(\s*<Message kind="warn" title=\{t\("judge\.dep\.none"\)\}/);
  // What a browser checks of a deployment is said apart from the manifest and from the command's record (H05).
  assert.ok(section.includes(en("judge.dep.layer.browser")) && section.includes(en("judge.dep.browser")));
  assert.match(en("judge.dep.browser"), /does not check the release's signature/);
  // Nowhere does the page call a deployment verified, in either language: the only uses of the word say it is not, or how to get there.
  for (const lang of ["en", "id"] as const) {
    for (const key of Object.keys(STRINGS[lang]).filter((one) => one.startsWith("judge."))) {
      const text = STRINGS[lang][key] as string;
      if (/verified deployment|deployment terverifikasi|terverifikasi|verified/i.test(text)) {
        assert.ok(["judge.dep.none", "judge.dep.recorded.fine", "judge.dep.checked", "judge.dep.guide", "judge.limits.4"].includes(key), `${key} speaks of something verified: ${text}`);
      }
    }
    assert.match(STRINGS[lang]["judge.dep.none"] as string, /^(Not a verified|Bukan deployment terverifikasi)/);
  }
  // A manifest that names a release and a contract on it, and one that names none: the two states there are. Neither is called verified.
  const sha = "a".repeat(64);
  const manifestWith = (build: Record<string, unknown>) =>
    releaseOf(
      parseDeployment({
        schema: "waybill-deployment/1",
        network: { name: "testnet", passphrase: NETWORK },
        repository: "Adriankf59/waybill",
        current: sha,
        builds: [build],
        contracts: [{ id: VAULT, role: "demo-shop", build: sha, transaction: null }],
      }),
    );
  const withRelease = manifestWith({
    kind: "release",
    sha256: sha,
    tag: "v0.2.0",
    commit: "b".repeat(40),
    workflow: ".github/workflows/release.yml",
    artifact: { name: "invoice_vault.wasm", bytes: 1000 },
    release: "https://github.com/Adriankf59/waybill/releases/tag/v0.2.0",
    attestation: "https://github.com/Adriankf59/waybill/attestations/123",
  });
  assert.deepEqual([withRelease.state, withRelease.current.tag, withRelease.releases, withRelease.contracts[0]?.kind], ["recorded", "v0.2.0", 1, "release"]);
  const withNone = manifestWith({ kind: "unattested", sha256: sha, note: "Built on a developer's machine." });
  assert.deepEqual([withNone.state, withNone.current.tag, withNone.releases, withNone.contracts[0]?.kind], ["none", null, 0, "unattested"]);
  assert.doesNotMatch(readFileSync("web/lib/judge.ts", "utf8"), /state: "none" \| "recorded" \| /);

  // CI: a record of one run of one commit, said to be that, with the runs one click away, and said not to be about deployment.
  const ci = PAGE.slice(PAGE.indexOf('aria-labelledby="judge-ci"'), PAGE.indexOf('aria-labelledby="judge-dev"'));
  assert.ok(ci.includes(en("judge.ci.notDeploy")) && ci.includes(CI_RUN.id) && ci.includes(CI_RUN.commit.slice(0, 7)));
  assert.ok(ci.includes("As GitHub showed it on") && ci.includes("not a live status"));
  assert.ok(hrefs(ci).includes(ciRunUrl(DEPLOYMENT.repository)) && hrefs(ci).includes(linksOf(DEPLOYMENT.repository).ci));
  // No badge or other picture is fetched from elsewhere to stand in for a status.
  assert.doesNotMatch(PAGE, /<img|<iframe|<video|badge\.svg/);
});

test("J03 every link leads somewhere that is there, the video has no button while there is no video, and the page sends nothing", () => {
  const links = linksOf(DEPLOYMENT.repository);
  const outside = new Set<string>([...Object.values(links), ciRunUrl(DEPLOYMENT.repository), ...DEPLOYMENT.contracts.map((contract) => `https://stellar.expert/explorer/testnet/contract/${contract.id}`)]);
  const ids = new Set(published().proofs.map((one) => one.id));
  const all = hrefs(PAGE);
  assert.ok(all.length >= 25);
  for (const href of all) {
    assert.ok(href !== "" && href !== "#" && !href.startsWith("javascript:"), `a placeholder link: ${JSON.stringify(href)}`);
    if (href.startsWith("https://")) {
      assert.ok(outside.has(href), `a link to somewhere the page has no evidence for: ${href}`);
      continue;
    }
    // A page of this site that the build makes, and for a proof, one that is published.
    const [address, place] = href.split("#");
    const [path, query] = (address as string).split("?");
    assert.ok(ROUTES.includes(path as string), `${href} is not a page of the site`);
    // A place on a page is one the page has: the only one linked is a section of the guide.
    if (place !== undefined) assert.ok(path === "/docs/" && GUIDE.en.sections.some((section) => section.id === place), `${href} names no section of the guide`);
    if (path === "/proof/" && query !== undefined) assert.ok(ids.has(query.replace("id=", "")), `${href} is not a published proof`);
    if (path === "/shop/" && query !== undefined) assert.equal(query, "currency=XLM");
  }
  // Every GitHub address is made from the repository the manifest names.
  for (const href of Object.values(links)) assert.ok(href.startsWith(`https://github.com/${DEPLOYMENT.repository}`), href);
  // One that opens a file of the repository opens one that is there.
  const pointed = Object.values(links).flatMap((href) => href.split("/blob/main/").slice(1));
  assert.ok(pointed.length >= 5 && pointed.every((file) => existsSync(file)), pointed.filter((file) => !existsSync(file)).join(", "));
  // No video exists, so nothing offers one; when there is one, a button is drawn for it and for nothing else.
  assert.equal(VIDEO, null);
  assert.ok(!PAGE.includes("judge__video") && !PAGE.includes(en("judge.video")));
  assert.match(readFileSync("web/components/judge.tsx", "utf8"), /\{VIDEO !== null \? \(\s*<a className="btn btn--ghost btn--small judge__video" href=\{VIDEO\}/);

  // The quick start is made of scripts this repository has, and of a fixture that is there.
  const scripts = (JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> }).scripts;
  const commands = quickStart(DEPLOYMENT.repository);
  for (const [, script] of commands.join("\n").matchAll(/npm run ([\w:-]+)/g)) assert.ok(script !== undefined && scripts[script] !== undefined, `npm run ${script} is not a script`);
  assert.ok(commands.includes("npm test") && scripts.test !== undefined);
  assert.ok(existsSync("packages/release/test/fixture.json") && commands.some((one) => one.includes("packages/release/test/fixture.json")));
  // The integration example is one of them, and the guide's playground is linked beside the commands, by its section.
  assert.ok(commands.includes("npm run demo:integration"));
  // The recovery replay of the recorded testnet payment comes first, under its label; the fixtures' replay follows, to compare.
  const runs = commands.filter((one) => one.startsWith("npm run "));
  assert.match(runs[0] ?? "", /^npm run demo:recovery:testnet +# Recorded testnet payment · Simulated merchant outage$/);
  assert.match(runs[1] ?? "", /^npm run demo:recovery +# the same outage over a simulated ledger$/);
  assert.equal(PATHS.playground, "/docs/#playground");
  assert.ok(all.includes(PATHS.playground) && all.includes(PATHS.docs) && PAGE.includes(en("judge.dev.playground")));
  // None of them sends a transaction: the two that do are named apart, as going further.
  assert.ok(!commands.some((one) => /npm run (dev|demo)\b(?!:)/.test(one)));
  assert.ok(PAGE.includes(en("judge.dev.note")));
  for (const command of commands) assert.ok(PAGE.includes(command), command);

  // What the recording came to is read from the recording the lab opens with (the recorded testnet payment), at its last step.
  const opened = SHELF.replays[0] as Replay;
  assert.equal(opened.source, "recorded-testnet");
  const facts = recoveryFacts(opened.trace);
  const outage = scenarioOf(opened.trace, "outage");
  const end = viewOf(opened.trace, { scenario: "outage", at: outage.steps.length - 1, playing: false });
  assert.deepEqual(facts, { failed: 2, restarts: 1, requests: end.counts.requests, repeats: 3, received: end.counts.received, rights: 1, scenarios: opened.trace.scenarios.length });
  assert.ok(PAGE.includes("2 tries fail") && PAGE.includes("3 more times") && PAGE.includes("Rights to the file at the end: 1."));

  // The page and its model neither sign nor send, and bundle no wallet, no pay flow and no shop client.
  for (const file of ["web/components/judge.tsx", "web/lib/judge.ts", "web/lib/proof-read.ts"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /fetch\(|XMLHttpRequest|sendBeacon|signTransaction|\.submit\(|method:|localStorage|document\.cookie/, file);
  }
  const files = reachable("web/components/judge.tsx");
  for (const kept of ["web/lib/wallet.ts", "web/lib/shop.ts", "web/components/pay.tsx", "web/components/shop.tsx", "web/components/wallet-dialog.tsx", "packages/shop/src/orders.ts", "packages/shop/src/publish.ts", "packages/shop/src/lab.ts"]) {
    assert.ok(!files.includes(kept), `${kept} is bundled with the judge page`);
  }
  for (const file of files.filter((one) => !one.endsWith(".json"))) assert.doesNotMatch(readFileSync(file, "utf8"), /from\s+"node:|require\(/, `${file} imports a Node module`);
});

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

// --- J04 ------------------------------------------------------------------------------------

test("J04 nothing private is on the judge page, and its links to proofs open no file", () => {
  // Hashes of code and ids of contracts are public and are on the page. Nothing shaped like an order's id is.
  const text = PAGE.replace(/title="[0-9a-f]{64}"/g, "").replace(/runs\/\d+/g, "");
  assert.doesNotMatch(text, /\b[0-9a-f]{32}\b/);
  assert.doesNotMatch(PAGE, /shop-api|\/download|order=|Waybill-Signature|v1=|webhookSecret|invoicerSecret|S[A-Z2-7]{55}/);
  // Every mention of a signature is of the release's, in a sentence that says the page does not check it. No signature is on the page.
  const said = [en("judge.dep.checked.fine").replace("{contracts}", String(BASE.check?.contracts.length ?? 0)), en("judge.dep.browser")].filter((line) => PAGE.includes(line));
  assert.equal(said.length, 2);
  assert.equal(PAGE.match(/signature/gi)?.length, said.map((line) => line.match(/signature/gi)?.length ?? 0).reduce((a, b) => a + b, 0));
  assert.doesNotMatch(PAGE, /\b[0-9a-f]{128}\b/);
  // A proof is linked by its public id, and that id is one the published list holds.
  const proofs = hrefs(PAGE).filter((href) => href.startsWith("/proof/?"));
  assert.ok(proofs.length >= 3);
  for (const href of proofs) assert.match(href, /^\/proof\/\?id=[osl][0-9a-f]{24}$/);
  // The published list the page reads has no order's id, no file and no signature in it (stage 3C checks how it is made).
  const list = readFileSync("web/lib/proofs.json", "utf8");
  assert.doesNotMatch(list, /"id": "[0-9a-f]{32}"|download|shop-api|signature|payLink/);
  // The checked proof on the page is drawn from the public receipt and from nothing else.
  assert.match(readFileSync("web/components/judge.tsx", "utf8"), /export function ProofStatus\(\{ proof, receipt, checking, onAgain \}: \{ proof: OrderProof; receipt: PublicReceipt \| null;/);
  // The only thing the link to the shop carries is which currency to open on.
  assert.deepEqual([PATHS.xlm, PATHS.usdc], ["/shop/?currency=XLM", "/shop/"]);
});

// --- J05 ------------------------------------------------------------------------------------

test("J05 the old ways in are where they were: landing, checkout, dashboard, docs, shop, lab and proofs, with XLM and USDC as before", () => {
  // Every page the site had is still a page, and the new one is beside them, not in place of one.
  for (const route of ["/", "/pay/", "/dashboard/", "/docs/", "/shop/", "/recovery/", "/proof/", "/judge/"]) assert.ok(ROUTES.includes(route), route);
  assert.ok(existsSync("web/app/(site)/page.tsx"));
  // The app's header still leads to each of them.
  const header = readFileSync("web/components/ui.tsx", "utf8");
  for (const href of ["/dashboard/", "/shop/", "/recovery/", "/proof/", "/judge/", "/docs/"]) assert.match(header, new RegExp(`href="${href}"`));
  // The landing page keeps its own calls to action; the judge page is one more link in its footer.
  const landing = readFileSync("web/components/landing/landing.tsx", "utf8");
  for (const href of ['href="/shop/"', 'href="/dashboard/"', 'href="/docs/"', 'href="/recovery/"', 'href="/judge/"']) assert.ok(landing.includes(href), href);
  assert.ok(landing.includes('"hero.cta"'));
  // Quick XLM is the shop opened on XLM; the plain link is the shop as anyone gets it, on USDC. Neither orders or sends.
  assert.equal(currencyFrom(new URLSearchParams(PATHS.xlm.split("?")[1]).get("currency")), "XLM");
  assert.equal(currencyFrom(new URLSearchParams(PATHS.usdc.split("?")[1] ?? "").get("currency")), "USDC");
  // The page says what USDC needs, in the words the shop itself uses.
  assert.ok(PAGE.includes(en("shop.usdcNote")) && /trustline/.test(en("shop.usdcNote")));
  // The pay page, the dashboard and the docs are not touched by the judge page: none of them imports it.
  for (const file of ["web/components/pay.tsx", "web/components/dashboard.tsx", "web/components/docs.tsx", "web/components/shop.tsx", "web/components/recovery.tsx"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /judge/, file);
  }
});

// --- H01 (stage 3H) -------------------------------------------------------------------------

test("H01 the page's data is what the repository holds: the view drawn from the test's own reading is the page", () => {
  assert.equal(view(BASE), PAGE);
});

test("H01 the first screen says the buyer's problem, shows the lab's opening under the lab's own label, and offers the ways in in order", () => {
  const found = featured(published(), SITE);
  const first = firstProof(found) as OrderProof;
  const top = topOf(PAGE);
  // The problem, in the words the spec gives for it.
  assert.ok(top.includes(`<h1>${en("judge.title")}</h1>`) && top.includes(en("judge.lede")));
  assert.equal(en("judge.title"), "Paid on Stellar. Still waiting for the file?");
  assert.equal(STRINGS.id["judge.title"], "Sudah bayar lewat Stellar, tapi file masih terkunci?");
  // The still is the opening of the recording the lab opens with: a recorded testnet payment, under the label the lab gives it.
  const opened = SHELF.replays[0] as Replay;
  assert.equal(opened.source, "recorded-testnet");
  const opening = openingOf(SHELF.replays);
  assert.ok(opening !== null);
  const outage = scenarioOf(opened.trace, "outage");
  const open = viewOf(opened.trace, { scenario: "outage", at: outage.open, playing: false });
  const end = viewOf(opened.trace, { scenario: "outage", at: outage.steps.length - 1, playing: false });
  // Merchant paid, download locked: the vault has paid out, the shop holds no right, the file answers 402, the event is owed.
  assert.deepEqual([open.phase, open.counts.rights, open.step.after.shop.download, open.step.after.ledger.status, open.step.after.sender.owed], ["undelivered", 0, 402, "Paid", true]);
  assert.deepEqual([opening.net, opening.fee, opening.failed, opening.currency], [open.lastPayment?.net, open.lastPayment?.fee, open.counts.failed, outage.order.currency]);
  // How the same recording ends: every number from its last step, and for this recording the spec's own figures.
  assert.deepEqual([opening.received, opening.rights, opening.requests, opening.repeats], [end.counts.received, end.counts.rights, end.counts.requests, end.counts.repeat]);
  assert.deepEqual([opening.received, opening.rights, opening.requests, opening.repeats], [4, 1, 6, 3]);
  // The way there is the lab's two presses, named as its buttons are, with the count of repeats from the same recording.
  for (const lang of ["en", "id"] as const) {
    const after: string = (STRINGS[lang]["judge.state.after"] as string).replace("{repeats}", String(opening.repeats));
    assert.ok(after.includes(STRINGS[lang]["lab.resume"] as string) && after.includes((STRINGS[lang]["lab.replayAll"] as string).replace("{n}", "3")), `${lang}: ${after}`);
  }
  assert.ok(top.includes(en("judge.state.after").replace("{repeats}", "3")));
  assert.ok(top.includes(`${en("lab.src.recorded")} · ${en("lab.src.merchantOutage")}`));
  assert.ok(top.includes(`<h2 id="judge-state">${en("judge.state.title")}</h2>`));
  assert.ok(top.includes(en("judge.state.paid.fine").replace("{net}", money(BigInt(opening.net))).replaceAll("{currency}", opening.currency).replace("{fee}", money(BigInt(opening.fee)))));
  // The vault keeps nothing: the fee goes to the fee account, and both amounts carry their unit, in both languages.
  for (const lang of ["en", "id"] as const) {
    const said = STRINGS[lang]["judge.state.paid.fine"] as string;
    assert.equal(said.split("{currency}").length - 1, 2, lang);
    assert.doesNotMatch(said, /kept|menyimpan/i, lang);
  }
  assert.ok(top.includes(en("judge.state.store.fine").replace("{failed}", String(opening.failed))) && top.includes(en("judge.state.file.fine")));
  assert.ok(top.includes(en("judge.state.result").replace("{received}", "4").replace("{rights}", "1")));
  // A right to the file is not a download, and the screen says so beside the count.
  assert.ok(top.includes(en("judge.state.rights")) && /several downloads/.test(en("judge.state.rights")) && /beberapa unduhan/.test(STRINGS.id["judge.state.rights"] as string));
  // The ways in, in order: the first is the screen's one primary action, the playground comes after the three.
  const tour = top.slice(top.indexOf('<nav class="judge__tour"'), top.indexOf("</nav>") + "</nav>".length);
  // In the markup as on a phone: the ways in come before the still, so a screen reader meets them in the order they are seen.
  assert.ok(top.indexOf('<nav class="judge__tour"') < top.indexOf('<section class="card judge__state"'));
  assert.deepEqual(hrefs(tour), [PATHS.lab, proofPath(first), PATHS.xlm, PATHS.playground]);
  assert.deepEqual(tourOf(first).map((way) => way.label), ["judge.path.lab", wordsOf(first).path, "judge.path.checkout", "judge.dev.playground"]);
  const labels = [...tour.matchAll(/<a [^>]*>(.*?)(?:<svg|<\/a>)/gs)].map(([, label]) => label);
  assert.deepEqual(labels, tourOf(first).map((way) => en(way.label)));
  assert.equal(top.split("btn btn--blue").length - 1, 1);
  assert.ok(tour.indexOf("btn btn--blue") < tour.indexOf("btn btn--ghost"));
  // One primary action on the whole page, however tall the screen: the cards below use ghost buttons.
  assert.equal(PAGE.split("btn btn--blue").length - 1, 1);
  // Named as the spec names them, the second by what the published proof is.
  assert.deepEqual([en("judge.path.lab"), en(wordsOf(first).path), en("judge.path.checkout")], ["Try the recovery demo", "Verify an order", "Try live checkout"]);
  // Quick XLM and USDC stay, on the checkout's card.
  assert.ok(hrefs(PAGE).includes(PATHS.xlm) && hrefs(PAGE).includes(PATHS.usdc));
  // Status is said in words, never by colour alone: each side of the opening has a name and a sentence.
  assert.equal([...top.matchAll(/<dt>/g)].length, 3);
});

test("H01 the still is drawn only from a recording that opens on a paid order with a locked file, under its own source's labels", () => {
  // The simulated ledger alone: the same opening, under the fixture's labels and never the testnet one.
  const fixtureOnly = SHELF.replays.filter((one) => one.source === "fixture");
  const fromFixture = openingOf(fixtureOnly);
  assert.ok(fromFixture !== null && fromFixture.source === "fixture");
  const fixtureTop = topOf(view({ ...BASE, replays: fixtureOnly }));
  assert.ok(fixtureTop.includes(en("lab.src.replay")) && fixtureTop.includes(en("lab.src.ledger")) && fixtureTop.includes(en("lab.src.outage")));
  assert.ok(!fixtureTop.includes(en("lab.src.recorded")) && fixtureTop.includes(en("judge.state.title")));
  // No recording: the lab's own words, and no state.
  assert.equal(openingOf([]), null);
  const none = topOf(view({ ...BASE, replays: [] }));
  assert.ok(none.includes(en("lab.broken")) && !none.includes(en("judge.state.title")));
  // A recording that opens before the payment, or on a released file: no state rather than one the recording does not hold.
  const early = structuredClone(fixtureOnly[0] as Replay);
  (early.trace.scenarios.find((one) => one.id === "outage") as { open: number }).open = 0;
  assert.equal(openingOf([early]), null);
  const drawn = topOf(view({ ...BASE, replays: [early] }));
  assert.ok(drawn.includes(en("judge.state.none")) && !drawn.includes(en("judge.state.title")));
  // Opened on the payment itself, before any try: still paid and locked, with no try failed yet.
  const onPayment = structuredClone(fixtureOnly[0] as Replay);
  (onPayment.trace.scenarios.find((one) => one.id === "outage") as { open: number }).open = 1;
  assert.equal(openingOf([onPayment])?.failed, 0);
  // Each condition of the state on its own, on a copy of the opening step: a file that answers, a shop that holds the event
  // for review, an event no longer owed, an invoice not marked paid. Any one of them and the still is not drawn.
  const changed = (edit: (after: Replay["trace"]["scenarios"][number]["steps"][number]["after"]) => void) => {
    const copy = structuredClone(fixtureOnly[0] as Replay);
    const outage = copy.trace.scenarios.find((one) => one.id === "outage") as Replay["trace"]["scenarios"][number];
    edit((outage.steps[outage.open] as Replay["trace"]["scenarios"][number]["steps"][number]).after);
    return openingOf([copy]);
  };
  assert.notEqual(changed(() => undefined), null);
  assert.equal(changed((after) => void (after.shop.download = 200)), null);
  assert.equal(changed((after) => Object.assign(after.shop, { state: "needs_review", review: "other-amount" })), null);
  assert.equal(changed((after) => void (after.sender.owed = false)), null);
  assert.equal(changed((after) => void (after.ledger.status = "Partial")), null);
  const late = structuredClone(fixtureOnly[0] as Replay);
  const lateOutage = late.trace.scenarios.find((one) => one.id === "outage") as { open: number; recovered: number };
  lateOutage.open = lateOutage.recovered;
  assert.equal(openingOf([late]), null);
});

test("H01 the known limit about published proofs says what the way in above it says, for every kind of proof and for none", () => {
  const list = published().proofs;
  const order = list.find((one) => kindOf(one) === "order") as OrderProof;
  const ledger = list.find((one) => kindOf(one) === "ledger") as OrderProof;
  const simulated = list.find((one) => kindOf(one) === "fixture") as OrderProof;
  assert.ok(order !== undefined && ledger !== undefined && simulated !== undefined);
  const elsewhere: OrderProof = { ...order, id: `o${"9".repeat(24)}`, network: "Public Global Stellar Network ; September 2015" };
  const strange: OrderProof = { ...order, id: `o${"8".repeat(24)}`, vault: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" };
  const cases: [string, Proofs | null, string][] = [
    ["a shipped order of the live shop", { schema: "waybill-order-proofs/1", proofs: list }, "judge.limits.3.order"],
    ["an order on a vault the manifest does not name", { schema: "waybill-order-proofs/1", proofs: [strange, simulated] }, "judge.limits.3.order"],
    ["a payment on the ledger alone", { schema: "waybill-order-proofs/1", proofs: [ledger, simulated] }, "judge.limits.3.ledger"],
    ["a simulation alone", { schema: "waybill-order-proofs/1", proofs: [simulated] }, "judge.limits.3.fixture"],
    ["an empty list", { schema: "waybill-order-proofs/1", proofs: [] }, "judge.live.none"],
    ["proofs of another network only", { schema: "waybill-order-proofs/1", proofs: [elsewhere] }, "judge.live.elsewhere"],
    ["proofs of another network beside a simulation", { schema: "waybill-order-proofs/1", proofs: [elsewhere, simulated] }, "judge.limits.3.elsewhere"],
    ["a list that does not read", null, "proof.broken"],
  ];
  for (const [what, proofs, expected] of cases) {
    const found: Featured = proofs === null ? { order: null, ledger: null, simulated: null } : featured(proofs, SITE);
    const state = { ok: proofs !== null, count: proofs?.proofs.length ?? 0, fixtures: proofs?.proofs.filter((one) => one.basis === "fixture").length ?? 0 };
    const first = firstProof(found);
    assert.equal(limitOf(first, state), expected, what);
    const page = view({ ...BASE, found, published: state });
    const limits = page.slice(page.indexOf('aria-labelledby="judge-limits"'));
    const items = [...limits.matchAll(/<li>(.*?)<\/li>/gs)].map(([, item]) => item);
    assert.equal(items.length, 6, what);
    assert.equal(items[2], en(expected), what);
    // The top says the same: the way in is named by the same proof, and nothing contradicts the limit.
    const tour = topOf(page).slice(topOf(page).indexOf('<nav class="judge__tour"'), topOf(page).indexOf("</nav>"));
    assert.ok(tour.includes(en(wordsOf(first).path)), what);
    const kind = first === null ? "none" : kindOf(first);
    assert.equal(page.includes(en("judge.live.title")), kind === "order", what);
    assert.equal(/No order of the demo shop/.test(items[2] as string), kind === "ledger", what);
    // The line under the way in says the same as the limit: a simulation shown for want of this network's proofs is never
    // "nothing read from a network is published".
    if (expected === "judge.limits.3.elsewhere") assert.ok(page.includes(en("judge.limits.3.elsewhere")) && !page.includes(en("judge.path.proof.simulatedOnly")), what);
    for (const lang of ["en", "id"] as const) {
      const text = STRINGS[lang][expected] as string;
      assert.ok(text.length > 0, `${what} ${lang}`);
      assert.equal(/No order of the demo shop|Belum ada pesanan toko demo/.test(text), kind === "ledger", `${what} ${lang}: ${text}`);
      assert.equal(/An order of the demo shop is published|Sebuah pesanan toko demo diterbitkan/.test(text), kind === "order", `${what} ${lang}: ${text}`);
      assert.doesNotMatch(text, /\bOne order\b|\btayang\b/, `${what} ${lang}`);
    }
  }
  // The limit an order gets says its merchant record is a dated snapshot, and that opening the proof reads the ledger, not the shop.
  assert.match(en("judge.limits.3.order"), /snapshot/);
  assert.match(STRINGS.id["judge.limits.3.order"] as string, /snapshot/);
  // The old sentence that denied any order proof is gone in both languages.
  assert.equal(STRINGS.en["judge.limits.3"], undefined);
  assert.equal(STRINGS.id["judge.limits.3"], undefined);
});

test("H03 the CI run the judge page records is the one its document names, with the counts of that run, never a local count", () => {
  const document = readFileSync("docs/judge-page.md", "utf8").replace(/\s+/g, " ");
  // The run, its commit and its two counts, in the document's words; the local count of npm test is in the README.
  assert.ok(document.includes(`actions/runs/${CI_RUN.id}`) && document.includes(`\`${CI_RUN.commit.slice(0, 7)}\``), "docs/judge-page.md names another run");
  assert.ok(document.includes(`${CI_RUN.tests.node} TypeScript tests and ${CI_RUN.tests.contract} contract tests`), "docs/judge-page.md gives other counts than the run");
  // The record is behind the page, and the document says a local count is never shown as the CI's.
  assert.ok(document.includes("a local count is never shown as a CI count"));
  assert.match(CI_RUN.commit, /^[0-9a-f]{40}$/);
});
