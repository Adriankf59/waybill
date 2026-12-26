import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Address, extractBaseAddress, Keypair, nativeToScVal, Networks, type rpc, xdr } from "@stellar/stellar-sdk";

import {
  addToRecording,
  Chain,
  comparePositions,
  ContractError,
  contractErrorCode,
  covers,
  depositAddress,
  emptyRecording,
  fetchEvents,
  firstInvoiceLedger,
  ledgerOf,
  MAX_INVOICE_ID,
  mergeEvents,
  mergeRanges,
  parseEventId,
  parseRecording,
  parseSettlement,
  parseTransfer,
  provesWebhook,
  rawOf,
  recordedEvents,
  recordedOf,
  recordVault,
  transfersTo,
  Vault,
  webhookProof,
  type RawEvent,
  type RecordedEvent,
  type Recording,
} from "../src/index.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAYER = "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5";

function event(overrides: Partial<RawEvent>): RawEvent {
  return {
    id: "0026844752485896192-0000000000",
    ledger: 6250281,
    ledgerClosedAt: "2026-12-15T01:00:00Z",
    txHash: "7c64331141a4a42c19bf93521f5df6fd622caf5c289323c30bb620f3881b70b8",
    contractId: TOKEN,
    topics: ["transfer", PAYER, VAULT, "native"],
    data: { amount: 250000000n, to_muxed_id: 1n },
    ...overrides,
  };
}

test("deposit address is the vault id with the invoice number as mux id", () => {
  // The address the first testnet invoice was paid to.
  const address = depositAddress(VAULT, 1n);
  assert.equal(address, "WAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUAAAAAAAAAAAAAHRUM");
  assert.equal(extractBaseAddress(address), VAULT);
  assert.equal(new Address(address).type, "muxedContract");
});

test("different invoices get different addresses for the same vault", () => {
  const addresses = [1n, 2n, 4_294_967_296n, MAX_INVOICE_ID].map((id) => depositAddress(VAULT, id));
  assert.equal(new Set(addresses).size, addresses.length);
  for (const address of addresses) assert.equal(extractBaseAddress(address), VAULT);
});

test("deposit address refuses number 0, out-of-range numbers and non-contracts", () => {
  assert.throws(() => depositAddress(VAULT, 0n), /out of range/);
  assert.throws(() => depositAddress(VAULT, -1n), /out of range/);
  assert.throws(() => depositAddress(VAULT, MAX_INVOICE_ID + 1n), /out of range/);
  assert.throws(() => depositAddress(PAYER, 1n), /Not a contract id/);
});

test("event ids split into toid and index", () => {
  const position = parseEventId("0026844752485896192-0000000003");
  assert.deepEqual(position, { toid: 26844752485896192n, event: 3 });
  assert.equal(ledgerOf(position), 6250281);
  assert.throws(() => parseEventId("nonsense"), /Not an event id/);
});

test("positions order by ledger, then transaction, then event", () => {
  const at = (toid: bigint, event: number) => ({ toid, event });
  assert.ok(comparePositions(at(10n, 5), at(11n, 0)) < 0);
  assert.ok(comparePositions(at(10n, 5), at(10n, 6)) < 0);
  assert.ok(comparePositions(at(10n, 5), at(10n, 4)) > 0);
  assert.equal(comparePositions(at(10n, 5), at(10n, 5)), 0);
  // Larger than a double can hold exactly.
  assert.ok(comparePositions(at(2n ** 60n, 0), at(2n ** 60n + 1n, 0)) < 0);
});

test("a transfer to a muxed address carries the invoice number", () => {
  assert.deepEqual(parseTransfer(event({})), {
    position: { toid: 26844752485896192n, event: 0 },
    ledger: 6250281,
    txHash: "7c64331141a4a42c19bf93521f5df6fd622caf5c289323c30bb620f3881b70b8",
    token: TOKEN,
    from: PAYER,
    to: VAULT,
    amount: 250000000n,
    muxId: 1n,
  });
});

test("a transfer to a plain address has no invoice number", () => {
  const transfer = parseTransfer(event({ data: 5n }));
  assert.equal(transfer?.amount, 5n);
  assert.equal(transfer?.muxId, null);
});

test("text and hash memos are not invoice numbers", () => {
  assert.equal(parseTransfer(event({ data: { amount: 5n, to_muxed_id: "42" } }))?.muxId, null);
  assert.equal(
    parseTransfer(event({ data: { amount: 5n, to_muxed_id: Buffer.alloc(32) } }))?.muxId,
    null,
  );
});

test("events that are not transfers are ignored", () => {
  assert.equal(parseTransfer(event({ topics: ["fee", PAYER], data: 100n })), null);
  assert.equal(parseTransfer(event({ topics: ["mint", PAYER, VAULT] })), null);
  assert.equal(parseTransfer(event({ data: "250000000" })), null);
  assert.equal(parseTransfer(event({ data: { to_muxed_id: 1n } })), null);
});

test("a settlement event names the invoice and the transfer it reports", () => {
  const settled = event({
    contractId: VAULT,
    txHash: "1fc55ca151dde4b47e373ab23d532d22b09d08db3fdd9d5f1f3f1435ad6385b7",
    topics: ["invoice_settled", 1n],
    data: { amount: 250000000n, held: 250000000n, toid: 26844752485896192n, event: 0 },
  });
  assert.deepEqual(parseSettlement(settled), {
    txHash: "1fc55ca151dde4b47e373ab23d532d22b09d08db3fdd9d5f1f3f1435ad6385b7",
    invoiceId: 1n,
    amount: 250000000n,
    reported: { toid: 26844752485896192n, event: 0 },
  });
  assert.equal(parseSettlement(event({ topics: ["invoice_paid", 1n] })), null);
});

