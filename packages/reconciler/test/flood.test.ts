// What a stranger can send a vault, and what that costs everybody else. Anyone
// can name any invoice of any vault, in any token and as often as they like,
// and on a test network it costs them nothing. So how long others wait, what
// the network is asked and what is held in memory must not grow with it.
//
// Found on 2026-12-24 by an audit of the service. The limits that came in that
// day were too wide, or did not reach what they were for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";

import { parseEventId } from "../../sdk/src/index.ts";
import { follow, MoreToSettle, type InTurn, type ReconcileReport } from "../src/reconcile.ts";
import { MemoryVault, someone, XLM } from "./ledger.ts";

const KEY = Keypair.random();
const MADE_UP = "CCAT62BEIRIVMCPVL6LYRJNBXHAMD2A37VO7PZ2DKLEEP7LSCW33CVV4";
const [STRANGER, CUSTOMER] = [1, 2].map(someone) as [string, string];
/** What a service passes in that has other vaults to look after. */
const inTurn: InTurn = (job) => job();

const said = ({ outcomes, stopped }: ReconcileReport) => [
  ...outcomes.map((one) => `${one.transfer.muxId}: ${one.kind === "settled" ? `settled, ${one.status}` : one.reason}`),
  ...(stopped === null ? [] : [stopped.error instanceof MoreToSettle ? "next time" : (stopped.error as Error).message]),
];

// SRV-02. With a floor of a hundredth the first of these took 792 settlements,
// which is more than an hour, and the customer's order had expired by then.
test("eight orders paid in as many parts as can be keep a customer waiting for minutes, not until the order expires", async () => {
  for (const [part, settlements] of [[100n, 1], [1000n, 73]] as const) {
    const m = new MemoryVault(KEY.publicKey());
    const order = m.open(10_000n, 3600);
    for (let n = 0; n < 8; n++) m.pay(STRANGER, m.open(10_000n, 3600), part, { times: Number(10_000n / part) - 1 });
    m.pay(CUSTOMER, order, 10_000n);
    const paidAt = m.now;
    const pass = follow(m.vault(), KEY, 0, inTurn);
    for (let n = 0; n < 500 && m.settled.at(-1)?.invoice !== order && m.now - paidAt < 3600; n++) await pass();
    assert.equal(m.invoices.get(order)?.status, "Paid", `with parts of ${part}`);
    assert.deepEqual([m.settled.length, m.now - paidAt], [settlements, settlements * 5]);
  }
});

/** A vault with `many` open invoices, and how often its reconciler asked the network for one. */
function vaultOf(many: number) {
  const m = new MemoryVault(KEY.publicKey());
  for (let n = 0; n < many; n++) m.open(1000n);
  const vault = m.vault();
  const invoice = vault.invoice.bind(vault);
  const net = { asked: 0 };
  vault.invoice = (...call) => ((net.asked += 1), invoice(...call));
  const pass = follow(vault, KEY, 0, inTurn);
  return {
    m,
    net,
    pass,
    /** One transfer to each of the invoices. */
    flood: (amount: bigint, token = XLM) => {
      for (let id = 1n; id <= BigInt(many); id++) m.pay(STRANGER, id, amount, { token });
    },
    /** Passes until one gets through, and says how many that took. */
    through: async (): Promise<number> => {
      for (let n = 1; n < 100; n++) if ((await pass()).stopped === null) return n;
      return assert.fail("no pass got through");
    },
  };
}

// SRV-03. Eighty such transfers fit in one transaction. A pass asked for every
// invoice again and handed on after a hundred, so one transaction in fifteen
// seconds kept a shop's customers waiting until their orders had expired.
test("transfers that name every invoice cost a question for each of them once, and a customer who pays after the next ones is settled at once", async () => {
  const { m, net, pass, flood, through } = vaultOf(150);
  flood(1000n, MADE_UP);
  assert.deepEqual([await through(), net.asked], [2, 150]);
  /** The same again, and then a customer: how often the one pass that settles the payment asks for an invoice. */
  const customerAfter = async (id: bigint, amount: bigint, token?: string) => {
    flood(amount, token);
    m.pay(CUSTOMER, id, 1000n);
    const before = net.asked;
    const report = await pass();
    assert.deepEqual([said(report).at(-1), report.outcomes.length], [`${id}: settled, Paid`, 151]);
    return net.asked - before;
  };
  // In a token of the stranger's own. For the invoice the customer pays it is
  // asked, and for the one the last customer paid, which is another now.
  assert.deepEqual([await customerAfter(1n, 1000n, MADE_UP), await customerAfter(2n, 1000n, MADE_UP), await customerAfter(3n, 1000n, MADE_UP)], [1, 2, 2]);

  // With the smallest unit of the real one, which can be the rest of what is
  // due. So each invoice is asked for once more, now that every payment shows
  // that was counted before this reconciler came, but for the two of them that
  // were asked for lately. And then no more either.
  const before = net.asked;
  flood(1n);
  await through();
  assert.equal(net.asked - before, 148);
  assert.deepEqual([await customerAfter(4n, 1n), await customerAfter(5n, 1n), await customerAfter(6n, 1n)], [1, 2, 2]);
});

