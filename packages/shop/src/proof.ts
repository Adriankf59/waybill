/**
 * A published order proof: what is said in public about one order, so that
 * anyone can check it against the ledger without a wallet.
 *
 * A proof is a projection, made on purpose by `publish.ts`, of an order the
 * shop chose to publish. It names the invoice (network, vault, number,
 * asset) and carries the shop's own record of it: what was ordered, the paid
 * event the shop acknowledged, and whether the file was released. The
 * ledger's side is not in it: the page at /proof/ reads that again, every
 * time. Only a simulated example carries its ledger with it, as a fixture,
 * because no network holds one.
 *
 * A proof is public. Its id opens nothing: it is not the order's own id, and
 * no order, file or pay link can be reached with it. It never carries a key,
 * a signature, a webhook's body, an order's id, the address of a file or the
 * payer's address, and `parseProofs` refuses any field it does not know, so
 * none can ride along.
 *
 * This file is bundled for the browser: it imports nothing.
 */
export const PROOFS_SCHEMA = "waybill-order-proofs/1";

/** Where the ledger's side of a proof is: a network that can be read again, or a fixture kept with it. */
export type Basis = "testnet" | "fixture";
export type ShopState = "pending" | "retrying" | "fulfilled" | "needs_review";
const SHOP_STATES: readonly ShopState[] = ["pending", "retrying", "fulfilled", "needs_review"];
export type ReviewReason = "no-order" | "other-vault" | "other-asset" | "other-amount";
const REVIEW_REASONS: readonly ReviewReason[] = ["no-order", "other-vault", "other-asset", "other-amount"];
export type LedgerStatus = "Open" | "Partial" | "Paid" | "Cancelled" | "Refunded";
const LEDGER_STATUSES: readonly LedgerStatus[] = ["Open", "Partial", "Paid", "Cancelled", "Refunded"];

/** The paid event a shop acknowledged, as its verified webhook named it. Amounts in the asset's smallest unit. */
export interface AcknowledgedEvent {
  /** The event's id on the ledger: the same for every delivery of it. */
  id: string;
  /** The transaction that marked the invoice paid. Null in a simulation, which has none. */
  tx: string | null;
  ledger: number;
  paidAt: string;
  /** What the invoice asked, and what the vault released: `net` to the shop, `fee` kept. */
  asked: string;
  net: string;
  fee: string;
}

/** What the shop's own books say of the order. */
export interface MerchantRecord {
  product: string;
  currency: "XLM" | "USDC";
  /** What the shop's order asks. */
  asked: string;
  state: ShopState;
  /** Rights to the file: none, or the one a paid order gets. */
  entitlements: 0 | 1;
  /** How often an event about this order reached the shop's server, repeats included. */
  deliveries: number;
  /** When the shop stored the event and answered 2xx. Null when it has taken none. */
  acknowledgedAt: string | null;
  /** When the file was released. */
  fulfilledAt: string | null;
  review: ReviewReason | null;
  event: AcknowledgedEvent | null;
  /** When this copy of the shop's record was made. It does not change afterwards. */
  recordedAt: string;
}

/** A simulated ledger's side of one invoice, kept with the proof. Nothing in it was on any network. */
export interface FixtureLedger {
  feeBps: number;
  invoice: { status: LedgerStatus; asked: string; received: string; refunded: string; paidOut: string };
  /** Every transfer the simulated vault was sent for this invoice. `position` stands in for an event's place on a ledger. */
  transfers: { position: string; ledger: number; amount: string }[];
  /** What the vault counted, each pointing at the transfer it reports. */
  settlements: { position: string; reports: string; ledger: number; amount: string }[];
  paid: { ledger: number; at: string; net: string; fee: string; payout: string } | null;
}

export interface OrderProof {
  /** Public. Says which proof, and opens nothing. */
  id: string;
  basis: Basis;
  /** The network's passphrase. A fixture names none. */
  network: string;
  vault: string;
  /** Invoice number in that vault, as text. */
  invoice: string;
  /** Token contract the invoice is in. */
  asset: string;
  /** Null when no shop order stands behind the invoice: the proof is of the ledger alone. */
  merchant: MerchantRecord | null;
  /** Set exactly when `basis` is "fixture". */
  fixture: FixtureLedger | null;
}

export interface Proofs {
  schema: typeof PROOFS_SCHEMA;
  proofs: OrderProof[];
}

/** What a proof's id looks like: a letter for its kind, then 24 hex digits. Nothing else is looked up. */
export const PROOF_ID = /^[osl][0-9a-f]{24}$/;
/** What a fixture's network is called. Not a passphrase of any network. */
export const FIXTURE_NETWORK = "simulated";

