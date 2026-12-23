// One order, as its two sides see it: the customer who pays, and the shop
// that is paid and ships.
//
// There is one model. It is made from two readings of the same invoice: what
// the ledger says (who paid what, what the vault released) and what the
// shop's own record says (what it was told, whether the file is released).
// Both views of an order are drawn from it, so they cannot disagree, and a
// reading that is not of this very invoice is left out rather than shown.
//
// No React and no network. The live order page fills it from the vault and
// the shop's server; the recovery lab fills it from a step of a recording.
import type { OrderView } from "../../packages/shop/src/orders.ts";
import type { ReviewReason, Scenario, Step } from "../../packages/shop/src/trace.ts";
import type { InvoiceView, PaidRecord } from "./data.ts";

/** Which invoice a reading is of. Two readings belong together only when all three agree. */
export interface OrderIdentity {
  network: string;
  vault: string;
  invoice: string;
}

export type LedgerStatus = "awaiting" | "partial" | "paid" | "expired" | "cancelled" | "refunded";

/** What the ledger says about the invoice. Amounts in the asset's smallest unit. */
export interface LedgerReading extends OrderIdentity {
  status: LedgerStatus;
  /** What the invoice asks. */
  asked: bigint;
  /** Counted for the invoice so far. */
  received: bigint;
  /** What the vault sent to the shop and kept as its fee. Null until it has paid out, and while that record is still being read. */
  settlement: { net: bigint; fee: bigint } | null;
}

/** What the shop's server says about the order: only what its public answer holds. */
export interface ShopRecord extends OrderIdentity {
  /** What the shop's order asks. */
  asked: bigint;
  state: "pending" | "retrying" | "fulfilled" | "needs_review";
  /** Rights to the file: none, or the one a paid order gets. */
  rights: 0 | 1;
  /** How often an event about this order reached the shop's server, repeats and failed tries included. */
  received: number;
  /** How many of those the server turned away because the order's buyer had switched it off. */
  refused: number;
  /** An event about this order is on the shop's disk: the one that shipped it, or one held for a person. */
  taken: boolean;
  review: ReviewReason | null;
  /** What the event the shop was told said was asked and released; null when none was taken, or when that is not known. */
  told: { asked: bigint; received: bigint } | null;
}

/** What the sender says, where that is known. On a live order page it is not. */
export interface SenderReading {
  /** A paid event the shop has not acknowledged. */
  owed: boolean;
  /** Tries in a row that did not get through. */
  failures: number;
  nextTryAt: number | null;
  /** Requests that never reached the shop's server, all told. */
  missed: number;
}

/**
 * Where the order stands, for both sides.
 * - `paid_pending`: the vault has paid the shop out, and the shop has not
 *   been told yet. Nothing is released.
 * - `recovered`: shipped, after deliveries that did not get through or were turned away.
 * - `review`: the shop was told something that does not match its order.
 * - `reading`: nothing is released, and the first reading of the ledger has
 *   not come back yet.
 * - `unknown`: nothing is released and the ledger could not be read, or what
 *   was read is another invoice's.
 */
export type Stage = "awaiting" | "partial" | "paid_pending" | "fulfilled" | "recovered" | "review" | "expired" | "cancelled" | "reading" | "unknown";

export type StepKey = "opened" | "payment" | "settled" | "webhook" | "shipped";
/** `fail`: tried, and not got through yet. `ended`: will not happen for this order as it stands. */
export type Mark = "done" | "now" | "todo" | "fail" | "ended";

export interface OrderModel {
  identity: OrderIdentity;
  shop: ShopRecord;
  /** The ledger's side. Null when there is no reading of this very invoice. */
  ledger: LedgerReading | null;
  /** Why there is none: the first reading is on its way, nothing could be read, or what was read is another invoice's and is not shown. */
  ledgerGap: "reading" | "unread" | "other-invoice" | null;
  sender: SenderReading | null;
  stage: Stage;
  /** Whether the customer may have the file. From the shop's record alone: a settlement opens nothing. */
  access: "locked" | "released";
  /** The ledger's invoice asks another amount than the shop's order. */
  amountsDiffer: boolean;
  /** What was paid beyond what the invoice asked, which the vault released with the rest. */
  paidOver: bigint | null;
  /** The five steps of an order, in the order they happen. */
  timeline: { key: StepKey; mark: Mark }[];
}

