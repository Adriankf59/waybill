// The testnet demo wallet: where the picker puts it, what it asks its user about, and what it does not. And how it pays
// by itself, for a page whose visitor has pressed the button for it: one invoice once, whatever else is on its way to it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { Account, Address, Asset, BASE_FEE, Contract, Keypair, nativeToScVal, Networks, Operation, rpc, scValToNative, SorobanDataBuilder, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

import { smallestPart } from "../../packages/reconciler/src/decide.ts";
import { follow } from "../../packages/reconciler/src/reconcile.ts";
import { MemoryVault, someone } from "../../packages/reconciler/test/ledger.ts";
import { comparePositions, ContractError, depositAddress, isFeeBump, MAX_PLAIN_FEE, parseEventId, type Invoice, type Receipt, type Signable, type Signer, type Source } from "../../packages/sdk/src/index.ts";
import { chain, XLM } from "../lib/config.ts";
import { toView, type InvoiceView } from "../lib/data.ts";
import { OwnWords, STRINGS } from "../lib/strings.ts";
import { connectWallet, DEMO_ID, Declined, filledDemoWallet, payInvoice, payShown, pickerOptions, transferIn, Unconfirmed, type Wallet } from "../lib/wallet.ts";

const keypair = Keypair.random();
// The wallet keeps its key in the browser; with one there it asks no faucet.
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => keypair.secret(), setItem: () => undefined } });

