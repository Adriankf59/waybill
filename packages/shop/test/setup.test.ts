// The shop's set-up, run again over a folder that is set up already.
//
// Until 24 December 2026 one read of the vault that did not come through was
// taken for "this vault is of no use": the set-up deployed another one in its
// place and wrote its id and its webhook's secret over the old ones. The
// orders in the folder were orders of the new vault from then on, whose
// invoices have the same numbers.
//
// Stellar and the reconciler service are stand-ins on this machine. The
// stand-in for Stellar answers as the test says, and makes a new vault's
// address the way the network does. No network.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Address, hash, Keypair, nativeToScVal, Networks, StrKey, xdr } from "@stellar/stellar-sdk";

import { Chain, PUBLISHED_WASM_HASH, type Receipt } from "../../sdk/src/index.ts";
import { loadShopKeys, setUpShop } from "../src/setup.ts";

const OLD_VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const WEBHOOK = "https://shop.example/shop-api/webhook";
const OLD_SECRET = "ef".repeat(32);
/** What the service says new vaults are to run. The set-up has no reason to believe it. */
const NAMED_BY_SERVICE = "66".repeat(32);

/** What a read of the ledger comes to. */
interface Ledger {
  /** The reconciler the vault names, or what became of the question. */
  vault: string | Error;
  /** Whether the ledger has the vault at all, or what became of that question. */
  there: boolean | Error;
}

const answerOf = <T>(answer: T | Error): T => {
  if (answer instanceof Error) throw answer;
  return answer;
};

/** A vault's `config`, as the contract returns it. */
function configOf(reconciler: string): xdr.ScVal {
  const entry = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
  const address = new Address(reconciler).toScVal();
  const fields = ["fee_recipient", "owner", "payout", "reconciler"].map((name) => entry(name, address));
  return xdr.ScVal.scvMap([entry("fee_bps", nativeToScVal(50, { type: "u32" })), ...fields]);
}

/** The code and the address of the contract that an operation creates. */
function createdBy(operation: xdr.Operation): { code: string; id: string } {
  const { body } = operation;
  if (body.type !== "invokeHostFunction") throw new Error(`the set-up sent ${body.type}`);
  const call = body.invokeHostFunctionOp.hostFunction;
  if (call.type !== "hostFunctionTypeCreateContractV2") throw new Error(`the set-up sent ${call.type}`);
  const { executable, contractIdPreimage } = call.createContractV2;
  if (executable.type !== "contractExecutableWasm") throw new Error("not a contract of ours");
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({ networkId: new xdr.Hash(hash(Buffer.from(Networks.TESTNET))), contractIdPreimage }),
  );
  return { code: Buffer.from(executable.wasmHash.value).toString("hex"), id: StrKey.encodeContract(Buffer.from(hash(preimage.toXDR()))) };
}