type Json = Record<string, unknown>;

function shape(value: unknown, what: string, keys: readonly string[]): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  const found = Object.keys(value);
  const extra = found.find((key) => !keys.includes(key));
  if (extra !== undefined) throw new Error(`${what} has a field a proof may not carry: ${extra}`);
  const missing = keys.find((key) => !found.includes(key));
  if (missing !== undefined) throw new Error(`${what} lacks ${missing}`);
  return value as Json;
}

function text(value: unknown, what: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`${what} is missing or malformed`);
  return value;
}

const units = (value: unknown, what: string) => text(value, what, /^\d{1,39}$/);
const moment = (value: unknown, what: string) => text(value, what, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/);
const momentOrNull = (value: unknown, what: string) => (value === null ? null : moment(value, what));
const POSITION = /^\d{1,24}-\d{1,10}$/;
const CONTRACT = /^C[A-Z2-7]{55}$/;
const ACCOUNT = /^[GC][A-Z2-7]{55}$/;

function count(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`${what} is not a count`);
  return value;
}

function oneOf<T extends string>(value: unknown, what: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw new Error(`${what} is not one of ${allowed.join(", ")}`);
  return value as T;
}

function parseEvent(raw: unknown, what: string, basis: Basis): AcknowledgedEvent {
  const event = shape(raw, what, ["id", "tx", "ledger", "paidAt", "asked", "net", "fee"]);
  // A simulation has no transaction, and must not look as if it had. An event on a network always
  // has one, and it is what ties the shop's record to the vault's own event, not the time alone.
  if (basis === "fixture" && event.tx !== null) throw new Error(`${what}: a simulated proof names a transaction`);
  if (basis !== "fixture" && event.tx === null) throw new Error(`${what}: an event on a network names no transaction`);
  return {
    id: text(event.id, `${what}: id`, POSITION),
    tx: event.tx === null ? null : text(event.tx, `${what}: tx`, /^[0-9a-f]{64}$/),
    ledger: count(event.ledger, `${what}: ledger`),
    paidAt: moment(event.paidAt, `${what}: paidAt`),
    asked: units(event.asked, `${what}: asked`),
    net: units(event.net, `${what}: net`),
    fee: units(event.fee, `${what}: fee`),
  };
}

function parseMerchant(raw: unknown, what: string, basis: Basis): MerchantRecord {
  const record = shape(raw, what, ["product", "currency", "asked", "state", "entitlements", "deliveries", "acknowledgedAt", "fulfilledAt", "review", "event", "recordedAt"]);
  const state = oneOf(record.state, `${what}: state`, SHOP_STATES);
  const entitlements = count(record.entitlements, `${what}: entitlements`);
  if (entitlements > 1) throw new Error(`${what}: an order has ${entitlements} rights to its file, and it can have one at most`);
  const event = record.event === null ? null : parseEvent(record.event, `${what}: event`, basis);
  const fulfilledAt = momentOrNull(record.fulfilledAt, `${what}: fulfilledAt`);
  // The shop grants its one right in one place: an order is fulfilled, has the right and names the event, or none of the three.
  if ((state === "fulfilled") !== (entitlements === 1) || (entitlements === 1) !== (fulfilledAt !== null) || (entitlements === 1 && event === null)) {
    throw new Error(`${what}: a right to the file goes with a fulfilled order and the event that paid for it`);
  }
  return {
    product: text(record.product, `${what}: product`, /^[a-z][a-z0-9-]{0,31}$/),
    currency: oneOf(record.currency, `${what}: currency`, ["XLM", "USDC"] as const),
    asked: units(record.asked, `${what}: asked`),
    state,
    entitlements: entitlements as 0 | 1,
    deliveries: count(record.deliveries, `${what}: deliveries`),
    acknowledgedAt: momentOrNull(record.acknowledgedAt, `${what}: acknowledgedAt`),
    fulfilledAt,
    review: record.review === null ? null : oneOf(record.review, `${what}: review`, REVIEW_REASONS),
    event,
    recordedAt: moment(record.recordedAt, `${what}: recordedAt`),
  };
}

