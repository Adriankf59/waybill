// Which vaults the service takes on, and what it signs and pays for once it
// has. The real service, asked over HTTP, with the real `Chain` and `Vault`: no
// network, only a stand-in for the RPC that keeps a few vaults and says what
// testnet's would. The clock is moved by hand.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers";
import {
  Account,
  Address,
  Asset,
  hash,
  Keypair,
  nativeToScVal,
  Networks,
  rpc,
  scValToNative,
  SorobanDataBuilder,
  StrKey,
  type Transaction,
  xdr,
} from "@stellar/stellar-sdk";

import { Chain, comparePositions, isFeeBump, parseEventId, PUBLISHED_WASM_HASH, webhookProof, type Position, type Signable } from "../../sdk/src/index.ts";
import { startService } from "../src/service.ts";

const XLM = Asset.native().contractId(Networks.TESTNET);
/** The builds of `deployments/testnet.json` that no release was made of. Vaults of this project run them to this day. */
const OLD_BUILDS = [
  "2f528de74b0204e5668ec0af88e4ccbe3c370a6fc78f2e905e3060c5bb1ad3a0",
  "9d7854249f1ce79b866dc86bfcb827ad5c23d4818e87431b42452f1628120dc7",
  "d4ae5d2e547276a246a71e31adfda27d0e1e6f9dc2e893f184557da48affc947",
];
/** Ids of vaults that are on no network. */
const id = (n: number) => StrKey.encodeContract(hash(Buffer.from(`vault ${n}`)));
const PAYER = Keypair.random().publicKey();
const STRANGER = Keypair.random().publicKey();
const [SECOND, MINUTE, HOUR, DAY] = [1000, 60_000, 3_600_000, 86_400_000];
const xlm = (amount: number) => BigInt(Math.round(amount * 1e7));

const symbol = (name: string) => xdr.ScVal.scvSymbol(name);
const address = (one: string) => new Address(one).toScVal();
const callTo = (contract: string, functionName: string, ...args: xdr.ScVal[]) =>
  xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
    new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName, args }),
  );

interface FakeVault {
  /** Hash of the code it runs. Null for a token of the network's own. */
  runs: string | null;
  owner: Keypair;
  /** Who may open invoices besides the owner. */
  invoicer: string | null;
  reconciler: string;
  feeRecipient: string;
  feeBps: number;
  /** How many invoices it has. Each was opened in ledger 1000, asks for 100 units of `asset` and does not expire. */
  invoices: number;
  asset: string;
  payments: { ledger: number; invoice: bigint; amount: bigint }[];
  received: Map<bigint, bigint>;
  cancelled: Set<bigint>;
  cursor: Position | null;
  /** What the network asks for a settlement here, in stroops. */
  price: bigint;
  /** What the token asks for besides, in the name of whoever settles. */
  below: xdr.SorobanAuthorizedFunction[];
  /** Invoices whose settlement passes every simulation and fails in its ledger. */
  fails: Set<bigint>;
}

