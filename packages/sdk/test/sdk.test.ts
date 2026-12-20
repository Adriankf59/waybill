import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, extractBaseAddress, Keypair, nativeToScVal, Networks, xdr } from "@stellar/stellar-sdk";

import {
  addToRecording,
  comparePositions,
  contractErrorCode,
  covers,
  depositAddress,
  emptyRecording,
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
  webhookProof,
  type RawEvent,
  type RecordedEvent,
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
