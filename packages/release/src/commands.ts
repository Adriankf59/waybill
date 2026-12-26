/**
 * The commands of a release, as functions that return an exit code so a test
 * can call them.
 *
 *   verify    compares a deployment manifest with the network and GitHub
 *   evidence  looks up what the README cites on public sources
 *   manifest  writes the checksum file and build manifest for a built Wasm
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";

import { TESTNET_RPC_URL } from "../../sdk/src/index.ts";
import { parseProofs } from "../../shop/src/proof.ts";
import { askNobody, asking, checkCitations, citationLines, CITING, SITE, sourcesOf, tallyOf, type Ask, type Item } from "./citations.ts";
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
/** The order proofs the site ships with. */
const PUBLISHED_PROOFS = "web/lib/proofs.json";

export const USAGE = `Usage:
  npm run verify:deployment [-- --strict] [--manifest <file>] [--rpc <url>] [--json]
  npm run verify:deployment -- --fixture <file> [--strict] [--json]
  npm run verify:evidence [-- --strict] [--site <url>] [--offline] [--json]
  npm run release:manifest -- --wasm <file> --out <folder>

verify:deployment prints PASS, FAIL or BLOCKED for each layer of evidence and
ends with 1 when a layer failed. With --strict it ends with 1 unless every
layer passed. A fixture is read from its file alone and is never reported as
a reading of a network.

verify:evidence looks up every contract, transaction and page the README
cites and prints PASS, FAIL or NOT CHECKED for each, and beside a transaction
what it did, for you to hold against the line that cites it. It ends with 1
when one failed, and with --strict unless every one passed. --site names
another deployment than ${SITE};
--offline lists what would be looked up and asks nobody.`;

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

export interface EvidenceOptions {
  /** The repository's root; a test names a folder of its own. */
  root?: string;
  /** How a source is asked; a test leaves out the pause between two tries. */
  ask?: Ask;
}

/** An http address as it stands before its path, or null when `url` is not one. */
function originOf(url: string): string | null {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  return parsed !== null && /^https?:$/.test(parsed.protocol) ? parsed.origin : null;
}

/** Exit code 0: nothing failed (and, with --strict, everything was checked). 1: not so. 2: could not start. */
export async function evidenceCommand(argv: string[], print: Print, options: EvidenceOptions = {}): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        site: { type: "string", default: SITE },
        strict: { type: "boolean", default: false },
        offline: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    }));
  } catch (error) {
    print(`${said(error)}\n\n${USAGE}`);
    return 2;
  }
  const site = originOf(values.site);
  if (site === null) {
    print(`--site takes the address of a deployment, such as ${SITE}.`);
    return 2;
  }

  const { json, offline, strict } = values;
  const sources = sourcesOf(site);
  let items: Item[];
  try {
    const root = options.root ?? ".";
    const pages = Object.fromEntries(CITING.map((page) => [page, readFileSync(join(root, page), "utf8")]));
    const deployment = parseDeployment(readJson(join(root, DEFAULT_MANIFEST)));
    const { proofs } = parseProofs(readJson(join(root, PUBLISHED_PROOFS)));
    if (!json) {
      print(`${offline ? "Listing" : "Looking up"} what ${CITING.join(" and ")} cite. It takes no key and sends nothing but public ids and hashes.`);
      for (const [name, address] of Object.entries(sources)) print(`  ${name.padEnd(7)}  ${address}`);
      if (!offline && process.env.GITHUB_TOKEN) print("GitHub also gets the token in GITHUB_TOKEN, which raises how often it answers.");
      print("");
    }
    items = await checkCitations({ pages, deployment, proofs, site }, offline ? askNobody : (options.ask ?? asking()));
  } catch (error) {
    print(said(error));
    return 2;
  }

  const { pass, fail, notChecked } = tallyOf(items);
  const complete = pass === items.length;
  if (json) print(JSON.stringify({ checkedAt: new Date().toISOString(), sources, offline, strict, confirmed: complete, pass, fail, notChecked, items }, null, 2));
  else for (const line of citationLines(items, offline)) print(line);

  if (fail > 0) return 1;
  if (strict && !complete) {
    if (!json) print("--strict: not everything was checked, so the command ends with an error.");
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
