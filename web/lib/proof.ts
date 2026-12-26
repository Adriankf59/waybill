// A published order proof, checked: what the page at /proof/ shows.
//
// A proof (`packages/shop/src/proof.ts`) names one invoice and carries the
// shop's record of it. This file reads the ledger's side of that invoice,
// compares the two, and says for each of three layers how far the check got:
// the ledger, the merchant's record, and the deployment the vault runs. The
// layers are judged apart. Nothing here is a verdict on a whole vault.
//
// The checks are the ones the project already had. `audit` (the reconciler's
// verifier) says whether each counted payment points at a real transfer to
// this invoice; `paidRecord` reads the payout from the vault's events;
// `judge` weighs the vault's code against the deployment manifest.
//
// What the page draws, prints and exports is one object, `PublicReceipt`,
// made field by field in `receiptOf`. Until there is one, the page shows what
// the proof itself says (`publishedOf`), under a label that calls it that and
// without a verdict. Nothing else reaches the screen.
import { Buffer } from "buffer";

import { audit } from "../../packages/reconciler/src/verify.ts";
import { judge, type Deployment, type Reading } from "../../packages/release/src/deployment.ts";
import { comparePositions, ledgerOf, parseSettlement, positionKey, type Invoice, type LedgerRange, type RawEvent, type Settlement, type Transfer } from "../../packages/sdk/src/index.ts";
import { FIXTURE_NETWORK, parseProofs, PROOF_ID, type Basis, type MerchantRecord, type OrderProof, type Proofs } from "../../packages/shop/src/proof.ts";
import { paidRecord, toView, type ArchiveState, type InvoiceEvents, type ViewStatus } from "./data.ts";
import { modelOf, type Mark, type OrderModel, type StepKey } from "./order.ts";
import type { HorizonWitness } from "./witness.ts";

export type { Basis, MerchantRecord, OrderProof, Proofs };
/** The second source beside the checks (`witness.ts`): a receipt carries what came of it, so it is had from the same place. */
export { horizonAgrees, transactionsOf, withHorizon, withWitness, type HorizonAnswer, type HorizonLine, type HorizonTransaction } from "./witness.ts";

/* ------------------------------------------------------------- which proof */

export type Published = { ok: true; proofs: Proofs } | { ok: false; reason: string };

