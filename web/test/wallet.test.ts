// The testnet demo wallet: what it asks its user about, and what it does not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Asset, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";

import { connectWallet, DEMO_ID, Declined } from "../lib/wallet.ts";

const keypair = Keypair.random();
// The wallet keeps its key in the browser; with one there it asks no faucet.
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => keypair.secret(), setItem: () => undefined } });

const payment = () =>
  new TransactionBuilder(new Account(keypair.publicKey(), "1"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" }))
    .setTimeout(0)
    .build();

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
