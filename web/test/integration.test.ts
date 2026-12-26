// The integration playground (stage 3E): that the code the guide shows is
// the code these tests run, written against the SDK as it is (E01); that the
// payloads it shows are sanitized, with one normal delivery, one duplicate
// and one stored entitlement, and say they cannot check a real signature
// (E02); and that copying works or says why not, in both languages, on a
// narrow screen, from a clean checkout with no wallet (E03).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { globalAgent, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { createInvoice } from "../../examples/integration/1-create-invoice.ts";
import { checkoutLink } from "../../examples/integration/2-checkout-link.ts";
import { readPaidEvent, type PaidEvent } from "../../examples/integration/3-receive-webhook.ts";
import { MAX_AGE_SECONDS, signedByWaybill } from "../../examples/integration/4-verify-signature.ts";
import { decide, type Order } from "../../examples/integration/5-deduplicate.ts";
import { Orders } from "../../examples/integration/6-grant-entitlement.ts";
import { createReceiver } from "../../examples/integration/7-confirm-fulfilment.ts";
import { expectRun, simulate, VAULT, type Report } from "../../examples/integration/simulation.ts";
import { HOOK_RETRY_MAX_MS, HOOK_RETRY_MS } from "../../packages/reconciler/src/delivery.ts";
import { signatureHeader, type PaidEvent as ServiceEvent } from "../../packages/reconciler/src/webhook.ts";
import * as sdk from "../../packages/sdk/src/index.ts";
import { MAX_AGE_SECONDS as SHOP_MAX_AGE, readPaidEvent as shopReads, signedByWaybill as shopSigned } from "../../packages/shop/src/orders.ts";
import { checkedMeta, payLink } from "../lib/data.ts";
import { EXAMPLE_FILES, GUIDE, type Block, type CodeKey, type ExampleKey, type Section } from "../lib/docs-content.ts";
import {
  answerText,
  bodyText,
  diskText,
  effectOf,
  exchangeText,
  NO_SIGNATURE,
  parseRun,
  recordingOf,
  replay,
  REPLAY_START,
  replayView,
  requestText,
  RUN_SCHEMA,
  storedText,
  type Replay,
  type Run,
} from "../lib/integration.ts";
import { STRINGS } from "../lib/strings.ts";
import { copyText } from "../lib/ui.ts";

(globalThis as { React?: unknown }).React = React;
type View = (props: Record<string, unknown>) => React.ReactNode;
interface Sample {
  label: string;
  text: string;
}
const { Docs, samples, RECORDED_RUN } = (await import(String("../components/docs.tsx"))) as {
  Docs: View;
  samples: (files: Record<ExampleKey, string>, vault: string, origin: string, lang: "en" | "id", run?: Run | null) => Record<CodeKey, Sample | null>;
  RECORDED_RUN: Run | null;
};
const { ReplayPanel } = (await import(String("../components/integration.tsx"))) as { ReplayPanel: View };

const en = (key: string) => STRINGS.en[key] as string;
const SHIPPED = "web/lib/integration-run.json";
const STEPS: ExampleKey[] = ["step1", "step2", "step3", "step4", "step5", "step6", "step7"];
const STEP_FILES = STEPS.map((key) => `examples/${EXAMPLE_FILES[key]}`);

/** As the docs page reads them when the site is built. */
const FILES = Object.fromEntries(Object.entries(EXAMPLE_FILES).map(([key, name]) => [key, readFileSync(join("examples", name), "utf8").trimEnd()])) as Record<ExampleKey, string>;

const plain = (markup: string) => markup.replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
/** The text of every code block on a page, as a reader selects it: comments are drawn in a span of their own. */
const shown = (markup: string) => [...markup.matchAll(/<pre[^>]*>(?:<code>)?(.*?)(?:<\/code>)?<\/pre>/gs)].map(([, inner]) => plain((inner as string).replace(/<[^>]+>/g, "")));

const shippedRun = (): Run => {
  const read = parseRun(JSON.parse(readFileSync(SHIPPED, "utf8")));
  assert.ok(read.ok, read.ok ? "" : read.problem);
  return read.run;
};

// One run of the simulation for the whole file. While it runs, every connection it opens is written down and
// `fetch` is taken away: it has to get by with this machine alone.
const dialled: string[] = [];
const agent = globalAgent as unknown as { createConnection: (options: { host?: string }, ...rest: unknown[]) => unknown };
const dial = agent.createConnection;
agent.createConnection = function (this: unknown, options, ...rest) {
  dialled.push(String(options.host));
  return dial.call(this, options, ...rest);
};
const fetched = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error("The simulation fetched something");
}) as typeof fetch;
const REPORT: Report = await simulate();
globalThis.fetch = fetched;
agent.createConnection = dial;

const PAGE = renderToStaticMarkup(React.createElement(Docs, { files: FILES }));
const section = (lang: "en" | "id"): Section => GUIDE[lang].sections.find((one) => one.id === "playground") as Section;

// The SDK's own client fits where step 1 takes a vault, and the example's event is the service's, field for field.
// These lines only have to compile: `npm run typecheck` is where they would fail.
null as unknown as sdk.Vault satisfies Parameters<typeof createInvoice>[0];
((event: PaidEvent): ServiceEvent => event) satisfies unknown;
((event: ServiceEvent): PaidEvent => event) satisfies unknown;

/** A paid event as the service writes it, for an order of `amount` in invoice `invoice`. */
const paid = (over: Partial<ServiceEvent> = {}): ServiceEvent => ({ ...(JSON.parse((REPORT.arrivals[1] as Report["arrivals"][number]).body) as ServiceEvent), ...over });
const ORDER = { invoice: "1", product: "icons", asset: paid().asset, amount: paid().amount };