const sameInvoice = (a: OrderIdentity, b: OrderIdentity) => a.network === b.network && a.vault === b.vault && a.invoice === b.invoice;

function stageOf(shop: ShopRecord, ledger: LedgerReading | null, sender: SenderReading | null, gap: OrderModel["ledgerGap"]): Stage {
  // The shop's record decides what is released; the ledger never does.
  if (shop.rights === 1) return shop.refused > 0 || (sender !== null && sender.missed > 0) ? "recovered" : "fulfilled";
  if (shop.state === "needs_review") return "review";
  if (ledger === null) return gap === "reading" ? "reading" : "unknown";
  switch (ledger.status) {
    case "cancelled":
    case "refunded":
      return "cancelled";
    case "expired":
      return "expired";
    case "paid":
      return "paid_pending";
    case "partial":
      return "partial";
    case "awaiting":
      return "awaiting";
  }
}

/**
 * The model of an order from a reading of each side. `sent` says the
 * customer's own browser has just sent a payment the ledger does not show
 * yet. `pending` says there is no reading because the first one has not
 * come back, which is not the same as one that failed. A ledger reading of
 * another invoice is dropped.
 */
export function modelOf(shop: ShopRecord, reading: LedgerReading | null, sender: SenderReading | null = null, sent = false, pending = false): OrderModel {
  const ledger = reading !== null && sameInvoice(shop, reading) ? reading : null;
  const gap: OrderModel["ledgerGap"] = ledger !== null ? null : reading !== null ? "other-invoice" : pending ? "reading" : "unread";
  const closed = ledger !== null && (ledger.status === "cancelled" || ledger.status === "refunded" || ledger.status === "expired");
  const shipped = shop.rights === 1;
  // With no reading of the ledger, an event on the shop's disk still says the invoice was paid and paid out:
  // the shop keeps a paid event only once its signature checked out. A reading, when there is one, has the word.
  const paid = ledger !== null ? ledger.status === "paid" : shipped || shop.taken;
  const arrived = paid || sent || (ledger !== null && ledger.received > 0n);
  // A try that did not get through stays one after the sender is restarted and counts from nought again.
  const tried = (sender !== null && (sender.failures > 0 || sender.missed > 0)) || shop.state === "retrying";

  const marks: Mark[] = [
    "done",
    arrived ? "done" : closed ? "ended" : "now",
    paid ? "done" : closed ? "ended" : arrived ? "now" : "todo",
    // An invoice that closed unpaid has no paid event, so nothing is sent and nothing ships.
    shop.taken ? "done" : tried ? "fail" : paid ? "now" : closed ? "ended" : "todo",
    shipped ? "done" : shop.state === "needs_review" ? "ended" : shop.taken ? "now" : closed ? "ended" : "todo",
  ];
  const keys: StepKey[] = ["opened", "payment", "settled", "webhook", "shipped"];

  return {
    identity: { network: shop.network, vault: shop.vault, invoice: shop.invoice },
    shop,
    ledger,
    ledgerGap: gap,
    sender,
    stage: stageOf(shop, ledger, sender, gap),
    access: shipped ? "released" : "locked",
    amountsDiffer: ledger !== null && ledger.asked !== shop.asked,
    paidOver:
      ledger !== null && paid && ledger.received > ledger.asked
        ? ledger.received - ledger.asked
        : shop.told !== null && shop.told.received > shop.told.asked
          ? shop.told.received - shop.told.asked
          : null,
    timeline: keys.map((key, index) => ({ key, mark: marks[index] as Mark })),
  };
}

