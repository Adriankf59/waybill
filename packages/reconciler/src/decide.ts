import {
  comparePositions,
  held,
  parseCreatedInvoiceId,
  parseEventId,
  parseSettlement,
  positionKey,
  type Invoice,
  type Position,
  type RawEvent,
  type Transfer,
  type Withdrawal,
} from "../../sdk/src/index.ts";

export type SkipReason =
  | "nothing sent"
  | "no invoice number"
  | "unknown invoice"
  | "wrong asset"
  | "invoice closed"
  | "invoice expired"
  | "too small to count"
  | "sent before the invoice";

export type Decision = { action: "settle"; invoiceId: bigint } | { action: "skip"; reason: SkipReason };

/** An invoice takes at most this many part payments before it is paid. */
const MOST_PARTS = 10n;

/**
 * The least a part payment has to bring: a tenth of what the invoice asks
 * for, rounded up.
 *
 * Counting a transfer takes a transaction of the reconciler's, and those go
 * out one after another, five seconds or more apiece. With no floor, one
 * transaction of a stranger's that holds sixty-six transfers of the smallest
 * unit made sixty-six of them, and a customer who paid afterwards waited
 * behind every one, until the order expired. A hundredth was too little of a
 * floor where money is free: on a test network eight orders, each paid in
 * ninety-nine parts, kept a shop busy for an hour. With a tenth an invoice
 * costs ten at most, and each has brought the merchant a tenth of the price.
 * Who pays from two or three wallets stays well above it, and who tops up
 * what an exchange took off as its fee covers the rest, which always counts.
 *
 * It is a share and not an amount because a vault takes any token, and no
 * token says what its smallest unit is worth: a fixed number that is dust in
 * one is a fair payment in another. Rounded up it is never less than one unit.
 */
export const smallestPart = (invoice: Invoice): bigint => (invoice.amount + MOST_PARTS - 1n) / MOST_PARTS;

/**
 * What to do with one transfer into the vault.
 *
 * `invoice` is the invoice named by the transfer's mux id, or null when the
 * vault has none with that number, as of the transfer's ledger or later.
 * `now` is the ledger clock in unix seconds. `opened` is where the invoice
 * was opened (`openingsOf`), or null when nothing says that it was after the
 * transfer.
 *
 * A skipped transfer is not lost: it stays in the vault as unallocated funds
 * that only the owner can refund or withdraw. And it stays skipped. Every
 * reason here holds for good, so the owner can send the money back and it is
 * not counted afterwards with the money of whoever pays next.
 */
export function decide(transfer: Transfer, invoice: Invoice | null, now: number, opened: Position | null = null): Decision {
  // A token lets anyone send nothing, to any number and as often as they like.
  if (transfer.amount <= 0n) {
    return { action: "skip", reason: "nothing sent" };
  }
  if (transfer.muxId === null || transfer.muxId === 0n) {
    return { action: "skip", reason: "no invoice number" };
  }
  // The number may still be given out, but only after this transfer: see the last reason.
  if (invoice === null) {
    return { action: "skip", reason: "unknown invoice" };
  }
  // Anyone can deploy a contract that emits `transfer` events. Only the
  // invoice's own token counts.
  if (transfer.token !== invoice.asset) {
    return { action: "skip", reason: "wrong asset" };
  }
  if (invoice.status !== "Open" && invoice.status !== "Partial") {
    return { action: "skip", reason: "invoice closed" };
  }
  if (invoice.expiresAt !== 0n && BigInt(now) > invoice.expiresAt) {
    return { action: "skip", reason: "invoice expired" };
  }
  // What covers the rest counts, however little is left to pay.
  if (transfer.amount < smallestPart(invoice) && transfer.amount < invoice.amount - held(invoice)) {
    return { action: "skip", reason: "too small to count" };
  }
  // Nobody can have been given the address of an invoice that was not there
  // yet. Whoever guessed it has had their money sent back, for all we know.
  if (opened !== null && comparePositions(transfer.position, opened) < 0) {
    return { action: "skip", reason: "sent before the invoice" };
  }
  return { action: "settle", invoiceId: transfer.muxId };
}

