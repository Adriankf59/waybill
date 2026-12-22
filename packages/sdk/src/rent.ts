// Rent. Every entry a contract stores is paid up to some ledger. A vault
// carries its own instance and code on when a call finds them running low,
// and whoever made that call pays for both. The code is by far the larger
// part, and on a network that holds more contract data than its target
// (testnet since 22 Dec 2026) one day of it costs more than an invoice is
// worth. Carrying them on ahead of time takes that off the vault's users.
//
// Extending an entry and paying into an account need nobody's permission, so
// nothing here takes a key. The money is the testnet faucet's.
import { Buffer } from "buffer";
import { Address, Asset, Contract, Keypair, Networks, Operation, scValToNative, xdr } from "@stellar/stellar-sdk";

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

export interface Lifetime {
  /** The vault's instance and its code. Vaults that run the same code share that entry. */
  entries: xdr.LedgerKey[];
  /** Ledgers until the first of them runs out. */
  left: number;
}

const codeEntry = (hash: xdr.Hash) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash }));

async function lifetimeOfEntries(chain: Chain, entries: xdr.LedgerKey[]): Promise<Lifetime> {
  const { entries: live, latestLedger } = await chain.server.getLedgerEntries(...entries);
  const until = live.map((entry) => entry.liveUntilLedgerSeq ?? 0);
  // An archived entry is not served at all, which leaves nothing of its time.
  return { entries, left: until.length < entries.length ? 0 : Math.max(0, Math.min(...until) - latestLedger) };
}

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

/** What carrying `lifetime` on to `days` costs now, in stroops. 0 when it already lasts that long. */
export async function extensionPrice(chain: Chain, lifetime: Lifetime, days: number): Promise<bigint> {
  const target = days * LEDGERS_PER_DAY;
  if (target <= lifetime.left) return 0n;
  // Any address will do: an extension asks for nobody's signature but the payer's.
  return chain.price(Keypair.random().publicKey(), Operation.extendFootprintTtl({ extendTo: target }), lifetime.entries);
}

type Log = (line: string) => void;
const quiet: Log = () => undefined;

async function carryOn(chain: Chain, what: string, lifetime: Lifetime, days: number, log: Log): Promise<void> {
  const cost = await extensionPrice(chain, lifetime, days);
  for (const extendTo of extensionSteps(lifetime.left, days * LEDGERS_PER_DAY, cost, FAUCET_BUDGET)) {
    const receipt = await chain.submit(await faucetAccount(chain), Operation.extendFootprintTtl({ extendTo }), lifetime.entries);
    log(`Extended ${what} to ${(extendTo / LEDGERS_PER_DAY).toFixed(1)} days: ${receipt.hash}`);
  }
}

/** Pays for a vault's instance and code up to `days` from now, out of new faucet accounts. */
export async function extendLifetime(chain: Chain, contractId: string, days: number, log: Log = quiet): Promise<void> {
  await carryOn(chain, contractId, await lifetimeOf(chain, contractId), days, log);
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
