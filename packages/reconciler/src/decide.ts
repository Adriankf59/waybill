import { comparePositions, type Invoice, type Position, type Transfer } from "../../sdk/src/index.ts";

export type SkipReason =
  | "nothing sent"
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
  // A token lets anyone send nothing, to any number and as often as they like.
  if (transfer.amount <= 0n) {
    return { action: "skip", reason: "nothing sent" };
  }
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

/** What the vault holds right after it refused to settle a transfer, as of the transfer's ledger or later. */
export interface AfterRefusal {
  cursor: Position | null;
  invoice: Invoice | null;
  now: number;
  /** Funds in the transfer's token that belong to no invoice. */
  unallocated: bigint;
}

/**
 * Whether a refused `settle` was the vault's own word on `transfer`, which is
 * final, or the token's, which lasts only until someone puts an account right.
 *
 * `settle` pays a covered invoice out in the same call, so the error can come
 * from the token: the payout account has no trustline for the asset, say.
 * Both contracts count their errors from 1, so the number does not tell whose
 * it is, and it is not asked for here. But every reason of the vault's own
 * shows from outside, and this looks for one.
 * Taking the token's refusal for the vault's would let a later payment
 * through, and the vault's cursor would have passed this one for good.
 */
export function refusedByVault(transfer: Transfer, after: AfterRefusal): boolean {
  if (after.cursor !== null && comparePositions(transfer.position, after.cursor) <= 0) return true;
  if (decide(transfer, after.invoice, after.now).action === "skip") return true;
  return transfer.amount > after.unallocated;
}