function sandbox<T>(use: (file: string, folder: string) => T): T {
  const folder = mkdtempSync(join(tmpdir(), "waybill-integration-test-"));
  try {
    return use(join(folder, "orders.json"), folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

// --- E01 ------------------------------------------------------------------------------------

test("E01 the code the guide shows is the files these tests run, to the character", () => {
  const made = samples(FILES, VAULT, "http://localhost:5173", "en");
  const blocks = shown(PAGE);
  const self = readFileSync("web/test/integration.test.ts", "utf8");
  for (const key of STEPS) {
    const path = `examples/${EXAMPLE_FILES[key]}`;
    // What the copy button holds, what the page draws and what is on disk are one text.
    assert.equal(made[key]?.text, FILES[key], key);
    assert.equal(made[key]?.label, path);
    assert.ok(blocks.includes(FILES[key]), `${path} is not on the page as it is on disk`);
    // And that file is the module this test imports and runs, not a copy of it.
    assert.ok(self.includes(`from "../../${path}";`), `${path} is shown and not tested`);
  }
  // The steps are in order, one file each, and every one of them is in the playground's section in both languages.
  assert.deepEqual(
    STEPS.map((key) => EXAMPLE_FILES[key]),
    ["1-create-invoice", "2-checkout-link", "3-receive-webhook", "4-verify-signature", "5-deduplicate", "6-grant-entitlement", "7-confirm-fulfilment"].map((name) => `integration/${name}.ts`),
  );
  for (const lang of ["en", "id"] as const) {
    const codes = section(lang).blocks.flatMap((block) => ("code" in block ? [block.code] : []));
    assert.deepEqual(codes.filter((code) => /^step\d$/.test(code)), STEPS);
  }
  // The page reads its files by the list the guide and this test share, and names none itself.
  const page = readFileSync("web/app/(app)/docs/page.tsx", "utf8");
  assert.match(page, /Object\.entries\(EXAMPLE_FILES\)/);
  assert.doesNotMatch(page, /"[\w/-]+\.ts"\)/);
  // The samples the guide had before are where they were, each still the whole of its file.
  for (const key of ["address", "status", "wait", "webhook", "create", "checkout"] as const) {
    assert.equal(made[key]?.text, FILES[key]);
    assert.ok(blocks.includes(FILES[key]), key);
  }
});

test("E01 the examples use the SDK as it is: every name they import is exported, and every call is a method it has", () => {
  const index = readFileSync("packages/sdk/src/index.ts", "utf8");
  const methods = Object.getOwnPropertyNames(sdk.Vault.prototype);
  let fromSdk = 0;
  for (const file of STEP_FILES) {
    const source = readFileSync(file, "utf8");
    for (const [, typeOnly, list, from] of source.matchAll(/^import\s+(type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)";/gm)) {
      // A step is what an integrator would write: Node, the Stellar SDK, Waybill's SDK and the steps before it. Nothing internal.
      assert.match(from as string, /^(node:[\w/]+|@stellar\/stellar-sdk|\.\.\/\.\.\/packages\/sdk\/src\/index\.ts|\.\/[1-7]-[\w-]+\.ts)$/, `${file} imports ${from}`);
      if (from !== "../../packages/sdk/src/index.ts") continue;
      for (const entry of (list as string).split(",").map((one) => one.trim()).filter((one) => one !== "")) {
        const name = entry.replace(/^type\s+/, "");
        const isType = typeOnly !== undefined || entry.startsWith("type ");
        fromSdk += 1;
        if (isType) assert.match(index, new RegExp(`\\b(type )?${name},`), `the SDK exports no ${name}`);
        else assert.equal(typeof (sdk as Record<string, unknown>)[name], "function", `the SDK exports no ${name}`);
      }
    }
    assert.doesNotMatch(source, /^import\s+(?!type\s+\{|\{)/m, `${file} has an import this test does not read`);
    for (const [, method] of source.matchAll(/\bvault\.(\w+)\(/g)) assert.ok(methods.includes(method as string), `Vault has no ${method}`);
  }
  assert.equal(fromSdk, 3);
  assert.ok(methods.includes("issueInvoice"));
  assert.match(readFileSync(STEP_FILES[0] as string, "utf8"), /vault\.issueInvoice\(checkoutKey, \{/);
  assert.match(readFileSync(STEP_FILES[1] as string, "utf8"), /depositAddress\(vaultId, invoiceId\)/);
  // Only the simulation plays Waybill's part, and it does so with the service's own engine and signature.
  const simulation = readFileSync("examples/integration/simulation.ts", "utf8");
  for (const real of ["packages/reconciler/src/delivery.ts", "packages/reconciler/src/webhook.ts", "packages/shop/src/sim.ts"]) assert.ok(simulation.includes(real), real);
  assert.match(simulation, /new Deliveries\(hooks, \{/);
});

test("E01 steps 1 and 2: the invoice is opened by the key given, and the link is one the pay page accepts", async () => {
  const key = Keypair.random();
  const calls: { invoicer: unknown; invoice: { asset: string; amount: bigint; expiresAt?: bigint; metaHash: Buffer } }[] = [];
  const vault = {
    issueInvoice: async (invoicer: sdk.Source, invoice: { asset: string; amount: bigint; expiresAt?: bigint; metaHash: Buffer }) => {
      calls.push({ invoicer, invoice });
      return { invoiceId: 7n, receipt: { hash: "ab".repeat(32), ledger: 1, returnValue: undefined } };
    },
  };
  const opened = await createInvoice(vault, key, { asset: ORDER.asset, amount: 25_0000000n, merchant: "Studio Laras", description: "Order 1042" }, 1_800_000_000);
  assert.equal(calls.length, 1);
  const [call] = calls as [(typeof calls)[number]];
  assert.equal(call.invoicer, key);
  assert.deepEqual([call.invoice.asset, call.invoice.amount, call.invoice.expiresAt], [ORDER.asset, 25_0000000n, 1_800_003_600n]);
  assert.deepEqual([opened.invoiceId, opened.tx], [7n, "ab".repeat(32)]);

  const checkout = checkoutLink("https://pay.example", VAULT, opened.invoiceId, opened.details);
  // The address is the SDK's, and the link is the one the app itself writes for the same invoice.
  assert.equal(checkout.address, sdk.depositAddress(VAULT, 7n));
  assert.equal(checkout.payLink, payLink(VAULT, 7n, opened.details, "https://pay.example"));
  assert.equal(checkout.invoice, "7");
  // The pay page shows the details because they hash to what the vault was given, and shows nothing once they are edited.
  const carried = Buffer.from(new URL(checkout.payLink).searchParams.get("d") as string, "base64url").toString("utf8");
  const stored = { metaHash: call.invoice.metaHash } as sdk.Invoice;
  assert.deepEqual(checkedMeta(carried, stored), { merchant: "Studio Laras", description: "Order 1042" });
  assert.equal(checkedMeta(carried.replace("1042", "1043"), stored), null);
});

test("E01 steps 3 and 4: the example reads and checks a delivery exactly as the demo shop does", () => {
  const secret = "s".repeat(64);
  const body = JSON.stringify(paid());
  const now = 1_800_000_000;
  const good = signatureHeader(secret, now, body);
  assert.equal(signedByWaybill(good, body, secret, now), true);
  assert.equal(MAX_AGE_SECONDS, SHOP_MAX_AGE);
  const cases: [string | undefined, string, string, number][] = [
    [good, body, secret, now],
    [good, body, secret, now + MAX_AGE_SECONDS],
    [good, body, secret, now + MAX_AGE_SECONDS + 1],
    [good, body, secret, now - MAX_AGE_SECONDS - 1],
    [good, `${body} `, secret, now],
    [good, body, "t".repeat(64), now],
    [good.toUpperCase(), body, secret, now],
    [good.replace("v1=", "v2="), body, secret, now],
    [`${good},v1=${"0".repeat(64)}`, body, secret, now],
    [`t=${now},v1=${"0".repeat(64)}`, body, secret, now],
    ["", body, secret, now],
    [undefined, body, secret, now],
  ];
  const verdicts = cases.map(([header, text, key, at]) => signedByWaybill(header, text, key, at));
  assert.deepEqual(verdicts, cases.map(([header, text, key, at]) => shopSigned(header, text, key, at)));
  assert.deepEqual(verdicts, [true, true, false, false, false, false, false, false, false, false, false, false]);

  // Every field is checked, as the shop checks it: a body with one field gone or bent is no event.
  assert.deepEqual(readPaidEvent(body), paid());
  const bent: Record<string, unknown>[] = [
    ...Object.keys(paid()).map((field) => Object.fromEntries(Object.entries(paid()).filter(([name]) => name !== field))),
    { ...paid(), type: "invoice.created" },
    { ...paid(), id: "abc" },
    { ...paid(), invoice: 1 },
    { ...paid(), vault: "CNOTAVAULT" },
    { ...paid(), asset: paid().payout },
    { ...paid(), amount: "1.5" },
    { ...paid(), net: -1 },
    { ...paid(), payout: "nobody" },
    { ...paid(), ledger: 1.5 },
    { ...paid(), tx: "…" },
    { ...paid(), paidAt: "yesterday" },
  ];
  for (const one of bent) {
    assert.equal(readPaidEvent(JSON.stringify(one)), null, JSON.stringify(one));
    assert.equal(shopReads(JSON.stringify(one)), null);
  }
  for (const text of ["", "null", "[]", "{", '"invoice.paid"']) assert.equal(readPaidEvent(text), null, text);
  // A field the service does not send does not ride into what the shop keeps.
  assert.deepEqual(readPaidEvent(JSON.stringify({ ...paid(), download: "https://files.example/x" })), paid());
});

test("E01 steps 5 and 6: one entitlement per order, written before it counts, and never a second", () => {
  const order: Order = { ...ORDER, entitlement: null };
  const granted: Order = { ...ORDER, entitlement: { event: paid().id, grantedAt: "2026-01-05T09:00:05.000Z", received: 1 } };
  assert.equal(decide(order, VAULT, paid()), "grant");
  assert.equal(decide(granted, VAULT, paid()), "duplicate");
  // An order is paid for once, whichever event says so again.
  assert.equal(decide(granted, VAULT, paid({ id: "9-9" })), "duplicate");
  assert.equal(decide(undefined, VAULT, paid()), "no-order");
  for (const other of [paid({ vault: paid().asset }), paid({ asset: VAULT }), paid({ amount: "1" })]) assert.equal(decide(order, VAULT, other), "mismatch");
  assert.equal(decide(granted, VAULT, paid({ amount: "1" })), "mismatch");

  sandbox((file, folder) => {
    const orders = new Orders(file, VAULT);
    orders.add(ORDER);
    assert.equal(orders.get("1")?.entitlement, null);
    assert.equal(orders.take(paid(), "2026-01-05T09:00:05.000Z"), "grant");
    // On disk when `take` returns: a server started anew reads it.
    const first = new Orders(file, VAULT).get("1")?.entitlement;
    assert.deepEqual(first, { event: paid().id, grantedAt: "2026-01-05T09:00:05.000Z", received: 1 });
    assert.equal(orders.take(paid(), "2026-01-05T09:01:05.000Z"), "duplicate");
    assert.equal(orders.take(paid({ id: "9-9" }), "2026-01-05T09:02:05.000Z"), "duplicate");
    // Counted, and nothing else moved: the same event, the same time of granting.
    assert.deepEqual(new Orders(file, VAULT).get("1")?.entitlement, { ...first, received: 3 });

    // An event that grants nothing is written down once, however often it comes.
    assert.equal(orders.take(paid({ invoice: "2", id: "5-0" }), "2026-01-05T09:03:00.000Z"), "no-order");
    assert.equal(orders.take(paid({ invoice: "2", id: "5-0" }), "2026-01-05T09:04:00.000Z"), "no-order");
    assert.equal(orders.take(paid({ amount: "1", id: "6-0" }), "2026-01-05T09:05:00.000Z"), "mismatch");
    const books = JSON.parse(readFileSync(file, "utf8")) as { orders: Order[]; aside: { event: string; invoice: string; why: string }[] };
    assert.deepEqual(books.aside.map((entry) => [entry.event, entry.invoice, entry.why]), [["5-0", "2", "no-order"], ["6-0", "1", "mismatch"]]);
    assert.equal(books.orders.filter((kept) => kept.entitlement !== null).length, 1);

    // A write that fails throws, and the books in memory are as they were.
    orders.add({ ...ORDER, invoice: "3" });
    rmSync(folder, { recursive: true, force: true });
    assert.throws(() => orders.take(paid({ invoice: "3", id: "7-0" }), "2026-01-05T09:06:00.000Z"));
    assert.equal(orders.get("3")?.entitlement, null);
  });
  // A file that does not parse stops the start instead of being written over.
  sandbox((file) => {
    writeFileSync(file, "{ not json");
    assert.throws(() => new Orders(file, VAULT));
    assert.equal(readFileSync(file, "utf8"), "{ not json");
  });
});

const listening = (server: Server) => new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
const stopped = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

test("E01 step 7: the answer is 204 only for what is on disk, 401 for what is not Waybill's, 503 for what could not be kept", async (t) => {
  // What the receiver says of a webhook it could not take, kept off this report.
  const complaints = t.mock.method(console, "error", () => undefined);
  const folder = mkdtempSync(join(tmpdir(), "waybill-integration-test-"));
  const file = join(folder, "orders.json");
  const secret = "s".repeat(64);
  const now = Date.parse("2026-01-05T09:00:00Z");
  const orders = new Orders(file, VAULT);
  orders.add(ORDER);
  orders.add({ ...ORDER, invoice: "2" });
  const server = createReceiver(orders, secret, () => now);
  const origin = await listening(server);
  const post = async (body: string, signature: string | null, path = "/webhook") => {
    const headers: Record<string, string> = { "Content-Type": "application/json", Connection: "close" };
    if (signature !== null) headers["Waybill-Signature"] = signature;
    const answer = await fetch(`${origin}${path}`, { method: "POST", headers, body });
    return [answer.status, answer.headers.get("retry-after")];
  };
  const sign = (body: string, key = secret, at = now / 1000) => signatureHeader(key, at, body);
  const onDisk = () => new Orders(file, VAULT);
  try {
    const body = JSON.stringify(paid());
    assert.equal((await fetch(`${origin}/webhook`, { headers: { Connection: "close" } })).status, 404);
    assert.deepEqual(await post(body, sign(body), "/elsewhere"), [404, null]);
    assert.deepEqual(await post("x".repeat(5000), sign("x".repeat(5000))), [413, null]);
    // Not Waybill's: no signature, another secret, too old. Nothing changed.
    assert.deepEqual(await post(body, null), [401, null]);
    assert.deepEqual(await post(body, sign(body, "t".repeat(64))), [401, null]);
    assert.deepEqual(await post(body, sign(body, secret, now / 1000 - MAX_AGE_SECONDS - 1)), [401, null]);
    assert.equal(onDisk().get("1")?.entitlement, null);
    assert.deepEqual((JSON.parse(readFileSync(file, "utf8")) as { aside: unknown[] }).aside, []);
    // Signed, and no event this shop acts on: acknowledged, and nothing changed.
    assert.deepEqual(await post('{"type":"ping"}', sign('{"type":"ping"}')), [204, null]);
    assert.equal(onDisk().get("1")?.entitlement, null);
    // The event: by the time the answer is here, the entitlement is in the file.
    assert.deepEqual(await post(body, sign(body)), [204, null]);
    assert.deepEqual(onDisk().get("1")?.entitlement, { event: paid().id, grantedAt: "2026-01-05T09:00:00.000Z", received: 1 });
    assert.deepEqual(await post(body, sign(body)), [204, null]);
    assert.equal(onDisk().get("1")?.entitlement?.received, 2);
    // The disk goes away: a good event is answered 503, to be brought again, and nothing is granted in memory either.
    rmSync(folder, { recursive: true, force: true });
    const second = JSON.stringify(paid({ invoice: "2", id: "8-0" }));
    assert.deepEqual(await post(second, sign(second)), [503, "5"]);
    assert.equal(orders.get("2")?.entitlement, null);
    // Only that one was not taken, and the shop's own log has the reason.
    assert.equal(complaints.mock.callCount(), 1);
    assert.match(String(complaints.mock.calls[0]?.arguments.join(" ")), /^A webhook was not taken: ENOENT/);
  } finally {
    await stopped(server);
    rmSync(folder, { recursive: true, force: true });
  }
  // The example writes the answer after the write, and has no other 2xx for an event.
  const source = readFileSync(STEP_FILES[6] as string, "utf8");
  assert.ok(source.indexOf("orders.take(event") < source.lastIndexOf("response.writeHead(204)"));
  assert.ok(source.indexOf("signedByWaybill(") < source.indexOf("readPaidEvent(body)"));
});

test("E01 smoke: the seven files and the service's delivery engine, end to end on this machine", () => {
  const [unanswered, delivered, duplicate, forged] = REPORT.arrivals as [Report["arrivals"][number], Report["arrivals"][number], Report["arrivals"][number], Report["arrivals"][number]];
  assert.deepEqual(REPORT.arrivals.map((arrival) => [arrival.what, arrival.status, arrival.entitlements, arrival.received]), [
    ["unanswered", null, 0, 0],
    ["delivered", 204, 1, 1],
    ["duplicate", 204, 1, 2],
    ["forged", 401, 1, 2],
  ]);
  // The engine's own signature passes the example's check, and the shop's; the forged copy passes neither.
  for (const arrival of [unanswered, delivered, duplicate]) {
    const at = Number(/^t=(\d+),/.exec(arrival.signature)?.[1]);
    assert.equal(signedByWaybill(arrival.signature, arrival.body, REPORT.secret, at), true, arrival.what);
    assert.equal(shopSigned(arrival.signature, arrival.body, REPORT.secret, at), true);
  }
  const forgedAt = Number(/^t=(\d+),/.exec(forged.signature)?.[1]);
  assert.equal(signedByWaybill(forged.signature, forged.body, REPORT.secret, forgedAt), false);
  // One event throughout: the duplicate is the same body under a later time and another signature.
  assert.equal(new Set(REPORT.arrivals.map((arrival) => arrival.body)).size, 1);
  assert.notEqual(duplicate.signature, delivered.signature);
  assert.deepEqual(readPaidEvent(delivered.body), shopReads(delivered.body));
  assert.equal(readPaidEvent(delivered.body)?.invoice, REPORT.checkout.invoice);
  assert.equal(REPORT.checkout.address, sdk.depositAddress(VAULT, 1n));
  // The engine waited as long as it says it does, and the stored order is the one a restart reads.
  assert.equal(unanswered.retryInSeconds, HOOK_RETRY_MS / 1000);
  assert.equal(delivered.at - unanswered.at, HOOK_RETRY_MS / 1000);
  assert.deepEqual(REPORT.stored.entitlement, { event: readPaidEvent(delivered.body)?.id, grantedAt: "2026-01-05T09:00:05.000Z", received: 2 });
  // The run checks itself before anyone is told of it: a report in which a request ended another way is refused.
  assert.doesNotThrow(() => expectRun(REPORT));
  const bent = (change: (report: Report) => void) => {
    const copy = structuredClone(REPORT);
    change(copy);
    return () => expectRun(copy);
  };
  assert.throws(bent((report) => ((report.arrivals[2] as Report["arrivals"][number]).entitlements = 2)), /duplicate: expected/);
  assert.throws(bent((report) => ((report.arrivals[3] as Report["arrivals"][number]).status = 204)), /forged: expected/);
  assert.throws(bent((report) => ((report.arrivals[1] as Report["arrivals"][number]).status = 503)), /delivered: expected/);
  assert.throws(bent((report) => void report.arrivals.pop()), /other requests than expected/);
  assert.throws(bent((report) => (report.stored.entitlement = null)), /does not hold one entitlement/);
  assert.match(readFileSync("examples/integration/simulation.ts", "utf8"), /expectRun\(report\);\s*return report;/);
  // It reached nothing but this machine: the try that found nobody, and the connection the other requests shared.
  assert.ok(dialled.length >= 2);
  assert.deepEqual([...new Set(dialled)], ["127.0.0.1"]);
});

test("E01 the recording the guide ships is this run, made again, and what the guide says about retries is what the engine does", () => {
  assert.deepEqual(JSON.parse(readFileSync(SHIPPED, "utf8")), recordingOf(REPORT));
  assert.deepEqual(RECORDED_RUN, shippedRun());
  assert.equal(readFileSync(SHIPPED, "utf8"), `${JSON.stringify(recordingOf(REPORT), null, 2)}\n`);

  const timeout = Number(/const TIMEOUT_MS = (\d+);/.exec(readFileSync("packages/reconciler/src/webhook.ts", "utf8"))?.[1]);
  const [first, last, patience] = [HOOK_RETRY_MS / 1000, HOOK_RETRY_MAX_MS / 60_000, timeout / 1000];
  const said = (lang: "en" | "id") => {
    const blocks = section(lang).blocks;
    const lists = blocks.flatMap((block) => ("list" in block ? [block.list] : []));
    return (lists[lists.length - 1] as string[])[0] as string;
  };
  assert.ok(said("en").includes(`within ${patience} seconds is tried again: after ${first} seconds, then twice as long each time, up to ${last} minutes`), said("en"));
  assert.ok(said("id").includes(`dalam ${patience} detik dicoba lagi: setelah ${first} detik, lalu dua kali lebih lama tiap kali, sampai jeda ${last} menit`), said("id"));
  assert.equal(MAX_AGE_SECONDS, 5 * 60);
  for (const [lang, words] of [["en", "older than five minutes"], ["id", "lebih tua dari lima menit"]] as const) {
    assert.ok(section(lang).blocks.some((block) => "p" in block && block.p.includes(words)), words);
  }
  // The table of answers is the one the example's server gives.
  const answers = (lang: "en" | "id") => section(lang).blocks.flatMap((block) => ("table" in block ? block.table.rows.map(([code]) => code) : []));
  const statuses = [...readFileSync(STEP_FILES[6] as string, "utf8").matchAll(/writeHead\((\d{3})/g)].map(([, status]) => status);
  for (const lang of ["en", "id"] as const) assert.deepEqual(answers(lang), ["`204`", "`401`", "`413`", "`503`"]);
  assert.deepEqual([...new Set(statuses)].sort(), ["204", "401", "404", "413", "503"]);
});

// --- E02 ------------------------------------------------------------------------------------

test("E02 the guide shows one delivery and one duplicate of it, sanitized, and the one entitlement they left on disk", () => {
  const run = shippedRun();
  const made = samples(FILES, VAULT, "http://localhost:5173", "en");
  const normal = made.deliveryNormal?.text as string;
  const again = made.deliveryDuplicate?.text as string;
  const blocks = shown(PAGE);
  for (const sample of [normal, again, made.storedOrder?.text, made.checkoutAnswer?.text]) assert.ok(blocks.includes(sample as string));
  // The normal case and the duplicate: the same event and the same answer, under another time.
  const [delivered, duplicate] = [run.deliveries[1], run.deliveries[2]] as [Run["deliveries"][number], Run["deliveries"][number]];
  assert.deepEqual([delivered.kind, duplicate.kind], ["delivered", "duplicate"]);
  assert.equal(normal, `${requestText(run, delivered)}\n\n→ 204 No Content`);
  assert.equal(again, `${requestText(run, duplicate)}\n\n→ 204 No Content`);
  assert.equal(normal.replace(/t=\d+/, ""), again.replace(/t=\d+/, ""));
  assert.ok(duplicate.signedAt > delivered.signedAt);
  assert.ok(normal.includes(`"id": "${run.event.id}"`) && normal.includes('"type": "invoice.paid"'));
  // The body has every field the service sends, in its order, so the shape is the real one.
  assert.deepEqual([...bodyText(run.event).matchAll(/^ {2}"(\w+)":/gm)].map(([, field]) => field), Object.keys(paid()));
  // One entitlement, stored once, whose event arrived twice.
  const stored = JSON.parse(made.storedOrder?.text as string) as Order;
  assert.deepEqual(stored, { ...ORDER, entitlement: { event: run.event.id, grantedAt: "2026-01-05T09:00:05.000Z", received: 2 } });
  assert.deepEqual(run.deliveries.map((delivery) => delivery.entitlements), [0, 1, 1, 1]);
  assert.equal(storedText(run), JSON.stringify(REPORT.stored, null, 2));
  assert.deepEqual(JSON.parse(made.checkoutAnswer?.text as string), REPORT.checkout);

  // It is labelled as what it is, in both languages, next to the payload.
  for (const [lang, words] of [["en", "sanitized and cannot be used to check a real signature"], ["id", "sudah disanitasi dan tidak bisa dipakai untuk memeriksa tanda tangan asli"]] as const) {
    const blocksOf = section(lang).blocks;
    const at = blocksOf.findIndex((block) => "code" in block && block.code === "deliveryNormal");
    const label = blocksOf[at + 1] as Block;
    assert.ok("note" in label && label.warn === true && label.note.includes(words), lang);
  }
  assert.ok(plain(PAGE).includes("This payload is sanitized and cannot be used to check a real signature."));
  assert.ok(made.deliveryNormal?.label === en("play.sample.request") && /sanitized/.test(en("play.sample.request")));
  // And the label is true: what is shown passes neither the reader nor the check of a signature.
  assert.equal(readPaidEvent(bodyText(run.event)), null);
  const header = /Waybill-Signature: (.*)/.exec(normal)?.[1] as string;
  assert.equal(header, `t=${delivered.signedAt},v1=${NO_SIGNATURE}`);
  assert.equal(signedByWaybill(header, bodyText(run.event), REPORT.secret, delivered.signedAt), false);
});

test("E02 nothing of the run that is not public is in the recording or on the page", () => {
  const file = readFileSync(SHIPPED, "utf8");
  const page = plain(PAGE);
  const sent = paid();
  const secrets = [REPORT.secret, sent.payout, sent.tx, ...REPORT.arrivals.map((arrival) => /v1=([0-9a-f]{64})/.exec(arrival.signature)?.[1] as string)];
  assert.equal(secrets.filter((one) => typeof one === "string" && one.length >= 56).length, 7);
  for (const text of [file, page, JSON.stringify(recordingOf(REPORT))]) {
    for (const one of secrets) assert.ok(!text.includes(one), `${one.slice(0, 8)}… is public`);
  }
  // Nothing in the recording is long enough to be a key, a signature or a transaction hash, and it names no network.
  assert.doesNotMatch(file, /[0-9a-f]{64}/i);
  assert.doesNotMatch(file, /"(secret|signature|body|payout|tx|payer|url|headers)"/);
  assert.equal(shippedRun().ledger, "fixture");
  assert.doesNotMatch(file, /testnet|mainnet|stellar\.org|https:/i);
  // The vault is nobody's: not the example vault, not the demo shop's, not one of the deployment manifest's.
  const real = readFileSync("deployments/testnet.json", "utf8") + readFileSync("web/lib/config.ts", "utf8");
  assert.ok(!real.includes(VAULT));
  assert.equal(shippedRun().event.vault, VAULT);
});

test("E02 a recording that carries more than it may, or does not hang together, is refused whole", () => {
  const good = () => JSON.parse(readFileSync(SHIPPED, "utf8")) as Record<string, any>;
  assert.equal(parseRun(good()).ok, true);
  const refused = (change: (raw: Record<string, any>) => void, says: RegExp) => {
    const raw = good();
    change(raw);
    const read = parseRun(raw);
    assert.equal(read.ok, false, String(says));
    if (!read.ok) assert.match(read.problem, says);
  };
  refused((raw) => (raw.secret = "x"), /may not carry: secret/);
  refused((raw) => (raw.event.payout = paid().payout), /may not carry: payout/);
  refused((raw) => (raw.event.tx = paid().tx), /may not carry: tx/);
  refused((raw) => (raw.deliveries[1].signature = "t=1,v1=00"), /may not carry: signature/);
  refused((raw) => (raw.deliveries[1].body = "{}"), /may not carry: body/);
  refused((raw) => (raw.stored.download = "/files/1"), /may not carry: download/);
  refused((raw) => (raw.stored.entitlement.token = "x"), /may not carry: token/);
  refused((raw) => (raw.checkout.payLink = `${raw.checkout.payLink}&k=${"a".repeat(64)}`), /looks like a key/);
  refused((raw) => (raw.checkout.payLink = "https://waybill.example/pay/?vault=x&id=1"), /checkout's link/);
  refused((raw) => (raw.schema = "waybill-integration-run/2"), new RegExp(RUN_SCHEMA));
  refused((raw) => (raw.ledger = "testnet"), /other than a fixture/);
  refused((raw) => delete raw.stored, /lacks stored/);
  refused((raw) => (raw.deliveries = []), /not a short list/);
  refused((raw) => (raw.deliveries[0].status = 204), /does not fit its kind/);
  refused((raw) => (raw.deliveries[1].status = null), /does not fit its kind/);
  refused((raw) => (raw.deliveries[1].kind = "lost"), /of no kind/);
  refused((raw) => (raw.deliveries[1].entitlements = -1), /not a count/);
  refused((raw) => (raw.stored.entitlement.event = "9-9"), /for another event/);
  refused((raw) => (raw.checkout.invoice = "2"), /not about the same invoice/);
  refused((raw) => (raw.event.amount = 100000000), /event's amount/);
  for (const nothing of [null, undefined, [], "run", 4]) assert.equal(parseRun(nothing).ok, false);

  // With no recording, the guide says so where the recording would be, and the rest of the guide is as it was.
  const drawn = renderToStaticMarkup(React.createElement(Docs, { files: FILES, run: null }));
  const without = plain(drawn);
  const notes = without.split(en("play.unreadable").replace(/`/g, "").slice(0, 60)).length - 1;
  assert.equal(notes, 5);
  assert.ok(!without.includes('class="play"'));
  for (const key of [...STEPS, "webhook", "checkout"] as const) assert.ok(shown(drawn).includes(FILES[key]), key);
  const made = samples(FILES, VAULT, "http://localhost:5173", "en", null);
  assert.deepEqual([made.checkoutAnswer, made.deliveryNormal, made.deliveryDuplicate, made.storedOrder], [null, null, null, null]);
  assert.equal(made.runIntegration?.text, "npm install\nnpm run demo:integration");
});

test("E02 the replay shows what the recording holds at each request, and neither sends nor asks for anything", () => {
  const run = shippedRun();
  const total = run.deliveries.length;
  let state: Replay = REPLAY_START;
  const seen = [replayView(run, state)];
  for (let step = 0; step < total + 2; step += 1) {
    state = replay(state, "next", total);
    seen.push(replayView(run, state));
  }
  assert.equal(state.sent, total);
  assert.deepEqual(seen.map((view) => [view.log.length, view.received, view.entitlements, view.next?.kind ?? null]), [
    [0, 0, 0, "unanswered"],
    [1, 0, 0, "delivered"],
    [2, 1, 1, "duplicate"],
    [3, 2, 1, "forged"],
    [4, 2, 1, null],
    [4, 2, 1, null],
    [4, 2, 1, null],
  ]);
  assert.deepEqual(replay(state, "reset", total), REPLAY_START);
  assert.deepEqual(replayView(run, { sent: 99 }).log.length, total);
  assert.deepEqual(replayView(run, { sent: -3 }).log.length, 0);
  // What a request did is read off the disk before and after it, not off its name.
  assert.deepEqual(run.deliveries.map((_, index) => effectOf(run, index)), ["nothing-reached", "granted", "counted", "refused"]);
  const renamed: Run = { ...run, deliveries: run.deliveries.map((delivery, index) => (index === 2 ? { ...delivery, received: 1 } : delivery)) };
  assert.equal(effectOf(renamed, 2), "unchanged");
  assert.deepEqual(run.deliveries.map(answerText), [null, "204 No Content", "204 No Content", "401 Unauthorized"]);
  assert.equal(exchangeText(run, "unanswered"), null);
  // The order on disk at each point: no entitlement, then one, then the same one counted again.
  const disk = [null, ...run.deliveries].map((delivery) => (JSON.parse(diskText(run, delivery)) as Order).entitlement);
  assert.deepEqual(disk.map((entitlement) => entitlement?.received ?? null), [null, null, 1, 2, 2]);
  assert.deepEqual(new Set(disk.filter((one) => one !== null).map((one) => `${one?.event}|${one?.grantedAt}`)).size, 1);

  const draw = (sent: number) => plain(renderToStaticMarkup(React.createElement(ReplayPanel, { run, state: { sent }, onAction: () => undefined })));
  const start = draw(0);
  assert.ok(start.includes(en("play.empty")) && start.includes(en("play.send.unanswered")) && !start.includes('class="play__log"'));
  assert.match(start, /<button type="button" class="btn btn--ghost btn--small" disabled="">/);
  for (const label of [en("lab.src.replay"), en("lab.src.ledger"), en("play.src.sanitized"), en("play.clock")]) assert.ok(start.includes(label), label);
  const panels = [1, 2, 3, 4].map(draw);
  const words = (panel: string, key: string, vars: Record<string, number> = {}) => panel.includes(en(key).replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name])));
  assert.ok(words(panels[0] as string, "play.effect.nothing-reached", { wait: 5 }) && (panels[0] as string).includes(en("play.noAnswer")));
  assert.ok(words(panels[1] as string, "play.effect.granted") && (panels[1] as string).includes("204 No Content"));
  assert.ok(words(panels[2] as string, "play.effect.counted") && words(panels[2] as string, "play.kind.duplicate"));
  assert.ok(words(panels[3] as string, "play.effect.refused") && (panels[3] as string).includes("401 Unauthorized") && (panels[3] as string).includes(en("play.done")));
  assert.match(panels[3] as string, /<button type="button" class="btn btn--blue btn--small" disabled="">/);
  // The three numbers on the panel are the recording's at that request, said in words beside them.
  const meter = (panel: string) => [...panel.matchAll(/<dd>(\d+)<\/dd>/g)].map(([, number]) => Number(number));
  assert.deepEqual(panels.map(meter), [[1, 0, 0], [2, 1, 1], [3, 2, 1], [4, 2, 1]]);
  for (const panel of [start, ...panels]) {
    // A status a screen reader hears, real buttons, and nothing to type into or to follow.
    assert.match(panel, /<p class="play__status" role="status">[^<]+<\/p>/);
    assert.doesNotMatch(panel, /<input|<textarea|<select|<form|<a |contenteditable/);
    assert.doesNotMatch(panel, /[0-9a-f]{64}/);
  }
  // The guide says so of the replay, and of no more than the replay: a host may add a script of its own to the page it serves.
  for (const [lang, words] of [["en", "The replay sends no request and asks for no secret."], ["id", "Putar ulang ini tidak mengirim permintaan apa pun dan tidak meminta secret."]] as const) {
    const at = section(lang).blocks.findIndex((block) => "replay" in block);
    const before = section(lang).blocks[at - 1] as Block;
    assert.ok("p" in before && before.p.endsWith(words), lang);
    for (const one of GUIDE[lang].sections) {
      for (const block of one.blocks) assert.doesNotMatch(JSON.stringify(block), /this page sends nothing|halaman ini tidak mengirim/i, one.id);
    }
  }
  // The page that holds it asks for nothing either, and the replay's code can reach nothing.
  assert.doesNotMatch(PAGE, /<input|<textarea|<select|<form/);
  const model = readFileSync("web/lib/integration.ts", "utf8");
  const view = readFileSync("web/components/integration.tsx", "utf8");
  assert.doesNotMatch(model, /^import /m);
  assert.deepEqual([...view.matchAll(/from "([^"]+)";/g)].map(([, from]) => from), ["react", "../hooks/language.tsx", "../lib/integration.ts"]);
  for (const source of [model, view]) assert.doesNotMatch(source, /fetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|localStorage|location\.|navigator\./);
  // The guide's page takes the examples as text from the build and never bundles them, or anything of Node's.
  const docs = readFileSync("web/components/docs.tsx", "utf8");
  assert.doesNotMatch(docs + view + model, /examples\/integration\/[\w-]+\.ts"|from "node:|packages\/reconciler|packages\/shop/);
});

// --- E03 ------------------------------------------------------------------------------------

test("E03 copy puts the sample on the clipboard, and when the browser refuses it selects the code and says so", async () => {
  const taken: string[] = [];
  const clipboard = { writeText: async (text: string) => void taken.push(text) };
  const refuses = { writeText: async () => Promise.reject(new DOMException("Write permission denied.", "NotAllowedError")) };
  let asked = 0;
  const fallback = (works: boolean) => () => {
    asked += 1;
    return works;
  };
  assert.equal(await copyText(FILES.step4, clipboard, fallback(false)), "copied");
  assert.deepEqual([taken, asked], [[FILES.step4], 0]);
  // Refused: the old way gets one try, and its answer is the answer.
  assert.equal(await copyText("x", refuses, fallback(true)), "copied");
  assert.equal(await copyText("x", refuses, fallback(false)), "manual");
  assert.equal(asked, 2);
  // No clipboard at all (a page that is not secure), and an old way that throws.
  assert.equal(await copyText("x", undefined, fallback(true)), "copied");
  assert.equal(await copyText("x", undefined, () => { throw new Error("no selection"); }), "manual");
  assert.equal(taken.length, 1);

  // Every sample of the guide has that button: it copies the sample's own text, and a refusal is said aloud next to the code.
  const docs = readFileSync("web/components/docs.tsx", "utf8");
  assert.match(docs, /copyText\(sample\.text, navigator\.clipboard, \(\) => selectAndCopy\(shown\.current\)\)/);
  assert.match(docs, /range\.selectNodeContents\(node\);/);
  assert.match(docs, /<p className="code__manual" role="status">\s*\{state === "manual" \? t\("docs\.copy\.manual"\) : ""\}/);
  assert.doesNotMatch(docs, /CopyButton|clipboard blocked/);
  const figures = [...PAGE.matchAll(/<figure class="code">.*?<\/figure>/gs)].map(([figure]) => figure);
  assert.equal(figures.length, 23);
  for (const figure of figures) {
    assert.match(figure, /<button type="button">Copy<\/button>/);
    assert.match(figure, /<p class="code__manual" role="status"><\/p><pre tabindex="0">/);
  }
  for (const lang of ["en", "id"] as const) assert.match(STRINGS[lang]["docs.copy.manual"] as string, /Ctrl\+C/);
  // The pay page and the dashboard keep the copy button they had.
  assert.match(readFileSync("web/components/ui.tsx", "utf8"), /export function CopyButton\(/);
});

test("E03 the playground reads the same in English and Indonesian", () => {
  const shape = (block: Block): string => {
    if ("p" in block) return "p";
    if ("h3" in block) return "h3";
    if ("code" in block) return `code:${block.code}`;
    if ("note" in block) return `note:${block.warn === true}`;
    if ("list" in block) return `list:${block.list.length}:${block.ordered === true}`;
    if ("table" in block) return `table:${block.table.rows.length}`;
    return "replay";
  };
  // The whole guide, section by section and block by block.
  assert.deepEqual(GUIDE.id.sections.map((one) => [one.id, one.blocks.map(shape)]), GUIDE.en.sections.map((one) => [one.id, one.blocks.map(shape)]));
  assert.deepEqual(GUIDE.en.sections.map((one) => one.id), ["start", "link", "address", "status", "wait", "create", "checkout", "playground", "verify", "later"]);
  // In the playground, each block names the same code and links to the same places in both languages, and is translated.
  const prose = (block: Block): string[] => ("p" in block ? [block.p] : "h3" in block ? [block.h3] : "note" in block ? [block.note] : "list" in block ? block.list : "table" in block ? block.table.rows.flat() : []);
  const marks = (text: string) => [...text.matchAll(/`[^`]+`|\]\([^)]+\)/g)].map(([mark]) => mark).sort();
  const [english, indonesian] = [section("en").blocks, section("id").blocks];
  assert.equal(english.filter((block) => "h3" in block).length, 9);
  assert.equal(english.filter((block) => "replay" in block).length, 1);
  english.forEach((block, index) => {
    const [one, other] = [prose(block), prose(indonesian[index] as Block)];
    assert.deepEqual(other.map(marks), one.map(marks), `block ${index}`);
    one.forEach((text, at) => {
      if (!/^`\d+`$/.test(text)) assert.notEqual(other[at], text, `block ${index} is not translated`);
    });
  });
  assert.notEqual(section("id").title, section("en").title);
  for (const lang of ["en", "id"] as const) assert.ok(GUIDE[lang].sections[0]?.blocks.some((block) => "p" in block && block.p.includes("](#playground)")));

  // Every string the panel and the samples use is there in both languages, translated, with the same blanks to fill.
  const sources = ["web/components/integration.tsx", "web/components/docs.tsx"].map((file) => readFileSync(file, "utf8")).join("\n");
  const used = new Set<string>();
  for (const [, key] of sources.matchAll(/"((?:play|docs|lab|common)\.[\w.-]+)"/g)) used.add(key as string);
  for (const kind of ["unanswered", "delivered", "duplicate", "forged"]) for (const part of ["send", "kind"]) used.add(`play.${part}.${kind}`);
  for (const effect of ["nothing-reached", "granted", "counted", "refused", "unchanged"]) used.add(`play.effect.${effect}`);
  assert.ok(used.size >= 35, `only ${used.size} keys were found`);
  for (const key of used) {
    for (const lang of ["en", "id"] as const) assert.ok((STRINGS[lang][key] ?? "").length > 0, `${key} is missing in ${lang}`);
    if (key.startsWith("play.") || key.startsWith("docs.")) assert.notEqual(STRINGS.en[key], STRINGS.id[key], `${key} is the same text in both languages`);
    const names = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
    assert.deepEqual(names(STRINGS.id[key] as string), names(STRINGS.en[key] as string), key);
  }
  assert.deepEqual(Object.keys(STRINGS.en).filter((key) => (key.startsWith("play.") || key.startsWith("docs.")) && !used.has(key)), []);
  // No key is drawn raw: every word on the page is a word.
  assert.doesNotMatch(plain(PAGE).replace(/<pre.*?<\/pre>/gs, ""), />(play|docs|lab|common)\.[\w.-]+</);
});

test("E03 on a narrow screen the code scrolls inside its block and the replay stacks", () => {
  const css = readFileSync("web/styles/app.css", "utf8");
  const rule = (selector: string) => new RegExp(`(?:^|\\n)${selector.replaceAll(".", "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  // Long lines stay in their own block; the page itself never scrolls sideways.
  assert.match(rule(".code pre"), /overflow-x: auto;/);
  assert.match(rule(".play__wire pre"), /overflow-x: auto;/);
  assert.match(rule(".play__wire > div"), /min-width: 0;/);
  assert.match(rule(".doc"), /min-width: 0;/);
  assert.match(rule(".play__controls"), /flex-wrap: wrap;/);
  assert.match(rule(".play__head"), /flex-wrap: wrap;/);
  const narrow = /\/\* Integration playground.*?@media \(max-width: 640px\) \{(.*?)\n\}\n/s.exec(css)?.[1] ?? "";
  assert.match(narrow, /\.play__wire \{\s*grid-template-columns: 1fr;/);
  assert.match(narrow, /\.play__meter \{\s*grid-template-columns: 1fr;/);
  assert.match(narrow, /\.play__count \{\s*width: 100%;/);
  // The fallback's message takes no room while there is nothing to say.
  assert.match(css, /\.doc \.code__manual:empty \{\s*display: none;/);
});

test("E03 the quick-start runs from a clean checkout: no wallet, no key, no network, and it is the command the guide gives", () => {
  const scripts = (JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> }).scripts;
  assert.equal(scripts["demo:integration"], "tsx scripts/integration.ts");
  assert.equal(scripts["trace:integration"], `tsx scripts/integration.ts --write ${SHIPPED}`);
  for (const lang of ["en", "id"] as const) {
    const made = samples(FILES, VAULT, "http://localhost:5173", lang);
    assert.equal(made.runIntegration?.text, "npm install\nnpm run demo:integration");
    assert.equal(section(lang).blocks.findIndex((block) => "code" in block && block.code === "runIntegration"), 1);
  }
  // The guide says what this is and what it is not: a simulation, run against a fixture and not against testnet.
  for (const [lang, words] of [["en", ["This is a simulation.", "not against testnet"]], ["id", ["Ini simulasi.", "belum terhadap testnet"]]] as const) {
    const note = section(lang).blocks[2] as Block;
    assert.ok("note" in note && words.every((word) => note.note.includes(word)), lang);
  }
  // Nothing in the example or its runner reads a key from the environment, builds a client for a network or names a host.
  for (const file of [...STEP_FILES, "examples/integration/simulation.ts", "scripts/integration.ts"]) {
    const source = readFileSync(file, "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
    assert.doesNotMatch(source, /process\.env|fromSecret\(|new Chain\(|fetch\(|friendbot|https:\/\/|rpc\./, file);
  }
  assert.match(readFileSync("examples/integration/simulation.ts", "utf8"), /Keypair\.random\(\)/);

  // The command itself, as a reader runs it, with every Waybill setting and secret taken out of the environment.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/WAYBILL|SECRET|STELLAR/i.test(name)));
  const run = spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/integration.ts"], { encoding: "utf8", env, timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr);
  const told = run.stdout.split("\n");
  assert.deepEqual(told.filter((line) => /^[1-7] {2}/.test(line)).map((line) => line.slice(3, 21).trim()), [
    "create invoice",
    "checkout link",
    "receive webhook",
    "verify signature",
    "deduplicate",
    "grant entitlement",
    "confirm fulfilment",
  ]);
  assert.match(run.stdout, /first try: no answer.*entitlements on disk: 0\./);
  assert.match(run.stdout, /the same event again: answered 204\. entitlements on disk: 1, arrivals counted: 2\./);
  assert.match(run.stdout, /a copy signed with another secret: answered 401\./);
  assert.ok(told.includes("One paid invoice, four requests, one entitlement."));
  // It prints no secret and no signature, and leaves nothing behind in the checkout.
  assert.doesNotMatch(run.stdout, /[0-9a-f]{64}|v1=/);
  for (const folder of [".", "examples", "examples/integration", "scripts", "web/lib"]) {
    assert.deepEqual(readdirSync(folder).filter((name) => name === "orders.json" || name.endsWith(".tmp")), [], folder);
  }
});