const payment = () =>
  new TransactionBuilder(new Account(keypair.publicKey(), "1"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" }))
    .setTimeout(0)
    .build();

test("the picker lists the demo wallet first, and the wallets found a moment later go below it", () => {
  const demo = { name: "Testnet demo wallet", sub: "A throwaway key" };
  const first = { id: DEMO_ID, name: "Testnet demo wallet", badge: "T", sub: "A throwaway key" };
  // Before the kit has looked, or when it cannot be loaded, the demo wallet is all there is.
  assert.deepEqual(pickerOptions([], demo), [first]);
  // What it finds is added after that line, in its own order. The line itself stays where it was, under the visitor's cursor.
  assert.deepEqual(pickerOptions([{ id: "albedo", name: "Albedo" }, { id: "xbull", name: "xBull" }], demo), [
    first,
    { id: "albedo", name: "Albedo", badge: "A", sub: "" },
    { id: "xbull", name: "xBull", badge: "X", sub: "" },
  ]);
  // The dialog draws that list and no order of its own.
  const dialog = readFileSync("web/components/wallet-dialog.tsx", "utf8");
  assert.match(dialog, /\{pickerOptions\(found, \{ name: t\("wallet\.demo"\), sub: t\("wallet\.demoSub"\) \}\)\.map\(\(option\) => \(/);
  assert.doesNotMatch(dialog, /found\.map|\.\.\.found/);
  // And it is held by its top edge: centred, it would slide up as the list grows and put another wallet under the cursor.
  assert.match(dialog, /<Dialog .*labelledBy="wallet-title" className="picker">/);
  assert.match(readFileSync("web/styles/app.css", "utf8"), /\n\.picker \{\s*--top: [^;]+;\s*margin-top: var\(--top\);\s*max-height: calc\(100% - var\(--top\) - 16px\);\s*\}/);
});

test("a payment is asked about once, also when a fee bump pays for it", async () => {
  const asked: string[] = [];
  const wallet = await connectWallet({ id: DEMO_ID, name: "Demo" }, "customer", async (tx) => {
    asked.push(tx.operations[0]?.type ?? "");
    return true;
  });
  const inner = await wallet.signTransaction(payment(), Networks.TESTNET);
  const bump = await wallet.signTransaction(TransactionBuilder.buildFeeBumpTransaction(keypair, "200", inner, Networks.TESTNET), Networks.TESTNET);
  assert.deepEqual(asked, ["payment"]);
  assert.deepEqual([bump.innerTransaction.signatures.length, bump.signatures.length], [1, 1]);
});

test("a payment the user declines is not signed", async () => {
  const wallet = await connectWallet({ id: DEMO_ID, name: "Demo" }, "customer", async () => false);
  const tx = payment();
  await assert.rejects(wallet.signTransaction(tx, Networks.TESTNET), Declined);
  assert.equal(tx.signatures.length, 0);
});

// --- paying by itself ----------------------------------------------------------------------

const PRICE = 100_000_000n;
const VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";
const DEMO_KEY = "waybill:demo-wallet:customer";

/** What this browser keeps during one test: the demo wallet's key, which wallet a tab chose, and the payment that was signed last. */
function browser(t: TestContext, key: string | null) {
  const kept = { localStorage: new Map<string, string>(), sessionStorage: new Map<string, string>() };
  if (key !== null) kept.localStorage.set(DEMO_KEY, key);
  for (const name of ["localStorage", "sessionStorage"] as const) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    const map = kept[name];
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: {
        getItem: (at: string) => map.get(at) ?? null,
        setItem: (at: string, value: string) => void map.set(at, value),
        removeItem: (at: string) => void map.delete(at),
      },
    });
    t.after(() => (before === undefined ? Reflect.deleteProperty(globalThis, name) : Object.defineProperty(globalThis, name, before)));
  }
  return kept;
}

test("the demo wallet that pays by itself is filled by friendbot when it has to be, and only then", async (t) => {
  const kept = browser(t, null);
  const funded: string[] = [];
  const faucet = t.mock.method(chain, "fund", async (account: string) => void funded.push(account));
  let holds = 0n;
  const asked: string[] = [];
  const balance = t.mock.method(chain, "read", async (contract: string, method: string) => {
    asked.push(`${contract === XLM ? "XLM" : contract} ${method}`);
    return nativeToScVal(holds, { type: "i128" });
  });
  const open = () => filledDemoWallet("Demo", PRICE, async () => true);

  // A browser with no demo wallet: one is made, filled and kept, once.
  const first = await open();
  const own = Keypair.fromSecret(kept.localStorage.get(DEMO_KEY) ?? "").publicKey();
  assert.deepEqual([first.filled, funded, first.wallet.publicKey(), asked], [true, [own], own, []]);

  // The next time it is the same wallet. It pays from what it has, as long as that covers the amount and what an account must keep.
  holds = PRICE + 15_000_000n;
  const again = await open();
  assert.deepEqual([again.filled, again.wallet.publicKey(), funded.length, asked], [false, own, 1, ["XLM balance"]]);
  // One unit short, friendbot fills it up.
  holds -= 1n;
  assert.deepEqual([(await open()).filled, funded.length], [true, 2]);
  // Gone from the ledger, as after a reset of testnet: the same.
  balance.mock.mockImplementation(async () => {
    throw new ContractError(6, "account is missing");
  });
  assert.deepEqual([(await open()).filled, funded.length], [true, 3]);
  // Not read at all: that says nothing of what is there, so friendbot is not asked and the reason is the network's own.
  balance.mock.mockImplementation(async () => {
    throw new Error("fetch failed");
  });
  await assert.rejects(open(), /fetch failed/);
  assert.equal(funded.length, 3);
  // With friendbot down there is no wallet to pay from, and the reason is friendbot's.
  balance.mock.mockImplementation(async () => nativeToScVal(0n, { type: "i128" }));
  faucet.mock.mockImplementation(async () => {
    throw new Error("Friendbot refused GAAA: HTTP 503");
  });
  await assert.rejects(open(), /Friendbot refused/);
});

const LATEST = 6_410_000;
const PAYOUT = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
/** The hash of a transaction somebody else made. */
const OTHER = "0d".repeat(32);

/** An invoice as the vault's `get_invoice` answers it: a struct travels as a map sorted by name, and a status as its name. */
const invoiceScVal = ({ asset, amount, expiresAt, metaHash, paidOut, received, refunded, status }: Invoice): xdr.ScVal =>
  nativeToScVal(
    { amount, asset, expires_at: expiresAt, meta_hash: metaHash, paid_out: paidOut, received, refunded, status: [status] },
    {
      type: {
        amount: ["symbol", "i128"],
        asset: ["symbol", "address"],
        expires_at: ["symbol", "u64"],
        meta_hash: ["symbol", "bytes"],
        paid_out: ["symbol", "i128"],
        received: ["symbol", "i128"],
        refunded: ["symbol", "i128"],
        status: ["symbol", "symbol"],
      },
    },
  );

/**
 * Testnet as far as a payment needs it: an account with its sequence number, the transfers in its ledgers, and a vault that
 * counts a transfer when it is told to and not before. A transaction is built with the account's number, then signed, then
 * sent; one whose number was used meanwhile is refused, as the network does it.
 */
function testnet(t: TestContext) {
  const id = 7n;
  const address = depositAddress(VAULT, id);
  const net = {
    address,
    note: `waybill:sent:${address}`,
    invoice: { asset: XLM, amount: PRICE, received: 0n, refunded: 0n, paidOut: 0n, expiresAt: 0n, metaHash: Buffer.alloc(32), status: "Open" } as Invoice | null,
    sequence: 100,
    /** Every transfer that was signed and sent, as the chain was asked for it. */
    sent: [] as { asset: string; method: string; args: unknown[] }[],
    /** What was done, in order. */
    done: [] as string[],
    /** What the RPC says of a transaction that was noted. */
    status: "NOT_FOUND",
    /** Called when a transaction has been built, and when it has been signed. */
    built: null as (() => void) | null,
    signed: null as (() => void) | null,
    /** What a look at the ledger's events fails with. */
    broken: null as Error | null,
    /** Has the network ask for a fee bump, as rent for a vault's storage can. */
    bumps: false,
    transfers: [] as { tx: string; to: string; mux: bigint | null; units: bigint; token: string; ledger: number; counted: boolean }[],
    /** A transfer in a ledger. One that is `counted` is in what the vault says it received, and the vault's event says so. */
    transfer(more: { tx: string; to?: string; mux?: bigint | null; units?: bigint; token?: string; ledger?: number; counted?: boolean }) {
      net.transfers.push({ to: VAULT, mux: id, units: PRICE, token: XLM, ledger: LATEST - 1, counted: false, ...more });
    },
  };
  t.mock.method(chain, "readAt", async (contract: string, method: string, asked: xdr.ScVal) => {
    assert.deepEqual([contract, method, scValToNative(asked)], [VAULT, "get_invoice", id]);
    net.done.push("invoice");
    if (net.invoice === null) throw new ContractError(4, "no such invoice", LATEST);
    return { value: invoiceScVal(net.invoice), ledger: LATEST };
  });
  t.mock.method(chain, "invoke", async (source: Source, asset: string, method: string, ...args: xdr.ScVal[]): Promise<Receipt> => {
    const signer = source as Signer;
    net.done.push("built");
    const number = net.sequence;
    const tx = new TransactionBuilder(new Account(keypair.publicKey(), String(number)), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.payment({ destination: PAYOUT, asset: Asset.native(), amount: "1" }))
      .setTimeout(0)
      .build();
    net.built?.();
    const signed = await signer.signTransaction(tx, Networks.TESTNET);
    const carried = net.bumps ? await signer.signTransaction(TransactionBuilder.buildFeeBumpTransaction(keypair, "200", signed, Networks.TESTNET), Networks.TESTNET) : signed;
    const hash = Buffer.from(carried.hash()).toString("hex");
    net.signed?.();
    if (net.sequence !== number) throw new Error("Transaction was not accepted: ERROR txBadSeq");
    net.sequence += 1;
    const said = args.map((arg) => scValToNative(arg)) as unknown[];
    net.sent.push({ asset, method, args: said });
    net.transfer({ tx: hash, units: said[2] as bigint });
    return { hash, ledger: LATEST, returnValue: undefined };
  });
  const server = {
    pollTransaction: async (hash: string) => (net.done.push(`polled ${hash.slice(0, 6)}`), { status: net.status }),
    getLatestLedger: async () => ({ sequence: LATEST, closeTime: String(Math.floor(Date.now() / 1000)) }),
    getHealth: async () => ({ oldestLedger: LATEST - 120_960, latestLedger: LATEST }),
    getEvents: async ({ filters, startLedger, endLedger }: { filters: { contractIds?: string[]; topics: string[][] }[]; startLedger: number; endLedger: number }) => {
      net.done.push("looked");
      if (net.broken !== null) throw net.broken;
      // It asks for transfers to the vault, from any token, since the filter cannot name an invoice, and for what the vault says of this one.
      assert.deepEqual([filters.length, filters[0]?.contractIds, filters[0]?.topics[0]?.[2]], [2, undefined, new Address(VAULT).toScVal().toXDR("base64")]);
      assert.deepEqual([filters[1]?.contractIds, filters[1]?.topics], [[VAULT], [["*", nativeToScVal(id, { type: "u64" }).toXDR("base64")]]]);
      const said = (ledger: number, index: number, tx: string, contract: string, topic: xdr.ScVal[], value: xdr.ScVal) => ({
        id: `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-${String(index).padStart(10, "0")}`,
        ledger,
        ledgerClosedAt: "2026-12-24T00:00:00Z",
        txHash: tx,
        contractId: { contractId: () => contract },
        topic,
        value,
      });
      const events = net.transfers
        .filter((one) => one.to === VAULT)
        .flatMap((one, index) => {
          const value = one.mux === null ? nativeToScVal(one.units, { type: "i128" }) : nativeToScVal({ amount: one.units, to_muxed_id: one.mux }, { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } });
          const moved = said(one.ledger, index, one.tx, one.token, [nativeToScVal("transfer", { type: "symbol" }), new Address(PAYOUT).toScVal(), new Address(one.to).toScVal(), nativeToScVal("native")], value);
          if (!one.counted) return [moved];
          const reported = { amount: one.units, event: index, held: one.units, toid: BigInt(one.ledger) << 32n };
          const settled = nativeToScVal(reported, { type: { amount: ["symbol", "i128"], event: ["symbol", "u32"], held: ["symbol", "i128"], toid: ["symbol", "u64"] } });
          return [moved, said(one.ledger + 1, index, "5e".repeat(32), VAULT, [nativeToScVal("invoice_settled", { type: "symbol" }), nativeToScVal(id, { type: "u64" })], settled)];
        })
        .filter((one) => one.ledger >= startLedger && one.ledger < endLedger)
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      return { events, latestLedger: LATEST, cursor: "" };
    },
  };
  for (const [name, answer] of Object.entries(server)) t.mock.method(chain.server, name as "getHealth", answer as unknown as typeof chain.server.getHealth);
  return net;
}

test("paying by itself is one plain transfer of what the invoice still owes, and never a second one", async (t) => {
  const kept = browser(t, keypair.secret());
  const net = testnet(t);
  const wallet = await connectWallet({ id: DEMO_ID, name: "Demo" }, "customer", async () => true);
  const pay = () => payInvoice(wallet, VAULT, 7n);

  // An open invoice: the whole amount, to its own deposit address, in its own asset. What was signed is noted under that address.
  const first = await pay();
  assert.deepEqual(net.sent, [{ asset: XLM, method: "transfer", args: [wallet.publicKey(), net.address, PRICE] }]);
  assert.deepEqual(first, { tx: kept.localStorage.get(net.note), fresh: true });
  // The ledger was asked for a payment that is there already once the transaction had its sequence number, and before it was signed.
  assert.deepEqual(net.done, ["invoice", "built", "looked"]);

  // The page is reloaded before the vault was told: the invoice still asks for all of it. The payment of a moment ago is found, and no other is made.
  net.status = "SUCCESS";
  net.done.length = 0;
  assert.deepEqual(await pay(), { tx: first.tx, fresh: false });
  assert.deepEqual([net.sent.length, net.done], [1, [`polled ${first.tx?.slice(0, 6)}`]]);
  // One that did not get into a ledger is no payment, and then this one is made.
  for (const other of ["NOT_FOUND", "FAILED"]) {
    net.status = other;
    net.transfers.length = 0;
    const before: number = net.sent.length;
    assert.deepEqual([(await pay()).fresh, net.sent.length], [true, before + 1], other);
  }

  // Paid in part, it asks for the rest. Paid, by whoever it was, it asks for nothing.
  kept.localStorage.delete(net.note);
  net.transfers.length = 0;
  net.transfer({ tx: OTHER, units: 40_000_000n, counted: true });
  const open = net.invoice as Invoice;
  net.invoice = { ...open, status: "Partial", received: 40_000_000n };
  assert.equal((await pay()).fresh, true);
  assert.equal(net.sent.at(-1)?.args[2], 60_000_000n);
  kept.localStorage.delete(net.note);
  const count = net.sent.length;
  net.invoice = { ...open, status: "Paid", received: PRICE, paidOut: PRICE };
  assert.deepEqual(await pay(), { tx: null, fresh: false });
  // A closed invoice, or one the vault does not have, is not paid, and the reason says which.
  net.invoice = { ...open, expiresAt: 1n };
  await assert.rejects(pay(), /This invoice is expired/);
  net.invoice = { ...open, status: "Cancelled" };
  await assert.rejects(pay(), /This invoice is cancelled/);
  net.invoice = null;
  await assert.rejects(pay(), /no such invoice/);

  // Stopped before the wallet has signed: the answer is no, nothing is sent, and nothing is noted as if it had been.
  net.invoice = open;
  net.transfers.length = 0;
  const stopped = await connectWallet({ id: DEMO_ID, name: "Demo" }, "customer", async () => false);
  await assert.rejects(payInvoice(stopped, VAULT, 7n), Declined);
  assert.deepEqual([net.sent.length, kept.localStorage.has(net.note)], [count, false]);
});

test("a payment the vault has not counted yet is found on the ledger, whoever made it and from wherever, and the invoice is not paid again", async (t) => {
  const kept = browser(t, keypair.secret());
  const net = testnet(t);
  let asked = 0;
  const wallet = await connectWallet({ id: DEMO_ID, name: "Demo" }, "customer", async () => ((asked += 1), true));
  const pay = () => payInvoice(wallet, VAULT, 7n);
  const nothingSigned = (what: string) => assert.deepEqual([net.sent.length, asked, kept.localStorage.has(net.note)], [0, 0, false], what);

  // By hand before a reload, or from somebody else's wallet: nothing here noted it, and the vault's invoice still asks for all of it.
  // An order of the demo shop can be paid for an hour, so one from an hour ago, at five seconds a ledger, has to be seen as well.
  for (const ledger of [LATEST, LATEST - 3600 / 5]) {
    net.transfers.length = 0;
    net.transfer({ tx: OTHER, ledger });
    assert.deepEqual(await pay(), { tx: OTHER, fresh: false });
    nothingSigned(`the payment was there, in ledger ${ledger}`);
  }
  assert.match(readFileSync("packages/shop/src/shop.ts", "utf8"), /\nconst VALID_FOR_SECONDS = 3600;/);
  // What does not pay this invoice is not taken for it: another invoice's payment, one with no number, or another token's.
  net.transfers.length = 0;
  net.transfer({ tx: OTHER, mux: 8n });
  net.transfer({ tx: OTHER, mux: null });
  net.transfer({ tx: OTHER, token: VAULT });
  assert.equal((await pay()).fresh, true);
  assert.deepEqual([net.sent.map(({ args }) => args[2]), asked], [[PRICE], 1]);

  // A second tab has a session of its own and the same browser. The first one's payment is still on its way into a ledger: it is waited for.
  net.status = "SUCCESS";
  kept.sessionStorage.clear();
  assert.deepEqual(await pay(), { tx: kept.localStorage.get(net.note), fresh: false });
  // A private window keeps no note at all. The ledger is asked then too.
  kept.localStorage.delete(net.note);
  assert.equal((await pay()).fresh, false);
  assert.deepEqual([net.sent.length, asked], [1, 1]);

  // A part of it came from elsewhere and is not counted yet: the rest is paid, and not the whole.
  net.transfers.length = 0;
  net.transfer({ tx: OTHER, units: 30_000_000n });
  assert.equal((await pay()).fresh, true);
  assert.equal(net.sent.at(-1)?.args[2], 70_000_000n);
  // With a part counted and another on its way: neither is asked for again.
  kept.localStorage.delete(net.note);
  net.transfers.length = 0;
  net.transfer({ tx: OTHER, units: 30_000_000n, counted: true });
  net.transfer({ tx: OTHER, units: 20_000_000n });
  net.invoice = { ...(net.invoice as Invoice), status: "Partial", received: 30_000_000n };
  assert.equal((await pay()).fresh, true);
  assert.equal(net.sent.at(-1)?.args[2], 50_000_000n);
});

test("two payments from one wallet at the same moment: the ledger takes one of them, and whoever is refused finds it at the next press", async (t) => {
  const kept = browser(t, keypair.secret());
  const net = testnet(t);
  const wallet = await connectWallet({ id: DEMO_ID, name: "Demo" }, "customer", async () => true);
  const pay = () => payInvoice(wallet, VAULT, 7n);
  /** The other tab's payment gets into a ledger. */
  const elsewhere = () => {
    net.sequence += 1;
    net.transfer({ tx: OTHER });
  };
  // Between the moment this one got its number and the moment it is signed: the look finds it, and nothing is sent.
  net.built = elsewhere;
  assert.deepEqual([await pay(), net.sent.length], [{ tx: OTHER, fresh: false }, 0]);
  // After the look: too late to be seen, but it used the number this one carries, and the ledger refuses this one.
  net.built = null;
  net.transfers.length = 0;
  net.signed = elsewhere;
  await assert.rejects(pay(), /txBadSeq/);
  net.signed = null;
  assert.deepEqual([net.sent.length, net.transfers.length], [0, 1], "one payment is on the ledger");
  // This one's own was noted as it was signed, and is not found. The other's is.
  assert.ok(kept.localStorage.has(net.note));
  assert.deepEqual([await pay(), net.sent.length], [{ tx: OTHER, fresh: false }, 0]);
});

test("a ledger that does not answer the question gets no payment, and a fee bump is not asked about twice", async (t) => {
  const kept = browser(t, keypair.secret());
  const net = testnet(t);
  let asked = 0;
  const wallet = await connectWallet({ id: DEMO_ID, name: "Demo" }, "customer", async () => ((asked += 1), true));
  // Not read, it says nothing of what is there. The reason is the network's own, and nothing was signed.
  net.broken = new Error("fetch failed");
  await assert.rejects(payInvoice(wallet, VAULT, 7n), /fetch failed/);
  assert.deepEqual([net.sent.length, asked, kept.localStorage.has(net.note)], [0, 0, false]);
  // The payment inside a fee bump has been looked for a moment before. What is noted is the bump: that is the transaction the ledger knows.
  net.broken = null;
  net.bumps = true;
  net.done.length = 0;
  const paid = await payInvoice(wallet, VAULT, 7n);
  assert.deepEqual([net.done.filter((one) => one === "looked").length, asked, paid], [1, 1, { tx: kept.localStorage.get(net.note), fresh: true }]);
});

// --- with a reconciler that counts ----------------------------------------------------------

/** Someone who is not the customer. An order's address can be worked out by anybody, also before the order is there. */
const STRANGER = someone(9);
const MADE_UP = "CCAT62BEIRIVMCPVL6LYRJNBXHAMD2A37VO7PZ2DKLEEP7LSCW33CVV4";

/**
 * Testnet with a vault on it and a reconciler that does its real work: what the browser sends gets into a ledger, and `count`
 * runs a pass over the vault as the service does. `behind` is how many ledgers the node that answers has yet to see, and every
 * second the browser waits takes one off, unless it is `stuck`.
 */
function counting(t: TestContext) {
  browser(t, keypair.secret());
  const key = Keypair.random();
  const m = new MemoryVault(key.publicKey());
  const node = m.vault();
  const net = {
    m,
    count: follow(node, key),
    sent: [] as bigint[],
    /** Called when a transaction has been built, before the wallet is asked to sign it. */
    built: null as (() => Promise<unknown>) | null,
    behind: 0,
    stuck: false,
    waited: 0,
  };
  /** What a node says that is so many ledgers behind. */
  const from = <T>(behind: number, ask: () => Promise<T>): Promise<T> => {
    m.behind = () => behind;
    return ask().finally(() => (m.behind = () => 0));
  };
  t.mock.method(chain, "readAt", async (_contract: string, _method: string, asked: xdr.ScVal) => {
    const invoice = await node.invoice(scValToNative(asked) as bigint);
    if (invoice === null) throw new ContractError(4, "no such invoice", m.ledger);
    return { value: invoiceScVal(invoice), ledger: m.ledger };
  });
  t.mock.method(chain, "invoke", async (source: Source, asset: string, method: string, ...args: xdr.ScVal[]): Promise<Receipt> => {
    const [payer, to, units] = args.map((arg) => scValToNative(arg)) as [string, string, bigint];
    const id = [...m.invoices.keys()].find((one) => depositAddress(m.id, one) === to);
    assert.ok(id !== undefined && asset === m.invoices.get(id)?.asset && method === "transfer");
    await net.built?.();
    await (source as Signer).signTransaction(payment(), Networks.TESTNET);
    net.sent.push(units);
    m.pay(payer, id, units);
    return { hash: m.ledger.toString(16).padStart(64, "0"), ledger: m.ledger, returnValue: undefined };
  });
  interface Filter {
    contractIds?: string[];
    topics?: string[][];
  }
  interface Page {
    events: { id: string; topic: xdr.ScVal[] }[];
    latestLedger: number;
    cursor: string;
  }
  const { getHealth, getEvents } = node.chain.server as unknown as { getHealth(): Promise<object>; getEvents(ask: object): Promise<Page> };
  /** The RPC compares topics one by one, as text. */
  const matches = ({ topics }: Filter, topic: xdr.ScVal[]) =>
    topics === undefined || topics.some((wanted) => wanted.every((one, at) => one === "*" || one === "**" || one === topic[at]?.toXDR("base64")));
  const server = {
    getLatestLedger: async () => ({ sequence: m.ledger - net.behind, closeTime: String(m.now) }),
    getHealth: () => from(net.behind, getHealth),
    getEvents: async (ask: { filters: Filter[] }) => {
      const pages = await from(net.behind, () => Promise.all(ask.filters.map((filter) => getEvents({ ...ask, filters: [filter] }))));
      const events = pages.flatMap((page, at) => page.events.filter(({ topic }) => matches(ask.filters[at] as Filter, topic)));
      events.sort((a, b) => comparePositions(parseEventId(a.id), parseEventId(b.id)));
      return { events, latestLedger: pages[0]?.latestLedger, cursor: "end" };
    },
  };
  for (const [name, answer] of Object.entries(server)) t.mock.method(chain.server, name as "getHealth", answer as unknown as typeof chain.server.getHealth);
  t.mock.method(globalThis, "setTimeout", ((go: () => void) => {
    net.waited += 1;
    if (!net.stuck) net.behind = Math.max(0, net.behind - 1);
    go();
  }) as unknown as typeof setTimeout);
  return net;
}

const demo = (yes = true) => connectWallet({ id: DEMO_ID, name: "Demo" }, "customer", async () => yes);

// Found on 2026-12-24 by a security audit. Every transfer to the address was left out of the payment, and the reconciler
// passes over some: one unit from a stranger, sent to the numbers the next orders would get, kept each of them unpaid for good.
test("what a stranger sent to an invoice's address is left out of a payment only when the reconciler counts it, so the invoice ends up paid", async (t) => {
  const least = smallestPart({ amount: PRICE } as Invoice);
  const trifle = least - 1n;
  const most = (PRICE * 995n) / 1000n;
  const cases: { what: string; before?: (m: MemoryVault) => void; after?: (m: MemoryVault) => void; counted?: boolean; pays: bigint }[] = [
    { what: "one unit", after: (m) => m.pay(STRANGER, 1n, 1n), pays: PRICE },
    { what: "one unit, before the invoice was opened", before: (m) => m.pay(STRANGER, 1n, 1n), pays: PRICE },
    { what: "the whole price, before the invoice was opened", before: (m) => m.pay(STRANGER, 1n, PRICE), pays: PRICE },
    { what: "one unit, as often as a transaction holds", after: (m) => m.pay(STRANGER, 1n, 1n, { times: 66 }), pays: PRICE },
    { what: "one unit less than counts as a part", after: (m) => m.pay(STRANGER, 1n, trifle), pays: PRICE },
    { what: "the whole price, in a token anybody can make up", after: (m) => m.pay(STRANGER, 1n, PRICE, { token: MADE_UP }), pays: PRICE },
    // These the reconciler does count, or passes over by the order they came in.
    { what: "the least that counts as a part", after: (m) => m.pay(STRANGER, 1n, least), pays: PRICE - least },
    { what: "a trifle, and then nearly all of it", after: (m) => (m.pay(STRANGER, 1n, trifle), m.pay(STRANGER, 1n, most)), pays: PRICE - most },
    { what: "the same, and the vault has counted it", after: (m) => (m.pay(STRANGER, 1n, trifle), m.pay(STRANGER, 1n, most)), counted: true, pays: PRICE - most },
  ];
  for (const { what, before, after, counted, pays } of cases) {
    await t.test(what, async (t) => {
      const net = counting(t);
      before?.(net.m);
      const id = net.m.open(PRICE);
      after?.(net.m);
      if (counted) await net.count();
      assert.equal((await payInvoice(await demo(), net.m.id, id)).fresh, true);
      assert.deepEqual(net.sent, [pays]);
      // The reconciler goes over the same ledger by its own rules, and that makes it the price: no unit less, and none too many.
      await net.count();
      const invoice = net.m.invoices.get(id);
      assert.deepEqual([invoice?.status, invoice?.received], ["Paid", PRICE]);
    });
  }
});

test("a part that was counted long ago, or just now, or that the owner sent back, is reckoned with once", async (t) => {
  const net = counting(t);
  // An invoice from this morning, 40 of 100 paid and counted then, and the rest on its way from somebody else. The ledgers that are read hold only the rest.
  const id = net.m.open(PRICE);
  net.m.pay(STRANGER, id, 40_000_000n);
  await net.count();
  net.m.wait(2_100);
  net.m.pay(STRANGER, id, 60_000_000n);
  const there = net.m.ledger.toString(16).padStart(64, "0");
  assert.deepEqual([await payInvoice(await demo(), net.m.id, id), net.sent], [{ tx: there, fresh: false }, []]);
  // What the owner sent back while the invoice was open is still in what the vault received, and is due again.
  const second = net.m.open(PRICE);
  net.m.pay(STRANGER, second, 30_000_000n);
  await net.count();
  net.m.refund(second, STRANGER);
  assert.equal((await payInvoice(await demo(), net.m.id, second)).fresh, true);
  assert.deepEqual(net.sent, [PRICE]);
  // Counted between the reading of the invoice and the look at the ledger: not in the one, and not to be counted next either.
  const third = net.m.open(PRICE);
  net.m.pay(STRANGER, third, 30_000_000n);
  net.built = net.count;
  assert.equal((await payInvoice(await demo(), net.m.id, third)).fresh, true);
  assert.deepEqual(net.sent, [PRICE, 70_000_000n]);
  // The little that is left counts too, however little it is, once what came before it is counted.
  const fourth = net.m.open(PRICE);
  net.m.pay(STRANGER, fourth, 99_500_000n);
  net.m.pay(STRANGER, fourth, 500_000n);
  net.built = null;
  assert.equal((await payInvoice(await demo(), net.m.id, fourth)).fresh, false);
  assert.equal(net.sent.length, 2);
  await net.count();
  for (const one of [id, second, third, fourth]) assert.equal(net.m.invoices.get(one)?.status, "Paid", `invoice ${one}`);
  for (const one of [id, third, fourth]) assert.equal(net.m.invoices.get(one)?.received, PRICE, `invoice ${one}`);
});

test("a node that has not got as far as the invoice is asked again, and nothing is signed on its word", async (t) => {
  const net = counting(t);
  // It does not show where the invoice was opened: the price a stranger sent before that would pass for a payment of it.
  net.m.pay(STRANGER, 1n, PRICE);
  const id = net.m.open(PRICE);
  net.behind = 1;
  assert.equal((await payInvoice(await demo(), net.m.id, id)).fresh, true);
  assert.deepEqual([net.sent, net.waited], [[PRICE], 1]);
  // Nor that a part is counted: it would be left out a second time.
  const second = net.m.open(PRICE);
  net.m.pay(STRANGER, second, 30_000_000n);
  await net.count();
  net.behind = 2;
  assert.equal((await payInvoice(await demo(), net.m.id, second)).fresh, true);
  assert.deepEqual([net.sent, net.waited], [[PRICE, 70_000_000n], 3]);
  await net.count();
  assert.deepEqual([id, second].map((one) => net.m.invoices.get(one)?.received), [PRICE, PRICE]);
  // One that stays behind gets no signature, and the reason is said.
  const third = net.m.open(PRICE);
  net.behind = 1;
  net.stuck = true;
  await assert.rejects(payInvoice(await demo(), net.m.id, third), /does not show its newest ledgers yet/);
  assert.equal(net.sent.length, 2);
});

test("an invoice that has expired by the ledger's clock is not paid, whatever this device's clock says", async (t) => {
  const net = counting(t);
  // The ledger here is weeks ahead of this device. A payment that arrives after the expiry is not counted, and only the owner can send it back.
  const id = net.m.open(PRICE, 60);
  assert.equal(toView(net.m.id, id, net.m.invoices.get(id) as Invoice, null).status, "awaiting");
  net.m.wait(20);
  await assert.rejects(payInvoice(await demo(), net.m.id, id), /This invoice is expired/);
  assert.deepEqual(net.sent, []);
});

// --- by hand --------------------------------------------------------------------------------

// Found on 2026-12-24 by the same audit. The pay page read the invoice again before it paid, and the vault does not know of a
// payment until it is reported: paid, reloaded and pressed again, the page had the wallet sign for the whole amount a second time.
test("by hand, an invoice that was paid before a reload is not paid again, and the page gets the payment that is there", async (t) => {
  const net = counting(t);
  const id = net.m.open(PRICE);
  // One unit from a stranger is not a payment here either.
  net.m.pay(STRANGER, id, 1n);
  let signed = 0;
  /** What the page shows, and what its button does with that. A page that was just loaded has not looked at the ledger. */
  const shown = (seen = 0n) => toView(net.m.id, id, net.m.invoices.get(id) as Invoice, null, Date.now(), seen);
  const press = async (page: InvoiceView, seen = 0n, yes = true) => payShown(await demo(yes), net.m.id, id, page, seen, () => void (signed += 1));

  await assert.rejects(press(shown(), 0n, false), Declined);
  assert.deepEqual([net.sent, signed], [[], 0]);
  const first = await press(shown());
  assert.deepEqual([first.paid && first.fresh, net.sent, signed], [true, [PRICE], 1]);

  // Loaded again before the reconciler has reported it: the vault still asks for all of it, and the button is there.
  const again = shown();
  assert.deepEqual([again.status, again.due, again.coming], ["awaiting", PRICE, 0n]);
  assert.deepEqual(await press(again), { paid: true, fresh: false, tx: first.paid ? first.tx : null });
  assert.deepEqual([net.sent.length, signed], [1, 1]);

  // Reported meanwhile: a page that shows the state from before gets the new one, and nothing is signed.
  await net.count();
  const late = await press(again);
  assert.deepEqual([late.paid, late.paid ? null : late.invoice?.status, net.sent.length, signed], [false, "Paid", 1, 1]);
});

test("by hand, a part that is on its way is said and left out before the payer decides, and a ledger that is not read gets no payment", async (t) => {
  const net = counting(t);
  const id = net.m.open(PRICE);
  let signed = 0;
  const shown = (seen = 0n) => toView(net.m.id, id, net.m.invoices.get(id) as Invoice, null, Date.now(), seen);
  const press = async (page: InvoiceView, seen = 0n) => payShown(await demo(), net.m.id, id, page, seen, () => void (signed += 1));

  // Somebody else has paid 30 of the 100 the page asks for. The press signs nothing: it brings what the page says next.
  net.m.pay(STRANGER, id, 30_000_000n);
  const came = await press(shown());
  assert.deepEqual([came.paid, came.paid ? null : came.seen, net.sent, signed], [false, 30_000_000n, [], 0]);
  const page = shown(30_000_000n);
  assert.deepEqual([page.status, page.due, page.coming], ["awaiting", 70_000_000n, 30_000_000n]);
  // The payer presses again, for what is left. Counted, the two make the price.
  assert.equal((await press(page, 30_000_000n)).paid, true);
  assert.deepEqual([net.sent, signed], [[70_000_000n], 1]);
  await net.count();
  assert.deepEqual([net.m.invoices.get(id)?.status, net.m.invoices.get(id)?.received], ["Paid", PRICE]);

  // What was on its way is in the vault's own count a moment later, and is not taken off twice.
  const second = net.m.open(PRICE);
  net.m.pay(STRANGER, second, 30_000_000n);
  await net.count();
  const counted = toView(net.m.id, second, net.m.invoices.get(second) as Invoice, null, Date.now(), 30_000_000n);
  assert.deepEqual([counted.status, counted.due, counted.coming], ["partial", 70_000_000n, 0n]);

  // A ledger that does not answer says nothing of what is there, and an invoice that asks for another token is another invoice.
  const third = net.m.open(PRICE);
  const asked = toView(net.m.id, third, net.m.invoices.get(third) as Invoice, null);
  const pay = async (view: InvoiceView) => payShown(await demo(), net.m.id, third, view, 0n, () => void (signed += 1));
  assert.equal((await pay({ ...asked, asset: MADE_UP })).paid, false);
  t.mock.method(chain.server, "getLatestLedger", async () => {
    throw new Error("fetch failed");
  });
  await assert.rejects(pay(asked), /fetch failed/);
  assert.deepEqual([net.sent.length, signed], [1, 1]);
});

test("the pay page and the demo shop's own button pay by that one way", () => {
  const page = readFileSync("web/components/pay.tsx", "utf8");
  assert.match(page, /const came = await payShown\(wallet, vaultId, invoiceId, current, seen, \(\) => setPhase\("sending"\)\);\s+if \(!came\.paid\) \{[^}]*setSeen\(came\.seen\);[^}]*\}\)\);\s+setPhase\("connected"\);\s+return;/);
  assert.match(page, /toView\(vaultId, invoiceId, data\.invoice, linkMeta, Date\.now\(\), seen\)/);
  for (const file of ["web/components/pay.tsx", "web/components/shop.tsx"]) assert.doesNotMatch(readFileSync(file, "utf8"), /chain\.invoke\(|"transfer"/, file);
  // A payment nobody has heard of is not called failed. Nor is it by the next press, when that one comes to nothing before it has found out.
  assert.match(page, /if \(failure instanceof Unconfirmed \|\| phase === "unknown"\) setPhase\("unknown"\);\s+else setPhase\(failure instanceof Declined \? "declined" : "failed"\);\s+setError\(failure instanceof OwnWords \? failure\.key : reason\(failure\)\);/);
});

