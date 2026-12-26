// The same transfer, as three parts of Waybill see it: the reconciler, which
// counts it or never will; the dashboard's list, from which the owner sends it
// back; and the audit, which says afterwards whether both were right. They go
// by one set of rules (`decide.ts`), and money is lost where they do not agree.
//
// Found on 2026-12-24 by a security audit: a payment that was sent back and
// still paid an order (SC-03), small payments that kept a shop's customers
// waiting until their orders expired (SC-02), and an audit that found no fault
// with either, or with a payment that was never counted (SC-10).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";

import { comparePositions, ContractError, ledgerOf, parseEventId, positionKey, recordVault, type Invoice, type Position, type Recording, type Vault } from "../../sdk/src/index.ts";
import { findStrays, History, loadInvoices, withinFunds, type Stray } from "../../../web/lib/data.ts";
import { follow, MoreToSettle, type InTurn, type ReconcileReport } from "../src/reconcile.ts";
import { verifyLines } from "../src/report.ts";
import { verify, type Finding, type VerifyReport } from "../src/verify.ts";
import { MemoryVault, someone, XLM } from "./ledger.ts";

const KEY = Keypair.random();
const MADE_UP = "CCAT62BEIRIVMCPVL6LYRJNBXHAMD2A37VO7PZ2DKLEEP7LSCW33CVV4";
const [STRANGER, CUSTOMER, ANOTHER] = [1, 2, 3].map(someone) as [string, string, string];
/** What a service passes in that has other vaults to look after. */
const inTurn: InTurn = (job) => job();

const said = ({ outcomes, stopped }: ReconcileReport) => [
  ...outcomes.map((one) => `${one.transfer.muxId}: ${one.kind === "settled" ? `settled, ${one.status}` : one.reason}`),
  ...(stopped === null ? [] : [`${stopped.transfer?.muxId}: ${stopped.error instanceof MoreToSettle ? "next time" : (stopped.error as Error).message}`]),
];
const count = (list: string[]) => Object.fromEntries([...new Set(list)].map((one) => [one, list.filter((other) => other === one).length]));

/** What the dashboard lists for its owner to send back, read as the page reads it. */
async function offered(m: MemoryVault, history: History): Promise<Stray[]> {
  const vault = m.vault();
  const numbered = await vault.numbering();
  const [invoices, cursor] = [await loadInvoices(vault, numbered), await vault.cursor()];
  await history.refresh();
  const found = findStrays({ transfers: history.incoming(), ownEvents: history.events(), invoices, cursor, now: m.now, asOf: numbered.ledger, tokens: new Set([XLM]) });
  return withinFunds(found, new Map([[XLM, m.outside()]])).shown;
}

const told = (report: VerifyReport) => {
  const of = (level: Finding["level"]) => report.findings.filter((one) => one.level === level).map((one) => one.message);
  return { ok: report.ok, mismatches: of("mismatch"), notes: of("note"), says: verifyLines(report).at(-1) };
};
const audited = async (m: MemoryVault) => told(await verify(m.vault()));

/** What the audit says of a transfer that the dashboard lists with this reason. Of one that names no invoice it says nothing. */
const SAID: Record<Stray["reason"], RegExp | null> = {
  "no invoice number": null,
  "unknown invoice": null,
  "wrong asset": /not counted: that is not the invoice's asset/,
  "invoice closed": /not counted: the invoice was closed/,
  "invoice expired": /not counted: the invoice had expired/,
  "too small to count": /not counted: that is under .* of the invoice, and does not cover the rest/,
  "sent before the invoice": /not counted: it was sent before the invoice was opened/,
  "passed over": /passed over while the invoice was open/,
};
/** The dashboard and the audit read the same vault. Whatever the first lists, the second has to give the same reason for. */
async function sameStory(m: MemoryVault, history: History, tellable = ""): Promise<Stray[]> {
  const [strays, { mismatches, notes }] = [await offered(m, history), await audited(m)];
  for (const { key, muxId, reason } of strays) {
    const about = [...mismatches, ...notes].filter((one) => one.startsWith(`Transfer ${key} `) || new RegExp(`^\\d+ transfers to invoice ${muxId} `).test(one));
    const same = SAID[reason];
    assert.ok(same === null ? about.length === 0 : about.some((one) => same.test(one)), `${tellable}: ${key} is "${reason}" on the dashboard, and the audit says: ${about.join("\n")}`);
  }
  return strays;
}

/** Waits for another node end at once. */
function noWaiting(t: TestContext) {
  t.mock.method(globalThis, "setTimeout", ((run: () => void) => setImmediate(run)) as unknown as typeof setTimeout);
}

// --- a payment that is sent back ---------------------------------------------

test("a transfer to a number not given out yet can be sent back, and does not pay the order that gets that number later", async () => {
  // Also when the service was started anew at any point of the story, and so knows of the transfer only what the ledger says.
  for (const restarts of [false, true]) {
    const m = new MemoryVault(KEY.publicKey());
    let next = follow(m.vault(), KEY);
    const pass = () => {
      if (restarts) next = follow(m.vault(), KEY);
      return next();
    };
    const history = new History(m.vault());
    m.open(1000n);
    const stray = m.pay(STRANGER, 2n, 1000n);
    assert.deepEqual(said(await pass()), ["2: unknown invoice"]);
    assert.deepEqual((await offered(m, history)).map((one) => [one.key, one.reason]), [[stray, "unknown invoice"]]);
    m.withdraw(STRANGER, 1000n);
    await pass();

    // Its sender orders and gets that number. Then a customer orders and pays.
    assert.equal(m.open(1000n), 2n);
    await pass();
    assert.equal(m.open(1000n), 3n);
    m.pay(CUSTOMER, 3n, 1000n);
    await pass();
    assert.deepEqual([...m.invoices.values()].map((invoice) => invoice.status), ["Open", "Open", "Paid"]);

    const report = await audited(m);
    assert.deepEqual([report.ok, report.mismatches], [true, []]);
    assert.deepEqual(report.notes, [`Transfer ${stray} to invoice 2 was not counted: it was sent before the invoice was opened. It was sent back.`]);
    assert.deepEqual(await offered(m, history), []);
  }
});

