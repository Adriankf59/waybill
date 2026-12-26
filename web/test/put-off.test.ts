// What the pages say while the service leaves a payment alone because of what settling it costs (F-2): the dashboard to the
// merchant, the pay page and the shop's order page to whoever has paid. Found on 2026-12-24 by the last review: only the answer of
// `GET /api/vaults/<id>` and the service's log said it, while the order stood at "waiting" until its invoice expired.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { PutOffBy } from "../../packages/reconciler/src/costs.ts";
import { XLM } from "../../packages/reconciler/test/ledger.ts";
import type { Invoice } from "../../packages/sdk/src/index.ts";
import { vaultWatch, type PutOff } from "../lib/config.ts";
import { toView } from "../lib/data.ts";
import { STRINGS, type Language } from "../lib/strings.ts";
import { appText, type Vars } from "../lib/ui.ts";

(globalThis as { React?: unknown }).React = React;
type View = (props: Record<string, unknown>) => React.ReactNode;
const { PutOffBanner } = (await import(String("../components/dashboard.tsx"))) as { PutOffBanner: View };
const { PutOffNote } = (await import(String("../components/pay.tsx"))) as { PutOffNote: View };

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const LANGUAGES: Language[] = ["en", "id"];
/** Every reason the service has. One that is added there does not get past the type here. */
const REASONS = Object.keys({ price: true, day: true, failed: true } satisfies Record<PutOffBy, true>) as PutOffBy[];
const putOff = (by: PutOffBy, invoice = "7"): PutOff => ({ invoice, transfer: `${1060n << 32n}-1`, by, until: "2026-12-24T05:00:00.000Z" });
const WORDS = "invoice 7 waits: the network asks about 52 XLM in fees to settle it, and this service pays at most 50 XLM for one settlement (WAYBILL_MAX_SETTLE_FEE)";

const read = (path: string) => readFileSync(path, "utf8");
const say = (lang: Language, key: string, vars?: Vars) => appText(lang, key, vars);
/** A view as markup. Outside a browser the page's language is English, so for Indonesian that catalogue takes its place while it is drawn. */
function draw(view: View, props: Record<string, unknown>, lang: Language = "en"): string {
  const english = STRINGS.en;
  STRINGS.en = STRINGS[lang];
  try {
    return renderToStaticMarkup(React.createElement(view, props)).replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
  } finally {
    STRINGS.en = english;
  }
}

test("F-2 what the service says of a payment it has put off reaches the pages, and a service from before it said so is no trouble", async (t) => {
  const plain = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = plain;
  });
  const asked: string[] = [];
  let answer: unknown;
  globalThis.fetch = async (input) => {
    asked.push(String(input));
    return Response.json(answer);
  };
  answer = { watched: true, lastPassAt: null, lastError: WORDS, waiting: null, putOff: putOff("price") };
  assert.deepEqual(await vaultWatch(VAULT), { watched: true, waiting: null, putOff: putOff("price"), lastError: WORDS });
  answer = { watched: true, lastPassAt: 1, lastError: "GABC… has no trustline", waiting: { invoice: "3", code: 13 }, putOff: null };
  assert.deepEqual(await vaultWatch(VAULT), { watched: true, waiting: { invoice: "3", code: 13 }, putOff: null, lastError: "GABC… has no trustline" });
  for (const old of [{ watched: true, lastPassAt: 1 }, { watched: false }]) {
    answer = old;
    assert.deepEqual(await vaultWatch(VAULT), { watched: old.watched, waiting: null, putOff: null, lastError: null });
  }
  assert.deepEqual([...new Set(asked)], [`/api/vaults/${VAULT}`]);
});

