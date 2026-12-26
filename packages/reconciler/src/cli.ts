/**
 * waybill reconcile --vault <id> [--from-ledger <n>] [--watch]
 * waybill verify    --vault <id> [--from-ledger <n>] [--recording <file or address>] [--no-recording]
 * waybill record    --vault <id> [--out <file>]
 * waybill recover   --vault <id> [--after <event id>] [--json] [--recording <file or address>] [--no-recording]
 *
 * `reconcile` pays for its settlements within the limits the service has, and
 * leaves a payment that keeps failing alone for as long (`costs.ts`).
 *
 * `record` saves what the RPC serves about a vault, or carries a recording
 * on. `verify` and `recover` use a recording for what the RPC no longer
 * serves: the one named, or `history/<vault id>.json` when that file exists.
 * The service adds to its own every minute and gives it to whoever asks:
 * `--recording https://<its site>/api/vaults/<vault id>/history`.
 *
 * `recover` lists the paid orders of a vault, read from the ledger alone: what
 * a shop's webhook would have brought, for a shop that was down or never had
 * one. It needs no key. It ends with a checkpoint, and `--after` with that
 * checkpoint, or with an event's id, lists only what was paid later. `--json`
 * prints one JSON object whose events are the ones a webhook carries
 * (`npm run -s recover -- …` keeps npm's own lines out of it). It exits with
 * 1 when an order may be missing: ledgers after `--after` that nobody could
 * show, an event that could not be read as a paid order, or an invoice the
 * vault does not call paid yet.
 *
 * Settings come from the environment:
 *   WAYBILL_RECONCILER_SECRET   reconciler's secret key (reconcile only)
 *   WAYBILL_MAX_SETTLE_FEE      the most one settlement may cost, in XLM (50; reconcile only)
 *   WAYBILL_MAX_DAILY_FEES      the most they may cost in a day, in XLM (200; reconcile only)
 *   WAYBILL_RPC_URL             defaults to the public testnet RPC
 *   WAYBILL_NETWORK_PASSPHRASE  defaults to testnet
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";

import { Chain, knownAssets, paidSince, parseRecording, recordVault, Vault, type PaidSince, type Recording } from "../../sdk/src/index.ts";
import { feeLimits, ServedVault, Spending } from "./costs.ts";
import { errorText } from "./errors.ts";
import { follow } from "./reconcile.ts";
import { formatUnits, outcomeKey, reconcileLines, verifyLines } from "./report.ts";
import { verify } from "./verify.ts";

const WATCH_INTERVAL_MS = 5000;
/** Where recordings are kept in this repository, by vault id. */
const HISTORY_DIR = "history";
/** How long a recording may take to come from a server. */
const DOWNLOAD_MS = 30_000;
const USAGE = `Usage:
  npm run reconcile -- --vault <contract id> [--from-ledger <n>] [--watch]
  npm run verify    -- --vault <contract id> [--from-ledger <n>] [--recording <file or address>] [--no-recording]
  npm run record    -- --vault <contract id> [--out <file>]
  npm run recover   -- --vault <contract id> [--after <event id>] [--json] [--recording <file or address>] [--no-recording]`;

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
    after: { type: "string" },
    json: { type: "boolean", default: false },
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

/** The recording that `text` is, which was found at `place`. Anything else, one of another vault included, is an error. */
function recordingIn(text: string, place: string): Recording {
  let recording: Recording | null = null;
  try {
    recording = parseRecording(JSON.parse(text));
  } catch {
    /* not JSON */
  }
  if (recording === null) fail(`${place} is not a recording.`);
  if (recording.vault !== vaultId) fail(`${place} is a recording of another vault (${recording.vault}).`);
  if (recording.networkPassphrase !== chain.networkPassphrase) fail(`${place} was recorded on another network.`);
  return recording;
}

/** The recording in `file`, or null when there is no such file. */
const readRecording = (file: string): Recording | null => (existsSync(file) ? recordingIn(readFileSync(file, "utf8"), file) : null);