test("the first invoice marks where payments can start", () => {
  const created = (id: bigint, ledger: number) =>
    event({ contractId: VAULT, ledger, topics: ["invoice_created", id], data: {} });
  assert.equal(firstInvoiceLedger([created(1n, 500), created(2n, 600)]), 500);
  assert.equal(firstInvoiceLedger([created(2n, 600)]), null);
  assert.equal(firstInvoiceLedger([]), null);
});

test("contract error codes are read from host errors", () => {
  assert.equal(contractErrorCode("HostError: Error(Contract, #8)\n\nEvent log…"), 8);
  assert.equal(contractErrorCode("HostError: Error(Auth, InvalidAction)"), null);
});

// --- webhook requests --------------------------------------------------------

const TESTNET = Networks.TESTNET;
const HOOK_VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";

test("a webhook request counts only when the vault's owner signed exactly it", () => {
  const owner = Keypair.random();
  const request = { vaultId: HOOK_VAULT, url: "https://shop.example/hooks/waybill", nonce: "n-1" };
  const signed = webhookProof(owner.publicKey(), TESTNET, request);
  signed.sign(owner);
  const xdr = signed.toXDR();
  assert.equal(provesWebhook(xdr, owner.publicKey(), TESTNET, request), true);

  // Any other address, nonce, vault or network is a different request.
  assert.equal(provesWebhook(xdr, owner.publicKey(), TESTNET, { ...request, url: "https://evil.example/" }), false);
  assert.equal(provesWebhook(xdr, owner.publicKey(), TESTNET, { ...request, url: "" }), false);
  assert.equal(provesWebhook(xdr, owner.publicKey(), TESTNET, { ...request, nonce: "n-2" }), false);
  assert.equal(provesWebhook(xdr, owner.publicKey(), TESTNET, { ...request, vaultId: depositAddress(HOOK_VAULT, 1n) }), false);
  assert.equal(provesWebhook(xdr, owner.publicKey(), Networks.PUBLIC, request), false);
});

test("a webhook request signed by someone else, or not at all, is refused", () => {
  const owner = Keypair.random();
  const request = { vaultId: HOOK_VAULT, url: "https://shop.example/hooks/waybill", nonce: "n-1" };

  const unsigned = webhookProof(owner.publicKey(), TESTNET, request);
  assert.equal(provesWebhook(unsigned.toXDR(), owner.publicKey(), TESTNET, request), false);

  const stranger = Keypair.random();
  const forged = webhookProof(owner.publicKey(), TESTNET, request);
  forged.sign(stranger);
  assert.equal(provesWebhook(forged.toXDR(), owner.publicKey(), TESTNET, request), false);

  // The stranger's own request, checked against the real owner.
  const theirs = webhookProof(stranger.publicKey(), TESTNET, request);
  theirs.sign(stranger);
  assert.equal(provesWebhook(theirs.toXDR(), owner.publicKey(), TESTNET, request), false);

  // An owner that is a contract has no key to check, and junk is not a transaction.
  assert.equal(provesWebhook(theirs.toXDR(), HOOK_VAULT, TESTNET, request), false);
  assert.equal(provesWebhook("not a transaction", owner.publicKey(), TESTNET, request), false);
});

test("the signed webhook request can never be submitted", () => {
  const owner = Keypair.random().publicKey();
  const proof = webhookProof(owner, TESTNET, { vaultId: HOOK_VAULT, url: "", nonce: "n" });
  assert.equal(proof.sequence, "0");
  assert.equal(proof.source, owner);
  assert.deepEqual(proof.operations.map((operation) => operation.type), ["manageData"]);
});

// --- recordings --------------------------------------------------------------

/** A transfer into the vault as the network encodes it, in `ledger`; `index` tells several in one ledger apart. */
function recordedTransfer(ledger: number, amount = 250000000n, muxId = 1n, index = 0): RecordedEvent {
  const symbol = (text: string) => nativeToScVal(text, { type: "symbol" }).toXDR("base64");
  const value = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: nativeToScVal("amount", { type: "symbol" }), val: nativeToScVal(amount, { type: "i128" }) }),
    new xdr.ScMapEntry({ key: nativeToScVal("to_muxed_id", { type: "symbol" }), val: nativeToScVal(muxId, { type: "u64" }) }),
  ]);
  return {
    id: `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-${index.toString().padStart(10, "0")}`,
    ledger,
    ledgerClosedAt: "2026-12-15T01:00:00Z",
    txHash: ledger.toString(16).padStart(64, "0"),
    contractId: TOKEN,
    topics: [symbol("transfer"), new Address(PAYER).toScVal().toXDR("base64"), new Address(VAULT).toScVal().toXDR("base64")],
    value: value.toXDR("base64"),
  };
}
const NOON = new Date("2026-12-20T12:00:00Z");