/** Testnet, as far as the service asks it. */
function testnet(key: Keypair) {
  const net = {
    vaults: new Map<string, FakeVault>(),
    /** Every question about a contract: its id and the function, or what was asked of the ledger. */
    asked: [] as string[],
    /** When the price of a settlement was asked for, by vault. */
    priced: new Map<string, number[]>(),
    /** Every settlement that was signed and sent, and when. */
    sent: [] as { vault: string; invoice: bigint; at: number; covers: number }[],
    /** By account: the weight of its own key, and what a low, a medium and a high operation take. Any other is as it was made. */
    thresholds: new Map<string, number[]>(),
    /** Runs before each answer. A test holds one back with it. */
    meanwhile: async () => {},
    /** Questions that have no answer yet. */
    open: 0,
  };
  const TIP = 1100;
  const add = (vaultId: string, changes: Partial<FakeVault> = {}): FakeVault => {
    const vault: FakeVault = {
      ...{ runs: PUBLISHED_WASM_HASH, owner: Keypair.random(), invoicer: null, reconciler: key.publicKey(), feeRecipient: key.publicKey(), feeBps: 50 },
      ...{ invoices: 0, asset: XLM, payments: [], received: new Map(), cancelled: new Set(), cursor: null },
      ...{ price: xlm(0.02), below: [], fails: new Set() },
      ...changes,
    };
    net.vaults.set(vaultId, vault);
    return vault;
  };
  const statusOf = (vault: FakeVault, invoice: bigint) => {
    const received = vault.received.get(invoice) ?? 0n;
    return received >= 100n ? "Paid" : vault.cancelled.has(invoice) ? "Cancelled" : received > 0n ? "Partial" : "Open";
  };
  const callOf = (tx: Transaction) => {
    const [operation] = tx.operations;
    assert.ok(operation?.type === "invokeHostFunction" && operation.func.type === "hostFunctionTypeInvokeContract");
    const call = operation.func.value;
    const vaultId = Address.fromScAddress(call.contractAddress).toString();
    return { call, vaultId, method: String(call.functionName), args: call.args.map((arg): unknown => scValToNative(arg)), entries: operation.auth ?? [] };
  };
  const answers: Record<string, (vault: FakeVault, args: unknown[]) => xdr.ScVal> = {
    config: ({ owner, reconciler, feeRecipient, feeBps }) =>
      nativeToScVal({ owner: owner.publicKey(), payout: owner.publicKey(), reconciler, fee_recipient: feeRecipient, fee_bps: feeBps }),
    cursor: ({ cursor }) => nativeToScVal(cursor, cursor === null ? {} : { type: { event: ["symbol", "u32"], toid: ["symbol", "u64"] } }),
    next_invoice_id: ({ invoices }) => nativeToScVal(BigInt(invoices + 1), { type: "u64" }),
    invoicer: ({ invoicer }) => (invoicer === null ? nativeToScVal(null) : address(invoicer)),
    get_invoice: (vault, [invoice]) => {
      const received = vault.received.get(invoice as bigint) ?? 0n;
      const paidOut = received >= 100n ? received : 0n;
      return nativeToScVal({ asset: vault.asset, amount: 100n, received, refunded: 0n, paid_out: paidOut, expires_at: 0n, meta_hash: Buffer.alloc(32, 7), status: [statusOf(vault, invoice as bigint)] });
    },
  };
  const simulate = (tx: Transaction) => {
    const { call, vaultId, method, args, entries } = callOf(tx);
    net.asked.push(`${vaultId} ${method}`);
    const vault = net.vaults.get(vaultId);
    const base = { id: "1", latestLedger: TIP, events: [] };
    if (vault === undefined) return rpc.parseRawSimulation({ ...base, error: "HostError: Error(Storage, MissingValue)" });
    let auth = entries;
    let value = answers[method]?.(vault, args);
    if (method === "settle") {
      net.priced.set(vaultId, [...(net.priced.get(vaultId) ?? []), Date.now()]);
      // Held to the entries it came with, as the RPC does it. With none, everything asked for is written down.
      if (entries.length > 0 && vault.below.length > 0) return rpc.parseRawSimulation({ ...base, error: "HostError: Error(Auth, InvalidAction)" });
      const invocation = (one: xdr.SorobanAuthorizedFunction, subInvocations: xdr.SorobanAuthorizedInvocation[]) => new xdr.SorobanAuthorizedInvocation({ function: one, subInvocations });
      const rootInvocation = invocation(xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), vault.below.map((one) => invocation(one, [])));
      if (entries.length === 0) auth = [new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation })];
      value = nativeToScVal(["Partial"]);
    }
    assert.ok(value !== undefined, `the stand-in was asked for ${method}`);
    const fee = method === "settle" ? vault.price : 100n;
    return rpc.parseRawSimulation({
      ...base,
      minResourceFee: fee.toString(),
      transactionData: new SorobanDataBuilder().setResourceFee(fee).build().toXDR("base64"),
      results: [{ auth: auth.map((entry) => entry.toXDR("base64")), xdr: value.toXDR("base64") }],
    });
  };
  const outcomes = new Map<string, { status: "SUCCESS" | "FAILED"; ledger: number; returnValue?: xdr.ScVal }>();
  const send = (sent: Signable) => {
    const tx = isFeeBump(sent) ? sent.innerTransaction : sent;
    assert.ok(key.verify(sent.hash(), (sent.signatures[0] as xdr.DecoratedSignature).signature.value), "signed by the reconciler");
    const { vaultId, method, args, entries } = callOf(tx);
    assert.equal(method, "settle");
    const vault = net.vaults.get(vaultId) as FakeVault;
    const [reported, invoice, amount] = args as [Position, bigint, bigint];
    net.sent.push({ vault: vaultId, invoice, at: Date.now(), covers: entries.reduce((sum, entry) => sum + 1 + entry.rootInvocation.subInvocations.length, 0) });
    const txHash = Buffer.from(sent.hash()).toString("hex");
    if (vault.fails.has(invoice)) outcomes.set(txHash, { status: "FAILED", ledger: TIP + 1 });
    else {
      assert.ok(vault.cursor === null || comparePositions(reported, vault.cursor) > 0, "no payment twice, and none passed over");
      vault.cursor = reported;
      vault.received.set(invoice, (vault.received.get(invoice) ?? 0n) + amount);
      outcomes.set(txHash, { status: "SUCCESS", ledger: TIP + 1, returnValue: nativeToScVal([statusOf(vault, invoice)]) });
    }
    return { status: "PENDING", hash: txHash };
  };
  const event = (contract: string, ledger: number, index: number, topic: xdr.ScVal[], value: xdr.ScVal) => ({
    ...{ id: `${BigInt(ledger) << 32n}-${index}`, ledger, ledgerClosedAt: "2026-12-24T00:00:00Z", txHash: "ab".repeat(32) },
    ...{ contractId: { contractId: () => contract }, topic, value },
  });
  const eventsOf = (filter: { contractIds?: string[]; topics?: string[][] } | undefined) => {
    const [emitter] = filter?.contractIds ?? [];
    if (emitter !== undefined) {
      const count = net.vaults.get(emitter)?.invoices ?? 0;
      return Array.from({ length: count }, (_, n) => event(emitter, 1000, n, [symbol("invoice_created"), nativeToScVal(BigInt(n + 1), { type: "u64" })], nativeToScVal(null)));
    }
    const to = Address.fromScVal(xdr.ScVal.fromXDR(filter?.topics?.[0]?.[2] as string, "base64")).toString();
    const topic = [symbol("transfer"), address(PAYER), address(to), nativeToScVal("native")];
    const paying = (amount: bigint, invoice: bigint) =>
      nativeToScVal({ amount, to_muxed_id: invoice }, { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } });
    const token = net.vaults.get(to)?.asset ?? XLM;
    return (net.vaults.get(to)?.payments ?? []).map(({ ledger, invoice, amount }, n) => event(token, ledger, n, topic, paying(amount, invoice)));
  };
  const instance = (contract: xdr.ScAddress, runs: string | null) => {
    const { contractExecutableWasm, contractExecutableStellarAsset } = xdr.ContractExecutable;
    const executable = runs === null ? contractExecutableStellarAsset() : contractExecutableWasm(Buffer.from(runs, "hex"));
    const val = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage: null }));
    const where = { ext: xdr.ExtensionPoint.v0(), contract, key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent };
    return xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ...where, val }));
  };

  const chain = new Chain("https://rpc.invalid");
  const slowly =
    <Args extends unknown[], T>(answer: (...args: Args) => T) =>
    async (...args: Args): Promise<T> => {
      net.open++;
      try {
        // An answer takes a while. Without that the workers would leave no time for anything else here.
        await new Promise((resolve) => setImmediate(resolve));
        await net.meanwhile();
        return answer(...args);
      } finally {
        net.open--;
      }
    };
  Object.assign(chain, { trustline: async () => ({ balance: 0n, limit: 1n }) });
  Object.assign(chain.server, {
    getAccount: slowly((account: string) => new Account(account, "41")),
    getLatestLedger: slowly(() => ({ sequence: TIP, closeTime: "1800000000" })),
    getHealth: slowly(() => ({ oldestLedger: 1, latestLedger: TIP })),
    getEvents: slowly((ask: { filters: { contractIds?: string[]; topics?: string[][] }[]; startLedger?: number; endLedger?: number; cursor?: string; limit: number }) => {
      const after = ask.cursor === undefined ? null : parseEventId(ask.cursor);
      const events = eventsOf(ask.filters[0])
        .filter((one) => one.ledger < (ask.endLedger ?? Infinity))
        .filter((one) => (after === null ? one.ledger >= (ask.startLedger ?? 0) : comparePositions(parseEventId(one.id), after) > 0))
        .slice(0, ask.limit);
      return { events, latestLedger: TIP, cursor: events.length === ask.limit ? events.at(-1)?.id : "end" };
    }),
    getLedgerEntries: slowly((asked: xdr.LedgerKey) => {
      if (asked.type === "account") {
        const account = Address.fromScAddress(xdr.ScAddress.scAddressTypeAccount(asked.account.accountId)).toString();
        const thresholds = { value: Buffer.from(net.thresholds.get(account) ?? [1, 0, 0, 0]) };
        return { latestLedger: TIP, entries: [{ key: asked, val: { type: "account", account: { thresholds } } }] };
      }
      assert.equal(asked.type, "contractData");
      const { contract } = (asked as Extract<xdr.LedgerKey, { type: "contractData" }>).contractData;
      const vaultId = Address.fromScAddress(contract).toString();
      net.asked.push(`${vaultId} code`);
      const vault = net.vaults.get(vaultId);
      return { latestLedger: TIP, entries: vault === undefined ? [] : [{ key: asked, val: instance(contract, vault.runs) }] };
    }),
    simulateTransaction: slowly(simulate),
    sendTransaction: slowly(send),
    getTransaction: slowly((txHash: string) => outcomes.get(txHash) ?? { status: "NOT_FOUND" }),
  });
  return { net, chain, add };
}