// --- once the wallet has signed ---------------------------------------------------------------

/**
 * `testnet` again, with the chain's own code to build a payment, send it and wait for it. `take` is what the RPC does with a
 * signed transaction, and `result` what it says came of one. Nobody waits here: a pause is over at once.
 */
function sending(t: TestContext) {
  browser(t, keypair.secret());
  const net = Object.assign(testnet(t), {
    /** The hash of every transaction that went out. */
    out: [] as string[],
    /** What the RPC asks for the transfer. */
    fee: 1000n,
    /** The wallet holds too little: the token refuses the transfer when it is simulated, and nobody is asked to sign. */
    isPoor: false,
    take: (): object => ({ status: "PENDING" }),
    result: (): object => ({ status: "SUCCESS", ledger: LATEST + 1 }),
  });
  (chain.invoke as unknown as { mock: { restore(): void } }).mock.restore();
  const server = {
    getAccount: async (account: string) => new Account(account, String(net.sequence)),
    simulateTransaction: async () => {
      const answer = { id: "1", latestLedger: LATEST, events: [] };
      if (net.isPoor) return rpc.parseRawSimulation({ ...answer, error: "HostError: Error(Contract, #10)\n\nEvent log" });
      const transactionData = new SorobanDataBuilder().setResourceFee(net.fee).build().toXDR("base64");
      return rpc.parseRawSimulation({ ...answer, minResourceFee: net.fee.toString(), transactionData, results: [{ auth: [], xdr: xdr.ScVal.scvVoid().toXDR("base64") }] });
    },
    sendTransaction: async (tx: Signable) => {
      const hash = Buffer.from(tx.hash()).toString("hex");
      net.out.push(hash);
      return { hash, ...net.take() };
    },
    getTransaction: async () => net.result(),
  };
  for (const [name, answer] of Object.entries(server)) t.mock.method(chain.server, name as "getHealth", answer as unknown as typeof chain.server.getHealth);
  t.mock.method(globalThis, "setTimeout", ((go: () => void) => void go()) as unknown as typeof setTimeout);
  return net;
}
const lost = (error: unknown) => (): never => {
  throw error;
};

