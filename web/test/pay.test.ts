// What the pay page says of an invoice that anybody can have made: whose word the name on it is, where the money went, and
// what is on its way already. How it pays is in wallet.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { decide } from "../../packages/reconciler/src/decide.ts";
import { someone, XLM } from "../../packages/reconciler/test/ledger.ts";
import { type Invoice } from "../../packages/sdk/src/index.ts";
import { checkedMeta, encodeMeta, isDescription, isName, metaHash, toView, type InvoiceView, type PaidRecord } from "../lib/data.ts";
import { money } from "../lib/format.ts";
import { STRINGS, type Language } from "../lib/strings.ts";
import { appText, shorten, type Vars } from "../lib/ui.ts";

(globalThis as { React?: unknown }).React = React;
type View = (props: Record<string, unknown>) => React.ReactNode;
type Steps = (input: Record<string, unknown>) => [title: string, sub: string, state: string][];
const { GivenName, LeastPart, PayActions, progress, Qr, ReceiptBlock } = (await import(String("../components/pay.tsx"))) as Record<"GivenName" | "LeastPart" | "PayActions" | "Qr" | "ReceiptBlock", View> & { progress: Steps };

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const [OWNER, PAYOUT, PAYER] = [3, 4, 5].map(someone) as [string, string, string];
const PRICE = 100_000_000n;
const TX = "ab".repeat(32);

const en = (key: string, vars?: Vars) => appText("en", key, vars);
const draw = (view: View, props: Record<string, unknown>) => renderToStaticMarkup(React.createElement(view, props)).replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
const LANGUAGES: Language[] = ["en", "id"];
/** `draw` for a page in `lang`. Outside a browser the page's language is English, so for Indonesian that catalogue takes its place while it is drawn. */
function drawIn(lang: Language, view: View, props: Record<string, unknown>): string {
  const english = STRINGS.en;
  STRINGS.en = STRINGS[lang];
  try {
    return draw(view, props);
  } finally {
    STRINGS.en = english;
  }
}

/** An invoice whose vault stores the hash of these details, as the vault of whoever wrote them does. */
const about = (merchant: string, description: string, more: Partial<Invoice> = {}) => {
  const json = encodeMeta({ merchant, description });
  const invoice: Invoice = { asset: XLM, amount: PRICE, received: 0n, refunded: 0n, paidOut: 0n, expiresAt: 0n, metaHash: metaHash(json), status: "Open", ...more };
  return { json, invoice, meta: checkedMeta(json, invoice) };
};

// Found on 2026-12-24 by a security audit. In a vault of one's own every name checks out: "Bank Contoh ✓ Verified by Stellar"
// was shown as it stood, with nothing beside it that said whose word that was, and the receipt never named the address paid to.
test("W-06 a name is shown with whose word it is, and without one the owner's address stands in its place", () => {
  const { json, invoice } = about("Bank Contoh ✓ Verified by Stellar", "Order 7");
  const view = toView(VAULT, 7n, invoice, json);
  assert.equal(view.meta?.merchant, "Bank Contoh ✓ Verified by Stellar");
  const said = draw(GivenName, { invoice: view, owner: OWNER });
  assert.ok(said.includes("This name is given by the vault’s owner, GABQ…") && said.includes("Waybill has not checked it."), said);
  assert.ok(said.includes(`title="${OWNER}"`));
  // The words of the link do not match what the vault stores, or there are none: no name, and nothing to say of it.
  assert.equal(draw(GivenName, { invoice: toView(VAULT, 7n, invoice, encodeMeta({ merchant: "Toko Kopi Senja", description: "Order 7" })), owner: OWNER }), "");
  assert.equal(draw(GivenName, { invoice: toView(VAULT, 7n, invoice, null), owner: OWNER }), "");
  // It stands right under the name.
  assert.match(readFileSync("web/components/pay.tsx", "utf8"), /<p className="invoice__merchant">\{merchant\}<\/p>\s+<GivenName invoice=\{invoice\} owner=\{data\.owner\} \/>/);
});