/** The published proofs as the page may use them, or why it may not: a damaged list is not shown in part. */
export function loadProofs(raw: unknown): Published {
  try {
    return { ok: true, proofs: parseProofs(raw) };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The id a link asks for, when it is one a proof could have. Anything else is no id at all. */
export const proofIdFrom = (param: string | null): string | null => (param !== null && PROOF_ID.test(param) ? param : null);

/** The proof with exactly this id. There is no nearest match and no default. */
export const findProof = (proofs: Proofs, id: string | null): OrderProof | null => (id === null ? null : (proofs.proofs.find((proof) => proof.id === id) ?? null));

/** The shop's record, field by field: what a proof may carry, and nothing that rode along with it. */
const recordOf = (merchant: MerchantRecord | null): MerchantRecord | null =>
  merchant === null
    ? null
    : {
        product: merchant.product,
        currency: merchant.currency,
        asked: merchant.asked,
        state: merchant.state,
        entitlements: merchant.entitlements,
        deliveries: merchant.deliveries,
        acknowledgedAt: merchant.acknowledgedAt,
        fulfilledAt: merchant.fulfilledAt,
        review: merchant.review,
        event:
          merchant.event === null
            ? null
            : {
                id: merchant.event.id,
                tx: merchant.event.tx,
                ledger: merchant.event.ledger,
                paidAt: merchant.event.paidAt,
                asked: merchant.event.asked,
                net: merchant.event.net,
                fee: merchant.event.fee,
              },
        recordedAt: merchant.recordedAt,
      };

/**
 * What a proof says by itself, before anything is read again: the invoice it
 * names, and the shop's record as it was copied when the proof was published.
 * It is a claim. It holds no check and no verdict, so nothing drawn from it
 * can say that something was verified.
 */
export interface PublishedRecord {
  id: string;
  basis: Basis;
  network: string;
  vault: string;
  invoice: string;
  asset: string;
  merchant: MerchantRecord | null;
}

export const publishedOf = (proof: OrderProof): PublishedRecord => ({
  id: proof.id,
  basis: proof.basis,
  network: proof.network,
  vault: proof.vault,
  invoice: proof.invoice,
  asset: proof.asset,
  merchant: recordOf(proof.merchant),
});

/* ------------------------------------------------------------ the evidence */

/** What was read of the ledger for one proof. Each part was read, or says why it was not. */
export interface LedgerEvidence {
  basis: Basis;
  /** The passphrase the RPC gives for itself. */
  network: Reading<string>;
  /** The invoice as the vault stores it; null when the vault has none with that number. */
  invoice: Reading<Invoice | null>;
  events: Reading<InvoiceEvents>;
  feeBps: Reading<number>;
  /** The hash of the Wasm the vault runs; null when the network has no such contract. */
  executable: Reading<string | null>;
}

/** The reads a check makes. All of them only read. */
export interface Readers {
  network(): Promise<string>;
  invoice(): Promise<Invoice | null>;
  events(): Promise<InvoiceEvents>;
  feeBps(): Promise<number>;
  executable(): Promise<string | null>;
}

/** How long a read may take. A server that takes the request and never answers would otherwise leave the page waiting for good. */
const READ_LIMIT_MS = 60_000;

async function reading<T>(read: () => Promise<T>, limitMs: number): Promise<Reading<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${limitMs / 1000} s`)), limitMs);
  });
  try {
    return { read: true, value: await Promise.race([read(), late]) };
  } catch (error) {
    return { read: false, why: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** Reads everything again. A read that fails, or gives no answer in time, is kept as not read; it is never turned into an answer. */
export async function gather(readers: Readers, limitMs = READ_LIMIT_MS): Promise<LedgerEvidence> {
  const [network, invoice, events, feeBps, executable] = await Promise.all([
    reading(readers.network, limitMs),
    reading(readers.invoice, limitMs),
    reading(readers.events, limitMs),
    reading(readers.feeBps, limitMs),
    reading(readers.executable, limitMs),
  ]);
  return { basis: "testnet", network, invoice, events, feeBps, executable };
}

const position = (key: string) => {
  const [toid, event] = key.split("-");
  return { toid: BigInt(toid ?? "0"), event: Number(event ?? "0") };
};

/** The ledger's side of a simulated proof, from the fixture it carries. No network is asked. */
export function fixtureEvidence(proof: OrderProof): LedgerEvidence {
  const fixture = proof.fixture;
  if (fixture === null) throw new Error("This proof carries no fixture");
  const id = BigInt(proof.invoice);
  const event = (name: string, at: string, ledger: number, key: string, data: Record<string, unknown>): RawEvent => ({
    id: key,
    ledger,
    ledgerClosedAt: at,
    txHash: "",
    contractId: proof.vault,
    topics: [name, id],
    data,
  });
  const own: RawEvent[] = fixture.settlements.map((one) => {
    const reported = position(one.reports);
    return event("invoice_settled", "", one.ledger, one.position, { amount: BigInt(one.amount), toid: reported.toid, event: reported.event });
  });
  if (fixture.paid !== null) {
    const { paid } = fixture;
    own.push(event("invoice_paid", paid.at, paid.ledger, `${(BigInt(paid.ledger) << 32n).toString()}-9`, { net: BigInt(paid.net), fee: BigInt(paid.fee), payout: paid.payout }));
  }
  const transfers: Transfer[] = fixture.transfers.map((one) => ({
    position: position(one.position),
    ledger: one.ledger,
    txHash: "",
    token: proof.asset,
    from: "",
    to: proof.vault,
    amount: BigInt(one.amount),
    muxId: id,
  }));
  return {
    basis: "fixture",
    network: { read: true, value: FIXTURE_NETWORK },
    invoice: {
      read: true,
      value: {
        asset: proof.asset,
        amount: BigInt(fixture.invoice.asked),
        received: BigInt(fixture.invoice.received),
        refunded: BigInt(fixture.invoice.refunded),
        paidOut: BigInt(fixture.invoice.paidOut),
        expiresAt: 0n,
        metaHash: Buffer.alloc(32),
        status: fixture.invoice.status,
      },
    },
    events: { read: true, value: { own, transfers, ledgers: fixture.transfers.map((one) => [one.ledger, one.ledger]), complete: true, recorded: false } },
    feeBps: { read: true, value: fixture.feeBps },
    executable: { read: false, why: "a simulated vault runs no deployed code" },
  };
}

/* ------------------------------------------------------------- the verdict */

export type Layer = "ledger" | "merchant" | "deployment";
/** Where a fact or a check comes from. `recorded` is a recording of events the RPC no longer serves. */
export type Source = "ledger" | "recorded" | "merchant" | "fixture" | "manifest";
export type CheckStatus = "pass" | "mismatch" | "unavailable";
/**
 * - `MISMATCH`: something that was read differs from what is claimed.
 * - `PARTIAL`: nothing differs, and not everything could be checked, or part of it rests on a recording.
 * - `UNAVAILABLE`: nothing could be checked.
 * - `VERIFIED`: everything was read and agrees. Of a fixture this is shown as a match, never as verified.
 */
export type Verdict = "VERIFIED" | "PARTIAL" | "MISMATCH" | "UNAVAILABLE";

export type CheckKey =
  | "network"
  | "invoice"
  | "asset"
  | "transfers"
  | "total"
  | "paid"
  | "payout"
  | "fee"
  | "order-amount"
  | "event"
  | "event-amounts"
  | "entitlement"
  | "dep-network"
  | "dep-code"
  | "dep-release";

/** Why a check could not be made, what kind of difference it found, or, of a pass, that it rests on the recording.
 *
 * Four say where events went that a check needed: older than testnet's RPC
 * serves with no recording that reaches them (`before-rpc`), a recording that
 * could not be had (`archive-unavailable`), ledgers between the recording and
 * the RPC that nobody read (`archive-gap`), or a recording that was read and
 * used and still does not hold them (`archive-short`). `no-events` is said
 * when the read does not tell which. `recorded` is given to a pass that rests
 * on the service's recording, so the receipt says why its layer is partial.
 * `unnamed` is an event the RPC gave without its transaction, which leaves
 * Horizon nothing to be asked about.
 */
export type Why =
  | "unread"
  | "other-network"
  | "no-invoice"
  | "not-paid"
  | "no-events"
  | "no-event"
  | "fixture"
  | "not-listed"
  | "unattested"
  | "release-unchecked"
  | "before-rpc"
  | "archive-unavailable"
  | "archive-gap"
  | "archive-short"
  | "recorded"
  | "unnamed"
  | null;

export interface Check {
  layer: Layer;
  key: CheckKey;
  status: CheckStatus;
  source: Source | null;
  why: Why;
  /** For a mismatch: what was claimed, and what was read. */
  expected: string | null;
  found: string | null;
}

/** The first rule: one confirmed difference outweighs everything that agrees or is missing. */
export function verdictOf(checks: Check[]): Verdict {
  if (checks.some((check) => check.status === "mismatch")) return "MISMATCH";
  if (!checks.some((check) => check.status === "pass")) return "UNAVAILABLE";
  if (checks.some((check) => check.status === "unavailable" || check.source === "recorded")) return "PARTIAL";
  return "VERIFIED";
}

export interface Facts {
  invoice: { status: ViewStatus; asked: bigint; received: bigint; refunded: bigint; paidOut: bigint; source: Source } | null;
  /** Transfers the vault counted for the invoice, oldest first. The payer is not kept. */
  payments: { amount: bigint; ledger: number; tx: string | null; source: Source }[];
  settlement: { tx: string | null; ledger: number | null; paidAt: string | null; net: bigint; fee: bigint; payout: string; source: Source } | null;
  feeBps: number | null;
  /** The code the vault runs, and what the manifest says of it. */
  code: { runs: string | null; build: string | null; kind: "release" | "unattested" | null; tag: string | null; role: string | null };
  reading: ReadingFacts;
}

/**
 * Where the invoice's events were read from. Empty when they were not read,
 * when the proof is a fixture, and when the read does not say (then only the
 * checks' sources tell).
 */
export interface ReadingFacts {
  /** The ledgers testnet's RPC was read over. */
  rpc: LedgerRange | null;
  /** What came of the service's recording, the ranges it holds and when it was last added to. */
  archive: { state: ArchiveState; ranges: LedgerRange[]; recordedAt: string | null } | null;
  /** Ledgers from the invoice's creation to the RPC's first that nobody read. */
  gaps: LedgerRange[];
  /** Ledgers whose events came from the recording, oldest first. */
  fromArchive: number[];
}

const NO_READING: ReadingFacts = { rpc: null, archive: null, gaps: [], fromArchive: [] };

/** What the receipt says of where the events came from: ledger numbers, a state and a time, nothing else of the read. */
function readingOf(events: InvoiceEvents | null): ReadingFacts {
  const reading = events?.reading;
  if (events === null || reading === undefined) return NO_READING;
  const archived = new Set(reading.archived.events);
  const ledgers = new Set([...events.own.filter((event) => archived.has(event.id)).map((event) => event.ledger), ...reading.archived.ledgers]);
  return {
    rpc: [reading.rpc[0], reading.rpc[1]],
    archive: { state: reading.archive, ranges: reading.ranges.map(([from, to]): LedgerRange => [from, to]), recordedAt: reading.recordedAt },
    gaps: reading.gaps.map(([from, to]): LedgerRange => [from, to]),
    fromArchive: [...ledgers].sort((a, b) => a - b),
  };
}

export interface Report {
  checks: Check[];
  verdicts: Record<Layer, Verdict>;
  facts: Facts;
  /** The order as its five steps are drawn; null without a merchant's record, which two of the steps are about. */
  model: OrderModel | null;
}

const text = (value: bigint | number | string | null | undefined) => (value === null || value === undefined ? "none" : value.toString());

/**
 * Checks a proof against what was read. Pure: the same proof and the same
 * evidence give the same report.
 */
export function verifyProof(proof: OrderProof, evidence: LedgerEvidence, deployment: Deployment | null, now = Date.now()): Report {
  const checks: Check[] = [];
  const add = (layer: Layer, key: CheckKey, status: CheckStatus, source: Source | null, more: Partial<Pick<Check, "why" | "expected" | "found">> = {}) => {
    // A pass that rests on the recording says so, so the receipt tells why its layer is no more than partial.
    const why = more.why ?? (status === "pass" && source === "recorded" ? "recorded" : null);
    checks.push({ layer, key, status, source, why, expected: more.expected ?? null, found: more.found ?? null });
    return status === "pass";
  };
  const fixture = evidence.basis === "fixture";
  const ledgerSource: Source = fixture ? "fixture" : "ledger";
  const id = BigInt(proof.invoice);

  // --- the ledger -----------------------------------------------------------
  const onNetwork = fixture
    ? evidence.network.read && evidence.network.value === proof.network
    : !evidence.network.read
      ? add("ledger", "network", "unavailable", null, { why: "unread" })
      : evidence.network.value !== proof.network
        ? add("ledger", "network", "mismatch", ledgerSource, { expected: proof.network, found: evidence.network.value })
        : add("ledger", "network", "pass", ledgerSource);
  // What an RPC of another network holds says nothing about this proof, and is not looked at.
  const away: Why = evidence.network.read ? "other-network" : "unread";
  const invoice = onNetwork && evidence.invoice.read ? evidence.invoice.value : null;
  const events = onNetwork && evidence.events.read ? evidence.events.value : null;
  // A check rests on the recording only if the events it reads, or the transfers they point at, came from
  // it. A read that does not say which (a fixture, an older caller) is taken whole: recorded if any of it was.
  const reading = events?.reading;
  const archivedEvents = new Set(reading?.archived.events ?? []);
  const archivedLedgers = new Set(reading?.archived.ledgers ?? []);
  const sourceOf = (ids: string[], ledgers: number[] = []): Source =>
    fixture
      ? "fixture"
      : reading === undefined
        ? events?.recorded
          ? "recorded"
          : "ledger"
        : ids.some((one) => archivedEvents.has(one)) || ledgers.some((one) => archivedLedgers.has(one))
          ? "recorded"
          : "ledger";

  if (!onNetwork) add("ledger", "invoice", "unavailable", null, { why: away });
  else if (!evidence.invoice.read) add("ledger", "invoice", "unavailable", null, { why: "unread" });
  else if (invoice === null) add("ledger", "invoice", "mismatch", ledgerSource, { why: "no-invoice", expected: `#${proof.invoice}`, found: "none" });
  else add("ledger", "invoice", "pass", ledgerSource);

  if (invoice === null) add("ledger", "asset", "unavailable", null, { why: onNetwork ? (evidence.invoice.read ? "no-invoice" : "unread") : away });
  else if (invoice.asset !== proof.asset) add("ledger", "asset", "mismatch", ledgerSource, { expected: proof.asset, found: invoice.asset });
  else add("ledger", "asset", "pass", ledgerSource);

  // Each counted payment, with the event that counted it, so each can say where it was read.
  const settled: { event: RawEvent; one: Settlement }[] =
    events === null
      ? []
      : events.own.flatMap((event) => {
          const one = parseSettlement(event);
          return one !== null && one.invoiceId === id ? [{ event, one }] : [];
        });
  const settlements = settled.map(({ one }) => one);
  // Whatever happens on a network happens in a transaction, and that is what the second source, Horizon, is asked about. An RPC that
  // does not name it could say anything and nobody would contradict it. So what rests on such an event is not verified.
  const isTx = (tx: string) => /^[0-9a-f]{64}$/.test(tx);
  const unnamed = (tx: string | undefined) => tx !== undefined && !fixture && !isTx(tx);
  const told = events === null ? null : paidRecord(id, events.own, events.transfers);
  const record = unnamed(told?.settleTx) ? null : told;
  const paidEvent = events?.own.find((one) => one.topics[0] === "invoice_paid" && one.topics[1] === id);
  // The payments rest on their settlements and the transfers those point at; the total on every event about
  // the invoice back to its creation; the payout, the fee and the shop's event on the paid event alone.
  const paymentsSource = sourceOf(
    settled.map(({ event }) => event.id),
    settlements.map((one) => ledgerOf(one.reported)),
  );
  const totalSource = sourceOf(events?.own.filter((event) => event.topics[1] === id).map((event) => event.id) ?? []);
  const paidSource = sourceOf(paidEvent === undefined ? [] : [paidEvent.id]);
  // Why a check of the invoice's events cannot be made: the network, a read that failed, a vault with no
  // such invoice (read, and confirmed absent), or events older than anything that serves them. Of the
  // last, the read says which: a stretch nobody read, a recording that could not be had, one that was
  // used and still lacks them, or none that reaches back. A read whose first look reached the creation
  // lost a ledger only between two reads.
  const gone: Why =
    reading === undefined || reading.archive === "not-needed"
      ? "no-events"
      : reading.gaps.length > 0
        ? "archive-gap"
        : reading.archive === "unavailable"
          ? "archive-unavailable"
          : reading.archive === "used"
            ? "archive-short"
            : "before-rpc";
  const absent = onNetwork && evidence.invoice.read && invoice === null;
  const missing: Why = !onNetwork ? away : !evidence.invoice.read ? "unread" : absent ? "no-invoice" : !evidence.events.read ? "unread" : gone;
  /** Why the paid event says nothing: it was not read, or it came without its transaction. */
  const noRecord: Why = invoice !== null && told !== record ? "unnamed" : missing;
  const isPaid = invoice?.status === "Paid";

  // Every counted payment has to point at a transfer that was addressed to this invoice, in its asset, for that amount.
  if (invoice === null || events === null) add("ledger", "transfers", "unavailable", null, { why: missing });
  else if (settlements.length === 0) add("ledger", "transfers", "unavailable", null, { why: invoice.received > 0n ? gone : "not-paid" });
  else {
    const findings = audit({
      transfers: events.transfers,
      settlements,
      invoices: new Map([[id, invoice]]),
      allocated: new Map(),
      cursor: null,
      scannedFrom: 0,
      ranges: events.ledgers,
      // They show where the invoice was opened: a transfer from before that is no payment of it.
      events: events.own,
      // Totals are a matter for a whole vault. This invoice's own total is checked below.
      complete: false,
    });
    const wrong = findings.find((finding) => finding.level === "mismatch");
    const unchecked = findings.some((finding) => finding.level === "note" && finding.message.includes("was not checked."));
    const sentIn = new Map(events.transfers.map((one) => [positionKey(one.position), one.txHash]));
    if (wrong !== undefined) add("ledger", "transfers", "mismatch", paymentsSource, { found: wrong.message });
    else if (unchecked) add("ledger", "transfers", "unavailable", null, { why: gone });
    else if (settlements.some((one) => unnamed(sentIn.get(positionKey(one.reported))))) add("ledger", "transfers", "unavailable", null, { why: "unnamed" });
    else add("ledger", "transfers", "pass", paymentsSource);
  }

  // What the vault says it received is what its counted payments add up to. Whole numbers, never rounded.
  const counted = settlements.reduce((sum, one) => sum + one.amount, 0n);
  if (invoice === null || events === null) add("ledger", "total", "unavailable", null, { why: missing });
  else if (!events.complete) add("ledger", "total", "unavailable", null, { why: gone });
  else if (counted !== invoice.received) add("ledger", "total", "mismatch", totalSource, { expected: text(invoice.received), found: text(counted) });
  else add("ledger", "total", "pass", totalSource);

  if (invoice === null) add("ledger", "paid", "unavailable", null, { why: onNetwork ? (evidence.invoice.read ? "no-invoice" : "unread") : away });
  else if (!isPaid) add("ledger", "paid", "unavailable", ledgerSource, { why: "not-paid" });
  else add("ledger", "paid", "pass", ledgerSource);

  // What the vault's paid event says went out is what the invoice says was paid out, and the fee is the vault's own rate of it.
  if (invoice === null || !isPaid) add("ledger", "payout", "unavailable", null, { why: invoice === null ? missing : "not-paid" });
  else if (record === null) add("ledger", "payout", "unavailable", null, { why: noRecord });
  else if (record.net + record.fee !== invoice.paidOut) add("ledger", "payout", "mismatch", paidSource, { expected: text(invoice.paidOut), found: text(record.net + record.fee) });
  else add("ledger", "payout", "pass", paidSource);

  const feeBps = onNetwork && evidence.feeBps.read ? evidence.feeBps.value : null;
  if (invoice === null || !isPaid) add("ledger", "fee", "unavailable", null, { why: invoice === null ? missing : "not-paid" });
  else if (record === null || feeBps === null) add("ledger", "fee", "unavailable", null, { why: record === null ? noRecord : "unread" });
  else {
    const due = (invoice.paidOut * BigInt(feeBps)) / 10_000n;
    if (record.fee !== due) add("ledger", "fee", "mismatch", paidSource, { expected: text(due), found: text(record.fee) });
    else add("ledger", "fee", "pass", paidSource);
  }

  // --- the merchant's record ------------------------------------------------
  const merchant = proof.merchant;
  if (merchant !== null) {
    // The shop's order asks, in its asset, what the vault's invoice asks. A vault that was read and has no such invoice is a difference.
    if (absent) add("merchant", "order-amount", "mismatch", "merchant", { why: "no-invoice", expected: merchant.asked, found: "none" });
    else if (invoice === null) add("merchant", "order-amount", "unavailable", null, { why: missing });
    else if (invoice.asset !== proof.asset || BigInt(merchant.asked) !== invoice.amount) {
      const other = invoice.asset !== proof.asset;
      add("merchant", "order-amount", "mismatch", "merchant", {
        expected: other ? `${merchant.asked} ${proof.asset}` : merchant.asked,
        found: other ? `${invoice.amount} ${invoice.asset}` : text(invoice.amount),
      });
    } else add("merchant", "order-amount", "pass", "merchant");

    // The vault's paid event is what the shop's record is held against. When that event was read from
    // the recording, what agrees with it rests on the recording, and the layer says so, as the ledger's
    // does. The invoice's creation or a payment from the recording does not touch it.
    const against: Source = paidSource === "recorded" ? "recorded" : "merchant";

    // The event the shop acknowledged has to be the vault's own paid event for this invoice: the same
    // transaction, the same event in the same ledger, the same moment. A fixture keeps no event id of
    // its paid event, so of a simulation only the ledger is compared.
    const event = merchant.event;
    let sameEvent = false;
    if (event === null) add("merchant", "event", "unavailable", null, { why: "no-event" });
    else if (record === null || paidEvent === undefined) add("merchant", "event", "unavailable", null, { why: noRecord });
    else if (event.tx !== null && record.settleTx !== "" && event.tx !== record.settleTx) add("merchant", "event", "mismatch", against, { expected: event.tx, found: record.settleTx });
    else if (event.ledger !== paidEvent.ledger || (!fixture && event.id !== paidEvent.id)) {
      add("merchant", "event", "mismatch", against, { expected: `${event.id} @ ${event.ledger}`, found: `${paidEvent.id} @ ${paidEvent.ledger}` });
    } else if (Date.parse(event.paidAt) !== record.paidAt) add("merchant", "event", "mismatch", against, { expected: event.paidAt, found: new Date(record.paidAt).toISOString() });
    else sameEvent = add("merchant", "event", "pass", against);

    if (event === null) add("merchant", "event-amounts", "unavailable", null, { why: "no-event" });
    else if (record === null || invoice === null) add("merchant", "event-amounts", "unavailable", null, { why: noRecord });
    else if (BigInt(event.net) !== record.net || BigInt(event.fee) !== record.fee) {
      add("merchant", "event-amounts", "mismatch", against, { expected: `${event.net} + ${event.fee}`, found: `${record.net} + ${record.fee}` });
    } else if (BigInt(event.asked) !== invoice.amount) add("merchant", "event-amounts", "mismatch", "merchant", { expected: event.asked, found: text(invoice.amount) });
    else add("merchant", "event-amounts", "pass", against);

    // A right to the file counts as shown only when the event it was granted on is the ledger's own for this invoice.
    if (merchant.entitlements === 0) add("merchant", "entitlement", "unavailable", "merchant", { why: "not-paid" });
    else if (invoice !== null && !isPaid) add("merchant", "entitlement", "mismatch", "merchant", { expected: "Paid", found: invoice.status });
    else if (checks.some((check) => check.layer === "merchant" && check.status === "mismatch")) add("merchant", "entitlement", "mismatch", "merchant", { expected: "1", found: "0" });
    else if (!sameEvent || invoice === null) add("merchant", "entitlement", "unavailable", "merchant", { why: missing });
    else add("merchant", "entitlement", "pass", against);
  }

  // --- the deployment -------------------------------------------------------
  const listed = deployment?.contracts.find((contract) => contract.id === proof.vault) ?? null;
  const build = listed === null ? null : (deployment?.builds.find((one) => one.sha256 === listed.build) ?? null);
  const code: Facts["code"] = {
    // What an RPC of another network says a contract runs is not this vault's code.
    runs: evidence.executable.read && onNetwork ? evidence.executable.value : null,
    build: listed?.build ?? null,
    kind: build?.kind ?? null,
    tag: build?.kind === "release" ? build.tag : null,
    role: listed?.role ?? null,
  };
  if (fixture) {
    for (const key of ["dep-network", "dep-code", "dep-release"] as const) add("deployment", key, "unavailable", null, { why: "fixture" });
  } else if (deployment === null || listed === null) {
    for (const key of ["dep-network", "dep-code", "dep-release"] as const) add("deployment", key, "unavailable", null, { why: "not-listed" });
  } else {
    const judged = judge(deployment, { source: "live", network: evidence.network, executables: { [proof.vault]: evidence.executable }, builds: {} });
    const layer = (name: "network" | "ledger", subject: string) => judged.layers.find((one) => one.layer === name && one.subject === subject);
    const as = (status: "PASS" | "FAIL" | "BLOCKED" | undefined): CheckStatus => (status === "PASS" ? "pass" : status === "FAIL" ? "mismatch" : "unavailable");
    const served = layer("network", deployment.network.name);
    add("deployment", "dep-network", as(served?.status), served?.status === "BLOCKED" ? null : "ledger", {
      why: served?.status === "BLOCKED" ? "unread" : null,
      expected: served?.status === "FAIL" ? deployment.network.passphrase : null,
      found: served?.status === "FAIL" && evidence.network.read ? evidence.network.value : null,
    });
    const runs = layer("ledger", proof.vault);
    add("deployment", "dep-code", as(runs?.status), runs?.status === "BLOCKED" ? null : "ledger", {
      why: runs?.status === "BLOCKED" ? "unread" : null,
      expected: runs?.status === "FAIL" ? listed.build : null,
      found: runs?.status === "FAIL" ? text(code.runs) : null,
    });
    // Who built the code is a signature's to say. No browser checks one here; `npm run verify:deployment` does.
    add("deployment", "dep-release", "unavailable", "manifest", { why: build?.kind === "release" ? "release-unchecked" : "unattested" });
  }

  // --- what is shown ----------------------------------------------------------
  const view = invoice === null ? null : toView(proof.vault, id, invoice, null, now);
  const facts: Facts = {
    invoice: invoice === null || view === null ? null : { status: view.status, asked: invoice.amount, received: invoice.received, refunded: invoice.refunded, paidOut: invoice.paidOut, source: ledgerSource },
    payments: [...settled]
      .sort((a, b) => comparePositions(a.one.reported, b.one.reported))
      .map(({ event, one }) => {
        // The transaction of a payment is the transfer's own, when the transfer was read.
        const transfer = events?.transfers.find((sent) => positionKey(sent.position) === positionKey(one.reported));
        const ledger = ledgerOf(one.reported);
        return { amount: one.amount, ledger, tx: transfer !== undefined && isTx(transfer.txHash) ? transfer.txHash : null, source: sourceOf([event.id], [ledger]) };
      }),
    settlement:
      record === null
        ? null
        : {
            tx: record.settleTx === "" ? null : record.settleTx,
            ledger: paidEvent?.ledger ?? null,
            paidAt: Number.isFinite(record.paidAt) ? new Date(record.paidAt).toISOString() : null,
            net: record.net,
            fee: record.fee,
            payout: record.payout,
            source: paidSource,
          },
    feeBps,
    code,
    reading: fixture ? NO_READING : readingOf(events),
  };

  const of = (layer: Layer) => checks.filter((check) => check.layer === layer);
  const identity = { network: proof.network, vault: proof.vault, invoice: proof.invoice };
  const model =
    merchant === null
      ? null
      : modelOf(
          {
            ...identity,
            asked: BigInt(merchant.asked),
            state: merchant.state,
            rights: merchant.entitlements,
            received: merchant.deliveries,
            // A published record is made from the shop's files, which keep no tries that were turned away.
            refused: 0,
            taken: merchant.event !== null || merchant.review !== null,
            review: merchant.review,
            told: merchant.event === null ? null : { asked: BigInt(merchant.event.asked), received: BigInt(merchant.event.net) + BigInt(merchant.event.fee) },
          },
          invoice === null || view === null
            ? null
            : { ...identity, status: view.status, asked: invoice.amount, received: view.received, settlement: record === null || !isPaid ? null : { net: record.net, fee: record.fee } },
        );
  return {
    checks,
    verdicts: { ledger: verdictOf(of("ledger")), merchant: verdictOf(of("merchant")), deployment: verdictOf(of("deployment")) },
    facts,
    model,
  };
}

/* ------------------------------------------------------- the public receipt */

/**
 * Version 2 added the order's steps, and says MATCH where a fixture agrees instead of VERIFIED.
 * Version 3 added `reading`: the ledgers testnet's RPC was read over, what came of the service's
 * recording, the ledgers nobody read and when the merchant's record was copied. Its checks may
 * also give the reasons `before-rpc`, `archive-unavailable`, `archive-gap`, `archive-short` and `recorded`.
 * Version 4 adds `horizon`, what testnet's other public server says of the same transactions, how
 * many of them it contradicts (`coverage.horizonDiffers`), and the settlement's ledger.
 */
export const RECEIPT_SCHEMA = "waybill-public-receipt/4";

/** A layer's verdict as the receipt says it: a fixture that agrees is a match, never verified. */
export type ReceiptVerdict = Verdict | "MATCH";

/** How many checks there are, and how many agree, differ or were not made. */
export interface Coverage {
  checks: number;
  agree: number;
  differ: number;
  unchecked: number;
}

const coverageOf = (checks: Check[]): Coverage => ({
  checks: checks.length,
  agree: checks.filter((check) => check.status === "pass").length,
  differ: checks.filter((check) => check.status === "mismatch").length,
  unchecked: checks.filter((check) => check.status === "unavailable").length,
});

/**
 * What the page shows, prints and exports about a proof. Every field is
 * named here. It holds no order id, no address of a file, no signature, no
 * webhook body and no payer: a proof has none of them to give, and this has
 * no place to put one.
 */
export interface PublicReceipt {
  schema: typeof RECEIPT_SCHEMA;
  id: string;
  basis: Basis;
  network: string;
  vault: string;
  invoice: string;
  asset: string;
  /** When the ledger was last read for this receipt. */
  checkedAt: string;
  /** Amounts are whole numbers of the asset's smallest unit, as text, so none is rounded on the way. */
  ledger: {
    invoice: { status: ViewStatus; asked: string; received: string; refunded: string; paidOut: string; source: Source } | null;
    payments: { amount: string; ledger: number; tx: string | null; source: Source }[];
    settlement: { tx: string | null; ledger: number | null; paidAt: string | null; net: string; fee: string; payout: string; source: Source } | null;
    feeBps: number | null;
  };
  merchant: MerchantRecord | null;
  deployment: { runs: string | null; build: string | null; kind: "release" | "unattested" | null; tag: string | null; role: string | null };
  verdicts: Record<Layer, ReceiptVerdict>;
  /**
   * The order's five steps, as the order page marks them from the same two
   * sides. Null without a merchant's record, and null when the invoice could
   * not be read: the steps about the ledger are not drawn from the shop's word.
   */
  timeline: { key: StepKey; mark: Mark }[] | null;
  checks: Check[];
  /** The checks, counted, and beside them on how many of the transactions Horizon differs: those are no checks, and make their layer a MISMATCH all the same. */
  coverage: Coverage & { horizonDiffers: number };
  /**
   * How old each side is. The ledger's side was read again for this receipt:
   * from testnet's RPC over `rpc`, and from the service's recording for what
   * the RPC no longer serves (`archive`, `fromArchive`), with `gaps` read by
   * nobody. The merchant's record is a snapshot, copied when the proof was
   * published and never read again.
   */
  reading: {
    rpc: LedgerRange | null;
    archive: { state: ArchiveState; ranges: LedgerRange[]; recordedAt: string | null } | null;
    gaps: LedgerRange[];
    fromArchive: number[];
    merchantSnapshotAt: string | null;
  };
  /** What Horizon says of the transactions named above. Null until it was asked, and for a simulation, which names none. */
  horizon: HorizonWitness | null;
}

export function receiptOf(proof: OrderProof, report: Report, checkedAt: string): PublicReceipt {
  const { facts } = report;
  const merchant = recordOf(proof.merchant);
  const word = (verdict: Verdict): ReceiptVerdict => (verdict === "VERIFIED" && proof.basis === "fixture" ? "MATCH" : verdict);
  return {
    schema: RECEIPT_SCHEMA,
    id: proof.id,
    basis: proof.basis,
    network: proof.network,
    vault: proof.vault,
    invoice: proof.invoice,
    asset: proof.asset,
    checkedAt,
    ledger: {
      invoice:
        facts.invoice === null
          ? null
          : {
              status: facts.invoice.status,
              asked: facts.invoice.asked.toString(),
              received: facts.invoice.received.toString(),
              refunded: facts.invoice.refunded.toString(),
              paidOut: facts.invoice.paidOut.toString(),
              source: facts.invoice.source,
            },
      payments: facts.payments.map((one) => ({ amount: one.amount.toString(), ledger: one.ledger, tx: one.tx, source: one.source })),
      settlement:
        facts.settlement === null
          ? null
          : {
              tx: facts.settlement.tx,
              ledger: facts.settlement.ledger,
              paidAt: facts.settlement.paidAt,
              net: facts.settlement.net.toString(),
              fee: facts.settlement.fee.toString(),
              payout: facts.settlement.payout,
              source: facts.settlement.source,
            },
      feeBps: facts.feeBps,
    },
    merchant,
    deployment: { runs: facts.code.runs, build: facts.code.build, kind: facts.code.kind, tag: facts.code.tag, role: facts.code.role },
    verdicts: { ledger: word(report.verdicts.ledger), merchant: word(report.verdicts.merchant), deployment: word(report.verdicts.deployment) },
    timeline: report.model === null || facts.invoice === null ? null : report.model.timeline.map((step) => ({ key: step.key, mark: step.mark })),
    checks: report.checks.map((check) => ({
      layer: check.layer,
      key: check.key,
      status: check.status,
      source: check.source,
      why: check.why,
      expected: check.expected,
      found: check.found,
    })),
    coverage: { ...coverageOf(report.checks), horizonDiffers: 0 },
    reading: {
      rpc: facts.reading.rpc === null ? null : [facts.reading.rpc[0], facts.reading.rpc[1]],
      archive:
        facts.reading.archive === null
          ? null
          : {
              state: facts.reading.archive.state,
              ranges: facts.reading.archive.ranges.map(([from, to]): LedgerRange => [from, to]),
              recordedAt: facts.reading.archive.recordedAt,
            },
      gaps: facts.reading.gaps.map(([from, to]): LedgerRange => [from, to]),
      fromArchive: [...facts.reading.fromArchive],
      merchantSnapshotAt: merchant === null ? null : merchant.recordedAt,
    },
    horizon: null,
  };
}

/* ------------------------------------------------------- the whole, in a line */

/**
 * Whether one thing alone keeps a layer from VERIFIED: the signature of a
 * release, which no browser checks. Everything else in it was read from the
 * network and agrees. The verdict is PARTIAL and stays that. The page then
 * says how many checks it made and names the one it could not, because a bare
 * "Partial" reads as if something had failed.
 */
export function onlySignatureLeft(receipt: PublicReceipt, layer: Layer): boolean {
  const left = receipt.checks.filter((check) => check.layer === layer && (check.status !== "pass" || check.source === "recorded"));
  return receipt.verdicts[layer] === "PARTIAL" && left.length > 0 && left.every((check) => check.why === "release-unchecked");
}

/** How many of one layer's checks agree, differ or were not made. */
export const layerCoverage = (receipt: PublicReceipt, layer: Layer): Coverage => coverageOf(receipt.checks.filter((check) => check.layer === layer));

/**
 * The whole check in one line: how many checks agree, and what became of the
 * rest. It counts and it is no fourth verdict: the three layers stay judged
 * apart, and the line never says more than the weakest of them.
 */
export function summaryOf(receipt: PublicReceipt): { key: string; values: Record<string, number> } {
  const { checks, agree, differ, unchecked } = receipt.coverage;
  if (differ > 0) return { key: "proof.sum.differ", values: { differ, checks } };
  if (receipt.coverage.horizonDiffers > 0) return { key: "proof.sum.horizon", values: {} };
  if (receipt.basis === "fixture") return { key: "proof.sum.fixture", values: { agree, checks } };
  if (agree === 0) return { key: "proof.sum.unread", values: { checks } };
  const recorded = receipt.checks.filter((check) => check.status === "pass" && check.source === "recorded").length;
  if (recorded > 0) return { key: "proof.sum.recorded", values: { agree, checks, recorded } };
  // Read from the network and agreeing, but for the one check no browser makes.
  if (receipt.checks.every((check) => check.status === "pass" || check.why === "release-unchecked")) return { key: "proof.sum.signature", values: { agree, checks } };
  return { key: "proof.sum.open", values: { agree, checks, unchecked } };
}

/* --------------------------------------------------------------- the control */

/** A proof with one digit changed in the amount its order asks, and that amount before and after. */
export interface Altered {
  proof: OrderProof;
  from: string;
  to: string;
}

/**
 * The page's control: the same proof with one digit changed in the amount the
 * shop's order asks, and nothing else. The check is run on it as on any proof,
 * to show that it answers MISMATCH when something differs. Null when the proof
 * names no amount, as one of an invoice with no shop order behind it does not.
 */
export function alterOneDigit(proof: OrderProof): Altered | null {
  if (proof.merchant === null) return null;
  const from = proof.merchant.asked;
  const to = `${from.startsWith("9") ? 8 : Number(from[0]) + 1}${from.slice(1)}`;
  return { proof: { ...proof, merchant: { ...proof.merchant, asked: to } }, from, to };
}

/** Whether the control says anything here: only where the amount it alters was held against the ledger and agreed. */
export const controllable = (receipt: PublicReceipt): boolean => receipt.checks.some((check) => check.key === "order-amount" && check.status === "pass");

/* ------------------------------------------------------ why, and how old */

/** A line that says why a layer is not verified, and what fills it in. */
export interface LayerReason {
  /** Its line in `web/lib/strings.ts`. */
  key: string;
  /** Ledger numbers it names. */
  values: Record<string, number>;
  /** A time it names, as ISO text for the page to write in the reader's language; null when it names none. */
  at: string | null;
}

/**
 * Why a layer is partial or unavailable, read off the receipt alone: one line
 * per reason, in the order of the checks that give them. A pass that rests on
 * the recording names the ledger testnet's RPC was read from and when the
 * recording was last added to; a stretch nobody read is named by its ledgers.
 * A read that failed is said in words that name no button: the proof page and
 * the judge page each offer their own way to read again.
 * A difference is not a reason here: the check that found it says what it is.
 */
export function partialReasons(receipt: PublicReceipt, layer: Layer): LayerReason[] {
  const { rpc, archive, gaps } = receipt.reading;
  const reasons: LayerReason[] = [];
  const add = (key: string, values: Record<string, number> = {}, at: string | null = null) => {
    if (!reasons.some((one) => one.key === key && JSON.stringify(one.values) === JSON.stringify(values))) reasons.push({ key, values, at });
  };
  for (const check of receipt.checks) {
    if (check.layer !== layer || check.status === "mismatch" || check.why === null) continue;
    if (check.why === "recorded") {
      if (layer === "merchant") add("proof.partial.merchant");
      else if (rpc !== null && archive !== null && archive.recordedAt !== null) add("proof.partial.archive", { from: rpc[0] }, archive.recordedAt);
      else add("proof.partial.recorded");
    } else if (check.why === "archive-gap" && gaps.length > 0) {
      for (const [from, to] of gaps) add("proof.partial.gap", { from, to });
    } else if (check.why === "before-rpc" && rpc !== null) add("proof.partial.beforeRpc", { from: rpc[0] });
    else if (check.why === "archive-unavailable" && rpc !== null) add("proof.partial.archiveDown", { from: rpc[0] });
    // Without the RPC's window there is no ledger to name; still no button to send the reader to, on either page.
    else if (check.why === "archive-unavailable") add("proof.partial.unread");
    else if (check.why === "archive-short") add("proof.partial.archiveShort");
    else if (check.why === "unread") add("proof.partial.unread");
    else add(`proof.why.${check.why}`);
  }
  return reasons;
}

/**
 * How old a layer's evidence is: the ledger's side was read again when the
 * receipt was made, the merchant's record is a snapshot of the day the proof
 * was published. Null for a layer read from nowhere: a fixture's ledger, a
 * ledger nothing could be read of, and the deployment, which is the ledger's
 * own read held against the manifest.
 */
export function stampOf(receipt: PublicReceipt, layer: Layer): { kind: "reread" | "snapshot"; at: string } | null {
  if (layer === "merchant") return receipt.reading.merchantSnapshotAt === null ? null : { kind: "snapshot", at: receipt.reading.merchantSnapshotAt };
  if (layer === "ledger" && receipt.basis !== "fixture" && receipt.verdicts.ledger !== "UNAVAILABLE") return { kind: "reread", at: receipt.checkedAt };
  return null;
}

/** Whether anything the receipt shows of the ledger rests on the service's recording rather than on a read of testnet now. */
export const restsOnRecording = (receipt: PublicReceipt): boolean =>
  receipt.checks.some((check) => check.source === "recorded") ||
  receipt.ledger.payments.some((payment) => payment.source === "recorded") ||
  receipt.ledger.settlement?.source === "recorded";

/**
 * The line under the settlement, true to where its events came from: from
 * the recording; or, when a paid invoice's settlement could not be shown,
 * why not (a read that failed, ledgers nobody read, a recording that could
 * not be had, a recording that was used and does not hold it, or events
 * older than anything that serves them). Null when there is nothing to say.
 */
export function settlementNote(receipt: PublicReceipt): string | null {
  const { invoice, settlement } = receipt.ledger;
  if (settlement !== null) return settlement.source === "recorded" ? "proof.recorded" : null;
  if (invoice === null) return null;
  if (invoice.status !== "paid") return "proof.settlement.none";
  const payout = receipt.checks.find((check) => check.key === "payout");
  if (payout?.why === "unread") return "proof.why.unread";
  if (receipt.reading.gaps.length > 0) return "proof.settlement.gap";
  if (receipt.reading.archive?.state === "unavailable") return "proof.settlement.down";
  if (receipt.reading.archive?.state === "used") return "proof.settlement.short";
  return "proof.settlement.old";
}

/** The receipt as a file: the same object, as text. */
export const receiptText = (receipt: PublicReceipt) => `${JSON.stringify(receipt, null, 2)}\n`;

/* ------------------------------------------------------- before publishing */

/** A reason a checked proof should not be put on show. */
export type Hold = "ledger-differs" | "merchant-differs" | "deployment-differs" | "ledger-not-paid" | "ledger-unchecked" | "merchant-unchecked";

/**
 * Why a proof, as checked just now, should not be published; none when it
 * may. Nothing may differ in any layer; the invoice has to be paid, and the
 * ledger read whole and live, agreeing; and a merchant's record, when there
 * is one, has to agree with the vault's own paid event. The deployment may
 * stay partial: no browser and no part of this check reads a release's
 * signature.
 */
export function holdsOf(receipt: PublicReceipt): Hold[] {
  const holds: Hold[] = [];
  const agrees = (verdict: ReceiptVerdict) => verdict === "VERIFIED" || verdict === "MATCH";
  for (const layer of ["ledger", "merchant", "deployment"] as const) if (receipt.verdicts[layer] === "MISMATCH") holds.push(`${layer}-differs`);
  if (receipt.verdicts.ledger !== "MISMATCH" && !agrees(receipt.verdicts.ledger)) {
    // An invoice that is not paid is said to be that, apart from a ledger that could not be read.
    const ledger = receipt.checks.filter((check) => check.layer === "ledger");
    if (ledger.some((check) => check.why === "not-paid")) holds.push("ledger-not-paid");
    if (ledger.length === 0 || ledger.some((check) => (check.status === "unavailable" && check.why !== "not-paid") || check.source === "recorded")) holds.push("ledger-unchecked");
  }
  if (receipt.merchant !== null && receipt.verdicts.merchant !== "MISMATCH" && !agrees(receipt.verdicts.merchant)) holds.push("merchant-unchecked");
  return holds;
}

/* ------------------------------------------------------------ verify again */

/** What the page holds of its checks: the last receipt, and which run it is waiting for. */
export interface Checked {
  id: string;
  /** Counts the runs. An answer carries the number of the run that asked for it. */
  run: number;
  checking: boolean;
  receipt: PublicReceipt | null;
  /** The run `receipt` came from, 0 before there is one. While the next one reads, that is not `run`. */
  shown: number;
}

export type Turn = { type: "start"; id: string } | { type: "done"; id: string; run: number; receipt: PublicReceipt };

export const unchecked = (id: string): Checked => ({ id, run: 0, checking: false, receipt: null, shown: 0 });

/**
 * A press of Verify again starts a new run and keeps the last receipt on
 * screen meanwhile. An answer is taken only if it is for this proof and for
 * the newest run: one that comes late, for a run before or for another
 * proof, changes nothing. A run can answer twice, first from testnet's RPC and
 * then with Horizon's answer beside it; the second takes the first one's place.
 */
export function turn(state: Checked, action: Turn): Checked {
  if (action.id !== state.id) return state;
  if (action.type === "start") return { ...state, run: state.run + 1, checking: true };
  if (action.run !== state.run) return state;
  return { ...state, checking: false, receipt: action.receipt, shown: action.run };
}
