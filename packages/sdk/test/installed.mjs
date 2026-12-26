// `npm run sdk:smoke` runs this with plain Node, in a folder of its own where
// `waybill-sdk` was installed from its tarball: the package's three calls, by
// the names a shop imports them under. Nothing here reaches a network. The
// paid event is a real one, invoice 3 of the live demo shop's vault, as
// testnet's RPC served it; the RPC that serves it here is a stand-in.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import * as sdk from "waybill-sdk";
import { signWebhook, verifyWebhook } from "waybill-sdk/server";

const { Chain, depositAddress, paidSince } = sdk;

const VAULT = "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
/** The event with which the vault opened that invoice, six minutes before it was paid. */
const OPENED = "0027460994393485312-0000000000";
const PAID = {
  id: "0027461337990914048-0000000003",
  ledger: 6393841,
  ledgerClosedAt: "2026-12-23T02:27:42Z",
  txHash: "36b668deaf872d857bd1e1dcb6561a4039a0bd8081952f4b6c169fe5ee649ac3",
};
const TOPICS = ["AAAADwAAAAxpbnZvaWNlX3BhaWQ=", "AAAABQAAAAAAAAAD"];
const VALUE =
  "AAAAEQAAAAEAAAADAAAADwAAAANmZWUAAAAACgAAAAAAAAAAAAAAAAAHoSAAAAAPAAAAA25ldAAAAAAKAAAAAAAAAAAAAAAABe4/4AAAAA8AAAAGcGF5b3V0AAAAAAASAAAAAAAAAAABfnLrNdsp5hifSONAfu5rSut7TmhJ8HEaeo2DtZZB3Q==";

// --- an address for every order ----------------------------------------------

const address = depositAddress(VAULT, 3n);
assert.equal(address, "WAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODEAAAAAAAAAAAANHLQ");
console.log(`depositAddress  invoice 3 is paid at ${address}`);

// --- what was paid while the shop was down ------------------------------------

const chain = new Chain("https://rpc.invalid");
const latestLedger = PAID.ledger + 100;
const decoded = (text) => xdr.ScVal.fromXDR(text, "base64");
Object.assign(chain.server, {
  getHealth: async () => ({ oldestLedger: 1, latestLedger }),
  getEvents: async ({ startLedger, endLedger }) => ({
    events: PAID.ledger < startLedger || PAID.ledger >= endLedger ? [] : [{ ...PAID, contractId: { contractId: () => VAULT }, topic: TOPICS.map(decoded), value: decoded(VALUE) }],
    latestLedger,
    cursor: "",
  }),
});
// The vault's own word that the invoice is paid. Without it no event counts.
const invoice = { asset: XLM, amount: 100_000_000n, received: 100_000_000n, refunded: 0n, paid_out: 100_000_000n, expires_at: 0n, meta_hash: Buffer.alloc(32), status: ["Paid"] };
chain.readAt = async () => ({ value: nativeToScVal(invoice), ledger: latestLedger });

const { events, gap } = await paidSince(chain, VAULT, OPENED);
assert.equal(gap, null);
assert.deepEqual(events, [
  {
    id: PAID.id,
    type: "invoice.paid",
    vault: VAULT,
    invoice: "3",
    asset: XLM,
    amount: "100000000",
    net: "99500000",
    fee: "500000",
    payout: "GAAX44XLGXNSTZQYT5EOGQD65ZVUV233JZUET4DRDJ5I3A5VSZA536SP",
    ledger: PAID.ledger,
    tx: PAID.txHash,
    paidAt: PAID.ledgerClosedAt,
  },
]);
const [event] = events;
console.log(`paidSince       invoice ${event.invoice} was paid at ${event.paidAt}, in ${event.tx.slice(0, 12)}…`);

// --- the same event, brought by a webhook ---------------------------------------

const secret = "a secret of this test alone";
const body = JSON.stringify(event);
const header = signWebhook(secret, Math.floor(Date.now() / 1000), body);
assert.deepEqual(verifyWebhook(header, body, secret), event);
assert.equal(verifyWebhook(header, body.replace('"3"', '"4"'), secret), null, "a changed body");
assert.equal(verifyWebhook(header, body, "another secret"), null, "another secret");
assert.equal(verifyWebhook(undefined, body, secret), null, "no signature");
console.log("verifyWebhook   takes the same event signed, and not with a changed body, another secret or no signature");

// --- the package itself ---------------------------------------------------------

// A browser gets the main entry. What needs Node stands apart from it, and nothing else can be reached into.
const files = readdirSync("node_modules/waybill-sdk/dist").filter((file) => file.endsWith(".js"));
assert.deepEqual(files.filter((file) => /from "node:/.test(readFileSync(`node_modules/waybill-sdk/dist/${file}`, "utf8"))), ["server.js"]);
assert.equal("verifyWebhook" in sdk, false);
await assert.rejects(import("waybill-sdk/dist/chain.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
console.log(`waybill-sdk     ${files.length} modules, and only waybill-sdk/server needs Node`);
