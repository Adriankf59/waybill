// Published order proofs (stage 3C): what goes into one and what cannot
// (P04), that the list is read strictly (P03), that the simulated example is
// what the real engine and shop did, and that publishing is a command which
// names an order and prints nothing private.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { PaidEvent } from "../../reconciler/src/webhook.ts";
import { playForProof } from "../src/lab.ts";
import { applyPaid, ordersText, orderView, type Order, type OrderView } from "../src/orders.ts";
import { FIXTURE_NETWORK, parseProofs, PROOF_ID, PROOFS_SCHEMA, type OrderProof } from "../src/proof.ts";
import { emptyProofs, EXAMPLE, FIXTURE_VAULT, fixtureProof, fixtureProofId, ledgerProof, ledgerProofId, orderProof, orderProofId, proofsText, publishProblem, withProof } from "../src/publish.ts";

const SHIPPED = "web/lib/proofs.json";
const shipped = (): any => JSON.parse(readFileSync(SHIPPED, "utf8"));

const NETWORK = "Test SDF Network ; September 2015";
const VAULT = "CA5VSIYZNF72MA5UP5YGMO3GHGYVXGWZWZPVLYAB4MSJALCFB4NW6YLQ";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
// Made-up values, each unlike anything else in an order: if one turns up in a proof, it leaked.
const SECRET = {
  orderId: "5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e",
  openTx: "0bad".repeat(16),
  signature: `t=1797700000,v1=${"51".repeat(32)}`,
  details: '{"v":1,"merchant":"Waybill demo shop","description":"SENTINEL note from the buyer"}',
  payout: "GDSENTINELPAYOUTADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  address: "WSENTINELDEPOSITADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
};
const TX = "cd".repeat(32);

const order = (overrides: Partial<Order> = {}): Order => ({
  id: SECRET.orderId,
  product: "icons",
  currency: "XLM",
  asset: XLM,
  amount: "100000000",
  invoice: "7",
  address: SECRET.address,
  details: SECRET.details,
  openTx: SECRET.openTx,
  createdAt: "2026-12-20T00:00:00.000Z",
  expiresAt: "2026-12-20T01:00:00.000Z",
  delivery: null,
  fulfilledAt: null,
  ...overrides,
});

const event = (overrides: Partial<PaidEvent> = {}): PaidEvent => ({
  id: "4294967296-0",
  type: "invoice.paid",
  vault: VAULT,
  invoice: "7",
  asset: XLM,
  amount: "100000000",
  net: "99500000",
  fee: "500000",
  payout: "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
  ledger: 1000,
  tx: TX,
  paidAt: "2026-12-20T00:00:30Z",
  ...overrides,
});

/** An order the shop's own code shipped, as its server answers for it. */
function shipped7(): OrderView {
  const one = order();
  // The merchant's payout is public, and the ledger says it; a proof still leaves it to the ledger.
  const paid = event({ payout: SECRET.payout });
  assert.equal(applyPaid(one, VAULT, paid, { at: "2026-12-20T00:00:31.000Z", signature: SECRET.signature, body: JSON.stringify(paid) }), "fulfilled");
  return orderView(one, VAULT, "https://shop.example");
}

