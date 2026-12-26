// What the service pays to settle: the limits as they are set, what a vault has
// cost of late, and how long a payment is left alone. The chain is a stand-in
// that signs what it is told to and then fails or not; the clock is moved by
// hand. `service.test.ts` plays the same through the running service.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Asset, Keypair, nativeToScVal, Networks, scValToNative, type Transaction, type xdr } from "@stellar/stellar-sdk";

import { FailedInLedger, FeeTooHigh } from "../../sdk/src/chain.ts";
import type { Chain, Position, Signer } from "../../sdk/src/index.ts";
import { feeLimits, otherFeeLimits, PutOff, ServedVault, Spending } from "../src/costs.ts";

const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const XLM = Asset.native().contractId(Networks.TESTNET);
const MADE_UP = "CCAT62BEIRIVMCPVL6LYRJNBXHAMD2A37VO7PZ2DKLEEP7LSCW33CVV4";
const [MINUTE, HOUR, DAY] = [60_000, 3_600_000, 86_400_000];
const xlm = (amount: number) => BigInt(Math.round(amount * 1e7));
const at = (ledger: number): Position => ({ toid: BigInt(ledger) << 32n, event: 0 });

test("the limits are amounts of XLM from the environment, and one that cannot be used stops the service", () => {
  assert.deepEqual(feeLimits({}), { settlement: xlm(50), day: xlm(200) });
  assert.deepEqual(feeLimits({ WAYBILL_MAX_SETTLE_FEE: "0.5", WAYBILL_MAX_DAILY_FEES: " " }), { settlement: xlm(0.5), day: xlm(200) });
  // Taken for "not set", any of these would give the operator a limit they did not choose.
  for (const unusable of ["0", "-1", "a few", "0,5", "Infinity", "0.00000001"]) {
    assert.throws(() => feeLimits({ WAYBILL_MAX_SETTLE_FEE: unusable }), new RegExp(`^Error: WAYBILL_MAX_SETTLE_FEE is "${unusable}"\\. It has to be an amount of XLM above zero`));
    assert.throws(() => feeLimits({ WAYBILL_MAX_DAILY_FEES: unusable }), /WAYBILL_MAX_DAILY_FEES/);
  }
});

test("the limits for tokens the service does not know are lower, never above the others unless they are set, and just as strict", () => {
  assert.deepEqual(otherFeeLimits({}), { settlement: xlm(1), day: xlm(5) });
  // Whoever pays less for any settlement pays no more for these.
  assert.deepEqual(otherFeeLimits({ WAYBILL_MAX_SETTLE_FEE: "0.5", WAYBILL_MAX_DAILY_FEES: "3" }), { settlement: xlm(0.5), day: xlm(3) });
  assert.deepEqual(otherFeeLimits({ WAYBILL_MAX_SETTLE_FEE_OTHER: "20", WAYBILL_MAX_DAILY_FEES_OTHER: "80.5" }), { settlement: xlm(20), day: xlm(80.5) });
  for (const name of ["WAYBILL_MAX_SETTLE_FEE_OTHER", "WAYBILL_MAX_DAILY_FEES_OTHER"]) assert.throws(() => otherFeeLimits({ [name]: "0" }), new RegExp(`^Error: ${name} is "0"\\.`));
});

test("what a vault has cost is paid off evenly over a day, and forgotten then", () => {
  const spending = new Spending({ settlement: xlm(50), day: xlm(200) });
  const start = 1_800_000_000_000;
  assert.equal(spending.left("a", start), xlm(200));
  spending.add("a", xlm(100), start);
  spending.add("b", xlm(250), start);
  assert.deepEqual([spending.left("a", start), spending.left("b", start), spending.left("c", start)], [xlm(100), 0n, xlm(200)]);
  assert.deepEqual([spending.left("a", start + 6 * HOUR), spending.left("b", start + 6 * HOUR)], [xlm(150), 0n]);
  assert.equal(spending.left("b", start + 12 * HOUR), xlm(50));
  // A clock that is set back pays nothing off, and takes nothing.
  assert.equal(spending.left("a", start - DAY), xlm(100));

  assert.equal(spending.size, 2);
  spending.add("c", 1n, start + DAY);
  assert.equal(spending.size, 2, "the first is paid off, the second not yet");
});

