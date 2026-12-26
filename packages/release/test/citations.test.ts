// `npm run verify:evidence`: what the README cites, looked up on public sources. Nothing here reaches a network: one
// fake `fetch` stands in for the RPC, Horizon, GitHub and the site, and the command runs whole, the Stellar SDK's RPC
// client included.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Account, Address, Asset, Contract, Keypair, nativeToScVal, Networks, Operation, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

import { depositAddress, PUBLISHED_WASM_HASH } from "../../sdk/src/index.ts";
import { asking, citationsOf, CITING, deedOf, HORIZON_URL, livePagesOf, NOBODYS, SITE, type Group, type Item } from "../src/citations.ts";
import { evidenceCommand } from "../src/commands.ts";
import { PROVENANCE } from "../src/deployment.ts";

// --- what is cited -----------------------------------------------------------------

/** Two transactions as testnet has them: 10 XLM paid for an order of the demo shop, and the making of its vault. */
const PAID = "44bb10d5f27237fe421c6cdc76f51506680d3a4ee52652609184e2b7fef8205a";
const PAID_ENVELOPE =
  "AAAAAgAAAAAT6sYzZrHJE899PDZMwSz1/+h+R7NTy5z9O5iYE0kDZgAB8zoAYY/tAAAAAQAAAAEAAAAAAAAAAAAAAABrKzK2AAAAAAAAAAEAAAAAAAAAGAAAAAAAAAAB15KLcsJwPM/q9+uf9O9NUEpVqLl5/JtFDqLIQrTRzmEAAAAIdHJhbnNmZXIAAAADAAAAEgAAAAAAAAAAE+rGM2axyRPPfTw2TMEs9f/ofkezU8uc/TuYmBNJA2YAAAASAAAABQAAAAAAAAADEfKLhDWRnx7D2pLs9BMmlw6hPFAOZ79Lu22cSVB0XDIAAAAKAAAAAAAAAAAAAAAABfXhAAAAAAEAAAAAAAAAAAAAAAHXkotywnA8z+r365/0701QSlWouXn8m0UOoshCtNHOYQAAAAh0cmFuc2ZlcgAAAAMAAAASAAAAAAAAAAAT6sYzZrHJE899PDZMwSz1/+h+R7NTy5z9O5iYE0kDZgAAABIAAAAFAAAAAAAAAAMR8ouENZGfHsPakuz0EyaXDqE8UA5nv0u7bZxJUHRcMgAAAAoAAAAAAAAAAAAAAAAF9eEAAAAAAAAAAAEAAAAAAAAAAQAAAAYAAAAB15KLcsJwPM/q9+uf9O9NUEpVqLl5/JtFDqLIQrTRzmEAAAAUAAAAAQAAAAIAAAAAAAAAABPqxjNmsckTz308NkzBLPX/6H5Hs1PLnP07mJgTSQNmAAAABgAAAAHXkotywnA8z+r365/0701QSlWouXn8m0UOoshCtNHOYQAAABAAAAABAAAAAgAAAA8AAAAHQmFsYW5jZQAAAAASAAAAARHyi4Q1kZ8ew9qS7PQTJpcOoTxQDme/S7ttnElQdFwyAAAAAQAD2bkAAACQAAABcAAAAAAAAfLWAAAAARNJA2YAAABANeQutkVIFkT+K/nYpJJfWMbv1bdURnWu/0wMYpKJSPdSIUwG6ZXn58LSkEL0tp+uraAaA+u7WxN5uD/Mhz+XAw==";
const CREATED = "c4c09ee71ff84898d51c6d25f582a0fcec3666ceaf59cb3d50d147abbf5d4cb6";
const CREATED_ENVELOPE =
  "AAAAAgAAAAAr9t03pqAvYzIGsKHvrrpBfnBeCcI4rYS53CbKMNr+RAAGgDUAYQsBAAAAAQAAAAEAAAAAAAAAAAAAAABrKJooAAAAAAAAAAEAAAAAAAAAGAAAAAMAAAAAAAAAAAAAAAAr9t03pqAvYzIGsKHvrrpBfnBeCcI4rYS53CbKMNr+RCsovfo15Cfe/8yp7MEC2mAvkB47XcqWRi7JMCkNvgavAAAAADYEgn97Ke+448IvwqIC9qdhjBqnNgBaCXC3HPDkEcngAAAABQAAABIAAAAAAAAAACv23TemoC9jMgawoe+uukF+cF4JwjithLncJsow2v5EAAAAEgAAAAAAAAAAAX5y6zXbKeYYn0jjQH7ua0rre05oSfBxGnqNg7WWQd0AAAASAAAAAAAAAAAS911nmJsQzmUfWuJHD+rHljjJAKKeBCKRbNKjvShloAAAABIAAAAAAAAAABL3XWeYmxDOZR9a4kcP6seWOMkAop4EIpFs0qO9KGWgAAAAAwAAADIAAAABAAAAAAAAAAIAAAAAAAAAAAAAAAAr9t03pqAvYzIGsKHvrrpBfnBeCcI4rYS53CbKMNr+RCsovfo15Cfe/8yp7MEC2mAvkB47XcqWRi7JMCkNvgavAAAAADYEgn97Ke+448IvwqIC9qdhjBqnNgBaCXC3HPDkEcngAAAABQAAABIAAAAAAAAAACv23TemoC9jMgawoe+uukF+cF4JwjithLncJsow2v5EAAAAEgAAAAAAAAAAAX5y6zXbKeYYn0jjQH7ua0rre05oSfBxGnqNg7WWQd0AAAASAAAAAAAAAAAS911nmJsQzmUfWuJHD+rHljjJAKKeBCKRbNKjvShloAAAABIAAAAAAAAAABL3XWeYmxDOZR9a4kcP6seWOMkAop4EIpFs0qO9KGWgAAAAAwAAADIAAAAAAAAAAQAAAAAAAAABAAAABzYEgn97Ke+448IvwqIC9qdhjBqnNgBaCXC3HPDkEcngAAAAAQAAAAYAAAABEfKLhDWRnx7D2pLs9BMmlw6hPFAOZ79Lu22cSVB0XDIAAAAUAAAAAQAP8IUAAAAAAAAB0AAAAAAABn/RAAAAATDa/kQAAABAV4AoF3Hj3jTEKOV6D36jhdr9q+xUseZr75iR+eQ2BoV/yH8ui+y5VvGN4Ax+PBtH0BRZlrabCeXo8yd4JOHQBw==";

/** The vault those two are about. The fixture's manifest does not list it. */
const MADE = "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5";

type Loose = Record<string, any>;
/** The shipped fixture's manifest and made-up evidence, under testnet's name, so that the command reads it. */
const FIXTURE = JSON.parse(readFileSync("packages/release/test/fixture.json", "utf8")) as Loose;
const MANIFEST = { ...FIXTURE.deployment, network: { name: "testnet", passphrase: Networks.TESTNET } };
const [SHOP, OLD] = MANIFEST.contracts.map((contract: Loose) => contract.id) as [string, string];
const RELEASED = MANIFEST.contracts[0].build as string;
const OLD_BUILD = MANIFEST.contracts[1].build as string;

const PAYER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const XLM = Asset.native().contractId(Networks.TESTNET);
const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
const u64 = (value: bigint) => nativeToScVal(value, { type: "u64" });
/** A transaction made here and sent nowhere. */
const made = (...operations: xdr.Operation[]) => {
  const builder = new TransactionBuilder(new Account(PAYER.publicKey(), "0"), { fee: "100", networkPassphrase: Networks.TESTNET });
  for (const operation of operations) builder.addOperation(operation);
  return builder.setTimeout(0).build();
};
const hashOf = (tx: { hash: () => Uint8Array }) => Buffer.from(tx.hash()).toString("hex");
const settle = (vault: string, invoice: bigint) => made(new Contract(vault).call("settle", u64(1n), u64(invoice), i128(100_000_000n)));

