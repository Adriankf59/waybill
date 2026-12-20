// Step 2. What the customer pays with: the invoice's own deposit address,
// and a link to the hosted pay page for anyone who would rather click.
import { depositAddress } from "../../packages/sdk/src/index.ts";

/** `site` is where the Waybill pay page is served; `details` is the text step 1 hashed. */
export function checkoutLink(site: string, vaultId: string, invoiceId: bigint, details: string) {
  const payLink = new URL("/pay/", site);
  payLink.searchParams.set("vault", vaultId);
  payLink.searchParams.set("id", invoiceId.toString());
  // The pay page shows this text only if it hashes to what the vault stores,
  // so a link that was edited on the way cannot show another shop or order.
  payLink.searchParams.set("d", Buffer.from(details).toString("base64url"));

  return {
    invoice: invoiceId.toString(),
    // Computed, not fetched: the vault's ID with the invoice number packed
    // into it. An ordinary transfer to it is a payment of this invoice.
    address: depositAddress(vaultId, invoiceId),
    payLink: payLink.toString(),
  };
}
