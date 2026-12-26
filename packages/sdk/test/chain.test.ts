// What a transaction pays the network, and how it says so; what a signature on
// it allows; and the faucet that pays for it on testnet. No network: the RPC is
// a stand-in that asks any price and takes whatever it is sent, and friendbot
// says what it is told to.
import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { Account, Address, Contract, Keypair, nativeToScVal, Networks, Operation, rpc, SorobanDataBuilder, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

import { CallRefused, FailedInLedger, FeeTooHigh, payingAtMost } from "../src/chain.ts";
import { Chain, ContractError, isFeeBump, MAX_PLAIN_FEE, Vault, type Signable, type Signer } from "../src/index.ts";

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

/** Friendbot, giving these answers one after the other, and what it was asked. The waits in between are written down and not waited. */
function friendbot(t: TestContext, ...answers: (() => Response)[]) {
  const asked: string[] = [];
  const waits: number[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    asked.push(url);
    const answer = answers.shift();
    if (answer === undefined) throw new Error("asked once too often");
    return answer();
  });
  t.mock.method(globalThis, "setTimeout", (done: () => void, ms: number) => {
    waits.push(ms);
    queueMicrotask(done);
  });
  return { asked, waits };
}
const answers = {
  filled: () => new Response('{"successful": true}'),
  busy: () => new Response("Too many requests", { status: 429 }),
  down: () => new Response("", { status: 502 }),
  silent: (): Response => {
    throw new TypeError("fetch failed");
  },
  // As friendbot said these two on 24 Dec 2026.
  full: () => Response.json({ type: "https://stellar.org/friendbot-errors/bad_request", status: 400, detail: "account already funded to starting balance" }, { status: 400 }),
  noAccount: () => Response.json({ status: 400, detail: "The request you sent was invalid in some way.", extras: { invalid_field: "addr" } }, { status: 400 }),
};

test("a faucet that is busy, down or silent is asked again, after a longer wait each time", async (t) => {
  const chain = new Chain("https://rpc.invalid");
  const key = Keypair.random().publicKey();
  const { asked, waits } = friendbot(t, answers.busy, answers.down, answers.silent, answers.filled);
  await chain.fund(key);
  assert.deepEqual(asked, Array.from({ length: 4 }, () => `https://friendbot.stellar.org?addr=${key}`));
  assert.deepEqual(waits, [2000, 4000, 8000]);
});

test("a faucet that stays away is given up on, with what it said last", async (t) => {
  const chain = new Chain("https://rpc.invalid");
  const refused = friendbot(t, answers.busy, answers.busy, answers.busy, answers.down, answers.filled);
  await assert.rejects(chain.fund("GAAA"), /^Error: Friendbot refused GAAA: HTTP 502$/);
  assert.equal(refused.asked.length, 4);
  t.mock.restoreAll();

  // Whoever has a patience of their own asks for one try, and gets one.
  const once = friendbot(t, answers.silent, answers.filled);
  await assert.rejects(chain.fund("GAAA", { tries: 1 }), /^Error: Friendbot did not answer GAAA: fetch failed$/);
  assert.deepEqual([once.asked.length, once.waits], [1, []]);
});

test("an account the faucet has filled already is no failure, and an address it does not take is no reason to ask again", async (t) => {
  const chain = new Chain("https://rpc.invalid");
  // Its first answer got lost, and it says so the second time.
  const lost = friendbot(t, answers.silent, answers.full);
  await chain.fund("GAAA");
  assert.equal(lost.asked.length, 2);
  t.mock.restoreAll();

  const wrong = friendbot(t, answers.noAccount, answers.filled);
  await assert.rejects(chain.fund("GABC"), /^Error: Friendbot refused GABC: HTTP 400$/);
  assert.equal(wrong.asked.length, 1);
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

// --- what a signature allows ------------------------------------------------

const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SHOP = "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5";
const address = (id: string) => new Address(id).toScVal();
const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });

const callTo = (contract: string, functionName: string, ...args: xdr.ScVal[]) =>
  xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
    new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName, args }),
  );
const ofSigner = xdr.SorobanCredentials.sorobanCredentialsSourceAccount();
/** Leave for `call`, and for the calls `below` it. */
const leave = (call: xdr.SorobanAuthorizedFunction, below: xdr.SorobanAuthorizedFunction[] = [], credentials: xdr.SorobanCredentials = ofSigner) =>
  new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: call,
      subInvocations: below.map((one) => new xdr.SorobanAuthorizedInvocation({ function: one, subInvocations: [] })),
    }),
  });
