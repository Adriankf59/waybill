import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, extractBaseAddress, Keypair, Networks } from "@stellar/stellar-sdk";

import {
  comparePositions,
  contractErrorCode,
  depositAddress,
  firstInvoiceLedger,
  ledgerOf,
  MAX_INVOICE_ID,
  parseEventId,
  parseSettlement,
  parseTransfer,
  provesWebhook,
  webhookProof,
  type RawEvent,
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