test("ledger ranges that overlap or touch become one, and a gap stays a gap", () => {
  assert.deepEqual(mergeRanges([[30, 40], [10, 20], [21, 25], [38, 50]]), [[10, 25], [30, 50]]);
  assert.deepEqual(mergeRanges([]), []);
  assert.equal(covers([[10, 25], [30, 50]], 25), true);
  assert.equal(covers([[10, 25], [30, 50]], 27), false);
});

test("a recorded event decodes to what the RPC would have given, and keeps its XDR", () => {
  const recorded = recordedTransfer(100);
  const raw = rawOf(recorded);
  assert.deepEqual(parseTransfer(raw), {
    position: parseEventId(recorded.id),
    ledger: 100,
    txHash: recorded.txHash,
    token: TOKEN,
    from: PAYER,
    to: VAULT,
    amount: 250000000n,
    muxId: 1n,
  });
  assert.deepEqual(recordedOf(raw), recorded);
  // An event built by hand carries no XDR, so it cannot be recorded.
  assert.equal(recordedOf(event({})), null);
});

test("a recording grows by what each read found, each event once, in order", () => {
  const empty = emptyRecording(VAULT, Networks.TESTNET);
  const first = addToRecording(empty, { range: [90, 200], own: [], transfers: [rawOf(recordedTransfer(150)), rawOf(recordedTransfer(100))] }, NOON);
  assert.deepEqual(first.transfers.map((entry) => entry.ledger), [100, 150]);
  assert.deepEqual(first.ranges, [[90, 200]]);
  assert.equal(first.recordedAt, NOON.toISOString());

  // The next read starts a few ledgers back and sees 150 again.
  const second = addToRecording(first, { range: [198, 300], own: [], transfers: [rawOf(recordedTransfer(250))] }, NOON);
  const third = addToRecording(second, { range: [140, 300], own: [], transfers: [rawOf(recordedTransfer(150))] }, NOON);
  assert.deepEqual(third.transfers.map((entry) => entry.ledger), [100, 150, 250]);
  assert.deepEqual(third.ranges, [[90, 300]]);
  assert.equal(empty.transfers.length, 0, "the recording passed in is left as it was");
});

test("a recording carried on after a long silence shows the gap", () => {
  const first = addToRecording(emptyRecording(VAULT, Networks.TESTNET), { range: [90, 200], own: [], transfers: [] }, NOON);
  assert.deepEqual(addToRecording(first, { range: [5000, 5100], own: [], transfers: [] }, NOON).ranges, [[90, 200], [5000, 5100]]);
});

test("a full recording stops growing and never claims ledgers it does not hold", () => {
  const two = addToRecording(
    emptyRecording(VAULT, Networks.TESTNET),
    { range: [90, 200], own: [], transfers: [rawOf(recordedTransfer(100)), rawOf(recordedTransfer(150))] },
    NOON,
    2,
  );
  assert.equal(two.truncated, false);
  const full = addToRecording(two, { range: [198, 300], own: [], transfers: [rawOf(recordedTransfer(250))] }, NOON, 2);
  assert.equal(full.truncated, true);
  assert.deepEqual(full.ranges, [[90, 200]]);
  assert.equal(full.transfers.length, 2);
  assert.equal(addToRecording(full, { range: [300, 400], own: [], transfers: [] }, NOON, 2), full);
});

test("a recording survives being written and read, and anything else is refused whole", () => {
  const recording = addToRecording(
    emptyRecording(VAULT, Networks.TESTNET),
    { range: [90, 200], own: [], transfers: [rawOf(recordedTransfer(100))] },
    NOON,
  );
  const wire = () => JSON.parse(JSON.stringify(recording)) as Record<string, unknown>;
  assert.deepEqual(parseRecording(wire()), recording);
  assert.equal(recordedEvents(recording).transfers.length, 1);

  assert.equal(parseRecording(null), null);
  assert.equal(parseRecording({ ...wire(), v: 2 }), null);
  assert.equal(parseRecording({ ...wire(), vault: "nope" }), null);
  assert.equal(parseRecording({ ...wire(), ranges: [[200, 90]] }), null);
  assert.equal(parseRecording({ ...wire(), ranges: [[90]] }), null);
  const broken = { ...recordedTransfer(100), value: "AAAA" };
  assert.equal(parseRecording({ ...wire(), transfers: [broken] }), null, "an event that does not decode");
  assert.equal(parseRecording({ ...wire(), transfers: [{ ...recordedTransfer(100), txHash: "<script>" }] }), null);
});

test("events from the RPC and from a recording make one list, and the RPC's copy is kept", () => {
  const old = rawOf(recordedTransfer(100));
  const both = rawOf(recordedTransfer(150));
  const fromRpc = { ...rawOf(recordedTransfer(150)), txHash: "ff".repeat(32) };
  const fresh = rawOf(recordedTransfer(120));
  const merged = mergeEvents([fromRpc, fresh], [both, old]);
  assert.deepEqual(merged.map((entry) => entry.ledger), [100, 120, 150]);
  assert.equal(merged[2]?.txHash, "ff".repeat(32));
});

// --- recording from the network ----------------------------------------------

/**
 * An RPC that holds `transfers` and no event of the vault's own. `health`
 * is what it answers to each question about its ledgers, oldest and latest;
 * the last answer is given from then on. Behind one address there can be
 * several nodes, so two answers in a row need not agree. `reach` is the
 * newest ledger of the node that answers each request for events, in turn;
 * from then on no node is behind. One that is gives what it has, and no error.
 *
 * Pages work as in stellar-rpc: a request from a cursor takes no last ledger
 * and goes over 10,000 of them, and the answer's `cursor` is its last event's
 * id when the page was cut, else the end of what was read. It refuses to
 * start after the node's newest ledger, and a page of more than 10,000.
 */