test("a payment that may still be counted is not offered to be sent back, though it looks stray for now", async () => {
  const offers = async (m: MemoryVault) => (await offered(m, new History(m.vault()))).map((one) => `${one.amount}: ${one.reason}`);
  const m = new MemoryVault(KEY.publicKey());
  // Too little by itself. But the payment before it is still on its way, and leaves exactly this.
  m.open(1000n);
  m.pay(CUSTOMER, 1n, 995n);
  m.pay(CUSTOMER, 1n, 5n);
  assert.deepEqual(await offers(m), []);
  await follow(m.vault(), KEY)();
  assert.equal(m.invoices.get(1n)?.status, "Paid");

  // The same alone is nobody's last part, before the reconciler has looked at it and after.
  m.open(1000n);
  m.pay(STRANGER, 2n, 5n);
  assert.deepEqual(await offers(m), ["5: too small to count"]);
  await follow(m.vault(), KEY)();
  assert.deepEqual([await offers(m), m.outside()], [["5: too small to count"], 5n]);

  // The last part again. The first one is counted, as the vault's events show, and the invoice is as a node has it that is behind them.
  const [half, before] = [new MemoryVault(KEY.publicKey()), new Map<bigint, Invoice>()];
  half.open(1000n);
  before.set(1n, half.invoices.get(1n) as Invoice);
  half.settle(parseEventId(half.pay(CUSTOMER, 1n, 995n)), 1n, 995n);
  half.pay(CUSTOMER, 1n, 5n);
  const read = new History(half.vault());
  await read.refresh();
  const listed = (invoices: Map<bigint, Invoice>) => findStrays({ transfers: read.incoming(), ownEvents: read.events(), invoices, cursor: half.cursor, now: half.now, tokens: new Set([XLM]) });
  for (const invoices of [before, half.invoices]) assert.deepEqual([listed(invoices).strays, listed(invoices).pending], [[], new Map([[XLM, 5n]])]);

  // One from before its invoice is offered as what it is, also now that there is such an invoice and it is open.
  const late = new MemoryVault(KEY.publicKey());
  late.open(1000n);
  late.pay(STRANGER, 2n, 1000n);
  assert.deepEqual(await offers(late), ["1000: unknown invoice"]);
  late.open(1000n);
  assert.deepEqual(await offers(late), ["1000: sent before the invoice"]);

  // The numbers were read, then an invoice was opened, and its payment was read with the transfers.
  const vault = m.vault();
  const numbered = await vault.numbering();
  const invoices = await loadInvoices(vault, numbered);
  m.open(1000n);
  m.pay(CUSTOMER, 3n, 1000n);
  const history = new History(vault);
  await history.refresh();
  const ownEvents = history.events().filter((event) => event.ledger <= numbered.ledger);
  const list = (asOf?: number) => findStrays({ transfers: history.incoming(), ownEvents, invoices, cursor: m.cursor, now: m.now, asOf, tokens: new Set([XLM]) });
  assert.deepEqual([list(numbered.ledger).strays.map((one) => one.amount), list(numbered.ledger).pending], [[5n], new Map([[XLM, 1000n]])]);
  assert.deepEqual(list().strays.map((one) => one.amount), [1000n, 5n], "without the ledger there is no telling");
  // A node that is behind that ledger does not know the invoice either, and is not taken at its word.
  m.behind = () => 2;
  await assert.rejects(loadInvoices(vault, { next: 4n, ledger: m.ledger }), ContractError);
});

// --- small payments, and many of them -------------------------------------------

test("a customer who pays after eleven transactions of dust is settled next, and the dust is one line of the audit", async () => {
  const m = new MemoryVault(KEY.publicKey());
  const [order, strangers] = [m.open(100_000_000n, 3600), m.open(100_000_000n, 3600)];
  for (let n = 0; n < 11; n++) m.pay(STRANGER, strangers, 1n, { times: 66 });
  m.pay(CUSTOMER, order, 100_000_000n);
  const paidAt = m.now;
  const report = await follow(m.vault(), KEY, 0, inTurn)();
  assert.deepEqual(count(said(report)), { "2: too small to count": 726, "1: settled, Paid": 1 });
  assert.deepEqual([m.settled.length, m.now - paidAt, report.stopped], [1, 5, null]);
  const { ok, notes } = await audited(m);
  assert.ok(ok);
  assert.deepEqual(notes, ["726 transfers to invoice 2 were not counted: that is under a tenth of the invoice, and does not cover the rest. None of them were sent back."]);
});

// Found by the random histories at the end of this file, on the day the floor
// came in. The invoice is read again after a part of it was counted, and a node
// one ledger behind says that all of it is still due: then the last part, a
// two-hundredth of the price, is too small to count, for good.
test("the last part of a payment counts, however small it is, also when a node is asked that has not seen the part before it counted", async (t) => {
  noWaiting(t);
  // Both parts in one pass, and each in a pass of its own.
  for (const together of [true, false]) {
    const m = new MemoryVault(KEY.publicKey());
    m.open(1000n);
    const vault = m.vault();
    const invoice = vault.invoice.bind(vault);
    let stale = 0;
    vault.invoice = async (...call) => {
      const behind = m.settled.length > 0 && stale-- > 0;
      if (behind) m.behind = () => (together ? 1 : 2);
      const answer = await invoice(...call);
      m.behind = () => 0;
      if (behind) assert.equal(answer?.received, 0n, "it has not seen the first part counted");
      return answer;
    };
    const pass = follow(vault, KEY, 0, inTurn);
    m.pay(CUSTOMER, 1n, 995n);
    if (!together) await pass();
    m.pay(CUSTOMER, 1n, 5n);
    // Six answers in a row are more than a pass waits for. It leaves the payment to the next one, and does not give it up.
    stale = 8;
    const report = await pass();
    assert.deepEqual(said(report), [...(together ? ["1: settled, Partial"] : []), `1: The RPC answers as of an older ledger, and the question is about ledger ${together ? 1003 : 1004}`]);
    assert.deepEqual(said(await pass()), ["1: settled, Paid"]);
  }
});

