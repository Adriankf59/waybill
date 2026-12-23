// The demo shop's server, as the shop page talks to it. No React here.
//
// `npm run dev` points NEXT_PUBLIC_WAYBILL_SHOP at the local shop server;
// empty means the same origin as the page, where a reverse proxy passes
// /shop-api/ on to it.
import type { Currency, OrderView } from "../../packages/shop/src/orders.ts";

export type { Currency, OrderView };

const SHOP = process.env.NEXT_PUBLIC_WAYBILL_SHOP ?? "";

export interface Catalog {
  merchant: string;
  vault: string;
  /** Address of the one key the shop's server holds. */
  checkoutKey: string;
  /** Token contract by currency code. */
  assets: Partial<Record<Currency, string>>;
  products: { id: string; name: string; prices: Record<Currency, string> }[];
}

async function call<T>(path: string, init?: RequestInit, timeoutMs = 8000): Promise<{ status: number; body: (T & { error?: string }) | null }> {
  const response = await fetch(`${SHOP}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const type = response.headers.get("content-type") ?? "";
  // A static host answering with a page means there is no shop server behind it.
  if (!type.includes("application/json")) return { status: response.status, body: null };
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : (JSON.parse(text) as T & { error?: string }) };
}

/** What the shop sells, or null when its server cannot be reached. */
export async function loadCatalog(): Promise<Catalog | null> {
  try {
    const { status, body } = await call<Catalog>("/shop-api/catalog");
    return status === 200 ? body : null;
  } catch {
    return null;
  }
}

/** Places an order. The shop opens an invoice for it, which takes a few seconds. Rejects with the shop's reason. */
export async function placeOrder(product: string, currency: Currency): Promise<OrderView> {
  const { status, body } = await call<OrderView>(
    "/shop-api/orders",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ product, currency }) },
    60_000,
  );
  if (status !== 201 || body === null) throw new Error(body?.error ?? `HTTP ${status}`);
  return body;
}

/** An order as the shop has it. Null when the shop does not know it; rejects when the shop cannot be reached. */
export async function loadOrder(id: string): Promise<OrderView | null> {
  const { status, body } = await call<OrderView>(`/shop-api/orders/${id}`);
  if (status === 404) return null;
  if (status !== 200 || body === null) throw new Error(body?.error ?? `HTTP ${status}`);
  return body;
}

/**
 * Takes the shop's server offline for one order, or brings it back. Resolves
 * with the order as the shop then has it; rejects with the shop's reason.
 */
export async function switchShop(id: string, offline: boolean): Promise<OrderView> {
  const { status, body } = await call<OrderView>(`/shop-api/orders/${id}/outage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ on: offline }),
  });
  if (status !== 200 || body === null) throw new Error(body?.error ?? `HTTP ${status}`);
  return body;
}

/**
 * The currency a link asks the storefront to start on: `?currency=XLM`.
 * USDC unless it names XLM. A link only chooses; no order is placed and
 * nothing is sent until someone presses a button.
 */
export function currencyFrom(param: string | null): Currency {
  return param === "XLM" ? "XLM" : "USDC";
}

/** Where a paid order's file is fetched from. */
export const downloadUrl = (order: OrderView) => (order.download === null ? null : `${SHOP}${order.download}`);

/**
 * Tells the shop that an order is paid, without the shop's signing secret:
 * what anyone who found the webhook's address could send. Resolves with the
 * shop's HTTP status, which is 401 when the shop does its job.
 */
export async function sendForgedWebhook(order: OrderView): Promise<number> {
  const body = JSON.stringify({
    id: "0-0",
    type: "invoice.paid",
    vault: order.vault,
    invoice: order.invoice,
    asset: order.asset,
    amount: order.amount,
    net: order.amount,
    fee: "0",
    payout: order.vault,
    ledger: 0,
    tx: "0".repeat(64),
    paidAt: new Date().toISOString(),
  });
  const response = await fetch(`${SHOP}/shop-api/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Waybill-Signature": `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}` },
    body,
    signal: AbortSignal.timeout(8000),
  });
  return response.status;
}