function rpcOf(health: [oldest: number, latest: number][], transfers: RecordedEvent[] = [], reach: number[] = []): rpc.Server {
  const answers = [...health];
  const nodes = [...reach];
  return {
    getHealth: async () => {
      const [oldestLedger, latestLedger] = (answers.length > 1 ? answers.shift() : answers[0]) as [number, number];
      return { oldestLedger, latestLedger };
    },
    getEvents: async (ask: { filters: { contractIds?: string[] }[]; startLedger?: number; endLedger?: number; cursor?: string; limit: number }) => {
      const after = ask.cursor === undefined ? null : parseEventId(ask.cursor);
      const first = after === null ? (ask.startLedger as number) : ledgerOf(after);
      const end = ask.endLedger ?? first + 10_000;
      const latestLedger = nodes.shift() ?? end;
      if (first > latestLedger) throw Object.assign(new Error("startLedger must be within the ledger range"), { code: -32600 });
      if (ask.limit > 10_000) throw Object.assign(new Error("limit must not exceed 10000"), { code: -32602 });
      const events = (ask.filters[0]?.contractIds === undefined ? transfers : [])
        .filter((one) => one.ledger >= first && one.ledger < end && one.ledger <= latestLedger)
        .filter((one) => after === null || comparePositions(parseEventId(one.id), after) > 0)
        .slice(0, ask.limit)
        .map((one) => ({
          ...one,
          contractId: { contractId: () => one.contractId },
          topic: one.topics.map((topic) => xdr.ScVal.fromXDR(topic, "base64")),
          value: xdr.ScVal.fromXDR(one.value, "base64"),
        }));
      const searched = `${(BigInt(Math.min(end, latestLedger + 1)) << 32n) - 1n}-4294967295`;
      return { events, latestLedger, cursor: events.length === ask.limit ? events.at(-1)?.id : searched };
    },
  } as unknown as rpc.Server;
}

/** What the RPC says to a request that takes it too long. */
const tooExpensive = () => Object.assign(new Error("request exceeded processing limit threshold"), { code: -32001 });

const written = (recording: Recording) => parseRecording(JSON.parse(JSON.stringify(recording)));

/** A transfer into the vault from a token of a stranger's making, with so many bytes of whatever they like in it. */
function stuffed(ledger: number, bytes: number, index = 0): RecordedEvent {
  const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: nativeToScVal(key, { type: "symbol" }), val });
  const value = xdr.ScVal.scvMap([entry("amount", nativeToScVal(1n, { type: "i128" })), entry("junk", xdr.ScVal.scvBytes(Buffer.alloc(bytes, 7)))]);
  return { ...recordedTransfer(ledger, 1n, 1n, index), value: value.toXDR("base64") };
}

// Found on 2026-12-22 (REKAM-01): a recording kept a foreign event that was
// larger than its own reader takes, and from then on it was refused whole.
// Found on 2026-12-24 (INF-03): the reader took events of 16,000 bytes, which
// this test held it to, and 2,000 of them. A stranger could make the service
// keep and serve 41 MB for any vault. Now one larger than any payment's is not
// kept, only named.
test("a recording can be read back, however large a foreign event in it was, and names the ones it does not hold", () => {
  const held = addToRecording(emptyRecording(VAULT, Networks.TESTNET), { range: [90, 140], own: [], transfers: [rawOf(recordedTransfer(100))] }, NOON);
  const grown = (found: RecordedEvent[]) => addToRecording(held, { range: [141, 200], own: [], transfers: found.map(rawOf) }, NOON);
  for (const bytes of [2000, 16_000, 60_000]) {
    const large = stuffed(150, bytes);
    const more = grown([large, recordedTransfer(160)]);
    // Ledgers only: a failure should not print the junk.
    assert.deepEqual([more.transfers.map((one) => one.ledger), more.ranges, more.leftOut], [[100, 160], [[90, 200]], [large.id]]);
    assert.deepEqual(written(more), more);
    // Read once more, as the last few ledgers always are, it is still one.
    assert.deepEqual(addToRecording(more, { range: [198, 210], own: [], transfers: [rawOf(large)], oversized: [large.id] }, NOON).leftOut, [large.id]);
  }
  // Where nothing was left out nothing is said of it: the recordings there are stay as they are.
  assert.ok(!("leftOut" in grown([recordedTransfer(160)])));
});

test("whoever reads the network leaves out the same events for their size, and says which", async () => {
  const [small, large] = [stuffed(1050, 1200), stuffed(1060, 2000)];
  assert.ok(small.value.length < 2048 && large.value.length > 2048);
  const server = rpcOf([[1, 1100]], [recordedTransfer(1040), small, large, recordedTransfer(1070)]);
  const scan = await fetchEvents(server, [transfersTo(VAULT)], 1000);
  assert.deepEqual([scan.events.map((one) => one.ledger), scan.oversized, scan.latestLedger], [[1040, 1050, 1070], [large.id], 1100]);
  assert.ok(!("oversized" in (await fetchEvents(server, [transfersTo(VAULT)], 1061))));

  const recording = await recordVault(server, Networks.TESTNET, VAULT);
  assert.deepEqual([recording.transfers.map((one) => one.ledger), recording.leftOut], [[1040, 1050, 1070], [large.id]]);
});

