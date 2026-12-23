/**
 * Webhooks: when an invoice of a vault is paid, the service tells the shop's
 * server with a POST the shop can check.
 *
 * The body is JSON. `Waybill-Signature: t=<unix seconds>,v1=<hex>` carries an
 * HMAC-SHA256 of `<t>.<body>` under the secret the shop was given when it set
 * the webhook. A shop that checks it knows the event came from this service
 * and when; the event's `id` lets it ignore one it has already handled.
 *
 * The service sends to an address a stranger typed, so it refuses anything
 * that is not a public https address, checks again what the name resolves to
 * at the moment of connecting, and never follows a redirect.
 */
import { createHmac } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

import type { Invoice, RawEvent } from "../../sdk/src/index.ts";

const MAX_URL_LENGTH = 300;
const TIMEOUT_MS = 5000;

/** IPv4 addresses that are not on the public internet: this machine, private networks, link-local, and the like. */
const NOT_PUBLIC_IPV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24], // 6to4 relays, deprecated
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  NOT_PUBLIC_IPV4.addSubnet(network, prefix, "ipv4");
}

/**
 * IPv6 is checked the other way round: an address is public only inside
 * global unicast, 2000::/3. Everything outside it is refused without a list:
 * loopback, link-local, unique-local, site-local, multicast, and every form
 * that carries an IPv4 address (mapped, translated, compatible, NAT64 at the
 * well-known or a local-use prefix), whatever the IPv4 address inside is.
 * No shop's server is reached at an IPv4 address in IPv6 clothing, so none is
 * unwrapped. Each list holds one family only: a list with an IPv6 range over
 * IPv4 in it matches every IPv4 address too.
 */
const GLOBAL_UNICAST = new BlockList();
GLOBAL_UNICAST.addSubnet("2000::", 3, "ipv6");
/** The special-purpose blocks inside global unicast that are no shop's server. */
const NOT_PUBLIC_IPV6 = new BlockList();
for (const [network, prefix] of [
  ["2001::", 23], // IETF protocol assignments: Teredo, benchmarking, ORCHID, and the like
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, which carries an IPv4 address
  ["3fff::", 20], // documentation
] as const) {
  NOT_PUBLIC_IPV6.addSubnet(network, prefix, "ipv6");
}

/** Whether `address` is an IP address on the public internet. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  if (family === 4) return !NOT_PUBLIC_IPV4.check(address, "ipv4");
  return GLOBAL_UNICAST.check(address, "ipv6") && !NOT_PUBLIC_IPV6.check(address, "ipv6");
}

/**
 * Why `text` cannot be a webhook address, as the end of a sentence that
 * starts "The address", or null when it can be one.
 *
 * `allowLocal` is for development on one machine: it lets plain http and
 * private addresses through.
 */
export function webhookUrlProblem(text: string, allowLocal: boolean): string | null {
  if (text.length > MAX_URL_LENGTH) return `is longer than ${MAX_URL_LENGTH} characters`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "is not a URL";
  }
  if (url.username !== "" || url.password !== "") return "must not carry a user name or password";
  if (allowLocal) return url.protocol === "https:" || url.protocol === "http:" ? null : "must start with https://";
  if (url.protocol !== "https:") return "must start with https://";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return "must be reachable from the internet";
  // A name is checked when it is resolved; a bare IP address is never resolved, so check it here.
  if (isIP(host) !== 0 && !isPublicAddress(host)) return "must be reachable from the internet";
  return null;
}

/** The `Waybill-Signature` header for `body` sent at `timestamp` (unix seconds). */
export function signatureHeader(secret: string, timestamp: number, body: string): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

/** What a shop's server is sent when an invoice is paid. Amounts are text, in the asset's smallest unit. */
export interface PaidEvent {
  /** The same for every delivery of this event. Use it to ignore repeats. */
  id: string;
  type: "invoice.paid";
  vault: string;
  /** Invoice number, as text. */
  invoice: string;
  /** Token contract the invoice was paid in. */
  asset: string;
  /**
   * What the invoice asked for. Not what was received: a payer who sent too
   * much paid `net` + `fee`, which is then more than this.
   */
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

/**
 * The event to send for a vault's `invoice_paid` event, or null when `raw`
 * is not one, lacks its amounts, or `invoice` is not paid according to the
 * vault. The last check is what makes an event from a recording safe to
 * send: the vault itself has to agree that the invoice is paid.
 */
export function paidEvent(vaultId: string, raw: RawEvent, invoice: Invoice): PaidEvent | null {
  const [name, invoiceId] = raw.topics;
  if (name !== "invoice_paid" || typeof invoiceId !== "bigint") return null;
  if (invoice.status !== "Paid") return null;
  if (typeof raw.data !== "object" || raw.data === null) return null;
  const data = raw.data as Record<string, unknown>;
  if (typeof data.net !== "bigint" || typeof data.fee !== "bigint" || typeof data.payout !== "string") return null;
  return {
    id: raw.id,
    type: "invoice.paid",
    vault: vaultId,
    invoice: invoiceId.toString(),
    asset: invoice.asset,
    amount: invoice.amount.toString(),
    net: data.net.toString(),
    fee: data.fee.toString(),
    payout: data.payout,
    ledger: raw.ledger,
    tx: raw.txHash,
    paidAt: raw.ledgerClosedAt,
  };
}

/**
 * Resolves a host name, and refuses when any address it resolves to is not
 * public. The connection is then made to an address that was checked, so a
 * name cannot pass the check and connect somewhere else a moment later.
 */
const publicOnly: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { all: true }, (error, found) => {
    if (error !== null) return callback(error, "", 4);
    const first = found[0];
    if (first === undefined || !found.every((entry) => isPublicAddress(entry.address))) {
      return callback(new Error(`${hostname} is not reachable from the internet`), "", 4);
    }
    if (options.all === true) callback(null, found);
    else callback(null, first.address, first.family);
  });
};

/**
 * POSTs `body` to `url` and resolves with the HTTP status of the answer.
 * Rejects when the address may not be used, on network trouble, and when
 * nothing answers in time. A redirect is an answer like any other: it is not
 * followed.
 */
export function post(url: string, headers: Record<string, string>, body: string, allowLocal: boolean): Promise<number> {
  const problem = webhookUrlProblem(url, allowLocal);
  if (problem !== null) return Promise.reject(new Error(`The address ${problem}`));
  const target = new URL(url);
  const send = target.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const request = send(
      target,
      {
        method: "POST",
        headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
        // From start to end. A limit on silence would not do: a server that
        // sends a byte now and then is never silent, and a delivery that does
        // not end keeps the service from other vaults.
        signal: AbortSignal.timeout(TIMEOUT_MS),
        lookup: allowLocal ? undefined : publicOnly,
      },
      (response) => {
        // Only the status matters. What the server goes on to send may be cut off.
        response.on("error", () => {}).resume();
        resolve(response.statusCode ?? 0);
      },
    );
    request.on("error", (error) => reject(error.name === "AbortError" ? new Error("No answer in time") : error));
    request.end(body);
  });
}