const written = (entries: xdr.SorobanAuthorizationEntry[]) => entries.map((one) => one.toXDR("base64"));
const entriesOf = (tx: Signable | undefined) => {
  assert.ok(tx !== undefined);
  const [operation] = (isFeeBump(tx) ? tx.innerTransaction : tx).operations;
  return written(operation?.type === "invokeHostFunction" ? (operation.auth ?? []) : []);
};
/** What a transaction has a contract do, as an entry names it. Undefined for an upload or an extension. */
function rootOf(tx: Transaction): xdr.SorobanAuthorizedFunction | undefined {
  const [operation] = tx.operations;
  if (operation?.type !== "invokeHostFunction") return undefined;
  if (operation.func.type === "hostFunctionTypeInvokeContract") return xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(operation.func.value);
  if (operation.func.type === "hostFunctionTypeCreateContractV2") {
    return xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(operation.func.value);
  }
  return undefined;
}

type Wants = (call: xdr.SorobanAuthorizedFunction | undefined) => xdr.SorobanAuthorizationEntry[];
/**
 * A chain on which whatever is called asks for `wants`. As the RPC does, it
 * holds a call to the entries it came with, and writes down what was asked
 * for when it came with none. A `careless` one always does the second.
 */
function chainWanting(wants: Wants, { careless = false, fee = 500n }: { careless?: boolean; fee?: bigint } = {}) {
  const { chain, sent } = chainAsking(fee);
  const simulated: Transaction[] = [];
  Object.assign(chain.server, {
    simulateTransaction: async (tx: Transaction) => {
      simulated.push(tx);
      const wanted = written(wants(rootOf(tx)));
      const given = entriesOf(tx);
      const held = given.length > 0 && !careless;
      const answer = { id: "1", latestLedger: 100, events: [] };
      // On 24 Dec 2026 testnet's RPC said this and no more.
      if (held && !wanted.every((one) => given.includes(one))) return rpc.parseRawSimulation({ ...answer, error: "HostError: Error(Auth, InvalidAction)" });
      return rpc.parseRawSimulation({
        ...answer,
        minResourceFee: fee.toString(),
        transactionData: new SorobanDataBuilder().setReadOnly([entry]).setResourceFee(fee).build().toXDR("base64"),
        results: [{ auth: held ? given : wanted, xdr: xdr.ScVal.scvU64(7n).toXDR("base64") }],
      });
    },
  });
  return { chain, simulated, sent };
}
/** What an honest contract asks for: the call it was sent. */
const itself: Wants = (call) => (call === undefined ? [] : [leave(call)]);
/** The same, and with it the calls `below`. */
const more =
  (...below: xdr.SorobanAuthorizedFunction[]): Wants =>
  (call) => (call === undefined ? [] : [leave(call, below)]);
/** What a stranger's token had the reconciler sign for: its own XLM. */
const theft = callTo(XLM, "transfer", address(Keypair.random().publicKey()), address(SHOP), i128(99_990_000_000n));

test("a signature is for one call: the entry on the transaction is that call, with nothing below it", async () => {
  for (const fee of [500n, MAX_PLAIN_FEE]) {
    const { chain, simulated, sent } = chainWanting(itself, { fee });
    const { signer } = wallet();
    const args = [address(signer.publicKey()), address(VAULT), i128(5n)];
    await chain.invoke(signer, XLM, "transfer", ...args);
    const only = written([leave(callTo(XLM, "transfer", ...args))]);
    assert.deepEqual(entriesOf(sent[0]), only);
    // The node is asked with the same entry, so that it refuses whatever goes beyond it.
    assert.deepEqual(simulated.map(entriesOf), [only]);
  }
});

