// The landing page: that it says one thing and offers one way to start, that
// the order it shows is the one the ledger recorded, that what only the shop
// can say of it is marked as the shop's word, that its text reads clean to a
// screen reader and to a program, that what moves on it leaves the scrolling
// to the reader, stands still for whoever asks for that, and ends on the page
// as the server sent it, that it reads no network, that it holds up on a
// narrow screen, by the keyboard and with scripts off, that every link leads
// where it says, and that its code sample runs. All of it is held in both
// languages.
// And of two lines beside it that
// a judge reads first: what the link to the judge page promises, and what the
// command that lists the shop's paid orders is said to read.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { formatUnits } from "../../packages/reconciler/src/report.ts";
import { parseDeployment } from "../../packages/release/src/deployment.ts";
import { depositAddress, knownAssets, paidSince, parseRecording, parseTransfer, recordedEvents, Vault, type PaidEvent } from "../../packages/sdk/src/index.ts";
import { signWebhook, verifyWebhook } from "../../packages/sdk/src/server.ts";
import { GUIDE } from "../lib/docs-content.ts";
import { addressOf, explorerTx, nextOf, ORDER, ORDER_ADDRESS, PLACES, REPO, SAMPLE, SITE_URL, TAKEN, TRIES, waitBefore, type Home, type Notice } from "../lib/home.ts";
import { featured, PATHS, proofPath, QUESTIONS, VIDEO } from "../lib/judge.ts";
import { loadProofs, type OrderProof } from "../lib/proof.ts";
import { loadTrace, shelfOf } from "../lib/recovery.ts";
import { SITE_STRINGS } from "../lib/site-strings.ts";
import { STRINGS, type Language } from "../lib/strings.ts";
import { invoiceLabel, shorten, translate, when } from "../lib/ui.ts";

(globalThis as { React?: unknown }).React = React;
type View = (props: Record<string, unknown>) => React.ReactNode;
const { LandingView } = (await import(String("../components/landing/landing.tsx"))) as { LandingView: View };
const { STROKES } = (await import(String("../components/landing/steps.tsx"))) as { STROKES: Record<string, string> };

const LANGUAGES: Language[] = ["en", "id"];
const read = (path: string) => readFileSync(path, "utf8");
const json = (path: string): unknown => JSON.parse(read(path));
const say = (lang: Language, key: string) => SITE_STRINGS[lang][key] as string;
const clean = (markup: string) => markup.replaceAll("&#x27;", "'").replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&gt;", ">");

const DEPLOYMENT = parseDeployment(json("deployments/testnet.json"));
const loaded = loadProofs(json("web/lib/proofs.json"));
assert.ok(loaded.ok);
const PROOFS = loaded.proofs;
/** What `app/(site)/page.tsx` hands the page. */
const HOME: Home = { proof: proofPath(featured(PROOFS, { network: DEPLOYMENT.network.passphrase, contracts: DEPLOYMENT.contracts }).order as OrderProof), video: VIDEO };

const draw = (lang: Language, home: Home = HOME) => clean(renderToStaticMarkup(React.createElement(LandingView, { home, lang, onLanguage: () => {} })));
const PAGE: Record<Language, string> = { en: draw("en"), id: draw("id") };

const between = (markup: string, from: string, to: string) => {
  const start = markup.indexOf(from);
  assert.ok(start >= 0, from);
  return markup.slice(start, markup.indexOf(to, start) + to.length);
};
const heroOf = (markup: string) => between(markup, '<section class="hero"', "</section>");
const orderOf = (markup: string) => between(markup, '<figure class="tape"', "</figure>");
/** The text a program reads: every element's own words, and a space wherever a block ends. */
const textOf = (markup: string) =>
  markup
    .replace(/<svg.*?<\/svg>/gs, "")
    .replace(/<\/?(?:p|li|h1|h2|h3|div|section|figure|figcaption|dt|dd|dl|ol|ul|footer|header|nav|main|pre|button|a)\b[^>]*>/g, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
const wordsOf = (text: string) => text.split(" ").filter((word) => /[\p{L}\d]/u.test(word));
/** The code sample's calls, as a program reads them. */
const CALLS = SAMPLE.split("\n\n").map((call) => call.replace(/\s+/g, " "));
const links = (markup: string) => [...markup.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gs)].map(([, href, inside]) => ({ href: href as string, text: textOf(inside as string) }));

test("the first screen asks the buyer's question, answers it in one line, and offers one primary action", () => {
  assert.equal(textOf(between(PAGE.en, "<h1>", "</h1>")), "Paid on Stellar. Still waiting for the file?");
  assert.equal(textOf(between(PAGE.id, "<h1>", "</h1>")), "Sudah bayar lewat Stellar, tapi file masih terkunci?");
  for (const lang of LANGUAGES) {
    const hero = heroOf(PAGE[lang]);
    assert.ok(hero.includes(say(lang, "hero.lede")), lang);
    // One button is blue, and it leads to the live outage; the judges' tour is the quiet one beside it.
    assert.equal(hero.split("btn--blue").length - 1, 1, lang);
    const [first, second, ...rest] = links(hero.slice(0, hero.indexOf('<figure class="tape"')));
    assert.deepEqual(first, { href: "/shop/?currency=XLM&run=outage", text: say(lang, "hero.cta") });
    assert.deepEqual(second, { href: "/judge/", text: say(lang, "hero.judge") });
    // The third is the video, and only when there is one.
    assert.deepEqual(rest, VIDEO === null ? [] : [{ href: VIDEO, text: say(lang, "hero.video") }]);
    assert.ok(!heroOf(draw(lang, { ...HOME, video: null })).includes(say(lang, "hero.video")));
    const shown = links(heroOf(draw(lang, { ...HOME, video: "https://video.example/demo" })));
    assert.deepEqual(shown[2], { href: "https://video.example/demo", text: say(lang, "hero.video") });
  }
  // The same way in as the judge page's.
  assert.equal(PLACES.outage, PATHS.outage);
});

