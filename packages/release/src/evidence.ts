/**
 * Reads the evidence `judge` weighs: from the network's RPC, from GitHub's
 * public API, and from the GitHub CLI. Every read is one that anyone can
 * repeat: no key, nothing sent but public ids and hashes.
 *
 * A read that fails is reported as not read, with the reason. It is never
 * turned into an answer.
 */
import { execFile, type ExecFileException } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rpc, xdr } from "@stellar/stellar-sdk";

import {
  artifactOf,
  bundlesOf,
  readSigners,
  readStatements,
  type Artifact,
  type BuildEvidence,
  type Deployment,
  type Evidence,
  type Reading,
  type ReleaseBuild,
  type Signer,
  type Statement,
} from "./deployment.ts";
import { executableOf } from "./ledger.ts";

// Read with the RPC alone, so it lives where a browser can use it too.
export { executableOf };

export const GITHUB_API = "https://api.github.com";
const GH_TIMEOUT_MS = 120_000;
const GH_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * The version of the GitHub CLI this checker has ended VERIFIED with. It is
 * named in hints as one that works, not as a minimum: no older one was tried.
 */
export const GH_KNOWN_TO_WORK = "2.87.0";

/** Every flag `signersOf` passes to `gh attestation verify`. A gh that lacks one cannot do the check. */
export const GH_FLAGS = ["--repo", "--bundle", "--signer-workflow", "--deny-self-hosted-runners", "--format"] as const;

/** The first line of whatever was thrown, short enough for one line of a report. */
function reason(error: unknown): string {
  const message =
    error instanceof Error ? error.message : typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error);
  return (message.split("\n")[0] ?? message).slice(0, 160);
}

/** The code the network holds under `sha256`, or null when it holds none. */
export async function codeOf(server: rpc.Server, sha256: string): Promise<Uint8Array | null> {
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: new xdr.Hash(Buffer.from(sha256, "hex")) }));
  const { entries } = await server.getLedgerEntries(key);
  const entry = entries[0]?.val;
  if (entry === undefined) return null;
  if (entry.type !== "contractCode") throw new Error("The RPC answered with something that is not contract code");
  return entry.contractCode.code;
}

/**
 * What GitHub holds for a file with hash `sha256` in `repository`: the
 * statements, and the signed bundles they came in. GitHub answers 404 both
 * when it holds none and when the repository is not public.
 */