/** Settings for one test, and as they were before after it. */
function withEnv(t: TestContext, settings: Record<string, string>) {
  for (const [name, value] of Object.entries(settings)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
}

type Started = Awaited<ReturnType<typeof startService>>;

/** The service on a state folder of its own, which it finds with `state` in it. */
async function running(t: TestContext, world: ReturnType<typeof testnet>, key: Keypair, state: object = {}, options: { wasmPath?: string; host?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "waybill-service-"));
  const stateFile = join(dir, "service.json");
  writeFileSync(stateFile, JSON.stringify({ secret: key.secret(), vaults: [], webhooks: {}, ...state }));

  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  // Every wait ends almost at once: what the service has to wait for is the clock above.
  t.mock.method(globalThis, "setTimeout", ((run: () => void) => (wait(run, 1) as unknown as NodeJS.Timeout).unref()) as unknown as typeof setTimeout);

  const lines: string[] = [];
  const start = () => startService({ port: 0, stateDir: dir, trustProxy: true, chain: world.chain, log: (line) => lines.push(line), ...options });
  let service: Started = await start();
  t.after(async () => {
    await service.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (method: string, path: string, body?: unknown, client = "203.0.113.9") => {
    const { port } = service.server.address() as AddressInfo;
    const headers = { "Content-Type": "application/json", "X-Real-IP": client, Connection: "close" };
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  /** Until nothing is asked of the network any more: the clock stands still while a pass is under way, on a slow machine too. */
  const quiet = async () => {
    do await new Promise((resolve) => wait(resolve, 1));
    while (world.net.open > 0);
  };
  return {
    lines,
    stateFile,
    call,
    /** Asks the service to watch a vault. */
    register: (vaultId: unknown, client?: string) => call("POST", "/api/vaults", { id: vaultId }, client),
    status: async (vaultId: string) => (await call("GET", `/api/vaults/${vaultId}`)).body as unknown as Status,
    listed: () => service.info().vaults,
    /** The address and the port it listens on. */
    at: () => service.server.address() as AddressInfo,
    /** Asks for a one-time value, signs a webhook request with it as `by`, and sends that so many times at the same moment. */
    setWebhook: async (vaultId: string, by: Keypair, times = 1) => {
      const { nonce } = (await call("POST", `/api/vaults/${vaultId}/webhook/challenge`)).body as { nonce: string };
      const request = { vaultId, url: "https://shop.example/hook", nonce };
      const proof = webhookProof(by.publicKey(), Networks.TESTNET, request);
      proof.sign(by);
      // Until all of them have asked the network who the owner is, none gets an answer.
      let answer = () => {};
      const held = new Promise<void>((resolve) => (answer = resolve));
      world.net.meanwhile = () => held;
      const answers = Array.from({ length: times }, () => call("PUT", `/api/vaults/${vaultId}/webhook`, { url: request.url, nonce, proof: proof.toXDR() }));
      while (world.net.open < times) await new Promise((resolve) => wait(resolve, 1));
      world.net.meanwhile = async () => {};
      answer();
      return Promise.all(answers);
    },
    disk: () => JSON.parse(readFileSync(stateFile, "utf8")) as { vaults: string[]; unusedSince?: Record<string, number>; webhooks: Record<string, unknown> },
    restart: async () => {
      await service.stop();
      service = await start();
    },
    later: async (ms: number) => {
      clock += ms;
      await quiet();
    },
    /** Moves the clock on, a second at a time, until `done` or for too long. Says how many it took. */
    until: async (what: string, done: () => boolean | Promise<boolean>, most = 4000): Promise<number> => {
      for (let n = 0; n < most; n++) {
        if (await done()) return n;
        clock += SECOND;
        await quiet();
      }
      assert.fail(`never came: ${what}\n${lines.join("\n")}`);
    },
  };
}
interface Status {
  watched: boolean;
  lastPassAt: number | null;
  lastError: string | null;
  waiting: object | null;
  putOff: { invoice: string; transfer: string; by: string; until: string } | null;
}

/* ------------------------------------------------------- which vaults it takes */

test("a vault is taken on when it runs the published build on this service's terms, and nothing else is", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  const service = await running(t, world, key);
  const refused: [Partial<FakeVault> | null, number, RegExp][] = [
    [null, 404, /^No vault found at that id$/],
    ...OLD_BUILDS.map((runs): [Partial<FakeVault>, number, RegExp] => [{ runs }, 409, new RegExp(`runs code this service does not know \\(${runs}\\).* run ${PUBLISHED_WASM_HASH}$`)]),
    [{ runs: "ab".repeat(32) }, 409, /runs code this service does not know/],
    [{ runs: null }, 409, /runs code this service does not know \(contractExecutableStellarAsset\)/],
    [{ reconciler: STRANGER }, 409, new RegExp(`names another reconciler \\(${STRANGER}\\)`)],
    [{ feeRecipient: STRANGER }, 409, new RegExp(`pays a fee of 50 basis points to ${STRANGER}\\. This service works for 50, paid to ${key.publicKey()}`)],
    [{ feeBps: 0 }, 409, /pays a fee of 0 basis points/],
    [{ feeBps: 300 }, 409, /pays a fee of 300 basis points/],
  ];
  for (const [n, [changes, status, says]] of refused.entries()) {
    if (changes !== null) world.add(id(n), changes);
    const answer = await service.register(id(n));
    assert.deepEqual([answer.status, service.listed()], [status, 0]);
    assert.match(String(answer.body.error), says);
    // What a contract with other code says of itself is not even asked.
    if (changes === null || changes.runs !== undefined) assert.deepEqual(world.net.asked.filter((one) => one.startsWith(id(n))), [`${id(n)} code`]);
  }
  for (const nonsense of [undefined, null, 7, "C", XLM.toLowerCase()]) assert.equal((await service.register(nonsense, "203.0.113.10")).status, 400);
  assert.equal((await service.call("POST", "/api/vaults", null, "203.0.113.10")).status, 400);

  // None of the refusals counts against what the same client may add in a day.
  world.add(id(100));
  assert.deepEqual(await service.register(id(100)), { status: 200, body: { watched: true } });
  assert.deepEqual([service.listed(), service.disk().vaults], [1, [id(100)]]);
  assert.equal((await service.status(id(100))).watched, true);
});

test("a service that was started with a local build takes on vaults that run it, and the published ones", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  const dir = mkdtempSync(join(tmpdir(), "waybill-build-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wasmPath = join(dir, "invoice_vault.wasm");
  const wasm = Buffer.from("a build of this machine's");
  writeFileSync(wasmPath, wasm);
  const local = Buffer.from(hash(wasm)).toString("hex");
  // What storing the code asks the network for: a price, a faucet account, an upload, and how long an entry can be paid for.
  const { getLedgerEntries } = world.chain.server;
  const settings = "AAAACAAAAAoAL3YAAAAC0AAB2IAAAAAAAAAEvwAAAAAAAAl+AAAD6AAAAB4AAABAAAehIAAAAAc=";
  Object.assign(world.chain, { price: async () => 100n, fund: async () => {}, submit: async () => ({ hash: "ab".repeat(32), ledger: 1, returnValue: undefined }) });
  Object.assign(world.chain.server, {
    getLedgerEntries: async (asked: xdr.LedgerKey) => {
      if (asked.type === "contractCode") return { latestLedger: 1, entries: [{ key: asked, liveUntilLedgerSeq: 3_000_000 }] };
      if (asked.type === "configSetting") return { latestLedger: 1, entries: [{ key: asked, val: xdr.LedgerEntryData.fromXDR(settings, "base64") }] };
      return getLedgerEntries(asked);
    },
  });
  const service = await running(t, world, key, {}, { wasmPath });
  assert.equal((await service.call("GET", "/api/info")).body.wasmHash, local);
  world.add(id(1), { runs: local });
  world.add(id(2));
  world.add(id(3), { runs: OLD_BUILDS[0] });
  assert.deepEqual([(await service.register(id(1))).status, (await service.register(id(2))).status], [200, 200]);
  const other = await service.register(id(3));
  assert.equal(other.status, 409);
  assert.ok(String(other.body.error).endsWith(`run ${PUBLISHED_WASM_HASH} or ${local}`));
});

// The live service's list on 24 Dec 2026: four vaults, one of them on a build
// that no new vault may run, and a file that says nothing of when they came.
test("a vault that was watched before there were such conditions stays watched, whatever it runs and however long it is unused", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  const [SHOP, LEGACY] = ["CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5", "CA5VSIYZNF72MA5UP5YGMO3GHGYVXGWZWZPVLYAB4MSJALCFB4NW6YLQ"];
  const [NINE, FOUR] = [id(9), id(4)];
  world.add(SHOP, { invoices: 3 });
  world.add(LEGACY, { runs: OLD_BUILDS[0], invoices: 1, payments: [{ ledger: 1050, invoice: 1n, amount: 100n }] });
  world.add(NINE, { runs: OLD_BUILDS[1], feeBps: 0, feeRecipient: STRANGER });
  world.add(FOUR, { runs: OLD_BUILDS[2] });
  const watched = [SHOP, LEGACY, NINE, FOUR];
  const hook = { url: "https://shop.example/hook", secret: "ab".repeat(32), after: `${1090n << 32n}-0` };
  // More of them than new ones are let in up to.
  withEnv(t, { WAYBILL_MAX_VAULTS: "3" });
  const service = await running(t, world, key, { vaults: watched, webhooks: { [SHOP]: hook, [LEGACY]: hook } });
  assert.equal(service.lines.filter((line) => /holds 4 vaults, more than WAYBILL_MAX_VAULTS \(3\)\. All of them stay watched/.test(line)).length, 1);

  await service.until("the payment to the old build", () => world.net.sent.length === 1);
  /** A pass over it has just got to its end. */
  const served = async (one: string) => {
    const status = await service.status(one);
    return status.watched && status.lastPassAt !== null && Date.now() - status.lastPassAt < MINUTE;
  };
  for (let n = 0; n < 3; n++) {
    await service.later(DAY);
    await service.until("another pass over each", async () => (await Promise.all(watched.map(served))).every(Boolean));
  }
  await service.restart();
  assert.equal(service.listed(), 4);
  // What stands on the disk is still what the version before this one reads: a list of ids, and the webhooks by id.
  await service.call("POST", `/api/vaults/${FOUR}/webhook/challenge`);
  assert.deepEqual([service.disk().vaults, Object.keys(service.disk().webhooks)], [watched, [SHOP, LEGACY]]);
  assert.equal((await service.register(id(1))).status, 503);
});

/* --------------------------------------------------- how many, and for how long */

// Found on 2026-12-24 (INF-04): one address filled the list of 200 in ten
// minutes, and sixty days later it was as full.
test("one client cannot fill the list, and vaults that nobody uses do not keep their places", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  withEnv(t, { WAYBILL_MAX_VAULTS: "25" });
  const service = await running(t, world, key);
  const answers: number[] = [];
  for (let n = 0; n < 60; n++) {
    world.add(id(n));
    answers.push((await service.register(id(n))).status);
    await service.later(3 * SECOND);
  }
  assert.deepEqual([answers.filter((one) => one === 200).length, answers.filter((one) => one === 429).length, service.listed()], [10, 50, 10]);
  assert.match(String((await service.register(id(59))).body.error), /takes on 10 new vaults a day from one address/);

  // Merchants elsewhere have room, and keep their places: one opens an invoice. The two others are still building their
  // shops, and their first orders can come on any day: one has named a checkout key, the other has set a webhook.
  const merchant = world.add(id(100));
  const integrator = world.add(id(101));
  world.add(id(102), { invoicer: STRANGER });
  const kept = [id(100), id(101), id(102)];
  for (const one of kept) assert.equal((await service.register(one, "198.51.100.7")).status, 200);
  merchant.invoices = 1;
  const { nonce } = (await service.call("POST", `/api/vaults/${id(101)}/webhook/challenge`, undefined, "198.51.100.7")).body as { nonce: string };
  const request = { vaultId: id(101), url: "https://shop.example/hook", nonce };
  const proof = webhookProof(integrator.owner.publicKey(), Networks.TESTNET, request);
  proof.sign(integrator.owner);
  const set = await service.call("PUT", `/api/vaults/${id(101)}/webhook`, { url: request.url, nonce, proof: proof.toXDR() }, "198.51.100.7");
  assert.equal(set.body.set, true);
  assert.equal(Object.keys(service.disk().unusedSince ?? {}).length, 12, "all but the one with a webhook");

  // Not yet a day. A restart does not start the day anew.
  await service.later(DAY - HOUR);
  await service.until("a few passes", async () => Date.now() - ((await service.status(id(100))).lastPassAt ?? 0) < MINUTE);
  assert.equal(service.listed(), 13);
  await service.restart();
  await service.later(2 * HOUR);
  await service.until("the unused ones to be gone, and the others known to be used", () => Object.keys(service.disk().unusedSince ?? {}).length === 0);
  assert.deepEqual([service.listed(), service.disk().vaults], [3, kept]);
  assert.equal(service.lines.filter((line) => line.endsWith("has had no invoice, no checkout key and no webhook for a day; no longer watching it")).length, 10);
  assert.deepEqual(await service.status(id(0)), { watched: false });

  // Whoever comes back to one asks again, and it is watched as before.
  assert.equal((await service.register(id(0))).status, 200);
});

// Found on 2026-12-24, by the second auditor: the list was looked at before
// the network was asked and not after, so requests that came together all got in.
test("requests that arrive together add a vault once, and never more vaults than the list takes", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  withEnv(t, { WAYBILL_MAX_VAULTS: "5" });
  const service = await running(t, world, key);
  /** Holds every answer of the network back until all of `requests` are waiting for one. */
  const together = async (requests: (() => Promise<{ status: number }>)[]) => {
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    let waiting = 0;
    world.net.meanwhile = () => {
      waiting++;
      return gate;
    };
    const answers = Promise.all(requests.map((request) => request()));
    while (waiting < requests.length) await new Promise((resolve) => wait(resolve, 1));
    world.net.meanwhile = async () => {};
    open();
    return (await answers).map(({ status }) => status);
  };

  world.add(id(1));
  assert.deepEqual(new Set(await together(Array.from({ length: 12 }, () => () => service.register(id(1))))), new Set([200]));
  assert.deepEqual([service.listed(), service.disk().vaults], [1, [id(1)]]);

  for (let n = 10; n < 40; n++) world.add(id(n));
  const answers = await together(Array.from({ length: 30 }, (_, n) => () => service.register(id(10 + n), `198.51.100.${n + 1}`)));
  assert.deepEqual([answers.filter((one) => one === 200).length, answers.filter((one) => one === 503).length], [4, 26]);
  assert.deepEqual([service.listed(), service.disk().vaults.length], [5, 5]);
  await service.restart();
  assert.equal(service.listed(), 5, "everyone who was told that it is watched still is");

  // The one vault that was asked for twelve times has used up one of its client's ten.
  const more = Array.from({ length: 9 }, (_, n) => id(200 + n));
  withEnv(t, { WAYBILL_MAX_VAULTS: "50" });
  await service.restart();
  for (const one of more) world.add(one);
  await service.later(MINUTE);
  for (const one of more) assert.equal((await service.register(one)).status, 200);
});

