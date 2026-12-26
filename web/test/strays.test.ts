// The dashboard's list of what no invoice took, when somebody sends a great many transfers that are too small to count (FS-06): a row
// for each invoice and not for each transfer, one way to send them back, and off the list once they went. Found on 2026-12-24 by the
// last review: eleven transactions of sixty-six transfers made 726 rows with 726 buttons, with a real payment somewhere among them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Keypair } from "@stellar/stellar-sdk";

import { smallestPart } from "../../packages/reconciler/src/decide.ts";
import { follow } from "../../packages/reconciler/src/reconcile.ts";
import { MemoryVault, someone, XLM } from "../../packages/reconciler/test/ledger.ts";
import type { Invoice } from "../../packages/sdk/src/index.ts";
import { findStrays, History, withinFunds, type Payers, type Stray } from "../lib/data.ts";
import { rowsOf, withoutSentTogether, type SmallStrays } from "../lib/strays.ts";
import { STRINGS } from "../lib/strings.ts";
import { appText, type Vars } from "../lib/ui.ts";

(globalThis as { React?: unknown }).React = React;
type View = (props: Record<string, unknown>) => React.ReactNode;
interface Outgoing {
  token: string;
  amount: bigint;
  to: string;
  recorded: string | null;
  payers?: Payers;
}
interface Sending {
  title: string;
  hint: string;
  to: string;
  senders: { address: string; amount: string }[];
  recorded: boolean;
}
const { Outside, outgoingRequest, sendBackSmall } = (await import(String("../components/dashboard.tsx"))) as {
  Outside: View;
  outgoingRequest: (t: (key: string, vars?: Vars) => string, outgoing: Outgoing) => Sending;
  sendBackSmall: (row: SmallStrays) => Outgoing;
};

const [STRANGER, CUSTOMER, OWN_WALLET] = [21, 22, 23].map(someone) as [string, string, string];
const ASKED = 100_0000000n;
const en = (key: string, vars?: Vars) => appText("en", key, vars);
const draw = (strays: Stray[], other: [string, bigint][] = []) =>
  renderToStaticMarkup(React.createElement(Outside, { strays, other, off: false, isOwner: true, onSend() {} })).replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
const rowsIn = (page: string) => page.match(/<li>/g)?.length ?? 0;
const smallIn = (strays: Stray[]) => rowsOf(strays).filter((row): row is SmallStrays => "payers" in row);

/** A vault on a ledger in memory, one pass of the reconciler over it, and what its dashboard lists after that. */
function shop() {
  const key = Keypair.random();
  const m = new MemoryVault(key.publicKey());
  const pass = follow(m.vault(), key);
  return {
    m,
    list: async () => {
      await pass();
      const history = new History(m.vault());
      await history.refresh();
      const found = findStrays({ transfers: history.incoming(), ownEvents: history.events(), invoices: new Map(m.invoices), cursor: m.cursor, now: m.now, asOf: m.ledger, tokens: new Set([XLM]) });
      const kept = withoutSentTogether(found.strays, history.incoming(), history.events());
      return withinFunds({ ...found, strays: kept }, new Map([[XLM, m.outside(XLM)]]));
    },
  };
}

test("FS-06 hundreds of transfers too small to count are one row, with how many they are and what they come to, and one button", async () => {
  const { m, list } = shop();
  const [flooded, paidTwice] = [m.open(ASKED), m.open(ASKED)];
  for (let n = 0; n < 5; n++) m.pay(STRANGER, flooded, 1n, { times: 66 });
  m.pay(CUSTOMER, paidTwice, ASKED);
  m.pay(CUSTOMER, paidTwice, ASKED);
  m.pay(STRANGER, flooded, 1n, { times: 66 });

  const { shown, other } = await list();
  assert.equal(shown.length, 6 * 66 + 1);
  const page = draw(shown, [...other]);
  assert.equal(rowsIn(page), 2);
  assert.equal(page.match(/<button/g)?.length, 2);
  assert.ok(page.includes(en("stray.smalls", { n: 396, id: "#0001" })) && page.includes("0.0000396") && page.includes(en("stray.closed", { id: "#0002" })), page);
  const [row] = smallIn(shown) as [SmallStrays];
  // It says who sent them and in which ledgers, and they go back in one transfer to that one address.
  assert.ok(page.includes(en("stray.from", { who: `${STRANGER.slice(0, 4)}…${STRANGER.slice(-4)}`, ledger: row.ledgers })) && /^\d+–\d+$/.test(row.ledgers), row.ledgers);
  assert.deepEqual(sendBackSmall(row), { token: XLM, amount: 396n, to: STRANGER, recorded: null });
  assert.equal(outgoingRequest(en, sendBackSmall(row)).hint, en("stray.backHint"));

  // One by itself is a row like any other, and so is everything else that no invoice took.
  const alone = shown.filter((stray) => stray.reason !== "too small to count").concat(shown.filter((stray) => stray.reason === "too small to count").slice(0, 1));
  assert.deepEqual(rowsOf(alone), alone);
  assert.ok(draw(alone).includes(en("stray.small", { id: "#0001" })));
  const others = shown.slice(0, 1).flatMap((stray) => (["invoice closed", "no invoice number", "passed over"] as const).flatMap((reason) => [{ ...stray, reason }, { ...stray, reason }]));
  assert.equal(rowsOf(others).length, 6);
  // The small ones of two invoices are two rows, in the order of the newest of each.
  const two = [2n, 1n, 2n, 1n].map((muxId, n): Stray => ({ ...(shown.at(-1) as Stray), key: `${n}-0`, muxId }));
  assert.deepEqual(smallIn(two).map((group) => [group.muxId, group.count, group.key]), [[2n, 2, "0-0"], [1n, 2, "1-0"]]);
});