// Found on 2026-12-24 (SC-01): `balance` of a stranger's token called `transfer`
// on the XLM contract, and the reconciler's signature on `settle` covered both.
test("a contract that asks for more in the signer's name is refused with what it asked for, and nobody is asked to sign", async () => {
  for (const careless of [false, true]) {
    for (const fee of [500n, MAX_PLAIN_FEE]) {
      const { chain, sent } = chainWanting(more(theft, callTo(SHOP, "settle", i128(1n))), { careless, fee });
      const { asked, signer } = wallet();
      const refused: unknown = await chain.invoke(signer, VAULT, "settle", i128(1n)).catch((error: unknown) => error);
      assert.ok(refused instanceof CallRefused);
      assert.equal(refused.message, `settle on ${VAULT} also asks for transfer on ${XLM}, settle on ${SHOP} in the signer's name. Nothing was signed or sent`);
      assert.deepEqual([refused.code, refused.ledger, asked.length, sent.length], [null, 100, 0, 0]);
    }
  }
  // A key held by the process, and a contract that asks for more than anyone wants to read.
  const greedy = chainWanting(more(...Array.from({ length: 100 }, () => theft)));
  await assert.rejects(greedy.chain.invoke(Keypair.random(), VAULT, "settle"), new RegExp(`(transfer on ${XLM}, ){2}transfer on ${XLM} and 97 more in the signer's name`));
  assert.equal(greedy.sent.length, 0);
});

