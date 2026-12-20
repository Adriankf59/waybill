/**
 * The demo shop's server: a small online shop that takes payment through
 * Waybill, to show the whole way from a checkout to a shipped order.
 *
 *   GET  /shop-api/catalog               what is for sale, and which vault and key the shop uses
 *   POST /shop-api/orders {product, currency}   opens an invoice for an order
 *   GET  /shop-api/orders/<id>           where an order stands, and the webhook it was paid by
 *   GET  /shop-api/orders/<id>/download  the file, once the order is paid for
 *   POST /shop-api/webhook               where the reconciler service reports paid invoices
 *
 * It holds two secrets and nothing else: the vault's checkout key, which can
 * open invoices and do nothing more, and the signing secret of its webhook.
 * It never asks the chain whether an order is paid. An order ships when a
 * webhook says so, and a webhook is believed only when its signature checks
 * out and it names the vault, asset and amount the shop asked for.
 *
 * An order's id is random and is the buyer's key to it. There are no
 * accounts.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";

import { clientKey, RateLimiter } from "../../reconciler/src/guard.ts";
import { Chain, depositAddress, knownAssets, Vault } from "../../sdk/src/index.ts";
import { goodsFile } from "./goods.ts";
import {
  applyPaid,
  isCurrency,
  type Order,
  Orders,
  orderView,
  parseOrders,
  productOf,
  PRODUCTS,
  readPaidEvent,
  signedByWaybill,
} from "./orders.ts";
import type { ShopKeys } from "./setup.ts";

/** How long an order's invoice can be paid. */
const VALID_FOR_SECONDS = 3600;
/** Orders kept. Older ones are forgotten, their invoices stay in the vault. */
const MAX_ORDERS = 300;
/** Every order is a transaction the shop pays for: this many per client per minute, and per hour for everyone together. */
const ORDERS_PER_MINUTE = 6;
const ORDERS_PER_HOUR = 240;
/** Invoices are opened one at a time; past this many waiting, new orders are turned away. */
const MAX_WAITING = 8;
const WEBHOOKS_PER_MINUTE = 60;
const MAX_ORDER_BYTES = 256;
const MAX_WEBHOOK_BYTES = 4096;
const HEADERS_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;

export interface ShopOptions {
  port: number;
  /** Address to listen on. 127.0.0.1 unless given: a reverse proxy with TLS faces the internet. */
  host?: string;
  /** Counts clients by the `X-Real-IP` header. Only behind a proxy that sets it itself. */
  trustProxy?: boolean;
  /** Folder for the orders file. */
  stateDir: string;
  /** From `setUpShop`. */
  keys: ShopKeys;
  /** Origin of the site whose pay page the orders link to. */
  site: string;
  /** Name on the invoices. */
  merchant?: string;
  chain?: Chain;
  log?: (line: string) => void;
}

/** A request the client got wrong. Its message is safe to send back. */
class BadRequest extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Waybill-Signature",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage, max: number): Promise<string> {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > max) throw new BadRequest("Request body too large", 413);
  }
  return body;
}

