/**
 * One real payment, taken from a recording of testnet, as the ledger of a
 * recovery replay. Node only: the browser gets the trace this helps to
 * make, never the recording.
 *
 * A recording (`packages/sdk/src/recording.ts`) is a copy of a vault's events
 * as the RPC served them. Before any of it is used, `checkRecordedPayment`
 * reads it with the SDK's own parsers and holds it against what one paid
 * invoice has to show: the vault and the network asked for, the invoice's
 * opening, every transfer the vault counted for it (addressed by the
 * invoice's mux id, in the invoice's asset, to this vault), the settlement
 * event that points at each transfer, and the paid event in the same
 * transaction as the last settlement, releasing what was counted. All of it
 * inside one stretch of ledgers the recording read in full, with no event
 * twice. When a published proof names the same invoice, the recording has
 * to agree with the event the shop acknowledged there.
 *
 * The check is of the copy against itself, and of its paid event against a
 * published proof. It reads no network, so it cannot tell a true copy from a
 * forgery that is consistent: nothing offline says where the transfer's or
 * the opening's transaction hash came from. What names the copy this
 * repository replays is its SHA-256, pinned in `test/replay.test.ts`; what
 * proves it is testnet itself.
 *
 * What passes becomes `RecordedLedger`: the vault as the delivery engine and
 * the shop meet it in the lab, revealing the recorded events in their order.
 * It decides nothing. Whether the invoice is paid is what the vault's own
 * events say, up to the last ledger the recording holds.
 *
 * Only the merchant's side is simulated, and nothing of the real shop's
 * record is used: the shop in the replay is a new one, on this machine, with
 * no order until the lab places one.
 */
import { createHash } from "node:crypto";
import { Asset } from "@stellar/stellar-sdk";

import type { OrderProof } from "./proof.ts";
import type { RecordedPayment } from "./trace.ts";
import { parseRecordedPayment, TESTNET } from "./trace.ts";
import {
  comparePositions,
  knownAssets,
  parseCreatedInvoiceId,
  parseEventId,
  parseRecording,
  parseSettlement,
  parseTransfer,
  positionKey,
  recordedEvents,
  type EventScan,
  type Invoice,
  type RawEvent,
  type Recording,
  type Transfer,
} from "../../sdk/src/index.ts";

/** How the RPC writes an event's id: its place on the ledger as 19 digits, then its index as 10. */
const RPC_EVENT_ID = /^\d{19}-\d{10}$/;

/** What the replay is to be about. A recording of anything else is refused. */
export interface Expected {
  network: string;
  vault: string;
  invoice: bigint;
}

/** A recording that passed, and what was read from it. */
export interface CheckedPayment {
  /** SHA-256 of the file's bytes: names the copy that was checked. */
  sha256: string;
  recording: Recording;
  /** The vault's events for the invoice, decoded, in the order they happened. */
  created: RawEvent;
  /** The transfers the vault counted for the invoice, oldest first, each with its settlement event. */
  counted: { transfer: Transfer; event: RawEvent; settled: RawEvent }[];
  paid: RawEvent;
  /** The public facts, as a version 3 trace carries them. */
  facts: RecordedPayment;
}

/** Why a recording cannot stand for the payment. Its message says which check failed. */
export class RecordingRefused extends Error {}

function refuse(why: string): never {
  throw new RecordingRefused(why);
}

const asData = (event: RawEvent): Record<string, unknown> => (typeof event.data === "object" && event.data !== null ? (event.data as Record<string, unknown>) : {});

/** The token contract's currency as the shop names it, on this network. */
function currencyOf(asset: string, network: string): "XLM" | "USDC" | null {
  if (asset === Asset.native().contractId(network)) return "XLM";
  const known = knownAssets(network).find((one) => one.contract === asset);
  return known?.code === "USDC" ? "USDC" : null;
}

/**
 * Reads `bytes` as a recording and checks that it shows one paid invoice
 * whole, as `expected` names it. Throws `RecordingRefused` with the reason
 * otherwise. With `proofs`, a published proof of the same invoice must agree
 * with it; the proof's merchant record is compared, never copied.
 */
