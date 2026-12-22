// What a transaction pays the network, and how it says so. No network: the
// RPC is a stand-in that asks any price and takes whatever it is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Contract, Keypair, Networks, Operation, rpc, SorobanDataBuilder, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

import { Chain, isFeeBump, MAX_PLAIN_FEE, type Signable, type Signer } from "../src/index.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const entry = new Contract(VAULT).getFootprint();
/** What a transaction pays to be included at all, on top of its resources. */
const INCLUSION = 100n;

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** The Soroban data of a transaction, which is where its resource fee is written. */
function dataOf(tx: Transaction): xdr.SorobanTransactionData {
  const envelope = tx.toEnvelope();
  assert.equal(envelope.type, "envelopeTypeTx");
  const { ext } = (envelope as Extract<typeof envelope, { type: "envelopeTypeTx" }>).value.tx;
  assert.equal(ext.type, "sorobanData");
  return (ext as Extract<typeof ext, { type: "sorobanData" }>).value;
}

/** A chain whose RPC asks `resourceFee` stroops for any call. */
function chainAsking(resourceFee: bigint, options: { passphrase?: string; refusal?: xdr.TransactionResult } = {}) {
  const chain = new Chain("https://rpc.invalid", options.passphrase);
  const simulated: Transaction[] = [];
  const sent: Signable[] = [];
  Object.assign(chain.server, {
    getAccount: async (id: string) => new Account(id, "41"),
    getLatestLedger: async () => ({ sequence: 100, closeTime: "1800000000" }),
    simulateTransaction: async (tx: Transaction) => {
      simulated.push(tx);
      return rpc.parseRawSimulation({
        id: "1",
        latestLedger: 100,
        events: [],
        minResourceFee: resourceFee.toString(),
        transactionData: new SorobanDataBuilder().setReadOnly([entry]).setResourceFee(resourceFee).build().toXDR("base64"),
        results: [{ auth: [], xdr: xdr.ScVal.scvU64(7n).toXDR("base64") }],
      });
    },
    sendTransaction: async (tx: Signable) => {
      sent.push(tx);
      return options.refusal === undefined ? { status: "PENDING", hash: hex(tx.hash()) } : { status: "ERROR", hash: hex(tx.hash()), errorResult: options.refusal };
    },
    getTransaction: async () => ({ status: "SUCCESS", ledger: 101, returnValue: xdr.ScVal.scvU64(7n) }),
  });
  return { chain, simulated, sent };
}

/** A wallet that writes down what it is asked, and declines from the `declines`-th question on. */
function wallet(declines = Infinity) {
  const keypair = Keypair.random();
  const asked: Signable[] = [];
  const signer: Signer = {
    publicKey: () => keypair.publicKey(),
    signTransaction: async (tx) => {
      asked.push(tx);
      if (asked.length >= declines) throw new Error("Declined in the wallet");
      tx.sign(keypair);
      return tx;
    },
  };
  return { keypair, asked, signer };
}

const signedBy = (tx: Signable, keypair: Keypair) =>
  tx.signatures.length === 1 && keypair.verify(tx.hash(), (tx.signatures[0] as xdr.DecoratedSignature).signature.value);

test("a fee that fits the fee field is paid there, up to its last stroop", async () => {
  const { chain, sent } = chainAsking(MAX_PLAIN_FEE - INCLUSION);
  const { keypair, asked, signer } = wallet();
  const receipt = await chain.invoke(signer, VAULT, "next_invoice_id");

  assert.equal(asked.length, 1);
  assert.equal(sent.length, 1);
  const tx = sent[0] as Signable;
  assert.equal(isFeeBump(tx), false);
  assert.equal(BigInt(tx.fee), MAX_PLAIN_FEE);
  assert.ok(signedBy(tx, keypair));
  assert.deepEqual([receipt.hash, receipt.ledger], [hex(tx.hash()), 101]);
});