test("the order on the first screen is the one the ledger recorded: its transactions, its amounts and its day, and no word a buyer would not know", () => {
  // Invoice 3 of the vault the manifest names as the demo shop's.
  assert.equal(ORDER.vault, DEPLOYMENT.contracts.find((contract) => contract.role === "demo-shop")?.id);
  assert.equal(ORDER_ADDRESS, depositAddress(ORDER.vault, BigInt(ORDER.invoice)));
  // Held against the vault's events as the network gave them, not against the page's own constants.
  const recording = parseRecording(json(`history/${ORDER.vault}.json`));
  assert.ok(recording !== null && recording.vault === ORDER.vault && recording.networkPassphrase === DEPLOYMENT.network.passphrase);
  const { own, transfers } = recordedEvents(recording);
  const xlm = (units: bigint) => `${formatUnits(units)} XLM`;
  const [payment, ...others] = transfers.flatMap((raw) => {
    const one = parseTransfer(raw);
    return one !== null && one.muxId === BigInt(ORDER.invoice) ? [{ ...one, at: raw.ledgerClosedAt }] : [];
  });
  assert.ok(payment !== undefined && others.length === 0, "one transfer paid that invoice");
  const native = knownAssets(recording.networkPassphrase).find(({ code }) => code === "XLM")?.contract;
  assert.deepEqual([payment.to, payment.token, payment.txHash, xlm(payment.amount)], [ORDER.vault, native, ORDER.payment.tx, ORDER.payment.amount]);
  const paid = own.find((event) => event.topics[0] === "invoice_paid" && event.topics[1] === BigInt(ORDER.invoice));
  assert.ok(paid !== undefined);
  const { net, fee } = paid.data as { net: bigint; fee: bigint };
  assert.deepEqual([paid.txHash, xlm(net), xlm(fee)], [ORDER.payout.tx, ORDER.payout.net, ORDER.payout.fee]);
  for (const lang of LANGUAGES) {
    assert.ok(say(lang, "order.caption").endsWith(when(lang, Date.parse(payment.at))), "the day the ledger closed that payment");
    const order = orderOf(PAGE[lang]);
    const text = textOf(order);
    assert.deepEqual(
      links(order).map(({ href }) => href),
      [explorerTx(ORDER.payment.tx), explorerTx(ORDER.payout.tx)],
    );
    assert.match(order, /https:\/\/stellar\.expert\/explorer\/testnet\/tx\/44bb10d5[0-9a-f]{56}"/);
    assert.match(order, /https:\/\/stellar\.expert\/explorer\/testnet\/tx\/36b668de[0-9a-f]{56}"/);
    // Paid, turned away twice, released 34 seconds after the payment; dated, and called testnet.
    assert.deepEqual([...order.matchAll(/data-s="(\w+)"/g)].map(([, state]) => state), ["paid", "down", "done"]);
    assert.equal(text.match(/\b503\b/g)?.length, 2, text);
    assert.ok(text.includes("+34 ") && text.includes("testnet") && text.includes("2026"), text);
    // The second link shows the payout and says so: no ledger shows a file being released.
    assert.ok(links(order)[1]?.text.startsWith(lang === "en" ? "payout " : "pencairan "), text);
    // Twenty words for the order itself, a few for whose word its figures are, and a button that tells it again.
    const [note, again] = [say(lang, "order.log"), say(lang, "order.replay")];
    assert.ok(text.includes(note) && note.split(" ").length <= 8, text);
    assert.equal(textOf(between(order, '<button class="tape__again', "</button>")), again);
    assert.ok(text.replace(note, "").replace(again, "").trim().split(/ +/).length <= 20, text);
    assert.doesNotMatch(text, /entitlement|hak akses|webhook|vault|reconcil|settle/i);
  }
});

test("what only the shop's own log shows is marked as that wherever it stands: on the strip, in the fourth step and in the picture", () => {
  for (const lang of LANGUAGES) {
    // On the strip the caption says it, before any of the figures it is about.
    const order = orderOf(PAGE[lang]);
    assert.equal(textOf(between(order, "<figcaption", "</figcaption>")), `${say(lang, "order.caption")} ${say(lang, "order.log")}`);
    assert.match(say(lang, "order.log"), lang === "en" ? /^Refusals and timing: the shop’s own log$/ : /^Penolakan dan waktu: dari log toko$/);
    // Of the four steps' records three are on the ledger. The answers to the webhook are not, and that line names where they are from.
    const list = between(PAGE[lang], '<ol class="steps"', "</ol>");
    const steps = [...list.matchAll(/<li\b[^>]*>(.*?)<\/li>/gs)].map(([, step]) => textOf(step as string));
    assert.deepEqual(steps.map((step) => step.endsWith(say(lang, "how.3.log"))), [false, false, false, true]);
    assert.ok(steps[3]?.endsWith(`invoice.paid → ${ORDER.answers.join(" ")} ${say(lang, "how.3.log")}`), steps[3]);
    // Neither figure stands anywhere else, but for the 503 of the illustration, which is labelled one.
    const figure = between(PAGE[lang], '<figure class="lanes"', "</figure>");
    const rest = textOf([order, list, figure].reduce((page, part) => page.replace(part, " "), PAGE[lang]));
    assert.doesNotMatch(rest, new RegExp(`\\b(?:503|${ORDER.releasedAfter})\\b`), lang);
  }
});

test("what is called new is only what the project found nowhere else, and what others have too is said first", () => {
  for (const lang of LANGUAGES) {
    const part = textOf(between(PAGE[lang], '<div class="new"', "</ul>"));
    // Another project's package already sends webhooks from Stellar's events and tries again, and an address per order is the network's own.
    const [others, own] = say(lang, "new.p").split(/(?<=\.) /);
    assert.match(others ?? "", lang === "en" ? /^Not new on Stellar: .*CAP-84.* webhooks from ledger events with retries\.$/ : /^Yang tidak baru di Stellar: .*CAP-84.* webhook dari event ledger dengan percobaan ulang\.$/);
    assert.equal(own, lang === "en" ? "Waybill’s part, as far as we found:" : "Bagian Waybill, sejauh yang kami temukan:");
    // Three things, and none of them is the webhook that is sent until it is taken.
    const keys = Object.keys(SITE_STRINGS[lang]).filter((key) => /^new\.\d$/.test(key));
    assert.deepEqual(keys, ["new.0", "new.1", "new.2"]);
    for (const key of keys) {
      assert.ok(part.includes(say(lang, key)), key);
      assert.doesNotMatch(say(lang, key), /until the shop|sampai toko|again|dibaca lagi/i, key);
    }
    assert.match(say(lang, "new.0"), lang === "en" ? /^A shop that was down .* from the ledger itself, with no Waybill server, under the same event id the webhook carries\.$/ : /^Toko yang sempat mati .* dari ledger, tanpa server Waybill, dengan id event yang sama seperti di webhook\.$/);
  }
  // The judge page answers its question about innovation with the first of them, word for word but for the apostrophe, and names the command that does it.
  for (const lang of LANGUAGES) assert.equal(STRINGS[lang]["judge.ask.innovation.fact"], say(lang, "new.0").replaceAll("’", "'"), lang);
  assert.deepEqual(QUESTIONS.find(({ key }) => key === "innovation")?.check, { command: "npm run recover -- --vault …" });
  assert.ok((json("package.json") as { scripts: Record<string, string> }).scripts.recover !== undefined);
});

test("the bar names five places and says each once, and a phone gets the same links behind a button", () => {
  for (const lang of LANGUAGES) {
    const bar = between(PAGE[lang], '<header class="nav"', "</header>");
    assert.deepEqual(links(bar), [
      { href: "#top", text: "Waybill" },
      { href: "#how", text: say(lang, "nav.how") },
      { href: "/shop/", text: say(lang, "nav.shop") },
      { href: "/docs/", text: say(lang, "nav.docs") },
      { href: "/judge/", text: say(lang, "nav.judge") },
      { href: "https://github.com/Adriankf59/waybill", text: "GitHub" },
    ]);
    // The copy that rolls in on hover is drawn by the stylesheet, out of a hidden element with no text of its own.
    assert.equal(bar.match(/<i aria-hidden="true" data-text="[^"]+"><\/i>/g)?.length, 5);
    assert.match(bar, /<button class="nav__menu" type="button" aria-expanded="false" aria-controls="nav-links">/);
    assert.match(bar, /<nav id="nav-links"/);
  }
  assert.equal(REPO, `https://github.com/${DEPLOYMENT.repository}`);
});

/** The page's own scripts, by file, and its stylesheet without comments. */
const PARTS = new Map(readdirSync("web/components/landing").map((file) => [file, read(`web/components/landing/${file}`)]));
const STYLES = read("web/styles/site.css").replace(/\/\*.*?\*\//gs, "");
/** The rules of a stylesheet that stand by themselves, each as what it is for and what it says. */
function rulesOf(css: string): { of: string; says: string }[] {
  const rules: { of: string; says: string }[] = [];
  for (let from = 0, open = css.indexOf("{"); open >= 0; open = css.indexOf("{", from)) {
    let depth = 1;
    let end = open + 1;
    for (; depth > 0; end++) depth += css[end] === "{" ? 1 : css[end] === "}" ? -1 : 0;
    rules.push({ of: css.slice(from, open).trim(), says: css.slice(open + 1, end - 1) });
    from = end;
  }
  return rules;
}
const RULES = rulesOf(STYLES);
const says = (of: string, css: string) => rulesOf(css).find((rule) => rule.of === of)?.says ?? "";
const MOVING = "@media (prefers-reduced-motion: no-preference)";

test("scrolling is the reader's: nothing is pinned, nothing steers the wheel or a finger, the headline is whole at once, and nothing is fetched or added", () => {
  const scripts = [...PARTS.values()].join("\n");
  assert.doesNotMatch(scripts, /wheel|touchstart|touchmove|onTouch|scrollTo|scrollBy|scrollIntoView|scrollTop|preventDefault|passive: false|history\./i);
  assert.doesNotMatch(STYLES, /position:\s*(?:-webkit-)?sticky|cursor:\s*none|scroll-snap|overscroll|animation-timeline/);
  assert.doesNotMatch(scripts, /fetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|import\(/);
  for (const text of [STYLES, PAGE.en, PAGE.id]) assert.doesNotMatch(text, /reel|odometer|flow__|data-cursor|magnetic/);
  // The headline and the line under it are whole from the first frame: no rule hides them or moves them in, and they do not wait to be scrolled to.
  for (const { of, says } of RULES) if (/\bh1\b|hero__lede/.test(of)) assert.doesNotMatch(says, /opacity|transform|animation|visibility/, of);
  for (const lang of LANGUAGES) assert.doesNotMatch(heroOf(PAGE[lang]), /data-rise|<canvas/, lang);
  // What moves it is React and the page's own files, and no package more.
  const from = [...scripts.matchAll(/ from "([^"]+)"/g)].map(([, name]) => name as string).filter((name) => !name.startsWith("."));
  assert.deepEqual([...new Set(from)], ["react"]);
  // What the page takes from the recordings and the published list is worked out when the site is built. None of them rides along.
  assert.doesNotMatch([scripts, read("web/lib/home.ts")].join("\n"), /from "[^"]*(?:judge|proof|recovery|config|stellar-sdk)[^"]*"|\.json"/);
  assert.doesNotMatch(read("web/app/(site)/page.tsx"), /"use client"/);
});

test("whoever asks for less motion gets a page that stands still, and what moves for the others shifts nothing else", () => {
  // Every animation is inside the one question, and none is set from a script.
  const still = RULES.filter(({ of }) => of !== MOVING && !of.startsWith("@keyframes"));
  assert.equal(RULES.filter(({ of }) => of === MOVING).length, 1);
  for (const { of, says } of still) assert.doesNotMatch(says, /\banimation\b(?!: none)/, of);
  assert.match(still.find(({ of }) => of === "@media (prefers-reduced-motion: reduce)")?.says ?? "", /\*::after \{\s*transition-duration: 0\.01ms !important;/);
  assert.doesNotMatch([...PARTS.values()].join("\n"), /\.animate\(|animation:/);
  // Each name that is used has its frames, and the other way round. Frames move, scale, and fade; they never lay out.
  const moving = RULES.find(({ of }) => of === MOVING)?.says ?? "";
  const frames = RULES.filter(({ of }) => of.startsWith("@keyframes")).map(({ of, says }) => ({ name: of.split(" ")[1] as string, says }));
  for (const { name, says } of frames) {
    assert.match(moving, new RegExp(`(?:animation:|,)\\s*${name}\\b`), `${name} is used`);
    assert.deepEqual([...new Set([...says.matchAll(/([a-z-]+):/g)].map(([, property]) => property))].filter((property) => !["opacity", "transform"].includes(property as string)), [], name);
  }
  const used = [...moving.matchAll(/animation:([^;]+);/g)].flatMap(([, list]) => (list as string).replace(/\([^()]*(?:\([^()]*\)[^()]*)*\)/g, "").split(",")).map((one) => one.trim().split(/\s+/)[0]);
  assert.deepEqual([...new Set(used)].filter((name) => !frames.some((frame) => frame.name === name)), []);
  // The same goes for what answers the pointer: colours may change with it, sizes and places may not.
  const answers = [...STYLES.matchAll(/transition:([^;]+);/g)].flatMap(([, list]) => (list as string).replace(/\([^()]*(?:\([^()]*\)[^()]*)*\)/g, "").split(",")).map((one) => one.trim().split(/\s+/)[0] as string);
  assert.deepEqual([...new Set(answers)].filter((property) => !["transform", "opacity", "color", "background", "border-color", "text-decoration-color", "none"].includes(property)), []);
  // Only the first screen's background goes on by itself, and it is held until a script finds it on screen.
  const endless = [...moving.matchAll(/animation:[^;]*\binfinite\b[^;]*;/g)].map(([rule]) => rule);
  assert.deepEqual(endless.map((rule) => /animation: (\w+)/.exec(rule)?.[1]), ["close", "drift"]);
  for (const rule of endless) assert.match(rule, / paused;$/);
  assert.match(moving, /\.sky\[data-live\] > i \{\s*animation-play-state: running;/);
  // The rest waits for a script to say that its time has come. None of these is on the page the server sends, so opening the page moves nothing.
  const each = (css: string): { of: string; says: string }[] => rulesOf(css).flatMap((rule) => (rule.of.startsWith("@media") ? each(rule.says) : [rule]));
  for (const { of, says } of each(moving)) if (/animation(?:-delay)?:/.test(says) && !of.startsWith(".sky")) for (const one of of.split(/,\s*(?![^(]*\))/)) assert.match(one, /\[data-(?:film|rise="(?:in|seen)"|again|more|played)\]/, one);
});

test("the strip's film shows what the shop's log has, and while it runs every word of the strip stays on it, paler until its turn", () => {
  const moving = RULES.find(({ of }) => of === MOVING)?.says ?? "";
  // A notice goes down the line once for every answer in the log, and comes back from each refusal.
  const ways = says("[data-film] .tape__notice", moving);
  assert.equal(ways.match(/\bgo \d/g)?.length, ORDER.answers.length);
  assert.equal(ways.match(/\breturn \d/g)?.length, ORDER.answers.filter((answer) => answer >= 500).length);
  const film = rulesOf(moving).filter(({ of }) => of.includes("[data-film]") && /\b(?:b|a|span)$|tape__after$/.test(of) && /animation/.test(says(of, moving)));
  assert.deepEqual(film.map(({ of }) => of.replace(/\s+/g, " ")), ["[data-film] b, [data-film] a", "[data-film] .tape__said span", "[data-film] .tape__said span + span", "[data-film] .tape__after"]);
  const names = new Set(film.flatMap((rule) => [...rule.says.matchAll(/(?:animation:|,)\s*([a-z]+) \d/g)].map(([, name]) => name as string)));
  assert.deepEqual([...names].sort(), ["clock", "dim", "lit", "stamp"]);
  for (const name of names) for (const [, opacity] of says(`@keyframes ${name}`, STYLES).matchAll(/opacity: ([\d.]+)/g)) assert.ok(Number(opacity) >= 0.4, name);
});

test("a script moves a piece only while it is on screen, in a tab that is looked at, for a reader who has not asked for less", () => {
  const motion = PARTS.get("motion.ts") ?? "";
  assert.match(motion, /matchMedia\("\(prefers-reduced-motion: reduce\)"\)/);
  assert.match(motion, /if \(element === null \|\| !welcome\) return;/);
  assert.match(motion, /shown && document\.visibilityState === "visible"/);
  // Nothing repeats on a clock, and whoever waits or asks for frames has asked `useLive` first.
  for (const [file, text] of PARTS) {
    assert.doesNotMatch(text, /setInterval/, file);
    if (file === "motion.ts") continue;
    assert.doesNotMatch(text, /IntersectionObserver|matchMedia/, file);
    // The one listener beside those of `motion.ts` is for a press. It closes the phone's menu, and moves nothing.
    assert.deepEqual([...text.matchAll(/addEventListener\("(\w+)"/g)].map(([, event]) => event), file === "landing.tsx" ? ["pointerdown"] : [], file);
    if (/setTimeout|requestAnimationFrame|data-live/.test(text)) assert.match(text, /useLive\(/, file);
  }
  // The sections that rise wait for the reader only while the page is on the move.
  assert.match(motion, /still = window\.setTimeout\(rest, STILL\);/);
  assert.match(RULES.find(({ of }) => of === "@media print")?.says ?? "", /\[data-rise\] \{[^}]*opacity: 1 !important;/);
});

test("the page the server sends is the one every movement ends on", () => {
  for (const lang of LANGUAGES) {
    const page = PAGE[lang];
    // No piece is at its start, on its way, or waiting to be scrolled to.
    assert.doesNotMatch(page, /data-(?:live|film|down|again|more|played|yet)=|data-rise="[^"]|opacity:|aria-live="off"/);
    assert.ok(orderOf(page).includes(say(lang, "order.after").replace("{seconds}", String(ORDER.releasedAfter))));
    const marks = (markup: string) => [...markup.matchAll(/data-kind="(\w+)"/g)].map(([, kind]) => kind);
    assert.deepEqual(marks(orderOf(page)), ["done", "refused", "done"]);
    // The words of a lane come first, and then its picture: refused once and never again, or refused until it is taken.
    const [once, waybill] = page.split('<div class="lane"').slice(1).map((lane) => marks(lane.slice(0, lane.indexOf("</figure>") >>> 0)));
    assert.deepEqual(once, ["done", "none", "refused"]);
    assert.deepEqual(waybill, ["done", "done", "refused", "refused", "refused", "done"]);
    // Pictures say nothing to whoever does not see them, and every button has a name.
    assert.doesNotMatch(page, /<svg(?![^>]*aria-hidden="true")/);
    assert.doesNotMatch(page, /<svg[^>]*>(?:(?!<\/svg>).)*<text/s);
    for (const box of ["sky", "lane__play"]) for (const [tag] of page.matchAll(new RegExp(`<div class="${box}"[^>]*>`, "g"))) assert.match(tag, /aria-hidden="true"/);
    const buttons = [...page.matchAll(/<button\b[^>]*>(.*?)<\/button>/gs)].map(([, inside]) => textOf(inside as string));
    assert.deepEqual(buttons, [say(lang, "nav.menu"), "EN", "ID", ...["order.replay", "lanes.down", "lanes.back", "addresses.next"].map((key) => say(lang, key))]);
  }
});

test("the strip and the ruled paper cut nothing off: what has no room beside a state goes below it, and what has none on a line goes on to the next", () => {
  // The strip's widest row on a phone is the shop offline with its two refusals: 139.3 and 92.4 pixels, measured in Chrome at this size of letters.
  const phone = says("@media (max-width: 720px)", STYLES);
  const px = (name: string, rule: string) => Number(new RegExp(`(?:^|\\s)${name}: (?:\\d+px )?(\\d+)px;`).exec(rule)?.[1]);
  assert.equal(px("font-size", says(".tape b,\n  .tape__after", phone)), 27);
  const widest = 139.3 + px("gap", says(".tape li", STYLES)) + 92.4;
  // From the first pixel of a row to the right edge of the paper, on a screen of this width.
  const room = (width: number) => width - 2 * px("--gutter", says(":root", phone)) - px("--pad", says(".tape", phone)) - px("padding-left", says(".tape li", phone));
  const narrow = RULES.filter(({ says: css }) => /grid-template-columns: minmax\(0, 1fr\);/.test(says(".tape li", css))).map(({ of }) => Number(/^@media \(max-width: (\d+)px\)$/.exec(of)?.[1]));
  assert.equal(narrow.length, 1);
  assert.ok(widest <= room((narrow[0] as number) + 1), `${widest} in ${room((narrow[0] as number) + 1)}`);
  // Some browsers make the letters larger and leave the boxes. On a wider screen the words wrap then, and so does the address: the end of it is the order's own.
  assert.doesNotMatch(says(".tape b,\n.tape__after", STYLES), /nowrap/);
  assert.match(says(".address", STYLES), /white-space: normal;\s+overflow-wrap: anywhere;/);
  assert.match(says(".addresses li", STYLES), /\smin-height: var\(--row\);/);
  assert.doesNotMatch(says(".addresses li", STYLES), /\sheight:/);
});

test("the phone's menu closes for whoever goes on beside it, and Escape gives the focus back to its button", () => {
  const header = between(PARTS.get("landing.tsx") ?? "", "function Header(", "\n}\n");
  // Beside it is the page, and not nowhere: that is where Safari sends the focus at a press on one of the links.
  assert.match(header, /if \(place instanceof Node && !bar\.current\?\.contains\(place\)\) setOpen\(false\);/);
  assert.match(header, /<header\s+className="nav"\s+ref=\{bar\}/);
  assert.match(header, /onBlur=\{\(event\) => wentTo\(event\.relatedTarget\)\}/);
  // A press is listened for only while it is open.
  assert.match(header, /if \(!open\) return;\s+const press = \(event: PointerEvent\) => wentTo\(event\.target\);\s+document\.addEventListener\("pointerdown", press\);\s+return \(\) => document\.removeEventListener\("pointerdown", press\);\s+\}, \[open\]\);/);
  // Escape does nothing to a closed one. An open one takes its links along, and the focus must not go with them.
  assert.match(header, /if \(event\.key !== "Escape" \|\| !open\) return;\s+setOpen\(false\);\s+(?:\/\/.*\s+)?menu\.current\?\.focus\(\);/);
  assert.match(header, /<button className="nav__menu" type="button" ref=\{menu\} aria-expanded=\{open\}/);
});

test("the code sample is scrolled with the keyboard too, and the ring that shows where the focus is lies inside the box that would cut it off", () => {
  for (const lang of LANGUAGES) assert.deepEqual([...PAGE[lang].matchAll(/<(\w+) class="([^"]*)" tabindex="0"/g)].map(([, tag, name]) => `${tag} ${name}`), ["pre code mono"]);
  assert.match(says(".sample", STYLES), /overflow: clip;/);
  assert.match(says(".code:focus-visible", STYLES), /^\s*outline-offset: -\d+px;\s*$/);
});

test("with scripts off no button is drawn, for none could do anything, and no figure or fact goes with them", () => {
  const rule = "@media (scripting: none)";
  const gone = rulesOf(says(rule, STYLES)).find(({ says: css }) => /display: none;/.test(css))?.of.split(/,\s*/);
  /** What each of its selectors stands for on the page. */
  const parts = {
    ".nav__menu": /<button class="nav__menu".*?<\/button>/s,
    ".lang": /<div class="lang".*?<\/div>/s,
    ".tape__again": /<button class="tape__again.*?<\/button>/s,
    ".switch": /<span class="switch".*?<\/button><\/span>/s,
    ".addresses .btn": /(?<=<div class="addresses".*?)<button class="btn.*?<\/button>/s,
    ".addresses .btn + p": /(?<=<div class="addresses".*?<\/button>)<p>.*?<\/p>/s,
  };
  assert.deepEqual(gone, Object.keys(parts));
  for (const lang of LANGUAGES) {
    const words = ["nav.menu", null, "order.replay", "lanes.server lanes.down lanes.back", "addresses.next", "addresses.note"];
    assert.deepEqual(
      Object.values(parts).map((part) => textOf(part.exec(PAGE[lang])?.[0] ?? "")),
      words.map((keys) => (keys === null ? "EN ID" : keys.split(" ").map((key) => say(lang, key)).join(" "))),
    );
    assert.doesNotMatch(Object.values(parts).reduce((page, part) => page.replace(part, ""), PAGE[lang]), /<button\b/, lang);
  }
  // It has the last word over the rules that draw them on a phone. There the bar's links are not drawn either, but the page has them all below.
  assert.ok(STYLES.indexOf(rule) > STYLES.indexOf("@media (max-width: 720px)"));
  const [bar, below] = PAGE.en.split("</header>") as [string, string];
  const elsewhere = links(below).map(({ href }) => href);
  assert.deepEqual(links(bar).filter(({ href }) => !href.startsWith("#") && !elsewhere.includes(href)), []);
});

test("the drawings show the order's own figures: its number, and the fee as large as it is beside the payout", () => {
  for (const sign of invoiceLabel(ORDER.invoice)) assert.ok(PAGE.en.includes(`<path d="${STROKES[sign]}"`), sign);
  const side = (part: string) => Number(new RegExp(`class="${part}"[^>]*width="([\\d.]+)"`).exec(PAGE.en)?.[1]);
  assert.ok(Math.abs(side("glyph__fee") ** 2 / side("glyph__net") ** 2 - parseFloat(ORDER.payout.fee) / parseFloat(ORDER.payout.net)) < 1e-9);
});

test("each press gives the next order's own address, the one the SDK gives, and the page starts with the order it follows", () => {
  const numbers = [...Array.from({ length: 40 }, (_, index) => ORDER.invoice + index), 1_000_000, 2 ** 40];
  for (const number of numbers) assert.equal(addressOf(number), depositAddress(ORDER.vault, BigInt(number)));
  assert.equal(new Set(numbers.map(addressOf)).size, numbers.length);
  // One contract: the part drawn as its own is the same in all of them.
  const shared = /const CONTRACT = (\d+);/.exec(PARTS.get("addresses.tsx") ?? "")?.[1];
  assert.equal(new Set(numbers.map((number) => addressOf(number).slice(0, Number(shared)))).size, 1);
  for (const lang of LANGUAGES) {
    const paper = textOf(between(PAGE[lang], '<div class="addresses__paper"', "</div>"));
    assert.equal(paper, `${invoiceLabel(ORDER.invoice)} ${ORDER_ADDRESS}`);
  }
});

test("the page's text is short, and reads clean to a program: no loose digits, no word run into the next", () => {
  for (const lang of LANGUAGES) {
    const text = textOf(PAGE[lang]);
    // The odometer that used to be here left hundreds of single digits in the text.
    assert.doesNotMatch(text, /(?:(?<![\d.])\d(?![\d.])\s+){3,}/, lang);
    assert.ok(text.includes("2^64"), "the figure reads as a power, not as 264");
    assert.ok(wordsOf(text).length <= 600, `${lang}: ${wordsOf(text).length} words`);
    // A capital straight after a small letter: two labels that lost the space between them.
    const joined = CALLS.reduce((rest, call) => rest.replaceAll(call, ""), text).match(/\p{Ll}\p{Lu}\p{Ll}+/gu) ?? [];
    assert.deepEqual(joined.filter((word) => !["tHub"].includes(word)), [], lang);
  }
});

test("in the illustration a notice is refused while the shop's server is down, waits twice as long each time, and is taken once", () => {
  const paid: Notice = { refused: 0, at: "payment" };
  /** The steps of a notice whose shop comes back after so many refusals. */
  const play = (refusals: number, steps: number) => {
    const seen = [paid];
    for (let step = 0; step < steps; step++) {
      const last = seen.at(-1) as Notice;
      seen.push(nextOf(last, last.refused < refusals));
    }
    return seen;
  };
  // Down for good: turned away again and again, never taken, and never given up.
  const down = play(Infinity, 60);
  assert.ok(down.every(({ at }) => at !== "taken"));
  assert.ok((down.at(-1)?.refused ?? 0) >= 19);
  // The first wait is twice as long after the second refusal, and so on up to the last there is room for.
  const waits = Array.from({ length: TRIES + 2 }, (_, refused) => waitBefore(refused));
  assert.deepEqual(waits, [1, 1, 2, 4, 4, 4]);
  // Back again: the next one is taken, and nothing follows it.
  for (const refusals of [0, 1, TRIES - 1, TRIES + 3]) {
    const seen = play(refusals, 60);
    assert.deepEqual(seen.at(-1), { refused: refusals, at: "taken" });
    assert.equal(seen.filter((notice, index) => notice.at === "door" && seen[index + 1]?.at === "taken").length, 1);
  }
  assert.deepEqual(play(TRIES - 1, 60).at(-1), TAKEN);
  // The service's own waits double as well.
  assert.match(read("packages/reconciler/src/delivery.ts"), /After a failed delivery the wait doubles each time/);
});

test("the illustration says that it is one, and sets a webhook sent once beside Waybill", () => {
  for (const lang of LANGUAGES) {
    const figure = between(PAGE[lang], '<figure class="lanes"', "</figure>");
    assert.ok(textOf(figure).startsWith(say(lang, "lanes.tag")), lang);
    const ends = figure.split('<div class="lane"').slice(1).map((lane) => [textOf(between(lane, "<h3>", "</h3>")), textOf(lane.slice(lane.lastIndexOf("<li")))]);
    assert.deepEqual(ends, [
      [say(lang, "lanes.once"), say(lang, "lanes.never")],
      ["Waybill", say(lang, "lanes.ships")],
    ]);
  }
});

test("a press on the illustration's switch is read out once, each checkout by its name, and nothing else of the picture is", () => {
  for (const lang of LANGUAGES) {
    // One line of the figure is read out by itself, and on the page the server sends it is empty.
    const figure = between(PAGE[lang], '<figure class="lanes"', "</figure>");
    assert.deepEqual(figure.match(/<\w+[^>]*\b(?:aria-live|role="(?:status|alert|log)")[^>]*>.*?<\/\w+>/gs), ['<p class="sr" role="status"></p>'], lang);
  }
  const lanes = PARTS.get("lanes.tsx") ?? "";
  // It speaks after a press, never of the play the picture gives by itself, and of an order that ships only once it has.
  assert.match(lanes, /const press = \(closes: boolean\) => \{\s+setPlayed\(true\);\s+setPressed\(true\);/);
  assert.equal(lanes.match(/setPressed\(/g)?.length, 1);
  assert.match(lanes, /const known = pressed && \(down \|\| notice\.at === "taken"\);/);
  assert.ok(lanes.includes('setSaid(known ? `${t("lanes.once")}: ${t(onceEnds)}. ${t("lanes.again")}: ${t(againEnds)}.` : "");\n  }, [known, onceEnds, againEnds]);'));
  // The words are not put into the other language where they stand: that would be read out as news.
  assert.match(lanes, /useEffect\(\(\) => setSaid\(""\), \[lang\]\);/);
});

test("the three checks are what they are called: a live order, a published proof, and a replay under the lab's own label", () => {
  // The lab opens on the recorded testnet payment, and the card carries the label the lab gives it.
  const shelf = shelfOf({ recorded: loadTrace(json("web/lib/recovery-testnet.json")), fixture: loadTrace(json("web/lib/recovery-trace.json")) });
  assert.equal(shelf.replays[0]?.source, "recorded-testnet");
  for (const lang of LANGUAGES) {
    assert.equal(say(lang, "check.2.tag"), `${STRINGS[lang]["lab.src.recorded"]} · ${STRINGS[lang]["lab.src.merchantOutage"]}`);
    const ways = links(between(PAGE[lang], '<ul class="ways"', "</ul>"));
    assert.deepEqual(ways.map(({ href }) => href), [PLACES.outage, HOME.proof, "/recovery/"]);
    // The proof is read again each time, and not always from testnet: the RPC keeps a payment's events for about a week.
    const [tag, said] = [say(lang, "check.1.tag"), say(lang, "check.1.d")];
    assert.doesNotMatch(`${tag} ${said}`, /read from (?:testnet|the ledger)|dibaca dari (?:testnet|ledger)/i);
    const sources = lang === "en" ? ["RPC for about seven days", "the service’s recording", "Horizon is a second source"] : ["RPC testnet selama sekitar tujuh hari", "rekaman layanan", "Horizon sebagai sumber kedua"];
    for (const source of sources) assert.ok(said.includes(source), `${lang}: ${source}`);
    // The honest labels: testnet, not audited, what is simulated, and whose idea the address was.
    const text = textOf(PAGE[lang]);
    for (const key of ["foot.status", "limits.3.a", "check.2.tag", "new.p"]) assert.ok(text.includes(say(lang, key)), `${lang}: ${key}`);
    assert.doesNotMatch(text, /exactly once|tepat satu kali|\bfirst\b|pertama di|guarantee|dijamin/i);
  }
  // The proof is a shipped order's, and one the site carries.
  const id = new URL(HOME.proof, SITE_URL).searchParams.get("id");
  assert.equal(PROOFS.proofs.find((proof) => proof.id === id)?.merchant?.entitlements, 1);
  assert.ok(existsSync("scripts/demo.ts") && (json("package.json") as { scripts: Record<string, string> }).scripts.demo !== undefined);
});

test("every link leads somewhere that is there", () => {
  const pages = new Set(["/", ...readdirSync("web/app/(app)", { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => `/${entry.name}/`)]);
  for (const lang of LANGUAGES) {
    for (const { href, text } of links(PAGE[lang])) {
      assert.ok(text.length > 0, `${href} has no name`);
      if (href.startsWith("#")) assert.ok(PAGE[lang].includes(`id="${href.slice(1)}"`), href);
      else if (href.startsWith("/")) assert.ok(pages.has(new URL(href, SITE_URL).pathname), href);
      else if (href.startsWith(`${REPO}/`)) assert.ok(existsSync(href.slice(REPO.length).replace(/^\/(?:tree|blob)\/main\//, "")), href);
      else assert.ok([REPO, PLACES.hackathon, explorerTx(ORDER.payment.tx), explorerTx(ORDER.payout.tx)].includes(href), href);
    }
  }
  // The section the playground link names is in the guide.
  for (const lang of LANGUAGES) assert.ok(GUIDE[lang].sections.some((section) => `/docs/#${section.id}` === PLACES.playground), lang);
});

test("both languages have every key, and the page shows all of them", () => {
  assert.deepEqual(Object.keys(SITE_STRINGS.id), Object.keys(SITE_STRINGS.en));
  // Only the switch turned to "down" says this one, and only a video this other; the first two are for the tab.
  const elsewhere = ["lanes.wait", "hero.video", "meta.title", "meta.description"];
  const order = { seconds: ORDER.releasedAfter, hash: `${ORDER.payout.tx.slice(0, 8)}…`, address: shorten(ORDER_ADDRESS), amount: ORDER.payment.amount, net: ORDER.payout.net, fee: ORDER.payout.fee };
  for (const lang of LANGUAGES) {
    for (const key of Object.keys(SITE_STRINGS[lang])) {
      assert.ok(say(lang, key).trim().length > 0, `${lang}: ${key}`);
      const said = translate(SITE_STRINGS, lang, key, order);
      if (!elsewhere.includes(key)) assert.ok(PAGE[lang].includes(said), `${lang}: ${key} is on no part of the page`);
    }
  }
});

test("the steps' records and the sample's comments are in the page's language, and the names and figures in them are the same in both", () => {
  const recorded = (lang: Language) => [...PAGE[lang].matchAll(/<p class="steps__record mono">(.*?)<\/p>/gs)].map(([, lines]) => [...(lines as string).matchAll(/<span\b[^>]*>(.*?)<\/span>/g)].map(([, line]) => line));
  assert.deepEqual(recorded("en"), [
    ["issue_invoice", "→ #0003"],
    ["to WAI7…AANHLQ", "amount 10 XLM"],
    ["payout 9.95 XLM", "fee 0.05 XLM"],
    ["invoice.paid", "→ 503 503 204", "the shop’s log"],
  ]);
  assert.deepEqual(recorded("id"), [
    ["issue_invoice", "→ #0003"],
    ["ke WAI7…AANHLQ", "jumlah 10 XLM"],
    ["pencairan 9.95 XLM", "biaya 0.05 XLM"],
    ["invoice.paid", "→ 503 503 204", "dari log toko"],
  ]);
  const comments = (lang: Language) => [...PAGE[lang].matchAll(/<span class="code__note">(.*?)\n<\/span>/g)].map(([, comment]) => comment);
  assert.deepEqual(comments("en"), ["// Open an invoice", "// Check a webhook", "// Catch up from the ledger"]);
  assert.deepEqual(comments("id"), ["// Buka invoice", "// Periksa webhook", "// Baca yang terlewat dari ledger"]);
});

test("a shared link shows the page's own words and a picture of the right size", () => {
  const layout = read("web/app/(site)/layout.tsx");
  assert.match(layout, /metadataBase: new URL\(SITE_URL\)/);
  assert.match(layout, /openGraph: \{[^}]*title, description, images: \[image\] \}/);
  assert.match(layout, /twitter: \{ card: "summary_large_image", title, description, images: \[image\] \}/);
  // The title says what the first screen says, and both fit where they are shown.
  for (const lang of LANGUAGES) {
    assert.ok(say(lang, "meta.title").startsWith("Waybill: ") && say(lang, "meta.title").length <= 60, `${lang}: ${say(lang, "meta.title").length}`);
    assert.ok(say(lang, "meta.description").length <= 165, `${lang}: ${say(lang, "meta.description").length}`);
    assert.match(say(lang, "meta.description"), /testnet/);
  }
  const png = readFileSync("web/public/og.png");
  assert.equal(png.toString("latin1", 1, 4), "PNG");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
  for (const [file, magic] of [["favicon.ico", "00000100"], ["apple-touch-icon.png", "89504e47"], ["icon.svg", "3c737667"]] as const) {
    assert.ok(layout.includes(`"/${file}"`), file);
    assert.equal(readFileSync(`web/public/${file}`).toString("hex", 0, 4), magic, file);
  }
  // The picture is drawn from a page of its own. Its words are the first screen's, so a change there is a change to draw again.
  const drawn = textOf(between(clean(read("web/og/og.html")), "<main>", "</main>"));
  for (const key of ["hero.l1", "hero.l2", "hero.lede", "order.caption", "order.log", "order.paid", "order.down", "order.done"]) assert.ok(drawn.includes(say("en", key)), key);
  assert.ok(drawn.includes("503 503") && drawn.includes(`+${ORDER.releasedAfter} s`));
});

test("a link to the judge page promises what is behind it: an outage simulated around a recorded payment, never a recorded outage", () => {
  const promised = /description:\s*"([^"]+)"/.exec(read("web/app/(app)/judge/page.tsx"))?.[1] ?? "";
  assert.match(promised, /simulated outage around a recorded testnet payment/);
  assert.doesNotMatch(promised, /recorded outage/);
  // In the lab's own words the payment is the recorded part, and the outage the simulated one.
  assert.deepEqual([STRINGS.en["lab.src.recorded"], STRINGS.en["lab.src.merchantOutage"]], ["Recorded testnet payment", "Simulated merchant outage"]);
});

test("the command that lists the shop's paid orders is said to read what it reads: the RPC, and this repository's recording for what that no longer serves", () => {
  // It takes the recording by itself when there is one of that vault, and of the demo shop's there is.
  assert.match(read("packages/reconciler/src/cli.ts"), /const file = values\.recording \?\? join\(HISTORY_DIR, `\$\{vaultId\}\.json`\);/);
  assert.ok(existsSync(`history/${ORDER.vault}.json`));
  for (const lang of LANGUAGES) {
    const label = STRINGS[lang]["judge.run.recover"] ?? "";
    const sources = lang === "en" ? ["no Waybill server", "RPC for the last seven days", "this repository's recording"] : ["tanpa server Waybill", "RPC testnet untuk tujuh hari terakhir", "rekaman di repositori ini"];
    for (const source of sources) assert.ok(label.includes(source), `${lang}: ${source}`);
    assert.doesNotMatch(label, /ledger alone|ledger saja/, lang);
  }
});

test("the code sample runs as it is shown: against the SDK's own address and webhook check, with the vault and the ledger played by the test", async () => {
  // The page puts a comment in its own language over each call, and nothing else between them.
  assert.equal(CALLS.length, 3);
  for (const lang of LANGUAGES) assert.equal(textOf(between(PAGE[lang], "<pre", "</pre>")), CALLS.map((call, number) => `// ${say(lang, `dev.call.${number}`)} ${call}`).join(" "), lang);
  const secret = "a secret the dashboard showed once";
  const event: PaidEvent = {
    id: "27461329318641664-0",
    type: "invoice.paid",
    vault: ORDER.vault,
    invoice: "3",
    asset: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    amount: "100000000",
    net: "99500000",
    fee: "500000",
    payout: "GAAX44XLGXNSTZQYT5EOGQD65ZVUV233JZUET4DRDJ5I3A5VSZA536SP",
    ledger: 6393841,
    tx: ORDER.payout.tx,
    paidAt: "2026-12-23T02:27:42Z",
  };
  const body = JSON.stringify(event);
  const chain = {};
  const asked: unknown[][] = [];
  const told: string[] = [];
  const names = {
    vault: { id: ORDER.vault, issueInvoice: async () => ({ invoiceId: 3n }) },
    checkoutKey: {},
    order: {},
    depositAddress,
    verifyWebhook,
    request: { headers: { "waybill-signature": signWebhook(secret, Math.floor(Date.now() / 1000), body) } },
    body,
    secret,
    chain,
    lastSeen: "27461329318641663-0",
    // The ledger's part is played here, in the shape `paidSince` gives it; the SDK's own tests read a vault with the real one.
    paidSince: async (...given: unknown[]): Promise<Pick<Awaited<ReturnType<typeof paidSince>>, "events" | "checkpoint">> => {
      asked.push(given);
      return { events: [event], checkpoint: event.id };
    },
    shipOnce: async ({ id }: PaidEvent) => {
      told.push(id);
    },
  };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...parts: string[]) => (...values: unknown[]) => Promise<unknown>;
  const payTo = await new AsyncFunction(...Object.keys(names), `${SAMPLE}\nreturn payTo;`)(...Object.values(names));
  assert.equal(payTo, ORDER_ADDRESS);
  assert.deepEqual(asked, [[chain, ORDER.vault, "27461329318641663-0"]]);
  // The webhook was believed, and the ledger said the same again under the same id: that is what lets a shop ship once.
  assert.deepEqual(told, [event.id, event.id]);
  // What the test plays is the SDK's too, under the names and with the arguments the sample gives.
  assert.deepEqual([verifyWebhook.length, paidSince.length, Vault.prototype.issueInvoice.length], [3, 3, 2]);
});
