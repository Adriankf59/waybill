// Step 7. Confirm fulfilment. The answer to the webhook is the confirmation:
// 2xx says "this event is on disk here", and only that stops the repeats.
//
//   204  on disk: granted just now, a repeat of one already granted, or set
//        aside for a person to look at
//   401  not signed by Waybill, or too old; nothing was read from the body
//   413  longer than an event can be
//   503  a good event that could not be written; Waybill brings it again
import { createServer, type Server } from "node:http";

import { readBody, readPaidEvent } from "./3-receive-webhook.ts";
import { signedByWaybill } from "./4-verify-signature.ts";
import type { Orders } from "./6-grant-entitlement.ts";

/** `now` gives milliseconds, as `Date.now()` does. */
export function createReceiver(orders: Orders, secret: string, now: () => number = Date.now): Server {
  return createServer(async (request, response) => {
    // All of it in one `try`: what an async handler lets through ends the whole server.
    try {
      if (request.method !== "POST" || request.url?.split("?")[0] !== "/webhook") return response.writeHead(404).end();

      const body = await readBody(request);
      if (body === null) return response.writeHead(413).end();

      const signature = request.headers["waybill-signature"];
      if (!signedByWaybill(typeof signature === "string" ? signature : undefined, body, secret, now() / 1000)) {
        return response.writeHead(401).end();
      }

      const event = readPaidEvent(body);
      // Signed, but not an event this shop acts on. Sending it again would change nothing.
      if (event === null) return response.writeHead(204).end();

      orders.take(event, new Date(now()).toISOString());
      // Only now: the write above has returned.
      response.writeHead(204).end();
    } catch (error) {
      // The write failed, or the sender hung up half-way and hears nothing of this.
      console.error("A webhook was not taken:", error instanceof Error ? error.message : error);
      if (!response.headersSent) response.writeHead(503, { "Retry-After": "5" }).end();
    }
  });
}
