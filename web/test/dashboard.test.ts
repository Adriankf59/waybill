// The dashboard and the pay page as someone meets them who brings nothing
// along: that what happened to an invoice is on the page without waiting for
// the slow scan of transfers, and never just goes on loading (D01, D02); that
// what is missing is said once and what is shown can be checked (D03); that the
// example is the demo shop's own vault (D04); and that both pages say what they
// are for when there is nothing to open (D05). After those, what the dashboard
// offers its owner to send away, and to whom (SC-03, SC-04).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Keypair, nativeToScVal, Networks, xdr } from "@stellar/stellar-sdk";

import { smallestPart } from "../../packages/reconciler/src/decide.ts";
import { follow } from "../../packages/reconciler/src/reconcile.ts";
import { MemoryVault, someone, XLM } from "../../packages/reconciler/test/ledger.ts";
import { parseDeployment } from "../../packages/release/src/deployment.ts";
import {
  CallRefused,
  ContractError,
  emptyRecording,
  parseEventId,
  parseRecording,
  PUBLISHED_WASM_HASH,
  recordedEvents,
  recordVault,
  type Invoice,
  type Recording,
  type RecordedEvent,
  type Vault,
} from "../../packages/sdk/src/index.ts";
import {
  encodeMeta,
  findStrays,
  firstRead,
  History,
  loadInvoices,
  matchingMeta,
  metaFromLink,
  metaHash,
  MOST_INVOICES,
  onlyPayer,
  toView,
  vaultPrefs,
  type Activity,
  type InvoiceView,
  type Payers,
  type Stray,
} from "../lib/data.ts";
import { money } from "../lib/format.ts";
import { loadProofs } from "../lib/proof.ts";
import { STRINGS, type Language } from "../lib/strings.ts";
import { appText, type Vars } from "../lib/ui.ts";

(globalThis as { React?: unknown }).React = React;
type View = (props: Record<string, unknown>) => React.ReactNode;
/** What the dialog that sends funds away says, starts with, and lets its owner choose between. */
interface Sending {
  title: string;
  hint: string;
  button: string;
  to: string;
  senders: { address: string; amount: string }[];
}
/** Funds outside invoices on their way out, and who sent them when only the recording says so. */
interface Outgoing {
  token: string;
  amount: bigint;
  to: string;
  recorded: string | null;
}
type Words = (key: string, vars?: Vars) => string;
const { ActivityList, DashboardPage, Detail, InvoiceTable, Outside, outgoingRequest, refundRequest, saysNoVault, sendBack, vaultCode } = (await import(String("../components/dashboard.tsx"))) as {
  ActivityList: View;
  DashboardPage: View;
  Detail: View;
  InvoiceTable: View;
  Outside: View;
  outgoingRequest: (t: Words, outgoing: Outgoing) => Sending;
  refundRequest: (t: Words, invoice: InvoiceView, payers: Payers) => Sending;
  saysNoVault: (error: unknown, fromLedger: number, behind: { current: number }) => boolean;
  sendBack: (stray: Stray) => Outgoing;
  vaultCode: (named: string, env?: string) => string;
};
const { NewInvoiceForm, SendForm, SetupForms } = (await import(String("../components/dashboard-forms.tsx"))) as { NewInvoiceForm: View; SendForm: View; SetupForms: View };
const { NoInvoice, PayPage } = (await import(String("../components/pay.tsx"))) as { NoInvoice: View; PayPage: View };
// The manifest is JSON, which only the web app's own type check loads: the module that reads it is imported by name.
const { EXAMPLE_INVOICE, SHOP_VAULT } = (await import(String("../lib/example.ts"))) as { EXAMPLE_INVOICE: string; SHOP_VAULT: string };

const en = (key: string) => STRINGS.en[key] as string;
const draw = (view: View, props: Record<string, unknown> = {}) => renderToStaticMarkup(React.createElement(view, props)).replaceAll("&#x27;", "'").replaceAll("&amp;", "&");

const recordingOf = (file: string): Recording => {
  const recording = parseRecording(JSON.parse(readFileSync(file, "utf8")));
  assert.ok(recording !== null);
  return recording;
};
/** The old example vault's events, and the demo shop's: what testnet's RPC served of each. */
const EXAMPLE = recordingOf("history/CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF.json");
const SHOP = recordingOf("history/replay/CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5.json");

// --- D01, D02: what happened to an invoice ------------------------------------------------------

/**
 * A vault whose RPC serves the events of a recording, and counts what it is
 * asked for: the vault's own events, or the token transfers into it. Each kind
 * can be made to fail, or never to answer.
 */
function served(recording: Recording, behaviour: { own?: () => Promise<void>; transfers?: () => Promise<void> } = {}) {
  const asked = { own: 0, transfers: 0 };
  const last = Math.max(...recording.ranges.map(([, to]) => to));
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
    getHealth: async () => ({ oldestLedger: (recording.ranges[0]?.[0] as number) - 20, latestLedger: last }),
    getEvents: async ({ filters, startLedger, endLedger }: { filters: { contractIds?: string[] }[]; startLedger: number; endLedger: number }) => {
      const kind = filters[0]?.contractIds === undefined ? "transfers" : "own";
      asked[kind] += 1;
      await behaviour[kind]?.();
      return { events: recording[kind].filter((event) => event.ledger >= startLedger && event.ledger < endLedger).map(rpc), latestLedger: last };
    },
  };
  return { asked, vault: { id: recording.vault, chain: { server, networkPassphrase: recording.networkPassphrase } } as unknown as Vault };
}

