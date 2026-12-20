// Step 5. Deduplicate. A delivery is repeated until it is answered 2xx, and
// an answer lost on the way back repeats one this server already took. So
// the same event can arrive twice. Its `id` never changes.
//
// The decision is a pure function: what one arrival means for one order.
import type { PaidEvent } from "./3-receive-webhook.ts";

/** The buyer's right to what they paid for. */
export interface Entitlement {
  /** The event that paid for it. */
  event: string;
  grantedAt: string;
  /** How often that event has arrived. Only the first arrival granted anything. */
  received: number;
}

export interface Order {
  /** Invoice number in the shop's vault, as text. */
  invoice: string;
  product: string;
  /** What the shop asked for: the token contract and the amount in its smallest unit. */
  asset: string;
  amount: string;
  /** One per order, set once. */
  entitlement: Entitlement | null;
}

export type Decision = "grant" | "duplicate" | "no-order" | "mismatch";

export function decide(order: Order | undefined, shopVault: string, event: PaidEvent): Decision {
  if (order === undefined) return "no-order";
  // Signed is not enough: the event has to be about what this shop asked for.
  if (event.vault !== shopVault || event.asset !== order.asset || event.amount !== order.amount) return "mismatch";
  // Granted already, by this event or by any other: an order is paid for once.
  if (order.entitlement !== null) return "duplicate";
  return "grant";
}
