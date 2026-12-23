/**
 * waybill reconcile --vault <id> [--from-ledger <n>] [--watch]
 * waybill verify    --vault <id> [--from-ledger <n>] [--recording <file>] [--no-recording]
 * waybill record    --vault <id> [--out <file>]
 *
 * `record` saves what the RPC serves about a vault, or carries a recording
 * on. `verify` uses a recording for what the RPC no longer serves: the one
 * named, or `history/<vault id>.json` when that file exists.
 *
 * Settings come from the environment:
 *   WAYBILL_RECONCILER_SECRET   reconciler's secret key (reconcile only)
 *   WAYBILL_RPC_URL             defaults to the public testnet RPC
 *   WAYBILL_NETWORK_PASSPHRASE  defaults to testnet
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

import { Chain, parseRecording, recordVault, Vault, type Recording } from "../../sdk/src/index.ts";
import { errorText } from "./errors.ts";
import { follow } from "./reconcile.ts";
import { outcomeKey, reconcileLines, verifyLines } from "./report.ts";
import { verify } from "./verify.ts";

const WATCH_INTERVAL_MS = 5000;
/** Where recordings are kept in this repository, by vault id. */
const HISTORY_DIR = "history";
const USAGE = `Usage:
  npm run reconcile -- --vault <contract id> [--from-ledger <n>] [--watch]
  npm run verify    -- --vault <contract id> [--from-ledger <n>] [--recording <file>] [--no-recording]
  npm run record    -- --vault <contract id> [--out <file>]`;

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
    recording: { type: "string" },
    "no-recording": { type: "boolean", default: false },
    out: { type: "string" },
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

/** The recording in `file`, or null when there is no such file. A file that is not a recording is an error. */
function readRecording(file: string): Recording | null {
  if (!existsSync(file)) return null;
  let recording: Recording | null = null;
  try {
    recording = parseRecording(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    /* not JSON */
  }
  if (recording === null) fail(`${file} is not a recording.`);
  if (recording.vault !== vaultId) fail(`${file} is a recording of another vault (${recording.vault}).`);
  if (recording.networkPassphrase !== chain.networkPassphrase) fail(`${file} was recorded on another network.`);
  return recording;
}

if (command === "verify") {
  let recording: Recording | null = null;
  if (!values["no-recording"]) {
    const file = values.recording ?? join(HISTORY_DIR, `${vaultId}.json`);
    recording = readRecording(file);
    if (recording === null && values.recording !== undefined) fail(`No recording at ${file}.`);
    if (recording !== null) console.log(`Using the recording in ${file}. Add --no-recording to see what the RPC alone shows.`);
  }
  const report = await verify(vault, fromLedger, recording);
  console.log(verifyLines(report).join("\n"));
  process.exit(report.ok ? 0 : 1);
}

if (command === "record") {
  const file = values.out ?? join(HISTORY_DIR, `${vaultId}.json`);
  const before = readRecording(file);
  const after = await recordVault(chain.server, chain.networkPassphrase, vaultId, before);
  if (after.own.length + after.transfers.length === 0) {
    console.log("The RPC serves no events of this vault, so there is nothing to record.");
    process.exit(0);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(after, null, 1)}\n`);
  const added = after.own.length + after.transfers.length - (before === null ? 0 : before.own.length + before.transfers.length);
  const ranges = after.ranges.map(([from, to]) => `${from}–${to}`).join(", ");
  console.log(`${file}: ${after.own.length} vault events and ${after.transfers.length} transfers in, ledgers ${ranges} (${added} new).`);
  if (after.truncated) console.log("The recording is full and was not added to.");
  process.exit(0);
}

if (command === "reconcile") {
  const secret = process.env.WAYBILL_RECONCILER_SECRET;
  if (secret === undefined || !StrKey.isValidEd25519SecretSeed(secret)) {
    fail("Set WAYBILL_RECONCILER_SECRET to the reconciler's secret key.");
  }
  const reconciler = Keypair.fromSecret(secret);

  // A skipped transfer stays after the cursor and is looked at again on every
  // pass. In watch mode it is printed only the first time, and so is what a
  // pass stops at for as long as that stays the same.
  const alreadyPrinted = new Set<string>();
  let stoppedBy: string | null = null;
  const pass = follow(vault, reconciler, fromLedger);
  for (;;) {
    try {
      const report = await pass();
      const fresh = report.outcomes.filter((outcome) => !alreadyPrinted.has(outcomeKey(outcome)));
      for (const outcome of fresh) alreadyPrinted.add(outcomeKey(outcome));
      const stopped = report.stopped === null ? null : errorText(report.stopped.error);
      if (!values.watch || fresh.length > 0 || (stopped !== null && stopped !== stoppedBy)) {
        console.log(reconcileLines({ ...report, outcomes: fresh }).join("\n"));
      }
      stoppedBy = stopped;
      if (!values.watch && stopped !== null) process.exit(1);
    } catch (error) {
      // In watch mode a failed pass is retried; the next one goes on from
      // where the last whole read got to.
      if (!values.watch) throw error;
      console.error(`Pass failed, retrying: ${error instanceof Error ? error.message : error}`);
    }
    if (!values.watch) break;
    await new Promise((resolve) => setTimeout(resolve, WATCH_INTERVAL_MS));
  }
  process.exit(0);
}

fail(USAGE);
