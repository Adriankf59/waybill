import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Networks } from "@stellar/stellar-sdk";

import { PUBLISHED_WASM_HASH } from "../../sdk/src/index.ts";
import { manifestCommand, verifyCommand } from "../src/commands.ts";
import {
  artifactOf,
  buildManifest,
  checksumLine,
  judge,
  parseBuildManifest,
  parseDeployment,
  parseFixture,
  PROVENANCE,
  readSigners,
  readStatements,
  reportLines,
  sha256Hex,
  wasmMeta,
  type Evidence,
  type Layer,
  type LayerName,
  type Status,
} from "../src/deployment.ts";

const FIXTURE = "packages/release/test/fixture.json";
const MANIFEST = "deployments/testnet.json";

// --- helpers --------------------------------------------------------------------

type Loose = Record<string, any>;

/** The shipped fixture, as a value a test may change. */
function fixture(): Loose {
  return JSON.parse(readFileSync(FIXTURE, "utf8")) as Loose;
}

/** The hash of the fixture's release build. */
function released(file: Loose): string {
  return file.deployment.builds.find((build: Loose) => build.kind === "release").sha256;
}

function report(file: Loose) {
  const { deployment, evidence } = parseFixture(file);
  return { deployment, ...judge(deployment, evidence) };
}

function statusOf(layers: Layer[], layer: LayerName): Status[] {
  return layers.filter((one) => one.layer === layer).map((one) => one.status);
}