function parseFixture(raw: unknown, what: string): FixtureLedger {
  const fixture = shape(raw, what, ["feeBps", "invoice", "transfers", "settlements", "paid"]);
  const invoice = shape(fixture.invoice, `${what}: invoice`, ["status", "asked", "received", "refunded", "paidOut"]);
  if (!Array.isArray(fixture.transfers) || !Array.isArray(fixture.settlements)) throw new Error(`${what}: transfers and settlements are lists`);
  const paid = fixture.paid === null ? null : shape(fixture.paid, `${what}: paid`, ["ledger", "at", "net", "fee", "payout"]);
  const feeBps = count(fixture.feeBps, `${what}: feeBps`);
  if (feeBps > 10_000) throw new Error(`${what}: feeBps is more than the whole`);
  return {
    feeBps,
    invoice: {
      status: oneOf(invoice.status, `${what}: status`, LEDGER_STATUSES),
      asked: units(invoice.asked, `${what}: asked`),
      received: units(invoice.received, `${what}: received`),
      refunded: units(invoice.refunded, `${what}: refunded`),
      paidOut: units(invoice.paidOut, `${what}: paidOut`),
    },
    transfers: fixture.transfers.map((one, index) => {
      const transfer = shape(one, `${what}: transfer ${index + 1}`, ["position", "ledger", "amount"]);
      return {
        position: text(transfer.position, `${what}: transfer ${index + 1}`, POSITION),
        ledger: count(transfer.ledger, `${what}: transfer ${index + 1}: ledger`),
        amount: units(transfer.amount, `${what}: transfer ${index + 1}: amount`),
      };
    }),
    settlements: fixture.settlements.map((one, index) => {
      const settlement = shape(one, `${what}: settlement ${index + 1}`, ["position", "reports", "ledger", "amount"]);
      return {
        position: text(settlement.position, `${what}: settlement ${index + 1}`, POSITION),
        reports: text(settlement.reports, `${what}: settlement ${index + 1}: reports`, POSITION),
        ledger: count(settlement.ledger, `${what}: settlement ${index + 1}: ledger`),
        amount: units(settlement.amount, `${what}: settlement ${index + 1}: amount`),
      };
    }),
    paid:
      paid === null
        ? null
        : {
            ledger: count(paid.ledger, `${what}: paid: ledger`),
            at: moment(paid.at, `${what}: paid: at`),
            net: units(paid.net, `${what}: paid: net`),
            fee: units(paid.fee, `${what}: paid: fee`),
            payout: text(paid.payout, `${what}: paid: payout`, ACCOUNT),
          },
  };
}

function parseProof(raw: unknown): OrderProof {
  const proof = shape(raw, "A proof", ["id", "basis", "network", "vault", "invoice", "asset", "merchant", "fixture"]);
  const id = text(proof.id, "A proof's id", PROOF_ID);
  const what = `Proof ${id}`;
  const basis = oneOf(proof.basis, `${what}: basis`, ["testnet", "fixture"] as const);
  const network = text(proof.network, `${what}: network`, /^[ -~]{1,64}$/);
  // A simulation is never filed under a network's name, and the other way round.
  if ((basis === "fixture") !== (network === FIXTURE_NETWORK)) throw new Error(`${what}: a simulated proof names no network, and a proof on a network is not simulated`);
  if ((basis === "fixture") !== (proof.fixture !== null)) throw new Error(`${what}: a fixture goes with a simulated proof, and only with one`);
  if ((basis === "fixture") !== (id.startsWith("s"))) throw new Error(`${what}: the id of a simulated proof begins with s, and no other does`);
  return {
    id,
    basis,
    network,
    vault: text(proof.vault, `${what}: vault`, CONTRACT),
    invoice: text(proof.invoice, `${what}: invoice`, /^[1-9]\d{0,19}$/),
    asset: text(proof.asset, `${what}: asset`, CONTRACT),
    merchant: proof.merchant === null ? null : parseMerchant(proof.merchant, `${what}: merchant`, basis),
    fixture: proof.fixture === null ? null : parseFixture(proof.fixture, `${what}: fixture`),
  };
}

/**
 * Reads the published proofs, checking every field, and returns them rebuilt
 * from the fields a proof may carry. Throws with the reason when the value is
 * not a whole list of whole proofs: none of it is shown then.
 */
export function parseProofs(raw: unknown): Proofs {
  const file = shape(raw, "The published proofs", ["schema", "proofs"]);
  if (file.schema !== PROOFS_SCHEMA) throw new Error(`The published proofs are not a ${PROOFS_SCHEMA}`);
  if (!Array.isArray(file.proofs)) throw new Error("The published proofs have no list");
  const proofs = file.proofs.map(parseProof);
  const ids = proofs.map((proof) => proof.id);
  if (new Set(ids).size !== ids.length) throw new Error("Two published proofs have the same id");
  return { schema: PROOFS_SCHEMA, proofs };
}
