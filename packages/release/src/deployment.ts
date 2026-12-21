/**
 * Which code runs where, and what ties that code to its source.
 *
 * Two files describe a release. The build manifest is written by the
 * workflow that built the contract: one file, its hash, the commit and the
 * tools. The deployment manifest is kept in this repository and is whole only
 * after a deployment: which contracts on which network run which build.
 *
 * Nothing here reads a network or a file. `judge` takes what was read (the
 * evidence) and says, layer by layer, whether it agrees with the manifest. A
 * layer that could not be read is BLOCKED, never PASS.
 */
// The npm package, not Node's builtin, so the same code runs in a browser.
import { Buffer } from "buffer";
import { hash, Networks, StrKey, xdr } from "@stellar/stellar-sdk";

export const DEPLOYMENT_SCHEMA = "waybill-deployment/1";
export const BUILD_SCHEMA = "waybill-build/1";
export const FIXTURE_SCHEMA = "waybill-deployment-fixture/1";

/** The only kind of attestation that says which workflow built a file. */
export const PROVENANCE = "https://slsa.dev/provenance/v1";
/** What GitHub calls a runner it operates itself. */
export const HOSTED_RUNNER = "github-hosted";

/** A name the ecosystem uses for a network cannot be given to another one. */
const KNOWN_NETWORKS: Record<string, string> = {
  testnet: Networks.TESTNET,
  mainnet: Networks.PUBLIC,
  futurenet: Networks.FUTURENET,
};

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;
const TAG = /^v[0-9A-Za-z][0-9A-Za-z._-]*$/;
const WORKFLOW = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// --- the files ---------------------------------------------------------------

/** A build a workflow made, attested and attached to a release. */
export interface ReleaseBuild {
  kind: "release";
  /** SHA-256 of the Wasm, which is also its hash on the ledger. */
  sha256: string;
  tag: string;
  /** The full commit the tag pointed at when the workflow ran. */
  commit: string;
  /** Path, in the repository, of the workflow that built and attested it. */
  workflow: string;
  artifact: { name: string; bytes: number };
  /** The release's page on GitHub. */
  release: string;
  /** The attestation's page on GitHub. */
  attestation: string;
}

/** A build made outside any workflow. Nothing can attest it afterwards. */
export interface UnattestedBuild {
  kind: "unattested";
  sha256: string;
  /** What is known about where it came from. */
  note: string;
}

export type Build = ReleaseBuild | UnattestedBuild;

/**
 * What a contract is for. `legacy` is one kept only so that what was paid
 * through it stays readable.
 */
export type Role = "demo-shop" | "example" | "legacy";
const ROLES: readonly string[] = ["demo-shop", "example", "legacy"];

export interface Deployed {
  id: string;
  role: Role;
  /** SHA-256 of the build it was created from, one of `builds`. */
  build: string;
  /** The transaction that created it, or null when that was not kept. */
  transaction: string | null;
}

export interface Deployment {
  schema: typeof DEPLOYMENT_SCHEMA;
  network: { name: string; passphrase: string };
  /** `owner/name` on GitHub. */
  repository: string;
  /** The build a new vault is created from (`PUBLISHED_WASM_HASH`). */
  current: string;
  builds: Build[];
  contracts: Deployed[];
}

/** What the release workflow writes beside the Wasm it built. */
export interface BuildManifest {
  schema: typeof BUILD_SCHEMA;
  repository: string;
  /** The ref the workflow ran on, such as `refs/tags/v0.1.0`. */
  ref: string;
  /** The tag, or null for a trial run on a branch, which publishes nothing. */
  tag: string | null;
  commit: string;
  workflow: string;
  /** The workflow run's page, or null outside GitHub Actions. */
  run: string | null;
  /** As the Wasm itself records them. */
  toolchain: { rust: string; sdk: string; stellarCli: string; target: string };
  artifact: { name: string; bytes: number; sha256: string; sourceRepo: string };
}

type Json = Record<string, unknown>;

