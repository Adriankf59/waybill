/**
 * waybill reconcile --vault <id> [--from-ledger <n>] [--watch]
 * waybill verify    --vault <id> [--from-ledger <n>]
 *
 * Settings come from the environment:
 *   WAYBILL_RECONCILER_SECRET   reconciler's secret key (reconcile only)
 *   WAYBILL_RPC_URL             defaults to the public testnet RPC
 *   WAYBILL_NETWORK_PASSPHRASE  defaults to testnet
 */
import { parseArgs } from "node:util";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

import { Chain, positionKey, Vault } from "../../sdk/src/index.ts";
import { reconcileOnce } from "./reconcile.ts";
import { reconcileLines, verifyLines } from "./report.ts";
import { verify } from "./verify.ts";

const WATCH_INTERVAL_MS = 5000;
const USAGE = `Usage:
  npm run reconcile -- --vault <contract id> [--from-ledger <n>] [--watch]
  npm run verify    -- --vault <contract id> [--from-ledger <n>]`;

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    vault: { type: "string" },
    "from-ledger": { type: "string" },
    watch: { type: "boolean", default: false },
  },
});

const command = positionals[0];
const vaultId = values.vault ?? process.env.WAYBILL_VAULT;
if (vaultId === undefined || !StrKey.isValidContract(vaultId)) {
  fail(`Missing or invalid --vault.\n\n${USAGE}`);
}
const fromLedger = Number(values["from-ledger"] ?? 0);
if (!Number.isInteger(fromLedger) || fromLedger < 0) fail("--from-ledger must be a ledger number.");

const chain = new Chain(process.env.WAYBILL_RPC_URL, process.env.WAYBILL_NETWORK_PASSPHRASE);
const vault = new Vault(chain, vaultId);

if (command === "verify") {
  const report = await verify(vault, fromLedger);
  console.log(verifyLines(report).join("\n"));
  process.exit(report.ok ? 0 : 1);
}

if (command === "reconcile") {
  const secret = process.env.WAYBILL_RECONCILER_SECRET;
  if (secret === undefined || !StrKey.isValidEd25519SecretSeed(secret)) {
    fail("Set WAYBILL_RECONCILER_SECRET to the reconciler's secret key.");
  }
  const reconciler = Keypair.fromSecret(secret);

  // A skipped transfer stays after the cursor and is looked at again on every
  // pass. In watch mode it is printed only the first time.
  const alreadyPrinted = new Set<string>();
  for (;;) {
    try {
      const report = await reconcileOnce(vault, reconciler, fromLedger);
      const fresh = report.outcomes.filter(
        (outcome) => !alreadyPrinted.has(positionKey(outcome.transfer.position)),
      );
      for (const outcome of fresh) alreadyPrinted.add(positionKey(outcome.transfer.position));
      if (!values.watch || fresh.length > 0) {
        console.log(reconcileLines({ ...report, outcomes: fresh }).join("\n"));
      }
    } catch (error) {
      // In watch mode a failed pass is retried; the next one starts again
      // from the vault's cursor.
      if (!values.watch) throw error;
      console.error(`Pass failed, retrying: ${error instanceof Error ? error.message : error}`);
    }
    if (!values.watch) break;
    await new Promise((resolve) => setTimeout(resolve, WATCH_INTERVAL_MS));
  }
  process.exit(0);
}

fail(USAGE);
