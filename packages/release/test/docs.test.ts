// The repository's own pages. A link in them leads to a file that is there and to a heading it has, every page of docs/
// can be reached from the README, and the README stays a page one reads in a few minutes. What they say of the code
// that can be held against it is: the commands, what a command ends with, the limits, the examples' ports, the ledgers the
// recordings hold, the vault's errors, the SDK's names.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";

import { SERVICE_LIMITS } from "../../../scripts/outage.ts";
import { SITE_STRINGS } from "../../../web/lib/site-strings.ts";
import { feeLimits, otherFeeLimits } from "../../reconciler/src/costs.ts";
import { smallestPart } from "../../reconciler/src/decide.ts";
import * as sdk from "../../sdk/src/index.ts";
import * as server from "../../sdk/src/server.ts";
import { unplayed } from "../../shop/src/act.ts";
import { LIMITS } from "../../shop/src/orders.ts";
import { ORDERS_ALL, ORDERS_EACH, OUTAGES_ALL, OUTAGES_EACH } from "../../shop/src/shop.ts";

const inFolder = (folder: string) => readdirSync(folder).filter((name) => name.endsWith(".md")).map((name) => `${folder}/${name}`);
const PAGES = ["README.md", "AGENTS.md", "CONTRIBUTING.md", "SECURITY.md", "CHANGELOG.md", "packages/sdk/README.md", ...inFolder("docs"), ...inFolder("deploy")];

const textOf = (page: string) => readFileSync(page, "utf8").replaceAll("\r\n", "\n");
/** A page's text without its line breaks, for a sentence that runs over one. */
const flat = (page: string) => textOf(page).replace(/\s+/g, " ");
/** A page's text without its code blocks: a `#` or a bracket in there is neither a heading nor a link. */
const prose = (page: string) => textOf(page).replace(/^```[^]*?^```/gm, "");

/** A heading's anchor, as GitHub makes it. */
const anchorOf = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replaceAll(" ", "-");
const anchorsOf = (page: string) => new Set([...prose(page).matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => anchorOf(heading as string)));

/** The links of a page that stay in this repository, pictures included: the file as seen from the root, and the heading asked for. */
function linksOf(page: string): { link: string; file: string; anchor: string | null }[] {
  return [...prose(page).matchAll(/\]\(([^()\s]+)\)/g)]
    .map(([, link]) => link as string)
    .filter((link) => !/^[a-z]+:/i.test(link))
    .map((link) => {
      const [path = "", anchor = null] = link.split("#") as [string, string?];
      return { link, file: path === "" ? page : normalize(join(dirname(page), path)).replaceAll("\\", "/"), anchor };
    });
}

test("every link between the repository's pages leads to a file that is there, and to a heading it has", () => {
  let followed = 0;
  for (const page of PAGES) {
    for (const { link, file, anchor } of linksOf(page)) {
      assert.ok(existsSync(file), `${page}: ${link} leads to no file`);
      if (anchor !== null) assert.ok(file.endsWith(".md") && anchorsOf(file).has(anchor), `${page}: ${link} leads to no heading`);
      followed += 1;
    }
  }
  assert.ok(followed >= 60, `only ${followed} links were found`);
  assert.equal(anchorOf("What `verify` can't show: a gap"), "what-verify-cant-show-a-gap");
});

// The hackathon's rules name this section, and what has to be in it: "your setup steps, any environment variables
// (no secrets) and the one command that starts your demo in a "How to run" section of your README". It was gone once,
// on 2026-12-23, when the README was made shorter. An agent opens AGENTS.md first, so it says the same near its top.
test("the README and AGENTS.md say how to run it under the heading the rules ask for", () => {
  for (const page of ["README.md", "AGENTS.md"]) {
    const section = /^## How to run\n([^]*?)^## /m.exec(textOf(page))?.[1] ?? "";
    assert.match(section, /environment variables/i, page);
    assert.match(section, /^npm install\nnpm run demo\b/m, page);
  }
  const above = textOf("AGENTS.md").split("\n").indexOf("npm run demo");
  assert.ok(above > 0 && above < 25, `the first command of AGENTS.md is on line ${above + 1}`);
});

