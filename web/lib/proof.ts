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
// made field by field in `receiptOf`. Nothing else reaches the screen.
import { Buffer } from "buffer";

import { audit } from "../../packages/reconciler/src/verify.ts";
import { judge, type Deployment, type Reading } from "../../packages/release/src/deployment.ts";
import { comparePositions, ledgerOf, parseSettlement, positionKey, type Invoice, type RawEvent, type Settlement, type Transfer } from "../../packages/sdk/src/index.ts";
import { FIXTURE_NETWORK, parseProofs, PROOF_ID, type Basis, type MerchantRecord, type OrderProof, type Proofs } from "../../packages/shop/src/proof.ts";
import { paidRecord, toView, type InvoiceEvents, type ViewStatus } from "./data.ts";
import { modelOf, type OrderModel } from "./order.ts";

export type { Basis, MerchantRecord, OrderProof, Proofs };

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

async function reading<T>(read: () => Promise<T>): Promise<Reading<T>> {
  try {
    return { read: true, value: await read() };
  } catch (error) {
    return { read: false, why: error instanceof Error ? error.message : String(error) };
  }
}

/** Reads everything again. A read that fails is kept as not read; it is never turned into an answer. */
export async function gather(readers: Readers): Promise<LedgerEvidence> {
  const [network, invoice, events, feeBps, executable] = await Promise.all([
    reading(readers.network),
    reading(readers.invoice),
    reading(readers.events),
    reading(readers.feeBps),
    reading(readers.executable),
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

/** Why a check could not be made, or what kind of difference it found. */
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
  settlement: { tx: string | null; paidAt: string | null; net: bigint; fee: bigint; payout: string; source: Source } | null;
  feeBps: number | null;
  /** The code the vault runs, and what the manifest says of it. */
  code: { runs: string | null; build: string | null; kind: "release" | "unattested" | null; tag: string | null; role: string | null };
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
    checks.push({ layer, key, status, source, why: more.why ?? null, expected: more.expected ?? null, found: more.found ?? null });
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
  const eventSource: Source = fixture ? "fixture" : events?.recorded ? "recorded" : "ledger";

  if (!onNetwork) add("ledger", "invoice", "unavailable", null, { why: away });
  else if (!evidence.invoice.read) add("ledger", "invoice", "unavailable", null, { why: "unread" });
  else if (invoice === null) add("ledger", "invoice", "mismatch", ledgerSource, { why: "no-invoice", expected: `#${proof.invoice}`, found: "none" });
  else add("ledger", "invoice", "pass", ledgerSource);

  if (invoice === null) add("ledger", "asset", "unavailable", null, { why: onNetwork ? (evidence.invoice.read ? "no-invoice" : "unread") : away });
  else if (invoice.asset !== proof.asset) add("ledger", "asset", "mismatch", ledgerSource, { expected: proof.asset, found: invoice.asset });
  else add("ledger", "asset", "pass", ledgerSource);

  const settlements: Settlement[] =
    events === null ? [] : events.own.map(parseSettlement).filter((one): one is Settlement => one !== null && one.invoiceId === id);
  const record = events === null ? null : paidRecord(id, events.own, events.transfers);
  const missing: Why = !onNetwork ? away : !evidence.events.read ? "unread" : "no-events";
  const isPaid = invoice?.status === "Paid";

  // Every counted payment has to point at a transfer that was addressed to this invoice, in its asset, for that amount.
  if (invoice === null || events === null) add("ledger", "transfers", "unavailable", null, { why: invoice === null && onNetwork && evidence.invoice.read ? "no-invoice" : missing });
  else if (settlements.length === 0) add("ledger", "transfers", "unavailable", null, { why: invoice.received > 0n ? "no-events" : "not-paid" });
  else {
    const findings = audit({
      transfers: events.transfers,
      settlements,
      invoices: new Map([[id, invoice]]),
      allocated: new Map(),
      cursor: null,
      scannedFrom: 0,
      ranges: events.ledgers,
      // Totals are a matter for a whole vault. This invoice's own total is checked below.
      complete: false,
    });
    const wrong = findings.find((finding) => finding.level === "mismatch");
    const unchecked = findings.some((finding) => finding.level === "note" && finding.message.includes("was not checked."));
    if (wrong !== undefined) add("ledger", "transfers", "mismatch", eventSource, { found: wrong.message });
    else if (unchecked) add("ledger", "transfers", "unavailable", null, { why: "no-events" });
    else add("ledger", "transfers", "pass", eventSource);
  }

  // What the vault says it received is what its counted payments add up to. Whole numbers, never rounded.
  const counted = settlements.reduce((sum, one) => sum + one.amount, 0n);
  if (invoice === null || events === null) add("ledger", "total", "unavailable", null, { why: invoice === null && onNetwork && evidence.invoice.read ? "no-invoice" : missing });
  else if (!events.complete) add("ledger", "total", "unavailable", null, { why: "no-events" });
  else if (counted !== invoice.received) add("ledger", "total", "mismatch", eventSource, { expected: text(invoice.received), found: text(counted) });
  else add("ledger", "total", "pass", eventSource);

  if (invoice === null) add("ledger", "paid", "unavailable", null, { why: onNetwork ? (evidence.invoice.read ? "no-invoice" : "unread") : away });
  else if (!isPaid) add("ledger", "paid", "unavailable", ledgerSource, { why: "not-paid" });
  else add("ledger", "paid", "pass", ledgerSource);

  // What the vault's paid event says went out is what the invoice says was paid out, and the fee is the vault's own rate of it.
  if (invoice === null || !isPaid) add("ledger", "payout", "unavailable", null, { why: invoice === null ? missing : "not-paid" });
  else if (record === null) add("ledger", "payout", "unavailable", null, { why: missing });
  else if (record.net + record.fee !== invoice.paidOut) add("ledger", "payout", "mismatch", eventSource, { expected: text(invoice.paidOut), found: text(record.net + record.fee) });
  else add("ledger", "payout", "pass", eventSource);

  const feeBps = onNetwork && evidence.feeBps.read ? evidence.feeBps.value : null;
  if (invoice === null || !isPaid) add("ledger", "fee", "unavailable", null, { why: invoice === null ? missing : "not-paid" });
  else if (record === null || feeBps === null) add("ledger", "fee", "unavailable", null, { why: record === null ? missing : "unread" });
  else {
    const due = (invoice.paidOut * BigInt(feeBps)) / 10_000n;
    if (record.fee !== due) add("ledger", "fee", "mismatch", eventSource, { expected: text(due), found: text(record.fee) });
    else add("ledger", "fee", "pass", eventSource);
  }

  // --- the merchant's record ------------------------------------------------
  const merchant = proof.merchant;
  if (merchant !== null) {
    if (invoice === null) add("merchant", "order-amount", "unavailable", null, { why: missing === "no-events" ? "unread" : missing });
    else if (BigInt(merchant.asked) !== invoice.amount) add("merchant", "order-amount", "mismatch", "merchant", { expected: merchant.asked, found: text(invoice.amount) });
    else add("merchant", "order-amount", "pass", "merchant");

    // The event the shop acknowledged has to be the vault's own paid event for this invoice: same moment, same transaction where one is known.
    const event = merchant.event;
    let sameEvent = false;
    if (event === null) add("merchant", "event", "unavailable", null, { why: "no-event" });
    else if (record === null) add("merchant", "event", "unavailable", null, { why: missing });
    else if (event.tx !== null && record.settleTx !== "" && event.tx !== record.settleTx) add("merchant", "event", "mismatch", "merchant", { expected: event.tx, found: record.settleTx });
    else if (Date.parse(event.paidAt) !== record.paidAt) add("merchant", "event", "mismatch", "merchant", { expected: event.paidAt, found: new Date(record.paidAt).toISOString() });
    else sameEvent = add("merchant", "event", "pass", "merchant");

    if (event === null) add("merchant", "event-amounts", "unavailable", null, { why: "no-event" });
    else if (record === null || invoice === null) add("merchant", "event-amounts", "unavailable", null, { why: missing });
    else if (BigInt(event.net) !== record.net || BigInt(event.fee) !== record.fee) {
      add("merchant", "event-amounts", "mismatch", "merchant", { expected: `${event.net} + ${event.fee}`, found: `${record.net} + ${record.fee}` });
    } else if (BigInt(event.asked) !== invoice.amount) add("merchant", "event-amounts", "mismatch", "merchant", { expected: event.asked, found: text(invoice.amount) });
    else add("merchant", "event-amounts", "pass", "merchant");

    // A right to the file counts as shown only when the event it was granted on is the ledger's own for this invoice.
    if (merchant.entitlements === 0) add("merchant", "entitlement", "unavailable", "merchant", { why: "not-paid" });
    else if (invoice !== null && !isPaid) add("merchant", "entitlement", "mismatch", "merchant", { expected: "Paid", found: invoice.status });
    else if (checks.some((check) => check.layer === "merchant" && check.status === "mismatch")) add("merchant", "entitlement", "mismatch", "merchant", { expected: "1", found: "0" });
    else if (!sameEvent || invoice === null) add("merchant", "entitlement", "unavailable", "merchant", { why: missing });
    else add("merchant", "entitlement", "pass", "merchant");
  }

  // --- the deployment -------------------------------------------------------
  const listed = deployment?.contracts.find((contract) => contract.id === proof.vault) ?? null;
  const build = listed === null ? null : (deployment?.builds.find((one) => one.sha256 === listed.build) ?? null);
  const code: Facts["code"] = {
    runs: evidence.executable.read ? evidence.executable.value : null,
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
    payments: [...settlements]
      .sort((a, b) => comparePositions(a.reported, b.reported))
      .map((one) => {
        // The transaction of a payment is the transfer's own, when the transfer was read.
        const transfer = events?.transfers.find((sent) => positionKey(sent.position) === positionKey(one.reported));
        return { amount: one.amount, ledger: ledgerOf(one.reported), tx: transfer === undefined || transfer.txHash === "" ? null : transfer.txHash, source: eventSource };
      }),
    settlement:
      record === null
        ? null
        : { tx: record.settleTx === "" ? null : record.settleTx, paidAt: Number.isFinite(record.paidAt) ? new Date(record.paidAt).toISOString() : null, net: record.net, fee: record.fee, payout: record.payout, source: eventSource },
    feeBps,
    code,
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

export const RECEIPT_SCHEMA = "waybill-public-receipt/1";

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
    settlement: { tx: string | null; paidAt: string | null; net: string; fee: string; payout: string; source: Source } | null;
    feeBps: number | null;
  };
  merchant: MerchantRecord | null;
  deployment: { runs: string | null; build: string | null; kind: "release" | "unattested" | null; tag: string | null; role: string | null };
  verdicts: Record<Layer, Verdict>;
  checks: Check[];
  coverage: { checks: number; agree: number; differ: number; unchecked: number };
}

export function receiptOf(proof: OrderProof, report: Report, checkedAt: string): PublicReceipt {
  const { facts } = report;
  const merchant = proof.merchant;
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
              paidAt: facts.settlement.paidAt,
              net: facts.settlement.net.toString(),
              fee: facts.settlement.fee.toString(),
              payout: facts.settlement.payout,
              source: facts.settlement.source,
            },
      feeBps: facts.feeBps,
    },
    merchant:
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
          },
    deployment: { runs: facts.code.runs, build: facts.code.build, kind: facts.code.kind, tag: facts.code.tag, role: facts.code.role },
    verdicts: { ledger: report.verdicts.ledger, merchant: report.verdicts.merchant, deployment: report.verdicts.deployment },
    checks: report.checks.map((check) => ({
      layer: check.layer,
      key: check.key,
      status: check.status,
      source: check.source,
      why: check.why,
      expected: check.expected,
      found: check.found,
    })),
    coverage: {
      checks: report.checks.length,
      agree: report.checks.filter((check) => check.status === "pass").length,
      differ: report.checks.filter((check) => check.status === "mismatch").length,
      unchecked: report.checks.filter((check) => check.status === "unavailable").length,
    },
  };
}

/** The receipt as a file: the same object, as text. */
export const receiptText = (receipt: PublicReceipt) => `${JSON.stringify(receipt, null, 2)}\n`;

/* ------------------------------------------------------------ verify again */

/** What the page holds of its checks: the last receipt, and which run it is waiting for. */
export interface Checked {
  id: string;
  /** Counts the runs. An answer carries the number of the run that asked for it. */
  run: number;
  checking: boolean;
  receipt: PublicReceipt | null;
  model: OrderModel | null;
}

export type Turn = { type: "start"; id: string } | { type: "done"; id: string; run: number; receipt: PublicReceipt; model: OrderModel | null };

export const unchecked = (id: string): Checked => ({ id, run: 0, checking: false, receipt: null, model: null });

/**
 * A press of Verify again starts a new run and keeps the last receipt on
 * screen meanwhile. An answer is taken only if it is for this proof and for
 * the newest run: one that comes late, for a run before or for another
 * proof, changes nothing.
 */
export function turn(state: Checked, action: Turn): Checked {
  if (action.id !== state.id) return state;
  if (action.type === "start") return { ...state, run: state.run + 1, checking: true };
  if (action.run !== state.run) return state;
  return { ...state, checking: false, receipt: action.receipt, model: action.model };
}
