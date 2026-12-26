import assert from "node:assert/strict";
import type { ExecFileException } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { Networks, xdr } from "@stellar/stellar-sdk";

import { PUBLISHED_WASM_HASH } from "../../sdk/src/index.ts";
import { verdict } from "../../shop/src/act.ts";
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
  type Reading,
  type ReleaseBuild,
  type Status,
} from "../src/deployment.ts";
import { attestationsOf, gather, GH_FLAGS, ghCapability, ghVerdict, githubCli, runResultOf, signersOf, type Runner, type RunResult } from "../src/evidence.ts";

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
  // A refusal fails without --strict as well, and is called a mismatch.
  const loose = await command(refused);
  assert.equal(loose.code, 1);
  assert.match(loose.text, /Result: FIXTURE MISMATCH\. 1 layer differs from the fixture's manifest\./);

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
  // Evidence of the ledger alone. This held only while the manifest listed no
  // release; with one, its five layers are not read either, so in both cases
  // nothing fails and nothing is verified.
  assert.equal(code, 0);
  assert.match(lines.join("\n"), /Result: NOT VERIFIED/);
  assert.doesNotMatch(lines.join("\n"), /MISMATCH|VERIFIED on/);
  assert.equal(await verifyCommand(["--strict"], () => {}, { gather, env: {} }), 1);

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

// --- H04: what gh can do, and what its answer means ---------------------------------
//
// No program is started and nothing reaches a network: gh is a runner that
// gives the answers below, and the command reads evidence it is handed.

/** How a run of gh ended; anything not given is an exit of 0 with nothing printed. */
const ran = (over: Partial<RunResult> = {}): RunResult => ({ code: 0, stdout: "", stderr: "", spawnError: null, killed: false, ...over });

// As gh 2.87.0 printed them here on 21 Dec 2026; the help trimmed to its usage and flags.
const VERSION = "gh version 2.87.0 (2026-02-18)\nhttps://github.com/cli/cli/releases/tag/v2.87.0\n";
const HELP = `USAGE
  gh attestation verify [<file-path> | oci://<image-uri>] [--owner | --repo] [flags]

FLAGS
  -b, --bundle string                Path to bundle on disk, either a single bundle in a JSON file or a JSON lines file with multiple bundles
      --bundle-from-oci              When verifying an OCI image, fetch the attestation bundle from the OCI registry instead of from GitHub
      --cert-identity string         Enforce that the certificate's SubjectAlternativeName matches the provided value exactly
  -i, --cert-identity-regex string   Enforce that the certificate's SubjectAlternativeName matches the provided regex
      --cert-oidc-issuer string      Enforce that the issuer of the OIDC token matches the provided value (default "https://token.actions.githubusercontent.com")
      --custom-trusted-root string   Path to a trusted_root.jsonl file; likely for offline verification
      --deny-self-hosted-runners     Fail verification for attestations generated on self-hosted runners
  -d, --digest-alg string            The algorithm used to compute a digest of the artifact: {sha256|sha512} (default "sha256")
      --format string                Output format: {json}
      --hostname string              Configure host to use
  -q, --jq expression                Filter JSON output using a jq expression
  -L, --limit int                    Maximum number of attestations to fetch (default 30)
      --no-public-good               Do not verify attestations signed with Sigstore public good instance
  -o, --owner string                 GitHub organization to scope attestation lookup by
      --predicate-type string        Enforce that verified attestations' predicate type matches the provided value (default "https://slsa.dev/provenance/v1")
  -R, --repo string                  Repository name in the format <owner>/<repo>
      --signer-digest string         Enforce that the digest associated with the signer workflow matches the provided value
      --signer-repo string           Enforce that the workflow that signed the attestation's repository matches the provided value (<owner>/<repo>)
      --signer-workflow string       Enforce that the workflow that signed the attestation matches the provided value ([host/]<owner>/<repo>/<path>/<to>/<workflow>)
      --source-digest string         Enforce that the digest associated with the source repository matches the provided value
      --source-ref string            Enforce that the git ref associated with the source repository matches the provided value
  -t, --template string              Format JSON output using a Go template; see "gh help formatting"

INHERITED FLAGS
  --help   Show help for command
`;
/** That help without the line of one flag. */
const helpWithout = (flag: string) =>
  HELP.split("\n")
    .filter((line) => !new RegExp(`^\\s+(?:-\\w, )?${flag}\\s`).test(line))
    .join("\n");
// What gh 2.87.0 printed here for a flag it does not know, and with no way out to the network.
const NO_SIGNER_WORKFLOW = "unknown flag: --signer-workflow\n\nUsage:  gh attestation verify [<file-path> | oci://<image-uri>] [--owner | --repo] [flags]\n";
const OFFLINE = "error creating Sigstore verifier: no valid Sigstore verifiers could be initialized\n";

// gh 2.46.0 has no `attestation` command. Its answer is written in the
// format gh 2.87.0 gives for a command it does not know; the exact text of
// 2.46.0 was not seen here.
const OLD_VERSION = "gh version 2.46.0\nhttps://github.com/cli/cli/releases/tag/v2.46.0\n";
const NO_ATTESTATION = 'unknown command "attestation" for "gh"\n\nUsage:  gh <command> <subcommand> [flags]\n\nAvailable commands:\n  alias\n  api\n  auth\n';

// Written for these tests in the shape of gh's messages; not printed by a real gh here.
const SIGN_IN = "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n";
const NO_TRUST_ROOT =
  'Error: failed to fetch trusted root: Get "https://tuf-repo-cdn.sigstore.dev/10.root.json": dial tcp: lookup tuf-repo-cdn.sigstore.dev: no such host\n';
const REJECTED =
  'Loaded digest sha256:cbe2fe6fe070 for file://invoice_vault.wasm\nLoaded 1 attestation from bundles.jsonl\nError: verifying with issuer "sigstore.dev": failed to verify signature\n';
const OTHER_REPOSITORY_REFUSED =
  'Error: verifying with issuer "sigstore.dev": failed to verify certificate identity: no matching CertificateIdentity found, last error: expected SourceRepositoryURI to be "https://github.com/example-owner/example-contract", got "https://github.com/someone-else/example-contract"\n';
const UNFORESEEN = "the attestation is not acceptable today\n";
const UNAUTHORIZED = "HTTP 401: Bad credentials (https://api.github.com/repos/example-owner/example-contract/attestations)\nTry authenticating with:  gh auth login\n";
const NEWER_BUNDLE = "Error: failed to load bundle: unsupported bundle media type application/vnd.dev.sigstore.bundle.v0.9+json\n";
// Refusals whose words hold a verb of UNREACHED inside another word, or name GH_TOKEN.
const PAYLOAD_REFUSED = 'Error: verifying with issuer "sigstore.dev": failed to verify payload signature against trusted root\n';
const TARGET_REFUSED = 'Error: verifying with issuer "sigstore.dev": target is not covered by the trusted root\n';
const ALREADY_REFUSED = 'Error: verifying with issuer "sigstore.dev": the certificate was already revoked in the trusted root\n';
const GH_TOKEN_REFUSED = 'Error: verifying with issuer "sigstore.dev": the workflow that signed it was given GH_TOKEN, which the policy does not allow\n';

/** What `gh attestation verify --format json` prints for one attestation signed in `repository`. */
function printedBy(repository: string, runner = "github-hosted"): string {
  const certificate = {
    buildSignerURI: `https://github.com/${repository}/.github/workflows/release.yml@refs/tags/v0.0.1`,
    runnerEnvironment: runner,
    sourceRepositoryURI: `https://github.com/${repository}`,
    sourceRepositoryDigest: "0123456789abcdef0123456789abcdef01234567",
    sourceRepositoryRef: "refs/tags/v0.0.1",
  };
  return JSON.stringify([{ attestation: {}, verificationResult: { signature: { certificate } } }]);
}
const SIGNED = printedBy("example-owner/example-contract");

const MISSING = ran({ code: null, spawnError: "ENOENT" });

interface Answers {
  version?: RunResult;
  help?: RunResult;
  verify?: RunResult | ((args: string[]) => RunResult);
}

/** A gh made of answers, by default gh 2.87.0 accepting the fixture's release. It records every call. */
function fakeGh(answers: Answers = {}): { calls: string[][]; run: Runner } {
  const calls: string[][] = [];
  const run: Runner = async (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "--version") return answers.version ?? ran({ stdout: VERSION });
    if (args.includes("--help")) return answers.help ?? ran({ stdout: HELP });
    const verify = answers.verify ?? ran({ stdout: SIGNED });
    return typeof verify === "function" ? verify(args) : verify;
  };
  return { calls, run };
}

