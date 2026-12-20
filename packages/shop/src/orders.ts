/**
 * The demo shop's books, free of the network so they can be tested: what it
 * sells, how an order is kept, and the checks a shop makes on a webhook
 * before believing it (is it signed, is it whole, and is it about what the
 * shop asked for).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";

import type { PaidEvent } from "../../reconciler/src/webhook.ts";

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
export const MAX_AGE_SECONDS = 300;

/** Whether `header` is the service's signature over `body` under `secret`, made a moment ago. */
export function signedByWaybill(header: string | undefined, body: string, secret: string, nowSeconds: number): boolean {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? "");
  if (match?.[1] === undefined || match[2] === undefined) return false;
  if (Math.abs(nowSeconds - Number(match[1])) > MAX_AGE_SECONDS) return false;
  const expected = createHmac("sha256", secret).update(`${match[1]}.${body}`).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], "hex"));
}

const isText = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const UNITS = /^\d{1,39}$/;

/**
 * The event in a webhook's body, or null when the body is not a whole
 * `invoice.paid` event. Every field is checked, because some of them end up
 * in the file the buyer downloads.
 */
export function readPaidEvent(body: string): PaidEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const event = raw as Record<string, unknown>;
  if (event.type !== "invoice.paid") return null;
  if (!isText(event.id, /^\d{1,24}-\d{1,10}$/) || !isText(event.invoice, /^\d{1,20}$/)) return null;
  if (typeof event.vault !== "string" || !StrKey.isValidContract(event.vault)) return null;
  if (typeof event.asset !== "string" || !StrKey.isValidContract(event.asset)) return null;
  if (!isText(event.amount, UNITS) || !isText(event.net, UNITS) || !isText(event.fee, UNITS)) return null;
  if (!isText(event.payout, /^[GCM][A-Z2-7]{55,68}$/)) return null;
  if (typeof event.ledger !== "number" || !Number.isInteger(event.ledger) || event.ledger < 0) return null;
  if (!isText(event.tx, /^[0-9a-f]{64}$/)) return null;
  if (!isText(event.paidAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/)) return null;
  return {
    id: event.id,
    type: "invoice.paid",
    vault: event.vault,
    invoice: event.invoice,
    asset: event.asset,
    amount: event.amount,
    net: event.net,
    fee: event.fee,
    payout: event.payout,
    ledger: event.ledger,
    tx: event.tx,
    paidAt: event.paidAt,
  };
}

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

/** The shop's orders, newest last. Past `max` the oldest are forgotten, so the file on disk stays small. */
export class Orders {
  private readonly byId = new Map<string, Order>();
  private readonly idByInvoice = new Map<string, string>();

  constructor(
    private readonly max: number,
    initial: Order[] = [],
  ) {
    for (const order of initial) this.add(order);
  }

  add(order: Order) {
    this.byId.set(order.id, order);
    this.idByInvoice.set(order.invoice, order.id);
    while (this.byId.size > this.max) {
      const oldest = this.byId.values().next().value;
      if (oldest === undefined) break;
      this.byId.delete(oldest.id);
      this.idByInvoice.delete(oldest.invoice);
    }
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

/** What the buyer's browser is told about an order. */
export interface OrderView extends Order {
  vault: string;
  /** The hosted pay page for this invoice, which is also its receipt once paid. */
  payLink: string;
  /** Path of the file, once the order is paid for. */
  download: string | null;
}

export function orderView(order: Order, vault: string, site: string): OrderView {
  const payLink = new URL("/pay/", site);
  payLink.searchParams.set("vault", vault);
  payLink.searchParams.set("id", order.invoice);
  payLink.searchParams.set("d", Buffer.from(order.details).toString("base64url"));
  return {
    ...order,
    vault,
    payLink: payLink.toString(),
    download: order.fulfilledAt === null ? null : `/shop-api/orders/${order.id}/download`,
  };
}
