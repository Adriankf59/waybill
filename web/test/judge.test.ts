// The judge page. H01: its first screen says what Waybill is, where its source
// is and how to run it, and the three ways in each say what to press, what
// there is to see and how long it takes. H02: the organisers' four questions,
// the three keys and the quick start each rest on something in the
// repository. H03: the CI record is one run's own. J01: a finished order's
// proof is one click away and is called what it is. J02: a keyboard and a
// screen reader can use the page, in both languages. J03: it shows every
// verdict and a ledger out of reach, by what was checked, links nowhere that
// is not there, and calls no deployment verified. J04: nothing private is on
// it. J05: the site's other pages are where they were.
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
import {
  builtFrom,
  checkOf,
  CI_RUN,
  DEMO,
  DEPLOYMENT_CHECK,
  featured,
  firstProof,
  HACKATHON,
  KEYS,
  kindOf,
  limitOf,
  LINKS,
  noProofLine,
  PATHS,
  proofPath,
  QUESTIONS,
  quickStart,
  recoveryFacts,
  releaseOf,
  REPOSITORY,
  SECONDS,
  seeOf,
  vaultsOf,
  VIDEO,
  WORDS,
  wordsOf,
  type BuiltFrom,
  type DeploymentCheck,
  type Featured,
} from "../lib/judge.ts";
import { loadProofs, receiptOf, summaryOf, transactionsOf, verifyProof, withHorizon, type HorizonAnswer, type LedgerEvidence, type OrderProof, type Proofs, type PublicReceipt, type Verdict } from "../lib/proof.ts";
import { loadTrace, shelfOf, type Replay } from "../lib/recovery.ts";
import { asksForRun, currencyFrom } from "../lib/shop.ts";
import { SITE_STRINGS } from "../lib/site-strings.ts";
import { STRINGS, type Language } from "../lib/strings.ts";
import { shorten, translate, type Vars } from "../lib/ui.ts";

(globalThis as { React?: unknown }).React = React;
type View = (props: Record<string, unknown>) => React.ReactNode;
const { JudgePage, JudgeView, ProofStatus } = (await import(String("../components/judge.tsx"))) as { JudgePage: View; JudgeView: View; ProofStatus: View };

const LANGUAGES: Language[] = ["en", "id"];
const read = (path: string) => readFileSync(path, "utf8");
const json = (path: string): unknown => JSON.parse(read(path));
const say = (lang: Language, key: string, vars?: Vars) => translate(STRINGS, lang, key, vars);
const en = (key: string) => STRINGS.en[key] as string;
const clean = (markup: string) => markup.replaceAll("&#x27;", "'").replaceAll("&amp;", "&").replaceAll("&quot;", '"');

/** A view as markup. Outside a browser the page's language is English, so for Indonesian that catalogue takes the English one's place while it is drawn. */
function draw(view: View, props: Record<string, unknown> = {}, lang: Language = "en"): string {
  const english = STRINGS.en;
  STRINGS.en = STRINGS[lang];
  try {
    return clean(renderToStaticMarkup(React.createElement(view, props)));
  } finally {
    STRINGS.en = english;
  }
}
const PAGES: Record<Language, string> = { en: draw(JudgePage), id: draw(JudgePage, {}, "id") };
const PAGE = PAGES.en;