export async function startShop(options: ShopOptions): Promise<{ server: Server; vault: string; stop: () => void }> {
  const log = options.log ?? console.log;
  const chain = options.chain ?? new Chain();
  const merchant = options.merchant ?? "Waybill Demo Shop";
  const vault = new Vault(chain, options.keys.vault);
  const invoicer = Keypair.fromSecret(options.keys.invoicerSecret);
  const assets = Object.fromEntries(knownAssets(chain.networkPassphrase).map((known) => [known.code, known.contract]));

  mkdirSync(options.stateDir, { recursive: true });
  const ordersFile = join(options.stateDir, "shop-orders.json");
  const orders = new Orders(MAX_ORDERS, existsSync(ordersFile) ? parseOrders(readFileSync(ordersFile, "utf8")) : []);
  const save = () => writeFileSync(ordersFile, `${JSON.stringify(orders.list())}\n`, { mode: 0o600 });

  const catalog = {
    merchant,
    vault: vault.id,
    /** The address of the only key this server holds. */
    checkoutKey: invoicer.publicKey(),
    assets,
    products: PRODUCTS.map((product) => ({
      id: product.id,
      name: product.name,
      prices: Object.fromEntries(Object.entries(product.prices).map(([code, units]) => [code, units.toString()])),
    })),
  };

  // Every invoice is a transaction from the same account, and an account
  // sends one transaction at a time. Orders that arrive together wait their turn.
  let last: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  function inTurn<T>(job: () => Promise<T>): Promise<T> {
    waiting += 1;
    const run = last.then(job, job).finally(() => {
      waiting -= 1;
    });
    last = run.catch(() => undefined);
    return run;
  }

  async function createOrder(body: { product?: unknown; currency?: unknown }): Promise<Order> {
    const product = productOf(body.product);
    if (product === undefined) throw new BadRequest("No such product");
    if (!isCurrency(body.currency)) throw new BadRequest("currency must be USDC or XLM");
    const asset = assets[body.currency];
    if (asset === undefined) throw new BadRequest(`This shop does not take ${body.currency} on this network`);
    if (waiting >= MAX_WAITING) throw new BadRequest("The shop is busy; try again in a moment", 503);

    const amount = product.prices[body.currency];
    // The details stay off-chain. The vault stores their hash, and the pay
    // page shows them only if the text it is given hashes to the same value.
    const details = JSON.stringify({ v: 1, merchant, description: product.name });
    const { invoiceId, receipt, expiresAt } = await inTurn(async () => {
      // From the ledger's clock, which is the one the vault compares against.
      const expires = BigInt((await chain.now()) + VALID_FOR_SECONDS);
      const opened = await vault.issueInvoice(invoicer, {
        asset,
        amount,
        expiresAt: expires,
        metaHash: createHash("sha256").update(details).digest(),
      });
      return { ...opened, expiresAt: expires };
    });

    const order: Order = {
      id: randomBytes(16).toString("hex"),
      product: product.id,
      currency: body.currency,
      asset,
      amount: amount.toString(),
      invoice: invoiceId.toString(),
      address: depositAddress(vault.id, invoiceId),
      details,
      openTx: receipt.hash,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Number(expiresAt) * 1000).toISOString(),
      delivery: null,
      fulfilledAt: null,
    };
    orders.add(order);
    save();
    log(`Order ${order.id.slice(0, 8)}… is invoice ${order.invoice}: ${product.name}, ${body.currency}`);
    return order;
  }

  /** Takes a webhook. Answers 2xx for anything the service need not send again. */
  function receive(signature: string | undefined, body: string): number {
    if (!signedByWaybill(signature, body, options.keys.webhookSecret, Date.now() / 1000)) return 401;
    const event = readPaidEvent(body);
    // Signed, but not an event this shop acts on: taken, so it is not sent again.
    if (event === null) return 204;
    const order = orders.byInvoice(event.invoice);
    const outcome = applyPaid(order, vault.id, event, { at: new Date().toISOString(), signature: signature ?? "", body });
    if (outcome === "fulfilled") log(`Order ${order?.id.slice(0, 8)}… is paid (invoice ${event.invoice}); its file is released`);
    else if (outcome === "mismatch") log(`A webhook for invoice ${event.invoice} does not match the order; nothing released`);
    else if (outcome === "unknown") log(`A webhook for invoice ${event.invoice}, which is no order of this shop`);
    if (outcome === "fulfilled" || outcome === "repeat") save();
    return 204;
  }

  function download(order: Order, response: ServerResponse) {
    const paid = order.delivery === null || order.fulfilledAt === null ? null : readPaidEvent(order.delivery.body);
    const file = paid === null ? null : goodsFile(order, paid);
    if (file === null) return send(response, 402, { error: "This order is not paid for yet" });
    response.writeHead(200, {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Content-Disposition": `attachment; filename="${file.name}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      // The file is a drawing. Opened straight from this origin, it may run nothing.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "Access-Control-Allow-Origin": "*",
    });
    response.end(file.body);
  }

  const perClient = new RateLimiter(ORDERS_PER_MINUTE, 60_000);
  const everyone = new RateLimiter(ORDERS_PER_HOUR, 3_600_000);
  const hooks = new RateLimiter(WEBHOOKS_PER_MINUTE, 60_000);
  const trustProxy = options.trustProxy ?? process.env.WAYBILL_TRUST_PROXY === "1";
  const clientOf = (request: IncomingMessage): string => {
    const forwarded = request.headers["x-real-ip"];
    const address = trustProxy && typeof forwarded === "string" && forwarded !== "" ? forwarded : request.socket.remoteAddress;
    return clientKey(address ?? "unknown");
  };

  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (request.method === "OPTIONS") return send(response, 204, {});
      if (request.method === "GET" && path === "/shop-api/catalog") return send(response, 200, catalog);

      if (request.method === "POST" && path === "/shop-api/orders") {
        if (!perClient.take(clientOf(request)) || !everyone.take("all")) {
          response.setHeader("Retry-After", "20");
          return send(response, 429, { error: "Too many orders; wait a little and try again" });
        }
        let body: unknown;
        try {
          body = JSON.parse(await readBody(request, MAX_ORDER_BYTES));
        } catch (error) {
          if (error instanceof BadRequest) throw error;
          throw new BadRequest("The body is not JSON");
        }
        if (typeof body !== "object" || body === null) throw new BadRequest("Send product and currency");
        const order = await createOrder(body as Record<string, unknown>);
        return send(response, 201, orderView(order, vault.id, options.site));
      }

      if (request.method === "POST" && path === "/shop-api/webhook") {
        if (!hooks.take(clientOf(request))) return send(response, 429, { error: "Too many requests" });
        const body = await readBody(request, MAX_WEBHOOK_BYTES);
        const status = receive(request.headers["waybill-signature"] as string | undefined, body);
        return status === 204 ? send(response, 204, {}) : send(response, status, { error: "The signature does not check out" });
      }

      const match = /^\/shop-api\/orders\/([0-9a-f]{32})(\/download)?$/.exec(path);
      if (request.method === "GET" && match?.[1] !== undefined) {
        const order = orders.get(match[1]);
        if (order === undefined) return send(response, 404, { error: "No such order" });
        if (match[2] !== undefined) return download(order, response);
        return send(response, 200, orderView(order, vault.id, options.site));
      }
      send(response, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof BadRequest) return send(response, error.status, { error: error.message });
      // Network and RPC trouble stays in the log: its text is no business of the caller's.
      log(`Request ${request.method} ${request.url ?? ""} failed: ${error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error)}`);
      if (!response.headersSent) send(response, 500, { error: "Something went wrong; try again" });
    }
  });
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  const host = options.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, resolve);
  });
  log(`Shop for vault ${vault.id} listening on ${host}:${options.port}; checkout key ${invoicer.publicKey()}`);

  return { server, vault: vault.id, stop: () => server.close() };
}
