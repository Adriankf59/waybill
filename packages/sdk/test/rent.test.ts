// Carrying a vault's storage on, and the accounts that pay for its calls.
// No network: the ledger, the prices and the faucet are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Contract, hash, Keypair, nativeToScVal, Networks, Operation, xdr } from "@stellar/stellar-sdk";

import { Chain, ContractError, extendLifetime, extensionSteps, LEDGERS_PER_DAY, lifetimeOf, storeCode, topUp, xlmOf } from "../src/index.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const XLM = 10_000_000n;
const LEDGER = 6_000_000;
const b64 = (key: xdr.LedgerKey) => key.toXDR("base64");

const instanceKey = new Contract(VAULT).getFootprint();
const wasmHash = xdr.Hash.fromXDR(Buffer.alloc(32, 3));
const codeKey = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash }));

/** A chain on which the vault's instance and code have these many days left; null for an entry the network has archived. */
function ledgerWith(days: { instance: number; code: number | null }, passphrase?: string) {
  const chain = new Chain("https://rpc.invalid", passphrase);
  const val = {
    type: "contractData",
    contractData: { val: { type: "scvContractInstance", instance: { executable: { type: "contractExecutableWasm", wasmHash } } } },
  };
  const until = new Map([
    [b64(instanceKey), LEDGER + days.instance * LEDGERS_PER_DAY],
    ...(days.code === null ? [] : [[b64(codeKey), LEDGER + days.code * LEDGERS_PER_DAY] as const]),
  ]);
  const calls = { funded: [] as string[], extended: [] as { by: string; to: number; entries: string[] }[], merged: [] as { by: string; into: string }[] };
  Object.assign(chain.server, {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: LEDGER,
      entries: keys.filter((key) => until.has(b64(key))).map((key) => ({ key, val, liveUntilLedgerSeq: until.get(b64(key)) })),
    }),
  });
  const receipt = { hash: "ab".repeat(32), ledger: LEDGER, returnValue: undefined };
  const extendTo = (operation: xdr.Operation) => (Operation.fromXDRObject(operation) as { extendTo: number }).extendTo;
  Object.assign(chain, {
    fund: async (account: string) => void calls.funded.push(account),
    // 750 XLM a day, about what testnet asked for this vault's code on 23 Dec 2026.
    price: async (_source: string, operation: xdr.Operation) =>
      (BigInt(extendTo(operation)) * 750n * XLM) / BigInt(LEDGERS_PER_DAY) - BigInt(Math.min(days.instance, days.code ?? 0)) * 750n * XLM,
    submit: async (source: Keypair, operation: xdr.Operation, entries: xdr.LedgerKey[]) => {
      calls.extended.push({ by: source.publicKey(), to: extendTo(operation), entries: entries.map(b64) });
      return receipt;
    },
    submitClassic: async (source: Keypair, operations: xdr.Operation[]) => {
      const merge = Operation.fromXDRObject(operations[0] as xdr.Operation) as { type: string; destination: string };
      assert.deepEqual([operations.length, merge.type], [1, "accountMerge"]);
      calls.merged.push({ by: source.publicKey(), into: merge.destination });
      return receipt;
    },
  });
  return { chain, calls };
}

test("a vault lasts as long as the first of its two entries, and not at all without one", async () => {
  const { chain } = ledgerWith({ instance: 40, code: 28 });
  const lifetime = await lifetimeOf(chain, VAULT);
  assert.equal(lifetime.left, 28 * LEDGERS_PER_DAY);
  assert.deepEqual(lifetime.entries.map(b64), [b64(instanceKey), b64(codeKey)]);
  assert.equal((await lifetimeOf(ledgerWith({ instance: 40, code: null }).chain, VAULT)).left, 0);

  const empty = new Chain("https://rpc.invalid");
  Object.assign(empty.server, { getLedgerEntries: async () => ({ latestLedger: LEDGER, entries: [] }) });
  await assert.rejects(lifetimeOf(empty, VAULT), /No contract C/);
});

test("an extension is cut into equal steps, none dearer than one account can pay", () => {
  assert.deepEqual(extensionSteps(100, 400, 90n, 100n), [400]);
  assert.deepEqual(extensionSteps(100, 400, 100n, 100n), [400]);
  assert.deepEqual(extensionSteps(100, 400, 101n, 100n), [250, 400]);
  assert.deepEqual(extensionSteps(100, 400, 300n, 100n), [200, 300, 400]);
  assert.deepEqual(extensionSteps(0, 10, 0n, 100n), [10]);
  assert.deepEqual(extensionSteps(400, 400, 0n, 100n), []);
  assert.deepEqual(extensionSteps(500, 400, 0n, 100n), []);
});

test("carrying a vault on is paid by new faucet accounts, one a step", async () => {
  const { chain, calls } = ledgerWith({ instance: 28, code: 28 });
  const lines: string[] = [];
  await extendLifetime(chain, VAULT, 45, (line) => lines.push(line)); // 17 days at 750 XLM: 12,750 XLM

  assert.deepEqual(calls.extended.map(({ to }) => to / LEDGERS_PER_DAY), [36.5, 45]);
  assert.deepEqual(calls.extended.map(({ by }) => by), calls.funded);
  assert.equal(new Set(calls.funded).size, 2);
  for (const { entries } of calls.extended) assert.deepEqual(entries, [b64(instanceKey), b64(codeKey)]);
  assert.equal(lines.length, 2);

  const enough = ledgerWith({ instance: 45, code: 60 });
  await extendLifetime(enough.chain, VAULT, 45);
  assert.deepEqual([enough.calls.funded.length, enough.calls.extended.length], [0, 0]);
});