test("D01 what happened to an invoice is known from the vault's own events alone: the scan of every token transfer is neither waited for nor asked for", async () => {
  // That scan takes testnet's RPC from fifteen seconds to minutes. Here it never ends.
  const { asked, vault } = served(EXAMPLE, { transfers: () => new Promise(() => undefined) });
  const history = new History(vault);
  assert.equal(await history.refreshEvents(), true);
  assert.deepEqual(history.of(1n).map((entry) => entry.type), ["created", "received", "paid"]);
  assert.deepEqual([asked.own > 0, asked.transfers], [true, 0]);
  // Who paid is the one thing it does not say yet, and it says that by leaving it out.
  assert.deepEqual([(history.of(1n)[1] as { from: string | null }).from, history.incoming()], [null, []]);
  assert.equal(await history.refreshEvents(), false, "nothing new the second time");

  // With the transfers read as well, the payer is there. Both together are what one call did before.
  const whole = served(EXAMPLE);
  const both = new History(whole.vault);
  assert.equal(await both.refresh(), true);
  assert.ok(whole.asked.transfers > 0 && both.incoming().length > 0);
  assert.match((both.of(1n)[1] as { from: string | null }).from ?? "", /^G[A-Z2-7]{55}$/);
  assert.deepEqual(both.of(1n).map((entry) => entry.type), history.of(1n).map((entry) => entry.type));
  assert.equal(await both.refresh(), false);
  // Asked for the transfers first, it still reads the vault's own events before them: they say from which ledger on to look.
  const alone = new History(served(EXAMPLE).vault);
  assert.equal(await alone.refreshTransfers(), true);
  assert.equal(alone.of(1n).length, 3);
});

test("D01 a scan that fails, or a recording that does not decode, takes nothing from what was read", async () => {
  let broken = true;
  const flaky = served(EXAMPLE, {
    transfers: async () => {
      if (broken) throw new Error("fetch failed");
    },
  });
  const history = new History(flaky.vault);
  await assert.rejects(history.refresh(), /fetch failed/);
  assert.equal(history.of(1n).length, 3, "the activity was thrown away with the transfers");
  broken = false;
  assert.equal(await history.refreshTransfers(), true);
  assert.match((history.of(1n)[1] as { from: string | null }).from ?? "", /^G/);

  // A recording whose events do not decode counts as none, once: it must not make every read after it fail.
  const spoiled = new History(served(EXAMPLE).vault);
  spoiled.useRecording({ ...EXAMPLE, own: EXAMPLE.own.map((event) => ({ ...event, value: "AAAA" })) });
  assert.equal(await spoiled.refresh(), true);
  assert.deepEqual([spoiled.of(1n).length, spoiled.recordedBefore], [3, null]);
});

test("D02 the activity list never just goes on loading: a late read, an invoice nobody serves events of, and a recording are each said in words", () => {
  const list = (activity: Activity[] | "reading" | "late", recordedBefore: number | null = null) => draw(ActivityList, { activity, asset: "USDC", recordedBefore });
  assert.ok(list("reading").includes(en("common.loading")));
  assert.ok(list("late").includes(en("dash.activityLate")) && !list("late").includes(en("common.loading")));
  assert.ok(list([]).includes(en("dash.activityNone")));
  const entries: Activity[] = [
    { type: "created", ledger: 10 },
    { type: "received", ledger: 20, amount: 20_000_000n, from: null },
    { type: "paid", ledger: 20, net: 19_900_000n, fee: 100_000n },
  ];
  const page = list(entries);
  // Newest first, amounts as amounts, and nothing about who paid while that is not known.
  assert.ok(page.indexOf("1.99 USDC released") < page.indexOf("2.00 USDC received") && page.indexOf("2.00 USDC received") < page.indexOf(en("dash.actCreated")));
  assert.ok(page.includes("fee 0.01") && !page.includes("from "));
  const payer = "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5";
  assert.ok(list([{ type: "received", ledger: 20, amount: 1n, from: payer }]).includes("from GCPK…"));
  // Entries from before the RPC's first ledger are the recording's, and the list says so; the others are not.
  assert.deepEqual([list(entries, 15), list(entries, 10), list(entries)].map((one) => one.includes(en("dash.activityRecorded"))), [true, false, false]);

  const source = readFileSync("web/components/dashboard.tsx", "utf8");
  // The page shows the list once the vault's own events are read, reads the transfers apart from that, and ends "loading" by a clock of its own.
  assert.match(source, /if \(await history\.refreshEvents\(\)\)[^;]*;\s+setEvents\("read"\);[\s\S]{0,120}void refreshTransfers\(\);/);
  assert.match(source, /activity=\{events === "read" \? \(history\?\.of\(selectedView\.id\) \?\? \[\]\) : events\}/);
  assert.match(source, /setTimeout\(\(\) => setEvents\(\(now\) => \(now === "reading" \? "late" : now\)\), ACTIVITY_LIMIT_MS\)/);
  // Funds outside invoices are worked out from the transfers, so they wait for those and nothing is called unexplained before.
  assert.match(source, /if \(history === null \|\| !transfersRead\) return \{ shown: \[\] as Stray\[\], other: new Map<string, bigint>\(\) \};/);
});

// --- D03: what an invoice is about --------------------------------------------------------------

