// The shop's side of a webhook: a server that is told when an invoice is paid.
//
// Set the webhook in the dashboard (Webhook, at the bottom of the page) to
// this server's address. The dashboard then shows a signing secret, once.
//
//   WAYBILL_WEBHOOK_SECRET=<that secret> npx tsx examples/webhook-receiver.ts
//
// Every delivery is a POST with a JSON body and a header
//
//   Waybill-Signature: t=<unix seconds>,v1=<hex>
//
// where v1 is HMAC-SHA256 of "<t>.<body>" under the secret. `verifyWebhook`
// checks it, and that it is no older than five minutes, before anything in the
// body is believed: the address of this server is not a secret.
import { createServer } from "node:http";

import type { PaidEvent } from "../packages/sdk/src/index.ts";
import { verifyWebhook } from "../packages/sdk/src/server.ts";

const PORT = Number(process.env.PORT ?? 8791);
/** This machine only. Waybill sends to https addresses and this server speaks http, so a proxy stands in front of it. */
const HOST = process.env.WAYBILL_HOST || "127.0.0.1";
/** An event is a few hundred characters. Stop reading anything much longer. */
const MAX_BODY_CHARS = 4096;

const secret = process.env.WAYBILL_WEBHOOK_SECRET;
if (!secret) {
  throw new Error("Usage: WAYBILL_WEBHOOK_SECRET=<secret> npx tsx examples/webhook-receiver.ts");
}

// The same event can arrive more than once: a delivery is repeated until this
// server answers 2xx, and a timeout on the way back repeats one this server
// already took. Its `id` never changes, so remember what was handled.
// A real shop keeps this in its database, next to the order, and answers 2xx
// only once it is written there: `packages/shop/` shows one way to do that.
const handled = new Set<string>();

function onPaid(event: PaidEvent) {
  if (handled.has(event.id)) return;
  // Paid means the money is already at the payout address. Look the invoice up
  // in your own orders, compare what was asked, and ship that order.
  // `amount` is what the invoice asked for; what was released is net + fee,
  // which is more when the payer sent too much.
  const released = BigInt(event.net) + BigInt(event.fee);
  console.log(`Invoice ${event.invoice} is paid: asked ${event.amount}, released ${released} units of ${event.asset} (tx ${event.tx})`);
  // Last of all: had anything above failed, the event has to count as new when it comes again.
  handled.add(event.id);
}

const server = createServer(async (request, response) => {
  // All of it in one `try`: what an async handler lets through ends the whole server.
  try {
    if (request.method !== "POST") return response.writeHead(404).end();
    // The signature is over the text as it came. Keep it until it is checked.
    let body = "";
    for await (const chunk of request) {
      body += chunk;
      if (body.length > MAX_BODY_CHARS) return response.writeHead(413).end();
    }
    const event = verifyWebhook(request.headers["waybill-signature"], body, secret);
    if (event === null) return response.writeHead(401).end();

    onPaid(event);
    // Answer 2xx only once the event is safely handled; anything else is sent again.
    response.writeHead(204).end();
  } catch (error) {
    // The sender hung up half-way, or the event could not be handled. Not answered 2xx, Waybill brings it again.
    console.error("A webhook was not taken:", error instanceof Error ? error.message : error);
    if (!response.headersSent) response.writeHead(503).end();
  }
});

server.listen(PORT, HOST, () => console.log(`Waiting for webhooks on http://${HOST}:${PORT}`));