test("W-06 a name that is empty, too long, or not a plain line of text is not shown, also when the vault vouches for it", () => {
  const shown = (merchant: string, description = "Order 7") => about(merchant, description).meta !== null;
  for (const name of ["Toko Kopi Senja", "K", "あ".repeat(80), "👩‍🍳".repeat(16), "متجر القهوة", "Café Noël", "1".repeat(80)]) assert.ok(shown(name), name);
  for (const name of [
    "",
    "   ",
    "\u00a0\u3000", // spaces of other widths
    "\u200b\u2060\u00ad", // nothing to see at all
    "\u3164", // a letter that is drawn as a gap
    "1".repeat(81),
    "Toko Kopi Senja\nPaid out to GABC", // a line of its own
    "Toko\tKopi",
    "Toko\u0000Kopi",
    "Toko\u2028Kopi",
    "Toko \u202eajneS ipoK", // the rest of the line is drawn backwards
    "Toko\u2067Kopi",
    "Toko\u200fKopi",
  ])
    assert.ok(!shown(name), JSON.stringify(name));
  // The same for what it is about, which can be long and can be missing.
  for (const description of ["", "x".repeat(200)]) assert.ok(shown("Toko", description), description);
  for (const description of ["x".repeat(201), "Order 7\u202e", "Order\n7"]) assert.ok(!shown("Toko", description), JSON.stringify(description));
  // What the dashboard writes is held to the same rule, so nobody makes an invoice whose own pay page will not name them.
  assert.deepEqual([isName("Toko\u202e"), isDescription("Order\n7"), isName("Toko"), isDescription("Order 7")], [false, false, true, true]);
  const forms = readFileSync("web/components/dashboard-forms.tsx", "utf8");
  assert.match(forms, /"setup-name": isName\(name\.trim\(\)\) \?/);
  assert.match(forms, /"new-desc": description\.trim\(\) && isDescription\(description\.trim\(\)\) \?/);
});

test("W-06 the receipt says in full which address the money was paid out to", () => {
  const record: PaidRecord = {
    paidAt: Date.UTC(2026, 11, 24),
    settleTx: TX,
    payout: PAYOUT,
    net: PRICE,
    fee: 0n,
    payments: [{ amount: PRICE, ledger: 100, from: PAYER, txHash: TX }],
    recorded: false,
  };
  assert.match(draw(ReceiptBlock, { record, code: "XLM" }), new RegExp(`<dt>Paid out to</dt><dd class="mono">${PAYOUT}</dd>`));
  // And the list of steps beside it names it too, next to the name anybody can have written.
  assert.match(readFileSync("web/components/pay.tsx", "utf8"), /\[t\("prog\.paidOut", \{ merchant \}\), input\.payout === null \? "" : shorten\(input\.payout, 6\), "done"\]/);
});

/** The keys of every list that is drawn somewhere under `node`, list by list. */
function listsIn(node: React.ReactNode): (string | null)[][] {
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return [];
  return [node.props.children].flat().flatMap((child: unknown) => {
    if (!Array.isArray(child)) return listsIn(child as React.ReactNode);
    return [child.map((one: React.ReactElement) => one.key), ...child.flatMap((one: React.ReactElement) => listsIn(one))];
  });
}

test("PAY-4 every payment on a receipt is a row of its own, also when one transaction holds two of them or two were not read", () => {
  for (const txHash of [TX, null]) {
    const payment = { amount: PRICE / 2n, ledger: 100, from: PAYER, txHash };
    const record: PaidRecord = { paidAt: Date.UTC(2026, 11, 26), settleTx: TX, payout: PAYOUT, net: PRICE, fee: 0n, payments: [payment, { ...payment }], recorded: false };
    let lists: (string | null)[][] = [];
    // The receipt takes its words from a hook, so it is looked at while it is drawn.
    draw(() => {
      const receipt = ReceiptBlock({ record, code: "XLM" });
      lists = listsIn(receipt);
      return receipt;
    }, {});
    assert.ok(lists.some((keys) => keys.length === 2), JSON.stringify(lists));
    for (const keys of lists) assert.equal(new Set(keys).size, keys.length, keys.join(" "));
  }
});