/** An order proof as the site publishes them, of invoice 3, and the settlement it names. */
const SETTLED = settle(SHOP, 3n);
const PROOF = {
  id: `o${"1".repeat(24)}`,
  basis: "testnet",
  network: Networks.TESTNET,
  vault: SHOP,
  invoice: "3",
  asset: XLM,
  merchant: {
    product: "icons",
    currency: "XLM",
    asked: "100000000",
    state: "fulfilled",
    entitlements: 1,
    deliveries: 1,
    acknowledgedAt: "2026-12-23T02:28:06.000Z",
    fulfilledAt: "2026-12-23T02:28:06.000Z",
    review: null,
    event: { id: "0027461337990905856-0000000003", tx: hashOf(SETTLED), ledger: 6393841, paidAt: "2026-12-23T02:27:42Z", asked: "100000000", net: "99500000", fee: "500000" },
    recordedAt: "2026-12-23T03:00:00.000Z",
  },
  fixture: null,
};
const published = (...proofs: unknown[]) => JSON.stringify({ schema: "waybill-order-proofs/1", proofs });

const link = (kind: string, id: string, network = "testnet") => `https://stellar.expert/explorer/${network}/${kind}/${id}`;
const FILES: Record<string, string> = {
  "README.md": `# A shop\n\n[Paid](${link("tx", PAID)}) into [a vault](${link("contract", MADE)}), as others are into\n[the shop's](${link("contract", SHOP)}). [Guide](${SITE}/docs/), [partners](${SITE}/partners/?from=readme).\n[Proof](${SITE}/proof/?id=${PROOF.id}) on [the site](${SITE})\n`,
  "docs/status.md": `[A vault](${link("contract", MADE)}) was made in [a transaction](${link("tx", CREATED)}),\nand the one before it is [here](${link("contract", OLD)}).\n[The shop's](${link("contract", SHOP)}) again.\n`,
  "deployments/testnet.json": JSON.stringify(MANIFEST),
  "web/lib/proofs.json": published(PROOF),
};

// --- the public sources, made up -------------------------------------------------------

interface Told {
  envelope: string;
  closed: string;
  successful: boolean;
}

/** What the four sources hold. A test changes it before it runs the command. */
interface World {
  /** What each still has, by hash. The RPC forgets after days, Horizon does not. */
  rpc: Record<string, Told>;
  horizon: Record<string, Told>;
  /** What each contract runs. Asked for any other, the RPC says there is none, or what `anyContract` runs. */
  contracts: Record<string, string>;
  anyContract?: string;
  code: Record<string, Buffer>;
  attestations: unknown;
  /** The site's answers, by path. A redirect says where it leads. */
  site: Record<string, [status: number, body: string, to?: string]>;
  passphrase: { rpc: string; horizon: string };
  /** The oldest ledger Horizon keeps. */
  since: number;
  /** By host, what answers in its place. */
  instead: Record<string, (url: URL, init?: RequestInit) => Promise<Response>>;
}

const RPC_HOST = "soroban-testnet.stellar.org";
const HORIZON_HOST = new URL(HORIZON_URL).hostname;
const SITE_HOST = new URL(SITE).hostname;
const PAGES = ["/", "/judge/", "/shop/", "/recovery/", "/proof/", "/docs/", "/partners/"];
/** Where the README's link to a proof leads, and a page nobody made. */
const PROOF_PAGE = `/proof/?id=${PROOF.id}`;
const NO_PAGE = `/${NOBODYS.slice(0, 12)}/`;
/** How many items those pages come to: three contracts, two transactions, a proof, ten addresses, six layers and three controls. */
const ALL = 25;

/** What GitHub's API says of the fixture's release, in the shape it says it. */
const attested = (over: Loose = {}) => {
  const statement = {
    subject: [{ digest: { sha256: RELEASED } }],
    predicateType: PROVENANCE,
    predicate: {
      buildDefinition: {
        externalParameters: { workflow: { ref: "refs/tags/v0.0.1", repository: `https://github.com/${MANIFEST.repository}`, path: ".github/workflows/release.yml", ...over } },
        resolvedDependencies: [{ digest: { gitCommit: "0123456789abcdef0123456789abcdef01234567" } }],
      },
    },
  };
  return { attestations: [{ bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") } } }] };
};

/** Everything as the pages say it: the payment and its settlement recent enough for the RPC, the making of the vault only on Horizon. */
function world(): World {
  const recent: Record<string, Told> = {
    [PAID]: { envelope: PAID_ENVELOPE, closed: "2026-12-23T02:27:32Z", successful: true },
    [hashOf(SETTLED)]: { envelope: SETTLED.toXDR(), closed: "2026-12-23T02:27:42Z", successful: true },
  };
  return {
    rpc: { ...recent },
    horizon: { ...recent, [CREATED]: { envelope: CREATED_ENVELOPE, closed: "2026-12-21T03:12:01Z", successful: true } },
    contracts: { [SHOP]: RELEASED, [OLD]: OLD_BUILD, [MADE]: RELEASED },
    code: { [RELEASED]: Buffer.from(FIXTURE.evidence.wasm[RELEASED], "base64") },
    attestations: attested(),
    site: {
      ...Object.fromEntries(PAGES.map((path) => [path, [200, `<html><head><title>${path} — Waybill</title></head></html>`]])),
      "/proof/": [200, `<title>/proof/ — Waybill</title><noscript><code>npm run proof:publish -- --check <!-- -->${PROOF.id}</code></noscript><script src="/_next/page.js" async=""></script>`],
      "/api/info": [200, JSON.stringify({ wasmHash: PUBLISHED_WASM_HASH })],
      "/shop-api/catalog": [200, JSON.stringify({ vault: SHOP })],
    },
    passphrase: { rpc: Networks.TESTNET, horizon: Networks.TESTNET },
    since: 128,
    instead: {},
  };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const RESULT = new xdr.TransactionResult({ feeCharged: 0n, result: xdr.TransactionResultResult.txSuccess([]), ext: xdr.TransactionResultExt.v0() }).toXDR("base64");
const META = xdr.TransactionMeta.v4(
  new xdr.TransactionMetaV4({ ext: xdr.ExtensionPoint.v0(), txChangesBefore: [], operations: [], txChangesAfter: [], sorobanMeta: null, events: [], diagnosticEvents: [] }),
).toXDR("base64");

function instanceOf(contract: xdr.ScAddress, runs: string): xdr.LedgerEntryData {
  const executable = xdr.ContractExecutable.contractExecutableWasm(Buffer.from(runs, "hex"));
  const val = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage: null }));
  const key = xdr.ScVal.scvLedgerKeyContractInstance();
  return xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ext: xdr.ExtensionPoint.v0(), contract, key, durability: xdr.ContractDataDurability.persistent, val }));
}