test("what was read of an invoice before does not keep the last part of its payment from being counted, whoever counted the rest", async () => {
  const { m, pass, flood, through } = vaultOf(3);
  /** Dust to every invoice, again and again, until nothing about them is asked any more. */
  const settledDown = async () => {
    for (let n = 0; n < 2; n++) {
      m.wait(120);
      flood(1n);
      await through();
    }
  };
  await settledDown();
  // Counted by this reconciler, the first part in one pass and the last in the next.
  m.pay(CUSTOMER, 1n, 995n);
  assert.deepEqual(said(await pass()), ["1: settled, Partial"]);
  m.pay(CUSTOMER, 1n, 5n);
  assert.deepEqual(said(await pass()), ["1: settled, Paid"]);

  // Counted by another copy of it, which tells this one nothing: the vault's cursor does.
  m.settle(parseEventId(m.pay(CUSTOMER, 2n, 995n)), 2n, 995n);
  m.pay(CUSTOMER, 2n, 5n);
  assert.deepEqual(said(await pass()), ["2: settled, Paid"]);
  // From then on it may be at work at any time, so it takes a while until a small part is again decided about without asking.
  m.settle(parseEventId(m.pay(CUSTOMER, 3n, 900n)), 3n, 900n);
  m.pay(STRANGER, 3n, 95n);
  assert.deepEqual(said(await pass()), ["3: too small to count"]);
  m.settle(parseEventId(m.pay(CUSTOMER, 3n, 95n)), 3n, 95n);
  m.pay(CUSTOMER, 3n, 5n);
  assert.deepEqual(said(await pass()), ["3: settled, Paid"]);
});

// SRV-05. The first pass over a vault reads from its first invoice on, seven
// days at the most, and held all of it in memory: twelve thousand transactions
// of a stranger's were enough for the service to run out, at every start.
test("a pass over one of several vaults holds ten thousand events at a time, goes on where it ended, and passes no payment", async () => {
  const m = new MemoryVault(KEY.publicKey());
  const id = m.open(1000n);
  for (let n = 0; n < 24; n++) m.pay(STRANGER, id, 1000n, { times: 500, token: MADE_UP });
  m.pay(CUSTOMER, id, 1000n);
  const pass = follow(m.vault(), KEY, 0, inTurn);
  const first = await pass();
  assert.deepEqual([first.outcomes.length, said(first).at(-1), m.settled.length], [10_000, "next time", 0]);
  // It has not read to the newest ledger, and does not say so.
  assert.deepEqual([first.stopped?.transfer, first.stopped?.invoiceId, first.scannedTo], [null, null, m.ledger - 5]);
  const second = await pass();
  assert.deepEqual([second.outcomes.length, said(second).at(-1), second.stopped, second.scannedTo], [2001, "1: settled, Paid", null, m.ledger - 1]);

  // Where there is no other vault, nobody waits, and whoever runs it has the memory for themselves.
  const alone = new MemoryVault(KEY.publicKey());
  alone.pay(STRANGER, alone.open(1000n), 1n, { times: 10_500, token: MADE_UP });
  alone.pay(CUSTOMER, 1n, 1000n);
  assert.deepEqual([(await follow(alone.vault(), KEY)()).outcomes.length, alone.settled.length], [10_501, 1]);
});

// The next pass reads the last three ledgers again. When those alone hold more
// than a pass does, a read that ended within them was followed by the same one
// for ever, and nothing after them was ever settled. Three hundred transactions
// make three such ledgers.
test("a payment behind crowded ledgers is settled, however many of them there are in a row", async () => {
  const m = new MemoryVault(KEY.publicKey());
  const id = m.open(1000n);
  for (let n = 0; n < 6; n++) m.pay(STRANGER, id, 1000n, { times: 3500, token: MADE_UP });
  m.pay(CUSTOMER, id, 1000n);
  const pass = follow(m.vault(), KEY, 0, inTurn);
  const seen: [number, number][] = [];
  for (let n = 0; n < 10; n++) {
    const report = await pass();
    seen.push([report.scannedTo, report.outcomes.length]);
    if (report.stopped === null) break;
  }
  assert.equal(m.invoices.get(id)?.status, "Paid", seen.map(([to, decided]) => `${decided} decided, up to ledger ${to}`).join("; "));
  // Each transfer was looked at once, and each pass got further than the last.
  assert.equal(seen.reduce((sum, [, decided]) => sum + decided, 0), 6 * 3500 + 1);
  assert.ok(seen.length === 2 && (seen[0] as [number, number])[0] < (seen[1] as [number, number])[0]);
});

test("where an invoice was opened is found also behind more events of the vault's own than are held at a time", async () => {
  const m = new MemoryVault(KEY.publicKey());
  m.pay(STRANGER, null, 20_000n);
  const paid = [1n, 2n, 3n, 4n, 5n].map((id) => (m.open(1000n), [id, parseEventId(m.pay(CUSTOMER, id, 1000n))] as const));
  const early = m.pay(STRANGER, 6n, 1000n);
  // Two events in each of five ledgers, and one in each of ten thousand. Only its owner can have a vault emit
  // something, and the owner can be the stranger.
  for (const [id, transfer] of paid) m.settle(transfer, id, 1000n);
  for (let n = 0; n < 10_200; n++) m.withdraw(STRANGER, 1n);
  assert.equal(m.open(1000n), 6n);
  const report = await follow(m.vault(), KEY, 0, inTurn)();
  assert.deepEqual([said(report), report.outcomes[0]?.transfer.position, m.settled.length], [["6: sent before the invoice"], parseEventId(early), 5]);
});
