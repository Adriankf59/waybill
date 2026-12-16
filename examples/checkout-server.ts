// A shop's checkout, as small as it gets: it opens an invoice for every order
// and tells the shop when the order is paid.
//
// The server holds only the vault's invoicer key. That key can open invoices
// and nothing else: it cannot refund, withdraw, or change where money goes.
//
// There is no login here. Run it behind your shop's own backend, not open to
// the internet, or anyone who finds it can open invoices on your vault.
//
//   WAYBILL_INVOICER_SECRET=S... npx tsx examples/checkout-server.ts <vault id>
//
//   POST /orders       {"amount": "25.5", "description": "Order 1042"}
//   GET  /orders/<n>   where invoice n stands
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { Asset, Keypair } from "@stellar/stellar-sdk";

import { Chain, depositAddress, held, Vault } from "../packages/sdk/src/index.ts";

const PORT = Number(process.env.PORT ?? 8790);
const SITE = process.env.WAYBILL_SITE ?? "http://localhost:5173";
const MERCHANT = process.env.WAYBILL_MERCHANT ?? "Studio Laras";
const VALID_FOR_SECONDS = 3600;
const MAX_ORDER_CHARS = 1024;

const [vaultId] = process.argv.slice(2);
const secret = process.env.WAYBILL_INVOICER_SECRET;
if (vaultId === undefined || secret === undefined) {
  throw new Error("Usage: WAYBILL_INVOICER_SECRET=S... npx tsx examples/checkout-server.ts <vault id>");
}

const chain = new Chain();
const vault = new Vault(chain, vaultId);
const invoicer = Keypair.fromSecret(secret);
const XLM = Asset.native().contractId(chain.networkPassphrase);

/** "25.5" becomes 255000000n: XLM has seven decimals. */
function toUnits(text: unknown): bigint {
  const match = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(String(text));
  if (match?.[1] === undefined) throw new Error('amount must be text like "25.5"');
  const units = BigInt(match[1]) * 10_000_000n + BigInt((match[2] ?? "").padEnd(7, "0"));
  if (units === 0n) throw new Error("amount must be greater than zero");
  return units;
}

// Every invoice is a transaction from the same account, and an account sends
// one transaction at a time. Orders that arrive together wait their turn.
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const run = last.then(job, job);
  last = run.catch(() => undefined);
  return run;
}

async function createOrder(body: { amount?: unknown; description?: unknown }) {
  const amount = toUnits(body.amount);
  const description = String(body.description ?? "").slice(0, 60);
  // The details stay off-chain. The vault stores their hash, and the pay page
  // shows them only if the text in the link hashes to the same value.
  const details = JSON.stringify({ v: 1, merchant: MERCHANT, description });

  const { invoiceId } = await inTurn(() =>
    vault.issueInvoice(invoicer, {
      asset: XLM,
      amount,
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
  try {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (request.method === "POST" && path === "/orders") {
      let text = "";
      for await (const chunk of request) {
        text += chunk;
        // An order is two short fields. Stop reading anything much longer.
        if (text.length > MAX_ORDER_CHARS) throw new Error("order is too large");
      }
      return reply(201, await createOrder(JSON.parse(text)));
    }
    const match = /^\/orders\/(\d{1,20})$/.exec(path);
    if (request.method === "GET" && match?.[1] !== undefined) {
      const status = await orderStatus(BigInt(match[1]));
      return status === null ? reply(404, { error: "No such order" }) : reply(200, status);
    }
    reply(404, { error: "Not found" });
  } catch (error) {
    reply(400, { error: error instanceof Error ? (error.message.split("\n")[0] ?? "") : "Bad request" });
  }
});

server.listen(PORT, () => {
  console.log(`Checkout for vault ${vault.id} on http://localhost:${PORT}`);
  console.log(`Signing invoices as ${invoicer.publicKey()}`);
});
