// Step 3. Receive the notification: one POST per paid invoice, repeated
// until this server answers 2xx.
//
// Keep the body exactly as it arrived. The signature in step 4 is over those
// characters, not over the JSON they parse to.
import type { IncomingMessage } from "node:http";
import { StrKey } from "@stellar/stellar-sdk";

/** What Waybill sends when an invoice is paid. Amounts are text, in the asset's smallest unit. */
export interface PaidEvent {
  /** The same for every delivery of this event. */
  id: string;
  type: "invoice.paid";
  vault: string;
  /** Invoice number, as text. */
  invoice: string;
  /** Token contract the invoice was paid in. */
  asset: string;
  /** What the invoice asked for. */
  amount: string;
  /** What was released: `net` to the payout address and `fee` to the fee account. */
  net: string;
  fee: string;
  payout: string;
  ledger: number;
  /** The transaction that marked the invoice paid and released the funds. */
  tx: string;
  paidAt: string;
}

/** An event is a few hundred characters. Stop reading anything much longer. */
const MAX_BODY_CHARS = 4096;

/** The request's body as text, or null when it is longer than an event can be. */
export async function readBody(request: IncomingMessage): Promise<string | null> {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > MAX_BODY_CHARS) return null;
  }
  return body;
}

const UNITS = /^\d{1,39}$/;
const isText = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);

/**
 * The event in a body, or null when the body is not a whole `invoice.paid`
 * event. Call it only after step 4: an unsigned body is not worth parsing.
 */
export function readPaidEvent(body: string): PaidEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const event = raw as Record<string, unknown>;
  if (event.type !== "invoice.paid") return null;
  if (!isText(event.id, /^\d{1,24}-\d{1,10}$/) || !isText(event.invoice, /^\d{1,20}$/)) return null;
  if (typeof event.vault !== "string" || !StrKey.isValidContract(event.vault)) return null;
  if (typeof event.asset !== "string" || !StrKey.isValidContract(event.asset)) return null;
  if (!isText(event.amount, UNITS) || !isText(event.net, UNITS) || !isText(event.fee, UNITS)) return null;
  if (!isText(event.payout, /^[GCM][A-Z2-7]{55,68}$/)) return null;
  if (typeof event.ledger !== "number" || !Number.isInteger(event.ledger) || event.ledger < 0) return null;
  if (!isText(event.tx, /^[0-9a-f]{64}$/)) return null;
  if (!isText(event.paidAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/)) return null;
  return {
    id: event.id,
    type: "invoice.paid",
    vault: event.vault,
    invoice: event.invoice,
    asset: event.asset,
    amount: event.amount,
    net: event.net,
    fee: event.fee,
    payout: event.payout,
    ledger: event.ledger,
    tx: event.tx,
    paidAt: event.paidAt,
  };
}
