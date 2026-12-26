/**
 * What a vault's storage costs on this network, and keeping it paid for:
 *
 *   npm run rent -- --vault <id> [--account <G…> …]          reads, sends nothing; exits 1 when something runs low
 *   npm run rent -- --vault <id> [--account <G…> …] --send   testnet only: carries the vault on, tops the accounts up
 *
 * `--account` names an account that pays for calls to the vault, such as a
 * shop's checkout key or the reconciler. `--invoice <number>`, as often as
 * there are numbers, or `--invoices all` looks after invoices as well: each is
 * an entry of its own, and one that was paid runs out within 30 days unless
 * someone carries it on. `--days` (45) is how far what runs low is paid for,
 * 180 at most, `--keep` (3000) how much XLM each account should hold.
 *
 * It takes no key. Anyone may extend a contract's entries and pay into an
 * account, and the money is the testnet faucet's.
 */
import { parseArgs } from "node:util";
import { Asset, Networks, StrKey } from "@stellar/stellar-sdk";

import { Chain, MAX_PLAIN_FEE, Vault } from "../packages/sdk/src/index.ts";
import {
  extendInvoices,
  extendLifetime,
  extensionPrice,
  invoicesLeft,
  LEDGERS_PER_DAY,
  lifetimeOf,
  topUp,
  VAULT_EXTENDS_BELOW_DAYS,
  xlmOf,
} from "../packages/sdk/src/rent.ts";

/** Carried on this many days before the vault would do it itself, so that a missed run is not noticed. */
const MARGIN_DAYS = 3;
/** Stellar's networks pay an entry up to 180 days, less a ledger, and `rent.ts` asks this one for its own limit. */
const MAX_DAYS = 180;
const LOW_DAYS = VAULT_EXTENDS_BELOW_DAYS + MARGIN_DAYS;
/** Invoices that still get a line each. More than these are summed up in one. */
const LISTED = 10;
const USAGE = "Usage: npm run rent -- --vault <contract id> [--account <G…> …] [--invoice <number> … | --invoices all] [--days 45] [--keep 3000] [--send]";

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function asked() {
  try {
    return parseArgs({
      options: {
        vault: { type: "string" },
        account: { type: "string", multiple: true, default: [] },
        invoice: { type: "string", multiple: true, default: [] },
        invoices: { type: "string" },
        days: { type: "string", default: "45" },
        keep: { type: "string", default: "3000" },
        send: { type: "boolean", default: false },
      },
    }).values;
  } catch (error) {
    fail(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  }
}

const values = asked();
if (values.vault === undefined || !StrKey.isValidContract(values.vault)) fail(USAGE);
for (const account of values.account) if (!StrKey.isValidEd25519PublicKey(account)) fail(`Not an account: ${account}`);
for (const number of values.invoice) if (!/^[1-9]\d{0,18}$/.test(number)) fail(`Not an invoice's number: ${number}`);
if (values.invoices !== undefined && (values.invoices !== "all" || values.invoice.length > 0)) fail("Either --invoices all, or --invoice <number> for each one.");
const days = Number(values.days);
if (!Number.isInteger(days) || days <= LOW_DAYS || days > MAX_DAYS) fail(`--days must be a whole number from ${LOW_DAYS + 1} to ${MAX_DAYS}.`);
if (!/^\d{1,7}$/.test(values.keep)) fail("--keep must be a whole number of XLM.");
const keep = BigInt(values.keep) * 10_000_000n;

const chain = new Chain(process.env.WAYBILL_RPC_URL, process.env.WAYBILL_NETWORK_PASSPHRASE);
if (values.send && chain.networkPassphrase !== Networks.TESTNET) fail("--send pays from the testnet faucet, so it works on testnet only.");
const vault = new Vault(chain, values.vault);
const xlm = (stroops: bigint) => `${(Number(stroops) / 1e7).toFixed(2)} XLM`;
const inDays = (ledgers: number) => (ledgers / LEDGERS_PER_DAY).toFixed(1);
const isLow = (ledgers: number) => ledgers < LOW_DAYS * LEDGERS_PER_DAY;

/** The numbers of the invoices to look after. */
async function invoicesAsked(): Promise<bigint[]> {
  if (values.invoices === undefined && values.invoice.length === 0) return [];
  const next = await vault.nextInvoiceId();
  if (values.invoices === "all") return Array.from({ length: Number(next) - 1 }, (_, index) => BigInt(index + 1));
  const numbers = [...new Set(values.invoice)].map(BigInt);
  for (const number of numbers) if (number >= next) fail(`The vault has no invoice ${number}. The next one it opens is ${next}.`);
  return numbers;
}

/** What there is to say about the invoices: a line for each of a few, and one for many. */
function invoiceLines(left: Map<bigint, number>): string[] {
  if (left.size <= LISTED) {
    return [...left].map(([id, ledgers]) => {
      if (ledgers === 0) return `  invoice ${id}: has run out, and an extension does not bring it back`;
      return `  invoice ${id}: paid for ${inDays(ledgers)} more days${isLow(ledgers) ? ", which is low" : ""}`;
    });
  }
  const ledgers = [...left.values()];
  const [gone, low] = [ledgers.filter((one) => one === 0).length, ledgers.filter((one) => one > 0 && isLow(one)).length];
  const first = Math.min(...ledgers.filter((one) => one > 0));
  return [`  ${left.size} invoices: ${low} low, ${gone} have run out${Number.isFinite(first) ? `, and the next to do so has ${inDays(first)} more days` : ""}`];
}

/** Prints how things stand and says what runs low. */
async function look(invoices: bigint[]): Promise<{ short: boolean; due: bigint[]; gone: boolean; poor: string[] }> {
  const lifetime = await lifetimeOf(chain, vault.id);
  const short = isLow(lifetime.left);
  console.log(`${vault.id}: paid for ${inDays(lifetime.left)} more days${short ? ", which is low" : ""}`);
  console.log(`  below ${VAULT_EXTENDS_BELOW_DAYS} days the vault carries itself on, and whoever calls it next pays`);
  if (short) console.log(`  to ${days} days: ${xlm(await extensionPrice(chain, lifetime, days))} now`);
  const price = await vault.invoicePrice(Asset.native().contractId(chain.networkPassphrase));
  console.log(`  one more invoice: ${xlm(price)} in fees now${price > MAX_PLAIN_FEE ? ", paid through a fee bump" : ""}`);

  const left = await invoicesLeft(chain, vault.id, invoices);
  for (const line of invoiceLines(left)) console.log(line);
  const due = invoices.filter((id) => isLow(left.get(id) ?? 0) && left.get(id) !== 0);

  const poor: string[] = [];
  for (const account of values.account) {
    const held = await xlmOf(chain, account);
    if (held < keep) poor.push(account);
    console.log(`${account}: ${xlm(held)}${held < keep ? `, less than ${values.keep}` : ""}`);
  }
  return { short, due, gone: [...left.values()].includes(0), poor };
}

const invoices = await invoicesAsked();
const before = await look(invoices);
const canHelp = before.short || before.due.length > 0 || before.poor.length > 0;
if (!canHelp) process.exit(before.gone ? 1 : 0);
if (!values.send) {
  console.log("Add --send to put this right from the testnet faucet.");
  process.exit(1);
}
const log = (line: string) => console.log(line);
if (before.short) await extendLifetime(chain, vault.id, days, log);
await extendInvoices(chain, vault.id, before.due, days, log);
for (const account of before.poor) await topUp(chain, account, keep, log);
const after = await look(invoices);
process.exit(after.short || after.due.length > 0 || after.gone || after.poor.length > 0 ? 1 : 0);