test("a pass over one of several vaults settles three payments and hands the rest on, and does not pass for one that got through", async () => {
  const m = new MemoryVault(KEY.publicKey());
  const id = m.open(1000n);
  m.pay(STRANGER, id, 100n, { times: 8 });
  m.pay(STRANGER, 77n, 10n);
  const pass = follow(m.vault(), KEY, 0, inTurn);
  for (const [settled, left] of [[3, 6], [6, 3]] as const) {
    const before = m.cursor;
    const report = await pass();
    assert.deepEqual([m.settled.length, report.outcomes.length, report.carry?.transfers.length], [settled, 3, left]);
    const { stopped } = report;
    assert.ok(stopped?.error instanceof MoreToSettle);
    // It says where it ended: at the first payment it has not decided about, which the cursor has not passed.
    assert.equal(stopped.invoiceId, id);
    const at = stopped.transfer?.position as Position;
    assert.ok(comparePositions(m.cursor as Position, at) < 0 && (before === null || comparePositions(before, m.cursor as Position) < 0));
    assert.equal(at.event, settled, "the next one in order");
  }
  const last = await pass();
  assert.deepEqual([m.settled.length, last.stopped, last.carry?.transfers], [8, null, []]);
  assert.deepEqual(await pass().then(said), []);

  // Three and no more is a pass that got through, and nobody waits for the only vault there is.
  for (const [times, turn] of [[3, inTurn], [8, undefined]] as const) {
    const other = new MemoryVault(KEY.publicKey());
    other.pay(STRANGER, other.open(1000n), 100n, { times });
    assert.deepEqual([(await follow(other.vault(), KEY, 0, turn)()).stopped, other.settled.length], [null, times]);
  }
});

test("payments the vault refuses, and invoices that have to be asked for, end a pass in the same way", async () => {
  // A token of a stranger's making that has nothing to show for its events. Each try takes the network's time.
  const m = new MemoryVault(KEY.publicKey());
  const id = m.open(1000n);
  m.pay(STRANGER, id, 100n, { times: 8 });
  m.withdraw(ANOTHER, 800n);
  const vault = m.vault();
  let tries = 0;
  const settle = vault.settle.bind(vault);
  vault.settle = (...call) => ((tries += 1), settle(...call));
  const pass = follow(vault, KEY, 0, inTurn);
  const seen: (number | null)[] = [];
  for (let n = 0; n < 4; n++) seen.push((await pass()).outcomes.length, tries);
  // Each was tried once. A refusal is the vault's last word, and what is paid in later is someone else's.
  assert.deepEqual(seen, [3, 3, 3, 6, 2, 8, 0, 8]);

  // Nothing at all to every number the vault has given out: a question to the network for each.
  const many = new MemoryVault(KEY.publicKey());
  for (let n = 0; n < 250; n++) many.open(1000n);
  for (let n = 1n; n <= 250n; n++) many.pay(STRANGER, n, 1n);
  const asking = many.vault();
  let asked = 0;
  const invoice = asking.invoice.bind(asking);
  asking.invoice = (...call) => ((asked += 1), invoice(...call));
  const look = follow(asking, KEY, 0, inTurn);
  const first = await look();
  assert.deepEqual([first.outcomes.length, asked, first.stopped?.error instanceof MoreToSettle, first.stopped?.invoiceId], [100, 100, true, 101n]);
  await look();
  assert.deepEqual([(await look()).stopped, asked], [null, 250]);
});

test("however much waits, a pass still knows which ledgers were read, and a payment in one that a node leaves out is not passed", async (t) => {
  noWaiting(t);
  // The two customers' payments come after more than is kept between two passes, in one ledger or spread over many.
  for (const times of [1, 60]) {
    const m = new MemoryVault(KEY.publicKey());
    const [big, first, second] = [m.open(1_000_000n), m.open(1000n), m.open(1000n)];
    m.down = true;
    for (let sent = 0; sent < 1100; sent += times) m.pay(STRANGER, big, 100_000n, { times });
    const pass = follow(m.vault(), KEY, 0, inTurn);
    const waiting = await pass();
    assert.deepEqual(said(waiting), [`${big}: Transaction was not accepted`]);
    const { carry } = waiting;
    assert.ok(carry !== undefined && carry.transfers.length <= 1000 && carry.transfers.length > 900 && carry.to < waiting.scannedTo);

    m.pay(CUSTOMER, first, 1000n);
    m.wait(20);
    m.pay(ANOTHER, second, 1000n);
    // A node that was built just now begins after the first customer's payment.
    m.oldest = m.ledger - 15;
    m.down = false;
    assert.deepEqual(said(await pass()), ["undefined: the RPC leaves out ledgers that can hold a payment; asking again"]);
    m.oldest = 1;
    for (let n = 0; n < 20 && m.settled.length < 12; n++) await pass();
    assert.deepEqual([first, second].map((id) => m.invoices.get(id)?.status), ["Paid", "Paid"]);
  }
});

test("a payment that waits for longer than the RPC keeps its ledger is still known for one that came in time", async (t) => {
  noWaiting(t);
  const m = new MemoryVault(KEY.publicKey());
  const [first, second] = [m.open(1000n), m.open(1000n)];
  m.pay(CUSTOMER, first, 1000n);
  m.pay(ANOTHER, second, 1000n);
  const early = m.pay(STRANGER, 3n, 1000n);
  m.down = true;
  const pass = follow(m.vault(), KEY, 0, inTurn);
  assert.deepEqual(said(await pass()), ["1: Transaction was not accepted"]);
  // Weeks go by like this, and the service keeps looking. Nobody serves the first ledgers any more.
  assert.equal(m.open(1000n), 3n);
  for (let n = 0; n < 5; n++) {
    m.wait(50);
    m.oldest = m.ledger - 80;
    assert.deepEqual(said(await pass()), ["1: Transaction was not accepted"]);
  }
  m.down = false;
  assert.deepEqual(said(await pass()), ["1: settled, Paid", "2: settled, Paid", "3: sent before the invoice"]);
  assert.ok(m.settled.every((one) => one.transfer !== early));
});

test("when the RPC has dropped the ledger of a payment in the very moment it is looked at, the payment waits a while and is then settled", async (t) => {
  noWaiting(t);
  const m = new MemoryVault(KEY.publicKey());
  m.open(1000n);
  m.pay(CUSTOMER, 1n, 1000n);
  m.wait(30);
  const vault = m.vault();
  const { server } = vault.chain as unknown as { server: { getHealth: () => Promise<{ oldestLedger: number; latestLedger: number }> } };
  // The reader stays ten ledgers clear of the oldest one. The transfers were just inside, and what is asked next is just outside.
  let asked = 0;
  server.getHealth = async () => ({ oldestLedger: asked++ % 2 === 0 ? 992 : 993, latestLedger: m.ledger });
  // From ledger 1001 on, so that every pass asks for the height twice.
  const pass = follow(vault, KEY, 1001, inTurn);
  for (let n = 0; n < 40; n++) assert.deepEqual(said(await pass()), ["1: the RPC leaves out ledgers that can hold a payment; asking again"]);
  assert.deepEqual(said(await pass()), ["1: settled, Paid"]);
});