export async function attestationsOf(
  repository: string,
  sha256: string,
  api: string = GITHUB_API,
): Promise<{ statements: Statement[]; bundles: unknown[] }> {
  // Optional, and given to GitHub alone. Without one it answers an address 60 times an hour, and the machines a workflow
  // runs on share theirs.
  const token = api === GITHUB_API ? process.env.GITHUB_TOKEN : undefined;
  const response = await fetch(`${api}/repos/${repository}/attestations/sha256:${sha256}`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "waybill-verify-deployment", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  if (response.status === 404) return { statements: [], bundles: [] };
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status}`);
  const body: unknown = await response.json();
  return { statements: readStatements(body), bundles: bundlesOf(body) };
}

// --- the GitHub CLI ------------------------------------------------------------
//
// gh ends with 1 for every failure: a command or flag it does not know, a
// network it cannot reach and a signature it rejects alike. So an exit code
// means "the evidence was refused" only once gh has shown that it can make
// this exact call, and only when nothing it printed says the call never got
// as far as the evidence. Everything else is BLOCKED, with what to do about
// it, and never PASS.

/** How a program ended, with what could not start it and what stopped it kept apart. */
export interface RunResult {
  /** Its exit code, or null when it did not end by itself. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Why it could not be started or read to the end (ENOENT, EINVAL, ERR_CHILD_PROCESS_STDIO_MAXBUFFER…), or null. */
  spawnError: string | null;
  /** Stopped by a signal: the time limit, or something else. */
  killed: boolean;
}

/** Runs a program to its end. Never rejects: whatever went wrong is in the result. */
export type Runner = (command: string, args: string[]) => Promise<RunResult>;

/**
 * How a program ended, from what `execFile` hands its callback. Node puts the
 * exit code and the name of what went wrong in the same field: a number is
 * the code, a word (ENOENT, ERR_CHILD_PROCESS_STDIO_MAXBUFFER…) is a program
 * that could not be started or read to the end. No code and no signal is no
 * code, never a made-up 1.
 */
export function runResultOf(error: ExecFileException | null, stdout: string, stderr: string): RunResult {
  if (error === null) return { code: 0, stdout, stderr, spawnError: null, killed: false };
  return {
    code: typeof error.code === "number" ? error.code : null,
    stdout: String(stdout),
    stderr: String(stderr),
    spawnError: typeof error.code === "string" ? error.code : null,
    killed: error.killed === true || (error.signal ?? null) !== null,
  };
}

/** Runs a program with gh's time and output limits, and none of gh's prompts or notices. */
export function runProcess(command: string, args: string[]): Promise<RunResult> {
  // An update notice would be the first line of stderr, and the check would
  // quote it as gh's answer; a prompt would wait for no one.
  const env = { ...process.env, GH_NO_UPDATE_NOTIFIER: "1", GH_PROMPT_DISABLED: "1", NO_COLOR: "1" };
  return new Promise((resolve) => {
    try {
      execFile(command, args, { timeout: GH_TIMEOUT_MS, windowsHide: true, maxBuffer: GH_MAX_BUFFER, env }, (error, stdout, stderr) =>
        resolve(runResultOf(error, stdout, stderr)),
      );
    } catch (error) {
      // Node refuses to start a .cmd or .bat file without a shell, at once (EINVAL).
      const code = (error as { code?: unknown } | null)?.code;
      resolve({ code: null, stdout: "", stderr: "", spawnError: typeof code === "string" ? code : reason(error), killed: false });
    }
  });
}

type Blocked = { read: false; why: string; fix: string };

const GET_GH = "https://cli.github.com";
/** What a reader can do about each way gh can fail to give an answer. */
const FIX = {
  install: `Install the GitHub CLI from ${GET_GH} (${GH_KNOWN_TO_WORK} is known to work) and run this again.`,
  upgrade: `Upgrade the GitHub CLI from ${GET_GH} (${GH_KNOWN_TO_WORK} is known to work) and run this again.`,
  start: `Put a gh this command can start on the PATH (on Windows gh.exe from ${GET_GH}, not a .cmd or .bat wrapper) and run this again.`,
  help: `Run \`gh attestation verify --help\` to see what gh says: it has to list ${GH_FLAGS.join(", ")}.`,
  signIn: "Sign gh in with `gh auth login`, or set GH_TOKEN, and run this again.",
  network: "Check that this machine can reach GitHub and Sigstore, where gh fetches the roots it checks against, and run this again.",
  again: "Run this again. If it ends the same way, run `gh attestation verify --help` to see that gh answers at all.",
  read: `This checker reads \`--format json\` as gh ${GH_KNOWN_TO_WORK} prints it; run it with that version.`,
  size: "Run the same gh command by hand to see what it printed: nothing this checker reads from gh comes near that size.",
} as const;

/**
 * gh's own request to be signed in, which it prints before it ends with 4:
 * "To get started with GitHub CLI, please run:  gh auth login", or "Try
 * authenticating with:  gh auth login" after a 401. A refusal that only
 * mentions GH_TOKEN or a 401 is not one.
 */
const SIGN_IN = /^To get started with GitHub CLI\b|\bgh auth login\b/m;
/** A call gh did not take. Cobra, which reads gh's arguments, prints these and then its usage. */
const NOT_TAKEN = /^(?:unknown command|unknown flag|unknown shorthand flag|flag needs an argument|invalid argument|Usage:)/m;
/**
 * gh could not read the bundle it was handed: a format newer than it knows.
 * It never got as far as checking a signature.
 */
const NOT_READ = /failed to (?:load|read|parse|unmarshal) bundle|bundles? could not be loaded|unsupported (?:bundle|media type)|bundle media type/i;
/**
 * gh could not fetch what it checks against: Sigstore's trusted roots, or an
 * answer from GitHub. Only failures to fetch are here, and each verb starts
 * a word, so "payload", "target" or "already" before "trusted root" is not
 * one. A message about the certificate, its chain or the transparency log is
 * about the evidence, and stays a refusal.
 */