const invoice = (json: string): Invoice => ({ asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA", amount: 20_000_000n, received: 20_000_000n, refunded: 0n, paidOut: 20_000_000n, expiresAt: 0n, metaHash: metaHash(json), status: "Paid" });

test("D03 a description comes from the shop's catalogue only when its hash is the one the vault stores", () => {
  const sold = ["Shipping icon set", "Parcel label template", "Paid stamp"].map((description) => encodeMeta({ merchant: "Waybill Demo Shop", description }));
  assert.equal(matchingMeta(invoice(sold[1] as string), sold), sold[1]);
  // Another shop's text, one letter of difference, a text that is no invoice's details at all, or no catalogue: nothing is claimed.
  assert.equal(matchingMeta(invoice(encodeMeta({ merchant: "Another Shop", description: "Shipping icon set" })), sold), null);
  assert.equal(matchingMeta(invoice(encodeMeta({ merchant: "Waybill Demo Shop", description: "Shipping icon sets" })), sold), null);
  assert.equal(matchingMeta(invoice("not json"), [...sold, "not json"]), null);
  assert.equal(matchingMeta(invoice(sold[0] as string), []), null);
});

test("D03 a missing description is a dash, and what the dash means is said once under the table", () => {
  const described = encodeMeta({ merchant: "Studio Laras", description: "Design retainer" });
  const view = (id: bigint, json: string | null): InvoiceView => toView(EXAMPLE.vault, id, invoice(described), json);
  const table = (all: InvoiceView[], more: Record<string, unknown> = {}) =>
    draw(InvoiceTable, { all, loading: false, filter: "all", query: "", selected: null, onFilter: () => undefined, onQuery: () => undefined, onSelect: () => undefined, onExport: () => undefined, fromCatalogue: false, ...more });
  const text = (markup: string) => markup.replace(/<[^>]+>/g, " ");
  const count = (markup: string, part: string) => markup.split(part).length - 1;

  const none = table([1n, 2n, 3n, 4n, 5n].map((id) => view(id, null)));
  assert.equal(count(none, 'class="desc is-missing"'), 5);
  // The sentence that stood in every row is in no row any more, and the note is there once.
  assert.equal(count(text(none), en("dash.noDesc")), 0);
  assert.equal(count(none, en("dash.noDescNote")), 1);
  // Every description at hand: no dash and no note. Some: the note, since there are dashes. None of them on screen: neither.
  const all = table([view(1n, described), view(2n, described)]);
  assert.ok(all.includes("Design retainer") && !all.includes("is-missing") && !all.includes(en("dash.noDescNote")) && !all.includes("table__note"));
  assert.ok(table([view(1n, described), view(2n, null)]).includes(en("dash.noDescNote")));
  assert.ok(!table([view(1n, described), view(2n, null)], { query: "retainer" }).includes("table__note"));
  // In the demo shop's vault the note says where the texts come from, and that each was checked.
  const shop = table([view(1n, described)], { fromCatalogue: true });
  assert.ok(shop.includes(en("dash.catalogueNote")) && /matches it/.test(en("dash.catalogueNote")));
  assert.ok(!table([], { fromCatalogue: true }).includes("table__note"));
});

// --- D04: the example ---------------------------------------------------------------------------

test("D04 the example vault is the demo shop's own, and the example invoice is the one its published proof is about, with details that hash to what the vault stores", () => {
  const shopVault = parseDeployment(JSON.parse(readFileSync("deployments/testnet.json", "utf8"))).contracts.find((contract) => contract.role === "demo-shop")?.id;
  assert.equal(SHOP_VAULT, shopVault);
  const link = new URL(EXAMPLE_INVOICE, "https://waybill.example");
  assert.deepEqual([link.pathname, link.searchParams.get("vault"), link.searchParams.get("id")], ["/pay/", shopVault, "1"]);
  const published = loadProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8")));
  assert.ok(published.ok && published.proofs.proofs.some((proof) => proof.vault === shopVault && proof.invoice === "1" && proof.merchant?.product === "icons"));
  // The pay page shows a link's details only when the vault stores their hash. It does: testnet's own event says so.
  assert.equal(SHOP.vault, shopVault);
  const created = recordedEvents(SHOP).own.find((event) => event.topics[0] === "invoice_created" && event.topics[1] === 1n);
  assert.deepEqual(Buffer.from((created?.data as { meta_hash: Uint8Array }).meta_hash).toString("hex"), metaHash(metaFromLink(link.searchParams.get("d")) as string).toString("hex"));

  // The empty dashboard offers it as a button, says what it is and that it takes no wallet.
  const setup = draw(SetupForms, { terms: "", canCreate: true, connected: false, missing: false, exampleHref: `/dashboard/?vault=${SHOP_VAULT}`, onCreate: () => undefined, onOpen: () => undefined });
  assert.ok(setup.includes(`<a class="btn btn--ghost" href="/dashboard/?vault=${shopVault}"><span>${en("setup.example")}</span>`));
  assert.match(en("setup.exampleFine"), /demo shop's own vault.*no wallet/);
  const source = readFileSync("web/components/dashboard.tsx", "utf8");
  // The vault the shop's own server names comes first, so a machine that runs its own shop opens that one.
  assert.match(source, /exampleHref=\{dashboardHref\(shop\?\.vault \?\? SHOP_VAULT\)\}/);
  assert.doesNotMatch(source, /EXAMPLE_VAULT/);
});

// --- D05: with nothing to open ------------------------------------------------------------------

test("D05 the pay page without an invoice says what it is for and leads to one; a broken link says what it lacks and leads nowhere else", () => {
  const bare = draw(NoInvoice, { lacks: null });
  assert.ok(bare.includes(`<h1>${en("pay.title")}</h1>`) && bare.includes(en("pay.none.lede")) && bare.includes(en("pay.none.here")));
  // Outside a build the link component leaves out the closing slash the built site serves the page at.
  assert.match(bare, /<a class="btn btn--blue" href="\/shop\/?">/);
  assert.ok(bare.includes(`<a class="btn btn--ghost" href="${EXAMPLE_INVOICE}">`));
  for (const [lacks, key] of [["vault", "pay.noVault"], ["invoice", "pay.noInvoice"]] as const) {
    const broken = draw(NoInvoice, { lacks });
    assert.ok(broken.includes(en(key)) && broken.includes(en("pay.missingAsk")), key);
    // Someone who has a bill to pay is not sent shopping.
    assert.ok(!broken.includes(en("pay.none.shop")) && !broken.includes(EXAMPLE_INVOICE), key);
  }
  // No empty cards: no code to scan, no list of steps for a payment that cannot be made.
  for (const lacks of [null, "vault", "invoice"]) assert.doesNotMatch(draw(NoInvoice, { lacks }), /class="card (qr|progress)|<svg viewBox="0 0 33 33"/);
  const source = readFileSync("web/components/pay.tsx", "utf8");
  assert.match(source, /if \(vaultId === null \|\| invoiceId === null\) return <NoInvoice lacks=\{bare \? null : vaultId === null \? "vault" : "invoice"\} \/>;/);
});

test("D05 a reader without scripts is told what each page is, and that it reads testnet in the browser; the dashboard with no vault offers no other vault to switch to", () => {
  const [dashboard, pay] = [draw(DashboardPage), draw(PayPage)];
  assert.ok(/<noscript>.*<\/noscript>/s.exec(dashboard)?.[0].includes(en("dash.noscript")) && dashboard.includes(`<h1>${en("dash.title")}</h1>`));
  assert.ok(/<noscript>.*<\/noscript>/s.exec(pay)?.[0].includes(en("pay.noscript")) && pay.includes(`<h1>${en("pay.title")}</h1>`));
  for (const key of ["dash.noscript", "pay.noscript"]) for (const lang of ["en", "id"] as const) assert.match(STRINGS[lang][key] as string, /JavaScript/, `${key} ${lang}`);
  assert.match(readFileSync("web/components/dashboard.tsx", "utf8"), /\{board \? \(\s*<Link className="link" href="\/dashboard\/\?new">\s*\{t\("dash\.switch"\)\}/);
  // Centred like the other pages: as wide as their content, with the rest shared between both sides.
  assert.match(readFileSync("web/styles/app.css", "utf8"), /\.setup \{[^}]*width: 100%;\s*max-width: 1040px;\s*margin: 0 auto;\s*\}/);
});

test("D05 every line these states add is written in English and in Indonesian, with the same blanks", () => {
  const added = ["dash.noDescNote", "dash.catalogueNote", "dash.activityLate", "dash.activityNone", "dash.noscript", "setup.exampleFine", "pay.noInvoice", "pay.title", "pay.none.lede", "pay.none.here", "pay.none.shop", "pay.none.example", "pay.noscript"];
  const blanks = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
  for (const key of added) {
    const [english, indonesian] = [STRINGS.en[key] as string, STRINGS.id[key] as string];
    assert.ok(english?.length > 0 && indonesian?.length > 0 && english !== indonesian, key);
    assert.deepEqual(blanks(indonesian), blanks(english), key);
  }
});

// --- SC-04: to whom a refund goes -----------------------------------------------------------------

const [CUSTOMER, STRANGER] = [1, 2].map(someone) as [string, string];
/** Asks for 100 USDC, or XLM: a unit has seven decimals. */
const ASKED = 100_0000000n;

/** A vault with one invoice, what was paid towards it and by whom, settled by the reconciler, and the dashboard's reading of it. */
async function paidBy(...payments: [from: string, amount: bigint][]) {
  const key = Keypair.random();
  const m = new MemoryVault(key.publicKey());
  const id = m.open(ASKED);
  for (const [from, amount] of payments) m.pay(from, id, amount);
  await follow(m.vault(), key)();
  const history = new History(m.vault());
  await history.refresh();
  const invoice = m.invoices.get(id) as Invoice;
  return { m, id, history, invoice, payers: history.payers(id, invoice), view: toView(m.id, id, invoice, null) };
}
const words = (lang: Language) => (key: string, vars?: Vars) => appText(lang, key, vars);

// Found on 2026-12-24 by a security audit. The dialog started with whoever had
// paid last, and a refund sends everything held to that one address. So a
// stranger who paid a trifle towards somebody's half-paid invoice was offered
// the customer's money, under the words "the address that paid".
test("SC-04 the refund dialog starts with an address only when everything counted for the invoice came from it", async () => {
  const one = await paidBy([CUSTOMER, 40_0000000n], [CUSTOMER, 20_0000000n]);
  assert.deepEqual([one.payers, onlyPayer(one.payers)], [{ from: [{ address: CUSTOMER, amount: 60_0000000n }], unknown: 0n, recorded: false }, CUSTOMER]);
  const asked = refundRequest(words("en"), one.view, one.payers);
  assert.deepEqual([asked.to, asked.senders, asked.hint], [CUSTOMER, [], "Every payment counted for this invoice came from this address."]);

  // The least a payment can be and still count, from somebody else, and last.
  const least = smallestPart({ amount: ASKED } as Invoice);
  const [little, all] = [least, 60_0000000n + least].map((units) => `${money(units)} XLM`) as [string, string];
  const two = await paidBy([CUSTOMER, 60_0000000n], [STRANGER, least]);
  assert.equal(onlyPayer(two.payers), null);
  for (const lang of ["en", "id"] as const) {
    const request = refundRequest(words(lang), two.view, two.payers);
    assert.equal(request.to, "", "nobody is filled in");
    assert.deepEqual(request.senders, [{ address: CUSTOMER, amount: "60.00 XLM" }, { address: STRANGER, amount: little }]);
    // What it says is what will happen: all of both to one address, and two to choose between.
    assert.match(request.hint, /2 (addresses|alamat)/);
    assert.ok(request.hint.includes(all), all);
    const page = draw(SendForm, { ...request, onClose: () => undefined, onSend: () => undefined });
    assert.match(page, /<input id="refund-to"[^>]* value=""/);
    for (const { address, amount } of request.senders) assert.ok(page.includes(`title="${address}"`) && page.includes(`<b>${amount}</b>`), address);
    assert.ok(page.includes(request.hint) && page.includes(STRINGS[lang]["refund.title"]?.split(" ")[0] as string));
  }
  // Dust from a stranger is not counted, so it changes nothing.
  assert.equal(onlyPayer((await paidBy([CUSTOMER, 60_0000000n], [STRANGER, 1n])).payers), CUSTOMER);
  // With one address there is nothing to choose, and no list.
  assert.doesNotMatch(draw(SendForm, { ...asked, onClose: () => undefined, onSend: () => undefined }), /refund-senders/);
});

test("SC-04 nobody is named as the payer of what the page has not read, or cannot match to a payment of this invoice", async () => {
  const { m, id, invoice, view, payers } = await paidBy([CUSTOMER, 60_0000000n]);
  assert.equal(onlyPayer(payers), CUSTOMER);
  // The transfers take far longer to read than the vault's own events, and the owner may press Refund in between.
  const early = new History(m.vault());
  await early.refreshEvents();
  assert.deepEqual(early.payers(id, invoice), { from: [], unknown: 60_0000000n, recorded: false });
  const request = refundRequest(words("en"), view, early.payers(id, invoice));
  assert.deepEqual([request.to, request.senders, request.hint], ["", [], en("refund.toUnknown")]);

  // The vault says it received more than the page has seen settled, or less: one of the two is older than the other.
  const whole = new History(m.vault());
  await whole.refresh();
  for (const received of [70_0000000n, 50_0000000n]) assert.equal(onlyPayer(whole.payers(id, { ...invoice, received })), null, String(received));

  // A reconciler that reports the event of a made-up token, which names whomever its maker likes, or of another invoice, or another amount.
  for (const wrong of [{ token: "CCAT62BEIRIVMCPVL6LYRJNBXHAMD2A37VO7PZ2DKLEEP7LSCW33CVV4" }, { to: 2n }, { amount: 5_0000000n }]) {
    const other = new MemoryVault(Keypair.random().publicKey());
    other.open(ASKED);
    other.open(ASKED);
    other.pay(CUSTOMER, null, 60_0000000n);
    const reported = other.pay(STRANGER, wrong.to ?? 1n, wrong.amount ?? 60_0000000n, { token: wrong.token });
    other.settle(parseEventId(reported), 1n, 60_0000000n);
    const history = new History(other.vault());
    await history.refresh();
    assert.deepEqual(history.payers(1n, other.invoices.get(1n) as Invoice), { from: [], unknown: 60_0000000n, recorded: false }, JSON.stringify(wrong, (_key, value: unknown) => String(value)));
  }
});

test("SC-03 SC-04 the dashboard judges by the ledger's clock and the ledger its numbers are from, keeps who had paid when a refund was opened, and says all of it in both languages", () => {
  const source = readFileSync("web/components/dashboard.tsx", "utf8").replaceAll("\r\n", "\n");
  assert.match(source, /now: data\.now,\n\s+asOf: data\.asOf,/);
  assert.match(source, /const \[numbered, clock\] = await Promise\.all\(\[vault\.numbering\(\), chain\.now\(\)\]\);/);
  assert.match(source, /setOpen\(\{ refund: selectedView, payers: history\.payers\(selectedView\.id, invoice\) \}\)/);
  assert.match(source, /if \("refund" in open\) request = refundRequest\(t, open\.refund, open\.payers\);/);
  const blanks = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
  for (const key of ["refund.toHint", "refund.toMany", "refund.toUnknown", "refund.paidBy", "stray.small", "stray.early", "stray.lede"]) {
    const [english, indonesian] = [STRINGS.en[key] as string, STRINGS.id[key] as string];
    assert.ok(english?.length > 0 && indonesian?.length > 0 && english !== indonesian, key);
    assert.deepEqual(blanks(indonesian), blanks(english), key);
  }
});

// --- what a link, a vault and the service say of themselves -------------------------------------
// Found on 2026-12-24 by a security audit of the browser side.

const DAY = 86_400_000;
const PAGE = { filter: "all", query: "", selected: null, loading: false, fromCatalogue: false, unread: 0n, onFilter() {}, onQuery() {}, onSelect() {}, onExport() {} };
const plainInvoice = (more: Partial<Invoice> = {}): Invoice => ({ asset: XLM, amount: ASKED, received: 0n, refunded: 0n, paidOut: 0n, expiresAt: 0n, metaHash: Buffer.alloc(32), status: "Open", ...more });

test("W-02 a vault that only a link names is not remembered, and a link to nothing does not make this browser forget the merchant's own", (t) => {
  const kept = new Map<string, string>();
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) } });
  t.after(() => (before === undefined ? Reflect.deleteProperty(globalThis, "localStorage") : Object.defineProperty(globalThis, "localStorage", before)));
  const [own, strangers] = [EXAMPLE.vault, SHOP.vault];

  // Deployed here: opened again by itself. Whatever a link names afterwards is shown, and the plain address still opens the merchant's own.
  vaultPrefs.setLast(own);
  vaultPrefs.opened(strangers, true);
  assert.equal(vaultPrefs.last(), own);
  vaultPrefs.opened("CCAT62BEIRIVMCPVL6LYRJNBXHAMD2A37VO7PZ2DKLEEP7LSCW33CVV4", false);
  assert.equal(vaultPrefs.last(), own);
  // Given by hand, it is remembered once it answers. One that is gone, as after a reset of testnet, is forgotten.
  vaultPrefs.typed(strangers);
  assert.equal(vaultPrefs.last(), own);
  vaultPrefs.opened(strangers, true);
  assert.equal(vaultPrefs.last(), strangers);
  vaultPrefs.opened(strangers, false);
  assert.equal(vaultPrefs.last(), null);

  // The dashboard goes by that, and writes it down itself only for a vault it has just deployed.
  const source = readFileSync("web/components/dashboard.tsx", "utf8");
  assert.deepEqual([...source.matchAll(/vaultPrefs\.(setLast|typed|opened)\(([^)]*)\)/g)].map(([, how, what]) => `${how} ${what}`), [
    "opened vaultId, true",
    "opened vaultId, false",
    "setLast deployed.vault.id",
    "typed id",
  ]);
});