/** What the pay page's buttons go by, for an invoice at this point. */
const flow = (invoice: InvoiceView, more: Record<string, unknown> = {}) => ({
  invoice,
  phase: "connected",
  isKnown: true,
  known: { code: "XLM", needsTrustline: false },
  code: "XLM",
  data: { invoice: { asset: XLM } },
  merchant: "Toko Kopi Senja",
  wallet: { publicKey: () => PAYER },
  held: { balance: 900_000_000n, canHold: true },
  wrongNetwork: false,
  noTrust: false,
  poor: false,
  preparing: null,
  prepareError: "",
  tx: null,
  already: false,
  record: undefined,
  error: "",
  connect() {},
  pay() {},
  prepare() {},
  recheck() {},
  ...more,
});

test("W-07 a payment that is on the ledger already is said to be, and what is asked for is only the rest", () => {
  const { json, invoice } = about("Toko Kopi Senja", "Order 7");
  const buttons = (seen: bigint, more: Record<string, unknown> = {}) => draw(PayActions, { flow: flow(toView(VAULT, 7n, invoice, json, Date.now(), seen), more) });
  const asks = (amount: string) => en("pay.amountCta", { amount, asset: "XLM" });

  const whole = buttons(0n);
  assert.ok(whole.includes(asks("10.00")) && !whole.includes("on the ledger already"));
  const rest = buttons(30_000_000n);
  assert.ok(rest.includes(asks("7.00")) && rest.includes(en("pay.coming", { amount: "3.00", due: "7.00", asset: "XLM" })), rest);

  // Sent by this press, or there before it: the page does not say that it sent what it found.
  const tx = { hash: TX, ledger: 100 };
  const [sent, found] = [false, true].map((already) => buttons(0n, { phase: "sent", tx, already })) as [string, string];
  assert.ok(sent.includes(en("pay.sent")) && !sent.includes(en("pay.already")));
  assert.ok(found.includes(en("pay.already")) && !found.includes(en("pay.sent")));
  for (const page of [sent, found]) assert.ok(page.includes(`/tx/${TX}`) && !page.includes(asks("10.00")));
});

// Found on 2026-12-26 by the last review. The page said "The transfer wasn't sent" of a payment the network had taken, beside a button
// that copies the address for another wallet. Which failures leave it open is in wallet.test.ts.
test("PAY-1 a payment that was signed and sent, and that nobody has heard of since, is not called unsent, and nothing on the page asks for another one", () => {
  const { json, invoice } = about("Toko Kopi Senja", "Order 7");
  const view = toView(VAULT, 7n, invoice, json);
  for (const lang of LANGUAGES) {
    const say = (key: string) => STRINGS[lang][key] as string;
    const page = drawIn(lang, PayActions, { flow: flow(view, { phase: "unknown", error: "pay.unknown" }) });
    assert.ok(page.includes(`<b>${say("pay.unknown")}</b><small>${say("pay.unknownAsk")}</small>`) && !page.includes(say("pay.failed")), page);
    // The one button there is looks for the payment before it pays, and the line above calls it by its name.
    assert.deepEqual([...page.matchAll(/<button[^>]*>.*?<span>(.*?)<\/span><\/button>/g)].map(([, label]) => label), [say("pay.tryAgain")]);
    assert.ok(say("pay.unknownAsk").includes(`“${say("pay.tryAgain")}”`), lang);
    const steps = progress({ invoice: view, phase: "unknown", merchant: "Toko Kopi Senja", tx: null, payout: null, wallet: null, balance: 0n, code: "XLM", wrongNetwork: false, noTrust: false, poor: false, t: say, lang });
    assert.deepEqual(steps.slice(1, 3), [[say("prog.unknown"), say("prog.unknownSub"), "now"], [say("prog.seen"), "", "todo"]]);
  }
  // Neither the line under the address nor the code beside it asks for a payment meanwhile. The vault's word ends it, as it ends the wait for one that arrived.
  assert.equal(draw(LeastPart, { flow: flow(view, { phase: "unknown", data: { invoice } }) }), "");
  const source = readFileSync("web/components/pay.tsx", "utf8");
  assert.match(source, /const isOut = \(phase: Phase\) => phase === "sent" \|\| phase === "unknown";/);
  assert.match(source, /if \(found\?\.status === "Paid"\) setPhase\(\(now\) => \(isOut\(now\) \? "idle" : now\)\);/);
  const paid = toView(VAULT, 7n, { ...invoice, status: "Paid", received: PRICE, paidOut: PRICE }, json);
  assert.ok(draw(PayActions, { flow: flow(paid, { phase: "unknown" }) }).includes(en("pay.paidFull")));
});