const UNREACHED =
  /error creating Sigstore verifier|no valid Sigstore verifiers|\b(?:fetch|get|load|read|update|initiali[sz]e)\w*\b[^\n]{0,30}trusted root|\bTUF\b|dial tcp|no such host|i\/o timeout|connection refused|connection reset|TLS handshake|network is unreachable|context deadline exceeded|Client\.Timeout|proxyconnect|\bHTTP [45]\d\d\b|rate limit/i;

/** The line of gh's stderr that says what went wrong, short enough for one line of a report. */
function saidBy(stderr: string, otherwise: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  // gh says what it loaded before it says what failed.
  const line = lines.find((one) => /^error\b/i.test(one)) ?? lines.find((one) => !/^loaded\b/i.test(one)) ?? otherwise;
  return line.slice(0, 160);
}

const versionIn = (stdout: string): string | null => /gh version (\d+\.\d+\.\d+[^\s]*)/.exec(stdout)?.[1] ?? null;
const named = (version: string | null) => (version === null ? "this gh" : `gh ${version}`);

/** Why `ran` did not run to its end, or null when it did and its exit code means something. */
function unfinished(ran: RunResult, what: string): Blocked | null {
  if (ran.spawnError === "ENOENT") {
    return { read: false, why: "the GitHub CLI (gh) is not installed, so no signature was checked", fix: FIX.install };
  }
  if (ran.spawnError === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return { read: false, why: `${what} printed more than ${GH_MAX_BUFFER / 1024 / 1024} MiB, more than this checker reads`, fix: FIX.size };
  }
  if (ran.spawnError !== null) return { read: false, why: `the GitHub CLI (gh) could not be started (${ran.spawnError})`, fix: FIX.start };
  if (ran.killed) return { read: false, why: `${what} was stopped before it finished (it is given ${GH_TIMEOUT_MS / 1000} s)`, fix: FIX.again };
  if (ran.code === null) return { read: false, why: `${what} ended without an exit code`, fix: FIX.again };
  return null;
}

/** What the probe found out about the gh it asked. */
export interface GhFound {
  /** As `gh --version` prints it, or null when it printed none. */
  version: string | null;
}

/**
 * Whether gh can make the call `signersOf` makes, from what `gh --version`
 * and `gh attestation verify --help` printed (`help` is null when gh did not
 * start for the first). Not from `gh help attestation verify`: that ends with
 * 0 for a topic gh does not know.
 */
export function ghCapability(version: RunResult, help: RunResult | null): Reading<GhFound> {
  const stopped = unfinished(version, "`gh --version`") ?? (help === null ? null : unfinished(help, "`gh attestation verify --help`"));
  if (stopped !== null) return stopped;
  if (help === null) return { read: false, why: "gh was not asked what it can do", fix: FIX.again };
  const found = version.code === 0 ? versionIn(version.stdout) : null;
  const who = named(found);
  if (help.code !== 0) {
    if (/unknown command "(?:attestation|verify)"/.test(help.stderr)) {
      return { read: false, why: `${who} has no \`gh attestation verify\`, so no signature was checked`, fix: FIX.upgrade };
    }
    return { read: false, why: `${who} did not answer \`gh attestation verify --help\` (${saidBy(help.stderr, `exit ${help.code}`)})`, fix: FIX.help };
  }
  // A flag is listed at the start of its line, maybe after its one-letter
  // form; `--bundle` must not be found in `--bundle-from-oci`.
  const listed = `${help.stdout}\n${help.stderr}`;
  const missing = GH_FLAGS.filter((flag) => !new RegExp(`^\\s+(?:-\\w, )?${flag}(?=[\\s=]|$)`, "m").test(listed));
  if (missing.length > 0) {
    return { read: false, why: `${who} does not list ${missing.join(", ")} for \`gh attestation verify\`, so no signature was checked`, fix: FIX.upgrade };
  }
  return { read: true, value: { version: found } };
}