/** Where each invoice was opened that these events of the vault's show being opened. One that is missing was opened before them, or after. */
export function openingsOf(ownEvents: RawEvent[]): Map<bigint, Position> {
  const openings = new Map<bigint, Position>();
  for (const event of ownEvents) {
    const id = parseCreatedInvoiceId(event);
    if (id !== null) openings.set(id, parseEventId(event.id));
  }
  return openings;
}

/**
 * Which of `transfers` the owner sent back, by position, and the withdrawals
 * that returned none of them. The vault does not say what a withdrawal was
 * for. One of the same amount, to the transfer's sender and after it, is
 * taken to be its return: the oldest such transfer's, and only one's.
 */
export function sentBack(transfers: Transfer[], withdrawals: Withdrawal[]): { returned: Map<string, Withdrawal>; rest: Withdrawal[] } {
  const oldestFirst = [...transfers].sort((a, b) => comparePositions(a.position, b.position));
  const returned = new Map<string, Withdrawal>();
  const rest: Withdrawal[] = [];
  for (const withdrawal of [...withdrawals].sort((a, b) => comparePositions(a.position, b.position))) {
    const transfer = oldestFirst.find(
      (one) =>
        one.token === withdrawal.asset &&
        one.from === withdrawal.to &&
        one.amount === withdrawal.amount &&
        comparePositions(one.position, withdrawal.position) < 0 &&
        !returned.has(positionKey(one.position)),
    );
    if (transfer === undefined) rest.push(withdrawal);
    else returned.set(positionKey(transfer.position), withdrawal);
  }
  return { returned, rest };
}

/** Something the vault did, with its place and time. */
interface Move {
  name: unknown;
  /** The number of the invoice, when it was about one. */
  invoice: unknown;
  position: Position;
  /** When its ledger closed, in unix seconds. */
  at: number;
  /** What it moved, when it says so. */
  amount: bigint;
  /** The transfer it counts, when it is a settlement. */
  reported: Position | null;
}

function moveOf(event: RawEvent): Move {
  const { amount } = (event.data ?? {}) as { amount?: unknown };
  return {
    name: event.topics[0],
    invoice: event.topics[1],
    position: parseEventId(event.id),
    at: Math.floor(Date.parse(event.ledgerClosedAt) / 1000),
    amount: typeof amount === "bigint" ? amount : 0n,
    reported: parseSettlement(event)?.reported ?? null,
  };
}

/**
 * `invoice` as it was just before `moment`, or as it is when that is null,
 * from what it says now and what the vault did with it since. An invoice
 * closes once: one that is closed, and did not close after `moment`, was
 * closed already. The node that was asked for it can be behind these events:
 * then it has closed, or received more, although the answer does not say so.
 */
function justBefore(moment: Position | null, invoice: Invoice, moves: Move[]): Invoice {
  const counted = moves.reduce((sum, { name, amount }) => (name === "invoice_settled" ? sum + amount : sum), 0n);
  const then = { ...invoice, received: counted > invoice.received ? counted : invoice.received };
  let closed = false;
  for (const { name, position, amount } of moves) {
    const closes = name === "invoice_paid" || name === "invoice_cancelled";
    if (moment === null || comparePositions(position, moment) < 0) {
      closed ||= closes;
      continue;
    }
    if (name === "invoice_settled") then.received -= amount;
    if (name === "invoice_refunded") then.refunded -= amount;
    if (name === "invoice_paid") then.paidOut = 0n;
    if (closes) then.status = "Partial";
  }
  if (closed && (then.status === "Open" || then.status === "Partial")) then.status = "Paid";
  return then;
}

/**
 * Why no settlement counts each of `transfers`, oldest first, by the rules the
 * reconciler goes by. Null for one that still has to be counted, or had to be.
 * The dashboard gives its owner the reason, and `verify` gives it to whoever
 * asks: both have it from here, or they tell two stories about one transfer.
 *
 * A transfer behind the cursor was passed by the first settlement of a later
 * one, so that is the moment it is judged as of: whatever had closed the
 * invoice by then is a reason, and what came afterwards is none. When that
 * moment is not in view, nothing is claimed. One that waits is judged as
 * things stand, behind the payments that wait before it.
 */
