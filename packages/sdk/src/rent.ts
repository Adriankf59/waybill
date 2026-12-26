// Rent. Every entry a contract stores is paid up to some ledger. A vault
// carries its own instance and code on when a call finds them running low,
// and whoever made that call pays for both. The code is by far the larger
// part, and on a network that holds more contract data than its target
// (testnet since 22 Dec 2026) one day of it costs more than an invoice is
// worth. Carrying them on ahead of time takes that off the vault's users.
//
// Each invoice is an entry of its own, which the vault carries on only when
// the invoice changes. One that was paid changes no more, and runs out within
// 30 days. The RPC was seen to answer for an entry that has run out all the
// same (testnet, 24 Dec 2026). To not depend on that, anyone can carry it on
// before it does, in the same way.
//
// Extending an entry and paying into an account need nobody's permission, so
// nothing here takes a key. The money is the testnet faucet's.
import { Buffer } from "buffer";
import { Address, Asset, Contract, Keypair, nativeToScVal, Networks, Operation, scValToNative, xdr } from "@stellar/stellar-sdk";

import { type Chain, ContractError } from "./chain.ts";
import { Vault } from "./vault.ts";

/** Ledgers in a day at five seconds each, as the contract counts them. */
export const LEDGERS_PER_DAY = 17_280;
/** Below this the vault extends itself (`TTL_THRESHOLD` in `contracts/invoice_vault`). */
export const VAULT_EXTENDS_BELOW_DAYS = 29;

/** What the faucet puts into a new account, in stroops. */
const FAUCET = 100_000_000_000n;
/**
 * The most one faucet account is asked to pay for. The rest covers a price
 * that rises between the quote and the transaction, and its own reserve.
 */
const FAUCET_BUDGET = 85_000_000_000n;
/** What the asset contract answers when asked about an account that does not exist. */
const ACCOUNT_MISSING = 6;
/** Invoices looked at, or carried on, together. The RPC takes 200 entries in one question, and testnet 400 in one transaction. */
const INVOICES_AT_ONCE = 100;

export interface Lifetime {
  /** The vault's instance and its code. Vaults that run the same code share that entry. */
  entries: xdr.LedgerKey[];
  /** Ledgers until the first of them runs out. */
  left: number;
}

const codeEntry = (hash: xdr.Hash) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash }));

/** The entry a vault keeps an invoice in: `DataKey::Invoice` in the contract's `types.rs`. */
const invoiceEntry = (vaultId: string, invoiceId: bigint) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(vaultId).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Invoice"), nativeToScVal(invoiceId, { type: "u64" })]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );

/**
 * How many ledgers each of `entries` is still paid for. 0 for one that has run
 * out, which the RPC serves with an end of 0, and for one that never was.
 */
async function leftOf(chain: Chain, entries: xdr.LedgerKey[]): Promise<number[]> {
  const { entries: found, latestLedger } = await chain.server.getLedgerEntries(...entries);
  const until = new Map(found.map((entry) => [entry.key.toXDR("base64"), entry.liveUntilLedgerSeq ?? 0]));
  return entries.map((entry) => Math.max(0, (until.get(entry.toXDR("base64")) ?? 0) - latestLedger));
}

const lifetimeOfEntries = async (chain: Chain, entries: xdr.LedgerKey[]): Promise<Lifetime> => ({ entries, left: Math.min(...(await leftOf(chain, entries))) });

/** How long `contractId`'s instance and code are paid for. */
export async function lifetimeOf(chain: Chain, contractId: string): Promise<Lifetime> {
  const instance = new Contract(contractId).getFootprint();
  const found = await chain.server.getLedgerEntries(instance);
  const value = found.entries[0]?.val;
  if (value?.type !== "contractData" || value.contractData.val.type !== "scvContractInstance") {
    throw new Error(`No contract ${contractId} on this network`);
  }
  const { executable } = value.contractData.val.instance;
  if (executable.type !== "contractExecutableWasm") throw new Error(`${contractId} runs no uploaded code`);
  return lifetimeOfEntries(chain, [instance, codeEntry(executable.wasmHash)]);
}

/** How many ledgers the vault's entry of each of these invoices is still paid for. 0 for one that has run out, or was never opened. */
export async function invoicesLeft(chain: Chain, vaultId: string, invoiceIds: bigint[]): Promise<Map<bigint, number>> {
  const left = new Map<bigint, number>();
  for (let at = 0; at < invoiceIds.length; at += INVOICES_AT_ONCE) {
    const some = invoiceIds.slice(at, at + INVOICES_AT_ONCE);
    const ledgers = await leftOf(chain, some.map((id) => invoiceEntry(vaultId, id)));
    for (const [index, id] of some.entries()) left.set(id, ledgers[index] ?? 0);
  }
  return left;
}

/**
 * The most ledgers ahead that this network lets an entry be paid for. Its
 * setting counts in the ledger where that is done, and an extension does not,
 * so one that asks for all of it is refused as malformed. A simulation does
 * not say so: it gives a price for that one like for any other.
 */
export async function longestLifetime(chain: Chain): Promise<number> {
  const key = xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingStateArchival }));
  const { entries } = await chain.server.getLedgerEntries(key);
  const value = entries[0]?.val;
  if (value?.type !== "configSetting" || value.configSetting.type !== "configSettingStateArchival") {
    throw new Error("The RPC does not say how long this network lets an entry be paid for");
  }
  return value.configSetting.stateArchivalSettings.maxEntryTtl - 1;
}

