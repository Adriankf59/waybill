// Create an invoice and print its deposit address and pay link.
// Signed by the vault's owner: keep WAYBILL_OWNER_SECRET off shared servers.
//
//   WAYBILL_OWNER_SECRET=S... npx tsx examples/create-invoice.ts <vault id>
import { createHash } from "node:crypto";
import { Asset, Keypair } from "@stellar/stellar-sdk";

import { Chain, depositAddress, Vault } from "../packages/sdk/src/index.ts";

const SITE = process.env.WAYBILL_SITE ?? "http://localhost:5173";
const [vaultId] = process.argv.slice(2);
const secret = process.env.WAYBILL_OWNER_SECRET;
if (vaultId === undefined || secret === undefined) {
  throw new Error("Usage: WAYBILL_OWNER_SECRET=S... npx tsx examples/create-invoice.ts <vault id>");
}

const chain = new Chain();
const vault = new Vault(chain, vaultId);

// The details stay off-chain; the vault stores only their hash. The pay page
// shows them when the text in the link hashes to the same value.
const details = JSON.stringify({ v: 1, merchant: "Studio Laras", description: "Order 1042" });

const { invoiceId, receipt } = await vault.createInvoice(Keypair.fromSecret(secret), {
  asset: Asset.native().contractId(chain.networkPassphrase), // XLM
  amount: 25_0000000n, // 25 XLM
  expiresAt: BigInt(Math.floor(Date.now() / 1000) + 7 * 24 * 3600), // one week
  metaHash: createHash("sha256").update(details).digest(),
});

const link = new URL("/pay/", SITE);
link.searchParams.set("vault", vaultId);
link.searchParams.set("id", invoiceId.toString());
link.searchParams.set("d", Buffer.from(details).toString("base64url"));

console.log("invoice ", invoiceId);
console.log("tx      ", receipt.hash);
console.log("address ", depositAddress(vaultId, invoiceId));
console.log("pay link", link.toString());
