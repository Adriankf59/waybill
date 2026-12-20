/**
 * Reads the evidence `judge` weighs: from the network's RPC, from GitHub's
 * public API, and from the GitHub CLI. Every read is one that anyone can
 * repeat: no key, no sign-in, nothing sent but public ids and hashes.
 *
 * A read that fails is reported as not read, with the reason. It is never
 * turned into an answer.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Contract, rpc, xdr } from "@stellar/stellar-sdk";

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

export const GITHUB_API = "https://api.github.com";
const GH_TIMEOUT_MS = 120_000;

/** The first line of whatever was thrown, short enough for one line of a report. */
function reason(error: unknown): string {
  const message =
    error instanceof Error ? error.message : typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error);
  return (message.split("\n")[0] ?? message).slice(0, 160);
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/**
 * What the instance of `contractId` runs: the hash of its Wasm, a word for an
 * executable that is not uploaded Wasm, or null when the network has no such
 * contract.
 */
export async function executableOf(server: rpc.Server, contractId: string): Promise<string | null> {
  const { entries } = await server.getLedgerEntries(new Contract(contractId).getFootprint());
  const entry = entries[0]?.val;
  if (entry === undefined) return null;
  if (entry.type !== "contractData" || entry.contractData.val.type !== "scvContractInstance") {
    throw new Error("The RPC answered with something that is not a contract instance");
  }
  const { executable } = entry.contractData.val.instance;
  // A built-in asset contract has no Wasm, and a reference (CAP-85) runs
  // whatever another contract sets: neither is the code a manifest names.
  return executable.type === "contractExecutableWasm" ? hex(executable.wasmHash.value) : executable.type;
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
  const response = await fetch(`${api}/repos/${repository}/attestations/sha256:${sha256}`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "waybill-verify-deployment" },
  });
  if (response.status === 404) return { statements: [], bundles: [] };
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status}`);
  const body: unknown = await response.json();
  return { statements: readStatements(body), bundles: bundlesOf(body) };
}

function run(command: string, args: string[]): Promise<{ code: number | string; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: GH_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : ((error as NodeJS.ErrnoException).code ?? 1);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Has the GitHub CLI check the signatures of `bundles` over `wasm`: that
 * Sigstore issued the certificate to a workflow of `repository`, that the
 * workflow is `workflow`, and that it ran on a runner GitHub hosts. With the
 * bundles on disk `gh` needs no sign-in. Returns who signed, from the
 * certificate, or `gh`'s refusal.
 */
export async function signersOf(
  wasm: Uint8Array,
  name: string,
  bundles: unknown[],
  repository: string,
  workflow: string,
  gh: string = "gh",
): Promise<Reading<{ signers: Signer[] } | { refused: string }>> {
  const folder = mkdtempSync(join(tmpdir(), "waybill-verify-"));
  try {
    const file = join(folder, name);
    const bundle = join(folder, "bundles.jsonl");
    writeFileSync(file, wasm);
    writeFileSync(bundle, bundles.map((one) => `${JSON.stringify(one)}\n`).join(""));
    const { code, stdout, stderr } = await run(gh, [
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
    if (code === "ENOENT") {
      return { read: false, why: "the GitHub CLI (gh) is not installed, so no signature was checked" };
    }
    if (code !== 0) {
      const said = stderr.split("\n").find((line) => line.trim() !== "") ?? `gh ended with ${code}`;
      return { read: true, value: { refused: said.trim().slice(0, 160) } };
    }
    return { read: true, value: { signers: readSigners(JSON.parse(stdout)) } };
  } catch (error) {
    return { read: false, why: `gh could not be run (${reason(error)})` };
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
  else signature = await signersOf(code, build.artifact.name, bundles, deployment.repository, build.workflow, sources.gh);

  return { artifact, statements, signature };
}

export interface Sources {
  rpcUrl: string;
  /** GitHub's API; another address only in a test. */
  githubApi?: string;
  /** The GitHub CLI's command. */
  gh?: string;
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

  const builds: Record<string, BuildEvidence> = {};
  for (const build of deployment.builds) {
    if (build.kind === "release") builds[build.sha256] = await buildEvidence(server, deployment, build, onNetwork, sources);
  }
  return { source: "live", network, executables, builds };
}