function object(value: unknown, what: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  return value as Json;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${what} is not a list`);
  return value;
}

function text(value: unknown, what: string, pattern?: RegExp): string {
  if (typeof value !== "string" || value === "" || (pattern !== undefined && !pattern.test(value))) {
    throw new Error(`${what} is missing or malformed`);
  }
  return value;
}

function count(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error(`${what} is not a count`);
  return value;
}

function parseBuild(raw: unknown, repository: string): Build {
  const build = object(raw, "A build");
  const sha256 = text(build.sha256, "A build's sha256", HEX64);
  const what = `Build ${short(sha256)}`;
  if (build.kind === "unattested") return { kind: "unattested", sha256, note: text(build.note, `${what}: note`) };
  if (build.kind !== "release") throw new Error(`${what} is neither a release nor unattested`);

  const tag = text(build.tag, `${what}: tag`, TAG);
  const artifact = object(build.artifact, `${what}: artifact`);
  const release = text(build.release, `${what}: release`);
  const attestation = text(build.attestation, `${what}: attestation`);
  // A link that leaves the repository would send a reader to someone else's page.
  if (release !== `https://github.com/${repository}/releases/tag/${tag}`) {
    throw new Error(`${what}: release is not the page of ${tag} in ${repository}`);
  }
  const pages = `https://github.com/${repository}/attestations/`;
  if (!attestation.startsWith(pages) || !/^[0-9A-Za-z_-]+$/.test(attestation.slice(pages.length))) {
    throw new Error(`${what}: attestation is not an attestation's page in ${repository}`);
  }
  return {
    kind: "release",
    sha256,
    tag,
    commit: text(build.commit, `${what}: commit`, HEX40),
    workflow: text(build.workflow, `${what}: workflow`, WORKFLOW),
    artifact: { name: text(artifact.name, `${what}: artifact name`, FILE_NAME), bytes: count(artifact.bytes, `${what}: artifact bytes`) },
    release,
    attestation,
  };
}

/**
 * Reads a deployment manifest, checking every field. Throws with the reason
 * when it is not one: a manifest comes from a file, and what it says ends up
 * in a verdict.
 */
export function parseDeployment(raw: unknown): Deployment {
  const file = object(raw, "The manifest");
  if (file.schema !== DEPLOYMENT_SCHEMA) throw new Error(`The manifest is not a ${DEPLOYMENT_SCHEMA}`);

  const network = object(file.network, "network");
  const name = text(network.name, "network name", /^[a-z][a-z0-9-]*$/);
  const passphrase = text(network.passphrase, "network passphrase");
  const expected = KNOWN_NETWORKS[name];
  if (expected !== undefined && expected !== passphrase) {
    throw new Error(`The manifest calls its network ${name} but carries another network's passphrase`);
  }
  const owner = Object.entries(KNOWN_NETWORKS).find(([, known]) => known === passphrase)?.[0];
  if (owner !== undefined && owner !== name) {
    throw new Error(`The manifest carries the passphrase of ${owner} under the name ${name}`);
  }

  const repository = text(file.repository, "repository", REPOSITORY);
  const builds = list(file.builds, "builds").map((build) => parseBuild(build, repository));
  const hashes = builds.map((build) => build.sha256);
  if (new Set(hashes).size !== hashes.length) throw new Error("The manifest lists a build twice");
  const tags = builds.flatMap((build) => (build.kind === "release" ? [build.tag] : []));
  if (new Set(tags).size !== tags.length) throw new Error("The manifest lists a tag twice");

  const current = text(file.current, "current", HEX64);
  if (!hashes.includes(current)) throw new Error("current names a build the manifest does not list");

  const contracts = list(file.contracts, "contracts").map((raw): Deployed => {
    const contract = object(raw, "A contract");
    const id = text(contract.id, "A contract's id");
    if (!StrKey.isValidContract(id)) throw new Error(`${id} is not a contract id`);
    if (typeof contract.role !== "string" || !ROLES.includes(contract.role)) throw new Error(`${id}: unknown role`);
    const build = text(contract.build, `${id}: build`, HEX64);
    if (!hashes.includes(build)) throw new Error(`${id} names a build the manifest does not list`);
    const transaction = contract.transaction === null ? null : text(contract.transaction, `${id}: transaction`, HEX64);
    return { id, role: contract.role as Role, build, transaction };
  });
  const ids = contracts.map((contract) => contract.id);
  if (new Set(ids).size !== ids.length) throw new Error("The manifest lists a contract twice");

  return { schema: DEPLOYMENT_SCHEMA, network: { name, passphrase }, repository, current, builds, contracts };
}

/** Lowercase hex of the SHA-256 of `bytes`: a Wasm's hash on the ledger. */
export function sha256Hex(bytes: Uint8Array): string {
  return Buffer.from(hash(Buffer.from(bytes))).toString("hex");
}

