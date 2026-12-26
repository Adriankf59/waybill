/**
 * The demo, on Stellar testnet and from nothing:
 *
 *   npm run demo            both acts, about three minutes
 *   npm run demo:outage     the second act alone, about a minute and a half
 *
 * The first act is the vault by itself. It makes fresh throwaway accounts,
 * deploys a new vault, opens invoices, pays them the way a customer would
 * (plain transfers to `W…` addresses), lets the reconciler settle them, tries
 * to cheat, and audits the result. The second act (`scripts/outage.ts`) puts
 * a shop on top of it: an order is paid while the shop's server is closed, and
 * ships once it is started again.
 *
 * Every transaction is printed with a link, so each step can be checked on an
 * explorer. It ends with a scoreboard, and with exit code 1 when a row of it
 * did not hold.
 *
 * No key and no setting is read, and nothing is kept: the accounts exist only
 * for this run.
 */
import { existsSync, readFileSync } from "node:fs";
import { Address, Asset, Keypair, nativeToScVal, scValToNative } from "@stellar/stellar-sdk";

import { errorText } from "../packages/reconciler/src/errors.ts";
import { reconcileOnce, type Outcome } from "../packages/reconciler/src/reconcile.ts";
import { formatUnits, reconcileLines, verifyLines } from "../packages/reconciler/src/report.ts";
import { verify } from "../packages/reconciler/src/verify.ts";
import {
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
import { allHeld, type Check, heldLine, Scorecard, scoreLines, scoreWidth, verdict } from "../packages/shop/src/act.ts";
import { outageAct, SERVICE_LIMITS } from "./outage.ts";
import { contractLink, sleep, Testnet, txLink, withLink } from "./testnet.ts";

const WASM_PATH = new URL("../target/wasm32v1-none/release/invoice_vault.wasm", import.meta.url);
const FEE_BPS = 50; // 0.5%
const XLM_UNIT = 10_000_000n;
const xlm = (whole: number) => BigInt(whole) * XLM_UNIT;

const say = (line: string) => console.log(line);
const chain = new Testnet(say);
const XLM = Asset.native().contractId(chain.networkPassphrase);

/* ------------------------------------------------------------- first act */

/** The step that is under way, for when the act ends in it. */
let doing = "";

function step(title: string) {
  doing = title;
  say(`\n${title}`);
}

function done(label: string, receipt: Receipt) {
  say(`  ${label}\n    ${txLink(receipt.hash)}`);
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

type Settled = Extract<Outcome, { kind: "settled" }>;

/**
 * What the reconciler settles of everything paid up to ledger `through`. It
 * takes one pass, or a few when the node that answers is a ledger behind the
 * one that confirmed the last payment. In the demo nothing should stop one.
 */
async function settleUpTo(through: number, vault: Vault, reconciler: Keypair, since: number): Promise<Settled[]> {
  const settled: Settled[] = [];
  for (let passes = 1; ; passes++) {
    const report = await reconcileOnce(vault, reconciler, since);
    if (report.stopped !== null) throw report.stopped.error;
    say(reconcileLines(report).join("\n"));
    const fresh = report.outcomes.filter((outcome): outcome is Settled => outcome.kind === "settled");
    for (const { hash } of fresh) say(`    ${txLink(hash)}`);
    settled.push(...fresh);
    if (report.scannedTo >= through) return settled;
    if (passes === 20) throw new Error(`the RPC does not get to ledger ${through}`);
    await sleep(1000);
  }
}

/**
 * Makes a call that the vault is expected to refuse, and says why it did. The
 * RPC runs the vault's code on it first, as before any transaction, and that
 * is as far as such a call gets.
 */
async function expectRefusal(label: string, attempt: () => Promise<unknown>): Promise<string> {
  try {
    await attempt();
  } catch (error) {
    if (error instanceof ContractError) {
      const why = VAULT_ERRORS[error.code] ?? "not one of the vault's own errors";
      say(`  ${label}\n    refused by the vault's code when simulated on testnet: ${why} (#${error.code}). Nothing was sent`);
      return why;
    }
    throw error;
  }
  throw new Error(`"${label}" should have been refused, but went through`);
}

type Promised = "paidOut" | "once" | "refused" | "audit";

/** The vault by itself. Ends early, and says in which step, when one does not get through. */
async function vaultAct(): Promise<Check[]> {
  const card = new Scorecard<Promised>({
    paidOut: "two invoices, paid by plain transfers",
    once: "a third pass over the ledger",
    refused: "three forged reports",
    audit: "the vault's books, from the ledger",
  });
  try {
    await playVault(card);
  } catch (error) {
    say(`\n  The first act ends here, in "${doing}": ${errorText(error)}`);
  }
  return card.checks;
}

async function playVault(card: Scorecard<Promised>) {
  step("1. Accounts (new, funded by friendbot)");
  const owner = Keypair.random();
  const reconciler = Keypair.random();
  const payer = Keypair.random();
  const payout = Keypair.random();
  const feeRecipient = Keypair.random();
  const checkout = Keypair.random();
  const roles = { owner, reconciler, payer, payout, "fee recipient": feeRecipient, "checkout key": checkout };
  await Promise.all(Object.values(roles).map((keypair) => chain.fund(keypair.publicKey())));
  for (const [role, keypair] of Object.entries(roles)) say(`  ${role.padEnd(13)} ${keypair.publicKey()}`);

  step("2. Vault");
  // Storage is paid for up front, from accounts of its own. Otherwise a vault
  // carries itself on out of the account of whoever calls it next, and while
  // testnet's rent is high that is more than the owner here has.
  const PAID_DAYS = VAULT_EXTENDS_BELOW_DAYS + 1;
  const extended = (line: string) => say(`  ${withLink(line)}`);
  const local = existsSync(WASM_PATH);
  const stored = local ? await storeCode(chain, readFileSync(WASM_PATH), PAID_DAYS, extended) : null;
  const wasmHash = stored ?? Buffer.from(PUBLISHED_WASM_HASH, "hex");
  if (stored !== null) {
    say(`  code: built locally, uploaded (hash ${wasmHash.toString("hex")})`);
  } else {
    say(
      local
        ? `  code: storing your local build costs more test XLM than the faucet gives an account right now, so using the copy already on testnet`
        : `  code: no local build found, using the copy already on testnet`,
    );
    say(`        (hash ${PUBLISHED_WASM_HASH}${local ? "" : "; run `stellar contract build` to use your own"})`);
  }
  const { vault, receipt: deployed } = await Vault.deploy(chain, owner, wasmHash, {
    owner: owner.publicKey(),
    payout: payout.publicKey(),
    reconciler: reconciler.publicKey(),
    feeRecipient: feeRecipient.publicKey(),
    feeBps: FEE_BPS,
  });
  done(`deployed ${vault.id}`, deployed);
  await extendLifetime(chain, vault.id, PAID_DAYS, extended);
  const payoutBefore = await balance(payout.publicKey());
  const feeBefore = await balance(feeRecipient.publicKey());
  // Nothing about this vault is older than the vault, so that is where every reading of the ledger starts.
  const settle = (through: Receipt) => settleUpTo(through.ledger, vault, reconciler, deployed.ledger);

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
  const part = await pay(payer, depositAddress(vault.id, second), xlm(10));
  done(`10 XLM to invoice ${second} (part)`, part);
  say(`  vault now holds ${formatUnits(await balance(vault.id))} XLM, all of it unallocated: ${formatUnits(await vault.unallocated(XLM))}`);

  step("5. Reconciler pass 1: reads the transfer events and reports them");
  const settled = await settle(part);

  step("6. Payer sends the rest, plus a transfer to a number that names no invoice");
  done(`15 XLM to invoice ${second} (rest)`, await pay(payer, depositAddress(vault.id, second), xlm(15)));
  const stray = await pay(payer, depositAddress(vault.id, 999n), xlm(2));
  done("2 XLM to number 999 (no such invoice)", stray);

  step("7. Reconciler pass 2: resumes from the cursor stored in the vault");
  settled.push(...(await settle(stray)));

  step("8. Reconciler pass 3, with nothing paid since the last one");
  await card.judge("once", async () => {
    const more = await settle(stray);
    return verdict(`${settled.length} settled by the first two, ${more.length} by the third`, {
      "there were three to settle": settled.length !== 3,
      "it found one more": more.length !== 0,
    });
  });

  step("9. A dishonest reconciler tries to cheat");
  await card.judge("refused", async () => {
    const cursor = (await vault.cursor()) as Position;
    const later: Position = { toid: cursor.toid + 1n, event: 0 };
    const farAhead: Position = { toid: 1n << 63n, event: 0 };
    const reasons = [
      await expectRefusal(`claims 5 XLM arrived for invoice ${third} (only the stray 2 XLM is unaccounted for)`, () =>
        vault.settle(reconciler, later, third, xlm(5)),
      ),
      await expectRefusal(`reports the last settled event again, for invoice ${third}`, () =>
        vault.settle(reconciler, cursor, third, xlm(1)),
      ),
      // The stray 2 XLM would cover this one. Accepted, it would leave the cursor
      // ahead of every transfer still to come.
      await expectRefusal(`reports 1 XLM for invoice ${third} from a ledger far in the future`, () =>
        vault.settle(reconciler, farAhead, third, xlm(1)),
      ),
    ];
    return verdict(`refused in simulation, none sent: ${reasons.join(", ")}`, {
      "not for the reasons they should be": reasons.join() !== "ExceedsUnallocated,StaleCursor,FutureCursor",
    });
  });

  step("10. Owner sends the stray 2 XLM back to the payer");
  done("withdraw_unallocated", await vault.withdrawUnallocated(owner, XLM, payer.publicKey(), xlm(2)));

  step("11. Verify: replay the ledger and audit the vault's books (no key needed)");
  await card.judge("audit", async () => {
    const report = await verify(vault, deployed.ledger);
    say(verifyLines(report).join("\n"));
    return verdict(`${report.transfers} transfers in, ${report.settlements} settlements, ${report.ok ? "no" : "a"} mismatch`, {
      "the books do not match the ledger": !report.ok,
      "not all of the vault's history was in view": !report.complete,
    });
  });

  step("Result");
  await card.judge("paidOut", async () => {
    const net = (await balance(payout.publicKey())) - payoutBefore;
    const fee = (await balance(feeRecipient.publicKey())) - feeBefore;
    say(`  payout address received  ${formatUnits(net)} XLM`);
    say(`  fee recipient received   ${formatUnits(fee)} XLM (${FEE_BPS / 100}%)`);
    say(`  left in the vault        ${formatUnits(await balance(vault.id))} XLM`);
    say(`  vault  ${contractLink(vault.id)}`);
    return verdict(`35 XLM in, ${formatUnits(net)} to the merchant, ${formatUnits(fee)} fee`, {
      "that is not all of it": net + fee !== xlm(35),
    });
  });
  if (allHeld(card.checks)) say("\nTwo invoices paid and released, one still open, nothing unaccounted for.");
}

/* ------------------------------------------------------------- both acts */

const OFFLINE = "The outage without a network: npm run demo:recovery:testnet (a recorded testnet payment, a simulated outage), and npm test.";

function elapsed(): string {
  const seconds = Math.round(process.uptime());
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

// What package.json asks for. An older Node gets some way without it, and then ends with a reason that is no help.
const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 12)) {
  say(`The demo needs Node 22.12 or newer, and this is ${process.version}.`);
  process.exit(1);
}

// The demo takes no settings. What is set for a real service, its key above all, is not for this one.
for (const name of Object.keys(process.env)) if (name.startsWith("WAYBILL_")) delete process.env[name];
Object.assign(process.env, SERVICE_LIMITS);

const both = process.argv[2] !== "outage";
say(`Waybill demo on Stellar testnet. ${both ? "Two acts, about three minutes" : "About a minute and a half"}, longer when testnet is slow.`);
try {
  await chain.reach();
} catch (error) {
  say(`\nTestnet cannot be reached from here (${errorText(error)}), and this demo runs on it.\n${OFFLINE}`);
  process.exit(1);
}

// Its accounts, its vault and its servers take half a minute to make. The first act has that to spare.
const outage = outageAct(chain, say);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void outage.close().finally(() => process.exit(130)));
}

const board: { title: string; checks: Check[] }[] = [];
if (both) {
  say("\nFIRST ACT: the vault by itself");
  board.push({ title: "The vault by itself", checks: await vaultAct() });
}
say(`\n${both ? "SECOND ACT: a" : "A"} paid order while the shop's server is down`);
board.push({ title: "A paid order while the shop's server is down", checks: await outage.play() });

const checks = board.flatMap((act) => act.checks);
const held = allHeld(checks);
say("\nScoreboard");
for (const act of board) say(`${act.title}\n${scoreLines(act.checks, scoreWidth(checks)).join("\n")}`);
say(`\n${heldLine(checks)}, on Stellar testnet, in ${elapsed()}.`);
if (!held) {
  say(
    outage.putOff()
      ? "The service put the payment off, for the reason above. That can take hours to pass, and until then another run would most likely end the same."
      : "If a step above did not reach testnet, or ran out of time: that passes, so run it once more.",
  );
}
say(OFFLINE);
// Everything is closed by now. All that can be left is a request of a step that was given up, and nobody waits for it.
process.stdout.write("", () => process.exit(held ? 0 : 1));
