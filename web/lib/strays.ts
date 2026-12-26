// The transfers that were too small to count, taken together by the invoice
// they were for. One transaction can bring dozens of them, and a list with a
// row and a button for each buries the payment somebody is waiting to get
// back. No React here.
import { sentBack } from "../../packages/reconciler/src/decide.ts";
import {
  comparePositions,
  parseEventId,
  parseSettlement,
  parseWithdrawal,
  positionKey,
  type RawEvent,
  type Transfer,
  type Withdrawal,
} from "../../packages/sdk/src/index.ts";
import type { Payers, Stray } from "./data.ts";

/** Several transfers for one invoice, each of them too small to count, as one row of the list. */
export interface SmallStrays {
  /** The newest one's. */
  key: string;
  muxId: bigint | null;
  token: string;
  count: number;
  /** What they come to. */
  amount: bigint;
  /** The ledger they came in, or the first and the last of them. */
  ledgers: string;
  /** Everyone who sent some, whoever sent most first. */
  payers: Payers;
}

const isSmall = (stray: Stray) => stray.reason === "too small to count";
const groupOf = (stray: Stray) => `${stray.muxId} ${stray.token}`;

/** The small ones of each invoice, in the order of the list. */
function byInvoice(strays: Stray[]): Map<string, Stray[]> {
  const groups = new Map<string, Stray[]>();
  for (const stray of strays.filter(isSmall)) {
    const group = groups.get(groupOf(stray));
    if (group === undefined) groups.set(groupOf(stray), [stray]);
    else group.push(stray);
  }
  return groups;
}

function joined(group: Stray[]): SmallStrays {
  const [newest, oldest] = [group[0] as Stray, group.at(-1) as Stray];
  const sums = new Map<string, bigint>();
  for (const { from, amount } of group) sums.set(from, (sums.get(from) ?? 0n) + amount);
  const from = [...sums].map(([address, amount]) => ({ address, amount }));
  return {
    key: newest.key,
    muxId: newest.muxId,
    token: newest.token,
    count: group.length,
    amount: from.reduce((sum, { amount }) => sum + amount, 0n),
    ledgers: oldest.ledger === newest.ledger ? `${newest.ledger}` : `${oldest.ledger}–${newest.ledger}`,
    payers: { from: from.sort((a, b) => (a.amount < b.amount ? 1 : a.amount > b.amount ? -1 : 0)), unknown: 0n, recorded: group.some(({ recorded }) => recorded) },
  };
}

/** The rows of the list, newest first as `strays` is. The small ones of an invoice are one, in the place of the newest; one alone stays as it is. */
export function rowsOf(strays: Stray[]): (Stray | SmallStrays)[] {
  const groups = byInvoice(strays);
  return strays.flatMap((stray): (Stray | SmallStrays)[] => {
    const group = groups.get(groupOf(stray)) ?? [];
    if (!isSmall(stray) || group.length === 1) return [stray];
    return group[0] === stray ? [joined(group)] : [];
  });
}

/**
 * `strays` without the small ones that went out together. `sentBack` knows a
 * return by its amount and its address, one transfer at a time, but what the
 * owner sends from such a row is the sum of several. So a withdrawal that
 * returned no single transfer, of just what the oldest small ones of an
 * invoice come to, is taken to be theirs. Left on the list they would be
 * offered again, and paid with money that is somebody else's.
 */
export function withoutSentTogether(strays: Stray[], transfers: Transfer[], ownEvents: RawEvent[]): Stray[] {
  const counted = new Set(ownEvents.map(parseSettlement).flatMap((settlement) => (settlement === null ? [] : [positionKey(settlement.reported)])));
  const withdrawals = ownEvents.map(parseWithdrawal).filter((withdrawal): withdrawal is Withdrawal => withdrawal !== null);
  const { rest } = sentBack(transfers.filter(({ position }) => !counted.has(positionKey(position))), withdrawals);
  const oldestFirst = [...byInvoice(strays).values()].map((group) => [...group].reverse());
  const gone = new Set<string>();
  for (const withdrawal of rest) {
    for (const group of oldestFirst) {
      if (group[0]?.token !== withdrawal.asset) continue;
      let sum = 0n;
      const last = group.findIndex(({ amount }) => (sum += amount) >= withdrawal.amount);
      const newest = group[last];
      if (last < 1 || newest === undefined || sum !== withdrawal.amount || comparePositions(parseEventId(newest.key), withdrawal.position) > 0) continue;
      for (const { key } of group.splice(0, last + 1)) gone.add(key);
      break;
    }
  }
  return strays.filter(({ key }) => !gone.has(key));
}