test("the README opens with the claim, the live link and the one press, and calls new what the landing page calls new", () => {
  const opening = textOf("README.md").split("\n").slice(0, 20).join("\n");
  assert.match(opening, /^\*\*Stablecoin checkout on Stellar where a paid order ships,/m);
  assert.ok(opening.includes("https://waybill.adrianfirmansyah.com/shop/?currency=XLM&run=outage"));
  const button = /"run\.start": "([^"]+)"/.exec(textOf("web/lib/strings.ts"))?.[1];
  assert.ok(button !== undefined && opening.includes(`press **${button}**`), "the README names a button the shop does not have");
  const section = /^## What is new here\n([^]*?)^## /m.exec(textOf("README.md"))?.[1] ?? "";
  const items = section.split(/^- /m).slice(1).map((item) => item.split("\n\n")[0]?.replace(/\s+/g, " "));
  const onLanding = Object.entries(SITE_STRINGS.en).filter(([key]) => /^new\.\d$/.test(key)).map(([, said]) => said.replaceAll("’", "'").replace(/\.$/, ""));
  assert.ok(onLanding.length > 0 && items.length === onLanding.length, `${items.length} and ${onLanding.length} things are new`);
  onLanding.forEach((said, i) => assert.ok(items[i]?.startsWith(said), `the README calls new "${items[i]}", and the landing page "${said}"`));
});

test("every command the pages name is one package.json has", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  let named = 0;
  for (const page of PAGES) {
    for (const [, name] of readFileSync(page, "utf8").matchAll(/npm\s+run\s+([a-z][\w:-]*)/g)) {
      assert.ok((name as string) in scripts, `${page}: npm run ${name}`);
      named += 1;
    }
  }
  assert.ok(named >= 60, `only ${named} commands were found`);
});

/** A number that a file gives a name of its own. Those are not exported, so it is read as it stands there. */
const numberIn = (file: string, named: RegExp) => Number(named.exec(textOf(file))?.[1]?.replaceAll("_", ""));