/** The first twelve digits of a hash, for a line of text. Anything else as it is. */
export function short(value: string): string {
  return HEX64.test(value) || HEX40.test(value) ? value.slice(0, 12) : value;
}

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];
const META_SECTION = "contractmetav0";

/**
 * The entries a contract's Wasm carries about itself (SEP-46): the Rust, SDK
 * and CLI versions every build records, and whatever `--meta` added, such as
 * `source_repo`. They are part of the file, so part of its hash; nothing
 * checks what they claim.
 */
export function wasmMeta(wasm: Uint8Array): Record<string, string> {
  if (wasm.length < 8 || WASM_MAGIC.some((byte, i) => wasm[i] !== byte)) throw new Error("Not a Wasm file");
  const meta: Record<string, string> = {};
  let at = 8;
  /** An unsigned LEB128 number, as Wasm writes sizes. */
  const size = (): number => {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = wasm[at++];
      if (byte === undefined) break;
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error("The Wasm file is cut short");
  };
  while (at < wasm.length) {
    const id = wasm[at++];
    const length = size();
    const end = at + length;
    if (end > wasm.length) throw new Error("The Wasm file is cut short");
    // Section 0 is a custom section: a name, then bytes the network ignores.
    if (id === 0) {
      const nameLength = size();
      const name = Buffer.from(wasm.subarray(at, at + nameLength)).toString("latin1");
      if (name === META_SECTION) {
        for (const entry of xdr.decodeStream(xdr.ScMetaEntry, wasm.subarray(at + nameLength, end))) {
          meta[String(entry.v0.key)] = String(entry.v0.val);
        }
      }
    }
    at = end;
  }
  return meta;
}

/**
 * What is checked about a Wasm: its hash, its size, and the repository it
 * names. Entries that cannot be read name none; the hash is taken first, so
 * damaged bytes are still told apart from the right ones.
 */
export function artifactOf(wasm: Uint8Array): Artifact {
  let sourceRepo: string | null = null;
  try {
    sourceRepo = wasmMeta(wasm).source_repo ?? null;
  } catch {
    /* not a Wasm, or its entries are damaged */
  }
  return { sha256: sha256Hex(wasm), bytes: wasm.length, sourceRepo };
}

/** A line of a checksum file, as `sha256sum --check` reads it. */
export function checksumLine(sha256: string, name: string): string {
  return `${sha256}  ${name}\n`;
}

/**
 * The build manifest for `wasm`. The tools are taken from the Wasm's own
 * entries, not from what the workflow says it installed. Throws when the
 * Wasm does not name `repository`, because explorers look an attestation up
 * through that entry.
 */
export function buildManifest(
  wasm: Uint8Array,
  name: string,
  from: { repository: string; ref: string; commit: string; workflow: string; run: string | null },
): BuildManifest {
  const meta = wasmMeta(wasm);
  const sourceRepo = meta.source_repo;
  if (sourceRepo !== `github:${from.repository}`) {
    throw new Error(
      `The Wasm ${sourceRepo === undefined ? "has no source_repo entry" : `names ${sourceRepo}`}; build it with --meta source_repo=github:${from.repository}`,
    );
  }
  const recorded = (key: string): string => {
    const value = meta[key];
    if (value === undefined) throw new Error(`The Wasm does not record ${key}`);
    return value;
  };
  const tag = from.ref.startsWith("refs/tags/") ? from.ref.slice("refs/tags/".length) : null;
  return parseBuildManifest({
    schema: BUILD_SCHEMA,
    repository: from.repository,
    ref: from.ref,
    tag,
    commit: from.commit,
    workflow: from.workflow,
    run: from.run,
    toolchain: { rust: recorded("rsver"), sdk: recorded("rssdkver"), stellarCli: recorded("cliver"), target: "wasm32v1-none" },
    artifact: { name, bytes: wasm.length, sha256: sha256Hex(wasm), sourceRepo },
  });
}

