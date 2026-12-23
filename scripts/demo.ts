/**
 * The whole Waybill flow on Stellar testnet, from nothing:
 *
 *   npm run demo
 *
 * It makes fresh throwaway accounts, deploys a new vault, opens invoices, pays
 * them the way a customer would (plain transfers to `W…` addresses), lets the
 * reconciler settle them, tries to cheat, and audits the result. Every
 * transaction hash is printed so each step can be checked on an explorer.
 *
 * No keys are read or written; the accounts exist only for this run.
 */
import { existsSync, readFileSync } from "node:fs";
import { Address, Asset, Keypair, nativeToScVal, scValToNative } from "@stellar/stellar-sdk";

import { reconcileOnce, type ReconcileReport } from "../packages/reconciler/src/reconcile.ts";
import { formatUnits, reconcileLines, verifyLines } from "../packages/reconciler/src/report.ts";
import { verify } from "../packages/reconciler/src/verify.ts";
import {
  Chain,
  ContractError,
  depositAddress,
  extendLifetime,
  PUBLISHED_WASM_HASH,
  storeCode,
  Vault,
  VAULT_ERRORS,
  VAULT_EXTENDS_BELOW_DAYS,
  type Position,
  type Receipt,
} from "../packages/sdk/src/index.ts";

const WASM_PATH = new URL("../target/wasm32v1-none/release/invoice_vault.wasm", import.meta.url);
const FEE_BPS = 50; // 0.5%
const XLM_UNIT = 10_000_000n;
const xlm = (whole: number) => BigInt(whole) * XLM_UNIT;

const chain = new Chain();
const XLM = Asset.native().contractId(chain.networkPassphrase);
const hashes: [string, string][] = [];

function step(title: string) {
  console.log(`\n${title}`);
}

function done(label: string, receipt: Receipt) {
  hashes.push([label, receipt.hash]);
  console.log(`  ${label}\n    tx ${receipt.hash}`);
}

async function balance(holder: string): Promise<bigint> {
  return BigInt(scValToNative(await chain.read(XLM, "balance", new Address(holder).toScVal())));
}

/** What a customer's wallet does: an ordinary token transfer. */
function pay(payer: Keypair, to: string, amount: bigint): Promise<Receipt> {
  return chain.invoke(
    payer,
    XLM,
    "transfer",
    new Address(payer.publicKey()).toScVal(),
    new Address(to).toScVal(),
    nativeToScVal(amount, { type: "i128" }),
  );
}

/** Runs a call that the vault is expected to refuse, and says why it did. */
async function expectRefusal(label: string, attempt: () => Promise<unknown>) {
  try {
    await attempt();
  } catch (error) {
    if (error instanceof ContractError) {
      console.log(`  ${label}\n    refused by the vault: ${VAULT_ERRORS[error.code]} (#${error.code})`);
      return;
    }
    throw error;
  }
  throw new Error(`"${label}" should have been refused, but went through`);
}

/** The report of a pass that got to the last transfer. In the demo nothing should stop one. */
function wholePass(report: ReconcileReport): ReconcileReport {
  if (report.stopped !== null) throw report.stopped.error;
  return report;
}

console.log("Waybill demo on Stellar testnet");

step("1. Accounts (new, funded by friendbot)");
const owner = Keypair.random();
const reconciler = Keypair.random();
const payer = Keypair.random();
const payout = Keypair.random();
const feeRecipient = Keypair.random();
const checkout = Keypair.random();
const roles = { owner, reconciler, payer, payout, "fee recipient": feeRecipient, "checkout key": checkout };
await Promise.all(Object.values(roles).map((keypair) => chain.fund(keypair.publicKey())));
for (const [role, keypair] of Object.entries(roles)) {
  console.log(`  ${role.padEnd(13)} ${keypair.publicKey()}`);
}

step("2. Vault");
// Storage is paid for up front, from accounts of its own. Otherwise a vault
// carries itself on out of the account of whoever calls it next, and while
// testnet's rent is high that is more than the owner here has.
const PAID_DAYS = VAULT_EXTENDS_BELOW_DAYS + 1;
const say = (line: string) => console.log(`  ${line}`);
const local = existsSync(WASM_PATH);
const stored = local ? await storeCode(chain, readFileSync(WASM_PATH), PAID_DAYS, say) : null;
const wasmHash = stored ?? Buffer.from(PUBLISHED_WASM_HASH, "hex");
if (stored !== null) {
  console.log(`  code: built locally, uploaded (hash ${wasmHash.toString("hex")})`);
} else {
  console.log(
    local
      ? `  code: storing your local build costs more test XLM than the faucet gives an account right now, so using the copy already on testnet`
      : `  code: no local build found, using the copy already on testnet`,
  );
  console.log(`        (hash ${PUBLISHED_WASM_HASH}${local ? "" : "; run `stellar contract build` to use your own"})`);
}
const { vault, receipt: deployed } = await Vault.deploy(chain, owner, wasmHash, {
  owner: owner.publicKey(),
  payout: payout.publicKey(),
  reconciler: reconciler.publicKey(),
  feeRecipient: feeRecipient.publicKey(),
  feeBps: FEE_BPS,
});
done(`deployed ${vault.id}`, deployed);
await extendLifetime(chain, vault.id, PAID_DAYS, say);
const payoutBefore = await balance(payout.publicKey());
const feeBefore = await balance(feeRecipient.publicKey());

