/**
 * Makes published order proofs (`proof.ts`). Node only: the shop's operator
 * runs it, on purpose, for an order that may be shown in public.
 *
 * Every field of a proof is picked here by name from what the shop's server
 * answers for the order. Nothing is copied over as a whole, so a field the
 * shop adds later is not published until someone lists it here and in the
 * reader. The order's own id goes in only through a one-way hash.
 */
import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";

import { parseSettlement, positionKey, type Invoice, type RawEvent, type Transfer } from "../../sdk/src/index.ts";
import { readPaidEvent, type Order, type OrderView } from "./orders.ts";
import { FIXTURE_NETWORK, parseProofs, PROOFS_SCHEMA, type FixtureLedger, type MerchantRecord, type OrderProof, type Proofs } from "./proof.ts";

const digest = (...parts: string[]) => createHash("sha256").update(["waybill-order-proof/1", ...parts].join("|")).digest("hex").slice(0, 24);

/**
 * The public id of an order's proof. It is a hash of the order's own id, so
 * the same order always has the same proof, and the proof's id leads back to
 * no order: whoever holds it can read the proof and nothing else.
 */
export const orderProofId = (orderId: string) => `o${digest("order", orderId)}`;
/** The id of a proof that is of the ledger alone: one invoice of one vault on one network. */
export const ledgerProofId = (network: string, vault: string, invoice: bigint) => `l${digest("ledger", network, vault, invoice.toString())}`;
/** The id of a simulated example, by its name. It does not change when the example is made again. */
export const fixtureProofId = (name: string) => `s${digest("fixture", name)}`;

/**
 * The id a simulated proof gives its vault. It is made from a phrase, has
 * the form of a contract id and is nobody's: the lab runs its fixtures under
 * the id of a real example vault, and a simulation must not point at one.
 */
export const FIXTURE_VAULT = StrKey.encodeContract(createHash("sha256").update("waybill-order-proof/1|a vault made of fixtures").digest());

/** The name the simulated example goes by. Its id is made from it. */
export const EXAMPLE = "two-payments";

/** The shop's record of an order, as a proof says it. A simulation names no transaction. */
export function merchantRecordOf(order: OrderView, recordedAt: string, simulated = false): MerchantRecord {
  const event = order.delivery === null ? null : readPaidEvent(order.delivery.body);
  return {
    product: order.product,
    currency: order.currency,
    asked: order.amount,
    state: order.state,
    entitlements: order.entitlements,
    deliveries: order.attempts,
    acknowledgedAt: order.delivery?.receivedAt ?? order.review?.at ?? null,
    fulfilledAt: order.fulfilledAt,
    review: order.review?.reason ?? null,
    event:
      event === null
        ? null
        : { id: event.id, tx: simulated ? null : event.tx, ledger: event.ledger, paidAt: event.paidAt, asked: event.amount, net: event.net, fee: event.fee },
    recordedAt,
  };
}

/**
 * Why an order of the shop's state cannot be published, or null when it can.
 * Read from the state alone, before anything is written: only a shipped
 * order, whose stored paid event names this state's vault and the order's
 * own invoice, asset and amount. An order does not record its vault, so a
 * shop.json from another set-up than its orders would otherwise give a
 * proof that names one vault and another vault's payment.
 */
export function publishProblem(order: Order, vault: string): "not-shipped" | "no-event" | "other-vault" | "other-invoice" | "other-asset" | "other-amount" | null {
  if (order.fulfilledAt === null) return "not-shipped";
  const event = order.delivery === null ? null : readPaidEvent(order.delivery.body);
  if (event === null) return "no-event";
  if (event.vault !== vault) return "other-vault";
  if (event.invoice !== order.invoice) return "other-invoice";
  if (event.asset !== order.asset) return "other-asset";
  if (event.amount !== order.amount) return "other-amount";
  return null;
}

/** The proof of an order of the shop's, on the network its vault is on. Its ledger side is read by whoever opens it. */
export function orderProof(order: OrderView, network: string, recordedAt: string): OrderProof {
  return {
    id: orderProofId(order.id),
    basis: "testnet",
    network,
    vault: order.vault,
    invoice: order.invoice,
    asset: order.asset,
    merchant: merchantRecordOf(order, recordedAt),
    fixture: null,
  };
}

/** A proof of the ledger alone: an invoice no shop order stands behind. */
export function ledgerProof(network: string, vault: string, invoice: bigint, asset: string): OrderProof {
  return { id: ledgerProofId(network, vault, invoice), basis: "testnet", network, vault, invoice: invoice.toString(), asset, merchant: null, fixture: null };
}

/** What a simulated vault holds about one invoice, as a fixture keeps it. */
export function fixtureLedgerOf(invoiceId: bigint, invoice: Invoice, events: RawEvent[], transfers: Transfer[], feeBps: number): FixtureLedger {
  const paid = events.find((event) => event.topics[0] === "invoice_paid" && event.topics[1] === invoiceId);
  const data = (paid?.data ?? {}) as Record<string, unknown>;
  return {
    feeBps,
    invoice: {
      status: invoice.status,
      asked: invoice.amount.toString(),
      received: invoice.received.toString(),
      refunded: invoice.refunded.toString(),
      paidOut: invoice.paidOut.toString(),
    },
    transfers: transfers
      .filter((transfer) => transfer.muxId === invoiceId)
      .map((transfer) => ({ position: positionKey(transfer.position), ledger: transfer.ledger, amount: transfer.amount.toString() })),
    settlements: events.flatMap((event) => {
      const settlement = parseSettlement(event);
      if (settlement === null || settlement.invoiceId !== invoiceId) return [];
      return [{ position: event.id, reports: positionKey(settlement.reported), ledger: event.ledger, amount: settlement.amount.toString() }];
    }),
    paid: paid === undefined ? null : { ledger: paid.ledger, at: paid.ledgerClosedAt, net: String(data.net), fee: String(data.fee), payout: String(data.payout) },
  };
}

/** A simulated example: an order of a shop run on one machine over a vault made of fixtures. */
export function fixtureProof(
  name: string,
  order: OrderView,
  ledger: { invoice: Invoice; events: RawEvent[]; transfers: Transfer[]; feeBps: number },
  recordedAt: string,
): OrderProof {
  return {
    id: fixtureProofId(name),
    basis: "fixture",
    network: FIXTURE_NETWORK,
    vault: FIXTURE_VAULT,
    invoice: order.invoice,
    asset: order.asset,
    merchant: merchantRecordOf(order, recordedAt, true),
    fixture: fixtureLedgerOf(BigInt(order.invoice), ledger.invoice, ledger.events, ledger.transfers, ledger.feeBps),
  };
}

/** The list with `proof` in it: in place of the one with its id, or added. Simulated examples first, then by id. */
export function withProof(proofs: Proofs, proof: OrderProof): Proofs {
  const rest = proofs.proofs.filter((one) => one.id !== proof.id);
  const order = (one: OrderProof) => `${one.basis === "fixture" ? 0 : 1}${one.id}`;
  return { schema: PROOFS_SCHEMA, proofs: [...rest, proof].sort((a, b) => (order(a) < order(b) ? -1 : 1)) };
}

/** The file's text. What is written is what the reader gives back, so nothing it would refuse can be written. */
export const proofsText = (proofs: Proofs) => `${JSON.stringify(parseProofs(JSON.parse(JSON.stringify(proofs))), null, 2)}\n`;

export const emptyProofs = (): Proofs => ({ schema: PROOFS_SCHEMA, proofs: [] });