test("what the pages say a command ends with is what it prints, and the numbers they give are the code's and the recordings'", () => {
  // The demo's rows: the second act's by its own list, the first act's as they stand in its script.
  const second = unplayed().length;
  const first = [.../new Scorecard<Promised>\(\{([^}]*)\}/.exec(textOf("scripts/demo.ts"))?.[1]?.matchAll(/^\s+\w+: "/gm) ?? []].length;
  assert.ok(first >= 4 && second >= 11, `${first} and ${second} rows`);
  for (const page of PAGES) {
    for (const [said, held, of] of textOf(page).matchAll(/\b(\d+) of (\d+) checks held/g)) {
      assert.ok(held === of && [second, first + second].includes(Number(of)), `${page}: "${said}", and the demo has ${first} and ${second} rows`);
    }
  }
  const printed: [words: string, by: string][] = [
    [" checks held", "packages/shop/src/act.ts"],
    [", on Stellar testnet, in ", "scripts/demo.ts"],
    ["Result: CONFIRMED", "packages/release/src/citations.ts"],
    ["NOT VERIFIED", "packages/release/src/deployment.ts"],
    ["VERIFIED on ", "packages/release/src/deployment.ts"],
    ["One paid invoice, four requests, one entitlement.", "scripts/integration.ts"],
    [" right to the file", "scripts/recovery.ts"],
    ["The vault itself says that each is paid.", "packages/reconciler/src/cli.ts"],
    ["No mismatches: every settlement matches a transfer", "packages/reconciler/src/report.ts"],
  ];
  const table = textOf("AGENTS.md");
  for (const [words, by] of printed) {
    assert.ok(table.includes(words.trim().replace(/, in$/, "")), `AGENTS.md no longer says "${words}"`);
    assert.ok(textOf(by).includes(words), `${by} no longer prints "${words}"`);
  }
  // What `verify` ends with when it could not judge everything. Its exit code is 0 then too, so the page has to say the words.
  const unsure = "No mismatches in the settlements that could be checked.";
  assert.ok(textOf("packages/reconciler/src/report.ts").includes(unsure) && flat("docs/verify.md").includes(unsure), unsure);
  const limits = flat("docs/limits.md");
  const { settlement, day } = feeLimits({});
  const other = otherFeeLimits({});
  for (const said of [
    `opens ${ORDERS_EACH.many} orders a day for one visitor, and ${ORDERS_ALL[0].many} an hour and ${ORDERS_ALL[1].many} a day for all`,
    `offline for ${OUTAGES_EACH.many} orders an hour for one visitor and ${OUTAGES_ALL[0].many} for all`,
    `the newest ${LIMITS.keepShipped.toLocaleString("en")} shipped ones`,
    `once there are ${LIMITS.maxUnpaid.toLocaleString("en")} of them`,
    `at most ${settlement / 10_000_000n} XLM in network fees for one settlement and ${day / 10_000_000n} for one vault in a day`,
    `in a token it does not know, any but XLM and USDC, it is ${other.settlement / 10_000_000n} XLM and ${other.day / 10_000_000n} (`,
    `in the last ${numberIn("web/lib/wallet.ts", /\bLOOK_BACK = ([\d_]+);/).toLocaleString("en")} ledgers`,
    `the newest ${numberIn("web/lib/data.ts", /\bMOST_INVOICES = ([\d_]+)n;/).toLocaleString("en")} invoices of a vault`,
    `at most ${sdk.MAX_RECORDED_EVENTS.toLocaleString("en")} events`,
  ]) {
    assert.ok(limits.includes(said), `docs/limits.md no longer says "${said}"`);
  }
  // The demo's own service may pay more than that.
  const [one, all] = [SERVICE_LIMITS.WAYBILL_MAX_SETTLE_FEE, SERVICE_LIMITS.WAYBILL_MAX_DAILY_FEES].map((xlm) => Number(xlm).toLocaleString("en"));
  for (const page of ["docs/limits.md", "docs/running.md"]) {
    assert.ok(flat(page).includes(`up to ${one} XLM in network fees for one settlement and ${all} in a day`), `${page} gives the demo's service another limit`);
  }

  // The least a part payment has to bring was a hundredth of the invoice until 2026-12-24, and half the pages said so.
  const invoice = { amount: 1_000_000n } as Parameters<typeof smallestPart>[0];
  const share = { "10": "tenth" }[String(invoice.amount / smallestPart(invoice))];
  assert.ok(share !== undefined, "the smallest part that counts is another share now: say it on every page, and name it here");
  let shares = 0;
  for (const page of [...PAGES, "web/lib/docs-content.ts"]) {
    for (const [said, of] of textOf(page).replace(/\s+/g, " ").matchAll(/\bunder an? (\w+) of (?:the|its) invoice/g)) {
      assert.equal(of, share, `${page}: "${said}"`);
      shares += 1;
    }
  }
  assert.ok(shares >= 6, `only ${shares} pages say how small a part is not counted`);

  // The guide sends a reader's shell to the port the checkout example takes.
  const port = numberIn("examples/checkout-server.ts", /process\.env\.PORT \?\? (\d+)/);
  assert.deepEqual([...textOf("web/components/docs.tsx").matchAll(/localhost:(\d+)\/orders/g)].map(([, to]) => Number(to)), [port, port]);
  for (const page of ["docs/integrate.md", "web/lib/docs-content.ts"]) assert.ok(textOf(page).includes(`port ${port}`), `${page} names another port`);

  // The recordings are added to by `npm run record`, and the table of what they hold is written by hand.
  const rows = [...textOf("docs/verify.md").matchAll(/`(C\w{3})…(\w{4})` \| (.+) UTC \| (\d+ to \d+) \|$/gm)];
  const kept = readdirSync("history").filter((name) => name.endsWith(".json"));
  assert.equal(rows.length, kept.length);
  for (const name of kept) {
    const { vault, recordedAt, ranges } = JSON.parse(readFileSync(`history/${name}`, "utf8")) as sdk.Recording;
    const at = new Date(recordedAt);
    const when = `${at.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}, ${recordedAt.slice(11, 16)}`;
    const row = rows.find(([, head = "", tail = ""]) => vault.startsWith(head) && vault.endsWith(tail));
    assert.deepEqual(row?.slice(3), [when, `${ranges[0]?.[0]} to ${ranges.at(-1)?.[1]}`], `the row of ${name} in docs/verify.md`);
  }
});

test("the pages give one number of tests", () => {
  const said = [
    ...[...textOf("README.md").matchAll(/\| `npm test` \| (\d+) tests \|/g), ...textOf("README.md").matchAll(/\b(\d+) Node and \d+ contract tests/g)],
    ...textOf("AGENTS.md").matchAll(/\| `npm test` \|.*\| (\d+) tests \|/g),
    ...textOf("docs/running.md").matchAll(/^npm test .* (\d+) tests, no network$/gm),
  ].map(([, tests]) => tests);
  assert.equal(said.length, 4);
  assert.equal(new Set(said).size, 1, `the pages say ${said.join(", ")}`);
  // The contract's are counted here: they are all in one file.
  const contract = [...textOf("contracts/invoice_vault/src/test.rs").matchAll(/^#\[test\]$/gm)].length;
  for (const page of ["README.md", "docs/running.md", "docs/status.md"]) {
    const counts = [...textOf(page).matchAll(/\b(\d+) (?:contract|unit) tests|# contract, (\d+) tests/g)].map(([, one, other]) => Number(one ?? other));
    assert.ok(counts.length > 0 && counts.every((count) => count === contract), `${page} says ${counts.join(", ")} contract tests, and there are ${contract}`);
  }
});

test("the vault's errors are the contract's, by name and number", () => {
  const named = (page: string) => [...textOf(page).matchAll(/`(\w+)` \(#(\d+)\)/g)].map(([, name, number]) => [Number(number), name] as const);
  for (const page of ["README.md", "docs/contract.md"]) {
    assert.ok(named(page).length >= 3, page);
    for (const [number, name] of named(page)) assert.equal(name, sdk.VAULT_ERRORS[number], `${page}: #${number}`);
  }
  // The contract's page lists every one of them, once.
  assert.deepEqual(named("docs/contract.md").map(([number]) => number).sort((a, b) => a - b), Object.keys(sdk.VAULT_ERRORS).map(Number));
});

test("the README's samples call what the SDK has", () => {
  const sample = /```ts\n([^]*?)```/.exec(textOf("README.md"))?.[1] ?? "";
  for (const name of ["depositAddress", "paidSince", "Chain"] as const) {
    assert.match(sample, new RegExp(`\\b${name}\\(`));
    assert.equal(typeof sdk[name], "function");
  }
  assert.match(sample, /\bverifyWebhook\(request\.headers\["waybill-signature"\], body, secret\)/);
  assert.equal(server.verifyWebhook.length, 3);
  assert.match(sample, /\bvault\.issueInvoice\(checkoutKey, \{ asset: USDC, amount: 25_0000000n, metaHash \}\)/);
  assert.equal(typeof sdk.Vault.prototype.issueInvoice, "function");
  // Three calls, each no longer than one reads at a glance.
  const calls = sample.trimEnd().split("\n\n");
  assert.equal(calls.length, 3);
  for (const call of calls) assert.ok(call.split("\n").length <= 8, call);
});

test("the README leads to every page of docs/, and leaves the detail to them", () => {
  const reached = new Set(linksOf("README.md").map(({ file }) => file));
  assert.deepEqual(inFolder("docs").filter((page) => !reached.has(page)), []);
  // A picture that no page shows is only weight.
  const shown = new Set(PAGES.flatMap(linksOf).map(({ file }) => file));
  const pictures = readdirSync("docs/images").map((name) => `docs/images/${name}`);
  assert.deepEqual(pictures.filter((picture) => !shown.has(picture)), []);
  for (const picture of pictures) assert.ok(statSync(picture).size < 200_000, `${picture} is heavy`);
  // It was 1,130 lines once, a paragraph at a time. What is long belongs in docs/, with a line here that leads to it.
  const lines = readFileSync("README.md", "utf8").split("\n").length;
  assert.ok(lines <= 230, `the README has ${lines} lines`);
});
