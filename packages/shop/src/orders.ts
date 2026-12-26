/**
 * The demo shop's books, free of the network so they can be tested: what it
 * sells, how an order is kept, and the checks a shop makes on a webhook
 * before believing it (is it signed, is it whole, and is it about what the
 * shop asked for).
 */
import { StrKey } from "@stellar/stellar-sdk";

import { readPaidEvent, type PaidEvent } from "../../sdk/src/index.ts";
import { signedByWaybill as signed, WEBHOOK_TOLERANCE_SECONDS } from "../../sdk/src/server.ts";

// Every field of a paid event is checked before it is believed, because some of them end up in the file the buyer downloads.
export { readPaidEvent };

export type Currency = "USDC" | "XLM";
export const CURRENCIES: readonly Currency[] = ["USDC", "XLM"];

export interface Product {
  id: string;
  /** English name: it goes into the invoice's description. */
  name: string;
  /** Price in each currency, in its smallest unit (seven decimals). */
  prices: Record<Currency, bigint>;
}

/** Small files, small prices: a test wallet can buy all of them. */
export const PRODUCTS: readonly Product[] = [
  { id: "icons", name: "Shipping icon set", prices: { USDC: 20_000_000n, XLM: 100_000_000n } },
  { id: "label", name: "Parcel label template", prices: { USDC: 30_000_000n, XLM: 150_000_000n } },
  { id: "stamp", name: "Paid stamp", prices: { USDC: 50_000_000n, XLM: 250_000_000n } },
];

export const productOf = (id: unknown): Product | undefined => PRODUCTS.find((product) => product.id === id);
export const isCurrency = (value: unknown): value is Currency => CURRENCIES.includes(value as Currency);

/** A webhook as the shop's server got it, kept so the order page can show it. */
export interface Delivery {
  /** Id of the event. The same for every repeat of it. */
  eventId: string;
  receivedAt: string;
  /** The `Waybill-Signature` header, as it arrived. */
  signature: string;
  /** The body, as it arrived. */
  body: string;
  /** How often this event arrived. Only the first one ships the order. */
  times: number;
}

export interface Order {
  /** Random, and the buyer's key to the order: whoever knows it may read the order and fetch the file. */
  id: string;
  product: string;
  currency: Currency;
  /** Token contract the invoice is in. */
  asset: string;
  /** Smallest units, as text. */
  amount: string;
  /** Invoice number in the shop's vault, as text. */
  invoice: string;
  /** The invoice's own deposit address. */
  address: string;
  /** The invoice's details: the text whose hash the vault stores. */
  details: string;
  /** The transaction in which the checkout key opened the invoice. */
  openTx: string;
  createdAt: string;
  expiresAt: string;
  delivery: Delivery | null;
  /** When the file was released. Set by a verified webhook, never by the buyer's browser. */
  fulfilledAt: string | null;
}

/** How old a delivery may be. Stops someone who saw one from sending it again much later. */
export const MAX_AGE_SECONDS = WEBHOOK_TOLERANCE_SECONDS;

/** The SDK's check of a webhook's signature, on a clock that is given in seconds. */
export const signedByWaybill = (header: string | undefined, body: string, secret: string, nowSeconds: number): boolean =>
  signed(header, body, secret, { now: nowSeconds * 1000 });

const isText = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const UNITS = /^\d{1,39}$/;

/**
 * What a verified event did to an order:
 * - `fulfilled`: the order was paid just now, and its file is released;
 * - `repeat`: the order already was; the event is counted and nothing else;
 * - `unknown`: the shop has no order for that invoice;
 * - `mismatch`: the event names another vault, asset or amount than the shop
 *   asked for, so nothing is released.
 */
export type Outcome = "fulfilled" | "repeat" | "unknown" | "mismatch";

/** Applies an event whose signature was checked to the order it is about. */
export function applyPaid(
  order: Order | undefined,
  shopVault: string,
  event: PaidEvent,
  received: { at: string; signature: string; body: string },
): Outcome {
  if (order === undefined) return "unknown";
  if (event.vault !== shopVault || event.invoice !== order.invoice) return "mismatch";
  if (event.asset !== order.asset || event.amount !== order.amount) return "mismatch";
  if (order.delivery !== null) {
    order.delivery.times += 1;
    return "repeat";
  }
  order.delivery = { eventId: event.id, receivedAt: received.at, signature: received.signature, body: received.body, times: 1 };
  order.fulfilledAt = received.at;
  return "fulfilled";
}