/** The recording a server gives at `address`, such as the service's own of a vault. */
async function downloadRecording(address: string): Promise<Recording> {
  let text = "";
  try {
    const response = await fetch(address, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
    if (!response.ok) fail(`No recording at ${address}: HTTP ${response.status}.`);
    text = await response.text();
  } catch (error) {
    fail(`No recording at ${address}: ${errorText(error)}`);
  }
  return recordingIn(text, address);
}

/** The recording to use for what the RPC no longer serves: the one named, or the repository's own of this vault. Says so unless told not to. */
async function chosenRecording(silent = false): Promise<Recording | null> {
  if (values["no-recording"]) return null;
  const file = values.recording ?? join(HISTORY_DIR, `${vaultId}.json`);
  const recording = /^https?:\/\//i.test(file) ? await downloadRecording(file) : readRecording(file);
  if (recording === null && values.recording !== undefined) fail(`No recording at ${file}.`);
  if (recording !== null && !silent) console.log(`Using the recording in ${file}. Add --no-recording to see what the RPC alone shows.`);
  return recording;
}

/** Where a transaction can be looked at: its explorer page on the two networks the explorer has, its hash elsewhere. */
function lookUp(hash: string): string {
  const name = { [Networks.TESTNET]: "testnet", [Networks.PUBLIC]: "public" }[chain.networkPassphrase];
  return name === undefined ? `tx ${hash}` : `https://stellar.expert/explorer/${name}/tx/${hash}`;
}

/** What `recover` found, as it is told to a person. */
function recoverLines(found: PaidSince, after: string | null): string[] {
  const codes = new Map(knownAssets(chain.networkPassphrase).map(({ contract, code }) => [contract, code]));
  const count = found.events.length;
  const lines = [found.read === null ? "The RPC serves none of these ledgers." : `Read ledgers ${found.read[0]}–${found.read[1]} from the RPC.`];
  for (const event of found.events) {
    const units = (amount: string) => formatUnits(BigInt(amount));
    lines.push(
      `  invoice ${event.invoice}: ${units(event.amount)} ${codes.get(event.asset) ?? `of the token ${event.asset}`}, paid ${event.paidAt}`,
      `    net ${units(event.net)}, fee ${units(event.fee)}`,
      `    event ${event.id}`,
      `    ${lookUp(event.tx)}`,
    );
  }
  const since = after === null ? "" : ` after ${after}`;
  lines.push(count === 0 ? `No paid orders${since}.` : `${count} paid order${count === 1 ? "" : "s"}${since}. The vault itself says that each is paid.`);
  if (found.fromRecording > 0) lines.push(`From the recording alone, because the RPC no longer serves them: ${found.fromRecording}.`);
  if (found.gap !== null) {
    const [from, to] = found.gap;
    lines.push(
      after === null
        ? `The RPC keeps about seven days, so an order paid in ledgers ${from}–${to} is not listed. A recording of the vault can fill that in (--recording).`
        : `Warning: ledgers ${from}–${to} could not be read, so an order paid in them is not listed. Ask the vault about the ones still open from then.`,
    );
  }
  if (found.unreadable > 0) lines.push(`Warning: ${found.unreadable} event${found.unreadable === 1 ? "" : "s"} could not be read as a paid order of this vault.`);
  if (found.unconfirmed !== null) {
    const { invoice, id } = found.unconfirmed;
    lines.push(`Invoice ${invoice} (event ${id}) does not show as paid in the vault yet. It is left for the next run, with all that came after it.`);
  }
  lines.push(`Checkpoint to keep: ${found.checkpoint}`, "With --after and that checkpoint, the next run lists only what was paid later.");
  return lines;
}

if (command === "verify") {
  const report = await verify(vault, fromLedger, await chosenRecording());
  console.log(verifyLines(report).join("\n"));
  process.exit(report.ok ? 0 : 1);
}

if (command === "recover") {
  const after = values.after ?? null;
  if (after !== null && !/^\d{1,24}-\d{1,10}$/.test(after)) fail("--after must be an event id, such as 0027316219635859456-0000000003.");
  const recording = await chosenRecording(values.json);
  const found = await paidSince(chain, vaultId, after, { recording }).catch((error: unknown) => fail(`Nothing was read: ${errorText(error)}`));
  const text = values.json ? JSON.stringify({ vault: vaultId, network: chain.networkPassphrase, after, ...found }, null, 2) : recoverLines(found, after).join("\n");
  // Waits until it is written: into a pipe that can go on in the background, and `process.exit` would cut off the end.
  await new Promise<void>((resolve) => process.stdout.write(`${text}\n`, () => resolve()));
  process.exit(found.unconfirmed !== null || found.unreadable > 0 || (after !== null && found.gap !== null) ? 1 : 0);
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
  let spending: Spending;
  try {
    spending = new Spending(feeLimits(process.env));
  } catch (error) {
    fail(errorText(error));
  }

  // A skipped transfer stays after the cursor and is looked at again on every
  // pass. In watch mode it is printed only the first time, and so is what a
  // pass stops at for as long as that stays the same.
  const alreadyPrinted = new Set<string>();
  let stoppedBy: string | null = null;
  const pass = follow(new ServedVault(chain, vaultId, spending), reconciler, fromLedger);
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