test("an account is topped up until it holds enough, and left alone when it does", async () => {
  const account = Keypair.random().publicKey();
  const { chain, calls } = ledgerWith({ instance: 45, code: 45 });
  const holds = (stroops: bigint) => Object.assign(chain, { read: async () => nativeToScVal(stroops, { type: "i128" }) });

  holds(500n * XLM);
  assert.equal(await xlmOf(chain, account), 500n * XLM);
  await topUp(chain, account, 12_000n * XLM);
  assert.deepEqual(calls.merged.map(({ into }) => into), [account, account]);
  assert.deepEqual(calls.merged.map(({ by }) => by), calls.funded);

  holds(12_000n * XLM);
  await topUp(chain, account, 12_000n * XLM);
  assert.equal(calls.merged.length, 2);
});

test("an account that does not exist is said to be missing, not empty", async () => {
  const account = Keypair.random().publicKey();
  const { chain, calls } = ledgerWith({ instance: 45, code: 45 });
  Object.assign(chain, {
    read: async () => {
      throw new ContractError(6, "HostError: Error(Contract, #6)"); // as testnet's asset contract answers
    },
  });
  await assert.rejects(topUp(chain, account, XLM), new RegExp(`no account ${account}`));
  assert.equal(calls.funded.length, 0);
});

test("nothing is paid for off testnet, where there is no faucet", async () => {
  const { chain, calls } = ledgerWith({ instance: 28, code: 28 }, Networks.PUBLIC);
  await assert.rejects(extendLifetime(chain, VAULT, 45), /Only testnet has a faucet/);
  Object.assign(chain, { read: async () => nativeToScVal(0n, { type: "i128" }) });
  await assert.rejects(topUp(chain, Keypair.random().publicKey(), XLM), /Only testnet has a faucet/);
  assert.deepEqual([calls.funded.length, calls.extended.length, calls.merged.length], [0, 0, 0]);
});

/** A chain that asks `upload` for storing `wasm`, which it then keeps for seven days, as testnet does. */
function ledgerTaking(wasm: Buffer, upload: bigint, passphrase?: string) {
  const { chain, calls } = ledgerWith({ instance: 45, code: 45 }, passphrase);
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: xdr.Hash.fromXDR(Buffer.from(hash(wasm))) }));
  const uploads: string[] = [];
  Object.assign(chain.server, {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: LEDGER,
      entries: keys.filter((asked) => uploads.length > 0 && b64(asked) === b64(key)).map((asked) => ({ key: asked, liveUntilLedgerSeq: LEDGER + 7 * LEDGERS_PER_DAY })),
    }),
  });
  const isUpload = (operation: xdr.Operation) => (Operation.fromXDRObject(operation) as { type: string }).type === "invokeHostFunction";
  const { submit } = chain as unknown as { submit: (source: Keypair, operation: xdr.Operation, entries: xdr.LedgerKey[]) => Promise<unknown> };
  Object.assign(chain, {
    price: async (_source: string, operation: xdr.Operation) =>
      isUpload(operation) ? upload : ((BigInt((Operation.fromXDRObject(operation) as unknown as { extendTo: number }).extendTo) / BigInt(LEDGERS_PER_DAY)) - 7n) * 750n * XLM,
    submit: async (source: Keypair, operation: xdr.Operation, entries: xdr.LedgerKey[]) => {
      if (!isUpload(operation)) return submit(source, operation, entries);
      uploads.push(source.publicKey());
      return { hash: "cd".repeat(32), ledger: LEDGER, returnValue: undefined };
    },
  });
  return { chain, calls, uploads, key };
}

test("a build is stored and paid for up front, each part by a faucet account of its own", async () => {
  const wasm = Buffer.from("a build of the contract");
  const { chain, calls, uploads, key } = ledgerTaking(wasm, 5_897n * XLM);
  const stored = await storeCode(chain, wasm, 30); // from 7 days to 30 at 750 XLM: 17,250 XLM
  assert.equal(stored?.toString("hex"), Buffer.from(hash(wasm)).toString("hex"));
  assert.deepEqual(calls.extended.map(({ entries }) => entries), Array.from({ length: 3 }, () => [b64(key)]));
  assert.equal(calls.extended.at(-1)?.to, 30 * LEDGERS_PER_DAY);
  assert.deepEqual([...uploads, ...calls.extended.map(({ by }) => by)], calls.funded);
  assert.equal(new Set(calls.funded).size, 4);
});

test("a build whose upload one account cannot pay for is not stored, and nothing is spent on it", async () => {
  const wasm = Buffer.from("a build of the contract");
  const { chain, calls, uploads } = ledgerTaking(wasm, 9_000n * XLM);
  assert.equal(await storeCode(chain, wasm, 30), null);
  assert.deepEqual([calls.funded.length, uploads.length, calls.extended.length], [0, 0, 0]);

  const elsewhere = ledgerTaking(wasm, 1n, Networks.PUBLIC);
  await assert.rejects(storeCode(elsewhere.chain, wasm, 30), /Only testnet has a faucet/);
  assert.equal(elsewhere.uploads.length, 0);
});