/**
 * Why a verified event did not ship an order.
 * - `no-order`: the shop has no order for that invoice (yet). It waits, and
 *   ships the order if one for that invoice turns up.
 * - `other-vault`, `other-asset`, `other-amount`: the event does not name
 *   what the shop asked for. Nothing is released, and it stays for review.
 */
export type ReviewReason = "no-order" | "other-vault" | "other-asset" | "other-amount";

/**
 * A verified event that could not be applied when it came. Kept on disk, so
 * that an answer of 2xx to the sender is never the only trace of it.
 */
export interface InboxEntry {
  /** Network, vault and event id: the same id from another vault or network is another event. */
  key: string;
  /** `waiting` for an order to match it; `review` when it contradicts the order it names. */
  status: "waiting" | "review";
  reason: ReviewReason;
  event: PaidEvent;
  /** The header and the body as they arrived, for the order's record once it is matched. */
  signature: string;
  body: string;
  firstAt: string;
  lastAt: string;
  /** How often this event arrived. */
  times: number;
}

export const eventKey = (network: string, vault: string, eventId: string) => `${network}|${vault}|${eventId}`;

export interface BookLimits {
  /** Unpaid orders past their grace that are still kept. More than this, and the oldest of them go. */
  keepClosed: number;
  /** How long after its invoice expired an unpaid order is kept, while there is room: a payment made in time can be reported late. */
  graceMs: number;
  /** Unpaid orders at most. Past this the ones that expired longest ago go before their grace is over. */
  maxUnpaid: number;
  /** But none that expired less than this ago. When all of them are younger than that, no new order is taken. */
  leastGraceMs: number;
  /** Shipped orders in the book. The ones before them are put away (`putAway`), and none is ever dropped. */
  keepShipped: number;
  /** Events held for a match or for review at most. Past this an event is refused, so the sender keeps it. */
  maxInbox: number;
}

const DAY_MS = 86_400_000;

/**
 * The RPC serves a week of events, so that is how late a paid event can still
 * be delivered; a day more for slack.
 *
 * The book is written as a whole on every change, so what it may hold is what
 * a change may cost. The shop takes 500 orders a day (`shop.ts`), so within
 * the two days for which every unpaid one is surely kept there are far fewer
 * than 3,000, whoever orders: strangers who never pay cannot fill it.
 */
export const LIMITS: BookLimits = {
  keepClosed: 300,
  graceMs: 8 * DAY_MS,
  maxUnpaid: 3000,
  leastGraceMs: 2 * DAY_MS,
  keepShipped: 1000,
  maxInbox: 500,
};

/** How many orders one change puts away at most: each is a file to write. */
const PUT_AWAY_AT_ONCE = 50;

/** The book cannot take what it was given without dropping something it must keep. */
export class BookFull extends Error {}

/** What a verified event did: shipped an order, repeated one already shipped, or was kept for a match or for review. */
export interface Taken {
  outcome: "fulfilled" | "repeat" | "waiting" | "review";
  reason?: ReviewReason;
  order?: Order;
}

/**
 * The shop's books: its orders, newest last, and the events it could not
 * apply. An order is shipped at most once by construction: its entitlement
 * is the one `fulfilledAt` it carries, set by the first event that matches
 * it and never by a second.
 *
 * Nothing here touches a disk. The server changes a copy (`clone`), writes
 * the copy, and only then takes it as the truth.
 */
export class Book {
  private readonly byId = new Map<string, Order>();
  private readonly idByInvoice = new Map<string, string>();
  private readonly inbox = new Map<string, InboxEntry>();

  constructor(
    readonly shop: { network: string; vault: string },
    orders: Order[] = [],
    inbox: InboxEntry[] = [],
    readonly limits: BookLimits = LIMITS,
  ) {
    for (const order of orders) this.enter(order);
    for (const entry of inbox) this.inbox.set(entry.key, entry);
  }

  /** A copy that shares nothing with this book. */
  clone(): Book {
    return new Book(this.shop, structuredClone(this.list()), structuredClone(this.entries()), this.limits);
  }

  get(id: string): Order | undefined {
    return this.byId.get(id);
  }

  byInvoice(invoice: string): Order | undefined {
    const id = this.idByInvoice.get(invoice);
    return id === undefined ? undefined : this.byId.get(id);
  }