test("that the list is full is said to the operator, once an hour and not to every request", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  withEnv(t, { WAYBILL_MAX_VAULTS: "1" });
  world.add(id(1), { invoices: 1 });
  world.add(id(2));
  const service = await running(t, world, key, { vaults: [id(1)] });
  const said = () => service.lines.filter((line) => line.startsWith("The watch list is full"));
  for (let n = 0; n < 15; n++) assert.deepEqual(await service.register(id(2)), { status: 503, body: { error: "The watch list is full" } });
  assert.deepEqual(said(), [`The watch list is full (1 of 1, WAYBILL_MAX_VAULTS). ${id(2)} was turned away, and so is every other vault until there is room`]);
  await service.later(HOUR);
  await service.register(id(2));
  assert.equal(said().length, 2);
  // A list with no room asks the network nothing on a stranger's behalf.
  assert.deepEqual(world.net.asked.filter((one) => one.startsWith(id(2))), []);
});

test("a vault that could not be written to disk is not said to be watched, and is when it is asked for again", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  world.add(id(1));
  const service = await running(t, world, key);
  mkdirSync(`${service.stateFile}.tmp`); // in the way of the next save
  assert.equal((await service.register(id(1))).status, 500);
  assert.deepEqual([service.listed(), (await service.status(id(1))).watched, service.disk().vaults], [0, false, []]);
  rmSync(`${service.stateFile}.tmp`, { recursive: true });
  assert.equal((await service.register(id(1))).status, 200);
  assert.deepEqual([service.listed(), service.disk().vaults], [1, [id(1)]]);
});