export function parseBuildManifest(raw: unknown): BuildManifest {
  const file = object(raw, "The build manifest");
  if (file.schema !== BUILD_SCHEMA) throw new Error(`The build manifest is not a ${BUILD_SCHEMA}`);
  const toolchain = object(file.toolchain, "toolchain");
  const artifact = object(file.artifact, "artifact");
  const ref = text(file.ref, "ref", /^refs\/[A-Za-z0-9._\/-]+$/);
  const tag = file.tag === null ? null : text(file.tag, "tag", TAG);
  if ((tag === null) !== !ref.startsWith("refs/tags/") || (tag !== null && ref !== `refs/tags/${tag}`)) {
    throw new Error("The build manifest's tag and ref disagree");
  }
  return {
    schema: BUILD_SCHEMA,
    repository: text(file.repository, "repository", REPOSITORY),
    ref,
    tag,
    commit: text(file.commit, "commit", HEX40),
    workflow: text(file.workflow, "workflow", WORKFLOW),
    run: file.run === null ? null : text(file.run, "run", /^https:\/\/github\.com\//),
    toolchain: {
      rust: text(toolchain.rust, "toolchain rust"),
      sdk: text(toolchain.sdk, "toolchain sdk"),
      stellarCli: text(toolchain.stellarCli, "toolchain stellarCli"),
      target: text(toolchain.target, "toolchain target"),
    },
    artifact: {
      name: text(artifact.name, "artifact name", FILE_NAME),
      bytes: count(artifact.bytes, "artifact bytes"),
      sha256: text(artifact.sha256, "artifact sha256", HEX64),
      sourceRepo: text(artifact.sourceRepo, "artifact sourceRepo"),
    },
  };
}

// --- what GitHub says ----------------------------------------------------------

/**
 * A provenance statement as GitHub's API returns it. Read without checking
 * its signature, it is a claim: `stellar contract info build` and Lab show
 * this much. Only `Signer` below is checked.
 */
export interface Statement {
  /** SHA-256 of every file it speaks about. */
  subjects: string[];
  predicateType: string;
  /** `owner/name` of the repository whose workflow ran. */
  repository: string | null;
  workflow: string | null;
  ref: string | null;
  commit: string | null;
  runner: string | null;
  run: string | null;
}

/** Who signed an attestation, from its certificate. A workflow cannot set these. */
export interface Signer {
  repository: string;
  workflow: string;
  ref: string;
  commit: string;
  runner: string;
}

const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Json)[key] : undefined;
const GITHUB = "https://github.com/";
const repositoryOf = (url: string | null): string | null => (url?.startsWith(GITHUB) ? url.slice(GITHUB.length) : null);

function statementOf(raw: unknown): Statement {
  const subjects = field(raw, "subject");
  const predicate = field(raw, "predicate");
  const definition = field(predicate, "buildDefinition");
  const workflow = field(field(definition, "externalParameters"), "workflow");
  const sources = field(definition, "resolvedDependencies");
  const commits = (Array.isArray(sources) ? sources : []).flatMap((source) => {
    const commit = str(field(field(source, "digest"), "gitCommit"));
    return commit === null ? [] : [commit];
  });
  return {
    subjects: (Array.isArray(subjects) ? subjects : []).flatMap((subject) => {
      const digest = str(field(field(subject, "digest"), "sha256"));
      return digest === null ? [] : [digest];
    }),
    predicateType: str(field(raw, "predicateType")) ?? "",
    repository: repositoryOf(str(field(workflow, "repository"))),
    workflow: str(field(workflow, "path")),
    ref: str(field(workflow, "ref")),
    // One source, one commit. Anything else is not a build of one commit.
    commit: commits.length === 1 ? (commits[0] ?? null) : null,
    runner: str(field(field(field(definition, "internalParameters"), "github"), "runner_environment")),
    run: str(field(field(field(predicate, "runDetails"), "metadata"), "invocationId")),
  };
}

/** The signed bundles in the answer of GitHub's attestations API, to hand to `gh`. */
export function bundlesOf(body: unknown): unknown[] {
  const attestations = field(body, "attestations");
  if (!Array.isArray(attestations)) throw new Error("GitHub's answer is not a list of attestations");
  return attestations.flatMap((attestation) => {
    const bundle = field(attestation, "bundle");
    return typeof bundle === "object" && bundle !== null ? [bundle] : [];
  });
}

/** The statements in that answer. One that cannot be read is left out. */
export function readStatements(body: unknown): Statement[] {
  return bundlesOf(body).flatMap((bundle) => {
    const payload = str(field(field(bundle, "dsseEnvelope"), "payload"));
    if (payload === null) return [];
    try {
      return [statementOf(JSON.parse(Buffer.from(payload, "base64").toString("utf8")))];
    } catch {
      return [];
    }
  });
}