  list(): Order[] {
    return [...this.byId.values()];
  }

  entries(): InboxEntry[] {
    return [...this.inbox.values()];
  }

  /** The event that contradicts this order, if there is one. */
  reviewOf(order: Order): InboxEntry | undefined {
    return this.entries().find((entry) => entry.status === "review" && entry.event.vault === this.shop.vault && entry.event.invoice === order.invoice);
  }

  private enter(order: Order) {
    this.byId.set(order.id, order);
    this.idByInvoice.set(order.invoice, order.id);
  }

  private remove(order: Order) {
    this.byId.delete(order.id);
    this.idByInvoice.delete(order.invoice);
  }

  /**
   * The unpaid orders nobody can pay any more that go to make room for
   * `more`, oldest first, and how many unpaid ones there are in all. One
   * inside its grace stays for as long as there is room for it: its payment
   * may have been made in time and be reported late.
   */
  private expendable(now: number, more: number): { unpaid: number; go: Order[] } {
    const { keepClosed, graceMs, maxUnpaid, leastGraceMs } = this.limits;
    let unpaid = 0;
    let closed = 0;
    const could: Order[] = [];
    for (const order of this.byId.values()) {
      if (order.fulfilledAt !== null) continue;
      unpaid += 1;
      const expiredFor = now - Date.parse(order.expiresAt);
      if (expiredFor > graceMs) closed += 1;
      if (expiredFor > leastGraceMs) could.push(order);
    }
    return { unpaid, go: could.slice(0, Math.max(closed - keepClosed, unpaid + more - maxUnpaid, 0)) };
  }

  /** Forgets the unpaid orders that are too many. A paid order is never forgotten. */
  prune(now: number, more = 0) {
    for (const order of this.expendable(now, more).go) this.remove(order);
  }

  /** Whether a new order would not fit. Changes nothing. */
  full(now: number): boolean {
    const { unpaid, go } = this.expendable(now, 1);
    return unpaid - go.length >= this.limits.maxUnpaid;
  }

  /** Adds an order. An event that was waiting for its invoice is applied at once. */
  add(order: Order, now: number): Taken | null {
    if (this.full(now)) throw new BookFull("the order book is full");
    this.prune(now, 1);
    this.enter(order);
    return this.match(order, new Date(now).toISOString());
  }

  /**
   * Takes the oldest shipped orders past `keepShipped` out of the book, some
   * at a time. They are not forgotten: whoever calls this keeps them
   * elsewhere (`shelf.ts`), or their buyers lose what they paid for.
   */
  putAway(): Order[] {
    const shipped = this.list().filter((order) => order.fulfilledAt !== null);
    const away = shipped.slice(0, Math.min(PUT_AWAY_AT_ONCE, Math.max(0, shipped.length - this.limits.keepShipped)));
    for (const order of away) this.remove(order);
    return away;
  }

  /** Applies every waiting event whose order is there. For after the two files were read. */
  settle(nowIso: string) {
    for (const order of this.list()) this.match(order, nowIso);
  }

  private match(order: Order, nowIso: string): Taken | null {
    let taken: Taken | null = null;
    for (const entry of this.entries()) {
      if (entry.status !== "waiting" || entry.event.vault !== this.shop.vault || entry.event.invoice !== order.invoice) continue;
      // Already applied, and only the removal from the inbox was lost.
      if (order.delivery?.eventId === entry.event.id) {
        this.inbox.delete(entry.key);
        continue;
      }
      taken = this.take(entry.event, { at: nowIso, signature: entry.signature, body: entry.body });
      if (taken.outcome === "fulfilled" && order.delivery !== null) {
        order.delivery.receivedAt = entry.firstAt;
        order.delivery.times = entry.times;
      }
    }
    return taken;
  }