/* ------------------------------------------------------- what it signs and pays */

/** Two vaults with one invoice each, paid in the same ledger: the first is the one under test, the second an honest merchant's. */
const paid = { invoices: 1, payments: [{ ledger: 1050, invoice: 1n, amount: 100n }] };
const [HERE, OTHER] = [id(1), id(2)];

// Found on 2026-12-24 (SC-01): the vault is genuine, the token of its invoice
// is not, and its `balance` moves the reconciler's own XLM.
test("a token that asks for the reconciler's own money is refused, in words, and the other vaults are settled", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  const theft = callTo(XLM, "transfer", address(key.publicKey()), address(STRANGER), nativeToScVal(xlm(19_998), { type: "i128" }));
  const forged = callTo(OTHER, "settle", nativeToScVal(1n, { type: "u64" }));
  world.add(HERE, { ...paid, below: [theft, forged] });
  world.add(OTHER, paid);
  const service = await running(t, world, key, { vaults: [HERE, OTHER] });
  await service.until("the honest payment", () => world.net.sent.length > 0);
  await service.until("a few more passes", async () => (await service.status(HERE)).lastError !== null);
  await service.later(HOUR);
  await service.until("and more", () => true);
  assert.deepEqual(world.net.sent.map(({ vault, covers }) => [vault, covers]), [[OTHER, 1]]);
  const { lastError, lastPassAt } = await service.status(HERE);
  assert.equal(lastError, `invoice 1: settle on ${HERE} also asks for transfer on ${XLM}, settle on ${OTHER} in the signer's name. Nothing was signed or sent`);
  assert.equal(lastPassAt, null);
  assert.equal((await service.status(OTHER)).lastError, null);
});

