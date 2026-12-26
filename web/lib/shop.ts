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

/** What the shop answers when it refuses. Only the shop knows its limits, so it says why in both languages. */
interface Refusal {
  error?: string;
  inIndonesian?: string;
}

async function call<T>(path: string, init?: RequestInit, timeoutMs = 8000): Promise<{ status: number; body: (T & Refusal) | null }> {
  const response = await fetch(`${SHOP}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const type = response.headers.get("content-type") ?? "";
  // A static host answering with a page means there is no shop server behind it.
  if (!type.includes("application/json")) return { status: response.status, body: null };
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : (JSON.parse(text) as T & Refusal) };
}

/** The shop's reason in the page's language, which the document names. A shop that gives it in English alone is quoted in English. */
function reasonOf(status: number, body: Refusal | null): string {
  const indonesian = typeof document !== "undefined" && document.documentElement.lang === "id" ? body?.inIndonesian : undefined;
  return indonesian ?? body?.error ?? `HTTP ${status}`;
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

/** Places an order. The shop opens an invoice for it, which takes a few seconds. Rejects with the shop's reason, in the page's language. */
export async function placeOrder(product: string, currency: Currency): Promise<OrderView> {
  const { status, body } = await call<OrderView>(
    "/shop-api/orders",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ product, currency }) },
    60_000,
  );
  if (status !== 201 || body === null) throw new Error(reasonOf(status, body));
  return body;
}

/** An order as the shop has it. Null when the shop does not know it; rejects when the shop cannot be reached. */
export async function loadOrder(id: string): Promise<OrderView | null> {
  const { status, body } = await call<OrderView>(`/shop-api/orders/${id}`);
  if (status === 404) return null;
  if (status !== 200 || body === null) throw new Error(reasonOf(status, body));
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
  if (status !== 200 || body === null) throw new Error(reasonOf(status, body));
  return body;
}

/**
 * The currencies as the storefront offers them. XLM first: the test wallet
 * has it from the start, and USDC takes it a trustline and a swap.
 */
export const CURRENCY_CHOICES: readonly Currency[] = ["XLM", "USDC"];

/**
 * The currency a link asks the storefront to start on. XLM unless it names
 * the other: `?currency=USDC`. A link only chooses; no order is placed and
 * nothing is sent until someone presses a button.
 */
export function currencyFrom(param: string | null): Currency {
  return param === "USDC" ? "USDC" : "XLM";
}

/** Whether a link asks for the outage on one press: `?run=outage`. It shows the button and its steps, and presses nothing. */
export const asksForRun = (param: string | null): boolean => param === "outage";

/** An order's page, with the run's steps on it when `run` says so. */
export const orderPath = (id: string, run = false) => `/shop/?order=${id}${run ? "&run=outage" : ""}`;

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