// Found on 2026-12-26 by the last review. The dashboard opens a new vault right after its deployment, and a node one ledger behind says
// what it says of an id with nothing there: the page then told the owner so for good, and forgot the vault.
test("DASH-1 a node that has not got to the ledger a vault was deployed in is asked again before the vault is called missing, and not for ever", () => {
  const DEPLOYED = 6_453_100;
  /** What the page takes one refusal after another for, each from a node whose newest ledger this is. The words are testnet's own. */
  const looks = (ledgers: (number | undefined)[], fromLedger: number) => {
    const behind = { current: 0 };
    return ledgers.map((ledger) => saysNoVault(new CallRefused("HostError: Error(Storage, MissingValue)", null, ledger), fromLedger, behind));
  };
  assert.deepEqual(looks([DEPLOYED - 1, DEPLOYED - 1, DEPLOYED], DEPLOYED), [false, false, true]);
  // After a reset of testnet every node is that far behind for months, and the vault is gone. That is said after half a minute.
  const often = looks(Array<number>(8).fill(41_000), DEPLOYED);
  assert.deepEqual(often, [false, false, false, false, false, false, true, true]);
  assert.match(readFileSync("web/components/dashboard.tsx", "utf8"), /const POLL_MS = 5000;/);
  // Of a vault that was not deployed from here nobody knows since when it is there: an id with nothing behind it is said to be one at once.
  assert.deepEqual(looks([41_000], 0), [true]);
  // Network trouble says nothing of what is there, and is not counted as a look. A contract that refuses is there, and is no vault.
  const behind = { current: 0 };
  for (const error of [new Error("fetch failed"), { code: -32000, message: "timeout of 20000ms exceeded" }]) assert.equal(saysNoVault(error, DEPLOYED, behind), false);
  assert.equal(behind.current, 0);
  assert.equal(saysNoVault(new ContractError(4, "Error(Contract, #4)", DEPLOYED), DEPLOYED, behind), true);

  // Until then the page goes on loading, asks at the next poll, and forgets nothing.
  const source = readFileSync("web/components/dashboard.tsx", "utf8");
  assert.match(source, /if \(saysNoVault\(error, prefs\.fromLedger \?\? 0, behind\)\) \{\s+setData\(\(now\) => \(\{ \.\.\.now, status: "missing" \}\)\);\s+vaultPrefs\.opened\(vaultId, false\);\s+return false;\s+\}\s+throw error;/);
  assert.match(source, /vaultPrefs\.set\(deployed\.vault\.id, \{ name: input\.name, fromLedger: deployed\.receipt\.ledger \}\);/);
});