/**
 * Who signed, from the output of `gh attestation verify --format json`. The
 * workflow is the path inside the signer's repository; a workflow of another
 * repository keeps its whole address, which then matches nothing expected.
 */
export function readSigners(output: unknown): Signer[] {
  if (!Array.isArray(output)) throw new Error("gh did not print a list of verified attestations");
  return output.flatMap((verified) => {
    const certificate = field(field(field(verified, "verificationResult"), "signature"), "certificate");
    const repository = repositoryOf(str(field(certificate, "sourceRepositoryURI")));
    const signer = str(field(certificate, "buildSignerURI"));
    const ref = str(field(certificate, "sourceRepositoryRef"));
    const commit = str(field(certificate, "sourceRepositoryDigest"));
    const runner = str(field(certificate, "runnerEnvironment"));
    if (repository === null || signer === null || ref === null || commit === null || runner === null) return [];
    const path = signer.split("@")[0] ?? signer;
    const own = `${GITHUB}${repository}/`;
    return [{ repository, workflow: path.startsWith(own) ? path.slice(own.length) : path, ref, commit, runner }];
  });
}

// --- the evidence and the verdict ---------------------------------------------

/**
 * Something that was read, or why it could not be and, when the reader can
 * put that right (install a tool, sign it in), how.
 */
export type Reading<T> = { read: true; value: T } | { read: false; why: string; fix?: string };

/** The bytes that were checked. */
export interface Artifact {
  sha256: string;
  bytes: number;
  /** Their `source_repo` entry, or null without one. */
  sourceRepo: string | null;
}

export interface BuildEvidence {
  /** The code the network holds under the build's hash; null when it holds none. */
  artifact: Reading<Artifact | null>;
  /** The statements GitHub holds for that hash. */
  statements: Reading<Statement[]>;
  /** What `gh attestation verify` made of the signed bundles and those bytes. */
  signature: Reading<{ signers: Signer[] } | { refused: string }>;
}

export interface Evidence {
  /** A fixture is never a reading of a network, whatever it contains. */
  source: "live" | "fixture";
  /** The passphrase the RPC gives for itself. */
  network: Reading<string>;
  /**
   * By contract id: the hash of the Wasm its instance runs, a word for
   * anything that is not uploaded Wasm, or null when there is no such
   * contract.
   */
  executables: Record<string, Reading<string | null>>;
  /** By build hash, for release builds. */
  builds: Record<string, BuildEvidence>;
}

export type Status = "PASS" | "FAIL" | "BLOCKED";
export type LayerName = "network" | "release" | "artifact" | "meta" | "attestation" | "signature" | "source" | "ledger";

export interface Layer {
  layer: LayerName;
  /** The network, a release's tag, or a contract's id. */
  subject: string;
  status: Status;
  detail: string;
  /** For a layer BLOCKED by something the reader can put right: what to do. */
  fix?: string;
}

export interface Report {
  source: "live" | "fixture";
  network: string;
  layers: Layer[];
  /** Contracts that run a release whose every layer passed. */
  verified: string[];
  /** Contracts that run a build no workflow made: no check here covers them. */
  unattested: string[];
  /** Every layer passed and at least one contract is verified. */
  complete: boolean;
  /** At least one layer found the evidence to differ from the manifest. */
  failed: boolean;
}

const UNREAD = { read: false, why: "not looked up" } as const;

/**
 * Compares the evidence with the manifest. PASS means the evidence was read
 * and agrees; FAIL that it was read and differs, or does not exist where the
 * manifest says it does; BLOCKED that it could not be read.
 */
