// The testnet demo wallet: where the picker puts it, what it asks its user about, and what it does not.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Account, Asset, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";

import { connectWallet, DEMO_ID, Declined, pickerOptions } from "../lib/wallet.ts";

const keypair = Keypair.random();
// The wallet keeps its key in the browser; with one there it asks no faucet.
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => keypair.secret(), setItem: () => undefined } });

const payment = () =>
  new TransactionBuilder(new Account(keypair.publicKey(), "1"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" }))
    .setTimeout(0)
    .build();

test("the picker lists the demo wallet first, and the wallets found a moment later go below it", () => {
  const demo = { name: "Testnet demo wallet", sub: "A throwaway key" };
  const first = { id: DEMO_ID, name: "Testnet demo wallet", badge: "T", sub: "A throwaway key" };
  // Before the kit has looked, or when it cannot be loaded, the demo wallet is all there is.
  assert.deepEqual(pickerOptions([], demo), [first]);
  // What it finds is added after that line, in its own order. The line itself stays where it was, under the visitor's cursor.
  assert.deepEqual(pickerOptions([{ id: "albedo", name: "Albedo" }, { id: "xbull", name: "xBull" }], demo), [
    first,
    { id: "albedo", name: "Albedo", badge: "A", sub: "" },
    { id: "xbull", name: "xBull", badge: "X", sub: "" },
  ]);
  // The dialog draws that list and no order of its own.
  const dialog = readFileSync("web/components/wallet-dialog.tsx", "utf8");
  assert.match(dialog, /\{pickerOptions\(found, \{ name: t\("wallet\.demo"\), sub: t\("wallet\.demoSub"\) \}\)\.map\(\(option\) => \(/);
  assert.doesNotMatch(dialog, /found\.map|\.\.\.found/);
  // And it is held by its top edge: centred, it would slide up as the list grows and put another wallet under the cursor.
  assert.match(dialog, /<Dialog .*labelledBy="wallet-title" className="picker">/);
  assert.match(readFileSync("web/styles/app.css", "utf8"), /\n\.picker \{\s*--top: [^;]+;\s*margin-top: var\(--top\);\s*max-height: calc\(100% - var\(--top\) - 16px\);\s*\}/);
});

test("a payment is asked about once, also when a fee bump pays for it", async () => {
  const asked: string[] = [];
  const wallet = await connectWallet({ id: DEMO_ID, name: "Demo" }, "customer", async (tx) => {
    asked.push(tx.operations[0]?.type ?? "");
    return true;
  });
  const inner = await wallet.signTransaction(payment(), Networks.TESTNET);
  const bump = await wallet.signTransaction(TransactionBuilder.buildFeeBumpTransaction(keypair, "200", inner, Networks.TESTNET), Networks.TESTNET);
  assert.deepEqual(asked, ["payment"]);
  assert.deepEqual([bump.innerTransaction.signatures.length, bump.signatures.length], [1, 1]);
});

test("a payment the user declines is not signed", async () => {
  const wallet = await connectWallet({ id: DEMO_ID, name: "Demo" }, "customer", async () => false);
  const tx = payment();
  await assert.rejects(wallet.signTransaction(tx, Networks.TESTNET), Declined);
  assert.equal(tx.signatures.length, 0);
});