test("A11Y-1 what a screen reader calls the search field, the filters and the field for a vault's id is in the page's language, and no view writes a name in one language alone", () => {
  const english = STRINGS.en;
  for (const lang of ["en", "id"] as const) {
    // Outside a browser the page's language is English, so for Indonesian that catalogue takes its place while the views are drawn.
    STRINGS.en = STRINGS[lang];
    try {
      const table = draw(InvoiceTable, { ...PAGE, all: [] });
      const forms = draw(SetupForms, { terms: "", canCreate: false, connected: false, missing: false, exampleHref: "", onCreate() {}, onOpen() {} });
      for (const [page, key] of [[table, "dash.searchName"], [table, "dash.thStatus"], [forms, "setup.openId"]] as const) assert.ok(page.includes(`aria-label="${en(key)}"`), `${lang} ${key}`);
    } finally {
      STRINGS.en = english;
    }
  }
  for (const key of ["dash.searchName", "setup.openId", "pay.qrName"]) assert.notEqual(STRINGS.id[key], STRINGS.en[key], key);
  // The header's two are not a view's own: the product's name, and the word for the switch between the languages.
  const views = readdirSync("web/components").filter((name) => name.endsWith(".tsx") && name !== "ui.tsx");
  assert.ok(views.length > 10, views.join(" "));
  for (const name of views) assert.doesNotMatch(readFileSync(`web/components/${name}`, "utf8"), /\s(?:aria-label|aria-description|alt|title)="[^"]/, name);
});