test("a settlement dearer than the ceiling waits and says so, while the other vaults go on, and is made once the price has come down", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  // What testnet asked at its dearest for an honest one, on 22 Dec 2026, is paid.
  const here = world.add(HERE, { ...paid, price: xlm(47.7252) });
  world.add(OTHER, paid);
  withEnv(t, { WAYBILL_MAX_SETTLE_FEE: "50" });
  const service = await running(t, world, key, { vaults: [HERE, OTHER] });
  await service.until("both payments", () => world.net.sent.length === 2);

  here.invoices = 2;
  here.payments.push({ ledger: 1060, invoice: 2n, amount: 100n });
  here.price = xlm(1385.5);
  await service.restart();
  await service.until("the price", async () => (await service.status(HERE)).putOff !== null);
  const status = await service.status(HERE);
  assert.deepEqual({ ...status.putOff, until: "" }, { invoice: "2", transfer: `${1060n << 32n}-1`, by: "price", until: "" });
  const rest = "The payments after it wait with it, until it is settled, or the invoice expires or its owner cancels it";
  assert.equal(
    status.lastError,
    "invoice 2 waits: the network asks about 1390 XLM in fees to settle it, and this service pays at most 50 for one settlement " +
      `(WAYBILL_MAX_SETTLE_FEE). Nothing was signed, and the price is asked again every minute. ${rest}`,
  );
  assert.equal((await service.status(OTHER)).lastError, null);

  // The price is asked for once a minute, not with every pass.
  world.net.asked.length = 0;
  world.net.priced.clear();
  const passes = () => world.net.asked.filter((one) => one === `${HERE} config`).length;
  await service.until("many passes", () => passes() >= 80);
  const asked = world.net.priced.get(HERE) ?? [];
  const waits = asked.slice(1).map((at, n) => at - (asked[n] as number));
  assert.ok(waits.length >= 3 && waits.every((ms) => ms >= MINUTE && ms <= MINUTE + 10 * SECOND), `asked again after ${waits.join(", ")} ms`);
  assert.equal(world.net.sent.length, 2);
  assert.equal(service.lines.filter((line) => line.includes("waiting: invoice 2 waits")).length, 1, "said once");

  here.price = xlm(0.02);
  const seconds = await service.until("the payment", () => world.net.sent.length === 3);
  assert.ok(seconds <= 90, `settled after ${seconds} seconds`);
  await service.until("a pass to its end", async () => (await service.status(HERE)).lastPassAt !== null);
  const over = await service.status(HERE);
  assert.deepEqual([over.lastError, over.putOff, over.waiting], [null, null, null]);
});