function answerRpc(world: World, method: string, params: { hash?: string; keys?: string[] }): unknown {
  if (method === "getNetwork") return { passphrase: world.passphrase.rpc, protocolVersion: 30 };
  if (method === "getTransaction") {
    const window = { latestLedger: 200, latestLedgerCloseTime: "1798000000", oldestLedger: 100, oldestLedgerCloseTime: "1797400000" };
    const found = world.rpc[params.hash ?? ""];
    if (found === undefined) return { ...window, status: "NOT_FOUND" };
    // The RPC gives times as text, whatever the SDK's types say.
    const createdAt = String(Date.parse(found.closed) / 1000);
    return { ...window, status: found.successful ? "SUCCESS" : "FAILED", ledger: 150, createdAt, applicationOrder: 1, feeBump: false, envelopeXdr: found.envelope, resultXdr: RESULT, resultMetaXdr: META };
  }
  assert.equal(method, "getLedgerEntries");
  const entries = (params.keys ?? []).flatMap((key) => {
    const wanted = xdr.LedgerKey.fromXDR(key, "base64");
    let entry: xdr.LedgerEntryData | null = null;
    if (wanted.type === "contractData") {
      const runs = world.contracts[Address.fromScAddress(wanted.contractData.contract).toString()] ?? world.anyContract;
      if (runs !== undefined) entry = instanceOf(wanted.contractData.contract, runs);
    } else if (wanted.type === "contractCode") {
      const code = world.code[Buffer.from(wanted.contractCode.hash.value).toString("hex")];
      if (code !== undefined) entry = xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({ ext: xdr.ContractCodeEntryExt.v0(), hash: wanted.contractCode.hash, code }));
    }
    return entry === null ? [] : [{ key, xdr: entry.toXDR("base64"), lastModifiedLedgerSeq: 1 }];
  });
  return { entries, latestLedger: 200 };
}

/** The four sources as one `fetch`. Any other address fails the run. */
async function answer(world: World, url: URL, init?: RequestInit): Promise<Response> {
  const instead = world.instead[url.hostname];
  if (instead !== undefined) return instead(url, init);
  if (url.hostname === RPC_HOST) {
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: { hash?: string; keys?: string[] } };
    return json({ jsonrpc: "2.0", id: 1, result: answerRpc(world, method, params) });
  }
  if (url.hostname === HORIZON_HOST) {
    if (url.pathname === "/") return json({ network_passphrase: world.passphrase.horizon, history_elder_ledger: world.since });
    const found = world.horizon[url.pathname.replace("/transactions/", "")];
    if (found === undefined) return json({ type: "https://stellar.org/horizon-errors/not_found", title: "Resource Missing", status: 404 }, 404);
    return json({ successful: found.successful, created_at: found.closed, envelope_xdr: found.envelope });
  }
  if (url.hostname === "api.github.com") return world.attestations === null ? json({ message: "Not Found" }, 404) : json(world.attestations);
  assert.equal(url.hostname, SITE_HOST, `the command asked ${url.href}`);
  const [status, text, to] = world.site[url.pathname] ?? [404, "<title>404 Not Found</title>"];
  return new Response(text, { status, headers: to === undefined ? {} : { location: to } });
}

interface Run {
  code: number;
  text: string;
  /** Every address that was asked, in order. */
  asked: string[];
}

/** Runs the command in a folder that holds `files`, with `outside` answering for the public sources. */
async function run(outside: World, argv: string[] = [], files = FILES): Promise<Run> {
  const root = mkdtempSync(join(tmpdir(), "waybill-evidence-test-"));
  const plain = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    asked.push(url.href);
    const response = await answer(outside, url, init);
    // As the real one does: it goes where a redirect leads, unless it was told not to.
    const to = response.headers.get("location");
    return to === null || init?.redirect === "manual" ? response : globalThis.fetch(new URL(to, url), init);
  };
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    const lines: string[] = [];
    const code = await evidenceCommand(argv, (line) => lines.push(line), { root, ask: asking({ pauseMs: 0 }) });
    return { code, text: lines.join("\n"), asked };
  } finally {
    globalThis.fetch = plain;
    rmSync(root, { recursive: true, force: true });
  }
}

/** The same run with --json, its items by group and subject. */
async function look(outside: World, argv: string[] = [], files = FILES): Promise<{ code: number; json: Loose; of: (group: Group, subject: string) => Item }> {
  const { code, text } = await run(outside, ["--json", ...argv], files);
  const report = JSON.parse(text) as Loose;
  const of = (group: Group, subject: string): Item => {
    const item = (report.items as Item[]).find((one) => one.group === group && one.subject === subject);
    assert.ok(item !== undefined, `no item for ${group} ${subject}`);
    return item;
  };
  return { code, json: report, of };
}
const statuses = (items: Item[]) => [...new Set(items.map(({ status }) => status))].sort();
const lastLine = ({ text }: Run) => text.split("\n").at(-1);

// --- the links ---------------------------------------------------------------------------

test("a link is read with its network, its kind and every line that has it, once each", () => {
  const pages = {
    "a.md": `[one](${link("tx", PAID)}) and [again](${link("tx", PAID)}),\nbare: ${link("contract", SHOP)}.\n[asset](${link("asset", "USDC-GBBD47IF")})`,
    "b.md": `\n\n| [x](http://www.stellar.expert/explorer/public/tx/${PAID}#filter?a=b) | [one](${link("tx", PAID)}) |\n[empty](${link("tx", "")}) [elsewhere](https://example.com/explorer/testnet/tx/${PAID}) [home](https://stellar.expert/explorer/testnet)`,
  };
  assert.deepEqual(citationsOf(pages), [
    { network: "testnet", kind: "tx", id: PAID, cited: ["a.md:1", "b.md:3"] },
    { network: "testnet", kind: "contract", id: SHOP, cited: ["a.md:2"] },
    { network: "testnet", kind: "asset", id: "USDC-GBBD47IF", cited: ["a.md:3"] },
    { network: "public", kind: "tx", id: PAID, cited: ["b.md:3"] },
    { network: "testnet", kind: "tx", id: "", cited: ["b.md:4"] },
  ]);
});

test("the site's pages are the known ones and any other the README links to, never an address of its services", () => {
  const known = ["/", "/judge/", "/shop/", "/recovery/", "/proof/", "/docs/"];
  assert.deepEqual([...livePagesOf({})], known.map((path) => [path, []]));
  const text = `${SITE} ${SITE}/shop/?currency=XLM\n${SITE}/ ${SITE}/docs/#playground ${SITE}/api/info\n${SITE}/partners/ ${SITE}/a/b/ ${SITE}/docs https://example.com/other/`;
  assert.deepEqual(Object.fromEntries(livePagesOf({ "README.md": text })), {
    "/": ["README.md:1", "README.md:2"],
    "/judge/": [],
    "/shop/": ["README.md:1"],
    "/recovery/": [],
    "/proof/": [],
    "/docs/": ["README.md:2"],
    "/partners/": ["README.md:3"],
    "/a/b/": ["README.md:3"],
  });
});

test("this repository's own links are all ones the command can look up, and --offline lists them and asks nobody", async () => {
  const files = Object.fromEntries([...CITING, "deployments/testnet.json", "web/lib/proofs.json"].map((file) => [file, readFileSync(file, "utf8")]));
  const { code, text, asked } = await run(world(), ["--offline", "--json"], files);
  assert.deepEqual(asked, []);
  assert.equal(code, 0);
  const items = (JSON.parse(text) as { items: Item[] }).items;
  // Nothing was asked, so a FAIL would be a link that names nothing or a proof that is not published, and any other
  // reason one that is not looked up.
  assert.deepEqual(statuses(items), ["NOT CHECKED"]);
  const links = items.filter(({ group }) => group === "contract" || group === "transaction" || group === "other");
  for (const { group, subject, detail } of links) assert.match(detail, group === "contract" ? /^would ask the RPC$/ : /^would ask the RPC; would ask Horizon$/, subject);
  // The hackathon asks for contract ids or a few transaction hashes in the README itself.
  const inReadme = links.filter(({ cited }) => cited.some((place) => place.startsWith("README.md:"))).map(({ group }) => group);
  assert.ok(inReadme.includes("contract") && inReadme.includes("transaction"));
  assert.ok(files["README.md"]?.includes(SITE), "the README no longer names the site this command asks");
});