// --- what the audit says of it -----------------------------------------------------

/** A vault with two open invoices, and a payment of the first that nobody has reported. */
function unreported() {
  const m = new MemoryVault(KEY.publicKey());
  const [first, second] = [m.open(1000n, 3600), m.open(1000n)];
  const missed = m.pay(CUSTOMER, first, 1000n);
  /** Reports one transfer, whatever else there is. True in every word. */
  const report = (transfer: string, id: bigint, amount: bigint) => m.settle(parseEventId(transfer), id, amount);
  return { m, first, second, missed, report };
}

test("the audit names a payment that was passed over for a later one, and does not end with no mismatches", async () => {
  const { m, second, missed, report } = unreported();
  assert.deepEqual((await audited(m)).notes, [`Transfer ${missed} to invoice 1 is waiting for the reconciler.`]);
  report(m.pay(STRANGER, second, 10n), second, 10n);
  const found = await audited(m);
  const expected = `Transfer ${missed} of 1000 to invoice 1 was passed over while the invoice was open. A later transfer was counted before it, so it never will be.`;
  assert.deepEqual([found.ok, found.mismatches, found.says], [false, [expected], "1 mismatch found."]);

  // It stays one after the invoice has closed or expired: it was open when its payment was passed over.
  m.wait(1000);
  assert.deepEqual((await audited(m)).mismatches, [expected]);
  m.cancel(1n);
  assert.deepEqual((await audited(m)).mismatches, [expected]);
  // Once the customer has the money back, the books are right again, and what happened is still said.
  m.withdraw(CUSTOMER, 1000n);
  const settledUp = await audited(m);
  assert.deepEqual([settledUp.ok, settledUp.notes], [true, [`Transfer ${missed} of 1000 to invoice 1 was passed over while the invoice was open, and sent back since.`]]);
});

test("the audit accuses nobody of a transfer that was not to be counted", async () => {
  /** What is said of a transfer to invoice 1 once a later one to invoice 2 was counted. */
  const fate = async (happens: (m: MemoryVault) => string) => {
    const m = new MemoryVault(KEY.publicKey());
    m.open(1000n, 600);
    m.open(1000n);
    const transfer = happens(m);
    m.settle(parseEventId(m.pay(ANOTHER, 2n, 10n)), 2n, 10n);
    const { ok, mismatches, notes } = await audited(m);
    assert.deepEqual([ok, mismatches], [true, []]);
    return notes.map((one) => one.replace(transfer, "T"));
  };
  const why = (reason: string, then = "It is in the vault, outside invoices.") => [`Transfer T to invoice 1 was not counted: ${reason}. ${then}`];

  assert.deepEqual(await fate((m) => m.pay(STRANGER, 1n, 99n)), why("that is under a tenth of the invoice, and does not cover the rest"));
  assert.deepEqual(await fate((m) => m.pay(STRANGER, 1n, 0n)), why("nothing was sent"));
  assert.deepEqual(await fate((m) => m.pay(STRANGER, 1n, 1000n, { token: MADE_UP })), why("that is not the invoice's asset"));
  assert.deepEqual(await fate((m) => (m.wait(200), m.pay(STRANGER, 1n, 1000n))), why("the invoice had expired"));
  // It waited, for an account to be put right say, and the owner cancelled the invoice.
  assert.deepEqual(
    await fate((m) => {
      const waited = m.pay(CUSTOMER, 1n, 1000n);
      m.cancel(1n);
      return waited;
    }),
    why("the invoice was closed"),
  );
  // Paid in full before, and then once more.
  assert.deepEqual(await fate((m) => (m.settle(parseEventId(m.pay(CUSTOMER, 1n, 1000n)), 1n, 1000n), m.pay(CUSTOMER, 1n, 1000n))), why("the invoice was closed"));
  assert.deepEqual(
    await fate((m) => {
      m.settle(parseEventId(m.pay(CUSTOMER, 1n, 1000n)), 1n, 1000n);
      const twice = m.pay(CUSTOMER, 1n, 1000n);
      m.withdraw(CUSTOMER, 1000n);
      return twice;
    }),
    why("the invoice was closed", "It was sent back."),
  );
  // A little of what is due now was too little of what was due then.
  assert.deepEqual(
    await fate((m) => {
      const small = m.pay(STRANGER, 1n, 5n);
      m.settle(parseEventId(m.pay(CUSTOMER, 1n, 995n)), 1n, 995n);
      return small;
    }),
    why("that is under a tenth of the invoice, and does not cover the rest"),
  );
});

// Found on 2026-12-24 (FS-01): the dashboard went by the invoice as it was when
// the page was opened. So a part that was too small became one that came too
// late as soon as the invoice was paid, and a payment that a reconciler had
// left out became its sender's own mistake.
test("the dashboard gives the reason a transfer was passed over for, also once the invoice has closed, and the audit gives the same", async () => {
  const reasons = async (m: MemoryVault) => (await sameStory(m, new History(m.vault()))).map(({ amount, reason }) => `${amount}: ${reason}`);
  const m = new MemoryVault(KEY.publicKey());
  m.open(1000n);
  m.pay(CUSTOMER, 1n, 5n);
  m.pay(CUSTOMER, 1n, 995n);
  await follow(m.vault(), KEY)();
  assert.deepEqual(await reasons(m), ["5: too small to count"]);
  m.pay(CUSTOMER, 1n, 5n);
  await follow(m.vault(), KEY)();
  assert.equal(m.invoices.get(1n)?.status, "Paid");
  assert.deepEqual(await reasons(m), ["5: too small to count"]);
  // This one did come too late, and more of the same does not change what was said of the first.
  m.pay(CUSTOMER, 1n, 700n);
  assert.deepEqual(await reasons(m), ["700: invoice closed", "5: too small to count"]);

  // A payment that had to be counted, and was not. It stays one when its invoice expires, and when it is cancelled.
  const { m: crooked, second, report } = unreported();
  report(crooked.pay(STRANGER, second, 100n), second, 100n);
  assert.deepEqual(await reasons(crooked), ["1000: passed over"]);
  crooked.wait(1000);
  assert.deepEqual(await reasons(crooked), ["1000: passed over"]);
  crooked.cancel(1n);
  assert.deepEqual(await reasons(crooked), ["1000: passed over"]);
});