/* ---------------------------------------------------------------- a recording */

/** What a recording calls its ledger and vault: neither is on any network. */
const SIMULATED = "simulated";

/** The order at step `index` of a recorded scenario. */
export function modelOfStep(scenario: Scenario, index: number): OrderModel {
  const step = scenario.steps[index] as Step;
  const { after } = step;
  const identity: OrderIdentity = { network: SIMULATED, vault: SIMULATED, invoice: scenario.order.invoice };
  // What the vault paid out is said by the payment that covered the invoice.
  const payout = scenario.steps
    .slice(0, index + 1)
    .reverse()
    .find((one) => one.kind === "payment" && one.net !== null);
  const status: LedgerStatus =
    after.ledger.status === "Paid"
      ? "paid"
      : after.ledger.status === "Cancelled"
        ? "cancelled"
        : after.ledger.status === "Refunded"
          ? "refunded"
          : after.ledger.expired
            ? "expired"
            : after.ledger.status === "Partial"
              ? "partial"
              : "awaiting";
  return modelOf(
    {
      ...identity,
      asked: BigInt(scenario.order.amount),
      state: after.shop.state,
      rights: after.shop.rights,
      received: after.shop.received,
      // A recording's outage is made in front of the shop, so its server turns nothing away itself.
      refused: 0,
      taken: after.shop.received > 0,
      review: after.shop.review,
      told: null,
    },
    {
      ...identity,
      status,
      asked: BigInt(after.ledger.asked),
      received: BigInt(after.ledger.received),
      settlement:
        status === "paid" && payout?.kind === "payment" && payout.net !== null && payout.fee !== null
          ? { net: BigInt(payout.net), fee: BigInt(payout.fee) }
          : null,
    },
    { owed: after.sender.owed, failures: after.sender.failures, nextTryAt: after.sender.nextTryAt, missed: after.requests - after.reached },
  );
}

/* ----------------------------------------------------------------- a live order */

/** The fields of the shop's answer the model reads. All of them are in what the shop tells any holder of the order's link. */
export type PublicOrder = Pick<OrderView, "vault" | "invoice" | "amount" | "address" | "state" | "entitlements" | "attempts" | "outage" | "review" | "paid" | "fulfilledAt"> & {
  delivery: unknown;
};

/** The shop's side of a live order. A server from before `state` and its neighbours existed is read off the rest. */
export function shopRecordOf(order: PublicOrder, network: string): ShopRecord {
  const shipped = order.fulfilledAt !== null;
  return {
    network,
    vault: order.vault,
    invoice: order.invoice,
    asked: BigInt(order.amount),
    state: order.state ?? (shipped ? "fulfilled" : "pending"),
    rights: order.entitlements ?? (shipped ? 1 : 0),
    received: order.attempts ?? (order.delivery !== null ? 1 : 0),
    refused: order.outage?.refused.length ?? 0,
    taken: order.delivery !== null || (order.review ?? null) !== null,
    review: order.review?.reason ?? null,
    told: order.paid == null ? null : { asked: BigInt(order.paid.asked), received: BigInt(order.paid.received) },
  };
}

/**
 * The ledger's side of a live order, from what the pay flow read. Null while
 * nothing is read. The invoice's address carries the vault and the invoice
 * number, so a reading whose address is not the order's is of another
 * invoice: it is returned under its own name, and `modelOf` leaves it out.
 */
export function ledgerReadingOf(
  order: Pick<OrderView, "vault" | "invoice" | "address">,
  network: string,
  view: Pick<InvoiceView, "address" | "status" | "amount" | "received"> | null,
  record: Pick<PaidRecord, "net" | "fee"> | null | undefined,
): LedgerReading | null {
  if (view === null) return null;
  const ours = view.address === order.address;
  return {
    network,
    vault: ours ? order.vault : "",
    invoice: ours ? order.invoice : "",
    status: view.status,
    asked: view.amount,
    received: view.received,
    settlement: view.status === "paid" && record != null ? { net: record.net, fee: record.fee } : null,
  };
}

