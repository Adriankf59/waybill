// A receipt's transactions, held against testnet's other public server.
//
// A proof's checks are made of the vault's own events, and testnet's RPC
// serves those for a limited stretch of ledgers. After that they come from the
// service's recording, and the receipt says so. Horizon is Stellar's other
// public server for testnet, and nothing of Waybill's runs it. It keeps a
// transaction long after its events are gone: that it succeeded, in which
// ledger and when, and what it moved. So it can say, beside the checks, that
// the same payment and the same payout are there. And that they are not: once
// every event of an order comes from the service's recording, no other source
// here could say so.
//
// Pure: `horizon.ts` asks, this file compares.
import type { LedgerRange } from "../../packages/sdk/src/index.ts";
import type { CheckStatus, PublicReceipt } from "./proof.ts";

/** One transaction as Horizon gives it. */
export interface HorizonTransaction {
  successful: boolean;
  ledger: number;
  /** When that ledger closed. */
  closedAt: string;
  /** The transfers Horizon lists in it, with each token's contract, in whole units. It lists those of classic assets, and none of any other token. */
  transfers: { asset: string; from: string; to: string; amount: bigint; muxId: string | null }[];
}

/** What asking Horizon for a transaction came to: the transaction, its own word that it has none with that hash, or no answer. */
export type HorizonAnswer = HorizonTransaction | "not-held" | "unread";

/** Which fact of a transaction a line is about when it differs. `missing` is the transaction itself. */
export type HorizonFact = "result" | "ledger" | "time" | "amount" | "fee" | "missing";

/** One of the receipt's transactions held against Horizon's answer. */
export interface HorizonLine {
  /**
   * A transfer to the invoice; the transaction that marked it paid and paid it
   * out; or, when no event of that could be read, the one the shop's record names.
   */
  of: "payment" | "settlement" | "event";
  tx: string;
  status: CheckStatus;
  /** Why it was not compared whole: no answer, no such transaction in a history that may not reach its ledger, or one whose transfers Horizon does not list. */
  why: "unread" | "not-held" | "no-transfer" | null;
  /** Horizon's own: whether the transaction succeeded, the ledger it is in, and when that closed. */
  successful: boolean | null;
  ledger: number | null;
  closedAt: string | null;
  /** What Horizon shows it moved: to this invoice's address, or out of the vault to the merchant, with the fee beside it. */
  amount: string | null;
  fee: string | null;
  /** For a difference: the fact it is in, what the receipt says of it, and what Horizon does. In no language: the page puts it into words. */
  differs: HorizonFact | null;
  expected: string | null;
  found: string | null;
}

/**
 * What Horizon says of the transactions a receipt names. It does not keep the
 * vault's own events, so it cannot make a proof's checks, and what it confirms
 * raises no verdict.
 */
export interface HorizonWitness {
  askedAt: string;
  transactions: HorizonLine[];
}

/** What a receipt says of the transaction that paid the invoice out, and whose word that is: the ledger's events, or the shop's record. */
interface Payout {
  of: "settlement" | "event";
  tx: string;
  ledger: number | null;
  paidAt: string | null;
  net: string;
  fee: string;
  /** Null when only the shop's record speaks: it does not say where its money went. */
  payout: string | null;
}

/**
 * The payout as the ledger's events gave it. When none could be read, because
 * the RPC has dropped them and no recording was to be had, the shop's record
 * still names the transaction, and Horizon can be asked about that one.
 */
function payoutOf(receipt: PublicReceipt): Payout | null {
  const { settlement } = receipt.ledger;
  if (settlement !== null) return settlement.tx === null ? null : { ...settlement, tx: settlement.tx, of: "settlement" };
  const event = receipt.merchant?.event ?? null;
  return event === null || event.tx === null ? null : { of: "event", tx: event.tx, ledger: event.ledger, paidAt: event.paidAt, net: event.net, fee: event.fee, payout: null };
}

/** The transactions Horizon can be asked about: each payment's and the payout's, once each. */
export const transactionsOf = (receipt: PublicReceipt): string[] => [
  ...new Set([...receipt.ledger.payments.map((payment) => payment.tx), payoutOf(receipt)?.tx ?? null].filter((tx): tx is string => tx !== null)),
];

/** One fact: what the receipt says of it, beside what Horizon does. */
type Pair = [about: HorizonFact, claimed: string, read: string];

/** Of the transfers in a payment's transaction, the one to this invoice's address: the vault, with the invoice's number as its mux id. */
function paymentMoved(receipt: PublicReceipt, claimed: string, transfers: HorizonTransaction["transfers"]): Pair[] {
  const mine = transfers.filter((one) => one.to === receipt.vault && one.muxId === receipt.invoice).map((one) => one.amount.toString());
  return [["amount", claimed, mine.find((units) => units === claimed) ?? mine[0] ?? "0"]];
}

/** Of the transfers in the payout's transaction, what left the vault: to the payout address, and beside that the fee, whose account the receipt does not name. */
function payoutMoved(receipt: PublicReceipt, claimed: Payout, transfers: HorizonTransaction["transfers"]): Pair[] {
  const out = transfers.filter((one) => one.from === receipt.vault);
  const paidOut = claimed.payout === null ? out : out.filter((one) => one.to === claimed.payout);
  const net = paidOut.find((one) => one.amount.toString() === claimed.net) ?? paidOut[0];
  const beside = out.filter((one) => one !== net).map((one) => one.amount.toString());
  return [
    ["amount", claimed.net, net?.amount.toString() ?? "0"],
    ["fee", claimed.fee, beside.find((units) => units === claimed.fee) ?? beside[0] ?? "0"],
  ];
}