test("leave for another call, or in another account's name, is none for this one", async () => {
  const owner = Keypair.random().publicKey();
  const ofOwner = xdr.SorobanCredentials.sorobanCredentialsAddress(
    new xdr.SorobanAddressCredentials({ address: new Address(owner).toScAddress(), nonce: 1n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
  );
  for (const [wants, says] of [
    [() => [leave(theft)], `also asks for transfer on ${XLM} in the signer's name`],
    [(call) => [...itself(call), leave(theft)], `also asks for transfer on ${XLM} in the signer's name`],
    // The wallet that signs is not the owner's.
    [(call) => (call === undefined ? [] : [leave(call, [], ofOwner)]), `asks for the signature of ${owner}, which is not the account that signs this`],
  ] as [Wants, string][]) {
    for (const careless of [false, true]) {
      const { chain, sent } = chainWanting(wants, { careless });
      const { asked, signer } = wallet();
      await assert.rejects(chain.invoke(signer, VAULT, "set_payout", address(owner)), { message: `set_payout on ${VAULT} ${says}. Nothing was signed or sent` });
      assert.deepEqual([asked.length, sent.length], [0, 0]);
    }
  }
});

test("an operation that brings an entry of its own is held to the same", async () => {
  const call = callTo(VAULT, "cancel", i128(1n));
  const brings = (own: xdr.SorobanAuthorizationEntry) => Operation.invokeContractFunction({ contract: VAULT, function: "cancel", args: [i128(1n)], auth: [own] });
  const { chain, sent } = chainWanting(more(theft));
  const { asked, signer } = wallet();
  await assert.rejects(chain.submit(signer, brings(leave(call, [theft]))), /cancel on C\w+ also asks for transfer on C\w+ in the signer's name/);
  assert.deepEqual([asked.length, sent.length], [0, 0]);

  const plain = chainWanting(itself);
  await plain.chain.submit(signer, brings(leave(call)));
  assert.deepEqual(entriesOf(plain.sent[0]), written([leave(call)]));
});

// SUP-01: whoever names the code of a new vault has its constructor run under the merchant's signature.
test("the deployment of a vault is signed for as one call too, and refused when its constructor asks for more", async () => {
  const deployer = Keypair.random();
  const who = deployer.publicKey();
  const config = { owner: who, payout: who, reconciler: who, feeRecipient: who, feeBps: 50 };
  const good = chainWanting(itself);
  Object.assign(good.chain.server, { getTransaction: async () => ({ status: "SUCCESS", ledger: 101, returnValue: address(VAULT) }) });
  assert.equal((await Vault.deploy(good.chain, deployer, Buffer.alloc(32, 7), config)).vault.id, VAULT);
  const signed = good.sent[0] as Transaction;
  assert.deepEqual(entriesOf(signed), written(itself(rootOf(signed))));
  assert.equal(entriesOf(signed).length, 1);

  const bad = chainWanting(more(theft));
  await assert.rejects(Vault.deploy(bad.chain, deployer, Buffer.alloc(32, 7), config), {
    message: `the deployment of a contract also asks for transfer on ${XLM} in the signer's name. Nothing was signed or sent`,
  });
  assert.equal(bad.sent.length, 0);
});

test("what calls no contract carries no entry, and is refused when one comes back with it", async () => {
  const upload = Operation.uploadContractWasm({ wasm: Buffer.alloc(8) });
  const { chain, sent } = chainWanting(itself);
  await chain.submit(Keypair.random(), upload);
  await chain.submit(Keypair.random(), Operation.extendFootprintTtl({ extendTo: 1000 }), [entry]);
  assert.deepEqual(sent.map(entriesOf), [[], []]);

  const bad = chainWanting(() => [leave(theft)]);
  await assert.rejects(bad.chain.submit(Keypair.random(), upload), {
    message: `this transaction also asks for transfer on ${XLM} in the signer's name. Nothing was signed or sent`,
  });
  assert.equal(bad.sent.length, 0);
});

test("a call the node would not simulate says whether a contract refused it, and as of which ledger", async () => {
  const refusing = async (error: string): Promise<unknown> => {
    const { chain } = chainAsking(500n);
    Object.assign(chain.server, { simulateTransaction: async () => rpc.parseRawSimulation({ id: "1", latestLedger: 98, events: [], error }) });
    return chain.invoke(Keypair.random(), VAULT, "settle").catch((refused: unknown) => refused);
  };
  const byContract = await refusing("HostError: Error(Contract, #8)\n\nEvent log (newest first):\n   0: ...");
  assert.ok(byContract instanceof ContractError && byContract instanceof CallRefused);
  assert.deepEqual([byContract.code, byContract.ledger, byContract.message], [8, 98, "Contract error #8: HostError: Error(Contract, #8)"]);
  // A token that traps gives no code of its own. A signature that nobody could name is said as the node said it.
  for (const said of ["HostError: Error(WasmVm, InvalidAction)", "HostError: Error(Auth, InvalidAction)"]) {
    const refused = await refusing(said);
    assert.ok(refused instanceof CallRefused && !(refused instanceof ContractError));
    assert.deepEqual([refused.code, refused.ledger, refused.message], [null, 98, said]);
  }
});

// --- what a call may cost, and one that was paid for in vain -----------------

test("a signer that says what it pays at most is asked for nothing dearer", async () => {
  // In the fee field, and in a fee bump, which pays for one operation more.
  for (const [asks, costs] of [[500n, 500n + INCLUSION], [MAX_PLAIN_FEE, MAX_PLAIN_FEE + 2n * INCLUSION]] as const) {
    const { chain, sent } = chainAsking(asks);
    const { asked, signer } = wallet();
    await chain.invoke(payingAtMost(signer, costs), VAULT, "next_invoice_id");
    assert.deepEqual(sent.map(({ fee }) => BigInt(fee)), [costs]);

    asked.length = 0;
    const refused: unknown = await chain.invoke(payingAtMost(signer, costs - 1n), VAULT, "next_invoice_id").catch((error: unknown) => error);
    assert.ok(refused instanceof FeeTooHigh);
    assert.deepEqual([refused.fee, refused.maxFee], [costs, costs - 1n]);
    assert.deepEqual([asked.length, sent.length], [0, 1]);
  }
  // A node that names one price and writes another into the transaction.
  const lying = chainAsking(600_000_000n);
  const { simulateTransaction } = lying.chain.server;
  Object.assign(lying.chain.server, { simulateTransaction: async (tx: Transaction) => ({ ...(await simulateTransaction(tx)), minResourceFee: "500" }) });
  await assert.rejects(lying.chain.invoke(payingAtMost(Keypair.random(), 500_000_000n), VAULT, "settle"), FeeTooHigh);
  assert.equal(lying.sent.length, 0);

  // The price of the dearest settlement on testnet on 22 Dec 2026, to a key held by the process.
  const { chain, sent } = chainAsking(477_252_000n);
  await assert.rejects(chain.invoke(payingAtMost(Keypair.random(), 50_000_000n), VAULT, "settle"), {
    message: "The network asks 47.73 XLM in fees for this, and at most 5 XLM is paid, so nothing was signed or sent",
  });
  assert.equal(sent.length, 0);
});

// Found on 2026-12-24 (SRV-08): the reconciler offered 100 stroops for its
// place in a ledger, the least there is, and was left out with everybody else
// who did when a ledger had no room.
test("a signer that offers more for its place in a ledger offers that in the transaction and in the fee bump, and every other the least there is", async () => {
  const OFFER = 100_000n;
  for (const [asks, places] of [[500n, 1n], [MAX_PLAIN_FEE, 2n]] as const) {
    const { chain, sent } = chainAsking(asks);
    const costs = asks + places * OFFER;
    await chain.invoke(payingAtMost(Keypair.random(), costs, OFFER.toString()), VAULT, "next_invoice_id");
    const refused: unknown = await chain.invoke(payingAtMost(Keypair.random(), costs - 1n, OFFER.toString()), VAULT, "next_invoice_id").catch((error: unknown) => error);
    assert.ok(refused instanceof FeeTooHigh && refused.fee === costs, "what is offered counts as part of the price");
    await chain.invoke(payingAtMost(Keypair.random(), costs), VAULT, "next_invoice_id");
    await chain.invoke(Keypair.random(), VAULT, "next_invoice_id");
    assert.deepEqual(sent.map(({ fee }) => BigInt(fee) - asks), [places * OFFER, places * INCLUSION, places * INCLUSION]);
    const inner = sent.map((one) => (isFeeBump(one) ? BigInt(one.innerTransaction.fee) : null));
    assert.deepEqual(inner, places === 1n ? [null, null, null] : [OFFER, INCLUSION, INCLUSION]);
  }
});

// Found on 2026-12-24 (SRV-11): Node waits five minutes for an answer, and a
// settlement asks several questions in the one queue that all vaults share.
test("a question to an RPC that takes the connection and says nothing ends after twenty seconds", async (t) => {
  // The system takes the connection, whether this has got round to it or not.
  const sockets: Socket[] = [];
  const silent = createServer((socket) => void sockets.push(socket.on("error", () => {})));
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    silent.close();
  });
  const real = AbortSignal.timeout.bind(AbortSignal);
  const limits: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    limits.push(ms);
    return real(50);
  });
  const chain = new Chain(`https://127.0.0.1:${(silent.address() as AddressInfo).port}`);
  let waiting: NodeJS.Timeout | undefined;
  const later = new Promise<string>((resolve) => (waiting = setTimeout(resolve, 3000, "still waiting")));
  const said = await Promise.race([chain.now().then(() => "an answer", (error: unknown) => String(error)), later]);
  clearTimeout(waiting);
  assert.match(said, /timeout of 20000 ?ms exceeded/);
  assert.deepEqual(limits, [20_000]);
});

