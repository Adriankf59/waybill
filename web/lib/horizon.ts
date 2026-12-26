// Testnet's Horizon, for one question: what became of a transaction.
//
// Horizon is Stellar's other public server. The RPC serves a vault's events
// for a limited stretch of ledgers; Horizon keeps each transaction long after
// that, with its result, its ledger and the transfers in it. The proof page
// asks it about the transactions a receipt names, and sends it nothing but
// their hashes. Only when it has none with one of them is it asked for more:
// how far its own history goes. This file only reads.
import { Asset } from "@stellar/stellar-sdk";

import type { LedgerRange } from "../../packages/sdk/src/index.ts";
import { chain, HORIZON } from "./config.ts";
import type { HorizonAnswer, HorizonTransaction } from "./witness.ts";

/** How long one answer may take. The receipt is on screen by then; a server that does not answer is said to be out of reach. */
const LIMIT_MS = 12_000;
/** Horizon's own word for "no such transaction". A 404 from something that stands in front of it does not carry this. */
const NO_SUCH = "https://stellar.org/horizon-errors/not_found";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function text(value: unknown, what: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`Horizon's ${what} is missing or malformed`);
  return value;
}

/** "2.0000000" as whole units. Horizon writes every amount with seven decimals. */
function units(value: unknown): bigint {
  const [whole, fraction] = text(value, "amount", /^\d{1,32}\.\d{7}$/).split(".");
  return BigInt(`${whole}${fraction}`);
}

/** The contract of the asset a transfer is in, as an invoice names it. */
const contractOf = (change: Json) =>
  (change.asset_type === "native" ? Asset.native() : new Asset(text(change.asset_code, "asset code", /^[A-Za-z0-9]{1,12}$/), text(change.asset_issuer, "asset issuer", /^G[A-Z2-7]{55}$/))).contractId(
    chain.networkPassphrase,
  );

/**
 * A transaction from Horizon's answer to `/transactions/<hash>/operations`
 * with the transaction joined in. Throws on an answer of any other shape or
 * for another transaction, so what is not understood is never shown.
 */
export function parseHorizon(raw: unknown, hash: string): HorizonTransaction {
  const embedded = isObject(raw) ? raw._embedded : null;
  const records = isObject(embedded) && Array.isArray(embedded.records) ? embedded.records.filter(isObject) : [];
  const transaction = records[0]?.transaction;
  if (!isObject(transaction)) throw new Error("Horizon's answer holds no transaction");
  if (transaction.hash !== hash || records.some((record) => record.transaction_hash !== hash)) throw new Error("Horizon answered for another transaction");
  if (typeof transaction.successful !== "boolean") throw new Error("Horizon does not say whether it succeeded");
  if (typeof transaction.ledger !== "number" || !Number.isSafeInteger(transaction.ledger)) throw new Error("Horizon names no ledger");
  const changes = records.flatMap((record) => (Array.isArray(record.asset_balance_changes) ? record.asset_balance_changes.filter(isObject) : []));
  return {
    successful: transaction.successful,
    ledger: transaction.ledger,
    closedAt: text(transaction.created_at, "time", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
    transfers: changes
      .filter((change) => change.type === "transfer")
      .map((change) => ({
        asset: contractOf(change),
        from: text(change.from, "sender", /^[A-Z2-7]{56,69}$/),
        to: text(change.to, "recipient", /^[A-Z2-7]{56,69}$/),
        amount: units(change.amount),
        muxId: change.destination_muxed_id === undefined ? null : text(change.destination_muxed_id, "mux id", /^\d{1,20}$/),
      })),
  };
}

/** A plain read. Rejects when the answer is not JSON, as one from a proxy's error page is not. */
async function get(path: string): Promise<{ status: number; said: unknown }> {
  const response = await fetch(`${HORIZON}${path}`, { signal: AbortSignal.timeout(LIMIT_MS) });
  return { status: response.status, said: await response.json() };
}

async function ask(hash: string): Promise<HorizonAnswer> {
  try {
    const { status, said } = await get(`/transactions/${hash}/operations?join=transactions&limit=200`);
    if (status === 404 && isObject(said) && said.type === NO_SUCH) return "not-held";
    return status === 200 ? parseHorizon(said, hash) : "unread";
  } catch {
    return "unread";
  }
}

/** The first and last ledger Horizon's history covers, by its own word. Null when it gives none, or is another network's. */
async function historyOf(): Promise<LedgerRange | null> {
  try {
    const { status, said } = await get("/");
    if (status !== 200 || !isObject(said) || said.network_passphrase !== chain.networkPassphrase) return null;
    const { history_elder_ledger: first, history_latest_ledger: last } = said;
    return Number.isSafeInteger(first) && Number.isSafeInteger(last) ? [first as number, last as number] : null;
  } catch {
    return null;
  }
}

export interface HorizonAnswers {
  answers: Map<string, HorizonAnswer>;
  /** The ledgers its history covers. Asked only when it had none of a transaction, and null when it was not asked or did not say. */
  history: LedgerRange | null;
}

/**
 * What Horizon has of each of these transactions. One it does not answer for
 * is said to be unread; this never fails.
 *
 * Horizon takes in a ledger a moment after it closed. So a transaction it does
 * not have is asked for once more after it has said how far its history goes:
 * what is still not there then is not in any ledger it covers.
 */
export async function horizonAnswers(hashes: string[]): Promise<HorizonAnswers> {
  const answers = new Map<string, HorizonAnswer>();
  const askAll = (some: string[]) => Promise.all(some.map(async (hash) => void answers.set(hash, await ask(hash))));
  await askAll(hashes);
  const missing = hashes.filter((hash) => answers.get(hash) === "not-held");
  if (missing.length === 0) return { answers, history: null };
  const history = await historyOf();
  if (history !== null) await askAll(missing);
  return { answers, history };
}