// Found on 2026-12-24 (FS-05).
test("the audit says of a small last part that it waits, and of money that went elsewhere that no return of it is in view", async () => {
  const m = new MemoryVault(KEY.publicKey());
  m.open(1000n);
  const waits = (transfer: string, id: number) => `Transfer ${transfer} to invoice ${id} is waiting for the reconciler.`;
  const [part, rest] = [m.pay(CUSTOMER, 1n, 995n), m.pay(CUSTOMER, 1n, 5n)];
  assert.deepEqual((await audited(m)).notes, [waits(part, 1), waits(rest, 1)]);
  await follow(m.vault(), KEY)();
  assert.deepEqual([m.invoices.get(1n)?.status, (await audited(m)).notes], ["Paid", []]);

  // As little, and what waits before it leaves more to pay than that: it will never be counted, and both say so at once.
  m.open(1000n);
  const [half, dust] = [m.pay(CUSTOMER, 2n, 500n), m.pay(STRANGER, 2n, 5n)];
  const small = (await audited(m)).notes.filter((one) => one !== waits(half, 2));
  assert.equal(small.length, 1);
  assert.match(small[0] ?? "", new RegExp(`^Transfer ${dust} to invoice 2 was not counted: .* does not cover the rest\\. It is in the vault, outside invoices\\.$`));
  assert.deepEqual((await sameStory(m, new History(m.vault()))).map(({ key }) => key), [dust]);

  // Paid, and paid once more. The owner sends the money to an address the customer gave them.
  const paidTwice = (times: number) => {
    const vault = new MemoryVault(KEY.publicKey());
    vault.open(1000n);
    vault.settle(parseEventId(vault.pay(CUSTOMER, 1n, 1000n)), 1n, 1000n);
    return { vault, again: Array.from({ length: times }, () => vault.pay(CUSTOMER, 1n, 1000n)) };
  };
  const one = paidTwice(1);
  const late = `Transfer ${one.again[0]} to invoice 1 was not counted: the invoice was closed.`;
  assert.deepEqual((await audited(one.vault)).notes, [`${late} It is in the vault, outside invoices.`]);
  one.vault.withdraw(ANOTHER, 1000n);
  assert.deepEqual((await audited(one.vault)).notes, [`${late} No return of it to its sender is in view.`]);

  const { vault: many } = paidTwice(3);
  const each = "3 transfers to invoice 1 were not counted: the invoice was closed.";
  assert.deepEqual((await audited(many)).notes, [`${each} None of them were sent back.`]);
  many.withdraw(ANOTHER, 2000n);
  assert.deepEqual((await audited(many)).notes, [`${each} No return of any of them to its sender is in view.`]);
  many.withdraw(CUSTOMER, 1000n);
  assert.deepEqual((await audited(many)).notes, [`${each} 1 of them was sent back. No return of the others to their senders is in view.`]);
});

test("an invoice that a node calls open, while the vault's events show it paid, makes no payment of what came after", async () => {
  const m = new MemoryVault(KEY.publicKey());
  m.open(1000n);
  m.open(1000n);
  m.wait(40);
  const old = m.invoices.get(1n) as Invoice;
  const paid = m.pay(CUSTOMER, 1n, 1000n);
  m.settle(parseEventId(paid), 1n, 1000n);
  const twice = m.pay(CUSTOMER, 1n, 1000n);
  m.settle(parseEventId(m.pay(ANOTHER, 2n, 10n)), 2n, 10n);
  const again = m.pay(CUSTOMER, 1n, 1000n);
  const vault = m.vault();
  const invoice = vault.invoice.bind(vault);
  vault.invoice = async (id, asOf) => (id === 1n ? old : invoice(id, asOf));
  // The invoices were opened before what the RPC serves: then nothing but these events and that answer is there to go by.
  m.oldest = ledgerOf(parseEventId(paid)) - 12;
  const { ok, findings } = await verify(vault);
  assert.ok(ok, findings.map((one) => one.message).join("\n"));
  assert.equal(findings[0]?.message, "2 transfers to invoice 1 were not counted: the invoice was closed. None of them were sent back.");
  assert.notEqual(twice, again);
});

test("the audit names a payment that was counted after it had been sent back, and the customer whose money that took", async () => {
  // What the reconciler did until 2026-12-24, one report after the other.
  const m = new MemoryVault(KEY.publicKey());
  m.open(1000n);
  const stray = m.pay(STRANGER, 2n, 1000n);
  m.withdraw(STRANGER, 1000n);
  m.open(1000n);
  m.open(1000n);
  const honest = m.pay(CUSTOMER, 3n, 1000n);
  m.settle(parseEventId(stray), 2n, 1000n);
  const { ok, mismatches } = await audited(m);
  assert.equal(ok, false);
  assert.equal(mismatches.length, 3, mismatches.join("\n"));
  assert.match(mismatches[0] ?? "", new RegExp(`^Settlement .* for invoice 2 reports event ${stray}, from before the invoice was opened`));
  assert.match(mismatches[1] ?? "", new RegExp(`^Transfer ${honest} of 1000 to invoice 3 is waiting for the reconciler, but its money is gone: the vault holds only 0 `));
  assert.match(mismatches[2] ?? "", new RegExp(`^Transfer ${stray} of 1000 to invoice 2 was counted after it had been sent back \\(transaction \\w{8}…\\): someone else's money paid that invoice\\.$`));

  // The invoice was there in time, and the owner sent its payment back by hand. Counting it afterwards is as wrong.
  const other = new MemoryVault(KEY.publicKey());
  other.open(1000n);
  other.open(1000n);
  const inTime = other.pay(CUSTOMER, 1n, 1000n);
  other.withdraw(CUSTOMER, 1000n);
  assert.deepEqual((await audited(other)).mismatches, [
    `Transfer ${inTime} of 1000 to invoice 1 is waiting for the reconciler, but its money is gone: it was sent back. It can only be counted with what someone else pays.`,
  ]);
  other.pay(ANOTHER, null, 1000n);
  other.settle(parseEventId(inTime), 1n, 1000n);
  const [counted, ...more] = (await audited(other)).mismatches;
  assert.ok(counted?.startsWith(`Transfer ${inTime} of 1000 to invoice 1 was counted after it had been sent back`) && more.length === 0, counted);
});