const GH: Record<"missing" | "old" | "noSignerWorkflow", Answers> = {
  missing: { version: MISSING, help: MISSING, verify: MISSING },
  old: { version: ran({ stdout: OLD_VERSION }), help: ran({ code: 1, stderr: NO_ATTESTATION }), verify: ran({ code: 1, stderr: NO_ATTESTATION }) },
  noSignerWorkflow: { help: ran({ stdout: helpWithout("--signer-workflow") }), verify: ran({ code: 1, stderr: NO_SIGNER_WORKFLOW }) },
};

/** Why a reading was not read; fails the test when it was. */
function why(reading: Reading<unknown>): string {
  assert.equal(reading.read, false, "expected a reading that was not read");
  return reading.read ? "" : reading.why;
}
const fixOf = (reading: Reading<unknown>): string => (reading.read ? "" : (reading.fix ?? ""));

test("H04 gh is asked what it can do: missing, unable to start, or without the command or a flag is BLOCKED, with what to do", () => {
  assert.deepEqual(ghCapability(ran({ stdout: VERSION }), ran({ stdout: HELP })), { read: true, value: { version: "2.87.0" } });

  const missing = ghCapability(MISSING, null);
  assert.equal(why(missing), "the GitHub CLI (gh) is not installed, so no signature was checked");
  assert.equal(fixOf(missing), "Install the GitHub CLI from https://cli.github.com (2.87.0 is known to work) and run this again.");

  // A .cmd wrapper, which Node will not start without a shell.
  const wrapper = ghCapability(ran({ code: null, spawnError: "EINVAL" }), null);
  assert.match(why(wrapper), /could not be started \(EINVAL\)/);
  assert.match(fixOf(wrapper), /not a \.cmd or \.bat wrapper/);

  const old = ghCapability(GH.old.version!, GH.old.help!);
  assert.equal(why(old), "gh 2.46.0 has no `gh attestation verify`, so no signature was checked");
  assert.match(fixOf(old), /^Upgrade the GitHub CLI from https:\/\/cli\.github\.com \(2\.87\.0 is known to work\)/);

  for (const flag of GH_FLAGS) {
    const without = ghCapability(ran({ stdout: VERSION }), ran({ stdout: helpWithout(flag) }));
    assert.equal(why(without), `gh 2.87.0 does not list ${flag} for \`gh attestation verify\`, so no signature was checked`);
    assert.match(fixOf(without), /^Upgrade/);
  }
  // Help that is not this command's, such as gh's own, lists none of them.
  const root = ghCapability(ran({ stdout: VERSION }), ran({ stdout: "Work with GitHub from the command line.\n\nUSAGE\n  gh <command> <subcommand> [flags]\n" }));
  assert.match(why(root), /does not list --repo, --bundle, --signer-workflow, --deny-self-hosted-runners, --format for/);

  // No version printed: the reason says so instead of guessing one.
  assert.match(why(ghCapability(ran({ code: 1 }), ran({ code: 1, stderr: NO_ATTESTATION }))), /^this gh has no `gh attestation verify`/);
  // Any other failure of the help is quoted, not guessed at.
  const other = ghCapability(ran({ stdout: VERSION }), ran({ code: 1, stderr: "failed to read configuration: access denied\n" }));
  assert.equal(why(other), "gh 2.87.0 did not answer `gh attestation verify --help` (failed to read configuration: access denied)");
  assert.match(fixOf(other), /--repo, --bundle, --signer-workflow, --deny-self-hosted-runners, --format/);
  assert.match(why(ghCapability(ran({ stdout: VERSION }), ran({ code: null, killed: true }))), /was stopped before it finished \(it is given 120 s\)/);
});