test("one vault costs the service so much in a day and no more, however its token prices each settlement", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  // Each just under the ceiling.
  const many = Array.from({ length: 60 }, (_, n) => ({ ledger: 1050, invoice: BigInt(n + 1), amount: 100n }));
  world.add(HERE, { invoices: 60, payments: many, price: xlm(49) });
  world.add(OTHER, paid);
  const service = await running(t, world, key, { vaults: [HERE, OTHER] });
  await service.until("the end of its share", async () => (await service.status(HERE)).putOff?.by === "day");
  assert.deepEqual([world.net.sent.filter(({ vault }) => vault === HERE).length, world.net.sent.filter(({ vault }) => vault === OTHER).length], [4, 1]);
  assert.match(
    String((await service.status(HERE)).lastError),
    /^invoice 5 waits: the network asks about 49 XLM .* less than that is left of the 200 XLM it pays for one vault in a day \(WAYBILL_MAX_DAILY_FEES\)/,
  );

  // It is paid off over the day: about four more, and not all of them at once.
  for (let n = 0; n < 24; n++) {
    await service.later(HOUR);
    await service.until("a pass", async () => Date.parse((await service.status(HERE)).putOff?.until ?? "") > Date.now());
  }
  const after = world.net.sent.filter(({ vault }) => vault === HERE).length;
  assert.ok(after >= 7 && after <= 8, `${after} settlements in a day`);
});

// SRV-07: what such a vault cost came out of the account that settles for every merchant, and forty of them could empty it.
test("a vault that bills in a token of a stranger's making costs the service a fraction of that, and says which limit it waits for", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  const ten = Array.from({ length: 10 }, (_, n) => ({ ledger: 1050, invoice: BigInt(n + 1), amount: 100n }));
  const here = world.add(HERE, { asset: id(500), invoices: 10, payments: ten, price: xlm(49) });
  world.add(OTHER, { ...paid, price: xlm(49) });
  const service = await running(t, world, key, { vaults: [HERE, OTHER] });
  assert.ok(service.lines.includes("For invoices in tokens it does not know: at most 1 XLM, and 5 in a day"), service.lines.join("\n"));
  await service.until("the price", async () => (await service.status(HERE)).putOff?.by === "price");
  await service.until("the other vault's payment", () => world.net.sent.length === 1);
  assert.equal(world.net.sent[0]?.vault, OTHER, "at the same price, in XLM");
  assert.match(String((await service.status(HERE)).lastError), /at most 1 for one settlement in a token it does not know \(WAYBILL_MAX_SETTLE_FEE_OTHER\)/);

  here.price = xlm(0.9);
  await service.until("the end of its day", async () => (await service.status(HERE)).putOff?.by === "day");
  assert.equal(world.net.sent.filter(({ vault }) => vault === HERE).length, 5);
  assert.match(String((await service.status(HERE)).lastError), /the 5 XLM it pays for one vault in a day, for invoices in a token it does not know \(WAYBILL_MAX_DAILY_FEES_OTHER\)/);
});

// SC-06: such a transaction is paid for each time, and was sent again three seconds after every pass.
test("a settlement that fails on the ledger is tried after a longer wait each time, then set aside, and holds up nobody else", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  const here = world.add(HERE, {
    invoices: 2,
    payments: [{ ledger: 1050, invoice: 1n, amount: 100n }, { ledger: 1051, invoice: 2n, amount: 100n }],
    fails: new Set([1n]),
  });
  world.add(OTHER, paid);
  const service = await running(t, world, key, { vaults: [HERE, OTHER] });
  const tries = () => world.net.sent.filter(({ vault }) => vault === HERE).map(({ at }) => at);
  await service.until("the first failure", async () => (await service.status(HERE)).putOff !== null);
  assert.match(
    String((await service.status(HERE)).lastError),
    /^invoice 1 waits: its settlement has failed on the ledger once, and every try is paid for \(the last was transaction [0-9a-f]{64} in ledger 1101\)\. It is tried again after 15 seconds\./,
  );
  await service.until("five failures", () => tries().length === 5);
  const waits = tries().slice(1).map((at, n) => (at - (tries()[n] as number)) / SECOND);
  for (const [n, least] of [15, 30, 60, 120].entries()) {
    const waited = waits[n] as number;
    assert.ok(waited >= least && waited < least + 15, `waited ${waited} seconds and not about ${least}`);
  }
  await service.until("the reason", async () => /set aside/.test((await service.status(HERE)).lastError ?? ""));
  const aside = await service.status(HERE);
  assert.equal(
    String(aside.lastError).replace(/[0-9a-f]{64}/, "<hash>"),
    "invoice 1 is set aside: its settlement has failed on the ledger 5 times in a row, and every try is paid for (the last was transaction <hash> in ledger 1101). " +
      "From now on it is tried once an hour. The payments after it wait with it, until it is settled, or the invoice expires or its owner cancels it",
  );
  assert.deepEqual([aside.putOff?.invoice, aside.putOff?.by], ["1", "failed"]);
  assert.ok(Date.parse(aside.putOff?.until ?? "") - Date.now() > 50 * MINUTE);
  await service.later(30 * MINUTE);
  world.net.asked.length = 0;
  await service.until("a few passes more", () => world.net.asked.filter((one) => one === `${HERE} config`).length > 3);
  assert.equal(tries().length, 5);
  assert.equal(world.net.sent.filter(({ vault }) => vault === OTHER).length, 1, "the other vault was settled at once");

  // The owner cancels it. What waited behind it is settled with the next pass, not after the hour.
  here.cancelled.add(1n);
  const seconds = await service.until("the payment behind it", () => here.received.get(2n) === 100n);
  assert.ok(seconds < 15, `settled after ${seconds} seconds`);
  await service.until("a pass to its end", async () => (await service.status(HERE)).lastPassAt !== null);
  assert.equal((await service.status(HERE)).putOff, null);
});