/** `days` from now in ledgers, or as many as the network allows when those are fewer. */
const targetOf = async (chain: Chain, days: number) => Math.min(days * LEDGERS_PER_DAY, await longestLifetime(chain));

/**
 * The lifetimes to extend to on the way from `left` to `target`, one
 * transaction each, so that none costs more than `budget`. Rent is charged
 * per ledger added, so steps of one length cost the same.
 */
export function extensionSteps(left: number, target: number, cost: bigint, budget: bigint): number[] {
  if (target <= left) return [];
  const count = Math.max(1, Number((cost + budget - 1n) / budget));
  return Array.from({ length: count }, (_, i) => left + Math.ceil(((target - left) * (i + 1)) / count));
}

/** A new account with the faucet's money in it. The faucet is testnet's: nowhere else is XLM free. */
async function faucetAccount(chain: Chain): Promise<Keypair> {
  if (chain.networkPassphrase !== Networks.TESTNET) throw new Error("Only testnet has a faucet to pay from");
  const keypair = Keypair.random();
  await chain.fund(keypair.publicKey());
  return keypair;
}

/** What carrying `lifetime` on to `target` ledgers from now costs, in stroops. */
async function priceTo(chain: Chain, { entries, left }: Lifetime, target: number): Promise<bigint> {
  if (target <= left) return 0n;
  // Any address will do: an extension asks for nobody's signature but the payer's.
  return chain.price(Keypair.random().publicKey(), Operation.extendFootprintTtl({ extendTo: target }), entries);
}

/** What carrying `lifetime` on to `days` costs now, in stroops. 0 when it already lasts that long. */
export const extensionPrice = async (chain: Chain, lifetime: Lifetime, days: number): Promise<bigint> => priceTo(chain, lifetime, await targetOf(chain, days));

type Log = (line: string) => void;
const quiet: Log = () => undefined;

async function carryOn(chain: Chain, what: string, lifetime: Lifetime, days: number, log: Log): Promise<void> {
  const target = await targetOf(chain, days);
  const cost = await priceTo(chain, lifetime, target);
  for (const extendTo of extensionSteps(lifetime.left, target, cost, FAUCET_BUDGET)) {
    const receipt = await chain.submit(await faucetAccount(chain), Operation.extendFootprintTtl({ extendTo }), lifetime.entries);
    log(`Extended ${what} to ${(extendTo / LEDGERS_PER_DAY).toFixed(1)} days: ${receipt.hash}`);
  }
}

/** Pays for a vault's instance and code up to `days` from now, or as far as the network allows, out of new faucet accounts. */
export async function extendLifetime(chain: Chain, contractId: string, days: number, log: Log = quiet): Promise<void> {
  await carryOn(chain, contractId, await lifetimeOf(chain, contractId), days, log);
}

/**
 * The same for the entries of these invoices. One that has run out is left
 * alone: an extension of it is paid for and changes nothing.
 */
export async function extendInvoices(chain: Chain, vaultId: string, invoiceIds: bigint[], days: number, log: Log = quiet): Promise<void> {
  const left = [...(await invoicesLeft(chain, vaultId, invoiceIds))].filter(([, ledgers]) => ledgers > 0);
  for (let at = 0; at < left.length; at += INVOICES_AT_ONCE) {
    const some = left.slice(at, at + INVOICES_AT_ONCE);
    const [first, last] = [some[0]?.[0], some.at(-1)?.[0]];
    const lifetime = { entries: some.map(([id]) => invoiceEntry(vaultId, id)), left: Math.min(...some.map(([, ledgers]) => ledgers)) };
    await carryOn(chain, some.length === 1 ? `invoice ${first}` : `${some.length} invoices from ${first} to ${last}`, lifetime, days, log);
  }
}

/**
 * Puts a build of the contract on testnet and pays for its storage up to
 * `days` from now, out of new faucet accounts, so that neither falls to the
 * first vault made from it. Null, with nothing sent, when the upload alone
 * asks more than one account can pay: it cannot be paid for in parts.
 */
export async function storeCode(chain: Chain, wasm: Buffer, days: number, log: Log = quiet): Promise<Buffer | null> {
  const cost = await chain.price(Keypair.random().publicKey(), Operation.uploadContractWasm({ wasm }));
  if (cost > FAUCET_BUDGET) return null;
  const wasmHash = await Vault.upload(chain, await faucetAccount(chain), wasm);
  const code = codeEntry(xdr.Hash.fromXDR(wasmHash));
  await carryOn(chain, `the code ${wasmHash.toString("hex").slice(0, 12)}…`, await lifetimeOfEntries(chain, [code]), days, log);
  return wasmHash;
}

/** XLM that `account` holds, in stroops. */
export async function xlmOf(chain: Chain, account: string): Promise<bigint> {
  try {
    const raw = await chain.read(Asset.native().contractId(chain.networkPassphrase), "balance", new Address(account).toScVal());
    return BigInt(scValToNative(raw) as bigint);
  } catch (error) {
    if (error instanceof ContractError && error.code === ACCOUNT_MISSING) throw new Error(`There is no account ${account} on this network`);
    throw error;
  }
}

/** Brings `account` up to at least `keep` stroops by merging new faucet accounts into it. */
export async function topUp(chain: Chain, account: string, keep: bigint, log: Log = quiet): Promise<void> {
  for (let held = await xlmOf(chain, account); held < keep; held += FAUCET) {
    const receipt = await chain.submitClassic(await faucetAccount(chain), [Operation.accountMerge({ destination: account })]);
    log(`Added 10,000 test XLM to ${account}: ${receipt.hash}`);
  }
}