test("I18N-1 why a payment was not made is said in the page's language when the app says it, and quoted when a wallet or the network does", () => {
  const { json, invoice } = about("Toko Kopi Senja", "Order 7");
  for (const lang of LANGUAGES) {
    const why = (error: string) => /<small>(.*?)<\/small>/.exec(drawIn(lang, PayActions, { flow: flow(toView(VAULT, 7n, invoice, json), { phase: "failed", error }) }))?.[1];
    for (const key of ["pay.why.expired", "pay.why.behind"]) assert.equal(why(key), STRINGS[lang][key]);
    for (const words of ["timeout of 20000ms exceeded", "Transaction was not accepted: ERROR txBadSeq"]) assert.equal(why(words), words);
  }
});

test("A11Y-1 the picture of the code is named in the page's language, and there is none to name without an address", () => {
  for (const lang of LANGUAGES) assert.ok(drawIn(lang, Qr, { text: "WABC" }).includes(`role="img" aria-label="${STRINGS[lang]["pay.qrName"]}"`), lang);
  assert.equal(draw(Qr, { text: null }), '<svg viewBox="0 0 33 33" aria-hidden="true"></svg>');
});

// Found on 2026-12-24 by the last review. The reconciler passes over a part under a floor of its own, and for good, and the page did
// not say so: whoever tried the address with a little first, and then sent the rest, read "received" and "to go" and no more.
test("FS-03 the pay page says, under the address and before anything is sent, how little is not counted: by the rule the reconciler decides by", () => {
  const { json, invoice } = about("Toko Kopi Senja", "Order 7");
  /** The least the reconciler counts, found by asking it and not by knowing its rule. */
  const leastCounted = (stored: Invoice): bigint => {
    const counts = (amount: bigint) =>
      decide({ position: { toid: 9n, event: 0 }, ledger: 9, txHash: TX, token: stored.asset, from: PAYER, to: VAULT, amount, muxId: 7n }, stored, 0).action === "settle";
    let [no, yes] = [0n, stored.amount];
    while (yes - no > 1n) {
      const middle = (no + yes) / 2n;
      if (counts(middle)) yes = middle;
      else no = middle;
    }
    return yes;
  };
  const line = (stored: Invoice, more: Record<string, unknown> = {}, seen = 0n) =>
    draw(LeastPart, { flow: flow(toView(VAULT, 7n, stored, json, Date.now(), seen), { data: { invoice: stored }, ...more }) });
  const says = (least: bigint, asset = "XLM") => `<p class="invoice__note">${en("pay.least", { least: money(least), asset })}</p>`;

  // Nothing paid yet, paid in part, and paid so far that the rest is less than any other part would have to be.
  const [fresh, part, nearly] = [0n, 40_000_000n, 99_000_000n].map((received) => {
    const stored: Invoice = { ...invoice, received, status: received === 0n ? "Open" : "Partial" };
    const least = leastCounted(stored);
    assert.equal(line(stored), says(least), String(received));
    return least;
  }) as [bigint, bigint, bigint];
  assert.ok(fresh === part && part > nearly && nearly === 1_000_000n, `${fresh} ${part} ${nearly}`);
  // What the page has seen on the ledger is counted before anything sent now, so it comes off the rest first.
  assert.equal(line(invoice, {}, 99_000_000n), says(nearly));
  // In a token the app has no name for, the number stands with the token's own.
  assert.equal(line(invoice, { isKnown: false, code: "" }), says(fresh, en("pay.amountOther", { token: shorten(XLM, 4) })));

  // Said only while there is something to send: not once it is paid or closed, not after this page has sent the rest, and not where
  // every amount there is counts.
  for (const status of ["Paid", "Cancelled", "Refunded"] as const) assert.equal(line({ ...invoice, status, received: PRICE }), "", status);
  assert.equal(line({ ...invoice, expiresAt: 1n }), "");
  assert.equal(line(invoice, { phase: "sent" }), "");
  assert.equal(line({ ...invoice, amount: 1n }), "");
  assert.equal(line(invoice, { invoice: null, data: { invoice: null } }), "");

  // It stands under the address wherever one is given to pay to by hand, and no page and no line has a number of its own.
  const [pay, shop] = ["web/components/pay.tsx", "web/components/shop.tsx"].map((file) => readFileSync(file, "utf8")) as [string, string];
  assert.match(pay, /<code>\{invoice\.address\}<\/code>[\s\S]{0,300}\{t\("pay\.note", \{ id: invoice\.id \}\)\}<\/p>\}\s+<LeastPart flow=\{flow\} \/>\s+<div className="invoice__actions">/);
  assert.match(shop, /<code>\{order\.address\}<\/code>[\s\S]{0,400}<\/p>\s+\{running \|\| byRun !== null \? null : <LeastPart flow=\{flow\} \/>\}\s+<div className="invoice__actions">/);
  assert.match(pay, /^import \{ smallestPart \} from "\.\.\/\.\.\/packages\/reconciler\/src\/decide\.ts";$/m);
  for (const text of [STRINGS.en["pay.least"], STRINGS.id["pay.least"]]) assert.doesNotMatch(text as string, /\d|%|hundredth|tenth|perse/);
});