step("3. Owner opens two invoices; a shop's checkout key opens the third");
const metaHash = Buffer.alloc(32, 7); // stands in for the hash of the invoice document
const invoiceIds: bigint[] = [];
for (const amount of [xlm(10), xlm(25)]) {
  const { invoiceId, receipt } = await vault.createInvoice(owner, { asset: XLM, amount, metaHash });
  invoiceIds.push(invoiceId);
  done(`invoice ${invoiceId}: ${formatUnits(amount)} XLM → ${depositAddress(vault.id, invoiceId)}`, receipt);
}
// The checkout key can open invoices and nothing else, so it is the key a
// shop's server would hold instead of the owner's.
done("owner names the checkout key", await vault.setInvoicer(owner, checkout.publicKey()));
{
  const { invoiceId, receipt } = await vault.issueInvoice(checkout, { asset: XLM, amount: xlm(5), metaHash });
  invoiceIds.push(invoiceId);
  done(`invoice ${invoiceId}: 5 XLM, opened by the checkout key → ${depositAddress(vault.id, invoiceId)}`, receipt);
}
const [first, second, third] = invoiceIds as [bigint, bigint, bigint];

step("4. Payer sends plain transfers; the vault is never called");
done(`10 XLM to invoice ${first} (in full)`, await pay(payer, depositAddress(vault.id, first), xlm(10)));
done(`10 XLM to invoice ${second} (part)`, await pay(payer, depositAddress(vault.id, second), xlm(10)));
console.log(
  `  vault now holds ${formatUnits(await balance(vault.id))} XLM, ` +
    `all of it unallocated: ${formatUnits(await vault.unallocated(XLM))}`,
);

step("5. Reconciler pass 1: reads the transfer events and reports them");
const pass1 = wholePass(await reconcileOnce(vault, reconciler));
console.log(reconcileLines(pass1).join("\n"));
for (const outcome of pass1.outcomes) {
  if (outcome.kind === "settled") hashes.push([`settle invoice ${outcome.invoiceId}`, outcome.hash]);
}

step("6. Payer sends the rest, plus a transfer to a number that names no invoice");
done(`15 XLM to invoice ${second} (rest)`, await pay(payer, depositAddress(vault.id, second), xlm(15)));
done("2 XLM to number 999 (no such invoice)", await pay(payer, depositAddress(vault.id, 999n), xlm(2)));

step("7. Reconciler pass 2: resumes from the cursor stored in the vault");
const pass2 = wholePass(await reconcileOnce(vault, reconciler));
console.log(reconcileLines(pass2).join("\n"));
for (const outcome of pass2.outcomes) {
  if (outcome.kind === "settled") hashes.push([`settle invoice ${outcome.invoiceId}`, outcome.hash]);
}

step("8. Reconciler pass 3: nothing is settled twice");
console.log(reconcileLines(wholePass(await reconcileOnce(vault, reconciler))).join("\n"));

step("9. A dishonest reconciler tries to cheat");
const cursor = (await vault.cursor()) as Position;
const later: Position = { toid: cursor.toid + 1n, event: 0 };
await expectRefusal(`claims 5 XLM arrived for invoice ${third} (only the stray 2 XLM is unaccounted for)`, () =>
  vault.settle(reconciler, later, third, xlm(5)),
);
await expectRefusal(`reports the last settled event again, for invoice ${third}`, () =>
  vault.settle(reconciler, cursor, third, xlm(1)),
);
// The stray 2 XLM would cover this one. Accepted, it would leave the cursor
// ahead of every transfer still to come.
const farAhead: Position = { toid: 1n << 63n, event: 0 };
await expectRefusal(`reports 1 XLM for invoice ${third} from a ledger far in the future`, () =>
  vault.settle(reconciler, farAhead, third, xlm(1)),
);
step("10. Owner sends the stray 2 XLM back to the payer");
done("withdraw_unallocated", await vault.withdrawUnallocated(owner, XLM, payer.publicKey(), xlm(2)));

step("11. Verify: replay the ledger and audit the vault's books (no key needed)");
const report = await verify(vault);
console.log(verifyLines(report).join("\n"));

step("Result");
const net = (await balance(payout.publicKey())) - payoutBefore;
const fee = (await balance(feeRecipient.publicKey())) - feeBefore;
console.log(`  payout address received  ${formatUnits(net)} XLM`);
console.log(`  fee recipient received   ${formatUnits(fee)} XLM (${FEE_BPS / 100}%)`);
console.log(`  left in the vault        ${formatUnits(await balance(vault.id))} XLM`);
console.log(`  vault  https://stellar.expert/explorer/testnet/contract/${vault.id}`);
console.log("\nTransactions");
for (const [label, hash] of hashes) {
  console.log(`  ${label}\n    https://stellar.expert/explorer/testnet/tx/${hash}`);
}

if (!report.ok || net + fee !== xlm(35)) {
  console.error("\nDemo finished with unexpected results.");
  process.exit(1);
}
console.log("\nDone: two invoices paid and released, one still open, nothing unaccounted for.");