test("a withdrawal is held against a counted payment only when it can be the return of nothing else", async () => {
  // The same customer paid twice: once without a number, which goes back, and once for the invoice, which is counted.
  const m = new MemoryVault(KEY.publicKey());
  m.open(1000n);
  m.pay(CUSTOMER, null, 1000n);
  const paid = m.pay(CUSTOMER, 1n, 1000n);
  m.withdraw(CUSTOMER, 1000n);
  await follow(m.vault(), KEY)();
  assert.deepEqual([m.settled.map((one) => one.transfer), (await audited(m)).mismatches], [[paid], []]);

  // With the first ledgers out of view, that first payment is not to be seen. Nothing is claimed then.
  m.oldest = ledgerOf(parseEventId(paid)) - 10;
  const { ok, notes } = await audited(m);
  assert.ok(ok);
  assert.ok(notes.some((one) => /was counted after the same amount had been sent to its sender .* What that was for is not in view/.test(one)), notes.join("\n"));
});

test("a token that does not answer keeps the audit from holding payments against its balance, and from nothing else", async () => {
  const m = new MemoryVault(KEY.publicKey());
  m.pay(CUSTOMER, m.open(1000n), 1000n);
  const vault = m.vault();
  vault.unallocatedAt = async () => {
    throw new Error("HostError: Error(WasmVm, InvalidAction)");
  };
  const { ok, findings } = await verify(vault);
  assert.ok(ok);
  assert.deepEqual(findings.map((one) => one.message.replace(/\d{10,}-0/, "T")), [
    "Transfer T to invoice 1 is waiting for the reconciler.",
    `The token ${XLM} does not say what the vault holds of it, so payments that wait in it were not held against that.`,
  ]);
});

// A stranger can keep a vault settling with small payments for as long as
// somebody reads it. After three tries the audit used to judge what it had: an
// invoice that had received more than the events it had read showed.
test("a vault that does not stand still while it is read is not accused of anything, and not cleared of everything either", async () => {
  const m = new MemoryVault(KEY.publicKey());
  const id = m.open(1000n);
  const [first] = m.pay(STRANGER, id, 10n, { times: 50 }).split("-");
  let settled = 0;
  const settleOne = () => m.settle(parseEventId(`${first}-${settled++}`), id, 10n);
  for (let n = 0; n < 5; n++) settleOne();
  const vault = m.vault();
  const nextInvoiceId = vault.nextInvoiceId.bind(vault);
  /** How many more reads are disturbed: by a settlement between the vault's events and what it says of its invoices. */
  let disturbed = 3;
  vault.nextInvoiceId = async () => {
    if (disturbed-- > 0) settleOne();
    return nextInvoiceId();
  };
  const busy = await verify(vault);
  assert.deepEqual([busy.ok, busy.complete, busy.settlements], [true, false, 7]);
  assert.deepEqual(busy.findings, [
    { level: "note", message: "The vault went on settling payments while it was read, so its totals, and what it did not count, were not checked. Ask again in a quieter moment." },
  ]);
  assert.equal(verifyLines(busy).at(-1), "No mismatches in the settlements that could be checked.");
  // What is wrong whenever it was read is still said: a report of a transfer that never was.
  m.settle({ toid: BigInt(m.ledger) << 32n, event: 9 }, id, 10n);
  disturbed = 0;
  assert.match((await verify(vault)).findings[0]?.message ?? "", /no transfer into the vault exists there/);

  // A read that is disturbed once is made again, and is as good as any.
  const calm = new MemoryVault(KEY.publicKey());
  calm.pay(CUSTOMER, calm.open(1000n), 1000n);
  await follow(calm.vault(), KEY)();
  assert.deepEqual([(await verify(calm.vault())).complete, (await audited(calm)).says], [true, "No mismatches: every settlement matches a transfer, and the totals add up."]);
});

// Found on 2026-12-24 (INF-03): a stranger could make the recording of any
// vault 41 MB. What is too large is left out of it now, and has to be left out
// everywhere, or the audit accuses the reconciler of what it sees and a
// recording does not.
test("an event that is too large is nobody's: not counted, not recorded, and the audit says the same with the RPC and with a recording", async () => {
  const m = new MemoryVault(KEY.publicKey());
  const [first, second] = [m.open(1000n), m.open(1000n)];
  m.pay(STRANGER, first, 1000n, { junk: 16_000 });
  m.pay(STRANGER, first, 1000n, { junk: 2000, times: 2 });
  const counted = m.pay(CUSTOMER, first, 1000n, { junk: 100 });
  m.pay(ANOTHER, second, 1000n);
  const vault = m.vault();
  assert.deepEqual(said(await follow(vault, KEY)()), ["1: settled, Paid", "2: settled, Paid"]);
  assert.equal(m.settled[0]?.transfer, counted);

  const live = await verify(vault);
  const recording = await recordVault(vault.chain.server, vault.chain.networkPassphrase, vault.id);
  assert.deepEqual([recording.transfers.length, recording.leftOut?.length], [2, 3]);
  // In view of both, of the RPC alone, and of the recording alone once the RPC has dropped it all.
  const both = await verify(vault, 0, recording);
  m.wait(200);
  m.oldest = m.ledger - 100;
  const old = await verify(vault, 0, { ...recording, ranges: [[1000, m.ledger]] });
  for (const report of [live, both, old]) {
    assert.deepEqual([report.ok, report.complete, report.transfers, report.settlements], [true, true, 2, 2]);
    assert.deepEqual(report.findings, [
      { level: "note", message: "3 events that name this vault are larger than any payment's. The reconciler, a recording and this audit all leave such events out." },
    ]);
  }
  assert.equal(old.recorded?.settlements, 2);
});

// --- ledgers that nobody read ----------------------------------------------------------