// --- all is well -----------------------------------------------------------------------------

test("when everything holds, each line says who answered, and the command ends CONFIRMED with 0", async () => {
  const done = await run(world(), ["--strict"]);
  assert.equal(done.code, 0);
  // What was established and no more. Whether a transaction fits the words that cite it is the reader's to see.
  assert.equal(
    lastLine(done),
    "Result: CONFIRMED. Read just now from public sources: every id cited exists, every transaction succeeded, and every contract runs a build the manifest knows. What each transaction did is printed above, for you to hold against the line that cites it.",
  );
  assert.match(done.text, new RegExp(`^${ALL} items: ${ALL} PASS, 0 FAIL, 0 NOT CHECKED\\.$`, "m"));
  for (const line of [
    // The RPC still had the payment. The making of the vault is older than it keeps, and Horizon answered for it.
    /^  PASS         44bb10d5f272  RPC      succeeded 2026-12-23 02:27:32 UTC: 10 XLM to WAI7F…ANHLQ, invoice 3 of CAI7F…DFNM5  \[README\.md:3\]$/m,
    /^  PASS         c4c09ee71ff8  Horizon  succeeded 2026-12-21 03:12:01 UTC: created CAI7F…DFNM5 from 3604827f7b29  \[docs\/status\.md:1\]$/m,
    /^  PASS         CAXVK…LHIKF  RPC      runs cbe2fe6fe070, release v0\.0\.1  \[README\.md:4, docs\/status\.md:3\]$/m,
    /^  PASS         CBGZ3…TGLSY  RPC      runs 8a08916bb620, a build no workflow made  \[docs\/status\.md:2\]$/m,
    /^  PASS         CAI7F…DFNM5  RPC      runs cbe2fe6fe070, release v0\.0\.1; the manifest lists this build, not this contract  \[README\.md:3, docs\/status\.md:1\]$/m,
    /^  PASS         o1{24}  RPC      paid by [0-9a-f]{12}, 2026-12-23 02:27:42 UTC: settle invoice 3 on CAXVK…LHIKF  \[README\.md:5\]$/m,
    /^  PASS         \/partners\/ +site     200, "\/partners\/ — Waybill"  \[README\.md:4\]$/m,
    /^  PASS         \/proof\/\?id=o1{24} +site     200, with this proof in it  \[README\.md:5\]$/m,
    /^  PASS         \/shop-api\/catalog +site     names CAXVK…LHIKF, the vault README\.md links to$/m,
    /^  PASS         attestation  GitHub   GitHub holds build provenance for these bytes/m,
    /^  PASS         [0-9a-f]{12} +Horizon  not found, which is what this control expects$/m,
    /^  PASS         C\w{4}…\w{5} +RPC      not found, which is what this control expects$/m,
    /^  PASS         \/[0-9a-f]{12}\/ +site     not found, which is what this control expects$/m,
  ]) {
    assert.match(done.text, line);
  }
  // The signature takes gh, so it is named as not looked at and never listed as if it had been.
  assert.match(done.text, /^Not looked at here: the release's signature \(npm run verify:deployment\)/m);
  assert.doesNotMatch(done.text, /^\s+\S+\s+signature/m);

  const { code, json: report } = await look(world());
  assert.equal(code, 0);
  assert.deepEqual([report.confirmed, report.pass, report.fail, report.notChecked, report.offline], [true, ALL, 0, 0, false]);
  assert.deepEqual(report.sources, { RPC: "https://soroban-testnet.stellar.org", Horizon: HORIZON_URL, GitHub: "https://api.github.com", site: SITE });
  assert.deepEqual([...new Set((report.items as Item[]).map(({ group }) => group))].sort(), ["contract", "control", "live", "proof", "release", "transaction"]);
});

test("the control hash is nobody's, and the same lookup that finds the citations has to miss it", async () => {
  const { of } = await look(world());
  assert.deepEqual(of("control", NOBODYS), { group: "control", subject: NOBODYS, status: "PASS", detail: "not found, which is what this control expects", source: "Horizon", cited: [] });
  // The control passes on the word a citation fails on.
  const gone = world();
  delete gone.horizon[CREATED];
  assert.deepEqual((await look(gone)).of("transaction", CREATED), { group: "transaction", subject: CREATED, status: "FAIL", detail: "not found", source: "Horizon", cited: ["docs/status.md:1"] });

  // An RPC that has a contract for any id: every citation would pass, so the control says that this proves nothing.
  const yes = await run({ ...world(), anyContract: RELEASED });
  assert.equal(yes.code, 1);
  assert.match(yes.text, /^  FAIL         C\w{4}…\w{5} +RPC      found, though nobody made it: this lookup cannot say no$/m);
  assert.equal(lastLine(yes), `Result: NOT CONFIRMED. 1 of ${ALL} items failed.`);
});

test("a contract the manifest does not list passes on a build the manifest knows, which its line names, and on no other", async () => {
  const cases: [what: string, runs: string, status: string, detail: string][] = [
    ["a release", RELEASED, "PASS", "runs cbe2fe6fe070, release v0.0.1; the manifest lists this build, not this contract"],
    ["a build from somebody's machine", OLD_BUILD, "PASS", "runs 8a08916bb620, a build no workflow made; the manifest lists this build, not this contract"],
    ["code nobody here has heard of", "ab".repeat(32), "NOT CHECKED", "runs abababababab, no build the manifest knows, and nothing here says what it should run"],
  ];
  for (const [what, runs, status, detail] of cases) {
    const outside = world();
    outside.contracts[MADE] = runs;
    const { code, json: report, of } = await look(outside);
    const item = of("contract", MADE);
    // The RPC did answer, so it is named, also where its answer settles nothing.
    assert.deepEqual([item.status, item.detail, item.source, code, report.confirmed], [status, detail, "RPC", 0, status === "PASS"], what);
  }
  // It is no failure, for nothing was contradicted, and no confirmation either.
  const outside = world();
  outside.contracts[MADE] = "ab".repeat(32);
  const strict = await run(outside, ["--strict"]);
  assert.equal(strict.code, 1);
  assert.match(strict.text, /^Not checked: CAI7F…DFNM5$/m);
  assert.match(strict.text, new RegExp(`^Result: INCOMPLETE\\. Nothing failed, but 1 of ${ALL} items could not be checked\\.$`, "m"));
});

// --- what fails --------------------------------------------------------------------------------

test("what is not there, did not go through or is not what the manifest says is a FAIL, and the command ends with 1", async () => {
  const cases: [string, (outside: World) => void, Group, string, RegExp][] = [
    ["a transaction nobody sent", (outside) => delete outside.horizon[CREATED], "transaction", CREATED, /^not found$/],
    ["one that failed, by the RPC", (outside) => (outside.rpc[PAID] = { ...outside.rpc[PAID]!, successful: false }), "transaction", PAID, /^failed on the ledger 2026-12-23 02:27:32 UTC: 10 XLM/],
    ["one that failed, by Horizon", (outside) => (outside.horizon[CREATED] = { ...outside.horizon[CREATED]!, successful: false }), "transaction", CREATED, /^failed on the ledger/],
    ["no such contract", (outside) => delete outside.contracts[OLD], "contract", OLD, /^not found$/],
    ["a contract on other code", (outside) => (outside.contracts[OLD] = RELEASED), "contract", OLD, /^runs cbe2fe6fe070, the manifest says 8a08916bb620$/],
    ["a page that is gone", (outside) => (outside.site["/judge/"] = [404, "<title>404 Not Found</title>"]), "live", "/judge/", /^answers HTTP 404$/],
    ["a page that leads to another", (outside) => (outside.site["/judge/"] = [302, "", "/"]), "live", "/judge/", /^answers HTTP 302 and leads to \/$/],
    ["a site whose server is down", (outside) => (outside.site["/"] = [502, ""]), "live", "/", /^answers HTTP 502$/],
    ["somebody else's page", (outside) => (outside.site["/"] = [200, "<title>This domain is for sale</title>"]), "live", "/", /not a page of Waybill's \(its title is "This domain is for sale"\)/],
    ["a service on other code", (outside) => (outside.site["/api/info"] = [200, JSON.stringify({ wasmHash: OLD_BUILD })]), "live", "/api/info", /^names 8a08916bb620, packages\/sdk\/src\/published\.ts has 3604827f7b29$/],
    ["a page where the service should be", (outside) => (outside.site["/api/info"] = [200, "<title>Waybill</title>"]), "live", "/api/info", /^names no code/],
    ["a shop on a vault the README does not name", (outside) => (outside.site["/shop-api/catalog"] = [200, JSON.stringify({ vault: OLD })]), "live", "/shop-api/catalog", /^names CBGZ3…TGLSY, which README\.md does not link to$/],
    ["a shop that names no vault", (outside) => (outside.site["/shop-api/catalog"] = [200, "[]"]), "live", "/shop-api/catalog", /^names no vault$/],
    ["a release whose bytes the network does not hold", (outside) => (outside.code = {}), "release", "artifact", /^the network holds no code with hash cbe2fe6fe070$/],
    ["a release GitHub attests nothing about", (outside) => (outside.attestations = null), "release", "attestation", /^GitHub holds no build provenance/],
    ["a release built from another tag", (outside) => (outside.attestations = attested({ ref: "refs/tags/v9.9.9" })), "release", "source", /names refs\/tags\/v9\.9\.9, the manifest refs\/tags\/v0\.0\.1$/],
  ];
  for (const [what, change, group, subject, detail] of cases) {
    const outside = world();
    change(outside);
    const { code, json: report, of } = await look(outside);
    assert.equal(code, 1, what);
    assert.equal(report.confirmed, false, what);
    assert.equal(of(group, subject).status, "FAIL", what);
    assert.match(of(group, subject).detail, detail, what);
  }

  // By name before the result, so that the end of a long report says what to look at.
  const two = world();
  delete two.contracts[OLD];
  two.site["/judge/"] = [404, ""];
  const done = await run(two);
  assert.match(done.text, /^Failed: CBGZ3…TGLSY, \/judge\/$/m);
  assert.equal(lastLine(done), `Result: NOT CONFIRMED. 2 of ${ALL} items failed.`);
});

test("a transaction has to be about a contract that each page citing it links to", async () => {
  const about = async (outside: World, files: Record<string, string>, id: string) => {
    const { of } = await look(outside, [], { ...FILES, ...files });
    const { status, detail } = of("transaction", id);
    return [status, detail];
  };
  const paid = "succeeded 2026-12-23 02:27:32 UTC: 10 XLM to WAI7F…ANHLQ, invoice 3 of CAI7F…DFNM5";
  const made = "succeeded 2026-12-21 03:12:01 UTC: created CAI7F…DFNM5 from 3604827f7b29";
  const vault = `[the vault](${link("contract", SHOP)})`;

  // Both went through, and under these words neither is what the page says. That much shows without reading the words:
  // the vault that was paid, and that was made, is not the one this page is about.
  const wrong = { "README.md": `[the settlement](${link("tx", PAID)}) and [the refund](${link("tx", CREATED)}) of ${vault}`, "docs/status.md": "nothing" };
  assert.deepEqual(await about(world(), wrong, PAID), ["FAIL", `${paid}; CAI7F…DFNM5 is not among the contracts README.md links to`]);
  assert.deepEqual(await about(world(), wrong, CREATED), ["FAIL", `${made}; CAI7F…DFNM5 is not among the contracts README.md links to`]);
  assert.equal((await run(world(), [], { ...FILES, ...wrong })).code, 1);

  // Each page by itself: a reader of the one does not have the other's links.
  const second = { "docs/status.md": `[paid](${link("tx", PAID)}) into ${vault}` };
  assert.deepEqual(await about(world(), second, PAID), ["FAIL", `${paid}; CAI7F…DFNM5 is not among the contracts docs/status.md links to`]);
  // A link to the vault on another network is a link to another vault.
  const elsewhere = { "docs/status.md": `${second["docs/status.md"]}, [once](${link("contract", MADE, "public")})` };
  assert.equal((await about(world(), elsewhere, PAID))[0], "FAIL");
  assert.deepEqual(await about(world(), { "docs/status.md": `${second["docs/status.md"]} and [another](${link("contract", MADE)})` }, PAID), ["PASS", paid]);

  // Nothing to compare: a page that links to no contract, and a transaction that names none.
  assert.deepEqual(await about(world(), { "docs/status.md": `[paid](${link("tx", PAID)})` }, PAID), ["PASS", paid]);
  const trusted = hashedTrust();
  const outside = world();
  outside.rpc[trusted.hash] = { envelope: trusted.envelope, closed: "2026-12-23T10:40:03Z", successful: true };
  assert.deepEqual(await about(outside, { "docs/status.md": `[opened](${link("tx", trusted.hash)}) for ${vault}` }, trusted.hash), ["PASS", "succeeded 2026-12-23 10:40:03 UTC: changeTrust"]);
});

/** An account opening a trustline, which names no contract. */
function hashedTrust(): { hash: string; envelope: string } {
  const tx = made(Operation.changeTrust({ asset: new Asset("USDC", PAYER.publicKey()) }));
  return { hash: hashOf(tx), envelope: tx.toXDR() };
}

test("a redirect is never followed, and a site that has a page for any address fails its control", async () => {
  // Followed, either would pass: at the end of both stands a page with the name in its title.
  for (const to of ["/", "https://elsewhere.example/judge/"]) {
    const outside = world();
    outside.site["/judge/"] = [301, "", to];
    outside.instead["elsewhere.example"] = async () => new Response("<title>Waybill, on another host</title>");
    const { of } = await look(outside);
    assert.deepEqual([of("live", "/judge/").status, of("live", "/judge/").detail], ["FAIL", `answers HTTP 301 and leads to ${to}`]);
    const { asked } = await run(outside);
    assert.ok(!asked.some((url) => new URL(url).hostname === "elsewhere.example"));
  }

  // The front page for whatever is asked: one that is gone passes by itself, and the control says that this proves nothing.
  const outside = world();
  outside.instead[SITE_HOST] = async (url) => {
    const [status, text] = outside.site[url.pathname] ?? outside.site["/"]!;
    return new Response(text, { status });
  };
  const files = { ...FILES, "README.md": `${FILES["README.md"]}[Gone](${SITE}/no-such-page/)\n` };
  const { code, json: report, of } = await look(outside, [], files);
  assert.equal(of("live", "/no-such-page/").status, "PASS");
  assert.deepEqual(of("control", NO_PAGE), { group: "control", subject: NO_PAGE, status: "FAIL", detail: "answers HTTP 200 for a page nobody made: this lookup cannot say no", source: "site", cited: [] });
  assert.deepEqual([code, report.fail, report.confirmed], [1, 1, false]);
});

test("a redirect of a real server is seen as one: fetch gives its status and where it leads", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/judge/") return response.writeHead(302, { Location: "/shop/" }).end();
    const [status, text] = world().site[(request.url ?? "").split("?")[0] ?? ""] ?? [404, ""];
    response.writeHead(status, { Connection: "close" }).end(text);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const outside = world();
  // Straight to that server, by the `fetch` this machine has.
  const real = globalThis.fetch;
  outside.instead["127.0.0.1"] = (url, init) => real(url, init);
  try {
    const { json: report, of } = await look(outside, ["--site", `http://127.0.0.1:${(server.address() as AddressInfo).port}`]);
    assert.deepEqual([of("live", "/judge/").status, of("live", "/judge/").detail], ["FAIL", "answers HTTP 302 and leads to /shop/"]);
    assert.deepEqual([of("live", "/shop/").status, of("live", PROOF_PAGE).status, of("control", NO_PAGE).status, report.fail], ["PASS", "PASS", "PASS", 1]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("the shop's vault has to be the manifest's as well as the README's", async () => {
  const files = { ...FILES, "README.md": `${FILES["README.md"]}[Another vault](${link("contract", OLD)}).\n` };
  const outside = world();
  outside.site["/shop-api/catalog"] = [200, JSON.stringify({ vault: OLD })];
  const { of } = await look(outside, [], files);
  assert.equal(of("live", "/shop-api/catalog").status, "FAIL");
  assert.equal(of("live", "/shop-api/catalog").detail, "names CBGZ3…TGLSY, the manifest lists CAXVK…LHIKF as the shop's");
});

test("an order proof holds by the payment it names: that settlement, of that invoice in that vault, at that time", async () => {
  const names = (event: Loose, over: Loose = {}) => ({ ...FILES, "web/lib/proofs.json": published({ ...PROOF, merchant: { ...PROOF.merchant, event: { ...PROOF.merchant.event, ...event } }, ...over }) });
  const verdict = async (outside: World, files: Record<string, string>) => {
    const { of } = await look(outside, [], files);
    const { status, detail, source } = of("proof", PROOF.id);
    return [status, detail, source];
  };
  const tx = hashOf(SETTLED).slice(0, 12);
  const claim = `says that ${tx} paid invoice 3 of CAXVK…LHIKF at 2026-12-23 02:27:42 UTC`;
  // Older than the RPC keeps, it is Horizon that answers, and the proof still holds.
  const later = world();
  delete later.rpc[hashOf(SETTLED)];
  assert.deepEqual(await verdict(later, FILES), ["PASS", `paid by ${tx}, 2026-12-23 02:27:42 UTC: settle invoice 3 on CAXVK…LHIKF`, "Horizon"]);

  const failed = world();
  failed.rpc[hashOf(SETTLED)] = { ...failed.rpc[hashOf(SETTLED)]!, successful: false };
  assert.deepEqual(await verdict(failed, FILES), ["FAIL", `${claim}; it failed 2026-12-23 02:27:42 UTC: settle invoice 3 on CAXVK…LHIKF`, "RPC"]);
  assert.deepEqual(await verdict(world(), names({ paidAt: "2026-12-23T02:27:41Z" })), ["FAIL", `${claim.replace(":42", ":41")}; it succeeded 2026-12-23 02:27:42 UTC: settle invoice 3 on CAXVK…LHIKF`, "RPC"]);
  assert.deepEqual((await verdict(world(), names({}, { invoice: "4" })))[0], "FAIL");
  assert.deepEqual((await verdict(world(), names({}, { vault: OLD })))[0], "FAIL");
  // Found by trying: a vault whose id begins and ends as the shop's does, so that cut short the two read the same.
  const LOOKALIKE = "CAXVK5SLXJ33KVLSGENPAAAA424XUH5F67PJAQZLNXBMZSNNXEMLHIKF";
  assert.deepEqual([SHOP.slice(0, 5), SHOP.slice(-5)], [LOOKALIKE.slice(0, 5), LOOKALIKE.slice(-5)]);
  assert.deepEqual((await verdict(world(), names({}, { vault: LOOKALIKE })))[0], "FAIL");
  assert.deepEqual(await verdict(world(), names({ tx: PAID, paidAt: "2026-12-23T02:27:32Z" })), [
    "FAIL",
    "says that 44bb10d5f272 paid invoice 3 of CAXVK…LHIKF at 2026-12-23 02:27:32 UTC; it succeeded 2026-12-23 02:27:32 UTC: 10 XLM to WAI7F…ANHLQ, invoice 3 of CAI7F…DFNM5",
    "RPC",
  ]);
  assert.deepEqual(await verdict(world(), names({ tx: NOBODYS })), ["FAIL", "not found", "Horizon"]);

  // A link to a proof nobody published, and to one of the ledger alone, which names no payment.
  assert.deepEqual(await verdict(world(), { ...FILES, "web/lib/proofs.json": published() }), ["FAIL", "no published proof has this id", null]);
  assert.deepEqual(await verdict(world(), { ...FILES, "web/lib/proofs.json": published({ ...PROOF, merchant: null }) }), ["NOT CHECKED", "names no transaction to look up", null]);
});

test("a proof link is asked of the site as well: a proof that is only published here is not there for whoever follows the link", async () => {
  const verdict = async (outside: World) => {
    const { of } = await look(outside);
    const { status, detail, source } = of("live", PROOF_PAGE);
    // What the ledger says of the payment is another line, and holds throughout.
    assert.equal(of("proof", PROOF.id).status, "PASS");
    return [status, detail, source];
  };
  const page = (scripts: string) => `<title>Order proof — Waybill</title><main></main>${scripts}`;
  const own = '<script src="/_next/a.js" async=""></script><script src="/_next/b.js" async=""></script>';
  const has = ["PASS", "200, with this proof in it", "site"];

  // In the page itself, and nothing more is asked for.
  assert.deepEqual(await verdict(world()), has);
  assert.ok(!(await run(world())).asked.some((url) => url.endsWith(".js")));

  // Built before the page listed its proofs: a browser gets them from a script. Only the site's own are asked for.
  const older = world();
  older.site["/proof/"] = [200, page(`${own}<script src="https://cdn.example/c.js"></script><script src="//cdn.example/d.js"></script>`)];
  older.site["/_next/a.js"] = [200, "0"];
  older.site["/_next/b.js"] = [200, `[{"id":"${PROOF.id}"}]`];
  assert.deepEqual(await verdict(older), has);

  // Published here and linked to, and the site not built again.
  older.site["/_next/b.js"] = [200, `[{"id":"o${"2".repeat(24)}"}]`];
  assert.deepEqual(await verdict(older), ["FAIL", "200, and neither the page nor a script of it has this proof", "site"]);
  assert.equal((await run(older)).code, 1);
  // A script that does not come may be the one that has it.
  delete older.site["/_next/b.js"];
  assert.deepEqual(await verdict(older), ["NOT CHECKED", "the site gave no usable answer (HTTP 404 for a script of the page)", null]);
  const gone = world();
  gone.site["/proof/"] = [404, ""];
  assert.deepEqual(await verdict(gone), ["FAIL", "answers HTTP 404", "site"]);

  // Of a proof that is not published here either, the site is not asked: that link has failed already.
  const { asked } = await run(world(), [], { ...FILES, "web/lib/proofs.json": published() });
  assert.ok(!asked.some((url) => url.includes("?id=")));
});

test("a link that names nothing fails without asking; another network's, or another kind of link, is said to be unchecked", async () => {
  const cut = PAID.slice(0, -1);
  const text = `[a](${link("tx", cut)}) [b](${link("contract", SHOP.slice(0, -1))}) [c](${link("tx", CREATED, "public")}) [d](${link("account", "GABC")}) [e](${link("contract", SHOP)})`;
  const { code, of } = await look(world(), [], { ...FILES, "README.md": text });
  assert.equal(code, 1);
  assert.deepEqual([of("transaction", cut).status, of("transaction", cut).detail, of("transaction", cut).source], ["FAIL", "the link names no transaction", null]);
  assert.equal(of("contract", SHOP.slice(0, -1)).detail, "the link names no contract");
  assert.deepEqual([of("other", "account/GABC").status, of("other", "account/GABC").detail], ["NOT CHECKED", "only contracts and transactions are looked up"]);
  const elsewhere = (await look(world(), [], { ...FILES, "README.md": `${link("tx", PAID, "public")} ${link("contract", SHOP)}` })).of("transaction", PAID);
  assert.deepEqual([elsewhere.status, elsewhere.detail], ["NOT CHECKED", "on public, and only testnet is read here"]);
});

// --- what could not be checked --------------------------------------------------------------------

const down = async (): Promise<Response> => {
  throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) });
};
const says = (status: number, body = "") => async () => new Response(body, { status });

test("a source that gives no usable answer leaves items NOT CHECKED: never FAIL, never PASS, and an error only with --strict", async (t) => {
  /** The items each fault leaves unchecked, and what the reason has to say. Every other item still passes. */
  const ledger = ["network", "artifact", "meta", "ledger", SHOP, OLD, MADE, "control contract"];
  const cases: [string, (outside: World) => void, string[], RegExp][] = [
    // Horizon has the recent transactions as well, so without the RPC only contracts are left unread.
    ["the RPC is down", (outside) => (outside.instead[RPC_HOST] = down), ledger, /^the RPC gave no usable answer \(fetch failed\)$/],
    ["the RPC takes no more requests", (outside) => (outside.instead[RPC_HOST] = says(429)), ledger, /^the RPC gave no usable answer \(.*429\)$/],
    // The RPC's NOT_FOUND alone is no answer, for the citation and for the control alike.
    ["Horizon is down", (outside) => (outside.instead[HORIZON_HOST] = down), [CREATED, NOBODYS], /^the RPC, which keeps about seven days, does not have it; Horizon gave no usable answer \(fetch failed: ENOTFOUND\)$/],
    ["Horizon breaks", (outside) => (outside.instead[HORIZON_HOST] = says(503)), [CREATED, NOBODYS], /Horizon gave no usable answer \(HTTP 503\)$/],
    ["Horizon is another network's", (outside) => (outside.passphrase.horizon = Networks.PUBLIC), [CREATED, NOBODYS], /Horizon serves another network$/],
    [
      "something in front of Horizon says 404",
      (outside) => {
        const { since, passphrase } = outside;
        outside.instead[HORIZON_HOST] = async (url) =>
          url.pathname === "/" ? json({ network_passphrase: passphrase.horizon, history_elder_ledger: since }) : new Response("<h1>Not Found</h1>", { status: 404 });
      },
      [CREATED, NOBODYS],
      /Horizon gave no usable answer \(HTTP 404\)$/,
    ],
    ["the site turns the request away", (outside) => (outside.site["/"] = [403, "<title>Just a moment...</title>"]), ["/"], /^the site gave no usable answer \(HTTP 403\)$/],
    ["the site cannot be reached", (outside) => (outside.instead[SITE_HOST] = down), [...PAGES, PROOF_PAGE, "/api/info", "/shop-api/catalog", NO_PAGE], /^the site gave no usable answer \(fetch failed: ENOTFOUND\)$/],
    ["GitHub takes no more requests", (outside) => (outside.instead["api.github.com"] = says(403)), ["attestation", "source"], /^GitHub gave no usable answer \(GitHub answered HTTP 403\)$/],
  ];
  for (const [what, change, expected, why] of cases) {
    await t.test(what, async () => {
      const outside = world();
      change(outside);
      const { code, json: report } = await look(outside);
      const items = report.items as Item[];
      const open = items.filter(({ status }) => status === "NOT CHECKED");
      const name = ({ group, subject }: Item) => (group === "control" && StrKey.isValidContract(subject) ? "control contract" : subject);
      assert.deepEqual(open.map(name).sort(), [...expected].sort());
      assert.deepEqual(statuses(items), ["NOT CHECKED", "PASS"]);
      assert.match(open[0]?.detail ?? "", why);
      // Nobody answered, so nobody is named.
      assert.deepEqual([...new Set(open.map(({ source }) => source))], [null]);
      assert.equal(code, 0);
      assert.equal(report.confirmed, false);

      const strict = await run(outside, ["--strict"]);
      assert.equal(strict.code, 1);
      assert.match(strict.text, new RegExp(`^Result: INCOMPLETE\\. Nothing failed, but ${expected.length} of ${ALL} items could not be checked\\.$`, "m"));
      assert.match(strict.text, /^Not checked: /m);
      assert.doesNotMatch(strict.text, /CONFIRMED/);
    });
  }
});

test("a Horizon that has dropped its oldest ledgers cannot say that there is no such transaction", async () => {
  const outside = world();
  outside.since = 6_000_000;
  delete outside.horizon[CREATED];
  const { code, of } = await look(outside);
  assert.equal(code, 0);
  assert.equal(of("transaction", CREATED).status, "NOT CHECKED");
  assert.match(of("transaction", CREATED).detail, /it does not have it, and keeps nothing from before ledger 6000000/);
  assert.equal(of("control", NOBODYS).status, "NOT CHECKED");
  // What it does have, it can still say.
  assert.equal((await look({ ...world(), since: 6_000_000 })).of("transaction", CREATED).status, "PASS");
});

test("with every source out of reach nothing fails and nothing passes", async () => {
  const outside = world();
  for (const host of [RPC_HOST, HORIZON_HOST, SITE_HOST, "api.github.com"]) outside.instead[host] = down;
  const done = await run(outside);
  assert.equal(done.code, 0);
  assert.equal(lastLine(done), `Result: INCOMPLETE. Nothing failed, but ${ALL} of ${ALL} items could not be checked.`);
  assert.equal((await run(outside, ["--strict"])).code, 1);
  // Two servers of the ledger that did not say who they are are asked nothing more: two tries each, and no transaction.
  assert.equal(done.asked.filter((url) => new URL(url).hostname === RPC_HOST).length, 2);
  assert.equal(done.asked.filter((url) => new URL(url).hostname === HORIZON_HOST).length, 2);
});

test("an RPC of another network fails the network layer, and nothing it says is used", async () => {
  const outside = world();
  outside.passphrase.rpc = Networks.PUBLIC;
  const { code, of } = await look(outside);
  assert.equal(code, 1);
  assert.match(of("release", "network").detail, /^the RPC serves "Public Global Stellar Network/);
  assert.deepEqual([of("contract", SHOP).status, of("contract", SHOP).detail], ["NOT CHECKED", "the RPC serves another network"]);
  // Horizon has the payment too.
  assert.deepEqual([of("transaction", PAID).status, of("transaction", PAID).source], ["PASS", "Horizon"]);
});

test("a source that stumbles once is asked again, and one that never answers is not waited for", async () => {
  const outside = world();
  let left = 1;
  outside.instead["api.github.com"] = async () => (left-- > 0 ? new Response("", { status: 500 }) : json(attested()));
  const { code, json: report } = await look(outside, ["--strict"]);
  assert.equal(code, 0);
  assert.equal(report.confirmed, true);

  let tries = 0;
  const silent = () => new Promise<never>(() => void (tries += 1));
  assert.deepEqual(await asking({ pauseMs: 0, limitMs: 20 })("Horizon", silent), { read: false, why: "Horizon gave no usable answer (nothing in 0.02 seconds)" });
  assert.equal(tries, 2);
});

// --- what a transaction did ---------------------------------------------------------------------------

const deed = (...operations: xdr.Operation[]) => {
  const tx = made(...operations);
  return deedOf(tx.toXDR(), hashOf(tx), Networks.TESTNET);
};
const did = (...operations: xdr.Operation[]) => deed(...operations).did;

test("what a transaction did is read from its own envelope: the payee and the invoice, the vault made and its code", () => {
  assert.deepEqual(deedOf(PAID_ENVELOPE, PAID, Networks.TESTNET), { did: "10 XLM to WAI7F…ANHLQ, invoice 3 of CAI7F…DFNM5", names: [MADE] });
  // The id is worked out from the maker, the salt and the network, and is the one the ledger gave the shop's vault.
  assert.deepEqual(deedOf(CREATED_ENVELOPE, CREATED, Networks.TESTNET), { did: "created CAI7F…DFNM5 from 3604827f7b29", names: [MADE] });

  const payer = new Address(PAYER.publicKey()).toScVal();
  const pay = (to: string) => new Contract(XLM).call("transfer", payer, new Address(to).toScVal(), i128(12_500_000n));
  assert.match(did(pay(depositAddress(SHOP, 41n))), /^1\.25 XLM to WAXVK…\w{5}, invoice 41 of CAXVK…LHIKF$/);
  assert.match(did(pay(PAYER.publicKey())), /^1\.25 XLM to G\w{4}…\w{5}$/);
  assert.equal(did(new Contract(SHOP).call("settle", payer, u64(7n), i128(1n))), "settle invoice 7 on CAXVK…LHIKF");
  assert.equal(did(new Contract(SHOP).call("cancel", u64(7n))), "cancel on CAXVK…LHIKF");
  // An invoice is opened for an amount of a token, by the checkout key or by the owner.
  const asset = new Address(XLM).toScVal();
  assert.equal(did(new Contract(SHOP).call("issue_invoice", asset, i128(125_000_000n), u64(0n))), "issue_invoice for 12.5 XLM on CAXVK…LHIKF");
  assert.equal(did(new Contract(SHOP).call("create_invoice", asset, i128(20_000_000n), u64(0n))), "create_invoice for 2 XLM on CAXVK…LHIKF");
  assert.equal(did(new Contract(SHOP).call("create_invoice", new Address(OLD).toScVal(), i128(1n))), "create_invoice on CAXVK…LHIKF");
  // A token this project does not know, and calls without the arguments those two are known by.
  assert.equal(did(new Contract(OLD).call("transfer", payer, payer, i128(1n))), "transfer on CBGZ3…TGLSY");
  assert.equal(did(new Contract(SHOP).call("settle")), "settle on CAXVK…LHIKF");
  assert.equal(did(Operation.uploadContractWasm({ wasm: Buffer.from("anything") })), "uploaded code");
  const trust = Operation.changeTrust({ asset: new Asset("USDC", PAYER.publicKey()) });
  assert.equal(did(trust, trust, trust), "changeTrust, changeTrust, changeTrust");
  assert.equal(did(trust, trust, trust, trust, trust), "changeTrust, changeTrust, changeTrust and 2 more");

  // The contracts it names, whole: the one it calls, the one an address belongs to, each once, and no token everyone uses.
  assert.deepEqual(deed(pay(depositAddress(SHOP, 41n)), new Contract(SHOP).call("cancel", u64(7n)), new Contract(OLD).call("cancel", u64(7n))).names, [SHOP, OLD]);
  assert.deepEqual(deed(new Contract(OLD).call("transfer", payer, new Address(depositAddress(SHOP, 1n)).toScVal(), i128(1n))).names, [OLD, SHOP]);
  for (const nameless of [pay(PAYER.publicKey()), trust, Operation.uploadContractWasm({ wasm: Buffer.from("anything") })]) assert.deepEqual(deed(nameless).names, []);

  // A fee bump is known by its own hash and by that of the transaction inside, and did what the one inside did.
  const inside = made(pay(depositAddress(SHOP, 41n)));
  inside.sign(PAYER);
  const bump = TransactionBuilder.buildFeeBumpTransaction(PAYER, "200", inside, Networks.TESTNET);
  for (const hash of [hashOf(bump), hashOf(inside)]) assert.match(deedOf(bump.toXDR(), hash, Networks.TESTNET).did, /^1\.25 XLM to WAXVK/);
});

test("an envelope that does not hash to what was asked for is no answer, whoever gives it", async () => {
  assert.throws(() => deedOf(PAID_ENVELOPE, CREATED, Networks.TESTNET), /another transaction's/);
  // The same bytes on another network are another transaction.
  assert.throws(() => deedOf(PAID_ENVELOPE, PAID, Networks.PUBLIC), /another transaction's/);

  const outside = world();
  outside.rpc[PAID] = { ...outside.rpc[PAID]!, envelope: CREATED_ENVELOPE };
  // Horizon has the right one, so the lookup goes on to it.
  assert.deepEqual([(await look(outside)).of("transaction", PAID).source, (await look(outside)).code], ["Horizon", 0]);
  outside.horizon[PAID] = { ...outside.horizon[PAID]!, envelope: "not XDR" };
  const { code, of } = await look(outside);
  assert.equal(code, 0);
  assert.equal(of("transaction", PAID).status, "NOT CHECKED");
  assert.match(of("transaction", PAID).detail, /^the RPC gave no usable answer \(the envelope it gave is another transaction's\); Horizon gave no usable answer \(/);
});

// --- the command ----------------------------------------------------------------------------------------

test("--offline asks nobody, lists every item with who would be asked, and is no result", async () => {
  const done = await run(world(), ["--offline"]);
  assert.deepEqual(done.asked, []);
  assert.equal(done.code, 0);
  assert.match(done.text, /^  NOT CHECKED  44bb10d5f272  -        would ask the RPC; would ask Horizon  \[README\.md:3\]$/m);
  assert.match(done.text, /^  NOT CHECKED  \/judge\/ +-        would ask the site$/m);
  assert.match(done.text, new RegExp(`^${ALL} items: 0 PASS, 0 FAIL, ${ALL} NOT CHECKED\\.$`, "m"));
  assert.equal(lastLine(done), "Result: NOTHING CHECKED. With --offline this is a list of what would be.");
  assert.equal((await run(world(), ["--offline", "--strict"])).code, 1);
  // A link that names nothing needs nobody to be found out.
  const broken = await run(world(), ["--offline"], { ...FILES, "README.md": link("tx", "123") });
  assert.deepEqual([broken.code, broken.asked], [1, []]);
});

test("--site asks another deployment for the pages the README sends a reader to", async () => {
  const outside = world();
  const asked: string[] = [];
  outside.instead["staging.example"] = async (url) => {
    asked.push(`${url.pathname}${url.search}`);
    const [status, body] = outside.site[url.pathname] ?? [404, ""];
    return new Response(body, { status });
  };
  const done = await run(outside, ["--site", "https://staging.example/anything?x=1"]);
  assert.equal(done.code, 0);
  assert.deepEqual(asked.sort(), [...PAGES, PROOF_PAGE, "/api/info", "/shop-api/catalog", NO_PAGE].sort());
  assert.equal(done.asked.some((url) => new URL(url).hostname === SITE_HOST), false);
  assert.match(done.text, /^  site     https:\/\/staging\.example$/m);
});

test("wrong arguments and files that are missing or damaged end with 2, before anyone is asked", async () => {
  for (const argv of [["--nonesuch"], ["extra"], ["--site", "waybill.example"], ["--site", "ftp://waybill.example"]]) {
    const done = await run(world(), argv);
    assert.deepEqual([done.code, done.asked], [2, []], argv.join(" "));
  }
  const { "docs/status.md": _, ...missing } = FILES;
  for (const files of [missing, { ...FILES, "deployments/testnet.json": "{}" }, { ...FILES, "deployments/testnet.json": JSON.stringify({ ...MANIFEST, contracts: [MANIFEST.contracts[1]] }) }]) {
    const done = await run(world(), [], files);
    assert.deepEqual([done.code, done.asked], [2, []]);
  }
});