test("a stranger's events cannot make a recording larger than about two million characters, whatever their number and size", async () => {
  // What the audit did: as many as fit in one recording by their number, each as large as a transaction may make it.
  const flood = Array.from({ length: 1900 }, (_, n) => stuffed(1000 + n, 15_900));
  const full = await recordVault(rpcOf([[900, 3000]], flood), Networks.TESTNET, VAULT);
  assert.deepEqual([full.transfers.length, full.leftOut?.length, full.truncated], [0, 1900, false]);
  assert.ok(JSON.stringify(full).length < 100_000);

  // Each just small enough to be kept: then it is their sum that ends it, and it says so and claims nothing more.
  const fitting = Array.from({ length: 1900 }, (_, n) => stuffed(1000 + n, 1300));
  const sum = JSON.stringify(fitting).length;
  assert.ok(fitting.every((one) => one.value.length < 2048) && sum > 3_000_000);
  const [some, all] = [fitting.slice(0, 800), fitting.slice(800)].map((list) => list.map(rawOf)) as [ReturnType<typeof rawOf>[], ReturnType<typeof rawOf>[]];
  const half = addToRecording(emptyRecording(VAULT, Networks.TESTNET), { range: [900, 1799], own: [], transfers: some }, NOON);
  assert.deepEqual([half.transfers.length, half.truncated], [800, false]);
  const cut = addToRecording(half, { range: [1797, 3000], own: [], transfers: all }, NOON);
  assert.deepEqual([cut.transfers.length, cut.truncated, cut.ranges], [800, true, [[900, 1799]]]);
  assert.ok(JSON.stringify(cut).length < 2_100_000);
  assert.equal(written(cut)?.transfers.length, 800);

  // The ones that are only named count as well, so their number has an end too.
  const names = Array.from({ length: 1999 }, (_, n) => `${BigInt(1000 + n) << 32n}-0`);
  const named = addToRecording(emptyRecording(VAULT, Networks.TESTNET), { range: [900, 3000], own: [], transfers: [], oversized: names }, NOON);
  assert.equal(named.truncated, false);
  assert.equal(addToRecording(named, { range: [3001, 3010], own: [], transfers: [rawOf(recordedTransfer(3001)), rawOf(recordedTransfer(3002))] }, NOON).truncated, true);
});

test("a recording from before there was a limit is read without what is too large in it, and one past the limits is refused", () => {
  const good = addToRecording(emptyRecording(VAULT, Networks.TESTNET), { range: [90, 200], own: [], transfers: [rawOf(recordedTransfer(100))] }, NOON);
  const large = stuffed(150, 15_900);
  const old = parseRecording({ ...good, transfers: [...good.transfers, large] });
  assert.deepEqual(old, { ...good, leftOut: [large.id] });
  assert.deepEqual(written(old as Recording), old);

  const past = Array.from({ length: 1000 }, (_, n) => stuffed(1000 + n, 1300));
  assert.ok(JSON.stringify(past).length > 2_000_000);
  assert.equal(parseRecording({ ...good, transfers: past }), null);
  assert.equal(parseRecording({ ...good, transfers: past.slice(0, 500) })?.transfers.length, 500);
  for (const leftOut of ["1-1", [1], ["<script>"], Array.from({ length: 2000 }, () => "1-1")]) assert.equal(parseRecording({ ...good, leftOut }), null);
});

// Reported on 2026-12-22 (R3HV-01): an RPC that was just rebuilt holds fewer
// ledgers than the reader stays clear of. The range added then ended before it
// began, and from there on the whole recording was refused.
test("an RPC with no ledger to read yet leaves a recording as it was", async () => {
  const held = addToRecording(
    emptyRecording(VAULT, Networks.TESTNET),
    { range: [90, 200], own: [], transfers: [rawOf(recordedTransfer(100))] },
    NOON,
  );
  const sixLedgers = await recordVault(rpcOf([[5000, 5005]]), Networks.TESTNET, VAULT, held);
  assert.deepEqual(sixLedgers.ranges, [[90, 200]]);
  assert.deepEqual(written(sixLedgers), held, "it still reads, with every event it had");

  // Once there is something to read it is carried on, and the stretch in between shows.
  const later = await recordVault(rpcOf([[5000, 5020]]), Networks.TESTNET, VAULT, sixLedgers);
  assert.deepEqual(written(later)?.ranges, [[90, 200], [5010, 5020]]);
  assert.equal(later.transfers.length, 1);

  // A vault nobody recorded before: no ledger is claimed.
  assert.deepEqual((await recordVault(rpcOf([[5000, 5005]]), Networks.TESTNET, VAULT)).ranges, []);
});