/** A folder that is set up, the two it was set up with, and a way to run the set-up over it. */
async function setUp(t: TestContext) {
  const [owner, payout, invoicer, reconciler, other] = Array.from({ length: 5 }, () => Keypair.random()) as [Keypair, Keypair, Keypair, Keypair, Keypair];
  const ledger: Ledger = { vault: reconciler.publicKey(), there: true };
  const deployed: { code: string; id: string }[] = [];
  const chain = Object.assign(new Chain("https://rpc.invalid"), {
    fund: async () => assert.fail("the accounts are there"),
    trustline: async () => ({ balance: 0n, limit: 1n }),
    read: async (id: string, method: string) => {
      if (method === "invoicer") return new Address(invoicer.publicKey()).toScVal();
      assert.equal(method, "config");
      return configOf(id === OLD_VAULT ? answerOf(ledger.vault) : reconciler.publicKey());
    },
    submit: async (_source: Keypair, operation: xdr.Operation): Promise<Receipt> => {
      const created = createdBy(operation);
      deployed.push(created);
      return { hash: "11".repeat(32), ledger: 2, returnValue: new Address(created.id).toScVal() };
    },
    server: {
      getLedgerEntries: async () => {
        const instance = { type: "scvContractInstance", instance: { executable: { type: "contractExecutableWasm", wasmHash: { value: Buffer.alloc(32) } } } };
        return { latestLedger: 1, entries: answerOf(ledger.there) ? [{ val: { type: "contractData", contractData: { val: instance } } }] : [] };
      },
    },
  }) as unknown as Chain;

  const service = createServer((request, response) => {
    request.resume();
    const answer = (body: object) => response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    if (request.url === "/api/info") return answer({ reconciler: reconciler.publicKey(), feeRecipient: reconciler.publicKey(), feeBps: 50, wasmHash: NAMED_BY_SERVICE });
    if (request.url === "/api/vaults") return answer({ watched: true });
    if (request.method === "PUT") return answer({ set: true, secret: "cd".repeat(32) });
    if (request.method === "POST") return answer({ nonce: "once" });
    // Of the old vault the webhook is set. Of a new one it is not yet.
    return answer(request.url?.includes(OLD_VAULT) ? { set: true, host: "shop.example" } : { set: false, host: null });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));

  const dir = mkdtempSync(join(tmpdir(), "waybill-setup-"));
  t.after(async () => {
    await new Promise<void>((resolve) => {
      service.close(() => resolve());
      service.closeAllConnections();
    });
    rmSync(dir, { recursive: true, force: true });
  });
  const keep = (name: string, what: object) => writeFileSync(join(dir, name), `${JSON.stringify(what, null, 2)}\n`);
  keep("shop.json", { vault: OLD_VAULT, invoicerSecret: invoicer.secret(), webhookSecret: OLD_SECRET, webhookUrl: WEBHOOK });
  keep("shop-owner.json", { ownerSecret: owner.secret(), payoutSecret: payout.secret() });

  const logs: string[] = [];
  return {
    dir,
    ledger,
    deployed,
    logs,
    other: other.publicKey(),
    run: (wasmHash?: string) =>
      setUpShop({ stateDir: dir, chain, serviceUrl: `http://127.0.0.1:${(service.address() as AddressInfo).port}`, webhookUrl: WEBHOOK, wasmHash, log: (line) => logs.push(line) }),
    /** Everything in the folder, as text, with when it was written. */
    files: () =>
      Object.fromEntries(
        readdirSync(dir)
          .sort()
          .filter((name) => statSync(join(dir, name)).isFile())
          .map((name) => [name, [readFileSync(join(dir, name), "utf8"), statSync(join(dir, name)).mtimeMs]]),
      ),
  };
}

test("S01 a read of the vault that does not come through replaces nothing, whether or not the ledger says that it is there", async (t) => {
  const shop = await setUp(t);
  const before = shop.files();
  for (const [vault, there] of [
    [new TypeError("fetch failed"), true],
    [new Error("HostError: Error(Budget, ExceededLimit)\nEvent log (newest first):"), true],
    [new TypeError("fetch failed"), new TypeError("fetch failed")],
  ] as const) {
    Object.assign(shop.ledger, { vault, there });
    await assert.rejects(shop.run(), (error: Error) => {
      assert.match(error.message, new RegExp(`^The shop's vault ${OLD_VAULT} could not be read: ${vault.message.split("\n")[0]?.replace(/[()]/g, "\\$&")}\\. Nothing was changed; try again\\.$`));
      return true;
    });
  }
  assert.deepEqual([shop.files(), shop.deployed], [before, []]);
});

test("S01 run again over a shop that is in order, the set-up changes nothing and leaves no copy of the owner's keys", async (t) => {
  const shop = await setUp(t);
  const before = shop.files();
  assert.deepEqual(await shop.run(), loadShopKeys(shop.dir));
  assert.deepEqual([shop.files(), shop.deployed, shop.logs], [before, [], []]);
});

