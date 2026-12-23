/**
 * The demo shop's server: a small online shop that takes payment through
 * Waybill, to show the whole way from a checkout to a shipped order.
 *
 *   GET  /shop-api/catalog               what is for sale, and which vault and key the shop uses
 *   POST /shop-api/orders {product, currency}   opens an invoice for an order
 *   GET  /shop-api/orders/<id>           where an order stands, and the webhook it was paid by
 *   GET  /shop-api/orders/<id>/download  the file, once the order is paid for
 *   POST /shop-api/orders/<id>/outage {on}      switches the server off for this one order, or back on
 *   POST /shop-api/webhook               where the reconciler service reports paid invoices
 *
 * It holds two secrets and nothing else: the vault's checkout key, which can
 * open invoices and do nothing more, and the signing secret of its webhook.
 * It never asks the chain whether an order is paid. An order ships when a
 * webhook says so, and a webhook is believed only when its signature checks
 * out and it names the vault, asset and amount the shop asked for.
 *
 * What it answers a webhook with:
 *
 *   401  the signature is missing, wrong or older than five minutes. Nothing
 *        is read from the body and nothing changes.
 *   204  the event is dealt with and on disk: it shipped an order, repeated
 *        one already shipped, or is kept in the inbox (waiting for an order
 *        to match it, or for a person to look at it). Also for a signed body
 *        that is not an `invoice.paid` event this shop acts on, which is
 *        dropped: sending it again would change nothing.
 *   503  the event is good but could not be stored, or its order's buyer has
 *        switched the server off for it. Nothing was shipped, and the sender
 *        is expected to bring it again.
 *
 * So a 2xx always means "on disk", never "seen". A change is made on a copy
 * of the books, the copy is written, and only then does it count: when the
 * write fails, the books in memory are as they were.
 *
 * The outage is there so that anyone can try one on a real payment. It is a
 * demo's: it covers one order, it turns away a few webhooks and then ends by
 * itself (`OUTAGE_REFUSALS`), and it is kept in memory, so a restart ends it
 * too. It is no way past a check: a webhook is refused for it only after its
 * signature was found good.
 *
 * An order's id is random and is the buyer's key to it. There are no
 * accounts. One process serves one state folder.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";

import { clientKey, RateLimiter } from "../../reconciler/src/guard.ts";
import { readStored, writeFileAtomic } from "../../reconciler/src/store.ts";
import type { PaidEvent } from "../../reconciler/src/webhook.ts";
import { Chain, depositAddress, knownAssets, Vault } from "../../sdk/src/index.ts";
import { goodsFile } from "./goods.ts";
import {
  Book,
  BookFull,
  inboxText,
  isCurrency,
  type Order,
  ordersText,
  orderView,
  type Outage,
  OUTAGE_REFUSALS,
  productOf,
  PRODUCTS,
  readInbox,
  readOrders,
  readPaidEvent,
  signedByWaybill,
} from "./orders.ts";
import type { ShopKeys } from "./setup.ts";

/** How long an order's invoice can be paid. */
const VALID_FOR_SECONDS = 3600;
/** Every order is a transaction the shop pays for: this many per client per minute, and per hour for everyone together. */
const ORDERS_PER_MINUTE = 6;
const ORDERS_PER_HOUR = 240;
/** Invoices are opened one at a time; past this many waiting, new orders are turned away. */
const MAX_WAITING = 8;
const WEBHOOKS_PER_MINUTE = 60;
/** Presses of the outage switch per client. */
const SWITCHES_PER_MINUTE = 20;
/** Orders the server may be switched off for, per hour for everyone together: each can hold up the deliveries behind it. */
const OUTAGES_PER_HOUR = 40;
const MAX_ORDER_BYTES = 256;
const MAX_WEBHOOK_BYTES = 4096;
const HEADERS_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;

/** Opens an invoice for an order and says which number it got. */
export type Issue = (invoice: { asset: string; amount: bigint; metaHash: Buffer }) => Promise<{
  invoiceId: bigint;
  /** The transaction that opened it. */
  txHash: string;
  /** Unix seconds, by the ledger's clock. */
  expiresAt: bigint;
}>;