/**
 * What one run of `gh attestation verify`, by a gh whose probe passed, says
 * about the evidence. A non-zero exit is a refusal unless gh said it never
 * got to the evidence; a refusal in words nobody foresaw stays a refusal. A
 * gh that said nothing at all refused nothing: it was ended from outside, or
 * crashed. An exit of 0 is believed only as far as its certificates can be
 * read.
 */
export function ghVerdict(ran: RunResult, version: string | null): Reading<{ signers: Signer[] } | { refused: string }> {
  const stopped = unfinished(ran, "`gh attestation verify`");
  if (stopped !== null) return stopped;
  const who = named(version);
  if (ran.code !== 0) {
    const said = saidBy(ran.stderr, `gh ended with ${ran.code}`);
    if (ran.code === 4 || SIGN_IN.test(ran.stderr)) return { read: false, why: `${who} asked to be signed in (${said})`, fix: FIX.signIn };
    if (NOT_TAKEN.test(ran.stderr)) return { read: false, why: `${who} did not take the call (${said})`, fix: FIX.upgrade };
    if (NOT_READ.test(ran.stderr)) return { read: false, why: `${who} could not read the attestation bundle it was handed (${said})`, fix: FIX.upgrade };
    if (UNREACHED.test(ran.stderr)) return { read: false, why: `${who} could not fetch what it checks against (${said})`, fix: FIX.network };
    // gh's code for a command that was cancelled before it finished.
    if (ran.code === 2) return { read: false, why: `${who} was cancelled before it finished (${said})`, fix: FIX.again };
    // A rejection always says why. The lines gh prints about what it loaded are not a why.
    const spoke = ran.stderr.split(/\r?\n/).some((line) => line.trim() !== "" && !/^loaded\b/i.test(line.trim()));
    if (!spoke) return { read: false, why: `${who} ended with ${ran.code} and said nothing`, fix: FIX.again };
    return { read: true, value: { refused: said } };
  }
  const unreadable = (what: string): Blocked => ({ read: false, why: `${who} printed a result this checker cannot read (${what})`, fix: FIX.read });
  let printed: unknown;
  try {
    printed = JSON.parse(ran.stdout);
  } catch {
    return unreadable("not JSON");
  }
  if (!Array.isArray(printed)) return unreadable("not a list");
  // Success with no certificate to name a signer by says nothing either way.
  const signers = readSigners(printed);
  if (signers.length === 0) return unreadable(printed.length === 0 ? "an empty list" : "no certificate with every field it reads");
  return { read: true, value: { signers } };
}

/** The GitHub CLI as this checker runs it. `able` asks gh what it can do once, however often it is called. */
export interface GitHubCli {
  command: string;
  run: Runner;
  able: () => Promise<Reading<GhFound>>;
}

export function githubCli(command: string = "gh", run: Runner = runProcess): GitHubCli {
  let asked: Promise<Reading<GhFound>> | undefined;
  const probe = async (): Promise<Reading<GhFound>> => {
    try {
      const version = await run(command, ["--version"]);
      if (version.spawnError !== null || version.killed) return ghCapability(version, null);
      return ghCapability(version, await run(command, ["attestation", "verify", "--help"]));
    } catch (error) {
      return { read: false, why: `the GitHub CLI (gh) could not be started (${reason(error)})`, fix: FIX.start };
    }
  };
  return { command, run, able: () => (asked ??= probe()) };
}

/**
 * Has the GitHub CLI check the signatures of `bundles` over `wasm`: that
 * Sigstore issued the certificate to a workflow of `repository`, that the
 * workflow is `workflow`, and that it ran on a runner GitHub hosts. The
 * bundles are handed over on disk, so gh does not fetch them. gh is first
 * asked whether it can make the call; if not, nothing is run and the reason
 * comes back. Returns who signed, from the certificate, or gh's refusal.
 */