test("W-02 whoever makes an invoice sees in full where it is paid out, when that is not the connected wallet", () => {
  const form = (payout: string | null) => draw(NewInvoiceForm, { assets: [{ code: "XLM", contract: XLM }], payout, onClose() {}, onCheck: async () => null, onCreate() {} });
  assert.ok(form(STRANGER).includes(`<code>${STRANGER}</code>`));
  assert.ok(form(STRANGER).includes(en("new.payoutElsewhere")));
  assert.ok(!form(null).includes(en("new.payoutElsewhere")));
  assert.match(readFileSync("web/components/dashboard.tsx", "utf8"), /payout=\{config !== null && config\.payout !== wallet\?\.publicKey\(\) \? config\.payout : null\}/);
});

test("W-03 an expiry, an amount or a number of invoices that makes no sense is drawn like any other, and does not end the page", async () => {
  // A stolen checkout key can open an invoice that expires in the year 292 billion. The contract takes it, and `Intl.DateTimeFormat` does not.
  for (const expiresAt of [8_640_000_000_001n, 2n ** 63n, 2n ** 64n - 1n, -(2n ** 63n)]) {
    const view = toView(EXAMPLE.vault, 1n, plainInvoice({ expiresAt }), null);
    assert.deepEqual([view.expires, view.status, view.due], [null, "awaiting", ASKED], String(expiresAt));
    assert.match(draw(InvoiceTable, { ...PAGE, all: [view] }), /—/);
  }
  // The last second there is a date for is one, and an ordinary expiry is kept to the second.
  assert.equal(toView(EXAMPLE.vault, 1n, plainInvoice({ expiresAt: 8_640_000_000_000n }), null).expires, 8.64e15);
  const soon = BigInt(Math.floor((Date.now() + DAY) / 1000));
  assert.equal(toView(EXAMPLE.vault, 1n, plainInvoice({ expiresAt: soon }), null).expires, Number(soon) * 1000);

  // An invoice of nothing: the released contract takes none, and a contract that only looks like it can say that it has one.
  const nothing = toView(EXAMPLE.vault, 1n, plainInvoice({ amount: 0n }), null);
  const detail = (invoice: InvoiceView) =>
    draw(Detail, { vaultId: EXAMPLE.vault, merchant: "", invoice, activity: [], recordedBefore: null, isOwner: true, busy: false, lang: "en", onRefund() {}, onCancel() {} });
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "https://waybill.test" } });
  try {
    assert.match(detail(nothing), /aria-label="0%"/);
    assert.match(detail(toView(EXAMPLE.vault, 1n, plainInvoice({ received: ASKED / 4n, status: "Partial" }), null)), /aria-label="25%"/);
  } finally {
    if (location === undefined) Reflect.deleteProperty(globalThis, "location");
    else Object.defineProperty(globalThis, "location", location);
  }

  // A contract that says it holds 2^63 invoices: the newest are asked for, and the list ends.
  const asked: bigint[] = [];
  const endless = { invoice: async (id: bigint) => (asked.push(id), null) } as unknown as Vault;
  await loadInvoices(endless, { next: 2n ** 63n, ledger: 1 });
  assert.deepEqual([BigInt(asked.length), asked[0], asked.at(-1)], [MOST_INVOICES, 2n ** 63n - MOST_INVOICES, 2n ** 63n - 1n]);
  // Up to that many are all read, and the page says when there are more.
  assert.deepEqual([firstRead(1n), firstRead(MOST_INVOICES + 1n), firstRead(MOST_INVOICES + 2n)], [1n, 1n, 2n]);
  const note = (unread: bigint) => draw(InvoiceTable, { ...PAGE, all: [nothing], unread }).includes("are not in the list or in the sums above");
  assert.deepEqual([note(0n), note(1n)], [false, true]);
});

