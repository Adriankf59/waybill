import { encodeMuxedContractAddress, StrKey } from "@stellar/stellar-sdk";

/** Largest invoice number a mux id can carry. */
export const MAX_INVOICE_ID = 2n ** 64n - 1n;

/**
 * The deposit address of an invoice: the vault's contract id with the invoice
 * number as mux id (a `W…` address, CAP-84).
 *
 * Invoice numbers start at 1. Mux id 0 is left for transfers that belong to no
 * invoice, so it is refused here.
 */
export function depositAddress(vaultId: string, invoiceId: bigint): string {
  if (!StrKey.isValidContract(vaultId)) {
    throw new Error(`Not a contract id: ${vaultId}`);
  }
  if (invoiceId < 1n || invoiceId > MAX_INVOICE_ID) {
    throw new Error(`Invoice number out of range: ${invoiceId}`);
  }
  return encodeMuxedContractAddress(vaultId, invoiceId.toString());
}