/** Runs the command on `file` as a fixture and returns its exit code and output. */
async function command(file: Loose, ...flags: string[]): Promise<{ code: number; text: string }> {
  const folder = mkdtempSync(join(tmpdir(), "waybill-release-test-"));
  try {
    const path = join(folder, "fixture.json");
    writeFileSync(path, JSON.stringify(file));
    const lines: string[] = [];
    const code = await verifyCommand(["--fixture", path, ...flags], (line) => lines.push(line));
    return { code, text: lines.join("\n") };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// A Wasm with nothing in it but entries about itself, written by hand so the
// reader under test is not also the writer.
const xdrString = (value: string) => {
  const bytes = Buffer.from(value, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
};
const leb = (value: number) => {
  const out: number[] = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value !== 0) byte |= 0x80;
    out.push(byte);
  } while (value !== 0);
  return Buffer.from(out);
};
const customSection = (name: string, data: Buffer) => {
  const body = Buffer.concat([leb(name.length), Buffer.from(name, "latin1"), data]);
  return Buffer.concat([Buffer.from([0]), leb(body.length), body]);
};
const WASM_HEADER = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
function wasmWith(...sections: Record<string, string>[]): Buffer {
  return Buffer.concat([
    WASM_HEADER,
    ...sections.map((entries) =>
      customSection(
        "contractmetav0",
        Buffer.concat(Object.entries(entries).map(([key, value]) => Buffer.concat([Buffer.alloc(4), xdrString(key), xdrString(value)]))),
      ),
    ),
  ]);
}
const TOOLS = { rsver: "1.93.1", rssdkver: "30.0.0#abc", cliver: "30.0.1#def" };

/** Replaces the fixture's release build with `wasm`, everywhere its hash is named. */
function rebuilt(file: Loose, wasm: Buffer): Loose {
  const before = released(file);
  const after = sha256Hex(wasm);
  const next = JSON.parse(JSON.stringify(file).replaceAll(before, after)) as Loose;
  next.evidence.wasm[after] = wasm.toString("base64");
  next.deployment.builds.find((build: Loose) => build.kind === "release").artifact.bytes = wasm.length;
  return next;
}

// --- D02: only a complete match passes ------------------------------------------

test("D02 a complete match passes every layer, and only then does --strict succeed", async () => {
  const file = fixture();
  const result = report(file);
  assert.deepEqual([...new Set(result.layers.map((layer) => layer.status))], ["PASS"]);
  assert.deepEqual(
    result.layers.map((layer) => layer.layer),
    ["network", "artifact", "meta", "attestation", "signature", "source", "ledger", "ledger"],
  );
  assert.equal(result.complete, true);
  assert.equal(result.failed, false);
  // The contract on the release is verified; the one on a build no workflow
  // made is named as not covered, not counted.
  assert.equal(result.verified.length, 1);
  assert.equal(result.unattested.length, 1);

  const strict = await command(file, "--strict");
  assert.equal(strict.code, 0);
  assert.match(strict.text, /FIXTURE MATCH/);
  assert.match(strict.text, /Not covered: 1 contract runs a build no workflow made/);
});

test("D02 another artifact: the network's code does not hash to what the manifest names", async () => {
  const file = fixture();
  const other = wasmWith({ ...TOOLS, source_repo: "github:example-owner/example-contract" }, { extra: "one byte more" });
  file.evidence.wasm[released(file)] = other.toString("base64");
  const result = report(file);
  assert.deepEqual(statusOf(result.layers, "artifact"), ["FAIL"]);
  assert.deepEqual(statusOf(result.layers, "meta"), ["BLOCKED"]);
  assert.equal(result.complete, false);
  assert.deepEqual(result.verified, []);
  assert.equal((await command(file, "--strict")).code, 1);
  assert.equal((await command(file)).code, 1);

  // One byte changed and the size kept: only the hash tells.
  const flipped = fixture();
  const bytes = Buffer.from(flipped.evidence.wasm[released(flipped)], "base64");
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
  flipped.evidence.wasm[released(flipped)] = bytes.toString("base64");
  const differs = report(flipped);
  assert.deepEqual(statusOf(differs.layers, "artifact"), ["FAIL"]);
  assert.match(differs.layers.find((layer) => layer.layer === "artifact")?.detail ?? "", /the bytes hash to/);
  assert.deepEqual(differs.verified, []);

  // Bytes that are not a Wasm at all are hashed all the same, and name no repository.
  assert.deepEqual(artifactOf(Buffer.from("not a wasm")), { sha256: sha256Hex(Buffer.from("not a wasm")), bytes: 10, sourceRepo: null });

  // The right hash with a wrong size in the manifest is a manifest that is wrong.
  const sized = fixture();
  sized.deployment.builds.find((build: Loose) => build.kind === "release").artifact.bytes += 1;
  assert.deepEqual(statusOf(report(sized).layers, "artifact"), ["FAIL"]);

  // Code the network does not hold at all.
  const absent = fixture();
  delete absent.evidence.wasm[released(absent)];
  assert.deepEqual(statusOf(report(absent).layers, "artifact"), ["FAIL"]);
  assert.equal((await command(absent, "--strict")).code, 1);
});

test("D02 the wrong network: nothing read from it counts", async () => {
  const file = fixture();
  file.evidence.network = Networks.TESTNET;
  const result = report(file);
  assert.deepEqual(statusOf(result.layers, "network"), ["FAIL"]);
  assert.deepEqual(statusOf(result.layers, "ledger"), ["BLOCKED", "BLOCKED"]);
  assert.deepEqual(result.verified, []);
  assert.equal((await command(file, "--strict")).code, 1);

  // A manifest cannot give one network's name to another's passphrase.
  const mixed = fixture();
  mixed.deployment.network = { name: "testnet", passphrase: Networks.PUBLIC };
  assert.throws(() => parseFixture(mixed), /another network's passphrase/);
  const renamed = fixture();
  renamed.deployment.network = { name: "fixture", passphrase: Networks.PUBLIC };
  assert.throws(() => parseFixture(renamed), /passphrase of mainnet/);
  assert.equal((await command(mixed, "--strict")).code, 2);
});

test("D02 another commit or another tag: the source is not the one the manifest names", async () => {
  const commit = fixture();
  const hash = released(commit);
  commit.evidence.signatures[hash][0].commit = "f".repeat(40);
  commit.evidence.attestations[hash][0].commit = "f".repeat(40);
  const moved = report(commit);
  assert.deepEqual(statusOf(moved.layers, "source"), ["FAIL"]);
  assert.deepEqual(statusOf(moved.layers, "signature"), ["PASS"]);
  assert.deepEqual(moved.verified, []);
  assert.equal((await command(commit, "--strict")).code, 1);

  const tag = fixture();
  tag.evidence.signatures[released(tag)][0].ref = "refs/tags/v9.9.9";
  assert.deepEqual(statusOf(report(tag).layers, "source"), ["FAIL"]);
  const branch = fixture();
  branch.evidence.signatures[released(branch)][0].ref = "refs/heads/main";
  assert.deepEqual(statusOf(report(branch).layers, "source"), ["FAIL"]);

  // The certificate decides, not the statement a workflow could have written.
  const forged = fixture();
  forged.evidence.signatures[released(forged)][0].commit = "f".repeat(40);
  assert.deepEqual(statusOf(report(forged).layers, "source"), ["FAIL"]);
});

test("D02 another contract: it runs other code, or is not there", async () => {
  const file = fixture();
  const shop = file.deployment.contracts[0].id;
  file.evidence.executables[shop] = "a".repeat(64);
  const result = report(file);
  assert.deepEqual(statusOf(result.layers, "ledger"), ["FAIL", "PASS"]);
  assert.deepEqual(result.verified, []);
  assert.equal((await command(file, "--strict")).code, 1);

  const gone = fixture();
  delete gone.evidence.executables[shop];
  assert.deepEqual(statusOf(report(gone).layers, "ledger"), ["FAIL", "PASS"]);

  // A built-in asset contract, or one whose code another contract sets.
  const asset = fixture();
  asset.evidence.executables[shop] = "contractExecutableStellarAsset";
  assert.deepEqual(statusOf(report(asset).layers, "ledger"), ["FAIL", "PASS"]);

  // The contract on the old build must run what the manifest says as well.
  const old = fixture();
  old.evidence.executables[old.deployment.contracts[1].id] = released(old);
  assert.deepEqual(statusOf(report(old).layers, "ledger"), ["PASS", "FAIL"]);
  assert.equal(report(old).complete, false);
});

test("D02 no attestation: GitHub holds none, or holds one for something else", async () => {
  const file = fixture();
  const hash = released(file);
  file.evidence.attestations = {};
  file.evidence.signatures = {};
  const result = report(file);
  assert.deepEqual(statusOf(result.layers, "attestation"), ["FAIL"]);
  assert.deepEqual(statusOf(result.layers, "signature"), ["BLOCKED"]);
  assert.deepEqual(statusOf(result.layers, "source"), ["BLOCKED"]);
  assert.deepEqual(result.verified, []);
  assert.equal((await command(file, "--strict")).code, 1);

  // A statement about other bytes, of another kind, or from another repository or workflow.
  for (const change of [
    (statement: Loose) => (statement.subjects = ["b".repeat(64)]),
    (statement: Loose) => (statement.predicateType = "https://example.com/another-kind"),
    (statement: Loose) => (statement.repository = "someone-else/example-contract"),
    (statement: Loose) => (statement.workflow = ".github/workflows/ci.yml"),
  ]) {
    const other = fixture();
    change(other.evidence.attestations[hash][0]);
    assert.deepEqual(statusOf(report(other).layers, "attestation"), ["FAIL"]);
    assert.equal(report(other).complete, false);
  }

  // GitHub not answering is not the same as GitHub holding nothing.
  const silent = fixture();
  silent.evidence.attestations = null;
  delete silent.evidence.signatures[hash];
  const unread = report(silent);
  assert.deepEqual(statusOf(unread.layers, "attestation"), ["BLOCKED"]);
  assert.equal(unread.failed, false);
  assert.equal((await command(silent)).code, 0);
  assert.equal((await command(silent, "--strict")).code, 1);
});

test("D02 the RPC offline: blocked, not failed, and never a pass", async () => {
  const file = fixture();
  file.evidence.network = null;
  const result = report(file);
  assert.deepEqual(statusOf(result.layers, "network"), ["BLOCKED"]);
  assert.deepEqual(statusOf(result.layers, "artifact"), ["BLOCKED"]);
  assert.deepEqual(statusOf(result.layers, "ledger"), ["BLOCKED", "BLOCKED"]);
  assert.equal(result.failed, false);
  assert.equal(result.complete, false);
  assert.deepEqual(result.verified, []);

  const loose = await command(file);
  assert.equal(loose.code, 0);
  assert.match(loose.text, /FIXTURE INCOMPLETE/);
  const strict = await command(file, "--strict");
  assert.equal(strict.code, 1);
  assert.match(strict.text, /--strict: this is not a complete match/);
});

test("a signature gh refuses, or one by another signer, fails; without gh it is blocked", async () => {
  const hash = released(fixture());

  const refused = fixture();
  refused.evidence.signatures[hash] = { refused: 'Error: verifying with issuer "sigstore.dev"' };
  assert.deepEqual(statusOf(report(refused).layers, "signature"), ["FAIL"]);
  assert.equal((await command(refused, "--strict")).code, 1);

  for (const change of [
    (signer: Loose) => (signer.repository = "someone-else/example-contract"),
    (signer: Loose) => (signer.workflow = ".github/workflows/ci.yml"),
    (signer: Loose) => (signer.workflow = "https://github.com/someone-else/builder/.github/workflows/release.yml"),
    (signer: Loose) => (signer.runner = "self-hosted"),
  ]) {
    const other = fixture();
    change(other.evidence.signatures[hash][0]);
    assert.deepEqual(statusOf(report(other).layers, "signature"), ["FAIL"]);
    assert.deepEqual(report(other).verified, []);
  }

  // The statement alone agrees, and says so, but nothing is verified.
  const unsigned = fixture();
  delete unsigned.evidence.signatures[hash];
  const result = report(unsigned);
  assert.deepEqual(statusOf(result.layers, "signature"), ["BLOCKED"]);
  assert.deepEqual(statusOf(result.layers, "source"), ["PASS"]);
  assert.match(result.layers.find((layer) => layer.layer === "source")?.detail ?? "", /unsigned statement/);
  assert.equal(result.complete, false);
  assert.deepEqual(result.verified, []);
  assert.equal((await command(unsigned, "--strict")).code, 1);
});

test("a release whose Wasm does not name the repository fails, as does one no contract runs", async () => {
  const bare = rebuilt(fixture(), wasmWith(TOOLS));
  assert.deepEqual(statusOf(report(bare).layers, "meta"), ["FAIL"]);
  assert.deepEqual(statusOf(report(bare).layers, "artifact"), ["PASS"]);
  assert.equal((await command(bare, "--strict")).code, 1);

  const elsewhere = rebuilt(fixture(), wasmWith({ ...TOOLS, source_repo: "github:someone-else/example-contract" }));
  assert.deepEqual(statusOf(report(elsewhere).layers, "meta"), ["FAIL"]);

  const unused = fixture();
  unused.deployment.contracts = [unused.deployment.contracts[1]];
  const result = report(unused);
  assert.deepEqual(statusOf(result.layers, "ledger"), ["PASS", "BLOCKED"]);
  assert.equal(result.complete, false);
});

test("a manifest with no release is not verified, however well the ledger agrees", async () => {
  const file = fixture();
  const hash = released(file);
  file.deployment.builds = file.deployment.builds.filter((build: Loose) => build.kind !== "release");
  file.deployment.contracts = [file.deployment.contracts[1]];
  file.deployment.current = file.deployment.builds[0].sha256;
  delete file.evidence.executables[hash];
  const result = report(file);
  assert.deepEqual(statusOf(result.layers, "release"), ["BLOCKED"]);
  assert.deepEqual(statusOf(result.layers, "ledger"), ["PASS"]);
  assert.equal(result.failed, false);
  assert.equal(result.complete, false);
  assert.equal((await command(file)).code, 0);
  assert.equal((await command(file, "--strict")).code, 1);
});

test("a fixture is never reported as verified, whatever network it names", async () => {
  const match = await command(fixture(), "--strict");
  assert.doesNotMatch(match.text, /VERIFIED/);
  assert.match(match.text, /Evidence: FIXTURE\./);

  // The same values under testnet's name and passphrase.
  const testnet = fixture();
  testnet.deployment.network = { name: "testnet", passphrase: Networks.TESTNET };
  testnet.evidence.network = Networks.TESTNET;
  const named = await command(testnet, "--strict");
  assert.equal(named.code, 0);
  assert.doesNotMatch(named.text, /VERIFIED/);
  assert.match(named.text, /FIXTURE MATCH/);
  assert.match(named.text, /says nothing about any network/);

  // Only evidence read from a network gets the word.
  const { deployment, evidence } = parseFixture(testnet);
  const live: Evidence = { ...evidence, source: "live" };
  const lines = reportLines(deployment, judge(deployment, live), "manifest.json").join("\n");
  assert.match(lines, /Result: VERIFIED on testnet\. 1 contract runs v0\.0\.1/);

  // A fixture is read from its file alone: the reader of networks is never called.
  const unread = async (): Promise<Evidence> => {
    throw new Error("a fixture run read the network");
  };
  assert.equal(await verifyCommand(["--fixture", FIXTURE, "--strict"], () => {}, { gather: unread, env: {} }), 0);

  // --fixture cannot be mixed with a real manifest or an RPC.
  const out: string[] = [];
  assert.equal(await verifyCommand(["--fixture", FIXTURE, "--rpc", "https://example.com"], (line) => out.push(line)), 2);
});

test("--json carries the same verdict as the text", async () => {
  const { code, text } = await command(fixture(), "--json", "--strict");
  assert.equal(code, 0);
  const parsed = JSON.parse(text);
  assert.equal(parsed.source, "fixture");
  assert.equal(parsed.complete, true);
  assert.equal(parsed.strict, true);
  assert.equal(parsed.layers.length, 8);
});

// --- the manifest in this repository ----------------------------------------------

test("the testnet manifest reads, and lists the code new vaults are created from", () => {
  const deployment = parseDeployment(JSON.parse(readFileSync(MANIFEST, "utf8")));
  assert.equal(deployment.network.passphrase, Networks.TESTNET);
  assert.equal(deployment.repository, "Adriankf59/waybill");
  // `PUBLISHED_WASM_HASH` and the manifest move together.
  assert.equal(deployment.current, PUBLISHED_WASM_HASH);
  assert.ok(deployment.contracts.some((contract) => contract.role === "demo-shop"));
  // The vault the examples and the dashboard's link use.
  assert.ok(deployment.contracts.some((contract) => contract.id === "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF"));
});

test("the command reads the manifest's network through what it is given, and needs an RPC for an unknown one", async () => {
  const deployment = parseDeployment(JSON.parse(readFileSync(MANIFEST, "utf8")));
  const asked: string[] = [];
  const lines: string[] = [];
  // Evidence that agrees with the manifest on every contract, read by no network.
  const gather = async (given: typeof deployment, sources: { rpcUrl: string }): Promise<Evidence> => {
    asked.push(sources.rpcUrl);
    return {
      source: "live",
      network: { read: true, value: given.network.passphrase },
      executables: Object.fromEntries(given.contracts.map((contract) => [contract.id, { read: true, value: contract.build }])),
      builds: {},
    };
  };
  const code = await verifyCommand([], (line) => lines.push(line), { gather, env: {} });
  assert.deepEqual(asked, ["https://soroban-testnet.stellar.org"]);
  const releases = deployment.builds.filter((build) => build.kind === "release").length;
  if (releases === 0) {
    // Until a release is recorded: nothing fails, and nothing is verified.
    assert.equal(code, 0);
    assert.match(lines.join("\n"), /Result: NOT VERIFIED/);
    assert.equal(await verifyCommand(["--strict"], () => {}, { gather, env: {} }), 1);
  }

  const folder = mkdtempSync(join(tmpdir(), "waybill-release-test-"));
  try {
    const elsewhere = join(folder, "elsewhere.json");
    writeFileSync(elsewhere, JSON.stringify({ ...fixture().deployment }));
    const said: string[] = [];
    assert.equal(await verifyCommand(["--manifest", elsewhere], (line) => said.push(line), { gather, env: {} }), 2);
    assert.match(said.join("\n"), /No RPC is known for fixture/);
    assert.equal(await verifyCommand(["--manifest", elsewhere, "--rpc", "http://127.0.0.1:1"], () => {}, { gather, env: {} }), 0);
    assert.equal(await verifyCommand(["--manifest", join(folder, "missing.json")], () => {}, { gather, env: {} }), 2);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a manifest is refused for anything it does not spell out", () => {
  const good = () => fixture().deployment;
  assert.doesNotThrow(() => parseDeployment(good()));
  const broken: [string, (manifest: Loose) => void][] = [
    ["schema", (m) => (m.schema = "waybill-deployment/2")],
    ["repository", (m) => (m.repository = "https://github.com/example-owner/example-contract")],
    ["current", (m) => (m.current = "c".repeat(64))],
    ["a build listed twice", (m) => m.builds.push(m.builds[0])],
    ["a short hash", (m) => (m.builds[0].sha256 = "abc")],
    ["an unknown kind", (m) => (m.builds[0].kind = "verified")],
    ["a short commit", (m) => (m.builds[1].commit = "0123456")],
    ["a workflow outside .github", (m) => (m.builds[1].workflow = "release.yml")],
    ["a release page elsewhere", (m) => (m.builds[1].release = "https://github.com/someone-else/example-contract/releases/tag/v0.0.1")],
    ["a release page of another tag", (m) => (m.builds[1].release = "https://github.com/example-owner/example-contract/releases/tag/v0.0.2")],
    ["an attestation page elsewhere", (m) => (m.builds[1].attestation = "https://example.com/attestations/1")],
    ["a contract id that is not one", (m) => (m.contracts[0].id = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF")],
    ["an unknown role", (m) => (m.contracts[0].role = "production")],
    ["a build the manifest does not list", (m) => (m.contracts[0].build = "d".repeat(64))],
    ["a transaction that is not a hash", (m) => (m.contracts[0].transaction = "pending")],
    ["a contract listed twice", (m) => m.contracts.push(m.contracts[0])],
  ];
  for (const [what, change] of broken) {
    const manifest = good();
    change(manifest);
    assert.throws(() => parseDeployment(manifest), Error, what);
  }
});

// --- what GitHub and gh print -------------------------------------------------------

/** GitHub's answer for one attestation, in the shape its API gives. The signature is a placeholder. */
function apiAnswer(statement: unknown): unknown {
  return {
    attestations: [
      {
        repository_id: 1,
        bundle_url: "",
        bundle: {
          mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
          verificationMaterial: {},
          dsseEnvelope: {
            payload: Buffer.from(JSON.stringify(statement)).toString("base64"),
            payloadType: "application/vnd.in-toto+json",
            signatures: [{ sig: "placeholder" }],
          },
        },
      },
    ],
  };
}

const STATEMENT = {
  _type: "https://in-toto.io/Statement/v1",
  subject: [{ name: "invoice_vault.wasm", digest: { sha256: "e".repeat(64) } }],
  predicateType: PROVENANCE,
  predicate: {
    buildDefinition: {
      buildType: "https://actions.github.io/buildtypes/workflow/v1",
      externalParameters: {
        workflow: { ref: "refs/tags/v0.0.1", repository: "https://github.com/example-owner/example-contract", path: ".github/workflows/release.yml" },
      },
      internalParameters: { github: { event_name: "push", runner_environment: "github-hosted" } },
      resolvedDependencies: [
        { uri: "git+https://github.com/example-owner/example-contract@refs/tags/v0.0.1", digest: { gitCommit: "0123456789abcdef0123456789abcdef01234567" } },
      ],
    },
    runDetails: { metadata: { invocationId: "https://github.com/example-owner/example-contract/actions/runs/1/attempts/1" } },
  },
};

test("a statement is read from GitHub's answer field by field, and a damaged one is left out", () => {
  assert.deepEqual(readStatements(apiAnswer(STATEMENT)), [
    {
      subjects: ["e".repeat(64)],
      predicateType: PROVENANCE,
      repository: "example-owner/example-contract",
      workflow: ".github/workflows/release.yml",
      ref: "refs/tags/v0.0.1",
      commit: "0123456789abcdef0123456789abcdef01234567",
      runner: "github-hosted",
      run: "https://github.com/example-owner/example-contract/actions/runs/1/attempts/1",
    },
  ]);

  // Two sources are not a build of one commit.
  const two = structuredClone(STATEMENT);
  two.predicate.buildDefinition.resolvedDependencies.push({ uri: "git+https://example.com/x", digest: { gitCommit: "f".repeat(40) } });
  assert.equal(readStatements(apiAnswer(two))[0]?.commit, null);

  // A repository that is not on GitHub names none.
  const elsewhere = structuredClone(STATEMENT);
  elsewhere.predicate.buildDefinition.externalParameters.workflow.repository = "https://example.com/example-owner/example-contract";
  assert.equal(readStatements(apiAnswer(elsewhere))[0]?.repository, null);

  // Empty fields, not a crash, for a statement with nothing in it.
  assert.deepEqual(readStatements(apiAnswer({})), [
    { subjects: [], predicateType: "", repository: null, workflow: null, ref: null, commit: null, runner: null, run: null },
  ]);

  const damaged = apiAnswer(STATEMENT) as Loose;
  damaged.attestations[0].bundle.dsseEnvelope.payload = "not base64 of JSON";
  assert.deepEqual(readStatements(damaged), []);
  assert.deepEqual(readStatements({ attestations: [{ bundle: null }, {}, "text"] }), []);
  assert.throws(() => readStatements({ message: "Not Found" }), /not a list of attestations/);
  assert.throws(() => readStatements(null), /not a list of attestations/);
});

test("a signer is read from the certificate gh prints, never from the statement", () => {
  const certificate = {
    subjectAlternativeName: "https://github.com/example-owner/example-contract/.github/workflows/release.yml@refs/tags/v0.0.1",
    buildSignerURI: "https://github.com/example-owner/example-contract/.github/workflows/release.yml@refs/tags/v0.0.1",
    runnerEnvironment: "github-hosted",
    sourceRepositoryURI: "https://github.com/example-owner/example-contract",
    sourceRepositoryDigest: "0123456789abcdef0123456789abcdef01234567",
    sourceRepositoryRef: "refs/tags/v0.0.1",
  };
  const printed = (cert: unknown) => [{ attestation: {}, verificationResult: { signature: { certificate: cert }, statement: { anything: "ignored" } } }];
  assert.deepEqual(readSigners(printed(certificate)), [
    {
      repository: "example-owner/example-contract",
      workflow: ".github/workflows/release.yml",
      ref: "refs/tags/v0.0.1",
      commit: "0123456789abcdef0123456789abcdef01234567",
      runner: "github-hosted",
    },
  ]);

  // Signed by a workflow that lives in another repository: its whole address stays, and matches nothing.
  const reusable = { ...certificate, buildSignerURI: "https://github.com/someone-else/builder/.github/workflows/release.yml@refs/heads/main" };
  assert.equal(readSigners(printed(reusable))[0]?.workflow, "https://github.com/someone-else/builder/.github/workflows/release.yml");

  // A certificate missing a field names no signer.
  const { sourceRepositoryDigest: _, ...partial } = certificate;
  assert.deepEqual(readSigners(printed(partial)), []);
  assert.deepEqual(readSigners([]), []);
  assert.throws(() => readSigners({ error: "x" }), /did not print a list/);
});

// --- the Wasm and the build manifest ---------------------------------------------------

test("a Wasm's entries about itself are read from every section that carries them", () => {
  const wasm = wasmWith(TOOLS, { source_repo: "github:example-owner/example-contract", home_domain: "example.com" });
  assert.deepEqual(wasmMeta(wasm), { ...TOOLS, source_repo: "github:example-owner/example-contract", home_domain: "example.com" });
  assert.deepEqual(wasmMeta(WASM_HEADER), {});
  // Another custom section is not read as entries.
  assert.deepEqual(wasmMeta(Buffer.concat([WASM_HEADER, customSection("name", Buffer.from("anything"))])), {});

  assert.throws(() => wasmMeta(Buffer.from("not wasm at all")), /Not a Wasm file/);
  assert.throws(() => wasmMeta(Buffer.alloc(0)), /Not a Wasm file/);
  assert.throws(() => wasmMeta(wasm.subarray(0, wasm.length - 3)), /cut short/);
});

test("the build manifest takes the tools from the Wasm and refuses one that does not name the repository", () => {
  const wasm = wasmWith(TOOLS, { source_repo: "github:example-owner/example-contract" });
  const from = {
    repository: "example-owner/example-contract",
    ref: "refs/tags/v0.0.1",
    commit: "0123456789abcdef0123456789abcdef01234567",
    workflow: ".github/workflows/release.yml",
    run: "https://github.com/example-owner/example-contract/actions/runs/1/attempts/1",
  };
  const manifest = buildManifest(wasm, "invoice_vault.wasm", from);
  assert.deepEqual(manifest.artifact, {
    name: "invoice_vault.wasm",
    bytes: wasm.length,
    sha256: sha256Hex(wasm),
    sourceRepo: "github:example-owner/example-contract",
  });
  assert.deepEqual(manifest.toolchain, { rust: "1.93.1", sdk: "30.0.0#abc", stellarCli: "30.0.1#def", target: "wasm32v1-none" });
  assert.equal(manifest.tag, "v0.0.1");
  assert.deepEqual(parseBuildManifest(JSON.parse(JSON.stringify(manifest))), manifest);

  // A trial run on a branch has no tag, and so cannot be taken for a release.
  assert.equal(buildManifest(wasm, "invoice_vault.wasm", { ...from, ref: "refs/heads/main", run: null }).tag, null);
  assert.throws(() => parseBuildManifest({ ...manifest, tag: "v0.0.2" }), /tag and ref disagree/);
  assert.throws(() => parseBuildManifest({ ...manifest, tag: null }), /tag and ref disagree/);

  assert.throws(() => buildManifest(wasmWith(TOOLS), "invoice_vault.wasm", from), /has no source_repo entry/);
  assert.throws(
    () => buildManifest(wasmWith(TOOLS, { source_repo: "github:someone-else/example-contract" }), "invoice_vault.wasm", from),
    /names github:someone-else\/example-contract/,
  );
  assert.throws(() => buildManifest(wasmWith({ source_repo: "github:example-owner/example-contract" }), "invoice_vault.wasm", from), /does not record rsver/);

  // The line `sha256sum --check` reads: hash, two spaces, name.
  assert.equal(checksumLine("a".repeat(64), "invoice_vault.wasm"), `${"a".repeat(64)}  invoice_vault.wasm\n`);
});

test("release:manifest writes the Wasm, its checksum and its manifest from one read", () => {
  const folder = mkdtempSync(join(tmpdir(), "waybill-release-test-"));
  try {
    const wasm = wasmWith(TOOLS, { source_repo: "github:example-owner/example-contract" });
    const source = join(folder, "invoice_vault.wasm");
    writeFileSync(source, wasm);
    const out = join(folder, "dist");
    const lines: string[] = [];
    // As the runner of GitHub Actions sets them.
    const env = {
      GITHUB_REPOSITORY: "example-owner/example-contract",
      GITHUB_REF: "refs/tags/v0.0.1",
      GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
      GITHUB_WORKFLOW_REF: "example-owner/example-contract/.github/workflows/release.yml@refs/tags/v0.0.1",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_RUN_ID: "7",
      GITHUB_RUN_ATTEMPT: "2",
    };
    assert.equal(manifestCommand(["--wasm", source, "--out", out], (line) => lines.push(line), env), 0);
    assert.deepEqual(readFileSync(join(out, "invoice_vault.wasm")), wasm);
    assert.equal(readFileSync(join(out, "SHA256SUMS"), "utf8"), `${sha256Hex(wasm)}  invoice_vault.wasm\n`);
    const manifest = parseBuildManifest(JSON.parse(readFileSync(join(out, "invoice_vault.build.json"), "utf8")));
    assert.equal(manifest.workflow, ".github/workflows/release.yml");
    assert.equal(manifest.run, "https://github.com/example-owner/example-contract/actions/runs/7/attempts/2");
    assert.equal(manifest.artifact.sha256, sha256Hex(wasm));

    // Outside Actions the source has to be named; a Wasm without the entry writes nothing.
    assert.equal(manifestCommand(["--wasm", source, "--out", join(folder, "none")], () => {}, {}), 2);
    const plain = join(folder, "plain.wasm");
    writeFileSync(plain, wasmWith(TOOLS));
    assert.equal(manifestCommand(["--wasm", plain, "--out", join(folder, "refused")], () => {}, env), 1);
    assert.throws(() => readFileSync(join(folder, "refused", "SHA256SUMS")));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

// --- the workflows ------------------------------------------------------------------

/** The text of each job of a workflow, by name. */
function jobsOf(workflow: string): Record<string, string> {
  const body = workflow.slice(workflow.indexOf("\njobs:\n") + "\njobs:\n".length);
  const jobs: Record<string, string> = {};
  let name = "";
  for (const line of body.split("\n")) {
    const start = /^ {2}([A-Za-z_][\w-]*):\s*$/.exec(line);
    if (start?.[1] !== undefined) name = start[1];
    else if (name !== "") jobs[name] = `${jobs[name] ?? ""}${line}\n`;
  }
  return jobs;
}

const withoutComments = (text: string) => text.replace(/^\s*#.*$/gm, "");

test("D01 CI still runs the contract's and the packages' checks, and can publish nothing", () => {
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  for (const step of [
    "cargo fmt --all -- --check",
    "cargo clippy --all-targets -- -D warnings",
    "cargo test",
    "stellar contract build",
    "npm ci",
    "npm test",
    "npm run typecheck",
    "npm run build",
  ]) {
    assert.ok(ci.includes(`run: ${step}`), `ci.yml no longer runs: ${step}`);
  }
  assert.match(ci, /^ {2}pull_request:/m);
  assert.match(ci, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(withoutComments(ci), /:\s*write\b/);
  assert.doesNotMatch(ci, /secrets\./);
});

test("the release workflow builds without rights, signs without code, and pins what it runs", () => {
  const release = readFileSync(".github/workflows/release.yml", "utf8");
  const code = withoutComments(release);

  // Tags and a trial by hand; never a pull request, whose code is someone else's.
  assert.match(code, /^on:\n {2}push:\n {4}tags: \["v\*"\]\n\s*workflow_dispatch:/m);
  assert.doesNotMatch(code, /pull_request/);
  assert.match(code, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(code, /secrets\./);

  // Every action at a full commit, with the release it was resolved from beside it.
  const uses = release.split("\n").filter((line) => /^\s*-?\s*uses:/.test(line));
  assert.equal(uses.length, 6);
  for (const line of uses) assert.match(line, /uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, line);

  const jobs = jobsOf(code);
  assert.deepEqual(Object.keys(jobs), ["build", "publish"]);
  const build = jobs.build ?? "";
  const publish = jobs.publish ?? "";

  // The job that runs the repository's code cannot write or sign.
  assert.doesNotMatch(build, /:\s*write\b/);
  assert.match(build, /run: cargo test --locked/);
  assert.match(build, /run: stellar contract build --locked --meta "source_repo=github:\$REPOSITORY"/);
  assert.equal((build.match(/contract build/g) ?? []).length, 1);
  assert.match(build, /npm run release:manifest -- --wasm "\$WASM" --out dist/);

  // The job that can sign takes the built files and runs nothing from the repository.
  assert.match(publish, /needs: build/);
  assert.match(publish, /if: github\.event_name == 'push' && github\.ref_type == 'tag'/);
  // Those three rights and no fourth.
  assert.match(publish, /permissions:\n +contents: write[^\n]*\n +id-token: write[^\n]*\n +attestations: write[^\n]*\n +steps:/);
  assert.doesNotMatch(publish, /actions\/checkout|npm |cargo |stellar contract/);
  assert.match(publish, /sha256sum --check --strict SHA256SUMS/);
  assert.match(publish, /subject-path: dist\/invoice_vault\.wasm/);
  // The check comes before the signature, and the files published are the ones checked.
  assert.ok(publish.indexOf("sha256sum --check") < publish.indexOf("uses: actions/attest@"));
  assert.ok(publish.indexOf("uses: actions/attest@") < publish.indexOf("gh release create"));
  // Provenance is what the action writes when it is given a subject and no predicate.
  assert.doesNotMatch(publish, /predicate|sbom-path|push-to-registry/);
  assert.match(publish, /gh release create "\$TAG" --verify-tag/);

  // The agreed build: the same compiler and CLI as CI.
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  const rust = /RUST_VERSION: "([\d.]+)"/;
  assert.equal(rust.exec(release)?.[1], rust.exec(ci)?.[1]);
  const cli = /STELLAR_CLI_VERSION: "([\d.]+)"/.exec(release)?.[1];
  assert.ok(cli !== undefined && ci.includes(`stellar/stellar-cli@v${cli}`), "the Stellar CLI versions differ");
  assert.ok(release.includes(`# v${cli}\n        with:\n          version: \${{ env.STELLAR_CLI_VERSION }}`));
});