export function checkRecordedPayment(bytes: Buffer | string, expected: Expected, proofs: OrderProof[] = []): CheckedPayment {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let raw: unknown;
  try {
    raw = JSON.parse(typeof bytes === "string" ? bytes : bytes.toString("utf8"));
  } catch {
    refuse("The file is not JSON");
  }
  // Every field and every event's XDR, or nothing: a recording with one damaged event is refused whole.
  const recording = parseRecording(raw);
  if (recording === null) refuse("The file is not a whole recording: a field is missing or malformed, or an event does not decode");
  if (recording.networkPassphrase !== expected.network) refuse(`The recording is of another network: ${recording.networkPassphrase}`);
  // The replay is labelled a testnet payment; a recording of any other network cannot carry that label.
  if (recording.networkPassphrase !== TESTNET) refuse("Only a recording of testnet can be replayed as a testnet payment");
  if (recording.vault !== expected.vault) refuse(`The recording is of another vault: ${recording.vault}`);
  // The SDK reads a flag that is not `true` as false; here a recording has to say it, one way or the other.
  if (typeof (raw as { truncated?: unknown }).truncated !== "boolean") refuse("The file is not a whole recording: it does not say whether it was cut short");
  if (recording.truncated) refuse("The recording stopped growing when it was full, so its last ledgers may be missing");
  const all = [...recording.own, ...recording.transfers];
  // The RPC writes an event's id one way only; another spelling of the same place could pass for another event.
  const odd = all.find((event) => !RPC_EVENT_ID.test(event.id));
  if (odd !== undefined) refuse(`The event id ${odd.id} is not written as the RPC writes one`);
  const places = all.map((event) => positionKey(parseEventId(event.id)));
  if (new Set(places).size !== places.length) refuse("The recording holds one event twice");
  for (const event of all) {
    // The id is the event's place on the ledger; its upper bits are the ledger it was in.
    if (Number(parseEventId(event.id).toid >> 32n) !== event.ledger) refuse(`The event ${event.id} says it is in ledger ${event.ledger}, and its id says otherwise`);
  }

  const { own, transfers } = recordedEvents(recording);
  if (own.some((event) => event.contractId !== recording.vault)) refuse("The recording holds an event of the vault that another contract emitted");
  const id = expected.invoice;
  const mine = own.filter((event) => event.topics[1] === id && typeof event.topics[0] === "string" && event.topics[0].startsWith("invoice_"));

  const created = mine.filter((event) => parseCreatedInvoiceId(event) === id);
  if (created.length !== 1) refuse(`The recording holds ${created.length} openings of invoice ${id}, where one was expected`);
  const opening = created[0] as RawEvent;
  const opened = asData(opening);
  // Bytes decode as a Uint8Array (a Buffer is one too).
  if (typeof opened.amount !== "bigint" || typeof opened.asset !== "string" || typeof opened.expires_at !== "bigint" || !(opened.meta_hash instanceof Uint8Array) || opened.meta_hash.length !== 32) {
    refuse("The invoice's opening does not carry its amount, asset, expiry and details' hash");
  }
  const asset = opened.asset;
  const currency = currencyOf(asset, recording.networkPassphrase);
  if (currency === null) refuse(`The invoice is in an asset the shop does not sell in: ${asset}`);

  const paidEvents = mine.filter((event) => event.topics[0] === "invoice_paid");
  if (paidEvents.length !== 1) refuse(`The recording holds ${paidEvents.length} paid events of invoice ${id}, where one was expected`);
  const paid = paidEvents[0] as RawEvent;
  const out = asData(paid);
  if (typeof out.net !== "bigint" || typeof out.fee !== "bigint" || typeof out.payout !== "string") refuse("The paid event does not carry what it released");
  if (out.net < 0n || out.fee < 0n) refuse("The paid event releases less than nothing");
  const other = mine.find((event) => !["invoice_created", "invoice_settled", "invoice_paid"].includes(String(event.topics[0])));
  if (other !== undefined) refuse(`The recording shows more happening to invoice ${id} than a payment: ${String(other.topics[0])}`);

  // Every settlement points at a transfer the recording holds, addressed to this invoice, in its asset, for that amount.
  const settledEvents = mine.filter((event) => event.topics[0] === "invoice_settled");
  if (settledEvents.length === 0) refuse(`The recording holds no settlement of invoice ${id}`);
  let running = 0n;
  const counted = settledEvents.map((event) => {
    const settlement = parseSettlement(event);
    if (settlement === null) refuse(`The settlement ${event.id} cannot be read`);
    if (settlement.amount <= 0n) refuse(`The settlement ${event.id} counts nothing`);
    // What the vault holds for the invoice after each settlement is what it has counted so far: nothing was paid out or refunded before the paid event.
    running += settlement.amount;
    if (asData(event).held !== running) refuse(`The settlement ${event.id} says the vault holds another amount than the transfers counted so far`);
    const reported = transfers.find((one) => positionKey(parseEventId(one.id)) === positionKey(settlement.reported));
    if (reported === undefined) refuse(`The settlement ${event.id} points at a transfer the recording does not hold`);
    const transfer = parseTransfer(reported);
    if (transfer === null) refuse(`The transfer ${reported.id} cannot be read`);
    if (transfer.to !== recording.vault) refuse(`The transfer ${reported.id} went to another address than the vault`);
    if (transfer.token !== asset) refuse(`The transfer ${reported.id} is in another asset than the invoice`);
    if (transfer.muxId !== id) refuse(`The transfer ${reported.id} was addressed to another invoice than ${id}`);
    if (transfer.amount !== settlement.amount) refuse(`The settlement ${event.id} counts another amount than its transfer carried`);
    if (comparePositions(transfer.position, parseEventId(opening.id)) <= 0 || comparePositions(parseEventId(event.id), transfer.position) <= 0) {
      refuse(`The transfer ${reported.id} is not between the invoice's opening and its settlement`);
    }
    // A payment is its payer's transaction, the opening the checkout key's, the settlement the reconciler's: three transactions.
    if (reported.txHash === opening.txHash || reported.txHash === event.txHash || reported.txHash === paid.txHash) {
      refuse(`The transfer ${reported.id} shares a transaction with the invoice's opening or its settlement`);
    }
    return { transfer, event: reported, settled: event };
  });
  const keys = counted.map((one) => positionKey(one.transfer.position));
  if (new Set(keys).size !== keys.length) refuse("Two settlements count the same transfer");
  // A transfer to the invoice that no settlement counts would be left out of the replay without a word.
  const stray = transfers.map(parseTransfer).find((one) => one !== null && one.muxId === id && !keys.includes(positionKey(one.position)));
  if (stray !== undefined && stray !== null) refuse(`The recording holds a transfer to invoice ${id} that no settlement counts`);

  const lastSettled = counted[counted.length - 1]?.settled as RawEvent;
  // The paid event is emitted by the same call as the last settlement: the same transaction, and the same operation.
  if (paid.txHash !== lastSettled.txHash || paid.ledger !== lastSettled.ledger || parseEventId(paid.id).toid !== parseEventId(lastSettled.id).toid) {
    refuse("The paid event is not in the transaction of the last settlement");
  }
  if (opening.txHash === paid.txHash) refuse("The invoice is opened and settled in one transaction");
  // An event's id names its transaction too: the upper bits of its operation are the ledger and the transaction's place in it.
  // Events in one transaction carry one hash, and events of two transactions two hashes.
  const involved = [opening, ...counted.flatMap((one) => [one.event, one.settled]), paid];
  const slotOf = (event: RawEvent) => parseEventId(event.id).toid >> 12n;
  for (const a of involved) {
    for (const b of involved) {
      if ((slotOf(a) === slotOf(b)) !== (a.txHash === b.txHash)) refuse(`The events ${a.id} and ${b.id} do not agree on which transaction they are in`);
    }
  }
  // A later ledger never closed earlier, and one ledger closed once.
  const story = [opening, ...counted.flatMap((one) => [one.event, one.settled]), paid].sort((a, b) => comparePositions(parseEventId(a.id), parseEventId(b.id)));
  story.forEach((event, index) => {
    const before = story[index - 1];
    if (before === undefined) return;
    const order = Date.parse(event.ledgerClosedAt) - Date.parse(before.ledgerClosedAt);
    if (order < 0 || (event.ledger === before.ledger && order !== 0)) refuse(`The event ${event.id} says its ledger closed at another time than the events around it`);
  });
  if (comparePositions(parseEventId(paid.id), parseEventId(lastSettled.id)) <= 0) refuse("The paid event comes before the settlement it follows");
  const total = counted.reduce((sum, one) => sum + one.transfer.amount, 0n);
  if (out.net + out.fee !== total) refuse("The paid event releases another amount than the transfers counted");
  if (total < opened.amount) refuse("The transfers counted do not cover what the invoice asks");

  // One stretch of ledgers read in full, from the invoice's opening to its settlement.
  if (!recording.ranges.some(([from, to]) => from <= opening.ledger && to >= paid.ledger)) {
    refuse("The recording does not hold every ledger from the invoice's opening to its settlement: there is a gap");
  }

  const fact = (event: RawEvent) => ({ tx: event.txHash, ledger: event.ledger, at: event.ledgerClosedAt, event: event.id });
  const facts: RecordedPayment = {
    kind: "recorded-testnet",
    network: TESTNET,
    vault: recording.vault,
    invoice: id.toString(),
    asset,
    currency,
    recording: { sha256, ranges: recording.ranges.map(([from, to]): [number, number] => [from, to]), recordedAt: recording.recordedAt },
    opened: { ...fact(opening), asked: opened.amount.toString() },
    payments: counted.map((one) => ({ ...fact(one.event), amount: one.transfer.amount.toString(), muxId: id.toString() })),
    settlement: {
      tx: paid.txHash,
      ledger: paid.ledger,
      at: paid.ledgerClosedAt,
      settled: counted.map((one) => one.settled.id),
      paid: paid.id,
      net: out.net.toString(),
      fee: out.fee.toString(),
    },
    proof: null,
  };
  // A published proof of the same invoice has to name this payment, or the two stories are of different payments.
  const same = proofs.filter((proof) => proof.basis === "testnet" && proof.network === recording.networkPassphrase && proof.vault === recording.vault && proof.invoice === id.toString());
  if (same.length > 1) refuse(`More than one published proof names invoice ${id} of this vault`);
  const proof = same[0];
  if (proof !== undefined) {
    if (proof.asset !== asset) refuse(`The published proof ${proof.id} names another asset than the recording`);
    const told = proof.merchant?.event ?? null;
    if (proof.merchant !== null && BigInt(proof.merchant.asked) !== opened.amount) refuse(`The published proof ${proof.id} asks another amount than the recorded invoice`);
    if (told !== null) {
      const agrees =
        told.id === paid.id &&
        told.tx === paid.txHash &&
        told.ledger === paid.ledger &&
        Date.parse(told.paidAt) === Date.parse(paid.ledgerClosedAt) &&
        BigInt(told.asked) === opened.amount &&
        BigInt(told.net) === out.net &&
        BigInt(told.fee) === out.fee;
      if (!agrees) refuse(`The published proof ${proof.id} names another paid event than the recording`);
      // Linked only when it was compared: a proof that holds no paid event says nothing about this one.
      facts.proof = proof.id;
    }
  }
  // The facts go out only as the trace's own reader would take them, so the two can never disagree about a payment.
  try {
    parseRecordedPayment(facts);
  } catch (error) {
    refuse(error instanceof Error ? error.message : String(error));
  }
  return { sha256, recording, created: opening, counted, paid, facts };
}

