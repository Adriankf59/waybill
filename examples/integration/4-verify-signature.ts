// Step 4. Believe a webhook only when its signature checks out. The address
// of your server is not a secret; the signing secret is.
//
// Every delivery carries
//
//   Waybill-Signature: t=<unix seconds>,v1=<hex>
//
// where v1 is HMAC-SHA256 of "<t>.<body>" under the secret the dashboard
// showed once, when the webhook was set.
import { createHmac, timingSafeEqual } from "node:crypto";

/** How old a delivery may be. Stops someone who saw one from sending it again much later. */
export const MAX_AGE_SECONDS = 300;

/** Whether `header` is Waybill's signature over `body` under `secret`, made a moment ago. */
export function signedByWaybill(header: string | undefined, body: string, secret: string, nowSeconds: number): boolean {
  // Under an empty secret anybody can sign: a server started without its own has to refuse everybody.
  if (!secret) return false;
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? "");
  if (match?.[1] === undefined || match[2] === undefined) return false;
  // Asked this way round, a clock that is not a number refuses too.
  if (!(Math.abs(nowSeconds - Number(match[1])) <= MAX_AGE_SECONDS)) return false;
  const expected = createHmac("sha256", secret).update(`${match[1]}.${body}`).digest();
  // Compared in constant time, so the answer's timing says nothing about the signature.
  return timingSafeEqual(expected, Buffer.from(match[2], "hex"));
}