test("P04 a proof is a projection of an order: the fields it names, and nothing of the order's own keys", () => {
  const view = shipped7();
  // What the shop answers to the holder of the order's link does hold all of it.
  const whole = JSON.stringify(view);
  for (const secret of [SECRET.orderId, SECRET.signature, SECRET.openTx, SECRET.address, "SENTINEL note", "/download", "/pay/"]) assert.ok(whole.includes(secret), secret);

  const proof = orderProof(view, NETWORK, "2026-12-20T02:00:00Z");
  const text = proofsText(withProof(emptyProofs(), proof));
  for (const [name, secret] of Object.entries(SECRET)) assert.ok(!text.includes(secret), `the proof carries the order's ${name}`);
  assert.doesNotMatch(text, /SENTINEL|download|shop-api|\/pay\/|payLink|signature|v1=|"body"|details|openTx|address|"id": "5e/);

  // Every word in it is one the schema names.
  const allowed = new Set([
    "schema", "proofs", "id", "basis", "network", "vault", "invoice", "asset", "merchant", "fixture",
    "product", "currency", "asked", "state", "entitlements", "deliveries", "acknowledgedAt", "fulfilledAt", "review", "event", "recordedAt",
    "tx", "ledger", "paidAt", "net", "fee",
    "feeBps", "status", "received", "refunded", "paidOut", "transfers", "settlements", "paid", "position", "reports", "amount", "at", "payout",
  ]);
  for (const [, key] of text.matchAll(/"([A-Za-z]+)":/g)) assert.ok(allowed.has(key as string), `an unexpected field: ${key}`);

  // What it does say: the invoice, and the shop's record of the order.
  assert.deepEqual(
    { ...proof, id: "", merchant: { ...proof.merchant, event: null } },
    {
      id: "",
      basis: "testnet",
      network: NETWORK,
      vault: VAULT,
      invoice: "7",
      asset: XLM,
      fixture: null,
      merchant: {
        product: "icons",
        currency: "XLM",
        asked: "100000000",
        state: "fulfilled",
        entitlements: 1,
        deliveries: 1,
        acknowledgedAt: "2026-12-20T00:00:31.000Z",
        fulfilledAt: "2026-12-20T00:00:31.000Z",
        review: null,
        event: null,
        recordedAt: "2026-12-20T02:00:00Z",
      },
    },
  );
  // The event the shop acknowledged, without where its funds went: that is the ledger's to say.
  assert.deepEqual(proof.merchant?.event, { id: "4294967296-0", tx: TX, ledger: 1000, paidAt: "2026-12-20T00:00:30Z", asked: "100000000", net: "99500000", fee: "500000" });
});

test("P04 a proof's id is not the order's and leads back to none", () => {
  const id = orderProofId(SECRET.orderId);
  assert.match(id, PROOF_ID);
  assert.equal(id, orderProofId(SECRET.orderId));
  assert.ok(id.startsWith("o"));
  // Nothing of the order's id is in it, and it is not an id the shop's server would take.
  assert.ok(!id.includes(SECRET.orderId.slice(0, 8)) && !SECRET.orderId.includes(id.slice(1, 9)));
  assert.doesNotMatch(id, /^[0-9a-f]{32}$/);
  // Another order, another proof; one character apart is enough.
  assert.notEqual(orderProofId(`${SECRET.orderId.slice(0, 31)}f`), id);
  // The three kinds of id cannot be taken for one another.
  const ids = [id, ledgerProofId(NETWORK, VAULT, 7n), fixtureProofId(EXAMPLE)];
  assert.deepEqual(ids.map((one) => one[0]), ["o", "l", "s"]);
  for (const one of ids) assert.match(one, PROOF_ID);
  assert.notEqual(ledgerProofId(NETWORK, VAULT, 8n), ledgerProofId(NETWORK, VAULT, 7n));
  assert.notEqual(ledgerProofId("Public Global Stellar Network ; September 2015", VAULT, 7n), ledgerProofId(NETWORK, VAULT, 7n));
  // A proof of the ledger alone says nothing of a shop.
  assert.deepEqual(ledgerProof(NETWORK, VAULT, 7n, XLM), { id: ledgerProofId(NETWORK, VAULT, 7n), basis: "testnet", network: NETWORK, vault: VAULT, invoice: "7", asset: XLM, merchant: null, fixture: null });
});

test("P03 the simulated example is what the engine and the shop did, is marked as a simulation, and is the one the site ships", async () => {
  const run = await playForProof();
  const example = fixtureProof(EXAMPLE, run.order, run, run.at);
  const again = await playForProof();
  // Nothing in it is random or a wall-clock time: made twice, it is the same.
  assert.deepEqual(fixtureProof(EXAMPLE, again.order, again, again.at), example);

  assert.deepEqual([example.id, example.basis, example.network], [fixtureProofId(EXAMPLE), "fixture", FIXTURE_NETWORK]);
  // The vault it names is nobody's, and not the example vault the lab runs its fixtures under.
  assert.equal(example.vault, FIXTURE_VAULT);
  assert.notEqual(example.vault, run.order.vault);
  // A payment in two parts, counted one by one; paid out once the invoice was covered; shipped on the one event.
  assert.deepEqual(example.fixture?.transfers.map((one) => one.amount), ["40000000", "60000000"]);
  assert.deepEqual(example.fixture?.settlements.map((one) => [one.amount, one.reports]), example.fixture?.transfers.map((one) => [one.amount, one.position]));
  assert.deepEqual(example.fixture?.invoice, { status: "Paid", asked: "100000000", received: "100000000", refunded: "0", paidOut: "100000000" });
  assert.deepEqual([example.fixture?.paid?.net, example.fixture?.paid?.fee, example.fixture?.feeBps], ["99500000", "500000", 50]);
  assert.deepEqual([example.merchant?.state, example.merchant?.entitlements, example.merchant?.deliveries], ["fulfilled", 1, 1]);
  // No transaction: a simulation has none, and the made-up numbers the fixture ledger uses for one stay out.
  assert.equal(example.merchant?.event?.tx, null);
  assert.doesNotMatch(JSON.stringify(example), /[0-9a-f]{64}/);
  assert.ok(!JSON.stringify(example).includes(run.order.id));

  // The file in the repository holds exactly this example, written as the writer writes it.
  const file = parseProofs(shipped());
  assert.deepEqual(file.proofs.find((one) => one.id === example.id), example, `${SHIPPED} does not hold what the runner makes now; run npm run proof:publish -- --fixture`);
  assert.equal(readFileSync(SHIPPED, "utf8"), proofsText(file));
  // Every simulated proof in it names no network and no transaction; every other one carries no fixture.
  for (const proof of file.proofs) {
    if (proof.basis === "fixture") assert.doesNotMatch(JSON.stringify(proof), /[0-9a-f]{64}|Test SDF|Public Global/);
    else assert.deepEqual([proof.fixture, proof.network], [null, NETWORK]);
  }
  assert.ok(file.proofs.some((one) => one.basis === "fixture"));
});

test("P03 the list of proofs is read whole or not at all: an unknown field, a wrong id or a claim that does not hold is refused", () => {
  const good = () => shipped() as Record<string, any>;
  assert.doesNotThrow(() => parseProofs(good()));
  const withOrder = () => JSON.parse(proofsText(withProof(parseProofs(good()), orderProof(shipped7(), NETWORK, "2026-12-20T02:00:00Z")))) as Record<string, any>;
  const simulated = (file: Record<string, any>) => file.proofs.find((one: any) => one.basis === "fixture");
  const real = (file: Record<string, any>) => file.proofs.find((one: any) => one.id.startsWith("o"));

  const damage: [RegExp, (file: Record<string, any>) => void][] = [
    [/are not a waybill-order-proofs\/1/, (file) => (file.schema = "waybill-order-proofs/2")],
    [/a field a proof may not carry: orderId/, (file) => (real(file).orderId = SECRET.orderId)],
    [/a field a proof may not carry: download/, (file) => (real(file).merchant.download = "/shop-api/orders/x/download")],
    [/a field a proof may not carry: signature/, (file) => (real(file).merchant.event.signature = SECRET.signature)],
    [/a field a proof may not carry: payer/, (file) => (simulated(file).fixture.transfers[0].payer = "G")],
    [/a field a proof may not carry: body/, (file) => (file.body = "{}")],
    [/lacks asset/, (file) => delete real(file).asset],
    [/A proof's id is missing or malformed/, (file) => (real(file).id = SECRET.orderId)],
    [/A proof's id is missing or malformed/, (file) => (real(file).id = "../../shop-api/orders")],
    [/Two published proofs have the same id/, (file) => file.proofs.push(file.proofs[0])],
    [/a simulated proof names no network/, (file) => (simulated(file).network = NETWORK)],
    [/a simulated proof names no network/, (file) => (real(file).network = FIXTURE_NETWORK)],
    [/a fixture goes with a simulated proof/, (file) => (real(file).fixture = simulated(file).fixture)],
    [/a fixture goes with a simulated proof/, (file) => (simulated(file).fixture = null)],
    [/the id of a simulated proof begins with s/, (file) => (simulated(file).id = `o${simulated(file).id.slice(1)}`)],
    [/a simulated proof names a transaction/, (file) => (simulated(file).merchant.event.tx = TX)],
    [/rights to its file, and it can have one at most/, (file) => (real(file).merchant.entitlements = 2)],
    [/a right to the file goes with a fulfilled order/, (file) => (real(file).merchant.state = "pending")],
    [/a right to the file goes with a fulfilled order/, (file) => (real(file).merchant.event = null)],
    [/a right to the file goes with a fulfilled order/, (file) => (real(file).merchant.fulfilledAt = null)],
    [/asked is missing or malformed/, (file) => (real(file).merchant.asked = "10.5")],
    [/asked is missing or malformed/, (file) => (real(file).merchant.asked = 100000000)],
    [/tx is missing or malformed/, (file) => (real(file).merchant.event.tx = "not-a-hash")],
    [/an event on a network names no transaction/, (file) => (real(file).merchant.event.tx = null)],
    [/vault is missing or malformed/, (file) => (real(file).vault = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H")],
    [/invoice is missing or malformed/, (file) => (real(file).invoice = "0")],
    [/feeBps is more than the whole/, (file) => (simulated(file).fixture.feeBps = 10001)],
    [/review is not one of/, (file) => (real(file).merchant.review = "whim")],
    [/have no list/, (file) => (file.proofs = {})],
  ];
  for (const [reason, change] of damage) {
    const file = withOrder();
    change(file);
    assert.throws(() => parseProofs(file), reason);
  }
  for (const nothing of [null, undefined, "", [], 7]) assert.throws(() => parseProofs(nothing), /The published proofs is not an object/);
  // What the reader gives back is rebuilt from the fields it knows, and the writer writes only that.
  assert.deepEqual(JSON.parse(proofsText(parseProofs(withOrder()))), withOrder());
  assert.equal(emptyProofs().schema, PROOFS_SCHEMA);
});

test("P04 publishing is a command that names an order, and it prints and writes nothing of the order's own", () => {
  const dir = mkdtempSync(join(tmpdir(), "waybill-proof-"));
  const out = join(dir, "proofs.json");
  const run = (...args: string[]) => spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/proof.ts", "--out", out, ...args], { encoding: "utf8" });
  try {
    // The shop's files, as its server keeps them: a shipped order and one that is still open.
    const done = order();
    const paid = event();
    applyPaid(done, VAULT, paid, { at: "2026-12-20T00:00:31.000Z", signature: SECRET.signature, body: JSON.stringify(paid) });
    const open = order({ id: "0a".repeat(16), invoice: "8" });
    writeFileSync(join(dir, "shop.json"), JSON.stringify({ vault: VAULT, invoicerSecret: "SSENTINELCHECKOUTKEY", webhookSecret: "sentinel-webhook-secret" }));
    writeFileSync(join(dir, "shop-orders.json"), ordersText([done, open]));

    // Without saying what, nothing is published.
    assert.equal(run().status, 1);
    assert.equal(run("--ledger").status, 1);
    assert.equal(run("--state", dir).status, 1);
    assert.equal(run("--state", dir, "--order", "f".repeat(32)).status, 1);
    // An order that is not shipped is not put on show.
    const early = run("--state", dir, "--order", open.id);
    assert.equal(early.status, 1);
    assert.match(early.stderr, /not shipped/);

    const published = run("--state", dir, "--order", done.id);
    assert.equal(published.status, 0, published.stderr);
    const id = orderProofId(done.id);
    // Written to a list the site does not show: said to be that, and not published.
    assert.match(published.stdout, new RegExp(`Wrote ${id} \\(testnet\\) to .*: 1 there\\. Not published: the site shows web/lib/proofs\\.json only\\.`));
    assert.match(published.stdout, new RegExp(`--check ${id} --out `));
    const written = readFileSync(out, "utf8");
    for (const text of [published.stdout, published.stderr, written]) {
      for (const secret of [done.id, SECRET.signature, SECRET.openTx, SECRET.address, "SENTINEL", "sentinel-webhook-secret", "/download"]) assert.ok(!text.includes(secret), secret);
    }
    const file = parseProofs(JSON.parse(written));
    assert.deepEqual([file.proofs.length, file.proofs[0]?.id, file.proofs[0]?.vault, file.proofs[0]?.merchant?.entitlements, file.proofs[0]?.merchant?.event?.tx], [1, id, VAULT, 1, TX]);

    // Published again it is the same proof in place, not a second one; the example is added beside it, first in the list.
    assert.equal(run("--state", dir, "--order", done.id).status, 0);
    assert.equal(parseProofs(JSON.parse(readFileSync(out, "utf8"))).proofs.length, 1);
    assert.equal(run("--fixture").status, 0);
    assert.deepEqual(parseProofs(JSON.parse(readFileSync(out, "utf8"))).proofs.map((one) => one.id), [fixtureProofId(EXAMPLE), id]);
    // Taken down by its public id; an id that is not there is an error, not a silent success.
    assert.equal(run("--remove", "o000000000000000000000000").status, 1);
    assert.equal(run("--remove", done.id).status, 1);
    assert.equal(run("--remove", id).status, 0);
    assert.deepEqual(parseProofs(JSON.parse(readFileSync(out, "utf8"))).proofs.map((one) => one.id), [fixtureProofId(EXAMPLE)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- F02 (stage 3F): a candidate made in private, refused when the state does not hold, brought in by the reader ---

test("F02 an order is published only from a state whose stored paid event is of this vault, this invoice, this asset and this amount", () => {
  const shipped = () => {
    const one = order();
    const paid = event();
    applyPaid(one, VAULT, paid, { at: "2026-12-20T00:00:31.000Z", signature: SECRET.signature, body: JSON.stringify(paid) });
    return one;
  };
  assert.equal(publishProblem(shipped(), VAULT), null);
  assert.equal(publishProblem(order(), VAULT), "not-shipped");
  // The orders of one set-up next to the shop.json of another: the event is of the vault the order was paid into.
  assert.equal(publishProblem(shipped(), XLM), "other-vault");
  const edited = (change: (body: Record<string, unknown>) => void) => {
    const one = shipped();
    const body = JSON.parse(one.delivery?.body ?? "{}") as Record<string, unknown>;
    change(body);
    (one.delivery as { body: string }).body = JSON.stringify(body);
    return one;
  };
  assert.equal(publishProblem(edited((body) => (body.invoice = "8")), VAULT), "other-invoice");
  assert.equal(publishProblem(edited((body) => (body.asset = VAULT)), VAULT), "other-asset");
  assert.equal(publishProblem(edited((body) => (body.amount = "100000001")), VAULT), "other-amount");
  const unreadable = shipped();
  (unreadable.delivery as { body: string }).body = "x";
  assert.equal(publishProblem(unreadable, VAULT), "no-event");
});

test("F02 a candidate is made in a private copy of the published list: what was there stays, a state that does not hold or does not read is refused with nothing written or printed, and a proof reaches another list only through the reader", () => {
  const dir = mkdtempSync(join(tmpdir(), "waybill-candidate-"));
  const candidate = join(dir, "candidate.json");
  const site = join(dir, "site.json");
  const bad = join(dir, "bad.json");
  const run = (...args: string[]) => spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/proof.ts", ...args], { encoding: "utf8" });
  const read = (file: string) => parseProofs(JSON.parse(readFileSync(file, "utf8")));
  const shippedText = readFileSync(SHIPPED, "utf8");
  const old = parseProofs(JSON.parse(shippedText));
  const folder = (name: string, files: Record<string, string>) => {
    const path = join(dir, name);
    mkdirSync(path);
    for (const [file, text] of Object.entries(files)) writeFileSync(join(path, file), text);
    return path;
  };
  // What must not be printed, whole or in the part a parser's message would quote.
  const LEAKS = [SECRET.orderId, SECRET.orderId.slice(0, 8), SECRET.orderId.toUpperCase(), "0a".repeat(16), SECRET.signature, SECRET.openTx, SECRET.address, "SENTINEL", "sentinel-webhook-secret"];
  try {
    const done = order();
    const paid = event();
    applyPaid(done, VAULT, paid, { at: "2026-12-20T00:00:31.000Z", signature: SECRET.signature, body: JSON.stringify(paid) });
    const open = order({ id: "0a".repeat(16), invoice: "8" });
    const keys = JSON.stringify({ vault: VAULT, invoicerSecret: "SSENTINELCHECKOUTKEY", webhookSecret: "sentinel-webhook-secret" }, null, 2);
    const state = folder("state", { "shop.json": keys, "shop-orders.json": ordersText([done, open]) });
    writeFileSync(candidate, shippedText);
    writeFileSync(site, shippedText);

    // Made into a copy of what the site has: one proof more, and every proof that was there as it was.
    const made = run("--state", state, "--order", done.id, "--out", candidate);
    assert.equal(made.status, 0, made.stderr);
    const id = orderProofId(done.id);
    const first = read(candidate);
    assert.equal(first.proofs.length, old.proofs.length + 1);
    for (const one of old.proofs) assert.deepEqual(first.proofs.find((other) => other.id === one.id), one, one.id);
    assert.equal(new Set(first.proofs.map((one) => one.id)).size, first.proofs.length);
    // The site's own list is not touched by any of it.
    assert.equal(readFileSync(SHIPPED, "utf8"), shippedText);

    // Made again: the same proof in place, and still every other one as it was.
    const again = run("--state", state, "--order", done.id, "--out", candidate);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /in place of the one with that id/);
    const second = read(candidate);
    assert.equal(second.proofs.length, first.proofs.length);
    for (const one of old.proofs) assert.deepEqual(second.proofs.find((other) => other.id === one.id), one, one.id);
    const proof = second.proofs.find((one) => one.id === id);
    assert.deepEqual({ ...proof, merchant: { ...proof?.merchant, recordedAt: "" } }, { ...first.proofs.find((one) => one.id === id), merchant: { ...first.proofs.find((one) => one.id === id)?.merchant, recordedAt: "" } });

    // Every refusal says why, prints nothing of the state, and leaves the candidate as it was.
    const kept = readFileSync(candidate, "utf8");
    const refused = (reason: RegExp, ...args: string[]) => {
      const result = run(...args);
      assert.equal(result.status, 1, `${args.join(" ")}: ${result.stdout}`);
      assert.match(result.stderr, reason);
      for (const text of [result.stdout, result.stderr]) for (const leak of LEAKS) assert.ok(!text.includes(leak), `${reason}: ${leak}`);
      assert.equal(readFileSync(candidate, "utf8"), kept, String(reason));
    };
    refused(/The shop has no such order/, "--state", state, "--order", "f".repeat(32), "--out", candidate);
    refused(/not shipped/, "--state", state, "--order", open.id, "--out", candidate);
    refused(/32 hex digits, in lower case/, "--state", state, "--order", done.id.toUpperCase(), "--out", candidate);
    refused(/needs --order/, "--state", state, "--out", candidate);
    // The orders of one set-up beside the shop.json of another.
    const otherKeys = keys.replace(VAULT, "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
    refused(/names another vault than this folder's shop\.json/, "--state", folder("moved", { "shop.json": otherKeys, "shop-orders.json": ordersText([done, open]) }), "--order", done.id, "--out", candidate);
    // A shipped order whose stored event does not read.
    const garbled = order({ id: "0c".repeat(16) });
    applyPaid(garbled, VAULT, paid, { at: "2026-12-20T00:00:31.000Z", signature: SECRET.signature, body: JSON.stringify(paid) });
    (garbled.delivery as { body: string }).body = "x";
    refused(/paid event does not read/, "--state", folder("garbled", { "shop.json": keys, "shop-orders.json": ordersText([garbled]) }), "--order", garbled.id, "--out", candidate);
    // State files that do not read: an orders file cut short or with an id unquoted, a shop.json with its key unquoted,
    // a folder without one. The parser's own message quotes the text around such a fault; not a word of it is printed.
    const unquotedOrders = ordersText([done, open]).replace(`"id":"${done.id}"`, `"id":x${done.id}"`);
    const unquotedKey = keys.replace('"SSENTINELCHECKOUTKEY"', "SSENTINELCHECKOUTKEY");
    assert.throws(() => JSON.parse(unquotedOrders), (error: Error) => error.message.includes(SECRET.orderId.slice(0, 8)));
    assert.throws(() => JSON.parse(unquotedKey), (error: Error) => error.message.includes("SENTINEL"));
    refused(/shop-orders\.json in that folder does not read/, "--state", folder("cut", { "shop.json": keys, "shop-orders.json": ordersText([done, open]).slice(0, -10) }), "--order", done.id, "--out", candidate);
    refused(/shop-orders\.json in that folder does not read/, "--state", folder("bare-id", { "shop.json": keys, "shop-orders.json": unquotedOrders }), "--order", done.id, "--out", candidate);
    refused(/shop\.json in that folder does not read/, "--state", folder("bare-key", { "shop.json": unquotedKey, "shop-orders.json": ordersText([done]) }), "--order", done.id, "--out", candidate);
    refused(/shop\.json cannot be read in that folder/, "--state", folder("empty", {}), "--order", done.id, "--out", candidate);
    // A list that does not read is refused, and not written over.
    writeFileSync(bad, '{"schema": "waybill-order-proofs/1", "proofs": [');
    const overBad = run("--fixture", "--out", bad);
    assert.deepEqual([overBad.status, readFileSync(bad, "utf8")], [1, '{"schema": "waybill-order-proofs/1", "proofs": [']);
    assert.match(overBad.stderr, /does not read as JSON\. Nothing was written/);

    // Into another list, standing for the site's: only by the proof's public id, from the candidate, through the reader.
    const taken = run("--take", id, "--from", candidate, "--out", site);
    assert.equal(taken.status, 0, taken.stderr);
    const siteList = read(site);
    assert.equal(siteList.proofs.length, old.proofs.length + 1);
    assert.deepEqual(siteList.proofs.find((one) => one.id === id), proof);
    for (const one of old.proofs) assert.deepEqual(siteList.proofs.find((other) => other.id === one.id), one, one.id);
    assert.equal(run("--take", id, "--from", candidate, "--out", site).status, 0);
    assert.equal(read(site).proofs.length, siteList.proofs.length);
    const siteKept = readFileSync(site, "utf8");
    for (const [reason, args] of [
      [/No proof in .* has that id/, ["--take", `o${"0".repeat(24)}`, "--from", candidate, "--out", site]],
      [/not a proof's id/, ["--take", done.id, "--from", candidate, "--out", site]],
      [/needs --from/, ["--take", id, "--out", site]],
      [/names the list that would be written/, ["--take", id, "--from", site, "--out", site]],
      [/does not read as JSON/, ["--take", id, "--from", bad, "--out", site]],
      [/cannot be read: it is not there/, ["--take", id, "--from", join(dir, "missing.json"), "--out", site]],
    ] as [RegExp, string[]][]) {
      const result = run(...args);
      assert.equal(result.status, 1, args.join(" "));
      assert.match(result.stderr, reason);
      assert.equal(readFileSync(site, "utf8"), siteKept, String(reason));
    }

    // The check the page makes, from the command line: the simulated example reads no network, says MATCH and is not held back.
    // The list is written in another layout than the writer's, so a check that wrote it back would show.
    const compact = join(dir, "compact.json");
    writeFileSync(compact, JSON.stringify(JSON.parse(kept)));
    const example = old.proofs.find((one) => one.basis === "fixture") as OrderProof;
    const checked = run("--check", example.id, "--out", compact);
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, /ledger\s+MATCH/);
    assert.match(checked.stdout, /Nothing holds this proof back from being published\./);
    assert.doesNotMatch(checked.stdout, /VERIFIED/);
    assert.match(run("--check", `o${"0".repeat(24)}`, "--out", compact).stderr, /No proof in .* has that id/);
    assert.equal(run("--check", done.id, "--out", compact).status, 1);
    // The same example with the shop's record changed by one unit: a difference, held back, exit 1.
    const tampered = JSON.parse(kept) as { proofs: OrderProof[] };
    const record = tampered.proofs.find((one) => one.id === example.id)?.merchant?.event as { net: string };
    record.net = String(BigInt(record.net) - 1n);
    const tamperedFile = join(dir, "tampered.json");
    writeFileSync(tamperedFile, JSON.stringify(tampered));
    const held = run("--check", example.id, "--out", tamperedFile);
    assert.equal(held.status, 1, held.stdout);
    assert.match(held.stdout, /merchant\s+MISMATCH/);
    assert.match(held.stdout, /Do not publish it: the shop's record differs/);
    // Checking writes nothing.
    assert.equal(readFileSync(compact, "utf8"), JSON.stringify(JSON.parse(kept)));
    assert.equal(readFileSync(tamperedFile, "utf8"), JSON.stringify(tampered));
    assert.equal(readFileSync(candidate, "utf8"), kept);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