/**
 * The checked payment as a vault, for the lab: what `SimLedger` is to the
 * fixture scenarios. It shows the recorded events up to the point the replay
 * has reached, and the invoice as those events leave it. Nothing can be
 * done to it that the recording does not show.
 */
export class RecordedLedger {
  /** How many of the counted payments have been made in the replay. */
  private made = 0;
  private opened = false;
  readonly vault: string;
  /** Not in a recording. The lab never needs it for a recorded payment. */
  readonly feeBps = 0n;

  constructor(private readonly payment: CheckedPayment) {
    this.vault = payment.recording.vault;
  }

  private get invoiceId(): bigint {
    return BigInt(this.payment.facts.invoice);
  }

  /** The vault's events the replay has reached, oldest first. */
  all(): RawEvent[] {
    if (!this.opened) return [];
    const { created, counted, paid } = this.payment;
    const events = [created, ...counted.slice(0, this.made).map((one) => one.settled)];
    if (this.made === counted.length) events.push(paid);
    return events;
  }

  /** The shop opens its order's invoice: it has to be the recorded one, for the recorded asset and amount. */
  issue(invoice: { asset: string; amount: bigint }): { invoiceId: bigint; txHash: string; expiresAt: bigint } {
    if (this.opened) throw new Error("The recording holds one invoice, and it is open already");
    const data = asData(this.payment.created);
    if (invoice.asset !== data.asset || invoice.amount !== data.amount) throw new Error("The shop's order is not for the recorded invoice's asset and amount");
    this.opened = true;
    return { invoiceId: this.invoiceId, txHash: this.payment.created.txHash, expiresAt: data.expires_at as bigint };
  }

