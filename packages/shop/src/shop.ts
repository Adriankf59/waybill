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
 *   429  as 401, from an address that has sent too many of those already.
 *
 * So a 2xx always means "on disk", never "seen". A change is made on a copy
 * of the books, the copy is written, and only then does it count: when the
 * write fails, the books in memory are as they were.
 *
 * Anyone may ask for an order, so what can be had has limits, and none of
 * them is one that a single visitor can use up for the others
 * (`allowance.ts`). A request is read and checked before it counts against
 * what visitors share. The books are bounded too: unpaid orders make room
 * for new ones, and shipped ones move to files of their own (`shelf.ts`).
 * Whoever is refused is told until when, and the log says so. A page in a
 * browser may order only when it is one of the shop's own site.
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
import { signedByWaybill } from "../../sdk/src/server.ts";
import { networkOf, type Rate, type Refusal, Shares, visitorOf } from "./allowance.ts";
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
} from "./orders.ts";
import type { ShopKeys } from "./setup.ts";
import { Shelf } from "./shelf.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** How long an order's invoice can be paid. */
const VALID_FOR_SECONDS = 3600;
/** Requests for an order per client, whatever is in them. */
const ORDERS_PER_MINUTE = 6;
/**
 * Orders for one visitor, and for all of them together. Each is a transaction
 * the shop pays for and an entry in its vault, and what the book has room for
 * follows from these numbers (`LIMITS` in `orders.ts`): change them together.
 */
export const ORDERS_EACH: Rate = { many: 30, perMs: DAY_MS };
export const ORDERS_ALL: readonly [hour: Rate, day: Rate] = [
  { many: 240, perMs: HOUR_MS },
  { many: 500, perMs: DAY_MS },
];
/** Invoices are opened one at a time; past this many waiting, new orders are turned away. */
const MAX_WAITING = 8;
/** Webhooks per client whose signature does not check out. */
const FORGERIES_PER_MINUTE = 60;
/**
 * Repeats of one event that are counted. Whoever holds an order's link can
 * read the signed event there and send it again, and each count writes the
 * whole book. Past this many a repeat is acknowledged and changes nothing.
 */
const REPEATS_COUNTED = 20;
/** Presses of the outage switch per client. */
const SWITCHES_PER_MINUTE = 20;
/** Orders the server may be switched off for, by one visitor and by all of them together: each can hold up the deliveries behind it. */
export const OUTAGES_EACH: Rate = { many: 8, perMs: HOUR_MS };
export const OUTAGES_ALL: readonly [hour: Rate] = [{ many: 40, perMs: HOUR_MS }];
/** How often the log says that a limit turns people away, for each limit. */
const SAY_AGAIN_MS = MINUTE_MS;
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
  /** Origin of the site whose pay page the orders link to, and whose pages may place them. */
  site: string;
  /** Other origins that site is opened under, as with `npm run dev`. */
  origins?: string[];
  /**
   * Nobody but this machine can reach the shop, as with `npm run dev`. Then
   * there is one visitor and nobody to share with, and that one may have as
   * much of everything as all visitors together.
   */
  local?: boolean;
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
/** A line as the log may hold it: an order's id is its buyer's key to the order, so it is cut there. */
const withoutIds = (line: string) => line.replace(/[0-9a-f]{32}/g, (id) => `${id.slice(0, 8)}…`);

/** The origin of a site, as a browser names it. */
function originOf(site: string): string {
  const url = URL.canParse(site) ? new URL(site) : null;
  // Of anything else the origin is the word "null", and so it is of a page that a browser keeps from having one.
  if (url === null || !/^https?:$/.test(url.protocol)) throw new Error(`"${site}" is not the address of a site: write it with https:// or http://`);
  return url.origin;
}

/** What a visitor is told, in the site's two languages. Said here and not on the page, because only the shop knows its limits. */
type Words = readonly [english: string, indonesian: string];

/** A request that is answered with a no. What it says is safe to send back. */
class BadRequest extends Error {
  readonly inIndonesian?: string;

  constructor(
    words: string | Words,
    readonly status = 400,
    /** Milliseconds until it is worth asking again, where that is known. */
    readonly waitMs?: number,
  ) {
    super(typeof words === "string" ? words : words[0]);
    if (typeof words !== "string") this.inIndonesian = words[1];
  }
}

