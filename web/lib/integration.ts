// The integration playground's recording: one run of `examples/integration/`
// on a vault made of fixtures, as far as it may be public.
//
// `integration-run.json` is written by `npm run trace:integration` and read
// here strictly. It holds what was sent to the example's server, what the
// server answered and what was on disk afterwards. It holds no signature, no
// secret, no payer and no transaction: `recordingOf` picks every field by
// name and `parseRun` refuses one it does not know.
//
// Imports nothing, because the browser bundles it.

export const RUN_SCHEMA = "waybill-integration-run/1";

/** What a request in the run was: the first try at a server that was down, the delivery that got through, the same event again, and a copy signed with another secret. */
export type DeliveryKind = "unanswered" | "delivered" | "duplicate" | "forged";
const KINDS: readonly DeliveryKind[] = ["unanswered", "delivered", "duplicate", "forged"];

/** The event's body, without the two fields a simulation has no true value for (`payout`, `tx`). */
export interface RecordedEvent {
  id: string;
  vault: string;
  invoice: string;
  asset: string;
  amount: string;
  net: string;
  fee: string;
  ledger: number;
  paidAt: string;
}

export interface RecordedDelivery {
  kind: DeliveryKind;
  /** Seconds on the run's clock since it started. Not a measurement of anything. */
  at: number;
  /** The time in the signature header, unix seconds on the run's clock. */
  signedAt: number;
  /** What the server answered, or null when nothing was listening. */
  status: number | null;
  /** Read from the server's file after the request. */
  entitlements: number;
  received: number;
  /** After a try that failed: how long the engine waits before the next. */
  retryInSeconds: number | null;
}

export interface StoredOrder {
  invoice: string;
  product: string;
  asset: string;
  amount: string;
  entitlement: { event: string; grantedAt: string; received: number };
}

export interface Run {
  schema: typeof RUN_SCHEMA;
  /** Always a fixture: a recording never claims a network. */
  ledger: "fixture";
  checkout: { invoice: string; address: string; payLink: string };
  event: RecordedEvent;
  deliveries: RecordedDelivery[];
  /** The order as a server started anew read it from disk when the run was over. */
  stored: StoredOrder;
}

/** What a run found, as far as a recording is made from it. The run's own report holds more; nothing else of it is read. */
export interface RunFacts {
  checkout: { invoice: string; address: string; payLink: string };
  arrivals: {
    what: DeliveryKind;
    at: number;
    status: number | null;
    signature: string;
    body: string;
    entitlements: number;
    received: number;
    retryInSeconds: number | null;
  }[];
  stored: { invoice: string; product: string; asset: string; amount: string; entitlement: { event: string; grantedAt: string; received: number } | null };
}

/** The public recording of a run. Every field is named here; the signature gives its time and nothing else. */
export function recordingOf(facts: RunFacts): Run {
  const bodies = new Set(facts.arrivals.map((arrival) => arrival.body));
  const [body] = bodies;
  if (body === undefined || bodies.size !== 1) throw new Error("A recording is of one event; this run sent another number of them");
  const sent = JSON.parse(body) as Record<string, unknown>;
  const entitlement = facts.stored.entitlement;
  if (entitlement === null) throw new Error("The run ended with no entitlement to record");
  return {
    schema: RUN_SCHEMA,
    ledger: "fixture",
    checkout: { invoice: facts.checkout.invoice, address: facts.checkout.address, payLink: facts.checkout.payLink },
    event: {
      id: String(sent.id),
      vault: String(sent.vault),
      invoice: String(sent.invoice),
      asset: String(sent.asset),
      amount: String(sent.amount),
      net: String(sent.net),
      fee: String(sent.fee),
      ledger: Number(sent.ledger),
      paidAt: String(sent.paidAt),
    },
    deliveries: facts.arrivals.map((arrival) => ({
      kind: arrival.what,
      at: arrival.at,
      signedAt: Number(/^t=(\d{1,12}),/.exec(arrival.signature)?.[1] ?? Number.NaN),
      status: arrival.status,
      entitlements: arrival.entitlements,
      received: arrival.received,
      retryInSeconds: arrival.retryInSeconds,
    })),
    stored: {
      invoice: facts.stored.invoice,
      product: facts.stored.product,
      asset: facts.stored.asset,
      amount: facts.stored.amount,
      entitlement: { event: entitlement.event, grantedAt: entitlement.grantedAt, received: entitlement.received },
    },
  };
}