export function whyNotCounted(
  transfers: Transfer[],
  vault: {
    invoices: Map<bigint, Invoice>;
    cursor: Position | null;
    /** What the vault emitted, as far back as it was read. */
    events: RawEvent[];
    /** The ledger clock, in unix seconds. */
    now: number;
    /** The ledger from which on everything was read, when something before it was not. */
    inViewFrom?: number;
  },
): Map<Transfer, SkipReason | "not in view" | null> {
  const openings = openingsOf(vault.events);
  const moves = vault.events.map(moveOf).sort((a, b) => comparePositions(a.position, b.position));
  const about = new Map<unknown, Move[]>();
  for (const move of moves) {
    const alike = about.get(move.invoice);
    if (alike === undefined) about.set(move.invoice, [move]);
    else alike.push(move);
  }
  const settlements = moves.filter((move) => move.reported !== null);

  const reasons = new Map<Transfer, SkipReason | "not in view" | null>();
  /** What the payments that wait bring to each invoice, up to the one looked at. */
  const coming = new Map<bigint, bigint>();
  /** The first settlement of a transfer after the one looked at. The cursor only moves forward, and so does this. */
  let by = 0;
  for (const transfer of [...transfers].sort((a, b) => comparePositions(a.position, b.position))) {
    const { muxId, position } = transfer;
    const invoice = muxId === null ? undefined : vault.invoices.get(muxId);
    if (muxId === null || invoice === undefined) {
      const decision = decide(transfer, null, vault.now);
      reasons.set(transfer, decision.action === "skip" ? decision.reason : null);
      continue;
    }
    const waits = vault.cursor === null || comparePositions(position, vault.cursor) > 0;
    let [moment, now]: [Position | null, number] = [null, vault.now];
    if (!waits) {
      while (settlements[by] !== undefined && comparePositions(settlements[by]?.reported ?? position, position) <= 0) by += 1;
      const passed = settlements[by];
      if (passed === undefined || transfer.ledger < (vault.inViewFrom ?? 0)) {
        reasons.set(transfer, "not in view");
        continue;
      }
      [moment, now] = [passed.position, passed.at];
    }
    const then = justBefore(moment, invoice, about.get(muxId) ?? []);
    // What waits before it is counted first, and can leave so little to pay that this covers it.
    if (waits) then.received += coming.get(muxId) ?? 0n;
    const decision = decide(transfer, then, now, openings.get(muxId));
    reasons.set(transfer, decision.action === "skip" ? decision.reason : null);
    if (waits && decision.action === "settle") coming.set(muxId, (coming.get(muxId) ?? 0n) + transfer.amount);
  }
  return reasons;
}

/** What the vault holds right after it refused to settle a transfer, as of the transfer's ledger or later. */
export interface AfterRefusal {
  cursor: Position | null;
  invoice: Invoice | null;
  now: number;
  /** Funds in the transfer's token that belong to no invoice. */
  unallocated: bigint;
}

/**
 * Whether a refused `settle` was the vault's own word on `transfer`, which is
 * final, or the token's, which lasts only until someone puts an account right.
 *
 * `settle` pays a covered invoice out in the same call, so the error can come
 * from the token: the payout account has no trustline for the asset, say.
 * Both contracts count their errors from 1, so the number does not tell whose
 * it is, and it is not asked for here. But every reason of the vault's own
 * shows from outside, and this looks for one.
 * Taking the token's refusal for the vault's would let a later payment
 * through, and the vault's cursor would have passed this one for good.
 */
export function refusedByVault(transfer: Transfer, after: AfterRefusal): boolean {
  if (after.cursor !== null && comparePositions(transfer.position, after.cursor) <= 0) return true;
  if (decide(transfer, after.invoice, after.now).action === "skip") return true;
  return transfer.amount > after.unallocated;
}