// Found on 2026-12-26 by the last review. Whatever was no decline read "The transfer wasn't sent", also when the network had taken
// the transaction and one look for its result had failed: whoever believed it and paid from another wallet paid twice.
test("a payment that was signed and sent is called unconfirmed unless the network itself said no, and what goes wrong before that is told as it is", async (t) => {
  const net = sending(t);
  const shown = toView(VAULT, 7n, net.invoice as Invoice, null);
  let signed = 0;
  const press = async (wallet?: Wallet) => payShown(wallet ?? (await demo()), VAULT, 7n, shown, 0n, () => void (signed += 1));
  const plain = (words: RegExp) => (error: unknown) => error instanceof Error && !(error instanceof Unconfirmed) && words.test(error.message);
  const { take: taken, result: found } = net;

  // It is in a ledger, or can get into one in the next minutes. What went wrong is kept; the RPC client throws plain objects too.
  const open: [what: string, take: () => object, result: () => object, cause: RegExp][] = [
    ["nobody could ask what came of it", taken, lost(new Error("timeout of 20000ms exceeded")), /timeout of 20000ms/],
    ["no ledger had it within a minute", taken, () => ({ status: "NOT_FOUND" }), /did not show up in time/],
    ["the connection was lost as it went out", lost({ code: -32000, message: "socket hang up" }), found, /socket hang up/],
  ];
  for (const [what, take, result, cause] of open) {
    Object.assign(net, { take, result });
    await assert.rejects(press(), (error: unknown) => error instanceof Unconfirmed && error.key === "pay.unknown" && cause.test((error.cause as Error).message), what);
  }
  assert.deepEqual([signed, net.out.length], [3, 3]);
  // The run pays the same way, and is told the same.
  await assert.rejects(payInvoice(await demo(), VAULT, 7n), Unconfirmed);

  // The network's own no: it did not take the transaction, it had no room for it, or it failed in a ledger. Nothing was paid.
  const refused: [take: () => object, result: () => object, words: RegExp][] = [
    [() => ({ status: "ERROR" }), found, /^Transaction was not accepted: ERROR/],
    [() => ({ status: "TRY_AGAIN_LATER" }), found, /^Transaction was not accepted: TRY_AGAIN_LATER/],
    [taken, () => ({ status: "FAILED", ledger: LATEST + 1 }), /failed in ledger/],
  ];
  for (const [take, result, words] of refused) {
    Object.assign(net, { take, result });
    await assert.rejects(press(), plain(words), String(words));
  }

  // Before the wallet has signed nothing goes out, whatever goes wrong.
  signed = net.out.length = 0;
  net.broken = new Error("fetch failed");
  await assert.rejects(press(), plain(/fetch failed/));
  net.broken = null;
  await assert.rejects(press(await demo(false)), Declined);
  assert.deepEqual([signed, net.out.length], [0, 0]);
  // A fee that the transaction has no room for goes into a fee bump, which is signed after it. Without that one nothing goes out either.
  net.fee = MAX_PLAIN_FEE;
  Object.assign(net, { take: taken, result: lost(new Error("timeout of 20000ms exceeded")) });
  const whole = await demo();
  const closed: Wallet = { ...whole, signTransaction: async (tx, networkPassphrase) => (isFeeBump(tx) ? lost(new Error("The window was closed"))() : whole.signTransaction(tx, networkPassphrase)) };
  await assert.rejects(press(closed), plain(/The window was closed/));
  assert.deepEqual([signed, net.out.length], [1, 0]);
  await assert.rejects(press(whole), Unconfirmed);
  assert.equal(net.out.length, 1);
});

