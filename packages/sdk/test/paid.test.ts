// Paid invoices read from the ledger: the real `Chain`, `Vault` and event
// reader, on an RPC made of fixtures. Nothing here touches a network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, nativeToScVal, Networks, scValToNative, type Transaction, xdr } from "@stellar/stellar-sdk";

import { Deliveries, type StoredWebhook } from "../../reconciler/src/delivery.ts";
import {
  addToRecording,
  Chain,
  emittedBy,
  emptyRecording,
  fetchEvents,
  ledgerOf,
  paidSince,
  parseEventId,
  rawOf,
  readPaidEvent,
  recordedEvents,
  Vault,
  type LedgerRange,
  type PaidEvent,
  type PaidSince,
  type RecordedEvent,
  type Recording,
  type Status,
} from "../src/index.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const OTHER_VAULT = "CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAYOUT = "GCPKBQCAVO5JLNSJHUYG2IHHG7NVMZPD3RHTJXP47FBNHKWMUD7H2AM5";
/** `fetchEvents` stays this many ledgers clear of the oldest one the RPC names. */
const MARGIN = 10;

const symbol = (text: string) => nativeToScVal(text, { type: "symbol" });

/** The id of event `index` in `ledger`, as the RPC writes it. */
const idAt = (ledger: number, index = 0) => `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-${index.toString().padStart(10, "0")}`;
const endOf = (ledger: number) => `${((BigInt(ledger + 1) << 32n) - 1n).toString().padStart(19, "0")}-4294967295`;

/** An event as the network encodes it. */
function event(name: string, invoiceId: bigint, ledger: number, value: xdr.ScVal, index = 0, contractId = VAULT): RecordedEvent {
  return {
    id: idAt(ledger, index),
    ledger,
    ledgerClosedAt: new Date(Date.UTC(2026, 11, 20) + ledger * 5000).toISOString().replace(".000Z", "Z"),
    txHash: (ledger * 16 + index).toString(16).padStart(64, "0"),
    contractId,
    topics: [symbol(name), nativeToScVal(invoiceId, { type: "u64" })].map((topic) => topic.toXDR("base64")),
    value: value.toXDR("base64"),
  };
}

const opened = (invoiceId: bigint, ledger: number) => event("invoice_created", invoiceId, ledger, nativeToScVal({ amount: 1000n }));
/** What the vault emits when an invoice of 1000 is paid: 5 to the fee account and the rest to the merchant. */
const paid = (invoiceId: bigint, ledger: number, index = 0, contractId = VAULT) =>
  event(
    "invoice_paid",
    invoiceId,
    ledger,
    nativeToScVal({ fee: 5n, net: 995n, payout: new Address(PAYOUT) }, { type: { fee: ["symbol", "i128"], net: ["symbol", "i128"], payout: ["symbol", "address"] } }),
    index,
    contractId,
  );

interface World {
  /** Oldest and newest ledger the RPC serves. */
  oldest: number;
  latest: number;
  events: RecordedEvent[];
  /** What the vault says of its invoices, by number. */
  invoices: Record<string, Status>;
  /** Newest ledger of the node that is asked for events, when it is behind the one that gave the height. */
  reach?: number;
  /** The newest ledgers are served, and this many of them without the events in them as yet. */
  late?: number;
}

const world = (overrides: Partial<World> = {}): World => ({ oldest: 1, latest: 2000, events: [], invoices: {}, ...overrides });

/**
 * The network, as `world` stands when it is asked. The RPC here does not look
 * at the filter it is given, so that a test can hand over what no filter
 * should have let through.
 */