test("one stroop more goes into a fee bump, with the resource fee written in full", async () => {
  const asks = MAX_PLAIN_FEE - INCLUSION + 1n;
  const { chain, sent } = chainAsking(asks);
  const { keypair, asked, signer } = wallet();
  const receipt = await chain.invoke(signer, VAULT, "next_invoice_id");

  // As the network reads it, off the wire.
  assert.equal(sent.length, 1);
  const bump = TransactionBuilder.fromXDR((sent[0] as Signable).toXDR(), Networks.TESTNET);
  assert.ok(isFeeBump(bump));
  const inner = bump.innerTransaction;
  assert.equal(dataOf(inner).resourceFee, asks);
  // A fee bump counts as one operation more, and each is paid for.
  assert.equal(BigInt(bump.fee), asks + 2n * INCLUSION);
  assert.equal(BigInt(inner.fee), INCLUSION);

  // One account signs and pays, for the call that was simulated and no other.
  assert.deepEqual([bump.feeSource, inner.source, inner.sequence], [keypair.publicKey(), keypair.publicKey(), "42"]);
  assert.deepEqual(asked.map(isFeeBump), [false, true]);
  assert.ok(signedBy(inner, keypair) && signedBy(bump, keypair));
  assert.equal(inner.operations[0]?.type, "invokeHostFunction");
  assert.deepEqual(dataOf(inner).resources.footprint.readOnly.map((key) => key.toXDR("base64")), [entry.toXDR("base64")]);
  assert.equal(inner.timeBounds?.maxTime, String(1_800_000_000 + 300));

  // The network knows the pair by the fee bump's hash.
  assert.equal(receipt.hash, hex(bump.hash()));
});

test("a key held by the process pays any fee on testnet, as a shop's server and the reconciler do", async () => {
  const { chain, sent } = chainAsking(13_855_339_738n); // asked for one invoice on 23 Dec 2026
  const keypair = Keypair.random();
  await chain.invoke(keypair, VAULT, "next_invoice_id");
  const bump = sent[0] as Signable;
  assert.ok(isFeeBump(bump) && signedBy(bump, keypair) && signedBy(bump.innerTransaction, keypair));
});

test("whoever declines either question sends nothing", async () => {
  for (const [declines, questions] of [[1, 1], [2, 2]] as const) {
    const { chain, sent } = chainAsking(MAX_PLAIN_FEE);
    const { asked, signer } = wallet(declines);
    await assert.rejects(chain.invoke(signer, VAULT, "next_invoice_id"), /Declined/);
    assert.deepEqual([asked.length, sent.length], [questions, 0]);
  }
});

test("on the public network a fee past the fee field is refused before anyone is asked", async () => {
  const { chain, sent } = chainAsking(13_855_339_738n, { passphrase: Networks.PUBLIC });
  const { asked, signer } = wallet();
  await assert.rejects(chain.invoke(signer, VAULT, "next_invoice_id"), /asks about 1385 XLM in fees/);
  assert.deepEqual([asked.length, sent.length], [0, 0]);

  // An ordinary fee is paid there as anywhere.
  const usual = chainAsking(100_000n, { passphrase: Networks.PUBLIC });
  await usual.chain.invoke(signer, VAULT, "next_invoice_id");
  assert.equal(usual.sent.length, 1);
});

test("a price is asked without sending or signing, for an operation that names its entries too", async () => {
  const { chain, simulated, sent } = chainAsking(500n);
  assert.equal(await chain.price(Keypair.random().publicKey(), Operation.extendFootprintTtl({ extendTo: 1000 }), [entry]), 500n + INCLUSION);
  assert.equal(sent.length, 0);
  assert.deepEqual(dataOf(simulated[0] as Transaction).resources.footprint.readOnly.map((key) => key.toXDR("base64")), [entry.toXDR("base64")]);
});

test("a refusal is said in the network's own word, the inner one's too", async () => {
  const refused = (result: xdr.TransactionResultResult) => new xdr.TransactionResult({ feeCharged: 0n, result, ext: xdr.TransactionResultExt.v0() });
  const poor = chainAsking(500n, { refusal: refused(xdr.TransactionResultResult.txInsufficientBalance()) });
  await assert.rejects(poor.chain.invoke(Keypair.random(), VAULT, "next_invoice_id"), /not accepted: ERROR txInsufficientBalance /);

  const pair = new xdr.InnerTransactionResultPair({
    transactionHash: xdr.Hash.fromXDR(Buffer.alloc(32)),
    result: new xdr.InnerTransactionResult({ feeCharged: 0n, result: xdr.InnerTransactionResultResult.txBadAuth(), ext: xdr.InnerTransactionResultExt.v0() }),
  });
  const inner = chainAsking(MAX_PLAIN_FEE, { refusal: refused(xdr.TransactionResultResult.txFeeBumpInnerFailed(pair)) });
  await assert.rejects(inner.chain.invoke(Keypair.random(), VAULT, "next_invoice_id"), /ERROR txFeeBumpInnerFailed \(txBadAuth\) /);
});