test("FS-06 once they went back together they are off the list for good, and money that is there for somebody else stays that person's", async () => {
  const { m, list } = shop();
  const [open, paidTwice] = [m.open(ASKED), m.open(ASKED)];
  // The customer's second payment is older than the small ones, so theirs come first when the funds are shared out.
  m.pay(CUSTOMER, paidTwice, ASKED);
  m.pay(CUSTOMER, paidTwice, ASKED);
  const most = smallestPart({ amount: ASKED } as Invoice) - 1n;
  for (const amount of [most, most - 1n]) m.pay(STRANGER, open, amount);

  const before = await list();
  const [row] = smallIn(before.shown) as [SmallStrays];
  assert.deepEqual([row.count, before.shown.length, before.other.size], [2, 3, 0]);
  m.withdraw(STRANGER, sendBackSmall(row).amount);

  // Still on the list, they would be paid for a second time, out of the customer's 100, and the customer's own row would be gone.
  const after = await list();
  assert.deepEqual(after.shown.map((stray) => [stray.from, stray.amount, stray.reason]), [[CUSTOMER, ASKED, "invoice closed"]]);
  assert.equal(after.other.size, 0);

  // More of them are a new row, without the ones that went. That one goes to a wallet of the owner's own.
  for (let n = 0; n < 3; n++) m.pay(STRANGER, open, 7n);
  const [again] = smallIn((await list()).shown) as [SmallStrays];
  assert.deepEqual([again.count, again.amount], [3, 21n]);
  m.withdraw(OWN_WALLET, again.amount);
  assert.deepEqual(smallIn((await list()).shown), []);

  // A withdrawal that is a return of one transfer, or that comes to no such sum, takes nothing with it.
  for (const amount of [9n, 9n, 9n]) m.pay(STRANGER, open, amount);
  m.withdraw(STRANGER, 9n);
  assert.deepEqual(smallIn((await list()).shown).map(({ count, amount }) => [count, amount]), [[2, 18n]]);
  m.pay(CUSTOMER, null, 40n);
  for (const amount of [17n, 9n]) m.withdraw(OWN_WALLET, amount);
  const { shown } = await list();
  assert.deepEqual([smallIn(shown)[0]?.count, shown.some((stray) => stray.amount === 40n)], [2, true]);
});

test("FS-06 when several sent them the owner reads who sent how much, most first, and types where they go", async () => {
  const { m, list } = shop();
  const open = m.open(ASKED);
  m.pay(STRANGER, open, 1n, { times: 40 });
  m.pay(CUSTOMER, open, 9_000_000n);
  const [row] = smallIn((await list()).shown) as [SmallStrays];
  assert.deepEqual(row.payers, { from: [{ address: CUSTOMER, amount: 9_000_000n }, { address: STRANGER, amount: 40n }], unknown: 0n, recorded: false });
  assert.ok(draw((await list()).shown).includes(en("stray.addresses", { n: 2 })));
  const asked = outgoingRequest(en, sendBackSmall(row));
  assert.deepEqual([asked.to, asked.recorded, asked.title], ["", false, en("stray.backTitle", { amount: "0.900004", asset: "XLM" })]);
  assert.deepEqual(asked.senders, [{ address: CUSTOMER, amount: "0.90 XLM" }, { address: STRANGER, amount: "0.000004 XLM" }]);
  assert.equal(asked.hint, en("stray.backMany", { n: 2, amount: "0.900004", asset: "XLM" }));

  // From the service's recording nobody's address is filled in, however few they are.
  const recorded = outgoingRequest(en, sendBackSmall({ ...row, payers: { from: [{ address: STRANGER, amount: 40n }], unknown: 0n, recorded: true } }));
  assert.deepEqual([recorded.to, recorded.recorded, recorded.senders.length, recorded.hint], ["", true, 1, en("stray.backRecorded")]);
});

test("FS-06 the dashboard takes the list through both, and every line of it is written in both languages with the same blanks", () => {
  const source = readFileSync("web/components/dashboard.tsx", "utf8");
  assert.match(source, /const strays = withoutSentTogether\(found\.strays, history\.incoming\(\), history\.events\(\)\);\s+return withinFunds\(\{ \.\.\.found, strays \}, data\.outside\);/);
  const blanks = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
  for (const key of ["stray.smalls", "stray.addresses", "stray.backMany"]) {
    const [english, indonesian] = [STRINGS.en[key] as string, STRINGS.id[key] as string];
    assert.ok(english?.length > 0 && indonesian?.length > 0 && english !== indonesian, key);
    assert.deepEqual(blanks(indonesian), blanks(english), key);
  }
});