/** A vault with a paid invoice and an open one, recorded, and seen long after: the RPC has dropped what `happens` right after the recording ended. What happened `before` is in it. */
async function seenLater(happens: (m: MemoryVault) => void = () => {}, before: (m: MemoryVault) => void = () => {}) {
  const m = new MemoryVault(KEY.publicKey());
  m.open(1000n);
  m.open(1000n);
  m.settle(parseEventId(m.pay(CUSTOMER, 1n, 1000n)), 1n, 1000n);
  before(m);
  const vault = m.vault();
  const record = (held?: Recording) => recordVault(vault.chain.server, vault.chain.networkPassphrase, vault.id, held);
  const recording = await record();
  happens(m);
  m.wait(300);
  // The service's own, which it adds to every minute, has it all.
  const carriedOn = await record(recording);
  m.oldest = m.ledger - 100;
  const [, end] = recording.ranges.at(-1) ?? [0, 0];
  const unread = (report: VerifyReport) => `Ledgers ${end + 1}–${report.live[0] - 1} were not read.`;
  return { m, vault, recording, carriedOn, unread };
}

// Found on 2026-12-24 (FS-08): a recording in `history/` ends where it was last
// added to, and seven days later the RPC has dropped that ledger. From then on
// `npm run verify` did not say that the totals add up, for vaults in which
// nothing had happened since.
test("the totals are checked across ledgers that nobody read, as long as no settlement is missing", async () => {
  const quiet = await seenLater();
  const report = await verify(quiet.vault, 0, quiet.recording);
  assert.equal(report.complete, true);
  assert.deepEqual(told(report), {
    ok: true,
    mismatches: [],
    notes: [`${quiet.unread(report)} No settlement is in them: the ones in view add up to what the vault says each invoice received. A transfer in them that was not counted would not show here.`],
    says: "No mismatches: every settlement matches a transfer, and the totals add up, as far as the recording is true.",
  });
  // What the vault says it holds for its invoices is held against them, whatever nobody read.
  const wrong = await verify({ ...quiet.vault, allocated: async () => 7n } as unknown as Vault, 0, quiet.recording);
  assert.deepEqual([told(wrong).mismatches, told(wrong).says], [[`Vault says 7 of ${XLM} is allocated, but invoices hold 0.`], "1 mismatch found."]);

  // Nothing but an open invoice, of which the RPC shows nothing: who paid it today still waits.
  const m = new MemoryVault(KEY.publicKey());
  m.open(1000n);
  m.wait(300);
  m.oldest = m.ledger - 100;
  const paid = m.pay(CUSTOMER, 1n, 1000n);
  const waiting = await audited(m);
  assert.deepEqual([waiting.ok, waiting.notes[0]], [true, `Transfer ${paid} to invoice 1 is waiting for the reconciler.`]);
  assert.match(waiting.notes[1] ?? "", /^Ledgers up to \d+ were not read\. No settlement is in them/);
});

test("the totals are not said to add up when a settlement lies in ledgers that nobody read, and a recording that has them fills that in", async () => {
  const busy = await seenLater((m) => m.settle(parseEventId(m.pay(ANOTHER, 2n, 600n)), 2n, 600n));
  const report = await verify(busy.vault, 0, busy.recording);
  assert.equal(report.complete, false);
  assert.deepEqual(told(report), {
    ok: true,
    mismatches: [],
    notes: [
      `${busy.unread(report)} The settlements in view do not add up to what the vault says invoice 2 received (0 of 600), so the totals were not checked. A recording of the vault can fill that in (--recording).`,
    ],
    says: "No mismatches in the settlements that could be checked.",
  });
  const filled = await verify(busy.vault, 0, busy.carriedOn);
  assert.deepEqual([filled.complete, told(filled).notes], [true, []]);
  assert.equal(told(filled).says, "No mismatches: every settlement matches a transfer, and the totals add up, as far as the recording is true.");
  // Nor when the vault says less than the settlements in view: a node that is behind them has answered, which is nobody's fault.
  const quiet = await seenLater();
  const behind = { ...quiet.vault, invoice: async (id: bigint) => ({ ...(quiet.m.invoices.get(id) as Invoice), received: 0n, paidOut: 0n }) } as unknown as Vault;
  const less = await verify(behind, 0, quiet.recording);
  assert.deepEqual([less.ok, less.complete, told(less).says], [true, false, "No mismatches in the settlements that could be checked."]);

  // The recording ends between a payment and its settlement: the audit does not say that the payment was not counted.
  const m = new MemoryVault(KEY.publicKey());
  m.open(1000n);
  const paid = m.pay(CUSTOMER, 1n, 1000n);
  const { server, networkPassphrase } = m.vault().chain;
  const cut = await recordVault(server, networkPassphrase, m.id);
  m.settle(parseEventId(paid), 1n, 1000n);
  m.wait(300);
  m.oldest = m.ledger - 100;
  const found = told(await verify(m.vault(), 0, cut));
  assert.deepEqual([found.ok, found.notes[0], found.notes.length], [true, `Transfer ${paid} to invoice 1 may have been counted by a settlement that is not in view.`, 2]);
});

// Found on 2026-12-26 (VER-1): once the RPC had dropped the end of a recording, a payment in it that had been passed over was no mismatch
// any more. A note said that nobody can tell why it was not counted, and the last line cleared the vault of everything.
test("a vault is not cleared of everything when nobody can say any more why a transfer was not counted", async () => {
  // Invoice 2 is paid in full, and a crooked reconciler counts only what somebody pays after that.
  let missed = "";
  const old = await seenLater(undefined, (m) => {
    missed = m.pay(CUSTOMER, 2n, 1000n);
    const later = m.open(1000n);
    m.settle(parseEventId(m.pay(ANOTHER, later, 1000n)), later, 1000n);
  });
  const report = await verify(old.vault, 0, old.recording);
  assert.deepEqual([report.complete, told(report)], [
    false,
    {
      ok: true,
      mismatches: [],
      notes: [
        `Transfer ${missed} to invoice 2 was not counted: too little of the vault's history is in view to say why. No return of it to its sender is in view.`,
        `${old.unread(report)} No settlement is in them: the ones in view add up to what the vault says each invoice received. A transfer in them that was not counted would not show here.`,
      ],
      says: "No mismatches in the settlements that could be checked.",
    },
  ]);
  // In a recording that goes on to where the RPC begins, as the service's own does, it is still what it was.
  assert.deepEqual(told(await verify(old.vault, 0, old.carriedOn)), {
    ok: false,
    mismatches: [`Transfer ${missed} of 1000 to invoice 2 was passed over while the invoice was open. A later transfer was counted before it, so it never will be.`],
    notes: [],
    says: "1 mismatch found.",
  });
});

// --- all three, on histories nobody thought of ----------------------------------------