export async function signersOf(
  wasm: Uint8Array,
  name: string,
  bundles: unknown[],
  repository: string,
  workflow: string,
  gh: string | GitHubCli = "gh",
): Promise<Reading<{ signers: Signer[] } | { refused: string }>> {
  const cli = typeof gh === "string" ? githubCli(gh) : gh;
  const able = await cli.able();
  if (!able.read) return able;
  const folder = mkdtempSync(join(tmpdir(), "waybill-verify-"));
  try {
    const file = join(folder, name);
    const bundle = join(folder, "bundles.jsonl");
    writeFileSync(file, wasm);
    writeFileSync(bundle, bundles.map((one) => `${JSON.stringify(one)}\n`).join(""));
    const ran = await cli.run(cli.command, [
      "attestation",
      "verify",
      file,
      "--repo",
      repository,
      "--bundle",
      bundle,
      "--signer-workflow",
      `${repository}/${workflow}`,
      "--deny-self-hosted-runners",
      "--format",
      "json",
    ]);
    return ghVerdict(ran, able.value.version);
  } catch (error) {
    // Writing the two files, or a runner that threw: gh gave no answer.
    return { read: false, why: `the signature was not checked (${reason(error)})` };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function buildEvidence(
  server: rpc.Server,
  deployment: Deployment,
  build: ReleaseBuild,
  onNetwork: Reading<unknown>,
  sources: Sources,
  gh: GitHubCli,
): Promise<BuildEvidence> {
  let code: Uint8Array | null = null;
  let artifact: Reading<Artifact | null>;
  if (!onNetwork.read) artifact = onNetwork;
  else {
    try {
      code = await codeOf(server, build.sha256);
      artifact = { read: true, value: code === null ? null : artifactOf(code) };
    } catch (error) {
      artifact = { read: false, why: `the RPC did not return the code (${reason(error)})` };
    }
  }

  let bundles: unknown[] = [];
  let statements: Reading<Statement[]>;
  try {
    const held = await attestationsOf(deployment.repository, build.sha256, sources.githubApi);
    bundles = held.bundles;
    statements = { read: true, value: held.statements };
  } catch (error) {
    statements = { read: false, why: `GitHub's attestations could not be read (${reason(error)})` };
  }

  let signature: BuildEvidence["signature"];
  if (code === null) signature = { read: false, why: "no bytes from the network to check a signature over" };
  else if (bundles.length === 0) signature = { read: false, why: "no attestation to check a signature of" };
  else signature = await signersOf(code, build.artifact.name, bundles, deployment.repository, build.workflow, gh);

  return { artifact, statements, signature };
}

export interface Sources {
  rpcUrl: string;
  /** GitHub's API; another address only in a test. */
  githubApi?: string;
  /** The GitHub CLI's command. */
  gh?: string;
  /** How gh is run; a test passes answers of its own, and no program is started. */
  run?: Runner;
}

/** Reads, for `deployment`, everything `judge` asks about. */
export async function gather(deployment: Deployment, sources: Sources): Promise<Evidence> {
  const server = new rpc.Server(sources.rpcUrl, { allowHttp: sources.rpcUrl.startsWith("http://") });

  let network: Reading<string>;
  try {
    network = { read: true, value: (await server.getNetwork()).passphrase };
  } catch (error) {
    network = { read: false, why: `the RPC did not answer (${reason(error)})` };
  }
  // What another network holds under these ids says nothing about this one.
  const onNetwork: Reading<unknown> =
    network.read && network.value !== deployment.network.passphrase
      ? { read: false, why: "not read: the RPC serves another network" }
      : network;

  const executables: Record<string, Reading<string | null>> = {};
  await Promise.all(
    deployment.contracts.map(async (contract) => {
      if (!onNetwork.read) {
        executables[contract.id] = onNetwork;
        return;
      }
      try {
        executables[contract.id] = { read: true, value: await executableOf(server, contract.id) };
      } catch (error) {
        executables[contract.id] = { read: false, why: `the RPC did not return the contract (${reason(error)})` };
      }
    }),
  );

  // One gh for every release, so it is asked what it can do once.
  const gh = githubCli(sources.gh, sources.run);
  const builds: Record<string, BuildEvidence> = {};
  for (const build of deployment.builds) {
    if (build.kind === "release") builds[build.sha256] = await buildEvidence(server, deployment, build, onNetwork, sources, gh);
  }
  return { source: "live", network, executables, builds };
}
