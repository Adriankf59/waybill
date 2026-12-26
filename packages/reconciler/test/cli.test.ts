// The command line as a person runs it: each command in a process of its own,
// in an empty folder, with a vault in memory for a network (`cli-offline.ts`).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";

const TSX = pathToFileURL(resolve("node_modules/tsx/dist/loader.mjs")).href;
const OFFLINE = new URL("./cli-offline.ts", import.meta.url).href;
const CLI = resolve("packages/reconciler/src/cli.ts");
const VAULT = "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5";
/** This machine's environment without a setting of Waybill's. */
const ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("WAYBILL_")));

/** Runs `waybill <args>` to its end. */
function waybill(t: TestContext, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; lines: string[] }> {
  const folder = mkdtempSync(join(tmpdir(), "waybill-cli-"));
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", TSX, "--import", OFFLINE, CLI, ...args], {
      cwd: folder,
      env: { ...ENV, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => {
      child.kill("SIGKILL");
      rmSync(folder, { recursive: true, force: true, maxRetries: 10 });
    });
    let printed = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (printed += chunk));
    child.on("error", fail);
    child.on("close", (code) => done({ code, lines: printed.trimEnd().split(/\r?\n/) }));
  });
}

// Found on 2026-12-24 (FS-08): a recording in `history/` ends, and the service's
// own does not, but only a file could be named.
test("--recording takes the address of a service's recording as well as a file, and says so when there is none", async (t) => {
  const verify = (...args: string[]) => waybill(t, ["verify", "--vault", VAULT, ...args]);
  const address = `https://service.test/api/vaults/${VAULT}/history`;
  const [served, alone, missing, page, recovered] = await Promise.all([
    verify("--recording", address),
    verify(),
    verify("--recording", "https://service.test/api/vaults/other/history"),
    verify("--recording", "https://service.test/"),
    waybill(t, ["recover", "--vault", VAULT, "--recording", address]),
  ]);
  assert.deepEqual([served.code, served.lines[0], served.lines.at(-1)], [
    0,
    `Using the recording in ${address}. Add --no-recording to see what the RPC alone shows.`,
    "No mismatches: every settlement matches a transfer, and the totals add up, as far as the recording is true.",
  ]);
  // The payment is older than the RPC here goes back: without the recording its settlement is missing.
  assert.deepEqual([alone.code, alone.lines.at(-1)], [0, "No mismatches in the settlements that could be checked."]);
  assert.match(alone.lines.at(-2) ?? "", /do not add up to what the vault says invoice 1 received \(0 of 1000\), so the totals were not checked/);
  assert.deepEqual(missing, { code: 2, lines: ["No recording at https://service.test/api/vaults/other/history: HTTP 404."] });
  assert.deepEqual(page, { code: 2, lines: ["https://service.test/ is not a recording."] });
  assert.ok(recovered.lines.includes("1 paid order. The vault itself says that each is paid."), recovered.lines.join("\n"));
});

// Found on 2026-12-24 (F-5): the command settled through a plain vault. One
// settlement that fails in its ledger was signed, sent and paid for again every
// five seconds, at whatever price the network asked.
test("reconcile settles within the service's limits: a payment that fails on the ledger is left alone, and not paid for in every pass", async (t) => {
  const secret = Keypair.random().secret();
  const reconcile = (env: Record<string, string>) => waybill(t, ["reconcile", "--vault", VAULT, "--watch"], { WAYBILL_RECONCILER_SECRET: secret, ...env });
  const [usual, less, wrong] = await Promise.all([reconcile({}), reconcile({ WAYBILL_MAX_SETTLE_FEE: "2.5" }), reconcile({ WAYBILL_MAX_SETTLE_FEE: "much" })]);
  const network = (lines: string[]) => lines.filter((line) => line.startsWith("network: "));
  assert.deepEqual(network(usual.lines), ["network: a settlement for at most 500000000 stroops", "network: 1 tried in 30 passes"]);
  assert.deepEqual(network(less.lines), ["network: a settlement for at most 25000000 stroops", "network: 1 tried in 30 passes"]);
  // Said once, with the reason, and not in every pass.
  const waiting = usual.lines.filter((line) => line.startsWith("  waiting  "));
  assert.equal(waiting.length, 1);
  assert.match(waiting[0] ?? "", /invoice 2 waits: its settlement has failed on the ledger once, and every try is paid for/);
  assert.deepEqual([wrong.code, wrong.lines.length], [2, 1]);
  assert.match(wrong.lines[0] ?? "", /^WAYBILL_MAX_SETTLE_FEE is "much"/);
});