/* ------------------------------------------------------------ the reader */

const CONTRACT = /^C[A-Z2-7]{55}$/;
const UNITS = /^\d{1,39}$/;
const EVENT_ID = /^\d{1,24}-\d{1,10}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
/** Long enough to be a key, a signature or a transaction hash. Nothing in a recording is. */
const LOOKS_SECRET = /[0-9a-f]{64}/i;

class Unreadable extends Error {}

function fields(value: unknown, where: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Unreadable(`${where} is not an object`);
  const found = value as Record<string, unknown>;
  for (const key of Object.keys(found)) {
    if (!allowed.includes(key)) throw new Unreadable(`${where} has a field a recording may not carry: ${key}`);
  }
  for (const key of allowed) if (!(key in found)) throw new Unreadable(`${where} lacks ${key}`);
  return found;
}

function text(value: unknown, where: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Unreadable(`${where} is not what a recording holds`);
  if (LOOKS_SECRET.test(value)) throw new Unreadable(`${where} looks like a key, a signature or a transaction hash`);
  return value;
}

function count(value: unknown, where: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) throw new Unreadable(`${where} is not a count`);
  return value;
}

function seconds(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 86_400 * 366) throw new Unreadable(`${where} is not a number of seconds`);
  return value;
}

/** A recording, or why `raw` is not one. Throws nothing. */
export function parseRun(raw: unknown): { ok: true; run: Run } | { ok: false; problem: string } {
  try {
    const top = fields(raw, "The recording", ["schema", "ledger", "checkout", "event", "deliveries", "stored"]);
    if (top.schema !== RUN_SCHEMA) throw new Unreadable(`The recording is not a ${RUN_SCHEMA}`);
    if (top.ledger !== "fixture") throw new Unreadable("The recording names a ledger other than a fixture");

    const sent = fields(top.event, "The event", ["id", "vault", "invoice", "asset", "amount", "net", "fee", "ledger", "paidAt"]);
    const event: RecordedEvent = {
      id: text(sent.id, "The event's id", EVENT_ID),
      vault: text(sent.vault, "The event's vault", CONTRACT),
      invoice: text(sent.invoice, "The event's invoice", /^\d{1,20}$/),
      asset: text(sent.asset, "The event's asset", CONTRACT),
      amount: text(sent.amount, "The event's amount", UNITS),
      net: text(sent.net, "The event's net", UNITS),
      fee: text(sent.fee, "The event's fee", UNITS),
      ledger: count(sent.ledger, "The event's ledger", 2 ** 32),
      paidAt: text(sent.paidAt, "The event's time", INSTANT),
    };

    const given = fields(top.checkout, "The checkout", ["invoice", "address", "payLink"]);
    const checkout = {
      invoice: text(given.invoice, "The checkout's invoice", /^\d{1,20}$/),
      address: text(given.address, "The checkout's address", /^W[A-Z2-7]{40,80}$/),
      payLink: text(given.payLink, "The checkout's link", /^http:\/\/localhost(:\d{1,5})?\/pay\/\?[\w=&%.-]{1,600}$/),
    };
    const link = new URL(checkout.payLink).searchParams;
    if (checkout.invoice !== event.invoice || link.get("vault") !== event.vault || link.get("id") !== event.invoice) {
      throw new Unreadable("The checkout and the event are not about the same invoice");
    }

    if (!Array.isArray(top.deliveries) || top.deliveries.length === 0 || top.deliveries.length > 12) throw new Unreadable("The deliveries are not a short list");
    const deliveries = top.deliveries.map((entry, index): RecordedDelivery => {
      const where = `Delivery ${index + 1}`;
      const one = fields(entry, where, ["kind", "at", "signedAt", "status", "entitlements", "received", "retryInSeconds"]);
      if (!KINDS.includes(one.kind as DeliveryKind)) throw new Unreadable(`${where} is of no kind a recording holds`);
      const status = one.status === null ? null : count(one.status, `${where}'s status`, 599);
      if (status !== null && status < 100) throw new Unreadable(`${where}'s status is not an HTTP status`);
      // A request nobody answered has no status, and only that one has none.
      if ((status === null) !== (one.kind === "unanswered")) throw new Unreadable(`${where}'s status does not fit its kind`);
      return {
        kind: one.kind as DeliveryKind,
        at: seconds(one.at, `${where}'s time`),
        signedAt: count(one.signedAt, `${where}'s signature time`, 10 ** 12),
        status,
        entitlements: count(one.entitlements, `${where}'s entitlements`, 1000),
        received: count(one.received, `${where}'s arrivals`, 1000),
        retryInSeconds: one.retryInSeconds === null ? null : seconds(one.retryInSeconds, `${where}'s wait`),
      };
    });

    const kept = fields(top.stored, "The stored order", ["invoice", "product", "asset", "amount", "entitlement"]);
    const right = fields(kept.entitlement, "The stored entitlement", ["event", "grantedAt", "received"]);
    const stored: StoredOrder = {
      invoice: text(kept.invoice, "The stored order's invoice", /^\d{1,20}$/),
      product: text(kept.product, "The stored order's product", /^[\w -]{1,40}$/),
      asset: text(kept.asset, "The stored order's asset", CONTRACT),
      amount: text(kept.amount, "The stored order's amount", UNITS),
      entitlement: {
        event: text(right.event, "The stored entitlement's event", EVENT_ID),
        grantedAt: text(right.grantedAt, "The stored entitlement's time", INSTANT),
        received: count(right.received, "The stored entitlement's arrivals", 1000),
      },
    };
    // The entitlement shown has to be the one this event paid for.
    if (stored.invoice !== event.invoice || stored.entitlement.event !== event.id) throw new Unreadable("The stored entitlement is for another event");

    return { ok: true, run: { schema: RUN_SCHEMA, ledger: "fixture", checkout, event, deliveries, stored } };
  } catch (error) {
    if (error instanceof Unreadable) return { ok: false, problem: error.message };
    return { ok: false, problem: "The recording could not be read" };
  }
}

