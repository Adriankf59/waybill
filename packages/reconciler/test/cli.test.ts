// The command line as a person runs it: each command in a process of its own,
// in an empty folder, with a vault in memory for a network (`cli-offline.ts`).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";

const TSX = pathToFileURL(resolve("node_modules/tsx/dist/loader.mjs")).href;
const OFFLINE = new URL("./cli-offline.ts", import.meta.url).href;
const CLI = resolve("packages/reconciler/src/cli.ts");
/** What `npm run service` and `npm run shop` start. */
const [SERVICE, SHOP] = [resolve("packages/reconciler/src/serve.ts"), resolve("packages/shop/src/serve.ts")];
const VAULT = "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5";
/** This machine's environment without a setting of Waybill's. */
const ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("WAYBILL_")));

/** Runs `waybill <args>` to its end, or another script in its place. */
function waybill(t: TestContext, args: string[], env: Record<string, string> = {}, script = CLI): Promise<{ code: number | null; lines: string[] }> {
  const folder = mkdtempSync(join(tmpdir(), "waybill-cli-"));
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", TSX, "--import", OFFLINE, script, ...args], {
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

// Found on 2026-12-26 (CLI-1): a paid event that cannot be read was warned of, the checkpoint went past it, and the command ended with 0.
// Whoever ships by the list, and keeps the checkpoint when it does, would not have heard of that order again.
test("recover ends with 1 when it has left out a paid event that it could not read", async (t) => {
  const recover = (recording: string, ...args: string[]) => waybill(t, ["recover", "--vault", VAULT, "--recording", `https://service.test/${recording}`, ...args]);
  /** From the ledger the first invoice was opened in, which the recording has too: so no gap is what ends it with 1. */
  const listed = async (recording: string) => {
    const { code, lines } = await recover(recording, "--json", "--after", `${1001n << 32n}-0`);
    const { events, unreadable, gap, unconfirmed } = JSON.parse(lines.join("\n")) as { events: object[]; unreadable: number; gap: object | null; unconfirmed: object | null };
    return { code, events: events.length, unreadable, gap, unconfirmed };
  };
  const [whole, garbled, told] = await Promise.all([listed(`api/vaults/${VAULT}/history`), listed("garbled"), recover("garbled")]);
  assert.deepEqual(whole, { code: 0, events: 1, unreadable: 0, gap: null, unconfirmed: null });
  assert.deepEqual(garbled, { code: 1, events: 0, unreadable: 1, gap: null, unconfirmed: null });
  assert.equal(told.code, 1);
  assert.ok(told.lines.includes("Warning: 1 event could not be read as a paid order of this vault."), told.lines.join("\n"));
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

// Found on 2026-12-26 (SVC-3): `PORT=` in a unit file is a setting, and an empty one. As a number that is 0, for which the system picks
// any port that is free. The service ran, its log named port 0, and nobody could tell where to call it.
test("a port that is set and empty is none: the service and the shop listen where they do when it is left out", async (t) => {
  const state = mkdtempSync(join(tmpdir(), "waybill-serve-"));
  t.after(() => rmSync(state, { recursive: true, force: true, maxRetries: 10 }));
  const secret = Keypair.random().secret();
  writeFileSync(join(state, "shop.json"), JSON.stringify({ vault: VAULT, invoicerSecret: secret, webhookSecret: "a secret", webhookUrl: "https://shop.example/hook" }));
  const listens = async (script: string, setting: Record<string, string>) => {
    const { lines } = await waybill(t, [], { WAYBILL_RECONCILER_SECRET: secret, WAYBILL_STATE_DIR: state, WAYBILL_SHOP_STATE_DIR: state, ...setting }, script);
    return lines.at(-1);
  };
  assert.deepEqual(await Promise.all([listens(SERVICE, { PORT: "" }), listens(SERVICE, { PORT: "9001" }), listens(SHOP, { WAYBILL_SHOP_PORT: "" })]), [
    "network: a server on 127.0.0.1:8787",
    "network: a server on 127.0.0.1:9001",
    "network: a server on 127.0.0.1:8790",
  ]);
});