test("H04 a run of gh attestation verify is BLOCKED when it never got to the evidence, and FAIL only when gh refused it", async (t) => {
  const blocked: [string, RunResult, RegExp, RegExp][] = [
    ["gh missing", MISSING, /not installed/, /^Install/],
    ["a .cmd wrapper", ran({ code: null, spawnError: "EINVAL" }), /could not be started \(EINVAL\)/, /\.cmd/],
    ["the time limit", ran({ code: null, killed: true }), /stopped before it finished \(it is given 120 s\)/, /^Run this again/],
    ["too much output", ran({ code: null, spawnError: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }), /printed more than 64 MiB/, /^Run the same gh command by hand/],
    ["no attestation command", ran({ code: 1, stderr: NO_ATTESTATION }), /did not take the call \(unknown command "attestation" for "gh"\)/, /^Upgrade/],
    ["no --signer-workflow", ran({ code: 1, stderr: NO_SIGNER_WORKFLOW }), /did not take the call \(unknown flag: --signer-workflow\)/, /^Upgrade/],
    ["a sign-in", ran({ code: 4, stderr: SIGN_IN }), /asked to be signed in \(To get started/, /gh auth login/],
    // Each sign-in signal on its own: gh's exit code 4, and gh's own request.
    ["exit 4 with nothing said", ran({ code: 4 }), /asked to be signed in \(gh ended with 4\)/, /gh auth login/],
    ["gh's request to sign in, with exit 1", ran({ code: 1, stderr: SIGN_IN }), /asked to be signed in \(To get started/, /gh auth login/],
    ["a 401 and gh's hint to sign in", ran({ code: 1, stderr: UNAUTHORIZED }), /asked to be signed in \(HTTP 401: Bad credentials/, /gh auth login/],
    ["a bundle in a format gh cannot read", ran({ code: 1, stderr: NEWER_BUNDLE }), /could not read the attestation bundle it was handed \(Error: failed to load bundle/, /^Upgrade the GitHub CLI/],
    ["no network, as gh 2.87.0 says it", ran({ code: 1, stderr: OFFLINE }), /could not fetch what it checks against \(error creating Sigstore verifier/, /reach GitHub and Sigstore/],
    ["no trusted root", ran({ code: 1, stderr: NO_TRUST_ROOT }), /could not fetch what it checks against \(Error: failed to fetch trusted root/, /Sigstore/],
    ["cancelled", ran({ code: 2 }), /was cancelled before it finished/, /^Run this again/],
    // Ended from outside (on Windows with 1) or crashed: no word of a refusal.
    ["exit 1 with nothing said", ran({ code: 1 }), /^gh 2\.87\.0 ended with 1 and said nothing$/, /^Run this again/],
    ["exit 1 with blank lines only", ran({ code: 1, stderr: "\r\n  \n" }), /ended with 1 and said nothing$/, /^Run this again/],
    ["a crash", ran({ code: 3221225477 }), /ended with 3221225477 and said nothing$/, /^Run this again/],
    // Ended from outside after only saying what it loaded: still no word of a refusal.
    ["ended after its progress lines", ran({ code: 1, stderr: "Loaded digest sha256:ab for file:///tmp/x.wasm\nLoaded 1 attestation from bundle\n" }), /ended with 1 and said nothing$/, /^Run this again/],
    // Every way gh says it could not read the bundle, and its sign-in request without the command named.
    ["a bundle gh cannot unmarshal", ran({ code: 1, stderr: "Error: failed to unmarshal bundle from JSON\n" }), /could not read the attestation bundle/, /^Upgrade the GitHub CLI/],
    ["an unsupported media type", ran({ code: 1, stderr: "Error: validation error: unsupported media type\n" }), /could not read the attestation bundle/, /^Upgrade the GitHub CLI/],
    ["bundles that could not be loaded", ran({ code: 1, stderr: "Error: bundles could not be loaded\n" }), /could not read the attestation bundle/, /^Upgrade the GitHub CLI/],
    ["gh's sign-in request alone", ran({ code: 1, stderr: "To get started with GitHub CLI, please sign in first.\n" }), /asked to be signed in/, /gh auth login/],
    ["exit 0, not JSON", ran({ stdout: "Verification succeeded!\n" }), /printed a result this checker cannot read \(not JSON\)/, /gh 2\.87\.0 prints it/],
    ["exit 0, not a list", ran({ stdout: '{"verified":true}' }), /cannot read \(not a list\)/, /gh 2\.87\.0 prints it/],
    ["exit 0, an empty list", ran({ stdout: "[]" }), /cannot read \(an empty list\)/, /gh 2\.87\.0 prints it/],
    [
      "exit 0, a certificate without the fields",
      ran({ stdout: JSON.stringify([{ verificationResult: { signature: { certificate: { subjectAlternativeName: "x" } } } }]) }),
      /cannot read \(no certificate with every field it reads\)/,
      /gh 2\.87\.0 prints it/,
    ],
  ];
  for (const [what, run, said, fix] of blocked) {
    await t.test(`BLOCKED: ${what}`, () => {
      const reading = ghVerdict(run, "2.87.0");
      assert.match(why(reading), said);
      assert.match(fixOf(reading), fix);
    });
  }
  // Too much output is not about gh's version, so its hint names none.
  assert.doesNotMatch(fixOf(ghVerdict(ran({ code: null, spawnError: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }), "2.87.0")), /2\.87\.0|version|--format/);

  // gh refused the evidence: FAIL, in gh's own words, whatever they are.
  const refused: [string, RunResult, string][] = [
    ["a signature Sigstore rejects", ran({ code: 1, stderr: REJECTED }), 'Error: verifying with issuer "sigstore.dev": failed to verify signature'],
    ["another repository's certificate", ran({ code: 1, stderr: OTHER_REPOSITORY_REFUSED }), OTHER_REPOSITORY_REFUSED.trim().slice(0, 160)],
    ["words nobody foresaw", ran({ code: 1, stderr: UNFORESEEN }), UNFORESEEN.trim()],
    ["another exit code", ran({ code: 3, stderr: "Error: policy failed\n" }), "Error: policy failed"],
    // "load" in "payload", "get" in "target", "read" in "already": not a failure to fetch.
    ["a payload signature against the trusted root", ran({ code: 1, stderr: PAYLOAD_REFUSED }), PAYLOAD_REFUSED.trim()],
    ["a target the trusted root does not cover", ran({ code: 1, stderr: TARGET_REFUSED }), TARGET_REFUSED.trim()],
    ["a certificate already revoked in the trusted root", ran({ code: 1, stderr: ALREADY_REFUSED }), ALREADY_REFUSED.trim()],
    // GH_TOKEN named inside a refusal is not gh asking to be signed in.
    ["a refusal that names GH_TOKEN", ran({ code: 1, stderr: GH_TOKEN_REFUSED }), GH_TOKEN_REFUSED.trim()],
  ];
  for (const [what, run, said] of refused) {
    await t.test(`refused: ${what}`, () => assert.deepEqual(ghVerdict(run, "2.87.0"), { read: true, value: { refused: said } }));
  }

  // Exit 0 with another repository's certificate is read as it is; `judge` fails it.
  assert.deepEqual(ghVerdict(ran({ stdout: printedBy("someone-else/example-contract") }), "2.87.0"), {
    read: true,
    value: {
      signers: [
        {
          repository: "someone-else/example-contract",
          workflow: ".github/workflows/release.yml",
          ref: "refs/tags/v0.0.1",
          commit: "0123456789abcdef0123456789abcdef01234567",
          runner: "github-hosted",
        },
      ],
    },
  });
  assert.equal(ghVerdict(ran({ stdout: SIGNED }), "2.87.0").read, true);
  assert.match(why(ghVerdict(ran({ code: 4, stderr: SIGN_IN }), null)), /^this gh asked to be signed in/);
});

test("H04 signersOf asks gh what it can do once, before the one call it makes, and leaves no file behind", async () => {
  const wasm = Buffer.from("the bytes on the network");
  const bundles = [{ one: 1 }, { two: 2 }];
  const repository = "example-owner/example-contract";
  const workflow = ".github/workflows/release.yml";
  const seen: { file: string; bundle: string; wasm: Buffer; bundles: string }[] = [];
  const gh = fakeGh({
    verify: (args) => {
      const file = args[2] ?? "";
      const bundle = args[args.indexOf("--bundle") + 1] ?? "";
      seen.push({ file, bundle, wasm: readFileSync(file), bundles: readFileSync(bundle, "utf8") });
      return ran({ stdout: SIGNED });
    },
  });
  const cli = githubCli("gh-under-test", gh.run);
  assert.equal((await signersOf(wasm, "invoice_vault.wasm", bundles, repository, workflow, cli)).read, true);
  const { file, bundle } = seen[0]!;
  assert.deepEqual(gh.calls, [
    ["gh-under-test", "--version"],
    ["gh-under-test", "attestation", "verify", "--help"],
    [
      "gh-under-test",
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
    ],
  ]);
  assert.equal(basename(file), "invoice_vault.wasm");
  assert.equal(dirname(bundle), dirname(file));
  assert.ok(basename(dirname(file)).startsWith("waybill-verify-"));
  assert.deepEqual(seen[0]!.wasm, wasm);
  assert.equal(seen[0]!.bundles, '{"one":1}\n{"two":2}\n');
  assert.equal(existsSync(dirname(file)), false, "the temporary folder is left behind");

  // A second release in the same gather: gh is not asked again what it can do.
  await signersOf(wasm, "invoice_vault.wasm", bundles, repository, workflow, cli);
  assert.deepEqual(
    gh.calls.map((call) => call.slice(1, 3).join(" ")),
    ["--version", "attestation verify", "attestation verify", "attestation verify"],
  );
  assert.equal(gh.calls.filter((call) => call.includes("--help")).length, 1);

  // A gh that cannot make the call is never asked to.
  for (const [what, answers, asked] of [
    ["missing", GH.missing, 1],
    ["2.46.0", GH.old, 2],
    ["no --signer-workflow", GH.noSignerWorkflow, 2],
  ] as const) {
    const unable = fakeGh(answers);
    assert.equal((await signersOf(wasm, "invoice_vault.wasm", bundles, repository, workflow, githubCli("gh", unable.run))).read, false, what);
    assert.equal(unable.calls.length, asked, what);
    assert.ok(unable.calls.every((call) => !call.includes("--format")), `${what}: verify was called`);
  }

  // A runner that throws: no answer from gh, and the folder is still removed.
  let folder = "";
  const throwing = fakeGh({
    verify: (args) => {
      folder = dirname(args[2] ?? "");
      throw new Error("spawn went wrong");
    },
  });
  const thrown = await signersOf(wasm, "invoice_vault.wasm", bundles, repository, workflow, githubCli("gh", throwing.run));
  assert.equal(why(thrown), "the signature was not checked (spawn went wrong)");
  assert.ok(folder !== "" && !existsSync(folder));
});

test("H04 what execFile hands back is read apart: a number is an exit code, a word is a gh that did not run to its end, and no code is never 1", () => {
  // Shaped as Node makes them, with null where its types say undefined; no program is started.
  const failed = (fields: Record<string, unknown>): ExecFileException =>
    Object.assign(new Error("Command failed: gh attestation verify"), { cmd: "gh attestation verify" }, fields) as ExecFileException;
  const none = { code: null, stdout: "", stderr: "", spawnError: null, killed: false };

  assert.deepEqual(runResultOf(null, "[]", ""), { ...none, code: 0, stdout: "[]" });
  assert.deepEqual(runResultOf(failed({ code: 1, killed: false, signal: null }), "", REJECTED), { ...none, code: 1, stderr: REJECTED });
  assert.deepEqual(runResultOf(failed({ code: 4, killed: false, signal: null }), "", SIGN_IN), { ...none, code: 4, stderr: SIGN_IN });
  // gh is not on the PATH: Node's own error, whose code is a word.
  assert.deepEqual(runResultOf(failed({ code: "ENOENT", errno: -4058, syscall: "spawn gh" }), "", ""), { ...none, spawnError: "ENOENT" });
  // More output than the limit: Node stops reading and keeps what it read.
  assert.deepEqual(runResultOf(failed({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }), "[{", ""), { ...none, stdout: "[{", spawnError: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
  // The time limit: Node killed it, so there is a signal and no exit code.
  assert.deepEqual(runResultOf(failed({ code: null, killed: true, signal: "SIGTERM" }), "", ""), { ...none, killed: true });
  // A signal from something else is not an end of its own either.
  assert.deepEqual(runResultOf(failed({ code: null, killed: false, signal: "SIGKILL" }), "", ""), { ...none, killed: true });
  // No code and no signal: no exit code at all, not a made-up 1.
  assert.deepEqual(runResultOf(failed({ code: null, killed: false, signal: null }), "", ""), none);
  assert.deepEqual(runResultOf(failed({}), "", ""), none);

  // What ghVerdict makes of each: only an exit code with words is a refusal.
  const verdictOf = (error: ExecFileException | null, stderr = "") => ghVerdict(runResultOf(error, "", stderr), "2.87.0");
  assert.deepEqual(verdictOf(failed({ code: 1 }), REJECTED), { read: true, value: { refused: 'Error: verifying with issuer "sigstore.dev": failed to verify signature' } });
  assert.match(why(verdictOf(failed({ code: "ENOENT" }))), /not installed/);
  assert.match(why(verdictOf(failed({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }))), /printed more than 64 MiB/);
  assert.match(why(verdictOf(failed({ code: null, killed: true, signal: "SIGTERM" }))), /stopped before it finished/);
  assert.match(why(verdictOf(failed({ code: null, signal: null }))), /ended without an exit code/);
});

test("H04 gather runs gh through the Sources it is given, and asks it what it can do once for every release", async () => {
  // The RPC and GitHub's API are a server on this machine; gh is a runner. Nothing leaves the machine.
  const file = fixture();
  const fixed = parseFixture(file).deployment;
  const first = fixed.builds.find((build): build is ReleaseBuild => build.kind === "release")!;
  const otherWasm = wasmWith({ ...TOOLS, source_repo: `github:${fixed.repository}` });
  const second: ReleaseBuild = { ...first, sha256: sha256Hex(otherWasm), tag: "v0.0.2" };
  const deployment = { ...fixed, builds: [...fixed.builds, second] };
  const code: Record<string, Buffer> = { [first.sha256]: Buffer.from(file.evidence.wasm[first.sha256], "base64"), [second.sha256]: otherWasm };

  const asked: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const send = (value: unknown) => response.writeHead(200, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(value));
      const attestations = /^\/repos\/[^/]+\/[^/]+\/attestations\/sha256:([0-9a-f]{64})$/.exec(request.url ?? "");
      if (request.method === "GET" && attestations !== null) {
        asked.push(`attestations ${attestations[1]}`);
        send({ attestations: [{ bundle: { mediaType: "made up for this test" } }] });
        return;
      }
      const call = JSON.parse(body) as { id: unknown; method: string; params?: { keys?: string[] } };
      asked.push(call.method);
      const answer = (result: unknown) => send({ jsonrpc: "2.0", id: call.id, result });
      if (call.method === "getNetwork") answer({ passphrase: deployment.network.passphrase, protocolVersion: 23 });
      else if (call.method === "getLedgerEntries") {
        // Code for the two releases; no contract instance, so the contracts read as not there.
        const entries = (call.params?.keys ?? []).flatMap((key) => {
          const wanted = xdr.LedgerKey.fromXdr(key, "base64");
          if (wanted.type !== "contractCode") return [];
          const bytes = code[Buffer.from(wanted.contractCode.hash.value).toString("hex")];
          if (bytes === undefined) return [];
          const entry = new xdr.ContractCodeEntry({ ext: xdr.ContractCodeEntryExt.v0(), hash: wanted.contractCode.hash, code: bytes });
          return [{ key, xdr: xdr.LedgerEntryData.contractCode(entry).toXdr("base64"), lastModifiedLedgerSeq: 1 }];
        });
        answer({ entries, latestLedger: 2 });
      } else send({ jsonrpc: "2.0", id: call.id, error: { code: -32601, message: "not answered in this test" } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const gh = fakeGh();
    const evidence = await gather(deployment, { rpcUrl: url, githubApi: url, gh: "gh-under-test", run: gh.run });

    // Both releases were read from the server, and both signatures checked by the runner given.
    assert.ok(asked.includes(`attestations ${first.sha256}`) && asked.includes(`attestations ${second.sha256}`));
    for (const build of [first, second]) {
      const signature = evidence.builds[build.sha256]?.signature;
      assert.ok(signature?.read && "signers" in signature.value, `${build.tag}: ${JSON.stringify(signature)}`);
    }
    // One probe for the gather, then one call per release, all to the command given.
    assert.deepEqual(
      gh.calls.map((call) => call.slice(0, 3).join(" ")),
      ["gh-under-test --version", "gh-under-test attestation verify", "gh-under-test attestation verify", "gh-under-test attestation verify"],
    );
    assert.equal(gh.calls.filter((call) => call.includes("--help")).length, 1);
    assert.equal(gh.calls.filter((call) => call.includes("--format")).length, 2);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

type Runs = Record<"plain" | "--strict" | "--json" | "--json --strict", { code: number; text: string }>;

/**
 * `verify:deployment` on the fixture's manifest as if read live, with the
 * signature layer read by `signersOf` from `answers`: every flag combination.
 */
async function verifyWith(answers: Answers, change: (evidence: Evidence) => void = () => {}): Promise<Runs> {
  const file = fixture();
  const hash = released(file);
  const { deployment, evidence } = parseFixture(file);
  const wasm = Buffer.from(file.evidence.wasm[hash], "base64");
  const folder = mkdtempSync(join(tmpdir(), "waybill-release-test-"));
  try {
    const manifest = join(folder, "manifest.json");
    writeFileSync(manifest, JSON.stringify(file.deployment));
    const gather = async (): Promise<Evidence> => {
      const gh = githubCli("gh", fakeGh(answers).run);
      const signature = await signersOf(wasm, "invoice_vault.wasm", [{ placeholder: true }], deployment.repository, ".github/workflows/release.yml", gh);
      const live: Evidence = { ...evidence, source: "live", builds: { [hash]: { ...evidence.builds[hash]!, signature } } };
      change(live);
      return live;
    };
    const runs: Partial<Runs> = {};
    for (const flags of [[], ["--strict"], ["--json"], ["--json", "--strict"]]) {
      const lines: string[] = [];
      const code = await verifyCommand(["--manifest", manifest, "--rpc", "http://127.0.0.1:1", ...flags], (line) => lines.push(line), { gather, env: {} });
      runs[(flags.join(" ") || "plain") as keyof Runs] = { code, text: lines.join("\n") };
    }
    return runs as Runs;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
const codesOf = (runs: Runs) => [runs.plain.code, runs["--strict"].code, runs["--json"].code, runs["--json --strict"].code];
const signatureLayer = (runs: Runs): Layer => (JSON.parse(runs["--json"].text).layers as Layer[]).find((layer) => layer.layer === "signature")!;

test("H04 end to end: a gh that is missing or cannot make the call is BLOCKED, NOT VERIFIED and never MISMATCH; --strict ends with 1", async (t) => {
  const cases: [string, Answers, RegExp, RegExp][] = [
    ["missing", GH.missing, /not installed/, /^Install the GitHub CLI from https:\/\/cli\.github\.com \(2\.87\.0 is known to work\)/],
    ["2.46.0, no attestation command", GH.old, /gh 2\.46\.0 has no `gh attestation verify`/, /^Upgrade the GitHub CLI/],
    ["no --signer-workflow", GH.noSignerWorkflow, /gh 2\.87\.0 does not list --signer-workflow/, /^Upgrade the GitHub CLI/],
    ["a sign-in", { verify: ran({ code: 4, stderr: SIGN_IN }) }, /asked to be signed in/, /gh auth login/],
    ["no network", { verify: ran({ code: 1, stderr: OFFLINE }) }, /could not fetch what it checks against/, /reach GitHub and Sigstore/],
    ["the time limit", { verify: ran({ code: null, killed: true }) }, /stopped before it finished/, /^Run this again/],
    ["an answer it cannot read", { verify: ran({ stdout: "Verification succeeded!" }) }, /cannot read \(not JSON\)/, /gh 2\.87\.0 prints it/],
    ["ended with 1 and said nothing", { verify: ran({ code: 1 }) }, /gh 2\.87\.0 ended with 1 and said nothing/, /^Run this again/],
    ["a bundle in a format gh cannot read", { verify: ran({ code: 1, stderr: NEWER_BUNDLE }) }, /could not read the attestation bundle it was handed/, /^Upgrade the GitHub CLI/],
  ];
  for (const [what, answers, said, fix] of cases) {
    await t.test(what, async () => {
      const runs = await verifyWith(answers);
      const text = runs.plain.text;
      assert.doesNotMatch(text, /MISMATCH|VERIFIED on/);
      assert.match(text, /Result: NOT VERIFIED\. 1 layer could not be checked\./);
      assert.deepEqual(codesOf(runs), [0, 1, 0, 1]);
      assert.match(text, /BLOCKED\s+signature/);
      assert.match(text, said);
      assert.match(text, /^How to check the signature layer: /m);
      assert.match(text.split("How to check the signature layer: ")[1] ?? "", fix);
      assert.match(runs["--strict"].text, /--strict: this is not a complete match/);
      const json = JSON.parse(runs["--json --strict"].text);
      assert.equal(json.failed, false);
      assert.equal(json.complete, false);
      assert.equal(signatureLayer(runs).status, "BLOCKED");
      assert.match(signatureLayer(runs).fix ?? "", fix);
    });
  }
});

test("H04 end to end: evidence gh refuses, or signed by another repository, is a FAIL and a MISMATCH, exit 1 with every flag", async (t) => {
  const cases: [string, Answers, RegExp][] = [
    ["a signature Sigstore rejects", { verify: ran({ code: 1, stderr: REJECTED }) }, /FAIL\s+signature\s+v0\.0\.1\s+gh attestation verify refused it: Error: verifying with issuer "sigstore\.dev"/],
    ["another repository, refused by gh", { verify: ran({ code: 1, stderr: OTHER_REPOSITORY_REFUSED }) }, /refused it: Error: .*no matching CertificateIdentity/],
    ["words nobody foresaw", { verify: ran({ code: 1, stderr: UNFORESEEN }) }, /refused it: the attestation is not acceptable today/],
    ["a payload signature against the trusted root", { verify: ran({ code: 1, stderr: PAYLOAD_REFUSED }) }, /refused it: Error: .*failed to verify payload signature against trusted root/],
    ["a refusal that names GH_TOKEN", { verify: ran({ code: 1, stderr: GH_TOKEN_REFUSED }) }, /refused it: Error: .*given GH_TOKEN/],
    ["another repository, accepted by gh", { verify: ran({ stdout: printedBy("someone-else/example-contract") }) }, /FAIL\s+signature\s+v0\.0\.1\s+signed, but not by/],
    ["a self-hosted runner, accepted by gh", { verify: ran({ stdout: printedBy("example-owner/example-contract", "self-hosted") }) }, /FAIL\s+signature\s+v0\.0\.1\s+signed, but not by/],
  ];
  for (const [what, answers, said] of cases) {
    await t.test(what, async () => {
      const runs = await verifyWith(answers);
      assert.deepEqual(codesOf(runs), [1, 1, 1, 1]);
      assert.match(runs.plain.text, /Result: MISMATCH\. 1 layer differs from the manifest\./);
      assert.match(runs.plain.text, said);
      assert.doesNotMatch(runs.plain.text, /How to check|NOT VERIFIED/);
      assert.equal(JSON.parse(runs["--json"].text).failed, true);
      assert.equal(signatureLayer(runs).status, "FAIL");
    });
  }
});

test("H04 end to end: a refusal stays a MISMATCH when another layer could not be read, and a blocked gh hides no other FAIL", async () => {
  // gh is missing, and GitHub's statement names another repository.
  const hidden = await verifyWith(GH.missing, (evidence) => {
    for (const build of Object.values(evidence.builds)) {
      if (build.statements.read) {
        build.statements = { read: true, value: build.statements.value.map((statement) => ({ ...statement, repository: "someone-else/example-contract" })) };
      }
    }
  });
  assert.deepEqual(codesOf(hidden), [1, 1, 1, 1]);
  assert.match(hidden.plain.text, /BLOCKED\s+signature/);
  assert.match(hidden.plain.text, /FAIL\s+attestation/);
  assert.match(hidden.plain.text, /Result: MISMATCH\. 1 layer differs from the manifest\./);
  assert.match(hidden.plain.text, /How to check the signature layer: Install the GitHub CLI/);

  // gh refused, and the RPC did not return the shop's contract.
  const shop = fixture().deployment.contracts[0].id as string;
  const partial = await verifyWith({ verify: ran({ code: 1, stderr: REJECTED }) }, (evidence) => {
    evidence.executables[shop] = { read: false, why: "the RPC did not return the contract (made up for this test)" };
  });
  assert.deepEqual(codesOf(partial), [1, 1, 1, 1]);
  assert.match(partial.plain.text, /BLOCKED\s+ledger/);
  assert.match(partial.plain.text, /FAIL\s+signature/);
  assert.match(partial.plain.text, /Result: MISMATCH\. 1 layer differs from the manifest\./);
});

test("H04 end to end: a gh that can make the call and accepts the release's signature ends VERIFIED, with no hint", async () => {
  const runs = await verifyWith({});
  assert.deepEqual(codesOf(runs), [0, 0, 0, 0]);
  assert.match(runs.plain.text, /PASS\s+signature\s+v0\.0\.1\s+signed by \.github\/workflows\/release\.yml of example-owner\/example-contract on a GitHub-hosted runner/);
  assert.match(runs.plain.text, /PASS\s+source\s+v0\.0\.1\s+commit 0123456789ab at v0\.0\.1, as the certificate says/);
  assert.match(runs.plain.text, /Result: VERIFIED on fixture\. 1 contract runs v0\.0\.1/);
  assert.doesNotMatch(runs.plain.text, /How to check|MISMATCH|NOT VERIFIED/);
  assert.equal(signatureLayer(runs).fix, undefined);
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

test("GitHub is asked with the token there is, and nobody else ever gets it", async (t) => {
  const before = process.env.GITHUB_TOKEN;
  const sent: [host: string, authorization: string | null][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent.push([new URL(url).host, new Headers(init.headers).get("authorization")]);
    return new Response("{}", { status: 404 });
  });
  const ask = (...api: [string?]) => attestationsOf("example-owner/example-contract", "a".repeat(64), ...api);
  try {
    process.env.GITHUB_TOKEN = "a-token";
    await ask();
    await ask("http://127.0.0.1:1");
    delete process.env.GITHUB_TOKEN;
    await ask();
  } finally {
    if (before === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = before;
  }
  assert.deepEqual(sent, [["api.github.com", "Bearer a-token"], ["127.0.0.1:1", null], ["api.github.com", null]]);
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
    "npm run demo:recovery:testnet",
    "npm run demo:integration",
    "npm run build",
    "npm run sdk:pack",
    "npm run sdk:smoke",
  ]) {
    assert.ok(ci.includes(`run: ${step}\n`), `ci.yml no longer runs: ${step}`);
  }
  // What it runs needs no network of Stellar's. The commands that do have a workflow of their own.
  assert.doesNotMatch(ci, /demo:outage|run: npm run demo\n|verify:(?:evidence|deployment)/);
  assert.match(ci, /^ {2}pull_request:/m);
  assert.match(ci, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(withoutComments(ci), /:\s*write\b/);
  assert.doesNotMatch(ci, /secrets\./);
});

test("every workflow runs its actions at a full commit, with the release beside it, and an action at the same commit everywhere", () => {
  const pins = new Map<string, string>();
  for (const file of readdirSync(".github/workflows")) {
    for (const [, action] of readFileSync(`.github/workflows/${file}`, "utf8").matchAll(/^\s*(?:- )?uses: (.*)$/gm)) {
      const [, name, commit] = /^([\w-]+\/[\w-]+)@([0-9a-f]{40} # v\d+\.\d+\.\d+)$/.exec(action as string) ?? [];
      assert.ok(name !== undefined && commit !== undefined, `${file}: ${action}`);
      assert.equal(pins.get(name) ?? commit, commit, `${file}: another ${name} than elsewhere`);
      pins.set(name, commit);
    }
  }
  assert.ok(pins.size >= 5, `only ${pins.size} actions were found`);
});

test("the testnet demo runs every six hours and by hand, may only read, and tries again only when testnet did not answer", () => {
  const code = withoutComments(readFileSync(".github/workflows/testnet-demo.yml", "utf8"));
  assert.match(code, /^on:\n {2}schedule:\n\s*- cron: "\d+ \*\/6 \* \* \*"\n {2}workflow_dispatch:$/m);
  // Its two commands reach the network, so it is never run on a stranger's pull request.
  assert.doesNotMatch(code, /pull_request|^ {2}push:/m);
  assert.match(code, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(code, /:\s*write\b|secrets\./);
  assert.match(code, /^ {4}timeout-minutes: \d+$/m);

  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  const named = [...code.matchAll(/^\s*npm run --silent ([\w:-]+)(.*?) 2>&1 \| tee /gm)].map(([, script, rest]) => `${script}${rest}`);
  // Without --strict: the site's CDN turns some runners away, and a page nobody could ask for is no broken promise.
  assert.deepEqual(named, ["demo:outage", "verify:evidence"]);
  for (const command of named) assert.ok((command.split(" ")[0] as string) in scripts, command);
  // Neither end is lost: a pipe's first failure counts, and it is what the step ends with.
  assert.match(code, /^ {8}shell: bash$/m);
  assert.equal(code.match(/ \|\| ended=\$\?$/gm)?.length, 2);

  // A promise that was looked at and found broken is said in these words, and it alone is final. A row that was
  // never reached, or that ended in a refused request, is testnet's doing.
  const mark = /grep -qF '([^']+)'/.exec(code)?.[1] ?? "nothing";
  assert.ok(verdict("two settled", { "one was lost": true }).found.includes(mark));
  assert.ok(!verdict("two settled", { "one was lost": false }).found.includes(mark));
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
  const agreed = (file: string, name: string) => new RegExp(`${name}: "([\\d.]+)"`).exec(file)?.[1];
  for (const name of ["RUST_VERSION", "STELLAR_CLI_VERSION"]) {
    assert.ok(agreed(release, name) !== undefined, name);
    assert.equal(agreed(ci, name), agreed(release, name), `the two workflows differ in ${name}`);
  }
  for (const file of [release, ci]) {
    assert.ok(file.includes(`# v${agreed(release, "STELLAR_CLI_VERSION")}\n        with:\n          version: \${{ env.STELLAR_CLI_VERSION }}`));
  }
});
