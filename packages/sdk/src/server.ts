// For a shop's server: is this webhook Waybill's, and what does it say?
//
// A delivery is a POST with a JSON body and
//
//   Waybill-Signature: t=<unix seconds>,v1=<hex>
//
// where v1 is HMAC-SHA256 of "<t>.<body>" under the secret the dashboard
// showed once, when the webhook was set.
//
// Node only, and so not exported from `index.ts`: the web app bundles that
// one, and a browser has no `node:crypto` and no business with the secret.
import { createHmac, timingSafeEqual } from "node:crypto";

import { readPaidEvent, type PaidEvent } from "./paid.ts";

/** How old a delivery may be, in seconds. Stops someone who saw one from sending it again much later. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

export interface VerifyOptions {
  /** How far the signature's time may be from `now`, in seconds. `WEBHOOK_TOLERANCE_SECONDS` unless given. */
  toleranceSeconds?: number;
  /** Milliseconds, as `Date.now()` gives them. For a test with a clock of its own. */
  now?: number;
}

/** The header as Node's `request.headers` or a fetch-style `headers.get()` gives it. */
export type SignatureHeader = string | string[] | null | undefined;

/** The `Waybill-Signature` header for `body` sent at `timestamp` (unix seconds). For the service, and for a shop's own tests. */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

/**
 * Whether `header` is Waybill's signature over `body` under `secret`, made a
 * moment ago. `body` is the text exactly as it arrived, not JSON that was
 * parsed and written again. An empty secret signs nothing: a server that was
 * started without one must refuse everybody, not believe everybody.
 */
export function signedByWaybill(header: SignatureHeader, body: string, secret: string, options: VerifyOptions = {}): boolean {
  if (typeof header !== "string" || typeof secret !== "string" || secret === "") return false;
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (match?.[1] === undefined || match[2] === undefined) return false;
  const { toleranceSeconds = WEBHOOK_TOLERANCE_SECONDS, now = Date.now() } = options;
  const age = Math.abs(now / 1000 - Number(match[1]));
  // Asked this way round, a clock or a tolerance that is not a number refuses.
  if (!(age <= toleranceSeconds)) return false;
  const expected = createHmac("sha256", secret).update(`${match[1]}.${body}`).digest();
  // Compared in constant time, so the answer's timing says nothing about the signature.
  return timingSafeEqual(expected, Buffer.from(match[2], "hex"));
}

/**
 * The paid invoice a webhook reports, or null when it is not to be believed:
 * not signed by Waybill, too old, or not a whole `invoice.paid` event. Never
 * throws, whatever arrives.
 *
 *   const event = verifyWebhook(request.headers["waybill-signature"], body, secret);
 *   if (event === null) return response.writeHead(401).end();
 *
 * A delivery is repeated until it is answered 2xx, and an answer can get lost,
 * so a good event can come twice. Its `id` is the same each time.
 */
export function verifyWebhook(header: SignatureHeader, body: string, secret: string, options: VerifyOptions = {}): PaidEvent | null {
  return signedByWaybill(header, body, secret, options) ? readPaidEvent(body) : null;
}
