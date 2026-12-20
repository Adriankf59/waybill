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
// where v1 is HMAC-SHA256 of "<t>.<body>" under the secret. Check it before
// believing the body: the address of this server is not a secret.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 8791);
/** How old a delivery may be. Stops someone who saw one from sending it again much later. */
const MAX_AGE_SECONDS = 300;

const secret = process.env.WAYBILL_WEBHOOK_SECRET;
if (secret === undefined) {
  throw new Error("Usage: WAYBILL_WEBHOOK_SECRET=<secret> npx tsx examples/webhook-receiver.ts");
}

/** Whether `header` is this service's signature over `body`, made a moment ago. */
function signedByWaybill(header: string | undefined, body: string): boolean {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? "");
  if (match?.[1] === undefined || match[2] === undefined) return false;
  if (Math.abs(Date.now() / 1000 - Number(match[1])) > MAX_AGE_SECONDS) return false;
  const expected = createHmac("sha256", secret as string).update(`${match[1]}.${body}`).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], "hex"));
}

// The same event can arrive more than once: a delivery is repeated until this
// server answers 2xx, and a timeout on the way back repeats one this server
// already took. Its `id` never changes, so remember what was handled.
// A real shop keeps this in its database, next to the order, and answers 2xx
// only once it is written there: `packages/shop/` shows one way to do that.
const handled = new Set<string>();

const server = createServer(async (request, response) => {
  if (request.method !== "POST") return response.writeHead(404).end();
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 4096) return response.writeHead(413).end();
  }
  if (!signedByWaybill(request.headers["waybill-signature"] as string | undefined, body)) {
    return response.writeHead(401).end();
  }

  const event = JSON.parse(body) as { id: string; type: string; invoice: string; amount: string; net: string; fee: string; asset: string; tx: string };
  if (event.type === "invoice.paid" && !handled.has(event.id)) {
    handled.add(event.id);
    // Paid means the money is already at the payout address. Ship the order.
    // `amount` is what the invoice asked for; what was released is net + fee,
    // which is more when the payer sent too much.
    const released = BigInt(event.net) + BigInt(event.fee);
    console.log(`Invoice ${event.invoice} is paid: asked ${event.amount}, released ${released} units of ${event.asset} (tx ${event.tx})`);
  }
  // Answer 2xx only once the event is safely handled; anything else is sent again.
  response.writeHead(204).end();
});

server.listen(PORT, () => console.log(`Waiting for webhooks on http://localhost:${PORT}`));