test("W-03 a payment to an invoice too old to be read is not offered to be sent back while it may still be counted", () => {
  const m = new MemoryVault(Keypair.random().publicKey());
  const old = m.open(ASKED);
  const read = m.open(ASKED);
  m.pay(CUSTOMER, old, ASKED);
  const list = async (cursor: typeof m.cursor, from?: bigint) => {
    const history = new History(m.vault());
    await history.refresh();
    const invoices = new Map([[read, m.invoices.get(read) as Invoice]]);
    const { strays, pending } = findStrays({ transfers: history.incoming(), ownEvents: history.events(), invoices, cursor, now: m.now, asOf: m.ledger, tokens: new Set([XLM]), from });
    return [strays.map((stray) => stray.reason), pending.get(XLM) ?? 0n];
  };
  return (async () => {
    assert.deepEqual(await list(null, read), [[], ASKED]);
    // Past the vault's cursor it never will be, and then it is the owner's to send back.
    assert.deepEqual(await list({ toid: BigInt(m.ledger + 1) << 32n, event: 0 }, read), [["passed over"], 0n]);
    // Number 0, and one that names no invoice at all, are still what they were.
    assert.deepEqual(await list(null), [["unknown invoice"], 0n]);
  })();
});

test("W-03 a page that cannot be drawn leaves its header and a way to a dashboard without a vault", async () => {
  const { default: AppError } = (await import(String("../app/(app)/error.tsx"))) as { default: View };
  const page = draw(AppError, { error: new RangeError("Invalid time value"), retry() {} });
  assert.match(page, /<header class="top">.*<a class="top__link" href="\/shop\/?"/);
  assert.match(page, /<a class="btn btn--blue" href="\/dashboard\/\?new">/);
  assert.ok(page.includes(en("error.title")) && page.includes("Invalid time value"));
  // Next.js draws an error page in the browser only.
  assert.match(readFileSync("web/app/(app)/error.tsx", "utf8"), /^"use client";\n/);
});