test("pressed again, a payment that nobody had heard of is found on the ledger, also from a wallet that has nothing left to pay with", async (t) => {
  const net = sending(t);
  const shown = toView(VAULT, 7n, net.invoice as Invoice, null);
  let signed = 0;
  const press = async () => payShown(await demo(), VAULT, 7n, shown, 0n, () => void (signed += 1));
  net.result = lost(new Error("timeout of 20000ms exceeded"));
  await assert.rejects(press(), Unconfirmed);

  // It got into a ledger all the same. Nothing is signed a second time.
  const hash = net.out[0] as string;
  net.transfer({ tx: hash });
  const there = { paid: true, fresh: false, tx: { hash, ledger: LATEST - 1 } };
  assert.deepEqual(await press(), there);
  // Test funds are bought to the unit, so the wallet that has paid holds nothing, and the token refuses another transfer from it.
  net.isPoor = true;
  assert.deepEqual(await press(), there);
  assert.deepEqual(await payInvoice(await demo(), VAULT, 7n), { tx: hash, fresh: false });
  assert.deepEqual([signed, net.out.length], [1, 1]);

  // With no such payment there, or a ledger that is not read, the refusal is what there is to tell.
  net.transfers.length = 0;
  await assert.rejects(press(), ContractError);
  net.broken = new Error("fetch failed");
  await assert.rejects(press(), ContractError);
});