test("whether an account's own key still approves a contract call by itself is read off the ledger", async () => {
  const account = Keypair.random();
  const [u32, u64] = [(value: number) => Buffer.from([0, 0, 0, value]), Buffer.alloc(8, 1)];
  /** An account as the ledger keeps it: its own key's weight, and what a low, a medium and a high operation take. */
  const entryWith = (thresholds: number[]) =>
    xdr.LedgerEntryData.fromXDR(
      Buffer.concat([u32(0), u32(0), account.rawPublicKey(), u64, u64, u32(0), u32(0), u32(0), u32(0), Buffer.from(thresholds), u32(0), u32(0)]),
    );
  const { chain } = chainAsking(500n);
  const asked: string[] = [];
  const says = (entries: unknown[]) => {
    const getLedgerEntries = async (key: xdr.LedgerKey) => (asked.push(key.toXDR("base64")), { latestLedger: 100, entries });
    Object.assign(chain.server, { getLedgerEntries });
    return chain.signsAlone(account.publicKey());
  };
  const answers = [[1, 0, 0, 0], [1, 1, 1, 1], [2, 9, 2, 9], [1, 0, 2, 0], [0, 0, 0, 0], [0, 0, 1, 0]].map((thresholds) => [{ val: entryWith(thresholds) }]);
  const found: boolean[] = [];
  for (const entries of answers) found.push(await says(entries));
  assert.deepEqual(found, [true, true, true, false, false, false]);
  // An account that is not there has nothing in it that speaks against its key.
  assert.equal(await says([]), true);
  assert.deepEqual([...new Set(asked)], [xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: account.xdrAccountId() })).toXDR("base64")]);
});

test("a transaction that failed in its ledger is told apart from one that never got into any", async () => {
  const { chain, sent } = chainAsking(500n);
  Object.assign(chain.server, { getTransaction: async () => ({ status: "FAILED", ledger: 101 }) });
  const failed: unknown = await chain.invoke(Keypair.random(), VAULT, "settle").catch((error: unknown) => error);
  assert.ok(failed instanceof FailedInLedger);
  const hash = hex((sent[0] as Signable).hash());
  assert.deepEqual([failed.hash, failed.ledger, failed.message], [hash, 101, `Transaction ${hash} failed in ledger 101`]);
});