test("W-04 who paid is not filled in from the service's recording: it is listed in full, and the dialog says whose word it is", async () => {
  // Paid in part and expired, and the RPC has dropped the ledgers it happened in. What is left of it is the service's recording.
  const key = Keypair.random();
  const m = new MemoryVault(key.publicKey());
  const id = m.open(ASKED);
  m.pay(CUSTOMER, id, 60_0000000n);
  await follow(m.vault(), key)();
  m.pay(STRANGER, null, 50_0000000n);
  const invoice = m.invoices.get(id) as Invoice;
  const recording = await recordVault(m.vault().chain.server, Networks.TESTNET, m.id);
  const read = async (recorded: Recording | null) => {
    const history = new History(m.vault());
    history.useRecording(recorded);
    await history.refresh();
    return history;
  };

  // As long as the RPC serves them, the ledger says who paid, and the recording is not looked at.
  const served = await read(recording);
  assert.deepEqual([served.payers(id, invoice).recorded, onlyPayer(served.payers(id, invoice))], [false, CUSTOMER]);

  m.wait(100);
  m.oldest = m.ledger - 20;
  const history = await read(recording);
  const payers = history.payers(id, invoice);
  assert.deepEqual(payers, { from: [{ address: CUSTOMER, amount: 60_0000000n }], unknown: 0n, recorded: true });
  assert.equal(onlyPayer(payers), null);
  // The recording can name anybody: the dialog starts empty, whoever that is.
  const [stray] = findStrays({
    transfers: history.incoming(),
    ownEvents: history.events(),
    invoices: new Map([[id, invoice]]),
    cursor: m.cursor,
    now: m.now,
    tokens: new Set([XLM]),
    isRecorded: (position) => history.isRecorded(position),
  }).strays;
  assert.ok(stray !== undefined);
  assert.deepEqual([stray.from, stray.recorded, sendBack(stray)], [STRANGER, true, { token: XLM, amount: 50_0000000n, to: "", recorded: STRANGER }]);
  for (const lang of ["en", "id"] as const) {
    const refund = refundRequest(words(lang), toView(m.id, id, invoice, null), payers);
    const back = outgoingRequest(words(lang), sendBack(stray));
    for (const [request, who, amount] of [
      [refund, CUSTOMER, "60.00 XLM"],
      [back, STRANGER, "50.00 XLM"],
    ] as const) {
      assert.deepEqual([request.to, request.senders], ["", [{ address: who, amount }]]);
      assert.match(request.hint, lang === "en" ? /reconciler service’s recording, and this page cannot check that/ : /rekaman layanan reconciler, dan halaman ini tidak bisa memeriksanya/);
    }
  }
  const page = draw(SendForm, { ...outgoingRequest(words("en"), sendBack(stray)), onClose() {}, onSend() {} });
  assert.match(page, /<input id="refund-to"[^>]* value=""/);
  assert.ok(page.includes(`>${STRANGER}</code>`) && page.includes(en("refund.paidByRecorded")));
  assert.match(draw(Outside, { strays: [stray], other: [], off: false, isOwner: true, onSend() {} }), /according to the service’s recording/);

  // One the RPC serves goes back to its sender as before, and says nothing of a recording.
  assert.deepEqual(sendBack({ ...stray, recorded: false }), { token: XLM, amount: 50_0000000n, to: STRANGER, recorded: null });
  assert.equal(outgoingRequest(words("en"), sendBack({ ...stray, recorded: false })).hint, en("stray.backHint"));
  assert.match(readFileSync("web/components/dashboard.tsx", "utf8"), /isRecorded: \(position\) => history\.isRecorded\(position\),/);
});

test("W-04 a payment the RPC serves counts as recorded when only the recording says that the vault counted it", async () => {
  const key = Keypair.random();
  const m = new MemoryVault(key.publicKey());
  const id = m.open(ASKED);
  m.pay(CUSTOMER, id, 60_0000000n);
  await follow(m.vault(), key)();
  m.wait(100);
  m.oldest = m.ledger - 20;
  // Somebody with the service in their hands sends as much to the same invoice, and has the recording say that it was this that the vault counted.
  const theirs = parseEventId(m.pay(STRANGER, id, 60_0000000n));
  const at = (1000n + 5n) << 32n;
  const symbol = (name: string) => nativeToScVal(name, { type: "symbol" }).toXDR("base64");
  const forged: RecordedEvent = {
    id: `${at}-0`,
    ledger: 1005,
    ledgerClosedAt: new Date(m.now * 1000).toISOString(),
    txHash: "ab".repeat(32),
    contractId: m.id,
    topics: [symbol("invoice_settled"), nativeToScVal(id, { type: "u64" }).toXDR("base64")],
    value: nativeToScVal({ amount: 60_0000000n, event: theirs.event, toid: theirs.toid }, { type: { amount: ["symbol", "i128"], event: ["symbol", "u32"], toid: ["symbol", "u64"] } }).toXDR("base64"),
  };
  const history = new History(m.vault());
  history.useRecording({ ...emptyRecording(m.id, Networks.TESTNET), ranges: [[1000, m.oldest + 20]], own: [forged] });
  await history.refresh();
  const payers = history.payers(id, m.invoices.get(id) as Invoice);
  assert.deepEqual([payers.from, payers.recorded, onlyPayer(payers)], [[{ address: STRANGER, amount: 60_0000000n }], true, null]);
});

test("W-05 a new vault runs the released code, whatever the service names; only the dev stack tries out a local build", () => {
  const local = "2f528de7".padEnd(64, "0");
  for (const env of ["production", "test", undefined, ""]) assert.equal(vaultCode(local, env), PUBLISHED_WASM_HASH, String(env));
  assert.equal(vaultCode(local, "development"), local);
  // These tests run outside of \`next dev\`, as the built site does, so what is named does not matter.
  assert.equal(vaultCode(local), PUBLISHED_WASM_HASH);
  const source = readFileSync("web/components/dashboard.tsx", "utf8");
  assert.match(source, /Vault\.deploy\(chain, signer, Buffer\.from\(vaultCode\(service\.wasmHash\), "hex"\), \{/);
  // The owner signs for the code as well, so the terms name it. And it is the code the manifest calls current.
  assert.match(source, /code: vaultCode\(wasmHash\)\.slice\(0, 8\)/);
  assert.ok(en("setup.terms").includes("{code}") && (STRINGS.id["setup.terms"] as string).includes("{code}"));
  assert.match(readFileSync("deployments/testnet.json", "utf8"), new RegExp(PUBLISHED_WASM_HASH));
});

test("W-02 W-03 W-04 every line these states add is written in English and in Indonesian, with the same blanks", () => {
  const blanks = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
  const keys = ["new.payoutElsewhere", "dash.unreadNote", "error.title", "error.why", "error.lede", "error.clean", "refund.toRecorded", "refund.paidByRecorded", "stray.fromRecorded", "stray.backRecorded", "setup.terms"];
  for (const key of keys) {
    const [english, indonesian] = [STRINGS.en[key] as string, STRINGS.id[key] as string];
    assert.ok(english?.length > 0 && indonesian?.length > 0 && english !== indonesian, key);
    assert.deepEqual(blanks(indonesian), blanks(english), key);
  }
});