// Reported on 2026-12-22 (R3HV-02): the vault's events and the transfers are two
// reads, and the second can be answered by a node that is behind the first.
test("a recording claims only the ledgers that both of its reads covered", async () => {
  const held = addToRecording(emptyRecording(VAULT, Networks.TESTNET), { range: [90, 1000], own: [], transfers: [] }, NOON);
  const paid = recordedTransfer(1095);
  const behind = await recordVault(rpcOf([[1, 1100], [1, 1080]], [paid]), Networks.TESTNET, VAULT, held);
  assert.deepEqual(behind.ranges, [[90, 1080]]);
  assert.equal(covers(behind.ranges, paid.ledger), false, "its transfers were not read");

  // So the next round reads that ledger, and finds the transfer.
  const next = await recordVault(rpcOf([[1, 1112]], [paid]), Networks.TESTNET, VAULT, behind);
  assert.deepEqual(next.ranges, [[90, 1112]]);
  assert.deepEqual(next.transfers, [paid]);

  // A node behind the whole of the first read covered none of it, and its own
  // latest ledger lies in a stretch where the vault's events were not read.
  const short = addToRecording(held, { range: [2000, 2003], own: [], transfers: [] }, NOON);
  assert.deepEqual(await recordVault(rpcOf([[1990, 2010], [1970, 1990]]), Networks.TESTNET, VAULT, short), short);
});

// Found on 2026-12-22 (R3HX-01): asked for ledgers it does not have yet, a node
// answers with what it has and says how far that goes. The read was taken for
// whole all the same, and nobody came back for the rest.
test("a read ends at the ledger where an answer stopped short", async () => {
  const paid = [recordedTransfer(1070), recordedTransfer(1095)];
  const read = async (reach: number) => {
    const scan = await fetchEvents(rpcOf([[1, 1100]], paid, [reach]), [transfersTo(VAULT)], 1000);
    return { from: scan.startLedger, to: scan.latestLedger, found: scan.events.map((one) => one.ledger) };
  };
  assert.deepEqual(await read(1100), { from: 1000, to: 1100, found: [1070, 1095] });
  assert.deepEqual(await read(1112), { from: 1000, to: 1100, found: [1070, 1095] }, "a node that is ahead changes nothing");
  assert.deepEqual(await read(1099), { from: 1000, to: 1099, found: [1070, 1095] }, "one ledger behind is behind");
  assert.deepEqual(await read(1080), { from: 1000, to: 1080, found: [1070] });
});

test("a long read leaves out what lies after the window that stopped short", async () => {
  // Five windows, three at a time, and the node asked for the second is
  // behind. A caller that acted on 21000 or 45000 would move the vault's
  // cursor, or a webhook's checkpoint, past 18000, which it was never shown.
  const paid = [12_000, 18_000, 21_000, 45_000].map((ledger) => recordedTransfer(ledger));
  const scan = await fetchEvents(rpcOf([[1, 50_000]], paid, [50_000, 15_000]), [transfersTo(VAULT)], 0);
  assert.deepEqual([scan.startLedger, scan.latestLedger], [11, 15_000]);
  assert.deepEqual(scan.events.map((one) => one.ledger), [12_000]);
});

test("a window the RPC gave in halves ends where the second half stopped short", async () => {
  const server = rpcOf([[1, 9000]], [recordedTransfer(6500)], [7000, 7000]);
  const answer = server.getEvents.bind(server);
  server.getEvents = async (ask) => {
    if ((ask.endLedger ?? 0) - (ask.startLedger ?? 0) > 5000) throw tooExpensive();
    return answer(ask);
  };
  const scan = await fetchEvents(server, [transfersTo(VAULT)], 0);
  assert.deepEqual([scan.latestLedger, scan.events.map((one) => one.ledger)], [7000, [6500]]);
});

test("a full page from a node that is behind is read on from, not taken for all it has", async () => {
  const paid = Array.from({ length: 250 }, (_, n) => recordedTransfer(1001 + n));
  const scan = await fetchEvents(rpcOf([[1, 1300]], paid, [1280, 1280]), [transfersTo(VAULT)], 1000);
  assert.deepEqual([scan.latestLedger, scan.events.length], [1280, 250]);
});

test("a recording claims no ledger that an answer about its events did not reach", async () => {
  const held = addToRecording(emptyRecording(VAULT, Networks.TESTNET), { range: [90, 1000], own: [], transfers: [] }, NOON);
  const paid = recordedTransfer(1095);
  // The first answer is about the vault's events, the second about the transfers.
  for (const reach of [[1100, 1080], [1080, 1100]]) {
    const behind = await recordVault(rpcOf([[1, 1100]], [paid], reach), Networks.TESTNET, VAULT, held);
    assert.deepEqual(behind.ranges, [[90, 1080]]);
    const next = await recordVault(rpcOf([[1, 1112]], [paid]), Networks.TESTNET, VAULT, behind);
    assert.deepEqual([next.ranges, next.transfers], [[[90, 1112]], [paid]]);
  }
});

// Found on 2026-12-22 (BAYAR-04): anyone can put more transfers into one
// ledger than fit on a page, also of a token they made up. The read gave up at
// that ledger, so no pass got past it for as long as the RPC kept it.
const crowd = (ledger: number, size: number) => Array.from({ length: size }, (_, n) => recordedTransfer(ledger, 1n, 9n, n));

test("a ledger with more events than fit on a page is read whole, and the read goes on after it", async () => {
  for (const size of [199, 200, 201, 400, 450]) {
    const paid = [recordedTransfer(1040), ...crowd(1050, size), recordedTransfer(1051), recordedTransfer(1090)];
    const scan = await fetchEvents(rpcOf([[1, 1100]], paid), [transfersTo(VAULT)], 1000);
    assert.deepEqual(scan.events.map((one) => one.id), paid.map((one) => one.id), `${size} in one ledger: each once, in order`);
    assert.equal(scan.latestLedger, 1100);

    // Reading on from the last event cannot be told where to end; what lies past the range is still left out.
    const upTo = await fetchEvents(rpcOf([[1, 1100]], paid), [transfersTo(VAULT)], 1000, 1050);
    assert.deepEqual([upTo.events.length, upTo.events.at(-1)?.ledger, upTo.latestLedger], [size + 1, 1050, 1050]);
  }
});