/**
 * A vault served over a chain that asks `price` for a settlement, has it
 * signed, and then does what `then` says. Its invoices are in XLM, but for the
 * ones `inTheirs` names, which are in a token of the vault's owner's making.
 */
function served(t: TestContext, price: bigint, inTheirs: number[] = []) {
  let clock = 1_800_000_000_000;
  t.mock.method(Date, "now", () => clock);
  const spending = new Spending({ settlement: xlm(50), day: xlm(200) });
  const others = new Spending({ settlement: xlm(1), day: xlm(5) });
  const net = { price, asked: 0, then: () => {}, bids: [] as (string | undefined)[] };
  const chain = {
    networkPassphrase: Networks.TESTNET,
    read: async (_id: string, _method: string, invoice: xdr.ScVal) => {
      const asset = inTheirs.includes(Number(scValToNative(invoice))) ? MADE_UP : XLM;
      return nativeToScVal({ asset, amount: 1n, received: 0n, refunded: 0n, paid_out: 0n, expires_at: 0n, meta_hash: Buffer.alloc(32, 7), status: ["Open"] });
    },
    invoke: async (by: Signer) => {
      net.asked++;
      net.bids.push(by.bid);
      if (by.maxFee !== undefined && net.price > by.maxFee) throw new FeeTooHigh(net.price, by.maxFee);
      const tx = { fee: net.price.toString(), sign: () => {} } as unknown as Transaction;
      await by.signTransaction(tx, "");
      net.then();
      return { hash: "ab".repeat(32), ledger: 1, returnValue: nativeToScVal(["Paid"]) };
    },
  } as unknown as Chain;
  const vault = new ServedVault(chain, VAULT, spending, others);
  const key = Keypair.random();
  return {
    net,
    vault,
    spending,
    others,
    settle: (payment = 1): Promise<unknown> => vault.settle(key, at(payment), BigInt(payment), 1n).then(({ status }) => status, (error: unknown) => error),
    pass: (ms: number) => {
      clock += ms;
    },
  };
}
const failed = () => {
  throw new FailedInLedger("cd".repeat(32), 7);
};

test("what was charged for counts, in a ledger that took the settlement and in one that did not, and nothing else does", async (t) => {
  const { net, spending, settle, pass } = served(t, xlm(10));
  assert.equal(await settle(), "Paid");
  assert.equal(spending.left(VAULT), xlm(190));
  net.then = failed;
  assert.ok((await settle(2)) instanceof PutOff);
  assert.equal(spending.left(VAULT), xlm(180));

  // The service's account has run dry, so the network takes none of these and charges for none.
  // Once somebody fills it up, the vault has all of its day left.
  net.then = () => {
    throw new Error("Transaction was not accepted: ERROR txInsufficientBalance");
  };
  pass(DAY);
  for (let n = 0; n < 100; n++) assert.match(String(await settle(3)), /txInsufficientBalance/);
  assert.equal(spending.left(VAULT), xlm(200));
});

test("a payment that is put off is not asked about until its time, and any other is", async (t) => {
  const { net, settle, pass } = served(t, xlm(60));
  const first = await settle();
  assert.ok(first instanceof PutOff && first.by === "price");
  pass(MINUTE - 1);
  assert.equal(await settle(), first, "the same words, and nobody was asked");
  assert.equal(net.asked, 1);
  // The owner has cancelled the invoice, and the pass has got to the payment behind it.
  net.price = xlm(1);
  assert.equal(await settle(2), "Paid");

  net.price = xlm(60);
  await settle(3);
  net.price = xlm(1);
  pass(-HOUR); // the clock is put right
  assert.equal(await settle(3), "Paid");
  assert.equal(net.asked, 4);
});

