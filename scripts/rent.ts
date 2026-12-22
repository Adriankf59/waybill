/**
 * What a vault's storage costs on this network, and keeping it paid for:
 *
 *   npm run rent -- --vault <id> [--account <G…> …]          reads, sends nothing; exits 1 when something runs low
 *   npm run rent -- --vault <id> [--account <G…> …] --send   testnet only: carries the vault on, tops the accounts up
 *
 * `--account` names an account that pays for calls to the vault, such as a
 * shop's checkout key or the reconciler. `--days` (45) is how far the vault
 * is paid for, `--keep` (3000) how much XLM each account should hold.
 *
 * It takes no key. Anyone may extend a contract's entries and pay into an
 * account, and the money is the testnet faucet's.
 */
import { parseArgs } from "node:util";
import { Asset, Networks, StrKey } from "@stellar/stellar-sdk";

import {
  Chain,
  extendLifetime,
  extensionPrice,
  LEDGERS_PER_DAY,
  lifetimeOf,
  MAX_PLAIN_FEE,
  topUp,
  Vault,
  VAULT_EXTENDS_BELOW_DAYS,
  xlmOf,
} from "../packages/sdk/src/index.ts";

/** Carried on this many days before the vault would do it itself, so that a missed run is not noticed. */
const MARGIN_DAYS = 3;
/** The longest a network pays an entry up to is 180 days. */
const MAX_DAYS = 180;
const LOW_DAYS = VAULT_EXTENDS_BELOW_DAYS + MARGIN_DAYS;

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    vault: { type: "string" },
    account: { type: "string", multiple: true, default: [] },
    days: { type: "string", default: "45" },
    keep: { type: "string", default: "3000" },
    send: { type: "boolean", default: false },
  },
});
if (values.vault === undefined || !StrKey.isValidContract(values.vault)) {
  fail("Usage: npm run rent -- --vault <contract id> [--account <G…> …] [--days 45] [--keep 3000] [--send]");
}
for (const account of values.account) if (!StrKey.isValidEd25519PublicKey(account)) fail(`Not an account: ${account}`);
const days = Number(values.days);
if (!Number.isInteger(days) || days <= LOW_DAYS || days > MAX_DAYS) fail(`--days must be a whole number from ${LOW_DAYS + 1} to ${MAX_DAYS}.`);
if (!/^\d{1,7}$/.test(values.keep)) fail("--keep must be a whole number of XLM.");
const keep = BigInt(values.keep) * 10_000_000n;

const chain = new Chain(process.env.WAYBILL_RPC_URL, process.env.WAYBILL_NETWORK_PASSPHRASE);
if (values.send && chain.networkPassphrase !== Networks.TESTNET) fail("--send pays from the testnet faucet, so it works on testnet only.");
const vault = new Vault(chain, values.vault);
const xlm = (stroops: bigint) => `${(Number(stroops) / 1e7).toFixed(2)} XLM`;

/** Prints how things stand and says whether something runs low. */
async function look(): Promise<{ short: boolean; poor: string[] }> {
  const lifetime = await lifetimeOf(chain, vault.id);
  const short = lifetime.left < LOW_DAYS * LEDGERS_PER_DAY;
  console.log(`${vault.id}: paid for ${(lifetime.left / LEDGERS_PER_DAY).toFixed(1)} more days${short ? ", which is low" : ""}`);
  console.log(`  below ${VAULT_EXTENDS_BELOW_DAYS} days the vault carries itself on, and whoever calls it next pays`);
  if (short) console.log(`  to ${days} days: ${xlm(await extensionPrice(chain, lifetime, days))} now`);
  const price = await vault.invoicePrice(Asset.native().contractId(chain.networkPassphrase));
  console.log(`  one more invoice: ${xlm(price)} in fees now${price > MAX_PLAIN_FEE ? ", paid through a fee bump" : ""}`);

  const poor: string[] = [];
  for (const account of values.account) {
    const held = await xlmOf(chain, account);
    if (held < keep) poor.push(account);
    console.log(`${account}: ${xlm(held)}${held < keep ? `, less than ${values.keep}` : ""}`);
  }
  return { short, poor };
}

const before = await look();
if (!before.short && before.poor.length === 0) process.exit(0);
if (!values.send) {
  console.log("Add --send to put this right from the testnet faucet.");
  process.exit(1);
}
const log = (line: string) => console.log(line);
if (before.short) await extendLifetime(chain, vault.id, days, log);
for (const account of before.poor) await topUp(chain, account, keep, log);
const after = await look();
process.exit(after.short || after.poor.length > 0 ? 1 : 0);