// Found on 2026-12-24 (SRV-05): a read held every event of up to seven days in
// memory, a kilobyte each, and anyone can name a vault in as many as they like.
// The service ran out over one such vault, and again at every start.
test("a read that is to hold so many events ends at a whole ledger and says so, and the next one finds the rest", async () => {
  const large = stuffed(1030, 15_900);
  const paid = [...crowd(1010, 150), ...crowd(1020, 450), recordedTransfer(1021), large, recordedTransfer(9000), ...crowd(15_000, 10), recordedTransfer(25_000)];
  const reads = async (most?: number) => {
    const scans = [];
    for (let from = 1000; from <= 30_000; from = (scans.at(-1)?.latestLedger ?? 0) + 1) {
      scans.push(await fetchEvents(rpcOf([[1, 30_000]], paid), [transfersTo(VAULT)], from, undefined, most));
    }
    return scans;
  };
  for (const most of [1, 150, 151, 600, 602, 613]) {
    const scans = await reads(most);
    assert.deepEqual(scans.flatMap(({ events }) => events.map((one) => one.id)), paid.filter((one) => one !== large).map((one) => one.id), `${most} at a time: each once, in order`);
    assert.deepEqual(scans.flatMap(({ oversized = [] }) => oversized), [large.id]);
    // A crowded ledger more than that at the most, with the few after it, and only the last read got to the newest ledger.
    assert.ok(scans.length > 1 && scans.every(({ events }) => events.length < most + 460), `${scans.map(({ events }) => events.length).join(", ")} of ${most}`);
    assert.deepEqual(scans.map(({ cut }) => cut === true), scans.map((_, n) => n < scans.length - 1));
    assert.equal(scans.at(-1)?.latestLedger, 30_000);
  }
  // Who carries a read on begins with the last three ledgers again. It gets further all the same, however crowded they are.
  const crowded = Array.from({ length: 8 }, (_, n) => crowd(2000 + n, 250)).flat();
  const seen = new Set<string>();
  let [from, times] = [1998, 0];
  for (let cut: boolean | undefined = true; cut === true; times++) {
    assert.ok(times < 10, `still at ledger ${from}`);
    const scan = await fetchEvents(rpcOf([[1, 3000]], crowded), [transfersTo(VAULT)], from, undefined, 100);
    for (const { id } of scan.events) seen.add(id);
    from = scan.latestLedger + 1 - 3;
    cut = scan.cut;
  }
  assert.equal(seen.size, crowded.length);

  // A recording reads no more of a flood than would fill it, and is full of it as before.
  const flood = rpcOf([[900, 3000]], Array.from({ length: 9000 }, (_, n) => recordedTransfer(1000 + Math.floor(n / 50), 1n, 1n, n % 50)));
  const answer = flood.getEvents.bind(flood);
  let given = 0;
  flood.getEvents = async (ask) => {
    const page = await answer(ask);
    given += page.events.length;
    return page;
  };
  const full = await recordVault(flood, Networks.TESTNET, VAULT);
  assert.deepEqual([full.truncated, full.transfers.length, full.ranges], [true, 0, []]);
  assert.ok(given < 6000, `it was given ${given} events`);

  // With room for all of them it is one read, which says nothing of the kind. So it is when nobody asked for less.
  for (const most of [614, undefined]) {
    const [scan, ...more] = await reads(most);
    assert.deepEqual([scan?.events.length, scan?.latestLedger, "cut" in (scan ?? {}), more.length], [613, 30_000, false, 0]);
  }
});

test("a crowded ledger is read whole also when the RPC refuses to read on from its last event", async () => {
  // Seen on testnet on 2026-12-22: the RPC refuses some requests over 10,000
  // ledgers, and one from a cursor always goes over that many.
  const paid = [...crowd(1050, 450), recordedTransfer(9000)];
  const refusing = (transfers: RecordedEvent[], fits = Infinity) => {
    const server = rpcOf([[1, 20_000]], transfers);
    const answer = server.getEvents.bind(server);
    server.getEvents = async (ask) => {
      if (ask.endLedger === undefined || ask.startLedger === undefined || ask.endLedger - ask.startLedger > 5000) throw tooExpensive();
      return answer({ ...ask, limit: Math.min(ask.limit ?? fits, fits) });
    };
    return server;
  };
  const scan = await fetchEvents(refusing(paid), [transfersTo(VAULT)], 1000);
  assert.deepEqual(scan.events.map((one) => one.id), paid.map((one) => one.id));
  assert.equal(scan.latestLedger, 20_000);

  const upTo = await fetchEvents(refusing([...crowd(1050, 450), recordedTransfer(1051)]), [transfersTo(VAULT)], 1000, 1050);
  assert.deepEqual([upTo.events.length, upTo.events.at(-1)?.ledger], [450, 1050], "that ledger and no other");

  // More than one answer holds, by count or by size: what was not read is an error, never the end.
  await assert.rejects(fetchEvents(refusing(crowd(1050, 10_001)), [transfersTo(VAULT)], 1000), /processing limit/);
  await assert.rejects(fetchEvents(refusing(paid, 100), [transfersTo(VAULT)], 1000), /processing limit/);
});