/* ------------------------------------------------- what the page shows */

/** What stands where a sanitized sample leaves a value out. */
export const LEFT_OUT = "…";
/** In place of the signature. No recording holds one. */
export const NO_SIGNATURE = "<not published>";

const REASONS: Record<number, string> = { 204: "No Content", 401: "Unauthorized", 413: "Content Too Large", 503: "Service Unavailable" };

/** The event's body as JSON text, in the order the service writes it, with `payout` and `tx` left out. */
export function bodyText(event: RecordedEvent): string {
  return [
    "{",
    `  "id": "${event.id}",`,
    '  "type": "invoice.paid",',
    `  "vault": "${event.vault}",`,
    `  "invoice": "${event.invoice}",`,
    `  "asset": "${event.asset}",`,
    `  "amount": "${event.amount}",`,
    `  "net": "${event.net}",`,
    `  "fee": "${event.fee}",`,
    `  "payout": "G${LEFT_OUT}",`,
    `  "ledger": ${event.ledger},`,
    `  "tx": "${LEFT_OUT}",`,
    `  "paidAt": "${event.paidAt}"`,
    "}",
  ].join("\n");
}

/** One request of the run as it went over the wire, as far as it is public. */
export function requestText(run: Run, delivery: RecordedDelivery): string {
  return ["POST /webhook", "Content-Type: application/json", `Waybill-Signature: t=${delivery.signedAt},v1=${NO_SIGNATURE}`, "", bodyText(run.event)].join("\n");
}

