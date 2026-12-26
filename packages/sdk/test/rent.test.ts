// Carrying a vault's storage on, and the accounts that pay for its calls.
// No network: the ledger, the prices and the faucet are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Contract, hash, Keypair, nativeToScVal, Networks, Operation, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";

import { Chain, ContractError, extendLifetime, extensionPrice, extensionSteps, LEDGERS_PER_DAY, lifetimeOf, storeCode, topUp, xlmOf } from "../src/index.ts";
import { extendInvoices, invoicesLeft, longestLifetime } from "../src/rent.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const XLM = 10_000_000n;
const LEDGER = 6_000_000;
const b64 = (key: xdr.LedgerKey) => key.toXDR("base64");
const until = (days: number) => ({ liveUntilLedgerSeq: LEDGER + days * LEDGERS_PER_DAY });

const instanceKey = new Contract(VAULT).getFootprint();
const wasmHash = xdr.Hash.fromXDR(Buffer.alloc(32, 3));
const codeKey = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash }));
const settingsKey = xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingStateArchival }));
/** Testnet's state archival settings, as its RPC gave them on 24 Dec 2026: an entry lasts 3,110,400 ledgers at most, which is 180 days. */
const SETTINGS = "AAAACAAAAAoAL3YAAAAC0AAB2IAAAAAAAAAEvwAAAAAAAAl+AAAD6AAAAB4AAABAAAehIAAAAAc=";
const LONGEST = 3_110_400;

/** An invoice's entry, spelled out as Soroban keeps `DataKey::Invoice(id)`: the variant's name and the number, in a vector. */
const invoiceKey = (id: bigint) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: xdr.ScAddress.scAddressTypeContract(xdr.ContractId.fromXDR(StrKey.decodeContract(VAULT))),
      key: nativeToScVal(["Invoice", id], { type: ["symbol", "u64"] }),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );

interface Days {
  /** Days that the vault's two entries are paid for. Null for one that has run out. */
  instance: number;
  code: number | null;
  /** The same for its invoices, by number. */
  invoices?: Record<string, number | null>;
}

/** What testnet asks, in stroops, for an extension that adds nothing: the transaction is paid for all the same. */
const FEE = 5_953n;
/** What a day of an entry costs, in XLM. For the code, about what testnet asked on 23 Dec 2026; the rest is small beside it. */
const dayOf = (key: xdr.LedgerKey) => (key.type === "contractCode" ? 750n : b64(key) === b64(instanceKey) ? 0n : 10n);