/** A transaction Horizon has, held against the receipt: the first pair that is not the same on both sides is the difference. */
function comparedLine(of: HorizonLine["of"], tx: string, answer: HorizonTransaction, facts: Pair[], moved: Pair[] | null): HorizonLine {
  const pairs: Pair[] = [["result", "succeeded", answer.successful ? "succeeded" : "failed"], ...facts, ...(moved ?? [])];
  const wrong = pairs.find(([, claimed, read]) => claimed !== read);
  return {
    of,
    tx,
    // With no transfer of the asset listed, what it moved was not compared, and the line does not say it agrees.
    status: wrong !== undefined ? "mismatch" : moved === null ? "unavailable" : "pass",
    why: wrong === undefined && moved === null ? "no-transfer" : null,
    successful: answer.successful,
    ledger: answer.ledger,
    closedAt: answer.closedAt,
    amount: moved?.[0]?.[2] ?? null,
    fee: moved?.[1]?.[2] ?? null,
    differs: wrong?.[0] ?? null,
    expected: wrong?.[1] ?? null,
    found: wrong?.[2] ?? null,
  };
}

/**
 * A transaction Horizon gave nothing of. That is a difference when Horizon
 * itself says there is none, in a history that covers the ledger the receipt
 * puts it in: what the receipt rests on is then not on the network. Of a
 * ledger outside that history, or when nobody could be asked how far it goes,
 * the same words say only that Horizon does not have it.
 */
function absentLine(of: HorizonLine["of"], tx: string, ledger: number | null, answer: "not-held" | "unread", history: LedgerRange | null): HorizonLine {
  const missing = answer === "not-held" && ledger !== null && history !== null && history[0] <= ledger && ledger <= history[1];
  return {
    of,
    tx,
    status: missing ? "mismatch" : "unavailable",
    why: missing ? null : answer,
    successful: null,
    ledger: null,
    closedAt: null,
    amount: null,
    fee: null,
    differs: missing ? "missing" : null,
    expected: missing ? tx : null,
    found: missing ? "none" : null,
  };
}

/**
 * A receipt with what Horizon said beside it, and what that weighs: what
 * differs there makes the layer whose word it differs from a MISMATCH, and is
 * counted beside the checks. What agrees there, and an answer that is missing,
 * change no verdict and no count. The lines and their weight go in together,
 * here alone, so that no receipt shows the one without the other.
 */
export function withWitness(receipt: PublicReceipt, horizon: HorizonWitness | null): PublicReceipt {
  const differing = (horizon?.transactions ?? []).filter((one) => one.status === "mismatch");
  const verdicts = { ...receipt.verdicts };
  for (const one of differing) verdicts[one.of === "event" ? "merchant" : "ledger"] = "MISMATCH";
  return { ...receipt, verdicts, coverage: { ...receipt.coverage, horizonDiffers: differing.length }, horizon };
}

/**
 * The receipt with what Horizon answered about its transactions held against
 * it (`withWitness` says what that weighs). `history` is the first and last
 * ledger Horizon says its history covers, or null when it did not say.
 */
export function withHorizon(receipt: PublicReceipt, answers: ReadonlyMap<string, HorizonAnswer>, askedAt: string, history: LedgerRange | null = null): PublicReceipt {
  const inLedger = (claimed: number, answer: HorizonTransaction): Pair => ["ledger", claimed.toString(), answer.ledger.toString()];
  const line = (
    of: HorizonLine["of"],
    tx: string,
    ledger: number | null,
    facts: (answer: HorizonTransaction) => Pair[],
    moved: (transfers: HorizonTransaction["transfers"]) => Pair[],
  ): HorizonLine => {
    const answer = answers.get(tx) ?? "unread";
    if (typeof answer === "string") return absentLine(of, tx, ledger, answer, history);
    const listed = answer.transfers.filter((one) => one.asset === receipt.asset);
    return comparedLine(of, tx, answer, facts(answer), listed.length === 0 ? null : moved(listed));
  };
  const transactions: HorizonLine[] = [];
  for (const { tx, ledger, amount } of receipt.ledger.payments) {
    if (tx === null) continue;
    transactions.push(
      line(
        "payment",
        tx,
        ledger,
        (answer) => [inLedger(ledger, answer)],
        (transfers) => paymentMoved(receipt, amount, transfers),
      ),
    );
  }
  const payout = payoutOf(receipt);
  if (payout !== null) {
    const moment = (iso: string) => new Date(iso).toISOString();
    transactions.push(
      line(
        payout.of,
        payout.tx,
        payout.ledger,
        (answer) => [
          ...(payout.ledger === null ? [] : [inLedger(payout.ledger, answer)]),
          ...(payout.paidAt === null ? [] : [["time", moment(payout.paidAt), moment(answer.closedAt)] satisfies Pair]),
        ],
        (transfers) => payoutMoved(receipt, payout, transfers),
      ),
    );
  }
  return withWitness(receipt, { askedAt, transactions });
}

/** Whether Horizon has every transaction the receipt names and agrees on each: what the ledger's card may add when its events come from a recording. */
export const horizonAgrees = (receipt: PublicReceipt): boolean =>
  receipt.horizon !== null && receipt.horizon.transactions.length > 0 && receipt.horizon.transactions.every((one) => one.status === "pass");