// Outside a build, the link component writes a page's address without the closing slash the built site serves it at
// (`trailingSlash` is the build's setting). The addresses are compared as the site has them.
const local = (href: string) => (href.startsWith("/") ? href.replace(/^(\/[\w-]+)(?=\?|#|$)/, "$1/") : href);
const hrefs = (markup: string) => [...markup.matchAll(/href="([^"]*)"/g)].map(([, href]) => local(href as string));
/** What a reader sees: no icon, nothing that is folded away, and a space wherever a block ends. */
const textOf = (markup: string) =>
  markup
    .replace(/<svg.*?<\/svg>/gs, "")
    .replace(/<details[^>]*>(<summary>.*?<\/summary>).*?<\/details>/gs, "$1")
    .replace(/<\/?(?:b|span|code)\b[^>]*>/g, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const between = (markup: string, from: string, to: string) => {
  const start = markup.indexOf(from);
  assert.ok(start >= 0, from);
  return markup.slice(start, markup.indexOf(to, start) + to.length);
};
/** The first screen's text and command, before the ways in. */
const topOf = (markup: string) => markup.slice(markup.indexOf('<div class="judge__top">'), markup.indexOf('<ol class="judge__paths"'));
const waysOf = (markup: string) => [...between(markup, '<ol class="judge__paths"', "</ol>").matchAll(/<li class="card">(.*?)<\/li>/gs)].map(([, way]) => way as string);
/** One part of the page, by the heading that names it. */
const partOf = (markup: string, id: string) => between(markup, `aria-labelledby="${id}"`, "</section>");

const DEPLOYMENT = parseDeployment(json("deployments/testnet.json"));
const SHOP = DEPLOYMENT.contracts.find((contract) => contract.role === "demo-shop")?.id as string;
const SCRIPTS = (json("package.json") as { scripts: Record<string, string> }).scripts;
/** What the page ranks proofs by: the network it reads and the manifest's vaults. */
const SITE = { network: DEPLOYMENT.network.passphrase, contracts: DEPLOYMENT.contracts };
const published = (): Proofs => {
  const loaded = loadProofs(json("web/lib/proofs.json"));
  assert.ok(loaded.ok);
  return loaded.proofs;
};
/** The lab's recordings as the lab and the judge page load them: the recorded testnet payment first. */
const SHELF = shelfOf({ recorded: loadTrace(json("web/lib/recovery-testnet.json")), fixture: loadTrace(json("web/lib/recovery-trace.json")) });
/** The page's data, made in the test from the same sources the page reads. */
const BASE = {
  found: featured(published(), SITE),
  published: { ok: true, count: published().proofs.length, fixtures: published().proofs.filter((one) => one.basis === "fixture").length },
  replays: SHELF.replays,
  release: releaseOf(DEPLOYMENT),
  check: checkOf(releaseOf(DEPLOYMENT), DEPLOYMENT_CHECK),
  onTestnet: true,
  // These pages are drawn from the source, by no build.
  built: null,
};
const FIRST = firstProof(BASE.found) as OrderProof;
const view = (data: Record<string, unknown>) => draw(JudgeView, { data });
/** The pages the site is built with, as the addresses they are served at. */
const ROUTES = ["/", ...readdirSync("web/app/(app)", { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(`web/app/(app)/${entry.name}/page.tsx`)).map((entry) => `/${entry.name}/`)];

// --- H01 ------------------------------------------------------------------------------------

test("H01 the page's data is what the repository holds: the view drawn from the test's own reading is the page", () => {
  assert.equal(view(BASE), PAGE);
});

test("H01 the first screen says what Waybill is in one sentence, links its source and gives the one command, and copies nothing from the home page's", () => {
  assert.equal(LINKS.repo, "https://github.com/Adriankf59/waybill");
  assert.equal(REPOSITORY, DEPLOYMENT.repository);
  assert.equal(DEMO, "npm run demo");
  for (const lang of LANGUAGES) {
    const top = topOf(PAGES[lang]);
    for (const key of ["judge.eyebrow", "judge.title", "judge.what", "judge.cmd"]) assert.ok(top.includes(say(lang, key)), `${key} ${lang}`);
    assert.deepEqual(hrefs(top), VIDEO === null ? [LINKS.repo] : [LINKS.repo, VIDEO]);
    assert.ok(textOf(top).includes("github.com/Adriankf59/waybill") && top.includes(`<code>${DEMO}</code>`), lang);
    // One sentence, and it names the network's name, the money and who it is for.
    assert.match(say(lang, "judge.what"), /^Waybill (is|adalah) [^.!?]+\.$/);
    for (const word of ["stablecoin", "Stellar", lang === "en" ? "shops" : "toko"]) assert.ok(say(lang, "judge.what").includes(word), `${word} ${lang}`);
    // Whoever comes from the home page finds something new: no line of its first screen is on this page.
    const hero = Object.entries(SITE_STRINGS[lang]).filter(([key, text]) => key.startsWith("hero.") && text.split(" ").length >= 3);
    assert.ok(hero.length >= 4, `only ${hero.length} lines of the hero were found`);
    for (const [key, text] of hero) assert.ok(!PAGES[lang].includes(text), `${key} is on the judge page in ${lang}: ${text}`);
  }
  // The demo video has one button, beside the repository's, in both languages; without a video nothing would offer one.
  assert.equal(VIDEO, "https://youtu.be/Z-Z2cpdCcTo");
  for (const lang of LANGUAGES) assert.equal(PAGES[lang].split(`href="${VIDEO}"`).length - 1, 1, lang);
  assert.ok(PAGE.includes(en("judge.video")));
  assert.match(read("web/components/judge.tsx"), /\{VIDEO !== null \? \(\s*<Out className="btn btn--ghost btn--small" href=\{VIDEO\}>\s*\{t\("judge\.video"\)\}/);
});

test("H01 three ways in, in order, each with what to press, what there is to see, how long it takes, one label and one button", () => {
  assert.deepEqual(PATHS.outage, "/shop/?currency=XLM&run=outage");
  // The shop's page understands both words of the link, and neither orders or pays: a button does.
  const asked = new URLSearchParams(PATHS.outage.split("?")[1]);
  assert.deepEqual([currencyFrom(asked.get("currency")), asksForRun(asked.get("run"))], ["XLM", true]);
  const lab = SHELF.replays[0] as Replay;
  const facts = recoveryFacts(lab.trace);
  for (const lang of LANGUAGES) {
    const ways = waysOf(PAGES[lang]);
    assert.deepEqual(ways.map((way) => /<h2>(.*?)<\/h2>/.exec(way)?.[1]), [say(lang, "judge.path.outage"), say(lang, wordsOf(FIRST).path), say(lang, "judge.path.replay")]);
    assert.deepEqual(ways.map(hrefs), [[PATHS.outage], [proofPath(FIRST)], [PATHS.lab]]);
    const [outage, proof, replay] = ways.map(textOf) as [string, string, string];
    // What to press is named as the button there is: the shop's one press, and the lab's two.
    assert.ok(outage.includes(`${say(lang, "judge.path.press")} ${say(lang, "run.start")}.`), outage);
    assert.ok(replay.includes(say(lang, "judge.path.lab.press", { resume: say(lang, "lab.resume"), repeat: say(lang, "lab.replayAll", { n: 3 }) })), replay);
    // What the recording came to is read from the recording the lab opens with, at its last step.
    assert.ok(replay.includes(say(lang, "judge.path.lab.facts", facts)), replay);
    assert.ok(proof.includes(say(lang, "judge.path.proof.see")) && outage.includes("503"));
    for (const [index, seconds] of [SECONDS.outage, SECONDS.proof, SECONDS.lab].entries()) {
      const way = ways[index] as string;
      assert.ok(textOf(way).startsWith(`${index + 1} ${say(lang, "judge.path.time", { seconds })}`), textOf(way));
      // One honest label, not three; the replay's is the lab's own, whole, in the colour the lab gives what is simulated.
      assert.equal(way.split("lab__tag ").length - 1, 1, `${index} ${lang}`);
      assert.equal(way.includes("lab__tag--warn"), index === 2);
    }
    assert.ok(replay.includes(`${say(lang, "lab.src.recorded")} · ${say(lang, "lab.src.merchantOutage")}`));
    // One primary action on the whole page, and it is the first way in.
    assert.equal(PAGES[lang].split("btn btn--blue").length - 1, 1);
    assert.ok(ways[0]?.includes("btn btn--blue"));
  }
  assert.deepEqual(facts, { failed: 2, restarts: 1, repeats: 3, rights: 1 });
  // The first line promises three minutes, and the three ways together leave one of them for the rest of the page.
  assert.ok(/\b3 minutes\b/.test(en("judge.eyebrow")) && /\b3 menit\b/.test(STRINGS.id["judge.eyebrow"] as string));
  assert.ok(SECONDS.outage + SECONDS.proof + SECONDS.lab <= 120);

  // Over the simulated ledger alone the replay carries that recording's labels, never the testnet one. With no recording, the lab's own words.
  const fixture = waysOf(view({ ...BASE, replays: SHELF.replays.filter((one) => one.source === "fixture") }))[2] as string;
  assert.ok(fixture.includes([en("lab.src.replay"), en("lab.src.ledger"), en("lab.src.outage")].join(" · ")) && !fixture.includes(en("lab.src.recorded")));
  const none = waysOf(view({ ...BASE, replays: [] }))[2] as string;
  assert.ok(none.includes(en("lab.broken")) && !none.includes("lab__tag"));
});

test("H01 the page stays one that is read in a few minutes", () => {
  const words = (lang: Language) => textOf(between(PAGES[lang], "<main", "</main>")).split(" ").filter((word) => /[\p{L}\d]/u.test(word)).length;
  // It was 1,097 words once, a caveat at a time. What needs more room has a page of its own, and this one links to it.
  for (const lang of LANGUAGES) assert.ok(words(lang) <= 580, `${words(lang)} words in ${lang}`);
});

test("H01 the known limit about published proofs says what the way in above it says, for every kind of proof and for none", () => {
  const list = published().proofs;
  const [order, ledger, simulated] = (["order", "ledger", "fixture"] as const).map((kind) => list.find((one) => kindOf(one) === kind)) as [OrderProof, OrderProof, OrderProof];
  assert.ok(order !== undefined && ledger !== undefined && simulated !== undefined);
  const elsewhere: OrderProof = { ...order, id: `o${"9".repeat(24)}`, network: "Public Global Stellar Network ; September 2015" };
  const strange: OrderProof = { ...order, id: `o${"8".repeat(24)}`, vault: XLM };
  const cases: [string, OrderProof[] | null, string][] = [
    ["a shipped order of the live shop", list, "judge.limits.3.order"],
    ["an order on a vault the manifest does not name", [strange, simulated], "judge.limits.3.order"],
    ["a payment on the ledger alone", [ledger, simulated], "judge.limits.3.ledger"],
    ["a simulation alone", [simulated], "judge.limits.3.fixture"],
    ["an empty list", [], "judge.live.none"],
    ["proofs of another network only", [elsewhere], "judge.live.elsewhere"],
    ["proofs of another network beside a simulation", [elsewhere, simulated], "judge.limits.3.elsewhere"],
    ["a list that does not read", null, "proof.broken"],
  ];
  for (const [what, proofs, expected] of cases) {
    const found: Featured = proofs === null ? { order: null, ledger: null, simulated: null } : featured({ schema: "waybill-order-proofs/1", proofs }, SITE);
    const state = { ok: proofs !== null, count: proofs?.length ?? 0, fixtures: proofs?.filter((one) => one.basis === "fixture").length ?? 0 };
    const first = firstProof(found);
    const kind = first === null ? "none" : kindOf(first);
    assert.equal(limitOf(first, state), expected, what);
    const page = view({ ...BASE, found, published: state });
    const items = [...partOf(page, "judge-limits").matchAll(/<li>(.*?)<\/li>/gs)].map(([, item]) => item);
    assert.equal(items.length, 6, what);
    assert.equal(items[2], en(expected), what);
    // The way in is named by the same proof and shows what its kind can: only an order is held against a shop's record.
    const way = waysOf(page)[1] as string;
    assert.ok(way.includes(`<h2>${en(wordsOf(first).path)}</h2>`) && way.includes(en(seeOf(first, state))), what);
    assert.equal(way.includes("the shop's record"), kind === "order", what);
    assert.equal(page.includes(en("judge.live.title")), kind === "order", what);
    // A simulation shown for want of this network's proofs is never "nothing read from a network is published".
    if (expected === "judge.limits.3.elsewhere") assert.ok(!page.includes(en("judge.limits.3.fixture")), what);
    for (const lang of LANGUAGES) {
      const text = say(lang, expected);
      assert.equal(/No order of the demo shop|Belum ada pesanan toko demo/.test(text), kind === "ledger", `${what} ${lang}: ${text}`);
      assert.equal(/published order's|pesanan yang diterbitkan/.test(text), kind === "order", `${what} ${lang}: ${text}`);
    }
  }
  // The limit an order gets says its merchant record is a snapshot, and that only the ledger is read again.
  for (const lang of LANGUAGES) assert.match(say(lang, "judge.limits.3.order"), /snapshot.*ledger/);
});

// --- H02 ------------------------------------------------------------------------------------

test("H02 the organisers' four questions, in their order and in both languages: a sentence of fact and one place to check it, and nothing that asks for a score", () => {
  assert.deepEqual(QUESTIONS.map(({ key }) => en(`judge.ask.${key}`)), ["Working product", "Innovation", "Market fit", "Code quality"]);
  assert.deepEqual(QUESTIONS.map(({ key }) => say("id", `judge.ask.${key}`)), ["Produk yang berjalan", "Inovasi", "Kecocokan pasar", "Kualitas kode"]);
  assert.deepEqual(
    QUESTIONS.map(({ check }) => ("command" in check ? check.command : check.href)),
    ["npm run demo", "npm run recover -- --vault …", "/docs/", "npm run verify:evidence"],
  );
  for (const lang of LANGUAGES) {
    const rows = [...partOf(PAGES[lang], "judge-ask").matchAll(/<tr>(.*?)<\/tr>/gs)].map(([, row]) => row as string);
    assert.equal(rows.length, 4);
    for (const [index, { key, check }] of QUESTIONS.entries()) {
      const row = rows[index] as string;
      assert.ok(row.startsWith(`<th scope="row">${say(lang, `judge.ask.${key}`)}</th><td>${say(lang, `judge.ask.${key}.fact`, CI_RUN.tests)}</td>`), row);
      if ("command" in check) assert.ok(row.includes(`<code>${check.command}</code>`), row);
      else assert.deepEqual(hrefs(row), [check.href]);
      assert.doesNotMatch(say(lang, `judge.ask.${key}.fact`), /score|points?\b|judge|rate |deserve|best|first|only one|unique|nilai|poin|juri|terbaik|pertama|satu-satunya|unik/i, `${key} ${lang}`);
    }
  }
  // The market is said as it stands.
  assert.match(en("judge.ask.market.fact"), /Testnet only, no outside users yet/);
  assert.match(say("id", "judge.ask.market.fact"), /Baru di testnet, belum ada pengguna dari luar/);
  // Every command the page names is a script of this repository, and one that is cut short stands whole in the quick start.
  const start = quickStart(SHOP).flatMap(({ lines }) => lines);
  for (const { check } of QUESTIONS) {
    if (!("command" in check) || !check.command.endsWith(" …")) continue;
    assert.ok(start.some((line) => line.startsWith(check.command.slice(0, -1))), check.command);
  }
  const named = [...textOf(PAGE).matchAll(/npm run ([\w:-]+)/g)].map(([, script]) => script as string);
  assert.deepEqual([...new Set(named)].sort(), ["demo", "recover", "verify", "verify:deployment", "verify:evidence"]);
  for (const script of named) assert.ok(SCRIPTS[script] !== undefined, `npm run ${script} is not a script`);
});

test("H02 what each key can call is what the contract asks its signature for, and what it cannot do is in the contract too", () => {
  const source = read("contracts/invoice_vault/src/lib.rs");
  const signs: Record<string, string[]> = { owner: [], checkout: [], reconciler: [] };
  for (const [, name, body] of source.matchAll(/pub fn (\w+)\(([^]*?)(?=pub fn |\nfn )/g)) {
    for (const [key, who] of [["owner", "owner"], ["checkout", "invoicer"], ["reconciler", "reconciler"]] as const) {
      if (new RegExp(`\\b${who}\\.require_auth\\(\\)`).test(body as string)) signs[key]?.push(name as string);
    }
  }
  assert.deepEqual(KEYS.map(({ key, calls }) => [key, [...calls].sort()]), Object.entries(signs).map(([key, calls]) => [key, calls.sort()]));
  // Nothing sets the fee, its account or the owner after the constructor, and nothing replaces the code.
  assert.doesNotMatch(source, /config\.(?:owner|fee_bps|fee_recipient)\s*=[^=]|update_current_contract_wasm/);
  // The call that settles is the one that pays out: the transfer to the payout address stands inside `settle`, and nowhere else.
  const payouts = [...source.matchAll(/pub fn (\w+)\(([^]*?)(?=pub fn |\nfn )/g)].filter(([, , body]) => /token\.transfer\(&vault, &config\.payout, &net\)/.test(body as string)).map(([, name]) => name);
  assert.deepEqual(payouts, ["settle"]);
  for (const lang of LANGUAGES) {
    const keys = textOf(partOf(PAGES[lang], "judge-keys"));
    for (const { key, calls } of KEYS) {
      // Each name stands apart, for a program that reads the text as for a person.
      assert.ok(keys.includes(`${say(lang, `judge.keys.${key}`)} ${calls.join(" ")} ${say(lang, `judge.keys.${key}.not`)}`), `${key} ${lang}: ${keys}`);
      assert.match(say(lang, `judge.keys.${key}.not`), /^(Cannot|Tidak bisa) /);
    }
  }
});

test("H02 the quick start runs as it stands: each comment on a line of its own, each command whole, and none needs a key", () => {
  const blocks = quickStart(SHOP);
  const lines = blocks.flatMap(({ lines: some }) => some);
  assert.deepEqual(lines, [`git clone ${LINKS.repo}.git`, "cd waybill", "npm install", "npm run demo", `npm run recover -- --vault ${SHOP}`, "npm test"]);
  // One command to a line, with nothing after it that a shell would have to be asked about.
  for (const line of lines) assert.doesNotMatch(line, /#|&&|…|\bSECRET\b/, line);
  for (const [, script] of lines.join("\n").matchAll(/npm run ([\w:-]+)/g)) assert.ok(SCRIPTS[script as string] !== undefined, script);
  assert.ok(SCRIPTS.test !== undefined);
  // Without a manifest there is no vault to name, and no command that lacks one.
  assert.deepEqual(quickStart(null).flatMap(({ lines: some }) => some), lines.filter((line) => !line.includes("recover")));
  for (const lang of LANGUAGES) {
    const block = between(partOf(PAGES[lang], "judge-run"), "<pre", "</pre>");
    const text = block.replace(/<[^>]*>/g, "");
    const expected = blocks.flatMap(({ note, lines: some }) => [...(note === null ? [] : [`# ${say(lang, note)}`]), ...some]);
    assert.deepEqual(text.split("\n"), expected, lang);
    assert.equal(block.split('<span class="c"># ').length - 1, 3);
  }
  // A long line scrolls inside the block: wrapped, its end would read as a command of its own.
  const css = read("web/styles/app.css");
  assert.match(css, /\n\.code pre \{[^}]*overflow-x: auto;/);
  assert.deepEqual([...css.matchAll(/([^{}]*\.judge[^{}]*)\{([^{}]*)\}/g)].filter(([, , rules]) => /pre-wrap|break-all|anywhere/.test(rules as string)).map(([, selector]) => selector), []);
});

// --- H03 ------------------------------------------------------------------------------------

test("H03 the CI record is one run's own: its number, its commit, its time and its counts, shown as GitHub showed them on a date", () => {
  // From `gh run view 51960876275` and its log: "ℹ tests 834", "ℹ pass 834", "ℹ fail 0", "ℹ duration_ms 54408.556151", "test result: ok. 35 passed; 0 failed".
  assert.deepEqual(CI_RUN, {
    id: "51960876275",
    commit: "536b57292a67ad20dc8bd8d97e418aa131b274fc",
    conclusion: "success",
    at: "2026-12-26T14:25:13Z",
    tests: { node: 834, contract: 35 },
    seconds: 54,
  });
  const from = textOf(partOf(PAGE, "judge-from"));
  assert.ok(from.includes("834 Node tests in 54 seconds and 35 contract tests passed for commit 536b572, as GitHub showed it on 26 Dec 2026, 21:25 WIB."), from);
  assert.ok(textOf(partOf(PAGES.id, "judge-from")).includes("834 tes Node dalam 54 detik dan 35 tes kontrak lulus untuk commit 536b572, seperti yang ditampilkan GitHub pada"));
  // The run and all the others are one click away, so the record is never taken for a live status.
  for (const lang of LANGUAGES) assert.deepEqual(hrefs(partOf(PAGES[lang], "judge-from")).slice(0, 2), [LINKS.ciRun, LINKS.ci]);
  assert.equal(LINKS.ciRun, "https://github.com/Adriankf59/waybill/actions/runs/51960876275");
  // The same counts stand in the row about the code. No other line of the page counts tests.
  assert.ok(textOf(partOf(PAGE, "judge-ask")).includes("834 Node and 35 contract tests pass in CI."));
  assert.equal(textOf(PAGE).match(/\b834\b/g)?.length, 2);
  // No badge or other picture is fetched from elsewhere to stand in for a status.
  assert.doesNotMatch(PAGE, /<img|<iframe|<video|badge\.svg/);
});

// --- J01 ------------------------------------------------------------------------------------

const NETWORK = "Test SDF Network ; September 2015";
const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
/** An invoice on an example vault, with no shop order behind it. */
const PAYMENT: OrderProof = { id: `l${"0".repeat(24)}`, basis: "testnet", network: NETWORK, vault: VAULT, invoice: "1", asset: XLM, merchant: null, fixture: null };
/** A shipped order of 10 XLM, as the shop would have recorded it. */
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

test("J01 the published proof is one click from the judge page, by a link that needs no wallet and no login, and is called what it is", () => {
  const { found } = BASE;
  // What was read from a network comes before what was simulated; both are published, by their own ids.
  assert.deepEqual([FIRST.basis, found.simulated?.basis, found.ledger?.merchant], ["testnet", "fixture", null]);
  assert.equal(FIRST, found.order ?? found.ledger);
  // The page features what the site reads: the list it ships with gives the same answer with and without the manifest.
  assert.deepEqual(featured(published()), found);
  assert.match(proofPath(FIRST), /^\/proof\/\?id=[osl][0-9a-f]{24}$/);
  // The page links straight to it twice: the way in, and the proof it has checked itself.
  assert.equal(hrefs(PAGE).filter((href) => href === proofPath(FIRST)).length, 2);
  // Before the check answers, what was published is already there: the amounts of the record, and the payout's transaction for whoever wants to look.
  const card = partOf(PAGE, "judge-proof");
  const event = FIRST.merchant?.event;
  assert.ok(event !== undefined && event !== null && event.tx !== null);
  assert.ok(card.includes(say("en", "judge.live.paid", { asked: money(BigInt(event.asked)), currency: FIRST.merchant?.currency ?? "", net: money(BigInt(event.net)), fee: money(BigInt(event.fee)) })), card);
  assert.ok(hrefs(card).includes(`https://stellar.expert/explorer/testnet/tx/${event.tx}`) && card.includes(`>${shorten(event.tx, 6)}<`));
  // The page is drawn at build time: it reads no address, so a direct visit and a refresh need nothing but the file.
  assert.doesNotMatch(read("web/components/judge.tsx"), /useSearchParams|useHydrated|location\.|localStorage|sessionStorage/);
  assert.doesNotMatch(read("web/app/(app)/judge/page.tsx"), /Suspense|searchParams/);
  // With nothing published, "verify" still leads somewhere that exists, and no proof is invented.
  assert.equal(firstProof(featured({ schema: "waybill-order-proofs/1", proofs: [] })), null);
  const onlySimulated = featured({ schema: "waybill-order-proofs/1", proofs: [found.simulated as OrderProof] });
  assert.equal(firstProof(onlySimulated), found.simulated);
  // An order whose file the shop did not release is not offered as a finished order, published or not.
  const whole = shipped(`o${"2".repeat(24)}`, SHOP, "2026-12-20T00:00:00Z");
  const held: OrderProof = { ...whole, id: `o${"1".repeat(24)}`, merchant: { ...(whole.merchant as NonNullable<OrderProof["merchant"]>), state: "needs_review", entitlements: 0, fulfilledAt: null, review: "other-amount", event: null } };
  const withHeld = featured({ schema: "waybill-order-proofs/1", proofs: [held, found.simulated as OrderProof] });
  assert.deepEqual([withHeld.order, withHeld.ledger, firstProof(withHeld)], [null, null, found.simulated]);
  // A shipped order of the shop's on a network is, and it then comes before a proof of the ledger alone.
  assert.equal(firstProof(featured({ schema: "waybill-order-proofs/1", proofs: [found.ledger as OrderProof, held, whole, found.simulated as OrderProof] })), whole);
});

test("J01 of several proofs the page features a shipped order on the network it reads: the demo shop's vault first, then the newest payment, whatever the list's order", () => {
  const vaultOf = (role: string) => (DEPLOYMENT.contracts.find((contract) => contract.role === role) as { id: string }).id;
  const [shop, legacy, example] = [vaultOf("demo-shop"), vaultOf("legacy"), vaultOf("example")];
  const proofs = (list: OrderProof[]): Proofs => ({ schema: "waybill-order-proofs/1", proofs: list });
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
  const payment: OrderProof = { ...PAYMENT, id: `l${"1".repeat(24)}`, vault: example };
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

test("J01 every kind of proof has its own words, and only a shipped order of the shop's is called completed", () => {
  const order = shipped(`o${"5".repeat(24)}`, SHOP, "2026-12-20T00:00:00Z");
  const simulated = published().proofs.find((one) => one.basis === "fixture") as OrderProof;
  assert.deepEqual([wordsOf(order), wordsOf(PAYMENT), wordsOf(simulated), wordsOf(null)], [WORDS.order, WORDS.ledger, WORDS.fixture, WORDS.none]);
  assert.deepEqual(WORDS, {
    order: { path: "judge.path.proof", see: "judge.path.proof.see", tag: "judge.path.proof.tag", title: "judge.live.title", limit: "judge.limits.3.order" },
    ledger: { path: "judge.path.payment", see: "judge.path.payment.see", tag: "judge.path.proof.tag", title: "judge.live.title.payment", limit: "judge.limits.3.ledger" },
    fixture: { path: "judge.path.simulated", see: "judge.limits.3.fixture", tag: "proof.src.fixture", title: "judge.live.title.simulated", limit: "judge.limits.3.fixture" },
    none: { path: "proof.index", see: "proof.index.lede", tag: null, title: "judge.live.none", limit: null },
  });
  for (const [one, kind] of [[order, "order"], [PAYMENT, "ledger"], [simulated, "fixture"]] as const) {
    const drawn = draw(ProofStatus, { proof: one, receipt: null, checking: true, onAgain: () => undefined });
    assert.equal(kindOf(one), kind);
    assert.ok(drawn.includes(`<h2 id="judge-proof">${en(WORDS[kind].title)}</h2>`) && drawn.includes(en(`proof.kind.${kind}`)), kind);
    // Amounts and a transaction are named only for an order: a payment alone brings no record of them, and a simulation has no transaction.
    assert.equal(drawn.includes("to the shop"), kind === "order");
    assert.equal(hrefs(drawn).some((href) => href.includes("/tx/")), kind === "order");
    for (const lang of LANGUAGES) {
      for (const key of [WORDS[kind].path, WORDS[kind].see, WORDS[kind].title, WORDS[kind].limit]) {
        const said = say(lang, key as string);
        assert.ok(said.length > 0, `${key} ${lang}`);
        if (kind !== "order") assert.doesNotMatch(said, /completed|selesai|Verify an order|Verifikasi pesanan|against the shop's record|dengan catatan toko/i, `${kind} ${key} ${lang}`);
      }
      assert.equal(/completed|selesai/i.test(say(lang, WORDS[kind].title)), kind === "order", `${kind} ${lang}`);
    }
  }
  assert.doesNotMatch(say("id", "judge.live.title.payment"), /pesanan|selesai/i);
  // With nothing to check: a list that does not read, an empty list, or proofs of another network only, each said for what it is.
  assert.deepEqual([noProofLine({ ok: false, count: 0 }), noProofLine({ ok: true, count: 0 }), noProofLine({ ok: true, count: 2 })], ["proof.broken", "judge.live.none", "judge.live.elsewhere"]);
});

// --- J02 ------------------------------------------------------------------------------------

test("J02 the page is one a keyboard and a screen reader can use, and every line is in both languages", () => {
  // One heading for the page, and every part under a heading of its own that names it.
  assert.equal(PAGE.match(/<h1[ >]/g)?.length, 1);
  const labelled = [...PAGE.matchAll(/aria-labelledby="([\w-]+)"/g)].map(([, id]) => id);
  assert.deepEqual(labelled, ["judge-proof", "judge-ask", "judge-keys", "judge-run", "judge-from", "judge-limits"]);
  for (const id of labelled) assert.match(PAGE, new RegExp(`<h2 id="${id}"[ >]`));
  // The ways in are a numbered list with a name; what changes after loading is announced.
  assert.ok(PAGE.includes(`<ol class="judge__paths" aria-label="${en("judge.paths")}">`));
  assert.match(partOf(PAGE, "judge-proof"), /<div aria-live="polite">/);
  // Every control is a link, a button or a disclosure, so each takes the keyboard by itself; none is a div with a handler.
  assert.doesNotMatch(read("web/components/judge.tsx"), /<div[^>]*onClick|<span[^>]*onClick|tabIndex=\{-1\}/);
  assert.match(PAGE, /<button type="button" class="btn btn--ghost btn--small" aria-disabled="false">/);
  // A link that leaves the site from the page's body opens beside it and gives the new page no handle on this one.
  for (const [tag] of between(PAGE, "<main", "</main>").matchAll(/<a [^>]*href="https:[^>]*>/g)) assert.match(tag, /target="_blank" rel="noopener"/, tag);
  // The code samples can be reached and scrolled without a mouse.
  assert.equal(PAGE.split('<pre tabindex="0">').length - 1, 2);

  const sources = ["web/components/judge.tsx", "web/lib/judge.ts"].map(read).join("\n");
  const used = new Set<string>();
  for (const [, key] of sources.matchAll(/"((?:judge|common|proof|lab|run|pay)\.[\w.-]+)"/g)) used.add(key as string);
  for (const { key } of QUESTIONS) for (const part of ["", ".fact"]) used.add(`judge.ask.${key}${part}`);
  used.add("judge.ask.market.go");
  for (const { key } of KEYS) for (const part of ["", ".not"]) used.add(`judge.keys.${key}${part}`);
  for (const { role } of DEPLOYMENT.contracts) used.add(`judge.from.role.${role}`);
  for (const kind of ["fixture", "ledger", "order"]) used.add(`proof.kind.${kind}`);
  for (const layer of ["ledger", "merchant", "deployment"]) used.add(`proof.layer.${layer}`);
  for (const word of ["VERIFIED", "PARTIAL", "MISMATCH", "UNAVAILABLE", "MATCH"]) used.add(`proof.verdict.${word}`);
  assert.ok(used.size > 80, `only ${used.size} keys were found`);
  // Names that are the same in both languages; everything else left the same was not translated.
  const same = new Set(["judge.keys.reconciler", "judge.from.ci.run"]);
  for (const key of used) {
    for (const lang of LANGUAGES) assert.ok((STRINGS[lang][key] ?? "").length > 0, `${key} is missing in ${lang}`);
    if (key.startsWith("judge.") && !same.has(key)) assert.notEqual(STRINGS.en[key], STRINGS.id[key], `${key} is the same text in both languages`);
    const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
    assert.deepEqual(names(STRINGS.id[key] as string), names(STRINGS.en[key] as string), key);
  }
  assert.deepEqual(Object.keys(STRINGS.en).filter((key) => key.startsWith("judge.") && !used.has(key)), []);
  // Nothing on either page is a key without its text, or a text without its value.
  for (const lang of LANGUAGES) assert.doesNotMatch(textOf(PAGES[lang]), /\b(?:judge|proof|lab|run|common)\.[a-z]|\{\w+\}/, lang);
  // A duration is the measured kind: the promise at the top, the three ways' own seconds, and what the CI run's log says.
  for (const lang of LANGUAGES) {
    const timed = Object.keys(STRINGS[lang]).filter((key) => key.startsWith("judge.") && /\b(minutes?|menit|seconds?|detik|hours?|jam)\b/i.test(say(lang, key)));
    assert.deepEqual(timed, ["judge.eyebrow", "judge.path.time", "judge.from.ci.fine"], lang);
  }
});

// --- J03 ------------------------------------------------------------------------------------

/** Evidence as a read of testnet gives it, made from a simulated vault in which one invoice of 10 XLM was paid. */
function evidenceOf(vault: string, more: Partial<LedgerEvidence> = {}) {
  const sim = new SimLedger(vault, () => Date.UTC(2026, 11, 20));
  const { invoiceId } = sim.issue({ asset: XLM, amount: 100_000_000n });
  sim.pay(invoiceId, 100_000_000n);
  // The simulated vault names no transaction for a transfer, and testnet's RPC always does.
  const transfers = sim.incoming().map((one) => ({ ...one, txHash: "7b".repeat(32) }));
  const events = { own: sim.all(), transfers, ledgers: transfers.map((one): [number, number] => [one.ledger, one.ledger]), complete: true, recorded: false };
  const read: LedgerEvidence = {
    basis: "testnet",
    network: { read: true, value: NETWORK },
    invoice: { read: true, value: sim.read(invoiceId) },
    events: { read: true, value: events },
    feeBps: { read: true, value: 50 },
    executable: { read: true, value: DEPLOYMENT.contracts.find((one) => one.id === vault)?.build ?? null },
    ...more,
  };
  return { read, events };
}
const receiptFor = (proof: OrderProof, evidence: LedgerEvidence) => receiptOf(proof, verifyProof(proof, evidence, DEPLOYMENT), "2026-12-20T12:00:00.000Z");
const FAILED = { read: false, why: "fetch failed" } as const;
const DARK: LedgerEvidence = { basis: "testnet", network: FAILED, invoice: FAILED, events: FAILED, feeBps: FAILED, executable: FAILED };

/** An order of the demo shop's, on the vault that runs the release, with the shop's record of the same paid event. */
function orderOn(events: { own: { id: string; ledger: number; ledgerClosedAt: string; txHash: string; topics: unknown[] }[] }): OrderProof {
  const paid = events.own.find((event) => event.topics[0] === "invoice_paid");
  assert.ok(paid !== undefined);
  const order = shipped(`o${"6".repeat(24)}`, SHOP, paid.ledgerClosedAt);
  const merchant = order.merchant as NonNullable<OrderProof["merchant"]>;
  return { ...order, merchant: { ...merchant, event: { ...(merchant.event as NonNullable<typeof merchant.event>), id: paid.id, tx: paid.txHash, ledger: paid.ledger } } };
}

const statusOf = (proof: OrderProof, receipt: PublicReceipt | null, lang: Language = "en", checking = false) => draw(ProofStatus, { proof, receipt, checking, onAgain: () => undefined }, lang);
const lineOf = (markup: string, layer: string) => between(markup, `data-layer="${layer}"`, "</div>");

test("J03 a checked order is framed by what was checked: 14 of 15 in the browser, the release's signature by the command, and each layer keeps its own verdict", () => {
  const { read: evidence, events } = evidenceOf(SHOP);
  const order = orderOn(events);
  const receipt = receiptFor(order, evidence);
  assert.deepEqual(receipt.verdicts, { ledger: "VERIFIED", merchant: "VERIFIED", deployment: "PARTIAL" });
  for (const lang of LANGUAGES) {
    const drawn = statusOf(order, receipt, lang);
    const sum = summaryOf(receipt);
    // One sentence about the whole, the proof page's own, with the count beside it for the eye alone.
    assert.deepEqual([sum.key, sum.values], ["proof.sum.signature", { agree: 14, checks: 15 }]);
    assert.ok(drawn.includes(`<b aria-hidden="true">14/15</b> <span>${say(lang, sum.key, sum.values)}</span>`), lang);
    assert.ok(say(lang, sum.key).includes("npm run verify:deployment"));
    // The layers are counted apart and none is called more than it is: the deployment is still partial, and says so in its own word.
    for (const [layer, agree, checks, word] of [["ledger", 8, 8, "VERIFIED"], ["merchant", 4, 4, "VERIFIED"], ["deployment", 2, 3, "PARTIAL"]] as const) {
      const line = lineOf(drawn, layer);
      assert.match(line, new RegExp(`<dd class="mono">${say(lang, "judge.live.layer", { agree, checks })}</dd><dd data-v="${word}"[^>]*>${say(lang, `proof.verdict.${word}`)}</dd>`), `${layer} ${lang}`);
      // What the sentence has said is not said again under the layer.
      assert.ok(!line.includes("judge__why"), layer);
    }
    assert.equal(drawn.split("npm run verify:deployment").length - 1, 1);
  }

  // Once testnet's RPC has dropped the events, the same order rests on the service's recording: the sentence and both layers say so, in words.
  const aged = receiptFor(order, { ...evidence, events: { read: true, value: { ...events, recorded: true } } });
  assert.deepEqual(aged.verdicts, { ledger: "PARTIAL", merchant: "PARTIAL", deployment: "PARTIAL" });
  const old = statusOf(order, aged);
  assert.equal(summaryOf(aged).key, "proof.sum.recorded");
  assert.ok(old.includes(say("en", "proof.sum.recorded", summaryOf(aged).values)) && !textOf(old).includes("verified in your browser"));
  assert.ok(lineOf(old, "ledger").includes(en("proof.partial.recorded")) && lineOf(old, "merchant").includes(en("proof.partial.merchant")));
  // That sentence does not speak of the signature, so the deployment's line does.
  assert.ok(lineOf(old, "deployment").includes(en("proof.why.release-unchecked")));
  assert.ok(!old.includes(en("proof.horizon.card")));
  // Horizon, asked about the same transactions, is named beside the ledger when it agrees on each, and raises no verdict.
  const [payment, tx] = transactionsOf(aged);
  const { payments: [paid], settlement } = aged.ledger;
  assert.ok(payment !== undefined && tx !== undefined && paid !== undefined && settlement !== null && settlement.ledger !== null && settlement.paidAt !== null);
  const move = (to: string, amount: string) => ({ asset: XLM, from: SHOP, to, amount: BigInt(amount), muxId: null });
  const came = { successful: true, ledger: paid.ledger, closedAt: settlement.paidAt, transfers: [{ asset: XLM, from: VAULT, to: SHOP, amount: BigInt(paid.amount), muxId: aged.invoice }] };
  const answer = { successful: true, ledger: settlement.ledger, closedAt: settlement.paidAt, transfers: [move(settlement.payout, settlement.net), move(VAULT, settlement.fee)] };
  const answers = (payout: HorizonAnswer) => new Map<string, HorizonAnswer>([[payment, came], [tx, payout]]);
  const seconded = withHorizon(aged, answers(answer), "2026-12-20T12:00:01.000Z");
  assert.deepEqual(seconded.verdicts, aged.verdicts);
  assert.ok(lineOf(statusOf(order, seconded), "ledger").includes(en("proof.horizon.card")));
  // When it does not agree, that is a difference like any other, and the card says where it is named.
  const denied = withHorizon(receipt, answers({ ...answer, successful: false }), "2026-12-20T12:00:01.000Z");
  const refused = statusOf(order, denied);
  assert.ok(lineOf(refused, "ledger").includes('data-v="MISMATCH"') && refused.includes(en("judge.live.horizon")) && !refused.includes(en("proof.horizon.card")));
  // The page asks both: testnet's RPC first, then Horizon.
  assert.match(read("web/components/judge.tsx"), /void followProof\(proof, \(\{ receipt \}\) => dispatch\(\{ type: "done", id: proof\.id, run, receipt \}\)\)/);
});

test("J03 the checked proof is shown in each of the four statuses and with the ledger out of reach, always in words", () => {
  const { read: evidence } = evidenceOf(VAULT);
  const made: Record<Verdict, PublicReceipt> = {
    VERIFIED: receiptFor(PAYMENT, evidence),
    PARTIAL: receiptFor(PAYMENT, { ...evidence, events: FAILED }),
    MISMATCH: receiptFor({ ...PAYMENT, asset: VAULT }, evidence),
    UNAVAILABLE: receiptFor(PAYMENT, DARK),
  };
  // The proof page's sentence about the whole, or this page's own where that one points at a part of the proof page.
  const said: Record<Verdict, string> = { VERIFIED: "judge.live.left", PARTIAL: "judge.live.left", MISMATCH: "judge.live.differ", UNAVAILABLE: "proof.sum.unread" };
  for (const verdict of ["VERIFIED", "PARTIAL", "MISMATCH", "UNAVAILABLE"] as const) {
    const receipt = made[verdict];
    assert.equal(receipt.verdicts.ledger, verdict);
    const drawn = statusOf(PAYMENT, receipt);
    // The word for the verdict, with the count it rests on, and the sentence about the whole: the colour only repeats the word.
    const ledger = receipt.checks.filter((check) => check.layer === "ledger");
    const agree = ledger.filter((check) => check.status === "pass").length;
    assert.ok(lineOf(drawn, "ledger").includes(`${say("en", "judge.live.layer", { agree, checks: ledger.length })}</dd><dd data-v="${verdict}">${en(`proof.verdict.${verdict}`)}</dd>`), verdict);
    assert.ok(drawn.includes(`<span>${say("en", said[verdict], summaryOf(receipt).values)}</span>`), verdict);
    assert.doesNotMatch(textOf(drawn), /list at the end|each card|ledger's column/i, verdict);
    // The ledger's word is not the deployment's; and a payment alone came with no merchant's record, so there is no line for one.
    assert.deepEqual([...drawn.matchAll(/data-layer="(\w+)"/g)].map(([, layer]) => layer), ["ledger", "deployment"]);
    assert.equal(drawn.includes(en("judge.live.offline")), verdict === "UNAVAILABLE", verdict);
  }
  // What keeps the deployment of an older vault from verified is its build, and its line says so.
  assert.ok(lineOf(statusOf(PAYMENT, made.VERIFIED), "deployment").includes(en("proof.why.unattested")));
  // Out of reach: said once and plainly, with what still works and how to check on one's own machine, and a way to read again.
  const dark = statusOf(PAYMENT, made.UNAVAILABLE);
  assert.ok(dark.includes(en("judge.live.offline.fine")) && dark.includes("npm run demo:recovery") && SCRIPTS["demo:recovery"] !== undefined);
  assert.ok(!dark.includes(`>${en("proof.verdict.VERIFIED")}<`) && !dark.includes("judge__why"));
  // The way to read again is this page's own button, and it can be pressed; no line sends the reader to the
  // proof page's "Verify again", which is not on this page.
  assert.match(dark, new RegExp(`<button type="button" class="btn btn--ghost btn--small" aria-disabled="false">${en("judge.live.again")}</button>`));
  assert.ok(!dark.includes(en("proof.again")), "the judge page tells the reader to press a button it does not have");
  // Still reading: a line that says so, no verdict yet, and the way to the full proof already there.
  const waiting = statusOf(PAYMENT, null, "en", true);
  assert.ok(waiting.includes(en("proof.published.reading")) && !waiting.includes("data-v=") && hrefs(waiting).includes(proofPath(PAYMENT)));
  assert.match(waiting, /aria-disabled="true"[^>]*>Reading…<\/button>/);
  // The page as built shows that state: nothing on it is a verdict nobody has read yet.
  assert.ok(PAGE.includes(en("proof.published.reading")) && !PAGE.includes("data-v=") && !PAGE.includes("data-layer="));
});

test("J03 one vault on one release, the others folded away, and nothing called verified but by the command's own record", () => {
  const release = releaseOf(DEPLOYMENT);
  // The manifest as it stands: new vaults are made from release v0.1.0, which the release workflow built and attested.
  assert.deepEqual([release.state, release.current.tag, release.current.page], ["recorded", "v0.1.0", "https://github.com/Adriankf59/waybill/releases/tag/v0.1.0"]);
  for (const contract of release.contracts) assert.equal(contract.kind === "release", contract.build === release.current.sha256, contract.id);
  const { shop, others } = vaultsOf(release);
  assert.deepEqual([shop?.id, shop?.kind, others.length], [SHOP, "release", DEPLOYMENT.contracts.length - 1]);
  const shown = checkOf(release, DEPLOYMENT_CHECK);
  const released = release.contracts.filter((contract) => contract.kind === "release").map((contract) => contract.id);
  // A record that ships is of the manifest that ships with it. One made for another manifest is renewed or taken out, not left to go quiet.
  assert.ok(DEPLOYMENT_CHECK === null || shown !== null, "the recorded check is of another manifest than this one");
  assert.ok(shown !== null && /^2026-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(shown.at));
  assert.deepEqual([...shown.contracts].sort(), [...released].sort());
  for (const lang of LANGUAGES) {
    const part = partOf(PAGES[lang], "judge-from");
    const [open, folded] = [part.replace(/<details.*?<\/details>/gs, ""), between(part, "<details", "</details>")];
    // In sight: the demo shop's vault and its release. Folded: every other vault, each as what it is.
    assert.ok(open.includes(say(lang, "judge.from.vault.fine", { tag: "v0.1.0" })) && open.includes(`title="${SHOP}"`) && hrefs(open).includes(release.current.page as string), lang);
    assert.match(folded, /^<details(?![^>]*\bopen\b)[^>]*><summary>/, lang);
    assert.ok(folded.includes(`<summary>${say(lang, "judge.from.others", { count: others.length })}</summary>`), lang);
    for (const one of others) assert.ok(!open.includes(one.id) && folded.includes(`title="${one.id}"`), one.id);
    assert.equal(folded.split(say(lang, "proof.dep.unattested")).length - 1, others.filter((one) => one.kind === "unattested").length);
    // VERIFIED is the word the command ended with, with its date and what it needs, right after the command.
    assert.match(textOf(open), lang === "en" ? /npm run verify:deployment -- --strict ended VERIFIED on 24 Dec 2026, 03:06 WIB\. It needs the GitHub CLI, signed in\./ : /npm run verify:deployment -- --strict berakhir VERIFIED pada .* Perlu GitHub CLI yang sudah login\./);
  }
  // The page draws the record through that one gate, and has no other way to the word. Without one, the command is named and nothing is said of how it ended.
  assert.match(read("web/components/judge.tsx"), /check: RELEASE === null \? null : checkOf\(RELEASE, DEPLOYMENT_CHECK\),/);
  const unrecorded = textOf(partOf(view({ ...BASE, check: null }), "judge-from"));
  assert.ok(unrecorded.includes(en("judge.from.check.todo")) && !unrecorded.includes("VERIFIED"));

  // A record goes quiet the moment the manifest it was made for changes: another contract on a release, one fewer, none, or no release.
  const record: DeploymentCheck = { at: "2026-12-21T00:00:00Z", contracts: [VAULT] };
  const state = (contracts: { id: string; kind: "release" | "unattested" }[], current: "release" | "unattested" = "release") => ({
    ...release,
    state: current === "release" ? ("recorded" as const) : ("none" as const),
    contracts: contracts.map((contract) => ({ id: contract.id, role: "demo-shop", build: "a".repeat(64), kind: contract.kind })),
  });
  // One id that sorts before the recorded one, and one after it.
  const [before, after] = [DEPLOYMENT.contracts.find((one) => one.id < VAULT)?.id as string, DEPLOYMENT.contracts.find((one) => one.id > VAULT)?.id as string];
  assert.ok(before < VAULT && after > VAULT);
  assert.equal(checkOf(state([{ id: VAULT, kind: "release" }]), record), record);
  assert.equal(checkOf(state([{ id: VAULT, kind: "release" }, { id: before, kind: "unattested" }]), record), record);
  const quiet: [ReturnType<typeof state>, DeploymentCheck | null][] = [
    [state([{ id: VAULT, kind: "release" }, { id: before, kind: "release" }]), record],
    [state([{ id: before, kind: "release" }]), record],
    [state([{ id: VAULT, kind: "unattested" }]), record],
    [state([{ id: VAULT, kind: "release" }], "unattested"), record],
    [state([{ id: VAULT, kind: "release" }]), null],
    [state([{ id: VAULT, kind: "release" }]), { ...record, contracts: [] }],
    // A record that names a contract more than the manifest has on a release, whichever way it sorts, or none where there is none.
    [state([{ id: VAULT, kind: "release" }]), { ...record, contracts: [VAULT, before] }],
    [state([{ id: VAULT, kind: "release" }]), { ...record, contracts: [VAULT, after] }],
    [state([{ id: VAULT, kind: "unattested" }]), { ...record, contracts: [] }],
    [state([]), { ...record, contracts: [] }],
  ];
  for (const [index, [manifest, one]] of quiet.entries()) assert.equal(checkOf(manifest, one), null, `case ${index}`);

  // A manifest that names a release and a contract on it, and one that names none: the two states there are. Without a release, or without a manifest, the page says that.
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
  assert.deepEqual([withRelease.state, withRelease.current.tag, withRelease.contracts[0]?.kind], ["recorded", "v0.2.0", "release"]);
  const withNone = manifestWith({ kind: "unattested", sha256: sha, note: "Built on a developer's machine." });
  assert.deepEqual([withNone.state, withNone.current.tag, withNone.current.page, withNone.contracts[0]?.kind], ["none", null, null, "unattested"]);
  const bare = textOf(partOf(view({ ...BASE, release: withNone, check: null }), "judge-from"));
  assert.ok(bare.includes(en("judge.from.none")) && !bare.includes("verify:deployment") && !bare.includes("VERIFIED"));
  const lost = view({ ...BASE, release: null, check: null });
  assert.ok(partOf(lost, "judge-from").includes(en("judge.from.unreadable")) && hrefs(topOf(lost)).includes(LINKS.repo) && !partOf(lost, "judge-run").includes("recover"));

  // Nowhere does the page call a deployment verified, in either language: the lines that use the word say it is not, or quote the command.
  for (const lang of LANGUAGES) {
    const said = Object.keys(STRINGS[lang]).filter((key) => key.startsWith("judge.") && /verified|terverifikasi/i.test(say(lang, key)));
    assert.deepEqual(said, ["judge.from.none", "judge.from.check.done"], lang);
    assert.match(say(lang, "judge.from.none"), /^(Not a verified|Bukan deployment terverifikasi)/);
  }
});

test("J03 every link leads somewhere that is there, and the page sends nothing", () => {
  const list = published().proofs;
  const outside = new Set<string>([
    ...Object.values(LINKS),
    HACKATHON,
    // The demo video, on YouTube: the one address here that is neither the repository's nor a ledger's.
    ...(VIDEO === null ? [] : [VIDEO]),
    releaseOf(DEPLOYMENT).current.page as string,
    ...DEPLOYMENT.contracts.map((contract) => `https://stellar.expert/explorer/testnet/contract/${contract.id}`),
    ...list.flatMap((one) => (one.merchant?.event?.tx ? [`https://stellar.expert/explorer/testnet/tx/${one.merchant.event.tx}`] : [])),
  ]);
  const ids = new Set(list.map((one) => one.id));
  const all = hrefs(PAGE);
  assert.ok(all.length >= 20, `only ${all.length} links`);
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
    if (place !== undefined) assert.ok(path === "/docs/" && GUIDE.en.sections.some((section) => section.id === place), `${href} names no section of the guide`);
    if (path === "/proof/" && query !== undefined) assert.ok(ids.has(query.replace("id=", "")), `${href} is not a published proof`);
    if (path === "/shop/" && query !== undefined) assert.equal(`${path}?${query}`, PATHS.outage);
  }
  // Every GitHub address is made from the repository's name, and one that opens a file of the repository opens one that is there.
  for (const href of Object.values(LINKS)) assert.ok(href.startsWith(`https://github.com/${DEPLOYMENT.repository}`), href);
  for (const file of Object.values(LINKS).flatMap((href) => href.split("/blob/main/").slice(1))) assert.ok(existsSync(file), file);
  // The foot of the page: the source, the hackathon, the limits page. A build adds the commit it was made from.
  const footOf = (built: BuiltFrom | null) => between(view({ ...BASE, built }), "<footer", "</footer>");
  assert.deepEqual(hrefs(footOf(null)), [LINKS.repo, HACKATHON, LINKS.limits]);
  const built = footOf(builtFrom(CI_RUN.commit));
  assert.deepEqual(hrefs(built), [LINKS.repo, HACKATHON, LINKS.limits, `${LINKS.repo}/commit/${CI_RUN.commit}`]);
  assert.ok(built.includes(">Built from commit 536b572<"), built);
  assert.ok(footOf(builtFrom("e14ebfc+")).includes(">Built from commit e14ebfc, with changes on top<"));

  // The page and its model neither sign nor send, and bundle no wallet, no pay flow and no shop client.
  for (const file of ["web/components/judge.tsx", "web/lib/judge.ts", "web/lib/proof-read.ts"]) {
    assert.doesNotMatch(read(file), /fetch\(|XMLHttpRequest|sendBeacon|signTransaction|\.submit\(|method:|localStorage|document\.cookie/, file);
  }
  const files = reachable("web/components/judge.tsx");
  for (const kept of ["web/lib/wallet.ts", "web/lib/shop.ts", "web/components/pay.tsx", "web/components/shop.tsx", "web/components/wallet-dialog.tsx", "packages/shop/src/orders.ts", "packages/shop/src/publish.ts", "packages/shop/src/lab.ts"]) {
    assert.ok(!files.includes(kept), `${kept} is bundled with the judge page`);
  }
  for (const file of files.filter((one) => !one.endsWith(".json"))) assert.doesNotMatch(read(file), /from\s+"node:|require\(/, `${file} imports a Node module`);
});

function reachable(entry: string): string[] {
  const seen = new Set<string>();
  const queue = [normalize(entry)];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.endsWith(".json")) continue;
    for (const [, only, target] of read(file).matchAll(/^(?:import|export)\s+(type\s)?[^;]*?"(\.[^"]+)";/gm)) {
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
  for (const lang of LANGUAGES) {
    // Hashes of transactions and ids of contracts are public and are on the page. Nothing shaped like an order's id is, and no key.
    assert.doesNotMatch(PAGES[lang], /\b[0-9a-f]{32}\b|\b[0-9a-f]{128}\b/);
    assert.doesNotMatch(PAGES[lang], /shop-api|\/download|order=|Waybill-Signature|v1=|webhookSecret|invoicerSecret|S[A-Z2-7]{55}/);
    // A proof is linked by its public id.
    const proofs = hrefs(PAGES[lang]).filter((href) => href.startsWith("/proof/?"));
    assert.equal(proofs.length, 2);
    for (const href of proofs) assert.match(href, /^\/proof\/\?id=[osl][0-9a-f]{24}$/);
  }
  // The published list the page reads has no order's id, no file and no signature in it (the proof's own tests check how it is made).
  assert.doesNotMatch(read("web/lib/proofs.json"), /"id": "[0-9a-f]{32}"|download|shop-api|signature|payLink/);
  // The checked proof on the page is drawn from the published record and the public receipt, and from nothing else.
  assert.match(read("web/components/judge.tsx"), /export function ProofStatus\(\{ proof, receipt, checking, onAgain \}: \{ proof: OrderProof; receipt: PublicReceipt \| null;/);
});

// --- J05 ------------------------------------------------------------------------------------

test("J05 the site's pages are where they were, and none of them is built on the judge page", () => {
  for (const route of ["/", "/pay/", "/dashboard/", "/docs/", "/shop/", "/recovery/", "/proof/", "/judge/"]) assert.ok(ROUTES.includes(route), route);
  assert.ok(existsSync("web/app/(site)/page.tsx"));
  // The app's header, which the judge page has too, leads to each of them.
  for (const href of ["/dashboard/", "/shop/", "/recovery/", "/proof/", "/judge/", "/docs/"]) assert.ok(hrefs(between(PAGE, "<header", "</header>")).includes(href), href);
  // The pay page, the dashboard, the shop, the lab and the docs are not touched by the judge page: none of them imports it.
  for (const file of ["pay", "dashboard", "docs", "shop", "recovery"]) assert.doesNotMatch(read(`web/components/${file}.tsx`), /from "[^"]*judge/, file);
});