/** The status line of the answer, or null when nothing answered. */
export function answerText(delivery: RecordedDelivery): string | null {
  if (delivery.status === null) return null;
  const reason = REASONS[delivery.status];
  return reason === undefined ? String(delivery.status) : `${delivery.status} ${reason}`;
}

/** A request and its answer, as one sample. Null when nothing answered: there is no answer to show. */
export function exchangeText(run: Run, kind: DeliveryKind): string | null {
  const delivery = run.deliveries.find((entry) => entry.kind === kind);
  const answer = delivery === undefined ? null : answerText(delivery);
  if (delivery === undefined || answer === null) return null;
  return `${requestText(run, delivery)}\n\n→ ${answer}`;
}

/** The order as the example's file holds it when the run is over. */
export const storedText = (run: Run): string => JSON.stringify(run.stored, null, 2);

/**
 * The order as the example's file held it after `delivery`, or before the
 * first request when that is null. The entitlement is there from the request
 * that left one on disk, with the count of arrivals that request left.
 */
export function diskText(run: Run, delivery: RecordedDelivery | null): string {
  const granted = delivery !== null && delivery.entitlements > 0;
  const entitlement = granted ? { ...run.stored.entitlement, received: delivery.received } : null;
  return JSON.stringify({ ...run.stored, entitlement }, null, 2);
}
/** What steps 1 and 2 return. */
export const checkoutText = (run: Run): string => JSON.stringify(run.checkout, null, 2);

/**
 * What the server did with a request, worked out from what was on disk
 * before and after it, never from what the request was called.
 */
export type Effect = "nothing-reached" | "granted" | "counted" | "refused" | "unchanged";

export function effectOf(run: Run, index: number): Effect {
  const delivery = run.deliveries[index];
  if (delivery === undefined || delivery.status === null) return "nothing-reached";
  const before = run.deliveries[index - 1];
  if (delivery.entitlements > (before?.entitlements ?? 0)) return "granted";
  if (delivery.received > (before?.received ?? 0)) return "counted";
  return delivery.status >= 400 ? "refused" : "unchanged";
}

/** How far the replay is: how many of the run's requests have been sent. */
export interface Replay {
  sent: number;
}
export type ReplayAction = "next" | "reset";

export const REPLAY_START: Replay = { sent: 0 };

export function replay(state: Replay, action: ReplayAction, total: number): Replay {
  if (action === "reset") return REPLAY_START;
  return { sent: Math.min(state.sent + 1, Math.max(total, 0)) };
}

export interface ReplayView {
  /** The requests sent so far, oldest first. */
  log: { delivery: RecordedDelivery; effect: Effect }[];
  /** The one sent last, or null before the first. */
  last: { delivery: RecordedDelivery; effect: Effect } | null;
  /** The one the button sends next, or null when the recording is over. */
  next: RecordedDelivery | null;
  /** On disk at this point of the run. */
  entitlements: number;
  received: number;
}

/** What the screen shows after `state.sent` requests. Every number is the recording's at that request. */
export function replayView(run: Run, state: Replay): ReplayView {
  const sent = Math.min(Math.max(state.sent, 0), run.deliveries.length);
  const log = run.deliveries.slice(0, sent).map((delivery, index) => ({ delivery, effect: effectOf(run, index) }));
  const last = log[log.length - 1] ?? null;
  return {
    log,
    last,
    next: run.deliveries[sent] ?? null,
    entitlements: last?.delivery.entitlements ?? 0,
    received: last?.delivery.received ?? 0,
  };
}
