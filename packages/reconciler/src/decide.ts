import type { Invoice, Transfer } from "../../sdk/src/index.ts";

export type SkipReason =
  | "no invoice number"
  | "unknown invoice"
  | "wrong asset"
  | "invoice closed"
  | "invoice expired";

export type Decision = { action: "settle"; invoiceId: bigint } | { action: "skip"; reason: SkipReason };

/**
 * What to do with one transfer into the vault.
 *
 * `invoice` is the invoice named by the transfer's mux id, or null when the
 * vault has none with that number. `now` is the ledger clock in unix seconds.
 *
 * A skipped transfer is not lost: it stays in the vault as unallocated funds
 * that only the owner can refund or withdraw.
 */
export function decide(transfer: Transfer, invoice: Invoice | null, now: number): Decision {
  if (transfer.muxId === null || transfer.muxId === 0n) {
    return { action: "skip", reason: "no invoice number" };
  }
  if (invoice === null) {
    return { action: "skip", reason: "unknown invoice" };
  }
  // Anyone can deploy a contract that emits `transfer` events. Only the
  // invoice's own token counts.
  if (transfer.token !== invoice.asset) {
    return { action: "skip", reason: "wrong asset" };
  }
  if (invoice.status !== "Open" && invoice.status !== "Partial") {
    return { action: "skip", reason: "invoice closed" };
  }
  if (invoice.expiresAt !== 0n && BigInt(now) > invoice.expiresAt) {
    return { action: "skip", reason: "invoice expired" };
  }
  return { action: "settle", invoiceId: transfer.muxId };
}