export interface ShopOptions {
  /** Port to listen on. 0 picks a free one; the answer says which. */
  port: number;
  /** Address to listen on. 127.0.0.1 unless given: a reverse proxy with TLS faces the internet. */
  host?: string;
  /** Counts clients by the `X-Real-IP` header. Only behind a proxy that sets it itself. */
  trustProxy?: boolean;
  /** Folder for the orders file and the inbox. */
  stateDir: string;
  /** From `setUpShop`. */
  keys: ShopKeys;
  /** Origin of the site whose pay page the orders link to. */
  site: string;
  /** Name on the invoices. */
  merchant?: string;
  chain?: Chain;
  /**
   * How an invoice is opened. The vault's checkout key does it unless a test
   * or a local replay passes its own, so that neither needs a network.
   */
  issue?: Issue;
  /** Milliseconds, as `Date.now()` gives them. A test passes a clock it moves by hand. */
  now?: () => number;
  log?: (line: string) => void;
}

const firstLine = (error: unknown) => (error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error));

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

/** A small JSON object from a request. `wants` is what to tell a client that sent anything else. */
async function readFields(request: IncomingMessage, wants: string): Promise<Record<string, unknown>> {
  const text = await readBody(request, MAX_ORDER_BYTES);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new BadRequest("The body is not JSON");
  }
  if (typeof body !== "object" || body === null) throw new BadRequest(wants);
  return body as Record<string, unknown>;
}

