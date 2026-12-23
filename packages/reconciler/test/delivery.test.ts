// The delivery engine against a ledger and a shop made of fixtures, with a
// clock the test moves by hand. Nothing here touches a network.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { EventScan, Invoice, LedgerRange, RawEvent } from "../../sdk/src/index.ts";
import { Deliveries, HOOK_RETRY_MS, parseWebhook, UNREADABLE_TRIES, type StoredWebhook } from "../src/delivery.ts";
import { parseState } from "../src/service.ts";

const VAULT_A = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const VAULT_B = "CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAYOUT = "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5";
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

const idAt = (ledger: number, index = 0) => `${(BigInt(ledger) << 32n).toString()}-${index}`;

function paidRaw(vault: string, ledger: number, invoiceId: bigint, total = 1000n): RawEvent {
  return {
    id: idAt(ledger),
    ledger,
    ledgerClosedAt: new Date(T0 + ledger * 5000).toISOString().replace(".000Z", "Z"),
    txHash: ledger.toString(16).padStart(64, "0"),
    contractId: vault,
    topics: ["invoice_paid", invoiceId],
    data: { payout: PAYOUT, net: total - total / 200n, fee: total / 200n },
    xdr: { topics: [], value: "" },
  };
}

const paidInvoice = (amount = 1000n): Invoice => ({
  asset: XLM,
  amount,
  received: amount,
  refunded: 0n,
  paidOut: amount,
  expiresAt: 0n,
  metaHash: Buffer.alloc(32, 7),
  status: "Paid",
});