  /** The next recorded payment arrives, and the vault's events for it with it. Any other payment is not on record. */
  pay(invoiceId: bigint, amount: bigint): { status: Invoice["status"] } | { skipped: string } {
    const next = this.payment.counted[this.made];
    if (!this.opened || invoiceId !== this.invoiceId || next === undefined || next.transfer.amount !== amount) {
      throw new Error("That payment is not the next one on record");
    }
    this.made += 1;
    return { status: (this.read(invoiceId) as Invoice).status };
  }

  cancel(): never {
    throw new Error("The recording shows no cancellation");
  }

  /** The invoice as the vault's recorded events leave it at the point the replay has reached. */
  read(invoiceId: bigint): Invoice | null {
    if (!this.opened || invoiceId !== this.invoiceId) return null;
    const data = asData(this.payment.created);
    const received = this.payment.counted.slice(0, this.made).reduce((sum, one) => sum + one.transfer.amount, 0n);
    const paid = this.made === this.payment.counted.length;
    return {
      asset: data.asset as string,
      amount: data.amount as bigint,
      received,
      refunded: 0n,
      paidOut: paid ? received : 0n,
      expiresAt: data.expires_at as bigint,
      metaHash: Buffer.from(data.meta_hash as Uint8Array),
      status: paid ? "Paid" : received > 0n ? "Partial" : "Open",
    };
  }

  /** What `fetchEvents` would return for the vault's own events, from the replay's point of view. */
  scan(fromLedger: number): EventScan {
    const events = this.all();
    const [first] = this.payment.recording.ranges.find(([from, to]) => from <= this.payment.created.ledger && to >= this.payment.paid.ledger) ?? [fromLedger];
    const startLedger = Math.max(fromLedger, first);
    return { events: events.filter((event) => event.ledger >= startLedger), startLedger, latestLedger: events.at(-1)?.ledger ?? startLedger };
  }

  /** The transfers the replay has reached. The payer is the recording's, and goes nowhere from here. */
  incoming(): Transfer[] {
    return this.payment.counted.slice(0, this.made).map((one) => ({ ...one.transfer }));
  }

  /** The checkpoint a new webhook starts from: just before the first ledger the recording holds whole for this invoice. */
  checkpoint(): string {
    const [first] = this.payment.recording.ranges.find(([from, to]) => from <= this.payment.created.ledger && to >= this.payment.paid.ledger) ?? [this.payment.created.ledger];
    return `${(BigInt(first) << 32n).toString()}-0`;
  }
}