/** A wait, as the end of "Try again …" and of "Coba lagi …". */
function inWords(ms: number): Words {
  const minutes = Math.ceil(ms / MINUTE_MS);
  if (minutes <= 1) return ["in a minute", "dalam semenit"];
  if (minutes < 120) return [`in ${minutes} minutes`, `dalam ${minutes} menit`];
  const hours = Math.ceil(ms / HOUR_MS);
  return [`in ${hours} hours`, `dalam ${hours} jam`];
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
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
  /** The site whose pages may place orders, under every address it is opened at. */
  const origins = new Set([options.site, ...(options.origins ?? [])].map(originOf));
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
  /** The shipped orders the book has no more room for. */
  const shelf = new Shelf(join(options.stateDir, "shop-shipped"));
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
   * shipped already, which `settle` puts right when the files are read. An
   * order that is put away is on the shelf before it leaves the book: after a
   * crash it is in both places, and never in none.
   */
  function commit<T>(change: (draft: Book) => T): T {
    const draft = book.clone();
    const result = change(draft);
    for (const order of draft.putAway()) shelf.put(order);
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
  const orderOf = (id: string) => book.get(id) ?? shelf.get(id);
  const viewOf = (order: Order) =>
    orderView(order, vault.id, options.site, { review: book.reviewOf(order), failed: failed.get(order.invoice) ?? 0, outage: outages.get(order.id) });

  /* -------------------------------------------------- what can be had here */

  const ordersHad = new Shares(options.local === true ? ORDERS_ALL[1] : ORDERS_EACH, ORDERS_ALL);
  // Or every restart would hand the day's orders out again. One from a clock that was ahead counts as of now.
  for (const order of book.list()) ordersHad.recall(Math.min(Date.parse(order.createdAt), now()));
  const outagesHad = new Shares(options.local === true ? OUTAGES_ALL[0] : OUTAGES_EACH, OUTAGES_ALL);

  /** When the log last named each limit, and how many it has turned away since. */
  const named = new Map<string, { at: number; since: number }>();
  /**
   * Turns someone away. The log says what was in the way: at once, and while
   * it goes on once a minute, so that a flood does not bury everything else.
   */
  function turnAway(what: string, words: string | Words, status: number, waitMs?: number): never {
    const last = named.get(what);
    if (last !== undefined && Math.abs(now() - last.at) < SAY_AGAIN_MS) last.since += 1;
    else {
      log(`Turned away: ${what}${last !== undefined && last.since > 0 ? ` (and ${last.since} more since this was last said)` : ""}`);
      named.set(what, { at: now(), since: 0 });
    }
    throw new BadRequest(words, status, waitMs);
  }

  /** The same, for what visitors share. `own` is what to tell one who has had as many as one may, and `all` anybody else. */
  function refuse(what: string, { why, many, perMs, waitMs }: Refusal, own: Words, all: Words): never {
    const [soon, segera] = inWords(waitMs);
    const [english, indonesian] = why === "own" ? own : all;
    const limit = `${many} ${perMs === HOUR_MS ? "an hour" : "a day"}`;
    const reason =
      why === "own"
        ? `one visitor has had the ${limit} that one may have`
        : `the ${limit} for all visitors together are ${why === "none" ? "used up, and nobody gets one" : "nearly used up, and only who has had none lately still gets one"}`;
    turnAway(`${what}: ${reason}`, [`${english} Try again ${soon}.`, `${indonesian} Coba lagi ${segera}.`], 429, waitMs);
  }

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

  /** What a request orders, checked against what the shop sells. Takes nothing of what visitors share. */
  function wantedOf(body: Record<string, unknown>) {
    const product = productOf(body.product);
    if (product === undefined) throw new BadRequest("No such product");
    const { currency } = body;
    if (!isCurrency(currency)) throw new BadRequest("currency must be USDC or XLM");
    const asset = assets[currency];
    if (asset === undefined) throw new BadRequest(`This shop does not take ${currency} on this network`);
    return { product, currency, asset, amount: product.prices[currency] };
  }

  async function createOrder({ product, currency, asset, amount }: ReturnType<typeof wantedOf>, visitor: string): Promise<Order> {
    if (waiting >= MAX_WAITING) turnAway(`an order: ${MAX_WAITING} are waiting for their invoice already`, ["The shop is busy; try again in a moment", "Toko sedang sibuk; tunggu sebentar, lalu coba lagi"], 503);
    const refusal = ordersHad.take(visitor, now());
    if (refusal !== null) {
      refuse(
        "an order",
        refusal,
        [`This shop opens ${refusal.many} orders a day for one internet connection, and yours has had them.`, `Toko ini membuka ${refusal.many} pesanan sehari untuk satu koneksi internet, dan jatah koneksi Anda sudah terpakai.`],
        ["The orders this shop opens for all its visitors together are used up for now.", "Jatah pesanan toko untuk semua pengunjung sedang habis."],
      );
    }
    // Before the invoice is opened: an invoice whose order could not be kept would be a bill nobody can deliver on.
    if (book.full(now())) {
      ordersHad.giveBack(visitor, now());
      turnAway("an order: the book is full of unpaid orders that may not go yet", ["The shop's order book is full; try again later", "Buku pesanan toko sedang penuh; coba lagi nanti"], 503);
    }

    // The details stay off-chain. The vault stores their hash, and the pay
    // page shows them only if the text it is given hashes to the same value.
    const details = JSON.stringify({ v: 1, merchant, description: product.name });
    const metaHash = createHash("sha256").update(details).digest();
    const opened = await inTurn(() => issue({ asset, amount, metaHash })).catch((error: unknown) => {
      log(`No invoice was opened for ${product.name}, ${currency}: ${firstLine(error)}`);
      // Trouble of the network's is not the visitor's: this one does not count.
      ordersHad.giveBack(visitor, now());
      throw new BadRequest(["Stellar did not open an invoice for this order, so there is nothing to pay. Try again in a minute", "Stellar tidak membuka invoice untuk pesanan ini, jadi tidak ada yang perlu dibayar. Coba lagi dalam semenit"], 503);
    });

    const order: Order = {
      id: randomBytes(16).toString("hex"),
      product: product.id,
      currency,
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
    log(`Order ${order.id.slice(0, 8)}… is invoice ${order.invoice}: ${product.name}, ${currency}, counted for a visitor from ${networkOf(visitor)}`);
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
  function switchServer(order: Order, off: boolean, visitor: string) {
    const outage = outages.get(order.id);
    if (!off) {
      if (outage !== undefined) outage.on = false;
      return;
    }
    if (outage?.on === true) return;
    if (order.fulfilledAt !== null || book.reviewOf(order) !== undefined) {
      throw new BadRequest(["The shop has been told about this order already", "Toko sudah diberi tahu tentang pesanan ini"], 409);
    }
    if (outage !== undefined && outage.refused.length >= OUTAGE_REFUSALS) {
      throw new BadRequest(["The shop has been offline for this order long enough: other orders wait behind it", "Toko sudah cukup lama mati untuk pesanan ini: pesanan lain menunggu di belakangnya"], 409);
    }
    // An order that had its outage already is not a new one.
    const refusal = outage === undefined ? outagesHad.take(visitor, now()) : null;
    if (refusal !== null) {
      refuse(
        "a press of the outage switch",
        refusal,
        [`The shop was taken offline ${refusal.many} times in the last hour from your internet connection, as often as one may.`, `Server toko sudah ${refusal.many} kali dimatikan dari koneksi internet Anda dalam sejam terakhir, sebanyak yang diizinkan.`],
        ["The shop was taken offline too often in the last hour.", "Server toko sudah terlalu sering dimatikan dalam sejam terakhir."],
      );
    }
    outages.set(order.id, { on: true, refused: outage?.refused ?? [] });
    log(`Order ${order.id.slice(0, 8)}…: its buyer switched the server off for it`);
  }

  /**
   * Whether a good event is old news: it has shipped its order, and need not
   * be written down once more. Either it was repeated often enough, or the
   * order is on the shelf, where only shipped ones are.
   */
  function isOldNews(event: PaidEvent): boolean {
    if (event.vault !== vault.id) return false;
    const delivery = book.byInvoice(event.invoice)?.delivery;
    return shelf.holds(event.invoice) || (delivery?.eventId === event.id && delivery.times > REPEATS_COUNTED);
  }

  /** Takes a webhook and says what to answer. See the top of this file for what each answer means. */
  function receive(signature: string | undefined, body: string): number {
    if (!signedByWaybill(signature, body, options.keys.webhookSecret, { now: now() })) return 401;
    const event = readPaidEvent(body);
    if (event === null) {
      log("A signed webhook that is not an invoice.paid event this shop acts on; acknowledged and dropped");
      return 204;
    }
    if (turnedAway(event)) return 503;
    if (isOldNews(event)) return 204;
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
    });
    response.end(file.body);
  }

  /* --------------------------------------------------------------- requests */

  const orderRequests = new RateLimiter(ORDERS_PER_MINUTE, MINUTE_MS);
  const presses = new RateLimiter(SWITCHES_PER_MINUTE, MINUTE_MS);
  const forgeries = new RateLimiter(FORGERIES_PER_MINUTE, MINUTE_MS);
  const trustProxy = options.trustProxy ?? process.env.WAYBILL_TRUST_PROXY === "1";
  const clientOf = (request: IncomingMessage): string => {
    const forwarded = request.headers["x-real-ip"];
    const address = trustProxy && typeof forwarded === "string" && forwarded !== "" ? forwarded : request.socket.remoteAddress;
    return clientKey(address ?? "unknown");
  };

  /**
   * Whether a page of another site is asking. A browser names the origin of
   * the page with every POST, and no script can change that; whoever calls
   * without a browser names none. A page of the shop's own site that is on
   * another port, as with `npm run dev`, is told that it may read the answer.
   */
  function askedFromElsewhere(request: IncomingMessage, response: ServerResponse): boolean {
    const { origin } = request.headers;
    response.setHeader("Vary", "Origin");
    if (origin === undefined) return false;
    if (!origins.has(origin)) return true;
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Waybill-Signature");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    return false;
  }

  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      const elsewhere = askedFromElsewhere(request, response);
      if (request.method === "OPTIONS") return send(response, 204, {});
      if (request.method === "GET" && path === "/shop-api/catalog") return send(response, 200, catalog);
      if (request.method === "POST" && elsewhere) {
        turnAway(`a page of another site than ${[...origins].join(" or ")}, which is the one this shop was started for`, ["Orders are placed from the shop's own page", "Pesanan hanya bisa dibuat dari halaman toko ini sendiri"], 403);
      }

      if (request.method === "POST" && path === "/shop-api/orders") {
        const client = clientOf(request);
        if (!orderRequests.take(client, now())) {
          turnAway(`an order: one client asked more than ${ORDERS_PER_MINUTE} times a minute`, ["Too many orders; wait a little and try again", "Terlalu banyak pesanan; tunggu sebentar, lalu coba lagi"], 429, MINUTE_MS / ORDERS_PER_MINUTE);
        }
        // Read and checked first: a request that orders nothing uses up nothing of what visitors share.
        const wanted = wantedOf(await readFields(request, "Send product and currency"));
        return send(response, 201, viewOf(await createOrder(wanted, visitorOf(client))));
      }

      if (request.method === "POST" && path === "/shop-api/webhook") {
        const body = await readBody(request, MAX_WEBHOOK_BYTES);
        const status = receive(request.headers["waybill-signature"] as string | undefined, body);
        if (status === 204) return send(response, 204, {});
        // Only these count. The service tells every shop from one address, and a stranger can have it bring theirs here.
        if (status === 401 && !forgeries.take(clientOf(request), now())) {
          turnAway(`a webhook: one client sent more than ${FORGERIES_PER_MINUTE} a minute whose signature does not check out`, "Too many requests", 429, MINUTE_MS / FORGERIES_PER_MINUTE);
        }
        if (status === 503) response.setHeader("Retry-After", "5");
        return send(response, status, { error: status === 401 ? "The signature does not check out" : "Not stored; send it again" });
      }

      const switched = /^\/shop-api\/orders\/([0-9a-f]{32})\/outage$/.exec(path);
      if (request.method === "POST" && switched?.[1] !== undefined) {
        const client = clientOf(request);
        if (!presses.take(client, now())) {
          turnAway(`a press of the outage switch: one client pressed more than ${SWITCHES_PER_MINUTE} times a minute`, ["Too many requests; wait a little and try again", "Terlalu banyak permintaan; tunggu sebentar, lalu coba lagi"], 429, MINUTE_MS / SWITCHES_PER_MINUTE);
        }
        const { on } = await readFields(request, "Send on, true or false");
        if (typeof on !== "boolean") throw new BadRequest("Send on, true or false");
        // Looked up after the body was read: an order object from before may be of books that were replaced since.
        const order = orderOf(switched[1]);
        if (order === undefined) return send(response, 404, { error: "No such order" });
        switchServer(order, on, visitorOf(client));
        return send(response, 200, viewOf(order));
      }

      const match = /^\/shop-api\/orders\/([0-9a-f]{32})(\/download)?$/.exec(path);
      if (request.method === "GET" && match?.[1] !== undefined) {
        const order = orderOf(match[1]);
        if (order === undefined) return send(response, 404, { error: "No such order" });
        if (match[2] !== undefined) return download(order, response);
        return send(response, 200, viewOf(order));
      }
      send(response, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof BadRequest) {
        if (error.waitMs !== undefined) response.setHeader("Retry-After", String(Math.ceil(error.waitMs / 1000)));
        return send(response, error.status, { error: error.message, inIndonesian: error.inIndonesian });
      }
      // Network, RPC and disk trouble stays in the log: its text is no business of the caller's.
      log(withoutIds(`Request ${request.method} ${(request.url ?? "").slice(0, 200)} failed: ${firstLine(error)}`));
      if (!response.headersSent) send(response, 500, { error: "Something went wrong; try again", inIndonesian: "Ada yang tidak beres; coba lagi" });
    }
  });
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  // `||`, because to a server an empty address means every one there is.
  const host = options.host || "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, resolve);
  });
  const port = (server.address() as AddressInfo).port;
  log(`Shop for vault ${vault.id} listening on ${host}:${port}${trustProxy ? ", counting clients by X-Real-IP" : ""}; checkout key ${invoicer.publicKey()}`);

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
