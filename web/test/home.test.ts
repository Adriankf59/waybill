// The landing page's first screen (stage 3H, H01): the buyer's problem, a
// still from the recovery replay's opening under the label of its source,
// and the ways in, in the order and to the places the judge page uses. What
// it says comes from `homeOf`, worked out when the site is built from the
// same sources as the judge page, so the two pages cannot drift apart.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { parseDeployment } from "../../packages/release/src/deployment.ts";
import { featured, firstProof, homeOf, kindOf, tourOf, WORDS, type Home } from "../lib/judge.ts";
import { loadProofs, type OrderProof } from "../lib/proof.ts";
import { loadTrace, shelfOf } from "../lib/recovery.ts";
import { SITE_STRINGS } from "../lib/site-strings.ts";
import { STRINGS } from "../lib/strings.ts";

(globalThis as { React?: unknown }).React = React;
type View = (props: Record<string, unknown>) => React.ReactNode;
const { Landing } = (await import(String("../components/landing/landing.tsx"))) as { Landing: View };

const site = (key: string) => SITE_STRINGS.en[key] as string;
const clean = (markup: string) => markup.replaceAll("&#x27;", "'").replaceAll("&amp;", "&").replaceAll("&quot;", '"');
const DEPLOYMENT = parseDeployment(JSON.parse(readFileSync("deployments/testnet.json", "utf8")));
const SITE = { network: DEPLOYMENT.network.passphrase, contracts: DEPLOYMENT.contracts };
const loaded = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
assert.ok(loaded.ok);
const PROOFS = loaded.proofs;
const SHELF = shelfOf({ recorded: loadTrace(JSON.parse(readFileSync("web/lib/recovery-testnet.json", "utf8"))), fixture: loadTrace(JSON.parse(readFileSync("web/lib/recovery-trace.json", "utf8"))) });
const HOME = homeOf(featured(PROOFS, SITE), SHELF.replays);

const draw = (home: Home) => clean(renderToStaticMarkup(React.createElement(Landing, { home })));
/** The hero: from its section to the white sheet that slides over it. */
const heroOf = (markup: string) => markup.slice(markup.indexOf('<section class="hero"'), markup.indexOf('<div class="sheet"'));
const actionsOf = (hero: string) => hero.slice(hero.indexOf('<nav class="hero__actions"'), hero.indexOf("</nav>", hero.indexOf('<nav class="hero__actions"')));
const hrefs = (markup: string) => [...markup.matchAll(/href="([^"]*)"/g)].map(([, href]) => href as string);
const labels = (markup: string) => [...markup.matchAll(/<span>([^<]*)<\/span>/g)].map(([, label]) => label as string);

test("H01 the landing page's first screen says the buyer's problem and shows the replay's opening under the label of its source", () => {
  const hero = heroOf(draw(HOME));
  assert.ok(hero.includes(site("hero.l1")) && hero.includes(site("hero.l2")) && hero.includes(site("hero.lede")));
  assert.equal(`${site("hero.l1")} ${site("hero.l2")}`, "Paid on Stellar. Still waiting for the file?");
  assert.equal(`${SITE_STRINGS.id["hero.l1"]} ${SITE_STRINGS.id["hero.l2"]}`, "Sudah bayar lewat Stellar, tapi file masih terkunci?");
  // The still: the recording the lab opens with is the recorded testnet payment, and the hero says so in the lab's words.
  assert.equal(HOME.source, "recorded-testnet");
  assert.ok(HOME.opening !== null);
  assert.ok(hero.includes(site("hero.src.recorded-testnet")) && hero.includes(site("hero.state")));
  assert.ok(hero.includes(site("hero.state.after").replace("{repeats}", String(HOME.opening.repeats)).replace("{received}", String(HOME.opening.received)).replace("{rights}", String(HOME.opening.rights))));
  assert.deepEqual([HOME.opening.repeats, HOME.opening.received, HOME.opening.rights], [3, 4, 1]);
  // The four arrivals are the sender's retry that got through and three repeats sent by the lab: the line names the two
  // buttons that bring them, as the lab calls them, and never calls them all a retry. A right is not a download.
  for (const lang of ["en", "id"] as const) {
    const after = SITE_STRINGS[lang]["hero.state.after"] as string;
    // The two presses that bring them, named as the lab's buttons are, with the count the button shows at the end of the story.
    const all = (STRINGS[lang]["lab.replayAll"] as string).replace("{n}", "3");
    assert.ok(after.includes(STRINGS[lang]["lab.resume"] as string) && after.replace("{repeats}", "3").includes(all), `${lang}: ${after}`);
    assert.doesNotMatch(after, /retry|dikirim ulang/i, lang);
  }
  assert.ok(hero.includes(site("hero.state.rights")) && /several downloads/.test(site("hero.state.rights")));
  // Each part of the still is its own sentence to a screen reader.
  assert.equal(hero.split('<span class="hero__sr">. </span>').length - 1, 2);
  // The same words as the app's screens, in both languages: the label, the state and how the replay ends.
  for (const lang of ["en", "id"] as const) {
    const app = STRINGS[lang];
    const own = SITE_STRINGS[lang];
    assert.equal(own["hero.src.recorded-testnet"], `${app["lab.src.recorded"]} · ${app["lab.src.merchantOutage"]}`, lang);
    assert.equal(own["hero.src.fixture"], `${app["lab.src.replay"]} · ${app["lab.src.ledger"]} · ${app["lab.src.outage"]}`, lang);
    assert.equal(own["hero.state"], app["judge.state.title"], lang);
    assert.equal(own["hero.lede"], app["judge.lede"], lang);
  }
  // A simulated ledger is labelled as one.
  const fixture = heroOf(draw({ ...HOME, source: "fixture" }));
  assert.ok(fixture.includes(site("hero.src.fixture")) && !fixture.includes(site("hero.src.recorded-testnet")));
});