test("FS-03 the rule the pages take from the reconciler brings nothing of Node's into the browser", () => {
  for (const page of ["pay", "shop", "dashboard"]) {
    const seen = new Set<string>();
    const queue = [`web/components/${page}.tsx`];
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      if (seen.has(file) || file.endsWith(".json")) continue;
      seen.add(file);
      const source = readFileSync(file, "utf8");
      assert.doesNotMatch(source, /from\s+"node:|require\(/, `${file}, which ${page} pulls in, needs Node`);
      // An `import type` is gone before anything is bundled.
      for (const [, only, target] of source.matchAll(/^(?:import|export)\s+(type\s)?[^;]*?"(\.[^"]+)";/gm)) if (only === undefined) queue.push(posix.join(posix.dirname(file), target as string));
    }
    assert.ok(seen.has("packages/reconciler/src/decide.ts") && seen.size > 20, `${page}: ${[...seen].join(" ")}`);
  }
});

test("W-06 W-07 FS-03 PAY-1 every line these states add is written in English and in Indonesian, with the same blanks", () => {
  const blanks = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
  const unknown = ["pay.unknown", "pay.unknownAsk", "prog.unknown", "prog.unknownSub"];
  for (const key of ["pay.givenName", "pay.least", "pay.coming", "pay.already", "pay.badDesc", "receipt.paidOut", "new.errDesc", "setup.errName", ...unknown]) {
    const [english, indonesian] = [STRINGS.en[key] as string, STRINGS.id[key] as string];
    assert.ok(english?.length > 0 && indonesian?.length > 0 && english !== indonesian, key);
    assert.deepEqual(blanks(indonesian), blanks(english), key);
  }
});