/** Numbers that look random and are the same in every run. */
function dice(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const upTo = (n: number) => Math.floor(next() * n);
  return { chance: (part: number) => next() < part, upTo, pick: <T>(list: T[]): T => list[upTo(list.length)] as T };
}

/**
 * One vault's life: invoices, payments of every kind, an owner who sends back
 * what the dashboard offers, and passes now and then, from nodes that are not
 * all up to date. A crooked reconciler gives up some of the payments it should
 * count, as if the vault had refused them. Which of those were due is read off
 * the vault at the moment its cursor passes them, and not off its events.
 */
async function life(seed: number, crooked: boolean) {
  const { chance, upTo, pick } = dice(seed);
  const m = new MemoryVault(KEY.publicKey());
  const vault = m.vault();
  const givenUp = new Map<string, { id: bigint; amount: bigint }>();
  const cheated = new Set<string>();
  let refusing = false;
  const served = {
    ...vault,
    settle: async (key: Keypair, reported: Position, id: bigint, amount: bigint) => {
      const at = positionKey(reported);
      // After a restart one that is settled already can be tried again: a node that is behind gave an old cursor.
      const settled = m.settled.some((one) => one.transfer === at);
      if (crooked && !settled && (givenUp.has(at) || chance(0.25))) {
        givenUp.set(at, { id, amount });
        refusing = true;
        throw new ContractError(8, "given up", m.ledger);
      }
      const then = new Map(m.invoices);
      const done = await vault.settle(key, reported, id, amount);
      for (const [passed, one] of givenUp) {
        if (comparePositions(parseEventId(passed), reported) > 0) continue;
        givenUp.delete(passed);
        const invoice = then.get(one.id);
        if (invoice === undefined || !["Open", "Partial"].includes(invoice.status) || (invoice.expiresAt !== 0n && BigInt(m.now) > invoice.expiresAt)) continue;
        if (one.amount * 10n >= invoice.amount || one.amount >= invoice.amount - invoice.received + invoice.refunded) cheated.add(passed);
      }
      return done;
    },
    unallocatedAt: async (token: string) => (refusing ? ((refusing = false), { amount: 0n, ledger: m.ledger }) : vault.unallocatedAt(token)),
  } as unknown as Vault;

  let pass = follow(served, KEY, 0, inTurn);
  const history = new History(vault);
  const sentBack = new Set<string>();
  const tellable = `seed ${seed}${crooked ? ", crooked" : ""}`;
  /** A pass, from nodes that may be up to three ledgers behind. */
  const reconcile = async (lag: boolean) => {
    m.behind = () => (lag && chance(0.25) ? 1 + upTo(3) : 0);
    m.down = lag && chance(0.05);
    const report = await pass();
    m.behind = () => 0;
    if (!crooked) assert.ok(!said(report).some((one) => one.includes("ExceedsUnallocated")), `${tellable}: the money of a payment was gone`);
    return report;
  };

  for (let step = 0; step < 50; step++) {
    const [what, sender, ids] = [upTo(100), someone(1 + upTo(4)), [...m.invoices.keys()]];
    const open = ids.filter((id) => ["Open", "Partial"].includes(m.invoices.get(id)?.status ?? ""));
    if (what < 14 || ids.length === 0) m.open(BigInt(pick([1, 7, 100, 1000, 12_345])), chance(0.4) ? 60 + upTo(200) : 0);
    else if (what < 50 && open.length > 0) {
      const id = pick(open);
      const { amount } = m.invoices.get(id) as { amount: bigint };
      m.pay(sender, id, pick([amount, amount, (amount + 9n) / 10n, amount / 3n, amount * 2n, 1n, 0n, amount - amount / 100n]), { times: chance(0.15) ? 1 + upTo(20) : 1 });
    } else if (what < 62) m.pay(sender, pick([BigInt(ids.length + 1 + upTo(2)), pick(ids), null, 0n]), BigInt(1 + upTo(300)), { token: chance(0.2) ? MADE_UP : XLM });
    else if (what < 66 && open.length > 0) m.cancel(pick(open));
    else if (what < 70) {
      const holding = ids.find((id) => m.invoices.get(id)?.status !== "Paid" && (m.invoices.get(id)?.received ?? 0n) > (m.invoices.get(id)?.refunded ?? 0n));
      if (holding !== undefined) m.refund(holding, sender);
    } else if (what < 82) {
      const list = await sameStory(m, history, tellable);
      for (const { key } of list) assert.ok(!m.settled.some((one) => one.transfer === key), `${tellable}: ${key} was counted, and is offered to be sent back`);
      const stray = list[upTo(list.length)];
      if (stray !== undefined) {
        m.withdraw(stray.from, stray.amount);
        sentBack.add(stray.key);
      }
    } else if (what < 85) pass = follow(served, KEY, 0, inTurn);
    else if (what < 90) m.wait(1 + upTo(20));
    else await reconcile(true);

    for (const { transfer } of m.settled) assert.ok(!sentBack.has(transfer), `${tellable}: ${transfer} was sent back, and counted all the same`);
  }

  for (let n = 0; n < 100; n++) if ((await reconcile(false)).stopped === null) break;
  const { mismatches, notes } = await audited(m);
  const named = (list: string[]) => list.flatMap((one) => /^Transfer (\S+) .*was passed over/.exec(one)?.[1] ?? []).sort();
  assert.deepEqual(named([...mismatches, ...notes]), [...cheated].sort(), `${tellable}: ${mismatches.join("\n")}`);
  if (!crooked) {
    assert.deepEqual(mismatches, [], tellable);
    assert.ok(!notes.some((one) => one.includes("is waiting")), `${tellable}: a payment was left behind`);
  }
  return { settled: m.settled.length, sentBack: sentBack.size, cheated: cheated.size };
}

test("on random histories nothing that was sent back is counted, an honest reconciler is never accused, and a crooked one always", async (t) => {
  noWaiting(t);
  const sum = { settled: 0, sentBack: 0, cheated: 0 };
  for (let seed = 1; seed <= 40; seed++) {
    for (const crooked of [false, true]) {
      const lived = await life(seed, crooked);
      for (const key of ["settled", "sentBack", "cheated"] as const) sum[key] += lived[key];
    }
  }
  // Not a test of nothing.
  assert.ok(sum.settled > 300 && sum.sentBack > 100 && sum.cheated > 50, JSON.stringify(sum));
});