// Found on 2026-12-26 by the same review: these were in English on the Indonesian page as well.
test("what the app says itself of a payment it does not make is a line in both languages, and the error carries its key", async (t) => {
  browser(t, keypair.secret());
  const net = testnet(t);
  const open = net.invoice as Invoice;
  const why = async () => payInvoice(await demo(), VAULT, 7n).then(() => null, (error: unknown) => (error instanceof OwnWords ? error.key : error));
  const cases: [Invoice | null, string][] = [
    [null, "proof.why.no-invoice"],
    [{ ...open, expiresAt: 1n }, "pay.why.expired"],
    [{ ...open, status: "Cancelled" }, "pay.why.cancelled"],
    [{ ...open, status: "Refunded" }, "pay.why.refunded"],
    // The released contract opens no invoice of nothing. One that only looks like it can say that it has one.
    [{ ...open, amount: 0n }, "pay.qrClosed"],
  ];
  for (const [invoice, key] of cases) {
    net.invoice = invoice;
    assert.equal(await why(), key);
  }

  // No sentence is left beside those but one that cannot reach a page: the app is set to testnet.
  const source = readFileSync("web/lib/wallet.ts", "utf8");
  assert.deepEqual([...source.matchAll(/new Error\(["`]([^"`]*)/g)].map(([, words]) => words), ["The demo wallet is for testnet only"]);
  const named = [...source.matchAll(/(?:new OwnWords|super)\("((?:pay|proof)\.[\w.-]+)"/g)].map(([, key]) => key as string);
  const keys = new Set([...cases.map(([, key]) => key), ...named]);
  assert.ok(["pay.unknown", "pay.why.behind", "pay.why.price"].every((key) => keys.has(key)), [...keys].join());
  for (const key of keys) {
    assert.ok((STRINGS.id[key] ?? "") !== "" && STRINGS.id[key] !== STRINGS.en[key], key);
    assert.equal(new OwnWords(key).message, STRINGS.en[key], key);
  }
  assert.deepEqual(Object.keys(STRINGS.en).filter((key) => key.startsWith("pay.why.") && !keys.has(key)), []);
});

// --- what a wallet may do here ---------------------------------------------------------------

// Found on 2026-12-24 by the same audit. The kit was started without a network, and GHOSTSIG, a page that every browser can
// open, then begins on mainnet: it was offered to everybody, and the pay page turned each of them away.
test("a hosted wallet, which every browser is offered, starts on the network the invoices are on", async () => {
  const { GhostsigModule } = await import("@creit.tech/stellar-wallets-kit/modules/ghostsig");
  const startsOn = async (wallet: InstanceType<typeof GhostsigModule>) => (await wallet.getNetwork()).networkPassphrase;
  assert.equal(await startsOn(new GhostsigModule()), Networks.PUBLIC);
  assert.equal(await startsOn(new GhostsigModule({ network: chain.networkPassphrase })), Networks.TESTNET);
  // The kit itself does not load outside a browser, so what it is started with is read.
  const source = readFileSync("web/lib/wallet.ts", "utf8");
  assert.match(source, /const network = chain\.networkPassphrase as KitNetworks;/);
  assert.match(source, /defaultModules\(\{ filterBy: \(\{ productId \}\) => productId !== GHOSTSIG_ID \}\)/);
  assert.match(source, /StellarWalletsKit\.init\(\{ network, modules: \[\.\.\.modules, new GhostsigModule\(\{ network \}\)\] \}\);/);
  // Of the wallets the kit offers by itself this is the only one that starts on a network of its own. A newer kit can bring another.
  const kit = "node_modules/@creit.tech/stellar-wallets-kit/esm/sdk/modules";
  const offered = [...readFileSync(`${kit}/utils.js`, "utf8").matchAll(/from "\.\/([\w-]+\.module\.js)"/g)].map(([, file]) => file as string);
  assert.ok(offered.length >= 10, "the kit's list was not read");
  assert.deepEqual(offered.filter((file) => readFileSync(`${kit}/${file}`, "utf8").includes("value: Networks.PUBLIC")), ["ghostsig.module.js"]);
});

test("the demo wallet's key signs for testnet and for no other network, whatever the app is set to", async (t) => {
  const kept = browser(t, keypair.secret());
  let asked = 0;
  const wallet = await connectWallet({ id: DEMO_ID, name: "Demo" }, "customer", async () => ((asked += 1), true));
  const onMainnet = new TransactionBuilder(new Account(keypair.publicKey(), "1"), { fee: BASE_FEE, networkPassphrase: Networks.PUBLIC })
    .addOperation(Operation.payment({ destination: PAYOUT, asset: Asset.native(), amount: "1" }))
    .setTimeout(0)
    .build();
  // It is the transaction that says which network it is for, and not whoever hands it over.
  for (const named of [Networks.PUBLIC, Networks.TESTNET]) await assert.rejects(wallet.signTransaction(onMainnet, named), /for testnet only/);
  assert.deepEqual([onMainnet.signatures.length, asked], [0, 0]);
  // With the app's one constant set to another network there is no demo wallet: none is opened, and none is made and filled.
  const funded = t.mock.method(chain, "fund", async () => undefined);
  const before = Object.getOwnPropertyDescriptor(chain, "networkPassphrase") as PropertyDescriptor;
  Object.defineProperty(chain, "networkPassphrase", { ...before, value: Networks.PUBLIC });
  t.after(() => Object.defineProperty(chain, "networkPassphrase", before));
  await assert.rejects(demo(), /for testnet only/);
  kept.localStorage.clear();
  await assert.rejects(demo(), /for testnet only/);
  assert.deepEqual([funded.mock.callCount(), kept.localStorage.size], [0, 0]);
});

/** A transaction with these calls of a token in it, each from this wallet to the invoice's address. */
const calling = (...calls: { method?: string; token?: string; units?: bigint }[]) => {
  const builder = new TransactionBuilder(new Account(keypair.publicKey(), "1"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET });
  for (const { method = "transfer", token = XLM, units = PRICE } of calls) {
    builder.addOperation(new Contract(token).call(method, new Address(keypair.publicKey()).toScVal(), new Address(depositAddress(VAULT, 7n)).toScVal(), nativeToScVal(units, { type: "i128" })));
  }
  return builder.setTimeout(0).build();
};

// The one-press run hands the wallet a yes to everything, and pays what the vault says is due: with a vault that asked for 9,000 it paid 9,000.
test("the demo wallet that pays by itself signs for the price it was opened for, and for no more", async (t) => {
  browser(t, keypair.secret());
  t.mock.method(chain, "read", async () => nativeToScVal(10n * PRICE, { type: "i128" }));
  const { wallet } = await filledDemoWallet("Demo", PRICE, async () => true);
  for (const units of [PRICE, PRICE / 2n]) assert.equal((await wallet.signTransaction(calling({ units }), Networks.TESTNET)).signatures.length, 1);
  for (const [what, tx] of Object.entries({ more: calling({ units: PRICE + 1n }), "another token": calling({ token: MADE_UP }), "another call": calling({ method: "approve" }), two: calling({}, {}), payment: payment() })) {
    await assert.rejects(wallet.signTransaction(tx, Networks.TESTNET), /something else than the order's price/, what);
    assert.equal(tx.signatures.length, 0, what);
  }
  // A stop still takes the yes back.
  const stopped = await filledDemoWallet("Demo", PRICE, async () => false);
  await assert.rejects(stopped.wallet.signTransaction(calling({}), Networks.TESTNET), Declined);
});

test("the demo wallet's prompt says what the transaction sends, and not what the page shows of the invoice at that moment", () => {
  assert.deepEqual(transferIn(calling({})), { asset: XLM, to: depositAddress(VAULT, 7n), amount: PRICE });
  // Anything else has no such line to show, and the prompt answers no for it.
  for (const other of [calling({ method: "approve" }), calling({}, {}), payment()]) assert.equal(transferIn(other), null);
  const page = readFileSync("web/components/pay.tsx", "utf8");
  assert.match(page, /const transfer = transferIn\(transaction\);\s+if \(transfer === null\) return false;/);
  assert.match(page, /\[say\("approve\.to"\), transfer\.to\],\s+\[say\("approve\.amount"\), `\$\{money\(transfer\.amount\)\} /);
});

// Found on 2026-12-24 by the same audit, and tried in Chrome: a site that had opened the pay page pointed that window at a
// look-alike half a minute later. Once the page has let go of its opener, Chrome refuses that navigation.
test("a page where a wallet signs lets go of the page that opened it, and a page it opens gets no hold of it", () => {
  const read = (file: string) => readFileSync(file, "utf8");
  assert.match(read("web/components/wallet-dialog.tsx"), /export function useWalletPicker\([^]*?useEffect\(\(\) => \{\s+window\.opener = null;\s+\}, \[\]\);[^]*?return \{ pick, dialog,/);
  // The pages that ask for a signature are the ones with the picker: the pay page, the shop's checkout through the same flow, and the dashboard.
  assert.match(read("web/components/pay.tsx"), /const picker = useWalletPicker\("customer", approve\);/);
  assert.match(read("web/components/shop.tsx"), /const flow = usePayFlow\(/);
  assert.match(read("web/components/dashboard.tsx"), /const picker = useWalletPicker\("merchant"\);/);
  // The other way round: a tab that a link opens is not given this page.
  let links = 0;
  for (const folder of ["web/components", "web/app"]) {
    for (const name of readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((one) => one.endsWith(".tsx"))) {
      const source = read(`${folder}/${name}`);
      for (const [tag] of source.matchAll(/<a\b[^]*?target="_blank"[^]*?>/g)) {
        links += 1;
        assert.match(tag, /rel="noopener(?: noreferrer)?"/, `${name}: ${tag}`);
      }
      assert.doesNotMatch(source, /window\.open\(/, name);
    }
  }
  assert.ok(links > 15, `only ${links} links were found`);
});
