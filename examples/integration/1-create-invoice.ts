// Step 1. Open an invoice for an order.
//
// Signed by the vault's checkout key: it can open invoices and nothing else,
// so it is the one key a shop's server may hold. Every invoice it opens
// still pays out to the vault's payout address.
import { createHash } from "node:crypto";

import type { Source, Vault } from "../../packages/sdk/src/index.ts";

/** How long the customer has to pay. */
const VALID_FOR_SECONDS = 3600;

export interface NewOrder {
  /** Token contract the order is paid in. */
  asset: string;
  /** Smallest units, as a whole number: 10000000 is 1 XLM. */
  amount: bigint;
  merchant: string;
  description: string;
}

/**
 * `nowSeconds` is the ledger's clock (`await chain.now()`), not this
 * machine's: it is the one the vault compares an expiry against.
 */
export async function createInvoice(vault: Pick<Vault, "issueInvoice">, checkoutKey: Source, order: NewOrder, nowSeconds: number) {
  // The details stay off-chain; the vault stores only their hash. The pay
  // page shows them when the text in the link hashes to the same value.
  const details = JSON.stringify({ v: 1, merchant: order.merchant, description: order.description });

  const { invoiceId, receipt } = await vault.issueInvoice(checkoutKey, {
    asset: order.asset,
    amount: order.amount,
    expiresAt: BigInt(nowSeconds + VALID_FOR_SECONDS),
    metaHash: createHash("sha256").update(details).digest(),
  });
  return { invoiceId, details, tx: receipt.hash };
}
