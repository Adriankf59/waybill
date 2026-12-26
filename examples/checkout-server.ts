// A shop's checkout, as small as it gets: it opens an invoice for every order
// and tells the shop when the order is paid.
//
// The server holds only the vault's invoicer key. That key can open invoices
// and nothing else: it cannot refund, withdraw, or change where money goes.
//
// An order names a product and never a price. The prices are in this file: an
// invoice for whatever the caller cared to pay would show as paid like any
// other.
//
// There is no login here, so it listens on this machine alone. Run it behind
// your shop's own backend, which keeps the invoice's number with its order.
// Open to the internet, anyone who finds it can open invoices on your vault,
// and each one is a transaction this key pays for.
//
//   WAYBILL_INVOICER_SECRET=S... npx tsx examples/checkout-server.ts <vault id>
//
//   POST /orders       {"product": "icons"}
//   GET  /orders/<n>   where invoice n stands
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { Asset, Keypair } from "@stellar/stellar-sdk";

import { Chain, depositAddress, held, Vault } from "../packages/sdk/src/index.ts";

/** Not a port of `npm run dev`: its site shows the pay page that this server's orders link to, so the two run side by side. */
const PORT = Number(process.env.PORT ?? 8792);
const HOST = process.env.WAYBILL_HOST || "127.0.0.1";
const SITE = process.env.WAYBILL_SITE ?? "http://localhost:5173";
const MERCHANT = process.env.WAYBILL_MERCHANT ?? "Studio Laras";
const VALID_FOR_SECONDS = 3600;
const MAX_ORDER_CHARS = 1024;

interface Product {
  name: string;
  /** What it costs, in XLM's smallest unit: XLM has seven decimals. */
  price: bigint;
}

/** What this shop sells. A real one asks its own catalogue. */
const PRODUCTS = new Map<unknown, Product>([
  ["icons", { name: "Shipping icon set", price: 12_5000000n }], // 12.5 XLM
  ["label", { name: "Parcel label template", price: 15_0000000n }], // 15 XLM
]);

const [vaultId] = process.argv.slice(2);
const secret = process.env.WAYBILL_INVOICER_SECRET;
if (vaultId === undefined || secret === undefined) {
  throw new Error("Usage: WAYBILL_INVOICER_SECRET=S... npx tsx examples/checkout-server.ts <vault id>");
}

const chain = new Chain();
const vault = new Vault(chain, vaultId);
const invoicer = Keypair.fromSecret(secret);
const XLM = Asset.native().contractId(chain.networkPassphrase);

/** The product an order names, or undefined when it names none that is sold here. */
function productIn(text: string): Product | undefined {
  try {
    const order: unknown = JSON.parse(text);
    return typeof order === "object" && order !== null && "product" in order ? PRODUCTS.get(order.product) : undefined;
  } catch {
    return undefined;
  }
}

// Every invoice is a transaction from the same account, and an account sends
// one transaction at a time. Orders that arrive together wait their turn. Past
// this many a new one is turned away, for every one costs this key a fee.
const MAX_WAITING = 8;
let waiting = 0;
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  waiting += 1;
  const run = last.then(job).finally(() => {
    waiting -= 1;
  });
  last = run.catch(() => undefined);
  return run;
}

async function createOrder({ name, price }: Product) {
  // The details stay off-chain. The vault stores their hash, and the pay page
  // shows them only if the text in the link hashes to the same value.
  const details = JSON.stringify({ v: 1, merchant: MERCHANT, description: name });

  const { invoiceId } = await inTurn(() =>
    vault.issueInvoice(invoicer, {
      asset: XLM,
      amount: price,
      expiresAt: BigInt(Math.floor(Date.now() / 1000) + VALID_FOR_SECONDS),
      metaHash: createHash("sha256").update(details).digest(),
    }),
  );

  const payLink = new URL("/pay/", SITE);
  payLink.searchParams.set("vault", vault.id);
  payLink.searchParams.set("id", invoiceId.toString());
  payLink.searchParams.set("d", Buffer.from(details).toString("base64url"));
  return {
    invoice: Number(invoiceId),
    address: depositAddress(vault.id, invoiceId),
    payLink: payLink.toString(),
  };
}

async function orderStatus(number: bigint) {
  const invoice = await vault.invoice(number);
  if (invoice === null) return null;
  return {
    invoice: Number(number),
    status: invoice.status,
    // Paid means the money is already at the merchant's payout address.
    paid: invoice.status === "Paid",
    due: invoice.amount.toString(),
    held: held(invoice).toString(),
  };
}

const server = createServer(async (request, response) => {
  const reply = (status: number, body: unknown) => {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(`${JSON.stringify(body)}\n`);
  };
  // All of it in one `try`: what an async handler lets through ends the whole server.
  try {
    const path = request.url?.split("?")[0] ?? "";
    if (request.method === "POST" && path === "/orders") {
      let text = "";
      for await (const chunk of request) {
        text += chunk;
        // An order is one short field. Stop reading anything much longer.
        if (text.length > MAX_ORDER_CHARS) return reply(413, { error: "Too long for an order" });
      }
      const product = productIn(text);
      if (product === undefined) return reply(400, { error: `product must be one of: ${[...PRODUCTS.keys()].join(", ")}` });
      if (waiting >= MAX_WAITING) return reply(503, { error: "Too many orders at once. Try again in a moment." });
      return reply(201, await createOrder(product));
    }
    // Up to 19 digits: as many as always fit the vault's numbers.
    const match = /^\/orders\/(\d{1,19})$/.exec(path);
    if (request.method === "GET" && match?.[1] !== undefined) {
      const status = await orderStatus(BigInt(match[1]));
      return status === null ? reply(404, { error: "No such order" }) : reply(200, status);
    }
    reply(404, { error: "Not found" });
  } catch (error) {
    // Whoever asked hears that it failed. Why is for this server's own log.
    console.error("A request failed:", error instanceof Error ? error.message.split("\n")[0] : error);
    if (!response.headersSent) reply(500, { error: "That did not work. The reason is in the checkout server's log." });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Checkout for vault ${vault.id} on http://${HOST}:${PORT}`);
  console.log(`Signing invoices as ${invoicer.publicKey()}`);
});