  /**
   * Takes an event whose signature and shape were checked. It ships the
   * order it matches, counts as a repeat when that order is shipped already,
   * and is otherwise kept: waiting for an order, or for review.
   */
  take(event: PaidEvent, received: { at: string; signature: string; body: string }): Taken {
    const order = event.vault === this.shop.vault ? this.byInvoice(event.invoice) : undefined;
    let reason: ReviewReason | null = null;
    if (event.vault !== this.shop.vault) reason = "other-vault";
    else if (order === undefined) reason = "no-order";
    else if (order.asset !== event.asset) reason = "other-asset";
    else if (order.amount !== event.amount) reason = "other-amount";

    const key = eventKey(this.shop.network, event.vault, event.id);
    if (reason === null) {
      const outcome = applyPaid(order, this.shop.vault, event, received);
      this.inbox.delete(key);
      return { outcome: outcome === "fulfilled" ? "fulfilled" : "repeat", order };
    }

    const status = reason === "no-order" ? "waiting" : "review";
    const held = this.inbox.get(key);
    if (held !== undefined) {
      held.times += 1;
      held.lastAt = received.at;
      held.status = status;
      held.reason = reason;
    } else {
      if (this.inbox.size >= this.limits.maxInbox) throw new BookFull("too many events are waiting already");
      this.inbox.set(key, { key, status, reason, event, signature: received.signature, body: received.body, firstAt: received.at, lastAt: received.at, times: 1 });
    }
    return { outcome: status, reason, order };
  }
}

const isIsoDate = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

function parseDelivery(raw: unknown): Delivery | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { eventId, receivedAt, signature, body, times } = raw as Record<string, unknown>;
  if (typeof eventId !== "string" || !isIsoDate(receivedAt) || typeof signature !== "string" || typeof body !== "string") return null;
  return { eventId, receivedAt, signature, body, times: typeof times === "number" && times >= 1 ? Math.floor(times) : 1 };
}

/** Reads the orders file's text. An entry that is not a whole order is dropped; text that is not a list is an empty one. */
export function parseOrders(text: string): Order[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const orders: Order[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const item = entry as Record<string, unknown>;
    if (!isText(item.id, /^[0-9a-f]{32}$/) || productOf(item.product) === undefined || !isCurrency(item.currency)) continue;
    if (typeof item.asset !== "string" || !StrKey.isValidContract(item.asset)) continue;
    if (!isText(item.amount, UNITS) || !isText(item.invoice, /^\d{1,20}$/)) continue;
    if (typeof item.address !== "string" || typeof item.details !== "string" || !isText(item.openTx, /^[0-9a-f]{64}$/)) continue;
    if (!isIsoDate(item.createdAt) || !isIsoDate(item.expiresAt)) continue;
    const delivery = parseDelivery(item.delivery);
    orders.push({
      id: item.id,
      product: item.product as string,
      currency: item.currency,
      asset: item.asset,
      amount: item.amount,
      invoice: item.invoice,
      address: item.address,
      details: item.details,
      openTx: item.openTx,
      createdAt: item.createdAt,
      expiresAt: item.expiresAt,
      delivery,
      // Without the webhook that paid for it, an order is not shipped.
      fulfilledAt: delivery !== null && isIsoDate(item.fulfilledAt) ? item.fulfilledAt : null,
    });
  }
  return orders;
}

/**
 * The outage a buyer can switch on for their own order, to see what becomes
 * of a payment while the shop is down. The server then turns away the
 * webhooks about that order as it does one it cannot store.
 */
export interface Outage {
  /** Webhooks about the order are being turned away now. */
  on: boolean;
  /** When one was, each time, oldest first. */
  refused: string[];
}

/**
 * How many webhooks an outage may turn away. A vault's events are delivered
 * in order, so the ones behind this order's wait as long as it does: after
 * this many the server takes the order's webhooks again by itself. With the
 * sender's backoff that is within about a minute.
 */
export const OUTAGE_REFUSALS = 3;

/**
 * Where an order stands, as the shop's server knows it.
 * - `pending`: no payment reported yet;
 * - `retrying`: a valid event came, but the server did not store it (it could
 *   not, or it is switched off for this order) and answered so; the sender
 *   will bring it again;
 * - `fulfilled`: paid, and the file is released;
 * - `needs_review`: an event names this order's invoice but not what was
 *   asked for; nothing is released.
 */
export type OrderState = "pending" | "retrying" | "fulfilled" | "needs_review";

/** What the buyer's browser is told about an order. */
export interface OrderView extends Order {
  vault: string;
  /** The hosted pay page for this invoice, which is also its receipt once paid. */
  payLink: string;
  /** Path of the file, once the order is paid for. */
  download: string | null;
  state: OrderState;
  /** How many rights to the file this order has: none, or the one a paid order gets. Never more. */
  entitlements: 0 | 1;
  /** How often an event about this order reached the server, repeats, failed tries and the ones an outage turned away included. */
  attempts: number;
  /** The outage its buyer can switch on, and after how many refusals it ends by itself. */
  outage: Outage & { most: number };
  /** Why the order waits for a person, when it does. */
  review: { reason: ReviewReason; at: string } | null;
  /**
   * What the event that paid for it said, in the asset's smallest unit:
   * what the invoice asked, and what was really released (`net` to the
   * payout address plus `fee`). `received` is more than `asked` when the
   * payer sent too much.
   */
  paid: { asked: string; received: string; net: string; fee: string } | null;
}