test("a vault with more to settle than one pass takes is not said to have failed, nor to be done before it is", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  const busy = Array.from({ length: 35 }, (_, n) => ({ ledger: 1050, invoice: BigInt(n + 1), amount: 100n }));
  world.add(HERE, { invoices: 35, payments: busy });
  const service = await running(t, world, key, { vaults: [HERE] });
  await service.until("some of them", () => world.net.sent.length > 0);
  await service.until("all of them", async () => {
    const { lastError, lastPassAt } = await service.status(HERE);
    assert.equal(lastError, null);
    if (world.net.sent.length < 30) assert.equal(lastPassAt, null);
    return world.net.sent.length === 35;
  });
  await service.until("a pass to its end", async () => (await service.status(HERE)).lastPassAt !== null);
});

/* ---------------------------------------------------------- who sets a webhook */

// Found on 2026-12-24 (SRV-12): the one-time value was looked at, then the
// network was asked who the owner is, and then it was used up without another
// look. A request that was sent twice was accepted twice, and the shop could
// be left with a secret that signs nothing.
test("a signed webhook request that is sent several times at the same moment is accepted once, and its secret is the one that signs", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  const { owner } = world.add(HERE);
  const service = await running(t, world, key, { vaults: [HERE] });
  const answers = await service.setWebhook(HERE, owner, 3);
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 403, 403]);
  const taken = answers.find(({ status }) => status === 200)?.body.secret;
  assert.ok(typeof taken === "string");
  assert.equal((service.disk().webhooks[HERE] as { secret: string }).secret, taken);
  assert.match(String(answers.find(({ status }) => status === 403)?.body.error), /was already used; sign a new one/);
});

// Found on 2026-12-24 (SRV-13): a key that had leaked, and that its owner had
// taken out of the account, could still point the shop's webhook elsewhere.
test("a key that the owner has taken out of the account, or that needs others beside it, sets no webhook", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  const { owner } = world.add(HERE);
  const service = await running(t, world, key, { vaults: [HERE] });
  // The key's own weight, then what a low, a medium and a high operation take. A contract call is a medium one.
  for (const [thresholds, status] of [[[0, 0, 0, 0], 403], [[1, 0, 2, 0], 403], [[1, 1, 1, 9], 200], [[0, 0, 0, 0], 403], [[1, 0, 0, 0], 200]] as const) {
    const before = JSON.stringify(service.disk().webhooks);
    world.net.thresholds.set(owner.publicKey(), [...thresholds]);
    const [answer] = await service.setWebhook(HERE, owner);
    assert.equal(answer?.status, status, thresholds.join(", "));
    if (status === 403) {
      assert.equal(answer?.body.error, "That key alone no longer signs for the owner's account");
      assert.equal(JSON.stringify(service.disk().webhooks), before, "whatever was set stays set");
    }
  }
  // Somebody else's key is refused as before, whatever its own account says.
  assert.equal((await service.setWebhook(HERE, Keypair.random()))[0]?.body.error, "Not signed by the key of this vault's owner");
});

// Found on 2026-12-26 (SVC-2): `null` is JSON too. It was answered 500, "try again", and the operator's log had an error of the code's.
test("a webhook request that lacks what it has to bring is told what to send, whatever JSON it is", async (t) => {
  const key = Keypair.random();
  const world = testnet(key);
  world.add(HERE);
  const service = await running(t, world, key, { vaults: [HERE] });
  for (const body of [null, 5, "text", true, [], {}, { url: 1 }]) {
    const answer = await service.call("PUT", `/api/vaults/${HERE}/webhook`, body);
    assert.deepEqual(answer, { status: 400, body: { error: "Send url (or null), nonce and proof" } }, JSON.stringify(body));
  }
  assert.deepEqual(service.lines.filter((line) => line.startsWith("Request ")), []);
});

/* --------------------------------------------------------- where it listens */

// Found on 2026-12-24 (F-4): `WAYBILL_HOST=` in a unit file is a setting, and
// an empty one. Node takes an empty host for every address the machine has, so
// the service answered past the proxy in front of it, without TLS.
test("an empty WAYBILL_HOST is none, and not every address there is", async (t) => {
  const key = Keypair.random();
  for (const options of [{}, { host: "" }]) {
    const service = await running(t, testnet(key), key, {}, options);
    const { address, port } = service.at();
    assert.equal(address, "127.0.0.1");
    // Asked for any port that is free, as here, it says which one it got.
    assert.ok(port !== 0 && service.lines.includes(`Listening on 127.0.0.1:${port}, counting clients by X-Real-IP`), service.lines.join("\n"));
  }
});