export function judge(deployment: Deployment, evidence: Evidence): Report {
  const layers: Layer[] = [];
  const add = (layer: LayerName, subject: string, status: Status, detail: string, fix?: string): boolean => {
    layers.push(fix === undefined ? { layer, subject, status, detail } : { layer, subject, status, detail, fix });
    return status === "PASS";
  };
  const { repository } = deployment;

  const served = evidence.network;
  const onNetwork = !served.read
    ? add("network", deployment.network.name, "BLOCKED", served.why)
    : served.value !== deployment.network.passphrase
      ? add("network", deployment.network.name, "FAIL", `the RPC serves "${served.value}", the manifest is for "${deployment.network.passphrase}"`)
      : add("network", deployment.network.name, "PASS", `the RPC serves "${served.value}"`);

  const releases = deployment.builds.filter((build): build is ReleaseBuild => build.kind === "release");
  if (releases.length === 0) {
    add("release", "-", "BLOCKED", "no release is recorded: no build listed here was made and attested by a workflow");
  }

  /** Releases whose own five layers all passed. */
  const sound = new Set<string>();
  for (const build of releases) {
    const found = evidence.builds[build.sha256];
    let ok = true;
    const mark = (layer: LayerName, status: Status, detail: string, fix?: string) => {
      if (!add(layer, build.tag, status, detail, fix)) ok = false;
    };

    const artifact = found?.artifact ?? UNREAD;
    let bytes: Artifact | null = null;
    if (!artifact.read) mark("artifact", "BLOCKED", artifact.why);
    else if (artifact.value === null) mark("artifact", "FAIL", `the network holds no code with hash ${short(build.sha256)}`);
    else if (artifact.value.sha256 !== build.sha256) {
      mark("artifact", "FAIL", `the bytes hash to ${short(artifact.value.sha256)}, the manifest names ${short(build.sha256)}`);
    } else if (artifact.value.bytes !== build.artifact.bytes) {
      mark("artifact", "FAIL", `${artifact.value.bytes} bytes, the manifest says ${build.artifact.bytes}`);
    } else {
      bytes = artifact.value;
      mark("artifact", "PASS", `${bytes.bytes} bytes on the network hash to ${short(build.sha256)}`);
    }

    const named = `github:${repository}`;
    if (bytes === null) mark("meta", "BLOCKED", "no bytes to read it from");
    else if (bytes.sourceRepo === null) mark("meta", "FAIL", "the Wasm has no readable source_repo entry, so an explorer cannot look its attestation up");
    else if (bytes.sourceRepo !== named) mark("meta", "FAIL", `the Wasm names ${bytes.sourceRepo}, not ${named}`);
    else mark("meta", "PASS", `the Wasm names ${named}`);

    const statements = found?.statements ?? UNREAD;
    let stated: Statement | null = null;
    if (!statements.read) mark("attestation", "BLOCKED", statements.why);
    else {
      const about = statements.value.filter(
        (statement) => statement.predicateType === PROVENANCE && statement.subjects.includes(build.sha256),
      );
      stated = about.find((statement) => statement.repository === repository && statement.workflow === build.workflow) ?? null;
      const other = about[0];
      if (other === undefined) mark("attestation", "FAIL", `GitHub holds no build provenance for sha256:${short(build.sha256)} in ${repository}`);
      else if (stated === null) {
        mark("attestation", "FAIL", `the provenance names ${other.repository ?? "no repository"} and ${other.workflow ?? "no workflow"}, not ${repository} and ${build.workflow}`);
        stated = other;
      } else mark("attestation", "PASS", `GitHub holds build provenance for these bytes, from ${build.workflow}`);
    }

    const signature: BuildEvidence["signature"] = found?.signature ?? UNREAD;
    let signer: Signer | null = null;
    if (!signature.read) mark("signature", "BLOCKED", signature.why, signature.fix);
    else if ("refused" in signature.value) mark("signature", "FAIL", `gh attestation verify refused it: ${signature.value.refused}`);
    else {
      signer =
        signature.value.signers.find(
          (candidate) =>
            candidate.repository === repository && candidate.workflow === build.workflow && candidate.runner === HOSTED_RUNNER,
        ) ?? null;
      if (signer === null) mark("signature", "FAIL", `signed, but not by ${build.workflow} of ${repository} on a GitHub-hosted runner`);
      else mark("signature", "PASS", `signed by ${build.workflow} of ${repository} on a GitHub-hosted runner`);
    }

    // The certificate cannot be set by the workflow; the statement can.
    const facts =
      signer !== null
        ? { commit: signer.commit, ref: signer.ref, by: "the certificate" }
        : stated !== null
          ? { commit: stated.commit, ref: stated.ref, by: "the unsigned statement" }
          : null;
    const ref = `refs/tags/${build.tag}`;
    if (facts === null) mark("source", "BLOCKED", "no attestation to read the commit from");
    else if (facts.commit !== build.commit) {
      mark("source", "FAIL", `${facts.by} names commit ${facts.commit === null ? "none" : short(facts.commit)}, the manifest ${short(build.commit)}`);
    } else if (facts.ref !== ref) mark("source", "FAIL", `${facts.by} names ${facts.ref ?? "no ref"}, the manifest ${ref}`);
    else mark("source", "PASS", `commit ${short(build.commit)} at ${build.tag}, as ${facts.by} says`);

    if (ok) sound.add(build.sha256);
  }

  const verified: string[] = [];
  const unattested: string[] = [];
  for (const contract of deployment.contracts) {
    const build = deployment.builds.find((candidate) => candidate.sha256 === contract.build);
    const label = build?.kind === "release" ? `release ${build.tag}` : "unattested build";
    const runs = evidence.executables[contract.id] ?? UNREAD;
    let ok: boolean;
    if (!onNetwork) ok = add("ledger", contract.id, "BLOCKED", "not read: the manifest's network was not confirmed");
    else if (!runs.read) ok = add("ledger", contract.id, "BLOCKED", runs.why);
    else if (runs.value === null) ok = add("ledger", contract.id, "FAIL", `${contract.role}: the network has no contract with this id`);
    else if (runs.value !== contract.build) {
      ok = add("ledger", contract.id, "FAIL", `${contract.role}: runs ${short(runs.value)}, the manifest says ${short(contract.build)}`);
    } else ok = add("ledger", contract.id, "PASS", `${contract.role}: runs ${short(contract.build)} (${label})`);

    if (build?.kind !== "release") unattested.push(contract.id);
    else if (ok && sound.has(build.sha256)) verified.push(contract.id);
  }
  for (const build of releases) {
    if (!deployment.contracts.some((contract) => contract.build === build.sha256)) {
      add("ledger", build.tag, "BLOCKED", "no contract in this manifest runs this release");
    }
  }

  return {
    source: evidence.source,
    network: deployment.network.name,
    layers,
    verified,
    unattested,
    complete: verified.length > 0 && layers.every((layer) => layer.status === "PASS"),
    failed: layers.some((layer) => layer.status === "FAIL"),
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The report as lines of text. The word VERIFIED is printed only for
 * evidence read from a network: a fixture can match, and that is all.
 */
export function reportLines(deployment: Deployment, report: Report, manifest: string): string[] {
  const fixture = report.source === "fixture";
  const lines = [
    `Manifest: ${manifest} (${deployment.network.name}, ${deployment.repository})`,
    fixture
      ? "Evidence: FIXTURE. Made-up values from that file; nothing was read from a network or from GitHub."
      : "Evidence: read just now from the RPC and from GitHub.",
    "",
  ];
  const width = Math.max(...report.layers.map((layer) => (layer.subject.length > 20 ? 11 : layer.subject.length)));
  for (const layer of report.layers) {
    const subject = layer.subject.length > 20 ? `${layer.subject.slice(0, 5)}…${layer.subject.slice(-5)}` : layer.subject;
    lines.push(`  ${layer.status.padEnd(8)} ${layer.layer.padEnd(12)} ${subject.padEnd(width)}  ${layer.detail}`);
  }
  lines.push("");

  const blocked = report.layers.filter((layer) => layer.status === "BLOCKED").length;
  const failed = report.layers.filter((layer) => layer.status === "FAIL").length;
  const tags = deployment.builds.flatMap((build) =>
    build.kind === "release" && deployment.contracts.some((contract) => contract.build === build.sha256 && report.verified.includes(contract.id))
      ? [build.tag]
      : [],
  );
  if (fixture) {
    lines.push(
      report.complete
        ? "Result: FIXTURE MATCH. Every layer agrees with the fixture. This tests the checker; it says nothing about any network."
        : failed > 0
          ? `Result: FIXTURE MISMATCH. ${plural(failed, "layer differs", "layers differ")} from the fixture's manifest.`
          : `Result: FIXTURE INCOMPLETE. ${plural(blocked, "layer", "layers")} could not be checked.`,
    );
  } else if (report.complete) {
    lines.push(
      `Result: VERIFIED on ${report.network}. ${plural(report.verified.length, "contract runs", "contracts run")} ${tags.join(", ")}, built and attested by a workflow of ${deployment.repository}.`,
    );
  } else if (failed > 0) {
    lines.push(`Result: MISMATCH. ${plural(failed, "layer differs", "layers differ")} from the manifest.`);
  } else {
    lines.push(`Result: NOT VERIFIED. ${plural(blocked, "layer", "layers")} could not be checked.`);
  }
  // A layer BLOCKED for a reason the reader can put right (no gh, an old one,
  // no way to Sigstore) says how, once however many releases it blocked.
  const fixes = report.layers.flatMap((layer) =>
    layer.status === "BLOCKED" && layer.fix !== undefined ? [`How to check the ${layer.layer} layer: ${layer.fix}`] : [],
  );
  lines.push(...new Set(fixes));
  if (report.unattested.length > 0) {
    lines.push(
      `Not covered: ${plural(report.unattested.length, "contract runs", "contracts run")} a build no workflow made. Nothing above says where that code came from.`,
    );
  }
  const current = deployment.builds.find((build) => build.sha256 === deployment.current);
  lines.push(
    `New vaults are created from ${short(deployment.current)} (${current?.kind === "release" ? `release ${current.tag}` : "an unattested build"}).`,
  );
  return lines;
}

// --- fixtures -------------------------------------------------------------------

export interface Fixture {
  deployment: Deployment;
  evidence: Evidence;
}

/**
 * A manifest and made-up evidence in one file, for trying the checker with
 * no network. The Wasm in it is hashed and read like any other, so a fixture
 * can be made to disagree with itself.
 *
 * `evidence.network` is the passphrase the RPC would give, or null for an RPC
 * that does not answer. `wasm` is the code the network would hold, base64 by
 * hash. `attestations` are statements by hash, or null for a GitHub that does
 * not answer. `signatures` are, by hash, the signers `gh` would report, a
 * refusal, or nothing when `gh` did not run.
 */
export function parseFixture(raw: unknown): Fixture {
  const file = object(raw, "The fixture");
  if (file.fixture !== FIXTURE_SCHEMA) throw new Error(`The file is not a ${FIXTURE_SCHEMA}`);
  const deployment = parseDeployment(file.deployment);
  const given = object(file.evidence, "evidence");
  const said = "as the fixture says";

  const online = typeof given.network === "string";
  const offline = { read: false, why: `the RPC did not answer (${said})` } as const;
  const network: Reading<string> = online ? { read: true, value: given.network as string } : offline;

  const running = online ? object(given.executables, "executables") : {};
  const executables: Record<string, Reading<string | null>> = {};
  for (const contract of deployment.contracts) {
    const value = running[contract.id];
    executables[contract.id] = online ? { read: true, value: typeof value === "string" ? value : null } : offline;
  }

  const wasm = object(given.wasm ?? {}, "wasm");
  const attestations = given.attestations === null ? null : object(given.attestations, "attestations");
  const signatures = object(given.signatures ?? {}, "signatures");
  const builds: Record<string, BuildEvidence> = {};
  for (const build of deployment.builds) {
    if (build.kind !== "release") continue;
    const code = wasm[build.sha256];
    let artifact: Reading<Artifact | null> = offline;
    if (online && typeof code === "string") artifact = { read: true, value: artifactOf(Buffer.from(code, "base64")) };
    else if (online) artifact = { read: true, value: null };

    const stated = attestations?.[build.sha256];
    const signed = signatures[build.sha256];
    builds[build.sha256] = {
      artifact,
      statements:
        attestations === null
          ? { read: false, why: `GitHub did not answer (${said})` }
          : { read: true, value: list(stated ?? [], "attestations").map((statement) => statementLike(statement)) },
      signature:
        signed === undefined || signed === null
          ? { read: false, why: `gh did not run (${said})` }
          : Array.isArray(signed)
            ? { read: true, value: { signers: signed.map((signer) => signerLike(signer)) } }
            : { read: true, value: { refused: text(object(signed, "a signature").refused, "a refusal") } },
    };
  }
  return { deployment, evidence: { source: "fixture", network, executables, builds } };
}

function statementLike(raw: unknown): Statement {
  const statement = object(raw, "A statement");
  return {
    subjects: list(statement.subjects, "subjects").map((subject) => text(subject, "a subject")),
    predicateType: text(statement.predicateType, "predicateType"),
    repository: str(statement.repository),
    workflow: str(statement.workflow),
    ref: str(statement.ref),
    commit: str(statement.commit),
    runner: str(statement.runner),
    run: str(statement.run),
  };
}

function signerLike(raw: unknown): Signer {
  const signer = object(raw, "A signer");
  return {
    repository: text(signer.repository, "signer repository"),
    workflow: text(signer.workflow, "signer workflow"),
    ref: text(signer.ref, "signer ref"),
    commit: text(signer.commit, "signer commit"),
    runner: text(signer.runner, "signer runner"),
  };
}
