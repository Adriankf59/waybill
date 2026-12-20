/**
 * The two commands of a release, as functions that return an exit code so a
 * test can call them.
 *
 *   verify    compares a deployment manifest with the network and GitHub
 *   manifest  writes the checksum file and build manifest for a built Wasm
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";

import { TESTNET_RPC_URL } from "../../sdk/src/index.ts";
import {
  buildManifest,
  checksumLine,
  judge,
  parseDeployment,
  parseFixture,
  reportLines,
  type Deployment,
  type Evidence,
} from "./deployment.ts";
import { gather, type Sources } from "./evidence.ts";

export const DEFAULT_MANIFEST = "deployments/testnet.json";

export const USAGE = `Usage:
  npm run verify:deployment [-- --strict] [--manifest <file>] [--rpc <url>] [--json]
  npm run verify:deployment -- --fixture <file> [--strict] [--json]
  npm run release:manifest -- --wasm <file> --out <folder>

verify:deployment prints PASS, FAIL or BLOCKED for each layer of evidence and
ends with 1 when a layer failed. With --strict it ends with 1 unless every
layer passed. A fixture is read from its file alone and is never reported as
a reading of a network.`;

type Print = (line: string) => void;

/** Public RPCs this command reads by itself. Any other network needs --rpc. */
const DEFAULT_RPC: Record<string, string> = { testnet: TESTNET_RPC_URL };

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface VerifyOptions {
  /** Reads the evidence; a test passes its own. */
  gather?: (deployment: Deployment, sources: Sources) => Promise<Evidence>;
  env?: Record<string, string | undefined>;
}

/** Exit code 0: nothing failed (and, with --strict, everything passed). 1: not so. 2: could not start. */
export async function verifyCommand(argv: string[], print: Print, options: VerifyOptions = {}): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        manifest: { type: "string" },
        fixture: { type: "string" },
        rpc: { type: "string" },
        strict: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    }));
  } catch (error) {
    print(`${said(error)}\n\n${USAGE}`);
    return 2;
  }
  if (values.fixture !== undefined && (values.manifest !== undefined || values.rpc !== undefined)) {
    print("--fixture stands alone: a fixture carries its own manifest and reads no network.");
    return 2;
  }

  let deployment: Deployment;
  let evidence: Evidence;
  const file = values.fixture ?? values.manifest ?? DEFAULT_MANIFEST;
  try {
    if (values.fixture !== undefined) {
      ({ deployment, evidence } = parseFixture(readJson(file)));
    } else {
      deployment = parseDeployment(readJson(file));
      const rpcUrl = values.rpc ?? options.env?.WAYBILL_RPC_URL ?? DEFAULT_RPC[deployment.network.name];
      if (rpcUrl === undefined) {
        print(`No RPC is known for ${deployment.network.name}. Name one with --rpc.`);
        return 2;
      }
      evidence = await (options.gather ?? gather)(deployment, { rpcUrl });
    }
  } catch (error) {
    print(`${file}: ${said(error)}`);
    return 2;
  }

  const report = judge(deployment, evidence);
  if (values.json) print(JSON.stringify({ manifest: file, strict: values.strict, ...report }, null, 2));
  else for (const line of reportLines(deployment, report, file)) print(line);

  if (report.failed) return 1;
  if (values.strict && !report.complete) {
    if (!values.json) print("--strict: this is not a complete match, so the command ends with an error.");
    return 1;
  }
  return 0;
}

/**
 * Writes `SHA256SUMS` and `<name>.build.json` beside a copy of the Wasm, all
 * three from the one file read here. Inside GitHub Actions the commit, ref
 * and workflow come from the runner's environment.
 */
export function manifestCommand(argv: string[], print: Print, env: Record<string, string | undefined> = process.env): number {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        wasm: { type: "string" },
        out: { type: "string" },
        repository: { type: "string" },
        ref: { type: "string" },
        commit: { type: "string" },
        workflow: { type: "string" },
      },
    }));
  } catch (error) {
    print(`${said(error)}\n\n${USAGE}`);
    return 2;
  }
  if (values.wasm === undefined || values.out === undefined) {
    print(USAGE);
    return 2;
  }
  // GITHUB_WORKFLOW_REF is `owner/name/.github/workflows/file.yml@refs/...`.
  const repository = values.repository ?? env.GITHUB_REPOSITORY;
  const workflow =
    values.workflow ??
    (repository !== undefined && env.GITHUB_WORKFLOW_REF?.startsWith(`${repository}/`)
      ? env.GITHUB_WORKFLOW_REF.slice(repository.length + 1).split("@")[0]
      : undefined);
  const ref = values.ref ?? env.GITHUB_REF;
  const commit = values.commit ?? env.GITHUB_SHA;
  if (repository === undefined || workflow === undefined || ref === undefined || commit === undefined) {
    print("Outside GitHub Actions, name --repository, --ref, --commit and --workflow.");
    return 2;
  }
  const run =
    env.GITHUB_SERVER_URL !== undefined && env.GITHUB_RUN_ID !== undefined
      ? `${env.GITHUB_SERVER_URL}/${repository}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT ?? "1"}`
      : null;

  try {
    const wasm = readFileSync(values.wasm);
    const name = basename(values.wasm);
    const manifest = buildManifest(wasm, name, { repository, ref, commit, workflow, run });
    mkdirSync(values.out, { recursive: true });
    writeFileSync(join(values.out, name), wasm);
    writeFileSync(join(values.out, "SHA256SUMS"), checksumLine(manifest.artifact.sha256, name));
    writeFileSync(join(values.out, `${name.replace(/\.wasm$/, "")}.build.json`), `${JSON.stringify(manifest, null, 2)}\n`);
    print(`${name}: ${manifest.artifact.bytes} bytes, sha256 ${manifest.artifact.sha256}`);
    print(`Built from ${manifest.commit} (${manifest.ref}) with rustc ${manifest.toolchain.rust} and Stellar CLI ${manifest.toolchain.stellarCli}.`);
    print(`Wrote ${name}, SHA256SUMS and ${name.replace(/\.wasm$/, "")}.build.json to ${values.out}.`);
    return 0;
  } catch (error) {
    print(said(error));
    return 1;
  }
}