test("the reason names the limit that has to be raised", async (t) => {
  const { net, spending, settle } = served(t, xlm(60));
  spending.add(VAULT, xlm(170));
  const reason = async (payment: number) => {
    const error = await settle(payment);
    assert.ok(error instanceof PutOff);
    return [error.by, /WAYBILL_MAX_\w+/.exec(error.message)?.[0]];
  };
  // More than one settlement may cost, whatever is left of the day.
  assert.deepEqual(await reason(1), ["price", "WAYBILL_MAX_SETTLE_FEE"]);
  net.price = xlm(40);
  assert.deepEqual(await reason(2), ["day", "WAYBILL_MAX_DAILY_FEES"]);
  net.price = xlm(30);
  assert.equal(await settle(3), "Paid", "what is left of the day can be used up");
});

// Found on 2026-12-24 (SRV-07): the limits hold for each vault, and nothing
// counts the vaults together. Forty of a stranger's, whose token asked 49 XLM a
// settlement, could spend what the account held in a day, and then no merchant
// was settled.
test("an invoice in a token the service does not know has lower limits, and what it costs does not come out of the others'", async (t) => {
  const { net, vault, spending, others, settle } = served(t, xlm(49), [1, 3, 4, 5]);
  const first = await settle(1);
  assert.ok(first instanceof PutOff && first.by === "price");
  assert.match(first.message, /asks about 49 XLM in fees to settle it, and this service pays at most 1 for one settlement in a token it does not know \(WAYBILL_MAX_SETTLE_FEE_OTHER\)\. Nothing was signed/);
  assert.deepEqual([others.left(VAULT), spending.left(VAULT)], [xlm(5), xlm(200)]);

  // The same price is paid for an invoice in XLM of the very same vault.
  assert.equal(await settle(2), "Paid");
  assert.deepEqual([others.left(VAULT), spending.left(VAULT)], [xlm(5), xlm(151)]);

  net.price = xlm(0.9);
  // The token is taken from the invoice as it was read last, as a pass does right before, or asked for.
  await vault.invoice(3n);
  assert.equal(await settle(3), "Paid");
  await vault.invoice(2n);
  assert.equal(await settle(4), "Paid");
  others.add(VAULT, xlm(2.4));
  const last = await settle(5);
  assert.ok(last instanceof PutOff && last.by === "day");
  assert.match(last.message, /less than that is left of the 5 XLM it pays for one vault in a day, for invoices in a token it does not know \(WAYBILL_MAX_DAILY_FEES_OTHER\)/);
  assert.equal(spending.left(VAULT), xlm(151));
});

// Found on 2026-12-24 (SRV-08): a settlement offered the least there is, like
// everybody else, and is left out with them when a ledger has no room.
test("a settlement offers a hundredth of an XLM for its place in a ledger", async (t) => {
  const { net, settle } = served(t, xlm(1));
  await settle();
  assert.deepEqual(net.bids, ["100000"]);
});

test("a price that is too high in between does not start the count of failures over", async (t) => {
  const { net, settle, pass } = served(t, xlm(1));
  net.then = failed;
  const says = async () => String(await settle());
  assert.match(await says(), /failed on the ledger once, .* It is tried again after 15 seconds\./);
  pass(MINUTE);
  net.price = xlm(60);
  assert.match(await says(), /asks about 60 XLM/);
  pass(MINUTE);
  net.price = xlm(1);
  assert.match(await says(), /failed on the ledger 2 times in a row, .* It is tried again after 30 seconds\./);
  for (const [after, words] of [
    [30_000, /3 times in a row, .* tried again after 60 seconds\./],
    [MINUTE, /4 times in a row, .* tried again after 120 seconds\./],
    [2 * MINUTE, /is set aside: .* 5 times in a row, .* tried once an hour\./],
    [HOUR, /is set aside: .* 6 times in a row, .* tried once an hour\./],
  ] as const) {
    pass(after);
    assert.match(await says(), words);
  }
  pass(HOUR);
  net.then = () => {};
  assert.equal(await settle(), "Paid");
});
