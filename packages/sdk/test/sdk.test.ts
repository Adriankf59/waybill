import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, extractBaseAddress, Keypair, nativeToScVal, Networks, type rpc, xdr } from "@stellar/stellar-sdk";

import {
  addToRecording,
  comparePositions,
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

/** A transfer into the vault as the network encodes it, in `ledger`. */
function recordedTransfer(ledger: number, amount = 250000000n, muxId = 1n): RecordedEvent {
  const symbol = (text: string) => nativeToScVal(text, { type: "symbol" }).toXDR("base64");
  const value = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: nativeToScVal("amount", { type: "symbol" }), val: nativeToScVal(amount, { type: "i128" }) }),
    new xdr.ScMapEntry({ key: nativeToScVal("to_muxed_id", { type: "symbol" }), val: nativeToScVal(muxId, { type: "u64" }) }),
  ]);
  return {
    id: `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-0000000000`,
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
 */
function rpcOf(health: [oldest: number, latest: number][], transfers: RecordedEvent[] = [], reach: number[] = []): rpc.Server {
  const answers = [...health];
  const nodes = [...reach];
  return {
    getHealth: async () => {
      const [oldestLedger, latestLedger] = (answers.length > 1 ? answers.shift() : answers[0]) as [number, number];
      return { oldestLedger, latestLedger };
    },
    getEvents: async (ask: { filters: { contractIds?: string[] }[]; startLedger: number; endLedger: number; limit: number }) => {
      const latestLedger = nodes.shift() ?? ask.endLedger;
      const events = (ask.filters[0]?.contractIds === undefined ? transfers : [])
        .filter((one) => one.ledger >= ask.startLedger && one.ledger < ask.endLedger && one.ledger <= latestLedger)
        .slice(0, ask.limit)
        .map((one) => ({
          ...one,
          contractId: { contractId: () => one.contractId },
          topic: one.topics.map((topic) => xdr.ScVal.fromXDR(topic, "base64")),
          value: xdr.ScVal.fromXDR(one.value, "base64"),
        }));
      return { events, latestLedger };
    },
  } as unknown as rpc.Server;
}

const written = (recording: Recording) => parseRecording(JSON.parse(JSON.stringify(recording)));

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
    if ((ask.endLedger ?? 0) - (ask.startLedger ?? 0) > 5000) throw Object.assign(new Error("too much at once"), { code: -32001 });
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