export async function startShop(options: ShopOptions): Promise<{ server: Server; vault: string; port: number; stop: () => Promise<void> }> {
  const log = options.log ?? console.log;
  const now = options.now ?? Date.now;
  const chain = options.chain ?? new Chain();
  const merchant = options.merchant ?? "Waybill Demo Shop";
  const vault = new Vault(chain, options.keys.vault);
  const invoicer = Keypair.fromSecret(options.keys.invoicerSecret);
  const assets = Object.fromEntries(knownAssets(chain.networkPassphrase).map((known) => [known.code, known.contract]));
  const issue: Issue =
    options.issue ??
    (async (invoice) => {
      // From the ledger's clock, which is the one the vault compares against.
      const expiresAt = BigInt((await chain.now()) + VALID_FOR_SECONDS);
      const opened = await vault.issueInvoice(invoicer, { ...invoice, expiresAt });
      return { invoiceId: opened.invoiceId, txHash: opened.receipt.hash, expiresAt };
    });

  /* ----------------------------------------------------------- the books */

  mkdirSync(options.stateDir, { recursive: true });
  const ordersFile = join(options.stateDir, "shop-orders.json");
  const inboxFile = join(options.stateDir, "shop-inbox.json");
  // A file that is there and cannot be read stops the start: an empty book
  // written over it would be the end of every order in it.
  let book = new Book(
    { network: chain.networkPassphrase, vault: vault.id },
    readStored(ordersFile, readOrders) ?? [],
    readStored(inboxFile, readInbox) ?? [],
  );
  /** What each file holds now, so that a save writes only the file that changed. */
  const written = { orders: ordersText(book.list()), inbox: inboxText(book.entries()) };
  /** Valid events the server could not store, by invoice, since it started. Shown as "retrying". */
  const failed = new Map<string, number>();
  /** The outages buyers switched on, by order. In memory only: a server that was restarted is up. */
  const outages = new Map<string, Outage>();

  /**
   * Changes the books: on a copy, which is written before it replaces the
   * books in memory. Throws when a write fails, and then nothing changed.
   *
   * The two files are two writes. The orders go first, so the worst a crash
   * between them leaves is an event still in the inbox whose order is
   * shipped already, which `settle` puts right when the files are read.
   */
  function commit<T>(change: (draft: Book) => T): T {
    const draft = book.clone();
    const result = change(draft);
    const orders = ordersText(draft.list());
    const inbox = inboxText(draft.entries());
    if (orders !== written.orders) {
      writeFileAtomic(ordersFile, orders);
      written.orders = orders;
    }
    if (inbox !== written.inbox) {
      writeFileAtomic(inboxFile, inbox);
      written.inbox = inbox;
    }
    book = draft;
    return result;
  }
  commit((draft) => draft.settle(new Date(now()).toISOString()));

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
  const viewOf = (order: Order) =>
    orderView(order, vault.id, options.site, { review: book.reviewOf(order), failed: failed.get(order.invoice) ?? 0, outage: outages.get(order.id) });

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
    // Before the invoice is opened: an invoice whose order could not be kept would be a bill nobody can deliver on.
    if (book.clone().full(now())) throw new BadRequest("The shop's order book is full; try again later", 503);

    const amount = product.prices[body.currency];
    // The details stay off-chain. The vault stores their hash, and the pay
    // page shows them only if the text it is given hashes to the same value.
    const details = JSON.stringify({ v: 1, merchant, description: product.name });
    const metaHash = createHash("sha256").update(details).digest();
    const opened = await inTurn(() => issue({ asset, amount, metaHash })).catch((error: unknown) => {
      log(`No invoice was opened for ${product.name}, ${body.currency}: ${firstLine(error)}`);
      throw new BadRequest("Stellar did not open an invoice for this order, so there is nothing to pay. Try again in a minute", 503);
    });

    const order: Order = {
      id: randomBytes(16).toString("hex"),
      product: product.id,
      currency: body.currency,
      asset,
      amount: amount.toString(),
      invoice: opened.invoiceId.toString(),
      address: depositAddress(vault.id, opened.invoiceId),
      details,
      openTx: opened.txHash,
      createdAt: new Date(now()).toISOString(),
      expiresAt: new Date(Number(opened.expiresAt) * 1000).toISOString(),
      delivery: null,
      fulfilledAt: null,
    };
    const matched = commit((draft) => draft.add(order, now()));
    log(`Order ${order.id.slice(0, 8)}… is invoice ${order.invoice}: ${product.name}, ${body.currency}`);
    if (matched?.outcome === "fulfilled") log(`Order ${order.id.slice(0, 8)}… was paid before it was on the books; its file is released`);
    return book.get(order.id) ?? order;
  }

  /** Whether a good event is turned away because its order's buyer switched the server off, and if so, writes that down. */
  function turnedAway(event: PaidEvent): boolean {
    const order = event.vault === vault.id ? book.byInvoice(event.invoice) : undefined;
    const outage = order === undefined ? undefined : outages.get(order.id);
    if (order === undefined || outage === undefined || !outage.on) return false;
    outage.refused.push(new Date(now()).toISOString());
    // The events behind this one wait with it, so the outage ends whether or not the buyer comes back to end it.
    if (outage.refused.length >= OUTAGE_REFUSALS) outage.on = false;
    log(`Order ${order.id.slice(0, 8)}… has the server switched off: a webhook for invoice ${event.invoice} was turned away (${outage.refused.length} of ${OUTAGE_REFUSALS} at most). Nothing was stored; the sender will bring it again`);
    return true;
  }

  /** Switches the server off for one order, or back on. Back on always works; off only while there is something left to turn away. */
  function switchServer(order: Order, off: boolean) {
    const outage = outages.get(order.id);
    if (!off) {
      if (outage !== undefined) outage.on = false;
      return;
    }
    if (outage?.on === true) return;
    if (order.fulfilledAt !== null || book.reviewOf(order) !== undefined) throw new BadRequest("The shop has been told about this order already", 409);
    if (outage !== undefined && outage.refused.length >= OUTAGE_REFUSALS) throw new BadRequest("The shop has been offline for this order long enough: other orders wait behind it", 409);
    if (outage === undefined && !outagesStarted.take("all", now())) throw new BadRequest("The shop was taken offline too often in the last hour; try again later", 429);
    outages.set(order.id, { on: true, refused: outage?.refused ?? [] });
    log(`Order ${order.id.slice(0, 8)}…: its buyer switched the server off for it`);
  }

  /** Takes a webhook and says what to answer. See the top of this file for what each answer means. */
  function receive(signature: string | undefined, body: string): number {
    if (!signedByWaybill(signature, body, options.keys.webhookSecret, now() / 1000)) return 401;
    const event = readPaidEvent(body);
    if (event === null) {
      log("A signed webhook that is not an invoice.paid event this shop acts on; acknowledged and dropped");
      return 204;
    }
    if (turnedAway(event)) return 503;
    try {
      const taken = commit((draft) => draft.take(event, { at: new Date(now()).toISOString(), signature: signature ?? "", body }));
      failed.delete(event.invoice);
      const name = taken.order === undefined ? "" : `Order ${taken.order.id.slice(0, 8)}… `;
      if (taken.outcome === "fulfilled") log(`${name}is paid (invoice ${event.invoice}); its file is released`);
      else if (taken.outcome === "waiting") log(`A webhook for invoice ${event.invoice}, which is no order of this shop yet; kept in the inbox`);
      else if (taken.outcome === "review") log(`${name}a webhook for invoice ${event.invoice} does not match (${taken.reason}); nothing released, kept for review`);
      return 204;
    } catch (error) {
      failed.set(event.invoice, (failed.get(event.invoice) ?? 0) + 1);
      const why = error instanceof BookFull ? error.message : "it could not be written to disk";
      log(`A webhook for invoice ${event.invoice} was not taken: ${why}. Nothing was shipped; the sender will bring it again`);
      return 503;
    }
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
  const switches = new RateLimiter(SWITCHES_PER_MINUTE, 60_000);
  const outagesStarted = new RateLimiter(OUTAGES_PER_HOUR, 3_600_000);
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
        const order = await createOrder(await readFields(request, "Send product and currency"));
        return send(response, 201, viewOf(order));
      }

      if (request.method === "POST" && path === "/shop-api/webhook") {
        if (!hooks.take(clientOf(request))) return send(response, 429, { error: "Too many requests" });
        const body = await readBody(request, MAX_WEBHOOK_BYTES);
        const status = receive(request.headers["waybill-signature"] as string | undefined, body);
        if (status === 204) return send(response, 204, {});
        if (status === 503) response.setHeader("Retry-After", "5");
        return send(response, status, { error: status === 401 ? "The signature does not check out" : "Not stored; send it again" });
      }

      const switched = /^\/shop-api\/orders\/([0-9a-f]{32})\/outage$/.exec(path);
      if (request.method === "POST" && switched?.[1] !== undefined) {
        if (!switches.take(clientOf(request), now())) {
          response.setHeader("Retry-After", "20");
          return send(response, 429, { error: "Too many requests; wait a little and try again" });
        }
        const { on } = await readFields(request, "Send on, true or false");
        if (typeof on !== "boolean") throw new BadRequest("Send on, true or false");
        // Looked up after the body was read: an order object from before may be of books that were replaced since.
        const order = book.get(switched[1]);
        if (order === undefined) return send(response, 404, { error: "No such order" });
        switchServer(order, on);
        return send(response, 200, viewOf(order));
      }

      const match = /^\/shop-api\/orders\/([0-9a-f]{32})(\/download)?$/.exec(path);
      if (request.method === "GET" && match?.[1] !== undefined) {
        const order = book.get(match[1]);
        if (order === undefined) return send(response, 404, { error: "No such order" });
        if (match[2] !== undefined) return download(order, response);
        return send(response, 200, viewOf(order));
      }
      send(response, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof BadRequest) return send(response, error.status, { error: error.message });
      // Network, RPC and disk trouble stays in the log: its text is no business of the caller's.
      log(`Request ${request.method} ${request.url ?? ""} failed: ${firstLine(error)}`);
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
  const port = (server.address() as AddressInfo).port;
  log(`Shop for vault ${vault.id} listening on ${host}:${port}; checkout key ${invoicer.publicKey()}`);

  return {
    server,
    vault: vault.id,
    port,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