/** What is known about an order beyond its own record. */
export interface OrderExtras {
  review?: InboxEntry;
  /** Tries the server could not store, since it started. */
  failed?: number;
  /** The outage its buyer switched on, since the server started. */
  outage?: Outage;
}

export function orderView(order: Order, vault: string, site: string, extras: OrderExtras = {}): OrderView {
  const payLink = new URL("/pay/", site);
  payLink.searchParams.set("vault", vault);
  payLink.searchParams.set("id", order.invoice);
  payLink.searchParams.set("d", Buffer.from(order.details).toString("base64url"));
  const outage = extras.outage ?? { on: false, refused: [] };
  const failed = (extras.failed ?? 0) + outage.refused.length;
  const review = order.fulfilledAt === null ? extras.review : undefined;
  const event = order.delivery === null ? null : readPaidEvent(order.delivery.body);
  return {
    ...order,
    vault,
    payLink: payLink.toString(),
    download: order.fulfilledAt === null ? null : `/shop-api/orders/${order.id}/download`,
    state: order.fulfilledAt !== null ? "fulfilled" : review !== undefined ? "needs_review" : failed > 0 ? "retrying" : "pending",
    entitlements: order.fulfilledAt === null ? 0 : 1,
    attempts: (order.delivery?.times ?? 0) + (review?.times ?? 0) + failed,
    outage: { on: outage.on, refused: [...outage.refused], most: OUTAGE_REFUSALS },
    review: review === undefined ? null : { reason: review.reason, at: review.lastAt },
    paid:
      event === null
        ? null
        : { asked: event.amount, received: (BigInt(event.net) + BigInt(event.fee)).toString(), net: event.net, fee: event.fee },
  };
}

/* ------------------------------------------------------------------ files */

/**
 * The orders file's text as orders. Unlike `parseOrders` it throws on
 * anything that is not a whole list of whole orders: the server must not
 * start with fewer orders than the file holds.
 */
export function readOrders(text: string): Order[] {
  const raw: unknown = JSON.parse(text);
  if (!Array.isArray(raw)) throw new Error("it is not a list of orders");
  const orders = parseOrders(text);
  if (orders.length !== raw.length) throw new Error(`${raw.length - orders.length} of its ${raw.length} orders cannot be read`);
  return orders;
}

export const ordersText = (orders: Order[]) => `${JSON.stringify(orders)}\n`;

/** The inbox file's text as entries. Throws on anything else. */
export function readInbox(text: string): InboxEntry[] {
  const raw = JSON.parse(text) as { v?: unknown; entries?: unknown };
  if (typeof raw !== "object" || raw === null || raw.v !== 1 || !Array.isArray(raw.entries)) throw new Error("it is not an inbox");
  return raw.entries.map((item: unknown, index: number) => {
    const entry = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const event = typeof entry.body === "string" ? readPaidEvent(entry.body) : null;
    const reasons: ReviewReason[] = ["no-order", "other-vault", "other-asset", "other-amount"];
    if (
      event === null ||
      typeof entry.key !== "string" ||
      (entry.status !== "waiting" && entry.status !== "review") ||
      !reasons.includes(entry.reason as ReviewReason) ||
      typeof entry.signature !== "string" ||
      !isIsoDate(entry.firstAt) ||
      !isIsoDate(entry.lastAt)
    ) {
      throw new Error(`entry ${index + 1} cannot be read`);
    }
    return {
      key: entry.key,
      status: entry.status,
      reason: entry.reason as ReviewReason,
      // Read again from the body that was signed, not from a copy beside it.
      event,
      signature: entry.signature,
      body: entry.body as string,
      firstAt: entry.firstAt,
      lastAt: entry.lastAt,
      times: typeof entry.times === "number" && entry.times >= 1 ? Math.floor(entry.times) : 1,
    };
  });
}

export const inboxText = (entries: InboxEntry[]) => `${JSON.stringify({ v: 1, entries })}\n`;