function chainOf(world: World): Chain {
  const said = (answer: { result: { auth: never[]; retval: xdr.ScVal } } | { error: string }) => ({ _parsed: true, id: "1", latestLedger: world.latest, events: [], ...answer });
  const returned = (value: unknown) => said({ result: { auth: [], retval: nativeToScVal(value) } });
  const server = {
    getHealth: async () => ({ oldestLedger: world.oldest, latestLedger: world.latest }),
    getEvents: async (ask: { startLedger: number; endLedger: number }) => {
      const latestLedger = world.reach ?? world.latest;
      const events = world.events
        .filter((one) => one.ledger >= Math.max(ask.startLedger, world.oldest) && one.ledger < ask.endLedger && one.ledger <= latestLedger - (world.late ?? 0))
        .map((one) => ({
          ...one,
          contractId: { contractId: () => one.contractId },
          topic: one.topics.map((topic) => xdr.ScVal.fromXDR(topic, "base64")),
          value: xdr.ScVal.fromXDR(one.value, "base64"),
        }));
      return { events, latestLedger, cursor: endOf(Math.min(ask.endLedger - 1, latestLedger)) };
    },
    simulateTransaction: async (tx: Transaction) => {
      const [operation] = tx.operations;
      if (operation?.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") throw new Error("Not a contract call");
      const { functionName, args } = operation.func.invokeContract;
      if (String(functionName) === "next_invoice_id") return returned(BigInt(Object.keys(world.invoices).length + 1));
      assert.equal(String(functionName), "get_invoice");
      const status = world.invoices[String(scValToNative(args[0] as xdr.ScVal))];
      if (status === undefined) return said({ error: "HostError: Error(Contract, #4)\nmore" });
      return returned({ asset: XLM, amount: 1000n, received: 1000n, refunded: 0n, paid_out: 1000n, expires_at: 0n, meta_hash: Buffer.alloc(32, 7), status: [status] });
    },
  };
  return Object.assign(new Chain("https://rpc.invalid"), { server });
}

const recordingOf = (ranges: LedgerRange[], own: RecordedEvent[], vault = VAULT, network: string = Networks.TESTNET): Recording =>
  ranges.reduce(
    (held, range) => addToRecording(held, { range, own: own.filter((one) => one.ledger >= range[0] && one.ledger <= range[1]).map(rawOf), transfers: [] }, new Date("2026-12-20T12:00:00Z")),
    emptyRecording(vault, network),
  );

const invoicesOf = ({ events }: PaidSince) => events.map((one) => one.invoice);

// --- what comes back ---------------------------------------------------------

test("the invoices paid after a checkpoint come back oldest first, each as the webhook carries it", async () => {
  const settled = event("invoice_settled", 2n, 1200, nativeToScVal({ amount: 1000n }), 0);
  const chain = chainOf(
    world({
      events: [opened(1n, 1000), opened(2n, 1001), opened(3n, 1002), paid(1n, 1100), settled, paid(2n, 1200, 1), paid(3n, 1200, 4)],
      invoices: { 1: "Paid", 2: "Paid", 3: "Paid" },
    }),
  );
  const found = await paidSince(chain, VAULT, idAt(1050));
  assert.deepEqual(invoicesOf(found), ["1", "2", "3"]);
  assert.deepEqual(found.events[1], {
    id: idAt(1200, 1),
    type: "invoice.paid",
    vault: VAULT,
    invoice: "2",
    asset: XLM,
    amount: "1000",
    net: "995",
    fee: "5",
    payout: PAYOUT,
    ledger: 1200,
    tx: (1200 * 16 + 1).toString(16).padStart(64, "0"),
    paidAt: "2026-12-20T01:40:00Z",
  });
  // A receiver that reads webhooks strictly takes each of them as it is.
  for (const one of found.events) assert.deepEqual(readPaidEvent(JSON.stringify(one)), one);
  assert.deepEqual([found.gap, found.fromRecording, found.unreadable, found.unconfirmed, found.read], [null, 0, 0, null, [1050, 2000]]);
});

test("the event a checkpoint names is not given again, and what follows it in the same ledger is", async () => {
  const chain = chainOf(world({ events: [paid(1n, 1100), paid(2n, 1100, 3), paid(3n, 1101)], invoices: { 1: "Paid", 2: "Paid", 3: "Paid" } }));
  assert.deepEqual(invoicesOf(await paidSince(chain, VAULT, idAt(1100))), ["2", "3"]);
  assert.deepEqual(invoicesOf(await paidSince(chain, VAULT, idAt(1100, 3))), ["3"]);
  assert.deepEqual(invoicesOf(await paidSince(chain, VAULT, idAt(1101))), []);
  // The short form of an id, as an older shop may have stored it, names the same event.
  assert.deepEqual(invoicesOf(await paidSince(chain, VAULT, `${BigInt(1100) << 32n}-3`)), ["3"]);
});

test("called again with its own checkpoint it gives what was paid since, and nothing twice", async () => {
  const now = world({ events: [opened(1n, 1000), paid(1n, 1100), paid(2n, 1999)], invoices: { 1: "Paid", 2: "Paid", 3: "Paid", 4: "Paid" } });
  const chain = chainOf(now);
  const first = await paidSince(chain, VAULT, null);
  assert.deepEqual(invoicesOf(first), ["1", "2"]);

  // Ledger 2000 was read already. An RPC can serve its newest ledger before the events in it, and invoice 3 turns up in there late.
  now.latest = 2002;
  now.events.push(paid(4n, 2002), paid(3n, 2000));
  const second = await paidSince(chain, VAULT, first.checkpoint);
  assert.deepEqual(invoicesOf(second), ["3", "4"]);
  assert.deepEqual(invoicesOf(await paidSince(chain, VAULT, second.checkpoint)), []);
});

test("the checkpoint moves on when nothing was paid, so a quiet week leaves no gap", async () => {
  const now = world({ events: [opened(1n, 1000), paid(1n, 1100)], invoices: { 1: "Paid" }, latest: 100_000 });
  const chain = chainOf(now);
  const { checkpoint } = await paidSince(chain, VAULT, null);
  assert.equal(checkpoint, endOf(99_997), "all but the newest few ledgers are done with");

  // Days later the ledger of the last payment is gone from the RPC. What was read since then is not missing.
  Object.assign(now, { oldest: 90_000, latest: 210_000 });
  const quiet = await paidSince(chain, VAULT, checkpoint);
  assert.deepEqual([invoicesOf(quiet), quiet.gap, quiet.checkpoint], [[], null, endOf(209_997)]);
  // With the last event as the checkpoint, the same week looks like a hole.
  assert.deepEqual((await paidSince(chain, VAULT, idAt(1100))).gap, [1100, 90_000 + MARGIN - 1]);
});

test("a node that is behind takes nothing back and passes nothing over", async () => {
  const now = world({ events: [paid(1n, 1900), paid(2n, 1960)], invoices: { 1: "Paid", 2: "Paid" } });
  const chain = chainOf(now);
  // The height comes from one node and the events from another, which has not got to invoice 2.
  now.reach = 1950;
  const short = await paidSince(chain, VAULT, idAt(1800));
  assert.deepEqual([invoicesOf(short), short.checkpoint, short.read], [["1"], endOf(1947), [1800, 1950]]);
  now.reach = undefined;
  assert.deepEqual(invoicesOf(await paidSince(chain, VAULT, short.checkpoint)), ["2"]);

  // Behind the checkpoint itself: nothing new, and the checkpoint stays where it was.
  now.latest = 1950;
  const behind = await paidSince(chain, VAULT, endOf(1990));
  assert.deepEqual([invoicesOf(behind), behind.gap, behind.checkpoint], [[], null, endOf(1990)]);
});

// --- what could not be read ----------------------------------------------------

test("ledgers the RPC has dropped are said, and what came after them is still given", async () => {
  const chain = chainOf(world({ oldest: 5000, latest: 9000, events: [paid(1n, 3000), paid(2n, 6000)], invoices: { 1: "Paid", 2: "Paid" } }));
  const found = await paidSince(chain, VAULT, idAt(1000));
  assert.deepEqual([invoicesOf(found), found.gap], [["2"], [1000, 5000 + MARGIN - 1]]);
  // Said once: whoever stores the new checkpoint has been told.
  assert.equal((await paidSince(chain, VAULT, found.checkpoint)).gap, null);

  // To the ledger: a checkpoint at the end of one leaves out nothing when the RPC serves the next.
  const oldest = 5000 + MARGIN;
  assert.equal((await paidSince(chain, VAULT, endOf(oldest - 1))).gap, null);
  assert.deepEqual((await paidSince(chain, VAULT, endOf(oldest - 2))).gap, [oldest - 1, oldest - 1]);
  assert.deepEqual((await paidSince(chain, VAULT, idAt(oldest - 1))).gap, [oldest - 1, oldest - 1], "there may be more in the ledger of an event");
});

test("a recording fills in the ledgers the RPC has dropped, and says how much rests on it", async () => {
  const early = [opened(1n, 1000), paid(1n, 3000), paid(2n, 4000)];
  const chain = chainOf(world({ oldest: 5000, latest: 9000, events: [paid(3n, 6000)], invoices: { 1: "Paid", 2: "Paid", 3: "Paid" } }));
  const recording = recordingOf([[900, 5500]], early);
  const found = await paidSince(chain, VAULT, idAt(1000), { recording });
  assert.deepEqual([invoicesOf(found), found.gap, found.fromRecording], [["1", "2", "3"], null, 2]);
  // The checkpoint counts for recorded events as for any other.
  const later = await paidSince(chain, VAULT, idAt(3000), { recording });
  assert.deepEqual([invoicesOf(later), later.fromRecording], [["2", "3"], 1]);

  // Where the RPC still serves a ledger, only the RPC is believed: it does not show invoice 9 there.
  const made = recordingOf([[900, 7000]], [...early, paid(9n, 5600)]);
  assert.deepEqual(invoicesOf(await paidSince(chain, VAULT, idAt(1000), { recording: made })), ["1", "2", "3"]);
});

test("a recording with a hole gives what it holds, and the gap is what nobody recorded", async () => {
  const chain = chainOf(world({ oldest: 5000, latest: 9000, events: [paid(3n, 6000)], invoices: { 1: "Paid", 2: "Paid", 3: "Paid" } }));
  const since = async (ranges: LedgerRange[]) => {
    const found = await paidSince(chain, VAULT, idAt(1000), { recording: recordingOf(ranges, [paid(1n, 1500), paid(2n, 4000)]) });
    return [invoicesOf(found), found.gap, found.fromRecording];
  };
  assert.deepEqual(await since([[900, 2000], [3500, 5500]]), [["1", "2", "3"], [2001, 3499], 2]);
  assert.deepEqual(await since([[900, 2000]]), [["1", "3"], [2001, 5009], 1], "a recording that was not carried on");
  assert.deepEqual(await since([[1200, 5500]]), [["1", "2", "3"], [1000, 1199], 2], "one that was started late");
  assert.deepEqual(await since([[1200, 1300], [1400, 2000]]), [["1", "3"], [1000, 5009], 1], "from the first ledger that is missing to the last");
});

test("a recording of another vault or another network is no recording", async () => {
  const chain = chainOf(world({ oldest: 5000, latest: 9000, invoices: { 1: "Paid" } }));
  for (const recording of [recordingOf([[900, 5500]], [paid(1n, 3000)], OTHER_VAULT), recordingOf([[900, 5500]], [paid(1n, 3000)], VAULT, Networks.PUBLIC), null]) {
    const found = await paidSince(chain, VAULT, idAt(1000), { recording });
    assert.deepEqual([invoicesOf(found), found.gap, found.fromRecording], [[], [1000, 5009], 0]);
  }
});

test("without a checkpoint it goes back to the vault's first invoice, and says when it cannot", async () => {
  const served = { oldest: 5000, latest: 9000 };
  // The first invoice is in view: there is nothing older to miss.
  const whole = await paidSince(chainOf(world({ ...served, events: [opened(1n, 6000), paid(1n, 6100)], invoices: { 1: "Paid" } })), VAULT, null);
  assert.deepEqual([invoicesOf(whole), whole.gap], [["1"], null]);
  // The vault has invoices, and the RPC no longer shows the first one being opened.
  const older = chainOf(world({ ...served, events: [paid(2n, 6100)], invoices: { 1: "Paid", 2: "Paid" } }));
  const cut = await paidSince(older, VAULT, null);
  assert.deepEqual([invoicesOf(cut), cut.gap], [["2"], [1, 5009]]);
  // A recording that goes back to it closes that.
  const filled = await paidSince(older, VAULT, null, { recording: recordingOf([[990, 5500]], [opened(1n, 1000), paid(1n, 3000)]) });
  assert.deepEqual([invoicesOf(filled), filled.gap, filled.fromRecording], [["1", "2"], null, 1]);
  // A new vault has no invoice at all, so its shop starts with nothing missing.
  const fresh = await paidSince(chainOf(world(served)), VAULT, null);
  assert.deepEqual([fresh.events, fresh.gap, fresh.checkpoint], [[], null, endOf(8997)]);
});

test("up to a given ledger, and no further", async () => {
  const chain = chainOf(world({ oldest: 5000, latest: 9000, events: [paid(2n, 6000), paid(3n, 7000)], invoices: { 1: "Paid", 2: "Paid", 3: "Paid" } }));
  const upTo = await paidSince(chain, VAULT, idAt(5500), { toLedger: 6500 });
  assert.deepEqual([invoicesOf(upTo), upTo.checkpoint, upTo.read], [["2"], endOf(6497), [5500, 6500]]);
  // All of it older than the RPC serves: the recording's part, and no error.
  const recording = recordingOf([[900, 4500]], [paid(1n, 3000), paid(2n, 4400)]);
  const old = await paidSince(chain, VAULT, idAt(1000), { recording, toLedger: 4000 });
  assert.deepEqual([invoicesOf(old), old.gap, old.read], [["1"], null, null]);
  assert.deepEqual((await paidSince(chain, VAULT, idAt(1000), { toLedger: 4000 })).gap, [1000, 4000]);
  // A checkpoint past it has nothing to wait for.
  const done = await paidSince(chain, VAULT, idAt(7000), { toLedger: 6500 });
  assert.deepEqual([done.events, done.gap, done.checkpoint], [[], null, idAt(7000)]);
});

// --- what is not to be believed --------------------------------------------------

test("a foreign event is left out and counted, and the read goes on", async () => {
  // A map with the same number under two keys: the SDK refuses to decode it.
  const entry = (key: xdr.ScVal) => new xdr.ScMapEntry({ key, val: xdr.ScVal.scvU32(1) });
  const twice = xdr.ScVal.scvMap([entry(nativeToScVal(1, { type: "u32" })), entry(nativeToScVal(1n, { type: "u64" }))]);
  const odd = (invoiceId: bigint, ledger: number, value: xdr.ScVal) => event("invoice_paid", invoiceId, ledger, value);
  const now = world({ invoices: { 1: "Paid", 2: "Paid" } });
  const chain = chainOf(now);
  const cases: [string, RecordedEvent][] = [
    ["data that does not decode", odd(1n, 1050, twice)],
    ["an event of another contract, for an invoice that is paid here", paid(1n, 1050, 0, OTHER_VAULT)],
    ["no amounts", odd(1n, 1050, nativeToScVal({ note: "paid" }))],
    ["no data", odd(1n, 1050, nativeToScVal(null))],
    ["a number no invoice can have", { ...paid(1n, 1050), topics: [symbol("invoice_paid"), nativeToScVal(-1n, { type: "i128" })].map((topic) => topic.toXDR("base64")) }],
    ["no number", { ...paid(1n, 1050), topics: [symbol("invoice_paid").toXDR("base64")] }],
  ];
  for (const [what, one] of cases) {
    now.events = [one, paid(2n, 1070)];
    const found = await paidSince(chain, VAULT, idAt(1000));
    assert.deepEqual([invoicesOf(found), found.unreadable, found.unconfirmed, found.checkpoint], [["2"], 1, null, endOf(1997)], what);
    // Before the checkpoint it is no news, in the checkpoint's own ledger too.
    assert.equal((await paidSince(chain, VAULT, idAt(1050, 1))).unreadable, 0, what);
  }
  // Other events of the vault are none of the shop's business, and no trouble either.
  now.events = [opened(1n, 1050), event("payout_changed", 1n, 1051, nativeToScVal(null)), paid(2n, 1070)];
  assert.equal((await paidSince(chain, VAULT, idAt(1000))).unreadable, 0);
});

// Found on 2026-12-24 (SHOP-13): the hash and the time of an event are the RPC's
// own text, and went to the shop's handler as they came. The handler takes the
// webhook's events too, and of those every field is checked.
test("an event whose text is not what a webhook may carry is left out and counted, and the read goes on", async () => {
  const net = world({ events: [opened(1n, 100), paid(1n, 200), paid(2n, 210), paid(3n, 220)], invoices: { 1: "Paid", 2: "Paid", 3: "Paid" } });
  const [, first, second] = net.events;
  assert.ok(first !== undefined && second !== undefined);
  first.txHash = "--><script src=//evil.example></script>";
  second.ledgerClosedAt = "<img src=x onerror=alert(1)>";
  const found = await paidSince(chainOf(net), VAULT, null);
  assert.deepEqual([found.events.map(({ invoice }) => invoice), found.unreadable, found.unconfirmed, found.gap], [["3"], 2, null, null]);
  for (const event of found.events) assert.deepEqual(readPaidEvent(JSON.stringify(event)), event);
});

test("an invoice the vault does not call paid is not given, and nothing after it is until it does", async () => {
  const now = world({ events: [paid(1n, 1100), paid(2n, 1200, 1), paid(3n, 1200, 2), paid(4n, 1300)], invoices: { 1: "Paid", 2: "Paid", 3: "Partial", 4: "Paid" } });
  const chain = chainOf(now);
  const held = await paidSince(chain, VAULT, idAt(1000));
  assert.deepEqual(invoicesOf(held), ["1", "2"]);
  assert.deepEqual(held.unconfirmed, { id: idAt(1200, 2), invoice: "3" });
  assert.equal(held.checkpoint, idAt(1200, 1), "right after the last one given");

  // The same while the vault knows no such invoice, as a node that is behind says.
  delete now.invoices["3"];
  assert.deepEqual((await paidSince(chain, VAULT, held.checkpoint)).unconfirmed, { id: idAt(1200, 2), invoice: "3" });
  assert.equal((await paidSince(chain, VAULT, held.checkpoint)).checkpoint, held.checkpoint);

  now.invoices["3"] = "Paid";
  const then = await paidSince(chain, VAULT, held.checkpoint);
  assert.deepEqual([invoicesOf(then), then.unconfirmed], [["3", "4"], null]);

  // Nothing before it either: the checkpoint is still an event id, and short of it.
  now.invoices["1"] = "Open";
  const none = await paidSince(chain, VAULT, null);
  assert.deepEqual([none.events, none.unconfirmed?.invoice, ledgerOf(parseEventId(none.checkpoint))], [[], "1", 1099]);
});

test("many invoices are asked about a few at a time, and each answer goes to its own event", async () => {
  const numbers = Array.from({ length: 12 }, (_, n) => n + 1);
  const now = world({ events: numbers.map((n) => paid(BigInt(n), 1100 + n)), invoices: Object.fromEntries(numbers.map((n) => [n, "Paid"])) });
  const chain = chainOf(now);
  const answer = chain.server.simulateTransaction.bind(chain.server);
  let asking = 0;
  let most = 0;
  chain.server.simulateTransaction = async (tx) => {
    most = Math.max(most, ++asking);
    await new Promise((resolve) => setImmediate(resolve));
    return answer(tx).finally(() => (asking -= 1));
  };
  assert.deepEqual(invoicesOf(await paidSince(chain, VAULT, idAt(1000))), numbers.map(String));
  assert.equal(most, 5, "a public RPC is not asked everything at once");
  now.invoices["8"] = "Open";
  const held = await paidSince(chain, VAULT, idAt(1000));
  assert.deepEqual([invoicesOf(held).length, held.unconfirmed?.invoice], [7, "8"]);
});

test("a recorded payment the vault knows nothing of is not given, and no ledger after it counts as read", async () => {
  const chain = chainOf(world({ oldest: 5000, latest: 9000, events: [paid(2n, 6000)], invoices: { 1: "Open", 2: "Paid" } }));
  const since = async (ranges: LedgerRange[]) => {
    const found = await paidSince(chain, VAULT, idAt(1000), { recording: recordingOf(ranges, [paid(1n, 3000)]) });
    assert.deepEqual([found.events, found.fromRecording, found.unconfirmed, found.checkpoint], [[], 0, { id: idAt(3000), invoice: "1" }, endOf(2999)]);
    return found.gap;
  };
  assert.equal(await since([[900, 5500]]), null);
  // The checkpoint stops short of the hole after it, so that is for the call that gets there to say.
  assert.equal(await since([[900, 3500]]), null);
  assert.deepEqual(await since([[900, 2000], [2500, 3500]]), [2001, 2499]);
});

test("what cannot be right is an error, not an empty answer", async () => {
  const now = world({ invoices: { 1: "Paid" } });
  const chain = chainOf(now);
  await assert.rejects(paidSince(chain, "CAT6", null), /Not a contract id: CAT6/);
  await assert.rejects(paidSince(chain, PAYOUT, null), /Not a contract id/);
  await assert.rejects(paidSince(chain, VAULT, "yesterday"), /Not an event id: yesterday/);
  // Another network's checkpoint, or one from before a reset: read from there, nothing would ever be new.
  await assert.rejects(paidSince(chain, VAULT, idAt(6_400_000)), /ledger 6400000 and this network is at 2000/);
  // An RPC that was just set up.
  Object.assign(now, { oldest: 5000, latest: 5003 });
  await assert.rejects(paidSince(chain, VAULT, idAt(4000)), /gave no ledger to read/);
  // And one that is not there: the caller still has its old checkpoint.
  Object.assign(chain.server, { getHealth: async () => { throw new Error("socket hang up"); } });
  await assert.rejects(paidSince(chain, VAULT, null), /socket hang up/);
});

// --- one set of rules --------------------------------------------------------------

test("however often a shop stops and starts, a paid invoice is given or lies in a gap that was said", async () => {
  // Made up from a fixed seed, so that every run of this test is the same one.
  let seed = 20_261_224;
  const int = (max: number) => (seed = (seed * 48_271) % 2_147_483_647) % max;
  const seen = { given: 0, inGap: 0, repeated: 0, held: 0 };
  for (let shop = 0; shop < 40; shop++) {
    const now = world({ latest: 1000 });
    const chain = chainOf(now);
    const ledgerOfInvoice = new Map<string, number>();
    const given = new Set<string>();
    const gaps: LedgerRange[] = [];
    let checkpoint: string | null = null;
    for (let starts = 8; starts > 0; starts--) {
      // Time passes, now and then more than the RPC keeps: 300 ledgers here.
      const until = now.latest + int(int(4) === 0 ? 900 : 60);
      while (now.latest < until) {
        now.latest += 1;
        if (int(10) > 0) continue;
        const invoice = String(ledgerOfInvoice.size + 1);
        ledgerOfInvoice.set(invoice, now.latest);
        now.events.push(opened(BigInt(invoice), now.latest), paid(BigInt(invoice), now.latest, 1));
      }
      now.oldest = Math.max(1, now.latest - 300);
      // The newest events may not be there yet, and the node asked about an invoice may not have heard of its payment. The last start finds all well.
      now.late = starts === 1 ? 0 : int(4);
      const heard = now.latest - (starts === 1 ? 0 : int(6));
      for (const [invoice, ledger] of ledgerOfInvoice) now.invoices[invoice] = ledger <= heard ? "Paid" : "Open";

      const found: PaidSince = await paidSince(chain, VAULT, checkpoint);
      for (const { invoice } of found.events) {
        seen.repeated += Number(given.has(invoice));
        given.add(invoice);
      }
      seen.held += Number(found.unconfirmed !== null);
      // Now and then the shop stops before it has stored how far it got.
      if (starts > 1 && int(5) === 0) continue;
      checkpoint = found.checkpoint;
      if (found.gap !== null) gaps.push(found.gap);
    }
    for (const [invoice, ledger] of ledgerOfInvoice) {
      const said = gaps.some(([from, to]) => ledger >= from && ledger <= to);
      assert.ok(given.has(invoice) || said, `shop ${shop}: invoice ${invoice}, paid in ledger ${ledger}, was lost without a word`);
      seen.given += Number(given.has(invoice));
      seen.inGap += Number(!given.has(invoice));
    }
  }
  // This shows something only if all of that did happen, and more than once.
  for (const [what, times] of Object.entries(seen)) assert.ok(times > 20, `${what}: ${times}`);
});

test("it finds what the service's delivery engine sends, to the character", async () => {
  const served = { oldest: 5000, latest: 9000 };
  const all = { 1: "Paid", 2: "Paid", 3: "Paid", 4: "Paid" } as const;
  const early = [paid(1n, 3000), paid(2n, 4000)];
  const late = [opened(4n, 5900), paid(3n, 6000), paid(4n, 6000, 2)];
  const cases: { what: string; world: World; recording: Recording | null; sent: string[] }[] = [
    { what: "the RPC serves all of it", world: world({ events: [...early, ...late], latest: 9000, invoices: all }), recording: null, sent: ["1", "2", "3", "4"] },
    { what: "a gap", world: world({ ...served, events: late, invoices: all }), recording: null, sent: ["3", "4"] },
    { what: "a recording that covers it", world: world({ ...served, events: late, invoices: all }), recording: recordingOf([[900, 5500]], early), sent: ["1", "2", "3", "4"] },
    { what: "an invoice that is not paid", world: world({ events: [...early, ...late], latest: 9000, invoices: { ...all, 3: "Partial" } }), recording: null, sent: ["1", "2"] },
  ];
  for (const { what, world, recording, sent } of cases) {
    const chain = chainOf(world);
    const hook: StoredWebhook = { url: "https://shop.example/hook", secret: "s".repeat(64), after: idAt(1000) };
    const bodies: string[] = [];
    const engine = new Deliveries(
      { [VAULT]: hook },
      {
        ownEvents: (vault, fromLedger) => fetchEvents(chain.server, [emittedBy(vault)], fromLedger),
        invoice: (vault, invoiceId) => new Vault(chain, vault).invoice(invoiceId),
        recorded: () => (recording === null ? null : { ranges: recording.ranges, own: recordedEvents(recording).own }),
        post: async (_url, _headers, body) => {
          bodies.push(body);
          return 204;
        },
        now: Date.now,
        save: () => undefined,
        log: () => undefined,
      },
    );
    await engine.deliver(VAULT, true);
    const found = await paidSince(chain, VAULT, idAt(1000), { recording });
    assert.deepEqual(bodies.map((body) => (JSON.parse(body) as PaidEvent).invoice), sent, what);
    assert.deepEqual(found.events.map((one) => JSON.stringify(one)), bodies, what);
    assert.deepEqual(found.gap, hook.gap === undefined ? null : [hook.gap.from, hook.gap.to], what);
    // Neither passes what the vault does not confirm.
    assert.equal(found.unconfirmed === null, !engine.status(VAULT).failing, what);
  }
});