test("F-2 the dashboard says which payment the service cannot settle yet and why, beside the banner for a payout that waits", () => {
  for (const lang of LANGUAGES)
    for (const by of REASONS) {
      const banner = draw(PutOffBanner, { putOff: putOff(by), words: WORDS, onShow() {} }, lang);
      assert.match(banner, /^<div class="msg msg--warn banner" role="status">/);
      for (const said of [say(lang, "putOff.title", { n: "#0007" }), say(lang, `putOff.${by}`), say(lang, "putOff.rest"), say(lang, "wait.show")]) assert.ok(banner.includes(said), `${lang} ${by}: ${said}`);
      for (const other of REASONS.filter((one) => one !== by)) assert.ok(!banner.includes(say(lang, `putOff.${other}`)), `${lang} ${by} also says ${other}`);
      // The service's own words have the numbers, for whoever runs it. They are English on either page, and marked as such.
      assert.ok(banner.includes(`<summary>${say(lang, "putOff.words")}</summary><span lang="en">${WORDS}</span>`), banner);
    }
  // An invoice the page has not read is named all the same. It has no row to show.
  const unread = draw(PutOffBanner, { putOff: putOff("day", "31000"), words: null, onShow: null });
  assert.ok(unread.includes("#31000") && !unread.includes("<button") && !unread.includes("<details"), unread);

  const page = read("web/components/dashboard.tsx");
  assert.match(page, /putOff = watch\?\.putOff \?\? null;\s+lastError = watch\?\.lastError \?\? null;/);
  assert.match(page, /<WaitingBanner[\s\S]{0,700}\)\}\s+\{data\.putOff === null \? null : \(\s+<PutOffBanner putOff=\{data\.putOff\} words=\{data\.lastError\}/);
});

test("F-2 whoever has paid is told that it arrived, why it is not confirmed yet, and not to send it again", () => {
  const stored: Invoice = { asset: XLM, amount: 100_000_000n, received: 0n, refunded: 0n, paidOut: 0n, expiresAt: 0n, metaHash: Buffer.alloc(32), status: "Open" };
  const note = (more: Record<string, unknown>, { seen = 0n, lang = "en" as Language, sent = false } = {}) =>
    draw(PutOffNote, { sent, flow: { invoice: toView(VAULT, 7n, stored, null, Date.now(), seen), phase: "connected", putOff: null, ...more } }, lang);

  for (const lang of LANGUAGES)
    for (const by of REASONS) {
      const said = note({ putOff: putOff(by) }, { lang });
      assert.equal(said, `<div class="msg msg--warn"><span><b>${say(lang, "pay.putOff")}</b><small>${say(lang, `pay.putOff.${by}`)} ${say(lang, "pay.putOff.rest")}</small></span></div>`);
    }
  // The service stopped at another invoice's payment: this one waits behind it, once there is one. By this page's button, by a run,
  // or by the last look at the ledger. With nothing sent, a payer is not told that something arrived.
  const other = { putOff: putOff("failed", "6") };
  const [told] = [note({ ...other, phase: "sent" })];
  assert.ok(told?.includes(say("en", "pay.putOff")));
  assert.deepEqual([note(other, { sent: true }), note(other, { seen: 30_000_000n })], [told, told]);
  assert.equal(note(other), "");
  assert.equal(note({ phase: "sent" }), "");
  assert.equal(note({ invoice: null, phase: "sent", putOff: putOff("price") }), "");

  // Both pages draw it, above what there is to press. The service is asked only while the invoice takes a payment.
  const [pay, shop] = [read("web/components/pay.tsx"), read("web/components/shop.tsx")];
  assert.match(pay, /<div className="invoice__actions">\s+<PutOffNote flow=\{flow\} \/>\s+<PayActions flow=\{flow\} \/>/);
  assert.match(shop, /<PutOffNote flow=\{flow\} sent=\{byRun !== null\} \/>\s+\{showRun \? \(/);
  assert.match(pay, /usePoll\(async \(\) => setPutOff\([^;]*vaultWatch\(vaultId\)[^;]*, PUT_OFF_POLL_MS, payable\);/);
  assert.match(pay, /putOff: payable \? putOff : null,/);
});

test("F-2 every line these states add is written in English and in Indonesian, with the same blanks", () => {
  const blanks = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
  const added = (lang: Language) => Object.keys(STRINGS[lang]).filter((key) => /^(pay\.)?putOff\b/.test(key)).sort();
  const wanted = ["putOff.title", "putOff.rest", "putOff.words", "pay.putOff", "pay.putOff.rest", ...REASONS.flatMap((by) => [`putOff.${by}`, `pay.putOff.${by}`])].sort();
  assert.deepEqual([added("en"), added("id")], [wanted, wanted]);
  for (const key of wanted) {
    const [english, indonesian] = [STRINGS.en[key] as string, STRINGS.id[key] as string];
    assert.notEqual(english, indonesian, key);
    assert.deepEqual(blanks(indonesian), blanks(english), key);
  }
  // A buyer is told about the payment, and not in the words of whoever runs the service.
  for (const lang of LANGUAGES) for (const key of wanted.filter((one) => one.startsWith("pay."))) assert.doesNotMatch(STRINGS[lang][key] as string, /settle|webhook|reconciler|vault/i, `${lang} ${key}`);
});