/* -------------------------------------------------- the shop, down for one order */

/**
 * Where an outage stands that the buyer can switch on for their own order.
 * - `offer`: nothing is paid yet, and the server can be taken offline.
 * - `off`: it is offline, and nothing is paid yet.
 * - `paying`: it is offline, and the payment is on its way through the ledger.
 * - `unheard`: it is offline, the invoice is paid, and the shop does not know.
 * - `back`: it takes webhooks again, and the sender's next try is still to come.
 * - `recovered`: the order shipped, after tries the server turned away.
 */
export type OutageStage = "offer" | "off" | "paying" | "unheard" | "back" | "recovered";

/**
 * The stage, from the same model both views are drawn from and the shop's own
 * word on the outage. Null when there is nothing to show: a payment that went
 * through with no outage, an invoice that closed, an order held for a person,
 * or a shop's server from before it could be switched off.
 */
export function outageStage(model: OrderModel, outage: OrderView["outage"] | undefined): OutageStage | null {
  if (outage === undefined) return null;
  const turnedAway = outage.refused.length > 0;
  switch (model.stage) {
    case "fulfilled":
    case "recovered":
      return turnedAway ? "recovered" : null;
    case "review":
    case "expired":
    case "cancelled":
      return null;
  }
  const mark = (key: StepKey) => model.timeline.find((step) => step.key === key)?.mark;
  // A webhook is sent for a paid invoice only, so one that was turned away says as much as the ledger does.
  const paid = turnedAway || mark("settled") === "done";
  const arrived = mark("payment") === "done" && model.stage !== "partial";
  if (outage.on) return paid ? "unheard" : arrived ? "paying" : "off";
  if (turnedAway) return "back";
  // With the payment on its way, the webhook is too: the switch would come too late to show anything.
  return paid || arrived ? null : "offer";
}

/**
 * Each webhook about the order as the shop's server answered it, oldest
 * first: the ones it turned away and the one it took. `after` is how many
 * seconds after the one before it came, by the server's own clock.
 */
export function triesOf(order: Pick<OrderView, "outage" | "delivery">): { answer: 503 | 204; after: number | null }[] {
  const tries = (order.outage?.refused ?? []).map((at) => ({ answer: 503 as 503 | 204, at: Date.parse(at) }));
  if (order.delivery !== null) tries.push({ answer: 204, at: Date.parse(order.delivery.receivedAt) });
  return tries.map((one, index) => ({ answer: one.answer, after: index === 0 ? null : Math.max(0, Math.round((one.at - (tries[index - 1]?.at ?? one.at)) / 1000)) }));
}

/* ------------------------------------------------------- which order is on screen */

/**
 * What the order page holds of the shop's answers. `order` is undefined
 * until the shop was asked, and null when it knows no such order.
 */
export interface Loaded {
  id: string;
  order: OrderView | null | undefined;
  /** The last try to ask the shop failed; what was read before is kept. */
  offline: boolean;
  /** Which of the page's questions the order on screen answers. They are numbered as they are asked, from 1. */
  asked: number;
}

export type Answer = { id: string; asked: number; order: OrderView | null } | { id: string; asked: number; failed: true };

export const opened = (id: string): Loaded => ({ id, order: undefined, offline: false, asked: 0 });

/**
 * Takes an answer of the shop's. One that is for another order than the one
 * on screen, because it was asked before the page moved on and came late,
 * changes nothing. Neither does one to a question asked before the one that
 * is answered on screen: a poll and a press of a button can overtake each
 * other, and the earlier of the two knows less.
 */
export function receive(state: Loaded, answer: Answer): Loaded {
  if (answer.id !== state.id || answer.asked < state.asked) return state;
  if ("failed" in answer) return state.offline ? state : { ...state, offline: true };
  return { id: state.id, order: answer.order, offline: false, asked: answer.asked };
}