test("H01 the landing page leads the same ways in as the judge page, in the same order, to the same places, with one primary action", () => {
  const first = firstProof(featured(PROOFS, SITE)) as OrderProof;
  const actions = actionsOf(heroOf(draw(HOME)));
  // Try Recovery Demo, then Verify an Order, then Try Live Checkout, then the playground: the judge page's tour, link for
  // link, handed over by `homeOf` and drawn as an ordered list.
  assert.deepEqual(HOME.tour, tourOf(first).map(({ key, href }) => ({ key, href })));
  assert.match(actions, /^<nav class="hero__actions" aria-label="[^"]+"><ol><li>/);
  assert.deepEqual(hrefs(actions), tourOf(first).map((way) => way.href));
  assert.deepEqual(hrefs(actions), ["/recovery/", `/proof/?id=${first.id}`, "/shop/?currency=XLM", "/docs/#playground"]);
  assert.equal(HOME.proof?.kind, kindOf(first));
  assert.deepEqual(labels(actions), [site("hero.go.lab"), site(`hero.go.${kindOf(first)}`), site("hero.cta"), site("hero.go.playground")]);
  assert.equal(actions.split("btn btn--blue").length - 1, 1);
  assert.ok(actions.indexOf("btn btn--blue") < actions.indexOf("btn btn--ghost"));
  // Each way in is called on the landing page what the judge page calls it, in both languages and for every kind of proof.
  for (const lang of ["en", "id"] as const) {
    const app = STRINGS[lang];
    const own = SITE_STRINGS[lang];
    assert.equal(own["hero.go.lab"], app["judge.path.lab"], lang);
    assert.equal(own["hero.cta"], app["judge.path.checkout"], lang);
    assert.equal(own["hero.go.playground"], app["judge.dev.playground"], lang);
    for (const kind of ["order", "ledger", "fixture", "none"] as const) assert.equal(own[`hero.go.${kind}`], app[WORDS[kind].path], `${kind} ${lang}`);
  }
});

test("H01 with no proof and no replay the landing page invents neither: the proofs' list, and no state", () => {
  const home = homeOf({ order: null, ledger: null, simulated: null }, []);
  assert.deepEqual({ ...home, tour: undefined }, { opening: null, source: null, proof: null, tour: undefined });
  assert.deepEqual(home.tour, tourOf(null).map(({ key, href }) => ({ key, href })));
  const hero = heroOf(draw(home));
  assert.ok(!hero.includes(site("hero.state")) && !hero.includes("hero__state"));
  assert.deepEqual(hrefs(actionsOf(hero)), ["/recovery/", "/proof/", "/shop/?currency=XLM", "/docs/#playground"]);
  assert.ok(labels(actionsOf(hero)).includes(site("hero.go.none")));
  // A recording that loaded but holds no paid-and-locked opening: its source is known, and still no state is drawn.
  const noOpening = heroOf(draw({ ...HOME, opening: null }));
  assert.ok(!noOpening.includes("hero__state") && !noOpening.includes(site("hero.state")));
});

test("H01 the landing page's first screen is worked out when the site is built, from the sources the judge page reads", () => {
  const page = readFileSync("web/app/(site)/page.tsx", "utf8");
  // A server component: no directive, and it hands the landing page `homeOf` of the published list and the lab's shelf.
  assert.doesNotMatch(page, /"use client"/);
  assert.match(page, /const HOME = homeOf\(\s*PUBLISHED\.ok \? featured\(PUBLISHED\.proofs, \{ network: chain\.networkPassphrase, contracts: DEPLOYMENT\?\.contracts \?\? \[\] \}\)/);
  assert.match(page, /shelfOf\(\{ recorded: loadTrace\(testnetRecording\), fixture: loadTrace\(fixtureRecording\) \}\)\.replays/);
  assert.match(page, /return <Landing home=\{HOME\} \/>;/);
  // The landing component itself imports no recording, no list and no network reader: only the type of what it is given.
  const landing = readFileSync("web/components/landing/landing.tsx", "utf8");
  assert.match(landing, /import type \{ Home \} from "\.\.\/\.\.\/lib\/judge\.ts";/);
  assert.equal(landing.split('from "../../lib/judge.ts"').length - 1, 1);
  assert.doesNotMatch(landing, /recovery-testnet\.json|recovery-trace\.json|proofs\.json|proof-read|lib\/recovery\.ts/);
  // The landing page's own copy has every key in both languages (web.test.ts checks the full sets match).
  for (const key of Object.keys(SITE_STRINGS.en).filter((one) => one.startsWith("hero."))) assert.ok((SITE_STRINGS.id[key] ?? "").length > 0, key);
  assert.equal(SITE_STRINGS.en["hero.more"], undefined);
});