/** A ledger, a shop and a clock, all in memory. */
function world(hooks: Record<string, StoredWebhook>) {
  const state = {
    now: T0,
    events: new Map<string, RawEvent[]>(),
    /** First ledger the "RPC" still serves, per vault. */
    oldest: new Map<string, number>(),
    invoices: new Map<string, Invoice | null>(),
    /** What a recording of the vault holds: the ledgers it read in full, and the vault's events in them. */
    recorded: new Map<string, { ranges: LedgerRange[]; own: RawEvent[] }>(),
    /** What the shop answers next: a status, or an error to throw. Empty means 204. */
    answers: [] as (number | Error)[],
    posts: [] as { url: string; at: number; invoice: string; signature: string }[],
    saves: 0,
    logs: [] as string[],
  };
  const deps = {
    ownEvents: async (vault: string, fromLedger: number): Promise<EventScan> => {
      const startLedger = Math.max(fromLedger, state.oldest.get(vault) ?? 0);
      const events = (state.events.get(vault) ?? []).filter((event) => event.ledger >= startLedger);
      return { events, startLedger, latestLedger: 9_000_000 };
    },
    invoice: async (vault: string, invoiceId: bigint) => state.invoices.get(`${vault}:${invoiceId}`) ?? null,
    post: async (url: string, headers: Record<string, string>, body: string) => {
      state.posts.push({ url, at: state.now, invoice: (JSON.parse(body) as { invoice: string }).invoice, signature: headers["Waybill-Signature"] ?? "" });
      const answer = state.answers.shift() ?? 204;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    recorded: (vault: string) => state.recorded.get(vault) ?? null,
    now: () => state.now,
    save: () => {
      state.saves += 1;
    },
    log: (line: string) => {
      state.logs.push(line);
    },
  };
  return { state, engine: new Deliveries(hooks, deps), deps };
}

const hook = (after = idAt(100, 9)): StoredWebhook => ({ url: "https://shop.example/hook", secret: "s".repeat(64), after });

test("a round that fails on the RPC is logged with the RPC's own words, not [object Object]", async () => {
  const hooks = { [VAULT_A]: hook() };
  const { state, deps } = world(hooks);
  // The Stellar SDK's JSON-RPC client throws the error object of the answer as it is: a code and a message, not an Error.
  const engine = new Deliveries(hooks, {
    ...deps,
    ownEvents: async () => {
      throw { code: -32001, message: "request too large" };
    },
  });
  await engine.deliver(VAULT_A, false);
  assert.equal(state.logs.length, 1);
  assert.match(state.logs[0] as string, /webhook not delivered \(request too large \(code -32001\)\); trying again$/);
  assert.equal(state.posts.length, 0);
});

test("a paid invoice is posted once, signed with the time of the clock, and the checkpoint moves", async () => {
  const hooks = { [VAULT_A]: hook() };
  const { state, engine } = world(hooks);
  state.events.set(VAULT_A, [paidRaw(VAULT_A, 120, 7n)]);
  state.invoices.set(`${VAULT_A}:7`, paidInvoice());

  await engine.deliver(VAULT_A, true);
  assert.deepEqual(state.posts.map((post) => post.invoice), ["7"]);
  assert.match(state.posts[0]?.signature ?? "", new RegExp(`^t=${Math.floor(T0 / 1000)},v1=[0-9a-f]{64}$`));
  assert.equal(hooks[VAULT_A].after, idAt(120));
  assert.ok(state.saves >= 1);

  // Nothing new: nothing is sent again, whatever the clock says.
  state.now += 10 * 60_000;
  await engine.deliver(VAULT_A, false);
  assert.equal(state.posts.length, 1);
});

test("R03: a shop that answers 503 twice gets a third try, at the times the backoff gives", async () => {
  const hooks = { [VAULT_A]: hook() };
  const { state, engine } = world(hooks);
  state.events.set(VAULT_A, [paidRaw(VAULT_A, 120, 7n)]);
  state.invoices.set(`${VAULT_A}:7`, paidInvoice());
  state.answers.push(503, 503, 204);

  await engine.deliver(VAULT_A, true); // first try
  assert.equal(engine.status(VAULT_A).failing, true);
  assert.equal(hooks[VAULT_A].after, idAt(100, 9), "not acknowledged, so the checkpoint stays");
  // The service asks every three seconds. Only the rounds the backoff allows send anything.
  for (let step = 0; step < 6; step++) {
    state.now += 3000;
    await engine.deliver(VAULT_A, false);
  }
  assert.deepEqual(
    state.posts.map((post) => post.at - T0),
    [0, 6000, 18_000],
    `one try at once, the next after ${HOOK_RETRY_MS} ms, the third after twice that, on the first round past each`,
  );
  assert.equal(hooks[VAULT_A].after, idAt(120));
  assert.equal(engine.status(VAULT_A).failing, false);
});

test("a delivery that gets through starts the waits over: the next event's trouble is a row of its own", async () => {
  const hooks = { [VAULT_A]: hook() };
  const { state, engine } = world(hooks);
  state.events.set(VAULT_A, [paidRaw(VAULT_A, 120, 7n), paidRaw(VAULT_A, 130, 8n)]);
  state.invoices.set(`${VAULT_A}:7`, paidInvoice()).set(`${VAULT_A}:8`, paidInvoice());
  // Invoice 7 is turned away three times and then taken; invoice 8, in the very same round, is not.
  state.answers.push(503, 503, 503, 204, 503, 204);

  assert.deepEqual([engine.status(VAULT_A).nextAttemptAt, engine.status(VAULT_A).nextAttemptIn], [null, null]);
  const waits: (number | null)[] = [];
  for (const wait of [0, HOOK_RETRY_MS, 2 * HOOK_RETRY_MS, 4 * HOOK_RETRY_MS]) {
    state.now += wait;
    await engine.deliver(VAULT_A, false);
    waits.push(engine.status(VAULT_A).nextAttemptIn);
  }
  assert.deepEqual(waits, [HOOK_RETRY_MS, 2 * HOOK_RETRY_MS, 4 * HOOK_RETRY_MS, HOOK_RETRY_MS], "the row that ended is not carried on");
  assert.deepEqual([engine.status(VAULT_A).attempts, hooks[VAULT_A].after], [1, idAt(120)]);
  assert.equal(state.logs.filter((line) => line.includes("not delivered")).length, 2, "each row says once that it began");

  // The wait is said both ways: as a time by this clock, and as what is left of it, for a reader with another clock.
  state.now += 2000;
  assert.deepEqual([engine.status(VAULT_A).nextAttemptAt, engine.status(VAULT_A).nextAttemptIn], [state.now + 3000, 3000]);
  state.now += 60_000;
  assert.equal(engine.status(VAULT_A).nextAttemptIn, 0, "overdue is due");
  await engine.deliver(VAULT_A, false);
  assert.deepEqual([state.posts.map((post) => post.invoice).join(" "), hooks[VAULT_A].after, engine.status(VAULT_A).nextAttemptIn], ["7 7 7 7 8 8", idAt(130), null]);
});

test("a shop that does not answer at all is tried again like one that answers 503", async () => {
  const hooks = { [VAULT_A]: hook() };
  const { state, engine } = world(hooks);
  state.events.set(VAULT_A, [paidRaw(VAULT_A, 120, 7n)]);
  state.invoices.set(`${VAULT_A}:7`, paidInvoice());
  state.answers.push(new Error("No answer in time"));

  await engine.deliver(VAULT_A, true);
  assert.equal(hooks[VAULT_A].after, idAt(100, 9));
  state.now += HOOK_RETRY_MS;
  await engine.deliver(VAULT_A, false);
  assert.equal(state.posts.length, 2);
  assert.equal(hooks[VAULT_A].after, idAt(120));
});

test("R05: after a restart the sender carries on from the checkpoint on disk", async () => {
  let disk = JSON.stringify({ [VAULT_A]: hook() });
  const start = () => {
    const hooks = JSON.parse(disk) as Record<string, StoredWebhook>;
    const made = world(hooks);
    made.deps.save = () => {
      disk = JSON.stringify(hooks);
    };
    return made;
  };
  const events = [paidRaw(VAULT_A, 120, 7n), paidRaw(VAULT_A, 130, 8n)];

  const first = start();
  first.state.events.set(VAULT_A, events);
  first.state.invoices.set(`${VAULT_A}:7`, paidInvoice()).set(`${VAULT_A}:8`, paidInvoice());
  first.state.answers.push(204, 503); // invoice 7 is taken, invoice 8 is not
  await first.engine.deliver(VAULT_A, true);
  assert.deepEqual(first.state.posts.map((post) => post.invoice), ["7", "8"]);

  // The process dies here. A new one knows only what is on disk.
  const second = start();
  second.state.events.set(VAULT_A, events);
  second.state.invoices.set(`${VAULT_A}:7`, paidInvoice()).set(`${VAULT_A}:8`, paidInvoice());
  await second.engine.deliver(VAULT_A, false);
  assert.deepEqual(second.state.posts.map((post) => post.invoice), ["8"], "invoice 7 is not sent again, invoice 8 is not lost");
  assert.equal((JSON.parse(disk) as Record<string, StoredWebhook>)[VAULT_A]?.after, idAt(130));
});

test("R06: an invoice that cannot be read yet is not passed over", async () => {
  const hooks = { [VAULT_A]: hook() };
  const { state, engine } = world(hooks);
  state.events.set(VAULT_A, [paidRaw(VAULT_A, 120, 7n), paidRaw(VAULT_A, 130, 8n)]);
  state.invoices.set(`${VAULT_A}:8`, paidInvoice()); // invoice 7 reads as "no such invoice" for now

  await engine.deliver(VAULT_A, true);
  assert.equal(state.posts.length, 0, "nothing is sent out of order while invoice 7 may still turn up");
  assert.equal(hooks[VAULT_A].after, idAt(100, 9), "the checkpoint does not move past an event that was not delivered");
  assert.equal(engine.status(VAULT_A).failing, true);

  state.invoices.set(`${VAULT_A}:7`, paidInvoice());
  state.now += HOOK_RETRY_MS;
  await engine.deliver(VAULT_A, false);
  assert.deepEqual(state.posts.map((post) => post.invoice), ["7", "8"]);
  assert.equal(hooks[VAULT_A].after, idAt(130));
});

test("R12: an event that stays unreadable is set aside for review, and the ones after it still go out", async () => {
  const hooks = { [VAULT_A]: hook() };
  const { state, engine } = world(hooks);
  state.events.set(VAULT_A, [paidRaw(VAULT_A, 120, 7n), paidRaw(VAULT_A, 130, 8n)]);
  state.invoices.set(`${VAULT_A}:8`, paidInvoice());

  for (let attempt = 1; attempt <= UNREADABLE_TRIES; attempt++) {
    await engine.deliver(VAULT_A, false);
    state.now += 10 * 60_000; // past any backoff
  }
  assert.deepEqual(state.posts.map((post) => post.invoice), ["8"], "invoice 8 is not held up for ever");
  assert.equal(hooks[VAULT_A].after, idAt(130));
  assert.deepEqual(hooks[VAULT_A].parked?.map((parked) => [parked.id, parked.reason]), [[idAt(120), "unreadable"]]);
  assert.equal(engine.status(VAULT_A).parked, 1);
  assert.ok(state.logs.some((line) => line.includes("set aside")));

  // It was written down before the checkpoint moved, so a restart still knows it.
  const reopened = world(JSON.parse(JSON.stringify(hooks)) as Record<string, StoredWebhook>);
  assert.equal(reopened.engine.status(VAULT_A).parked, 1);

  // Once the invoice can be read, the event set aside is delivered and leaves the list.
  state.invoices.set(`${VAULT_A}:7`, paidInvoice());
  await engine.deliver(VAULT_A, false);
  assert.deepEqual(state.posts.map((post) => post.invoice), ["8", "7"]);
  assert.deepEqual(hooks[VAULT_A].parked, []);
});

test("R12: an event for an invoice the vault does not show as paid is never sent", async () => {
  const hooks = { [VAULT_A]: hook() };
  const { state, engine } = world(hooks);
  state.events.set(VAULT_A, [paidRaw(VAULT_A, 120, 7n)]);
  state.invoices.set(`${VAULT_A}:7`, { ...paidInvoice(), status: "Partial", paidOut: 0n });

  for (let attempt = 1; attempt <= UNREADABLE_TRIES; attempt++) {
    await engine.deliver(VAULT_A, false);
    state.now += 10 * 60_000;
  }
  assert.equal(state.posts.length, 0);
  assert.equal(engine.status(VAULT_A).parked, 1);
});

test("R12: history the RPC no longer serves is written down as a gap, not skipped in silence", async () => {
  const hooks = { [VAULT_A]: hook(idAt(100, 9)) };
  const { state, engine } = world(hooks);
  // The checkpoint is in ledger 100, but the RPC has nothing before ledger 500.
  state.oldest.set(VAULT_A, 500);
  state.events.set(VAULT_A, [paidRaw(VAULT_A, 300, 7n), paidRaw(VAULT_A, 600, 8n)]);
  state.invoices.set(`${VAULT_A}:7`, paidInvoice()).set(`${VAULT_A}:8`, paidInvoice());

  await engine.deliver(VAULT_A, false);
  assert.deepEqual(state.posts.map((post) => post.invoice), ["8"], "what can be read is still delivered");
  assert.deepEqual([hooks[VAULT_A].gap?.from, hooks[VAULT_A].gap?.to], [100, 499]);
  assert.deepEqual(engine.status(VAULT_A).gap, { from: 100, to: 499 });
  assert.ok(state.logs.some((line) => line.includes("could not be read")));
});

test("R12: a recording that covers the stretch fills it, and one that does not leaves the gap", async () => {
  const run = async (ranges: LedgerRange[]) => {
    const hooks = { [VAULT_A]: hook(idAt(100, 9)) };
    const made = world(hooks);
    made.state.oldest.set(VAULT_A, 500);
    made.state.events.set(VAULT_A, [paidRaw(VAULT_A, 600, 8n)]);
    made.state.invoices.set(`${VAULT_A}:7`, paidInvoice()).set(`${VAULT_A}:8`, paidInvoice());
    made.state.recorded.set(VAULT_A, { ranges, own: [paidRaw(VAULT_A, 300, 7n)] });
    await made.engine.deliver(VAULT_A, false);
    return { hooks, posts: made.state.posts.map((post) => post.invoice) };
  };

  const covered = await run([[90, 520]]);
  assert.deepEqual(covered.posts, ["7", "8"], "the recorded event comes first, in the order things happened");
  assert.equal(covered.hooks[VAULT_A].gap, undefined);

  const short = await run([[200, 520]]);
  assert.deepEqual(short.posts, ["8"], "a recording with a hole of its own is not trusted to be all there was");
  assert.deepEqual([short.hooks[VAULT_A].gap?.from, short.hooks[VAULT_A].gap?.to], [100, 499]);
});

test("R13: two vaults whose events carry the same id are each told", async () => {
  const hooks = { [VAULT_A]: { ...hook(), url: "https://a.example/hook" }, [VAULT_B]: { ...hook(), url: "https://b.example/hook" } };
  const { state, engine } = world(hooks);
  // The same ledger and index in both vaults, so the same event id.
  state.events.set(VAULT_A, [paidRaw(VAULT_A, 120, 7n)]);
  state.events.set(VAULT_B, [paidRaw(VAULT_B, 120, 7n)]);
  state.invoices.set(`${VAULT_A}:7`, paidInvoice()).set(`${VAULT_B}:7`, paidInvoice());
  state.answers.push(503); // vault A's shop is down

  await Promise.all([engine.deliver(VAULT_A, true), engine.deliver(VAULT_B, true)]);
  assert.equal(hooks[VAULT_A].after, idAt(100, 9));
  assert.equal(hooks[VAULT_B].after, idAt(120), "vault A's trouble does not hold vault B back");
  assert.equal(engine.status(VAULT_A).failing, true);
  assert.equal(engine.status(VAULT_B).failing, false);

  state.now += HOOK_RETRY_MS;
  await engine.deliver(VAULT_A, false);
  assert.deepEqual(state.posts.map((post) => post.url), ["https://a.example/hook", "https://b.example/hook", "https://a.example/hook"]);
  assert.equal(hooks[VAULT_A].after, idAt(120));
});

test("a webhook's events set aside and its gap survive the state file, and a damaged one stops the start", () => {
  const parked = {
    id: idAt(120),
    ledger: 120,
    ledgerClosedAt: "2026-12-20T12:10:00Z",
    txHash: "ab".repeat(32),
    invoice: "7",
    net: "995",
    fee: "5",
    payout: PAYOUT,
    reason: "unreadable" as const,
    tries: 6,
    since: "2026-12-20T12:15:00.000Z",
  };
  const stored: StoredWebhook = { ...hook(), parked: [parked], gap: { from: 100, to: 499, since: "2026-12-20T12:00:00.000Z" } };
  assert.deepEqual(parseWebhook(JSON.parse(JSON.stringify(stored))), stored);
  // A webhook as the version before this one wrote it reads as it always did.
  assert.deepEqual(parseWebhook(hook()), hook());
  assert.equal(parseWebhook({ url: "https://shop.example/hook" }), null);

  const damaged = JSON.stringify({ vaults: [VAULT_A], webhooks: { [VAULT_A]: { ...stored, parked: [{ ...parked, txHash: "nope" }] } } });
  assert.throws(() => parseState(damaged, 10), /events set aside cannot be read/);
});