for (const [name, change, why] of [
  ["is not on the network", { vault: new Error("HostError: Error(Storage, MissingValue)"), there: false }, "is not on the network any more, as after a reset of testnet"],
  ["names another reconciler", { vault: "other", there: true }, "names another reconciler than this service"],
] as const) {
  test(`S02 a vault that ${name} is replaced in a folder without orders`, async (t) => {
    const shop = await setUp(t);
    Object.assign(shop.ledger, { ...change, ...(change.vault === "other" ? { vault: shop.other } : {}) });
    const keys = await shop.run();
    assert.equal(shop.deployed.length, 1);
    assert.deepEqual([keys.vault, keys.webhookSecret], [shop.deployed[0]?.id, "cd".repeat(32)]);
    assert.deepEqual(loadShopKeys(shop.dir), keys);
    assert.ok(shop.logs[0]?.includes(why), shop.logs[0]);
    // The files hold keys: the owner's leaves no second copy, for whoever moves it off this machine.
    assert.deepEqual(readdirSync(shop.dir).filter((file) => file.startsWith("shop-owner")), ["shop-owner.json"]);
  });

  test(`S02 a vault that ${name} is not replaced under the orders that were made in it`, async (t) => {
    // The books, a backup of them, or the shipped orders the shop put away: any of these is a shop's past.
    for (const books of ["shop-orders.json", "shop-inbox.json", "shop-orders.json.bak", "shop-shipped"]) {
      const shop = await setUp(t);
      if (books === "shop-shipped") mkdirSync(join(shop.dir, books));
      else writeFileSync(join(shop.dir, books), "[]\n");
      const before = shop.files();
      Object.assign(shop.ledger, { ...change, ...(change.vault === "other" ? { vault: shop.other } : {}) });
      await assert.rejects(shop.run(), (error: Error) => {
        assert.ok(error.message.includes(why) && error.message.includes(`${shop.dir} holds orders made in it. Nothing was changed.`), error.message);
        assert.equal(error.message.includes("\n"), false, "`npm run dev` shows the first line");
        return true;
      });
      assert.deepEqual([shop.files(), shop.deployed, existsSync(join(shop.dir, books))], [before, [], true], books);
    }
  });
}

test("S03 a new vault runs the released build and not what the service names, unless the set-up is told which", async (t) => {
  const local = "77".repeat(32);
  for (const [given, code] of [[undefined, PUBLISHED_WASM_HASH], [local, local]] as const) {
    const shop = await setUp(t);
    Object.assign(shop.ledger, { vault: shop.other });
    await shop.run(given);
    assert.deepEqual(shop.deployed.map((one) => one.code), [code]);
  }
});

// `npm run dev` cannot be run in a test: it needs testnet. So this reads it.
test("S04 everything `npm run dev` starts listens on this machine only, unless WAYBILL_HOST says otherwise", () => {
  const source = readFileSync("scripts/dev.ts", "utf8").replaceAll("\r\n", "\n");
  // An empty address means every one of the machine's to a server, so empty is no answer.
  assert.match(source, /^const HOST = process\.env\.WAYBILL_HOST \|\| "127\.0\.0\.1";$/m);
  /** The options a call is given, up to the line that closes it. */
  const given = (call: string) => new RegExp(`\\b${call}\\(([^]*?)\\n *\\}\\);`).exec(source)?.[1] ?? "";
  for (const call of ["startService", "startShop"]) assert.match(given(call), /^\s+host: HOST,$/m, call);
  // Next.js listens everywhere when it is not told: until 24 December 2026 the whole Wi-Fi could open it.
  assert.match(source, /spawn\(process\.execPath, \[nextBin, "dev", [^\]]*"--hostname", HOST\]/);
  assert.equal(source.match(/\bspawn\(|\bstart(?:Service|Shop)\(/g)?.length, 3, "and it starts nothing else");
  // Its page is opened as `localhost`, and by the number Next.js prints. The shop takes orders from both.
  assert.match(given("startShop"), /^\s+site: SITE,$/m);
  assert.match(given("startShop"), /^\s+origins: \[`http:\/\/127\.0\.0\.1:\$\{WEB_PORT\}`, `http:\/\/localhost:\$\{WEB_PORT\}`\],$/m);
  // There is one visitor then, who may press the outage button as often as all visitors of a public shop together.
  assert.match(given("startShop"), /^\s+local: HOST === "127\.0\.0\.1",$/m);
  // Its service has uploaded the local build when there is one, and the shop's new vault is to run that.
  assert.match(given("setUpShop"), /^\s+wasmHash: info\.wasmHash,$/m);
});