/** A chain with a vault on it. It answers, asks prices and refuses as testnet does. */
function ledgerWith({ instance, code, invoices = {} }: Days, { passphrase, longest = LONGEST }: { passphrase?: string; longest?: number } = {}) {
  const chain = new Chain("https://rpc.invalid", passphrase);
  // An entry that has run out is still served, with an end of 0.
  const ends = (days: number | null) => (days === null ? { liveUntilLedgerSeq: 0 } : until(days));
  const settings = xdr.LedgerEntryData.fromXDR(SETTINGS, "base64");
  assert.ok(settings.type === "configSetting" && settings.configSetting.type === "configSettingStateArchival");
  const { stateArchivalSettings } = settings.configSetting;
  const held = new Map<string, { val?: unknown; liveUntilLedgerSeq?: number }>([
    [b64(settingsKey), { val: longest === LONGEST ? settings : { type: "configSetting", configSetting: { type: "configSettingStateArchival", stateArchivalSettings: { ...stateArchivalSettings, maxEntryTtl: longest } } } }],
    [
      b64(instanceKey),
      { ...ends(instance), val: { type: "contractData", contractData: { val: { type: "scvContractInstance", instance: { executable: { type: "contractExecutableWasm", wasmHash } } } } } },
    ],
    [b64(codeKey), ends(code)],
    ...Object.entries(invoices).map(([id, days]) => [b64(invoiceKey(BigInt(id))), ends(days)] as const),
  ]);
  const calls = { funded: [] as string[], extended: [] as { by: string; to: number; entries: string[] }[], merged: [] as { by: string; into: string }[] };
  Object.assign(chain.server, {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      assert.ok(keys.length <= 200, "more keys than the RPC takes in one question");
      // In an order of its own: each entry says which one it is.
      return { latestLedger: LEDGER, entries: keys.filter((key) => held.has(b64(key))).map((key) => ({ key, ...held.get(b64(key)) })).reverse() };
    },
  });
  const receipt = { hash: "ab".repeat(32), ledger: LEDGER, returnValue: undefined };
  const extendTo = (operation: xdr.Operation) => (Operation.fromXDRObject(operation) as { extendTo: number }).extendTo;
  Object.assign(chain, {
    fund: async (account: string) => void calls.funded.push(account),
    // Any lifetime gets a price, also one the network will refuse.
    price: async (_source: string, operation: xdr.Operation, entries: xdr.LedgerKey[]) =>
      entries.reduce((sum, key) => {
        const added = extendTo(operation) - Math.max(0, (held.get(b64(key))?.liveUntilLedgerSeq ?? 0) - LEDGER);
        return sum + (BigInt(Math.max(0, added)) * dayOf(key) * XLM) / BigInt(LEDGERS_PER_DAY);
      }, FEE),
    submit: async (source: Keypair, operation: xdr.Operation, entries: xdr.LedgerKey[]) => {
      if (extendTo(operation) > longest - 1) throw new Error("extendFootprintTtlMalformed");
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
  return { chain, calls, held };
}

test("a vault lasts as long as the first of its two entries, and not at all once one has run out", async () => {
  const { chain, held } = ledgerWith({ instance: 40, code: 28 });
  const lifetime = await lifetimeOf(chain, VAULT);
  assert.equal(lifetime.left, 28 * LEDGERS_PER_DAY);
  assert.deepEqual(lifetime.entries.map(b64), [b64(instanceKey), b64(codeKey)]);
  held.delete(b64(codeKey));
  assert.equal((await lifetimeOf(chain, VAULT)).left, 0);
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

// On 24 Dec 2026 `--days 180` ended in EXTEND_FOOTPRINT_TTL_MALFORMED on testnet, after the simulation had named a price for it.
test("an extension stops where the network's own limit is, one ledger short of what its settings say", async () => {
  const { chain, calls } = ledgerWith({ instance: 178, code: 178 });
  assert.equal(await longestLifetime(chain), LONGEST - 1);
  await extendLifetime(chain, VAULT, 180);
  assert.deepEqual(calls.extended.map(({ to }) => to), [180 * LEDGERS_PER_DAY - 1]);

  // The limit is read from the network and not known here: another one may have another. What it costs is asked for the same end.
  const shorter = ledgerWith({ instance: 28, code: 28 }, { longest: 30 * LEDGERS_PER_DAY });
  await extendLifetime(shorter.chain, VAULT, 180);
  assert.deepEqual(shorter.calls.extended.map(({ to }) => to), [30 * LEDGERS_PER_DAY - 1]);
  const lifetime = await lifetimeOf(shorter.chain, VAULT);
  assert.equal(await extensionPrice(shorter.chain, lifetime, 180), ((2n * 17_280n - 1n) * 750n * XLM) / 17_280n + FEE);

  // What lasts as long as it can is left alone, and costs nothing.
  const full = ledgerWith({ instance: 30 - 1 / LEDGERS_PER_DAY, code: 30 }, { longest: 30 * LEDGERS_PER_DAY });
  await extendLifetime(full.chain, VAULT, 180);
  assert.equal(full.calls.funded.length, 0);
  assert.equal(await extensionPrice(full.chain, await lifetimeOf(full.chain, VAULT), 180), 0n);

  // A network that does not say is not guessed at, and nothing is spent on it.
  const silent = ledgerWith({ instance: 28, code: 28 });
  silent.held.delete(b64(settingsKey));
  await assert.rejects(extendLifetime(silent.chain, VAULT, 45), /does not say how long/);
  assert.equal(silent.calls.funded.length, 0);
});

test("invoices are carried on in entries of their own, and one that has run out is not paid for", async () => {
  const { chain, calls } = ledgerWith({ instance: 100, code: 100, invoices: { 1: 20, 2: null, 3: 27.5 } });
  // The key as the contract has it: DataKey::Invoice(u64), kept in persistent storage.
  const key = invoiceKey(3n);
  assert.ok(key.type === "contractData");
  assert.deepEqual([scValToNative(key.contractData.key), key.contractData.durability.name], [["Invoice", 3n], "persistent"]);

  const left = await invoicesLeft(chain, VAULT, [1n, 2n, 3n, 9n]);
  assert.deepEqual([...left], [[1n, 20 * LEDGERS_PER_DAY], [2n, 0], [3n, 27.5 * LEDGERS_PER_DAY], [9n, 0]]);

  const lines: string[] = [];
  await extendInvoices(chain, VAULT, [1n, 2n, 3n, 9n], 180, (line) => lines.push(line)); // 312.5 days at 10 XLM: one account pays that
  assert.deepEqual(calls.extended, [{ by: calls.funded[0], to: LONGEST - 1, entries: [b64(invoiceKey(1n)), b64(invoiceKey(3n))] }]);
  assert.deepEqual(lines, [`Extended 2 invoices from 1 to 3 to 180.0 days: ${"ab".repeat(32)}`]);

  await extendInvoices(chain, VAULT, [3n], 45, (line) => lines.push(line));
  assert.deepEqual([calls.extended.at(-1)?.to, lines.at(-1)], [45 * LEDGERS_PER_DAY, `Extended invoice 3 to 45.0 days: ${"ab".repeat(32)}`]);

  const spent = calls.funded.length;
  await extendInvoices(chain, VAULT, [2n, 9n], 180);
  await extendInvoices(chain, VAULT, [], 180);
  await extendInvoices(chain, VAULT, [1n, 3n], 15);
  assert.deepEqual([calls.funded.length, calls.extended.length], [spent, spent]);
});

test("a vault's invoices go a hundred to a transaction, and each one once", async () => {
  const ids = Array.from({ length: 250 }, (_, index) => BigInt(index + 1));
  const { chain, calls } = ledgerWith({ instance: 100, code: 100, invoices: Object.fromEntries(ids.map((id) => [id, 25])) });
  assert.equal((await invoicesLeft(chain, VAULT, ids)).size, 250);
  await extendInvoices(chain, VAULT, ids, 30); // 5 days at 10 XLM, a hundred times over: 5,000 XLM
  assert.deepEqual(calls.extended.map(({ entries }) => entries.length), [100, 100, 50]);
  assert.deepEqual(calls.extended.flatMap(({ entries }) => entries), ids.map((id) => b64(invoiceKey(id))));
  assert.deepEqual(calls.extended.map(({ by }) => by), calls.funded);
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
  const { chain, calls } = ledgerWith({ instance: 28, code: 28, invoices: { 1: 20 } }, { passphrase: Networks.PUBLIC });
  await assert.rejects(extendLifetime(chain, VAULT, 45), /Only testnet has a faucet/);
  await assert.rejects(extendInvoices(chain, VAULT, [1n], 45), /Only testnet has a faucet/);
  Object.assign(chain, { read: async () => nativeToScVal(0n, { type: "i128" }) });
  await assert.rejects(topUp(chain, Keypair.random().publicKey(), XLM), /Only testnet has a faucet/);
  assert.deepEqual([calls.funded.length, calls.extended.length, calls.merged.length], [0, 0, 0]);
});

/** A chain that asks `upload` for storing a build, which it then keeps for seven days, as testnet does. */
function ledgerTaking(wasm: Buffer, upload: bigint, passphrase?: string) {
  const { chain, calls, held } = ledgerWith({ instance: 45, code: 45 }, { passphrase });
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: xdr.Hash.fromXDR(Buffer.from(hash(wasm))) }));
  const uploads: string[] = [];
  const isUpload = (operation: xdr.Operation) => (Operation.fromXDRObject(operation) as { type: string }).type === "invokeHostFunction";
  const { submit, price } = chain as unknown as {
    submit: (source: Keypair, operation: xdr.Operation, entries: xdr.LedgerKey[]) => Promise<unknown>;
    price: (source: string, operation: xdr.Operation, entries: xdr.LedgerKey[]) => Promise<bigint>;
  };
  Object.assign(chain, {
    price: async (source: string, operation: xdr.Operation, entries: xdr.LedgerKey[]) => (isUpload(operation) ? upload : price(source, operation, entries)),
    submit: async (source: Keypair, operation: xdr.Operation, entries: xdr.LedgerKey[]) => {
      if (!isUpload(operation)) return submit(source, operation, entries);
      uploads.push(source.publicKey());
      held.set(b64(key), until(7));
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