// The same report (KONTRAK-01, BAYAR-05): an RPC can also end a page for its
// size, with fewer events than were asked for and its newest ledger at the tip.
test("a page the RPC cut for its size is read on from, not taken for the end of the window", async () => {
  const paid = [recordedTransfer(1010), ...crowd(1050, 5), recordedTransfer(1060), recordedTransfer(1090)];
  for (const fits of [1, 2, 3, 7]) {
    const server = rpcOf([[1, 1100]], paid);
    const answer = server.getEvents.bind(server);
    server.getEvents = (ask) => answer({ ...ask, limit: Math.min(ask.limit ?? fits, fits) });
    const scan = await fetchEvents(server, [transfersTo(VAULT)], 1000);
    assert.deepEqual(scan.events.map((one) => one.id), paid.map((one) => one.id), `${fits} on a page`);
    assert.equal(scan.latestLedger, 1100);
  }
});

test("a crowded ledger is read on from the RPC's own cursor, and an RPC that ignores it is an error", async () => {
  const paid = [...crowd(1050, 450), recordedTransfer(1060)];
  const server = rpcOf([[1, 1100]], paid);
  const answer = server.getEvents.bind(server);
  // An RPC whose cursors are not event ids: a full page is still a cut one.
  server.getEvents = async (ask) => {
    if (ask.cursor !== undefined) assert.match(ask.cursor, /^after /);
    const page = await answer(ask.cursor === undefined ? ask : { ...ask, cursor: ask.cursor.slice("after ".length) });
    return { ...page, cursor: `after ${page.cursor}` };
  };
  const scan = await fetchEvents(server, [transfersTo(VAULT)], 1000);
  assert.deepEqual(scan.events.map((one) => one.id), paid.map((one) => one.id));

  server.getEvents = (ask) => answer({ filters: ask.filters, startLedger: 1050, endLedger: 1101, limit: ask.limit ?? 200 });
  await assert.rejects(fetchEvents(server, [transfersTo(VAULT)], 1000), /same events of ledger 1050 twice/);
});

// Reported on 2026-12-22 (R3HY-01): any contract can name the vault in a
// `transfer` event and put data in it that the SDK refuses to decode. One such
// event ended every read over its ledger.
test("an event that does not decode is left out, and the read goes on", async () => {
  const entry = (key: xdr.ScVal) => new xdr.ScMapEntry({ key, val: xdr.ScVal.scvU32(1) });
  const twice = xdr.ScVal.scvMap([entry(nativeToScVal(1, { type: "u32" })), entry(nativeToScVal(1n, { type: "u64" }))]).toXDR("base64");
  const foreign = recordedTransfer(1050);
  for (const odd of [{ ...foreign, value: twice }, { ...foreign, topics: [...foreign.topics, twice] }]) {
    const scan = await fetchEvents(rpcOf([[1, 1100]], [odd, recordedTransfer(1070)]), [transfersTo(VAULT)], 1000);
    assert.deepEqual([scan.latestLedger, scan.events.map((one) => one.ledger)], [1100, [1070]]);
  }
});

// Found on 2026-12-22 (CRITIC-01): a made-up token can also put a number there
// that no mux id can be. Asking the vault for that invoice threw, in every pass.
test("a number that does not fit a mux id names no invoice", () => {
  const muxOf = (id: unknown) => parseTransfer(event({ data: { amount: 1n, to_muxed_id: id } }))?.muxId;
  for (const id of [0n, 1n, MAX_INVOICE_ID]) assert.equal(muxOf(id), id);
  for (const id of [-1n, MAX_INVOICE_ID + 1n, -(2n ** 127n), 2n ** 255n]) assert.equal(muxOf(id), null);
});

// --- what a node knew when it answered ----------------------------------------

/** A chain whose every simulation is refused with contract error `code` by a node at `ledger`. */
function refusedAt(ledger: number, code: number): Chain {
  const key = Keypair.random().publicKey();
  const server = {
    getAccount: async () => new Account(key, "1"),
    getLatestLedger: async () => ({ closeTime: "1800000000" }),
    simulateTransaction: async () => ({ _parsed: true, id: "1", latestLedger: ledger, events: [], error: `HostError: Error(Contract, #${code})\nmore` }),
  };
  return Object.assign(new Chain("https://rpc.invalid"), { server });
}

test("a contract's refusal says how far the node was that gave it", async () => {
  const chain = refusedAt(1098, 12);
  const refused = (error: unknown) => error instanceof ContractError && error.code === 12 && error.ledger === 1098;
  await assert.rejects(chain.read(VAULT, "cursor"), refused);
  await assert.rejects(new Vault(chain, VAULT).settle(Keypair.random(), { toid: 1099n << 32n, event: 0 }, 1n, 100n), refused);
});

// Found on 2026-12-22 (BAYAR-02): a node that is behind does not know the
// newest invoices, and its "not found" was taken for the network's.
test("there is no such invoice only when a node says so that had got to the ledger asked about", async () => {
  const vault = new Vault(refusedAt(1096, 4), VAULT);
  assert.equal(await vault.invoice(2n), null);
  assert.equal(await vault.invoice(2n, 1096), null);
  await assert.rejects(vault.invoice(2n, 1097), (error) => error instanceof ContractError && error.ledger === 1096);
});
