/**
 * Publishes an order proof: adds one to the list the page at /proof/ shows.
 * Publishing is a decision, so it is a command someone runs, never something
 * the shop's server does by itself. deploy/PROOF.md is the way from a
 * shipped order to a proof on the site.
 *
 *   npm run proof:publish -- --fixture
 *       The simulated example, made again: a shop and Waybill's sender run
 *       on this machine over a vault made of fixtures. No network.
 *
 *   npm run proof:publish -- --ledger --vault <C…> --invoice <n>
 *       An invoice no shop order stands behind: a proof of the ledger alone.
 *       Reads the invoice from testnet to learn its asset. Sends nothing.
 *
 *   node node_modules/tsx/dist/cli.mjs scripts/proof.ts --state <folder> --order <order id> --out <list>
 *       A shipped order of a shop, from the shop's own files. Reads
 *       shop.json for the vault's id and the orders file for the order;
 *       asks no network and sends nothing. Refuses an order that is not
 *       shipped, and one whose stored paid event names another vault,
 *       invoice, asset or amount than the state and the order. The order's
 *       id is hashed into the proof's id and appears nowhere in what this
 *       prints or writes. Nothing of a state file that does not read is
 *       printed. Run it without npm: npm prints a script's arguments before
 *       running it and keeps them in its debug log, the order's id with them.
 *
 *   npm run proof:publish -- --check <proof id> [--out <list>]
 *       The check the proof page makes, from the command line: reads the
 *       proof's ledger side from Stellar testnet's RPC, read-only (a
 *       simulated proof reads its fixture and no network), prints the three
 *       verdicts, where each side was read and every check, and exits 0 only
 *       when nothing holds the proof back from being published (`holdsOf`).
 *       It reads the RPC alone, never the service's recording, so a proof
 *       whose events the RPC has dropped exits 1. Writes nothing.
 *
 *   npm run proof:publish -- --take <proof id> --from <list> [--out <list>]
 *       One proof out of another list, such as a candidate prepared where
 *       the shop's state is: read with the same strict reader, written with
 *       the same writer. Every other proof stays as it was.
 *
 *   npm run proof:publish -- --remove <proof id>
 *
 * `--out <file>` names another list than web/lib/proofs.json, which is the
 * only one the site shows. The list is written through the reader the page
 * uses: a proof it would refuse cannot be written.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { Chain, Vault } from "../packages/sdk/src/index.ts";
import { playForProof } from "../packages/shop/src/lab.ts";
import { orderView, readOrders } from "../packages/shop/src/orders.ts";
import { parseProofs, PROOF_ID, type OrderProof, type Proofs } from "../packages/shop/src/proof.ts";
import { emptyProofs, EXAMPLE, fixtureProof, ledgerProof, orderProof, proofsText, publishProblem, withProof } from "../packages/shop/src/publish.ts";
import { holdsOf, type PublicReceipt } from "../web/lib/proof.ts";

/** The list the site is built with. */
const SITE = "web/lib/proofs.json";

const { values } = parseArgs({
  options: {
    fixture: { type: "boolean", default: false },
    ledger: { type: "boolean", default: false },
    vault: { type: "string" },
    invoice: { type: "string" },
    state: { type: "string" },
    order: { type: "string" },
    check: { type: "string" },
    take: { type: "string" },
    from: { type: "string" },
    remove: { type: "string" },
    out: { type: "string", default: SITE },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * A list of proofs from a file. The reader's reasons name fields, never what
 * is in them; a file that is not JSON at all is not quoted either, because
 * the parser's own message repeats part of it.
 */
function listIn(file: string): Proofs {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    fail(`${file} cannot be read: it is not there, or not a file this user may read. Nothing was written.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    fail(`${file} is not a list of proofs: it does not read as JSON. Nothing was written.`);
  }
  try {
    return parseProofs(raw);
  } catch (error) {
    fail(`${file} is not a list of proofs: ${error instanceof Error ? error.message : "it does not read"}. Nothing was written.`);
  }
}

/**
 * One of the shop's state files, read by `read`. A state file holds keys and
 * the orders' own ids, so when it does not read nothing of it is printed:
 * not the parser's message, which quotes the text around the fault.
 */
function stateFile<T>(folder: string, name: string, read: (text: string) => T): T {
  let text: string;
  try {
    text = readFileSync(join(folder, name), "utf8");
  } catch {
    fail(`${name} cannot be read in that folder. Nothing was written.`);
  }
  try {
    return read(text);
  } catch {
    fail(`${name} in that folder does not read: it is damaged, or not the shop's. Nothing of it is printed, and nothing was written.`);
  }
}

const PROBLEMS: Record<NonNullable<ReturnType<typeof publishProblem>>, string> = {
  "not-shipped": "That order is not shipped. Only a shipped order is published.",
  "no-event": "That order's paid event does not read. Nothing was written.",
  "other-vault": "That order's paid event names another vault than this folder's shop.json: the two files are not of one set-up. Nothing was written.",
  "other-invoice": "That order's paid event names another invoice than the order. Nothing was written.",
  "other-asset": "That order's paid event names another asset than the order. Nothing was written.",
  "other-amount": "That order's paid event names another amount than the order. Nothing was written.",
};

const HOLDS = {
  "ledger-differs": "something read from the ledger differs from what the proof says",
  "merchant-differs": "the shop's record differs from the vault's invoice or its paid event",
  "deployment-differs": "the vault runs other code than the deployment manifest says",
  "ledger-not-paid": "the ledger does not show the invoice paid, so there is no payment to prove",
  "ledger-unchecked": "the ledger could not be read whole: a read failed, or the events are older than the RPC serves",
  "merchant-unchecked": "the shop's record could not be held against the vault's own paid event",
} as const;

const ARCHIVE = {
  "not-needed": "not needed: the RPC reaches back to the invoice's creation",
  used: "used for the ledgers the RPC no longer serves",
  "no-cover": "read, and it holds nothing about this invoice older than the RPC serves",
  unavailable: "needed, and not read: this command reads the RPC alone",
  none: "needed, and none was offered",
} as const;

/** Where a receipt says each side was read from, as lines for the terminal: ledger numbers and times only. */
function readingLines(receipt: PublicReceipt): string[] {
  const { rpc, archive, gaps, fromArchive, merchantSnapshotAt } = receipt.reading;
  const lines: string[] = [];
  if (receipt.basis === "fixture") lines.push("Ledger: the proof's own fixture; no network was read.");
  else if (rpc === null) lines.push(`Ledger: the invoice's events could not be read from testnet's RPC at ${receipt.checkedAt}.`);
  else lines.push(`Ledger: read again from testnet's RPC at ${receipt.checkedAt}, ledgers ${rpc[0]}–${rpc[1]}.`);
  if (archive !== null) {
    const held = archive.ranges.length === 0 ? "" : ` (it holds ledgers ${archive.ranges.map(([from, to]) => `${from}–${to}`).join(", ")}, last added ${archive.recordedAt ?? "at an unknown time"})`;
    lines.push(`Recording: ${ARCHIVE[archive.state]}${held}.`);
  }
  if (fromArchive.length > 0) lines.push(`From the recording: the events of ledgers ${fromArchive.join(", ")}.`);
  for (const [from, to] of gaps) lines.push(`Read by nobody: ledgers ${from}–${to}.`);
  if (merchantSnapshotAt !== null) lines.push(`Merchant record: a snapshot made ${merchantSnapshotAt}, not read again.`);
  return lines;
}

const file = values.out;
const site = resolve(file) === resolve(SITE);
const published = existsSync(file) ? listIn(file) : emptyProofs();

if (values.check !== undefined) {
  if (!PROOF_ID.test(values.check)) fail("That is not a proof's id.");
  const proof = published.proofs.find((one) => one.id === values.check);
  if (proof === undefined) fail(`No proof in ${file} has that id.`);
  // The page's own reads and check, the same function the proof page calls. They only read; nothing is
  // sent or signed. Its module bundles the site's list and manifest as JSON, which the command's own
  // type check does not load, so it is imported by name at run time.
  // The page also asks the service for its recording of what the RPC no longer serves, at the address
  // in NEXT_PUBLIC_WAYBILL_API or else its own origin. A command has no origin, so with that unset the
  // request fails before it leaves and no recording is used. It is cleared here, before the module that
  // reads it is loaded, so a value left in the shell cannot make this check rest on a recording.
  delete process.env.NEXT_PUBLIC_WAYBILL_API;
  const { checkProof } = (await import(String("../web/lib/proof-read.ts"))) as { checkProof: (proof: OrderProof) => Promise<PublicReceipt> };
  const receipt = await checkProof(proof);
  const where = proof.basis === "fixture" ? "its own fixture, no network" : proof.network;
  console.log(`Proof ${proof.id}: invoice ${proof.invoice} of ${proof.vault}, checked against ${where} at ${receipt.checkedAt}.`);
  for (const layer of ["ledger", "merchant", "deployment"] as const) console.log(`  ${layer.padEnd(11)} ${receipt.verdicts[layer]}`);
  for (const line of readingLines(receipt)) console.log(`  ${line}`);
  if (proof.basis !== "fixture") console.log("  This command reads testnet's RPC alone. The site also asks the service for its recording of the ledgers the RPC has dropped.");
  for (const check of receipt.checks) {
    const differs = check.expected === null && check.found === null ? "" : `: claimed ${check.expected ?? "nothing"}, read ${check.found ?? "nothing"}`;
    console.log(`    ${check.layer.padEnd(11)} ${check.key.padEnd(14)} ${check.status.padEnd(12)}${check.source ?? ""}${check.why === null ? "" : ` (${check.why})`}${differs}`);
  }
  console.log(`  ${receipt.coverage.agree} of ${receipt.coverage.checks} checks agree, ${receipt.coverage.differ} differ, ${receipt.coverage.unchecked} unchecked.`);
  console.log("  The release's signature is not checked here: npm run verify:deployment -- --strict checks it.");
  const holds = holdsOf(receipt);
  if (holds.length === 0) console.log("Nothing holds this proof back from being published.");
  else console.log(`Do not publish it: ${holds.map((hold) => HOLDS[hold]).join("; ")}.`);
  process.exit(holds.length === 0 ? 0 : 1);
}

let next = published;
let proof: OrderProof | null = null;
if (values.remove !== undefined) {
  if (!PROOF_ID.test(values.remove)) fail("That is not a proof's id.");
  if (!published.proofs.some((one) => one.id === values.remove)) fail("No published proof has that id.");
  next = { ...published, proofs: published.proofs.filter((one) => one.id !== values.remove) };
} else if (values.take !== undefined) {
  if (!PROOF_ID.test(values.take)) fail("That is not a proof's id.");
  if (values.from === undefined) fail("--take needs --from <the list it is in>.");
  if (resolve(values.from) === resolve(file)) fail("--from names the list that would be written. Take the proof from another one.");
  const found = listIn(values.from).proofs.find((one) => one.id === values.take);
  if (found === undefined) fail(`No proof in ${values.from} has that id.`);
  proof = found;
} else if (values.fixture) {
  const run = await playForProof();
  proof = fixtureProof(EXAMPLE, run.order, run, run.at);
} else if (values.ledger) {
  if (values.vault === undefined || !/^[1-9]\d{0,19}$/.test(values.invoice ?? "")) fail("--ledger needs --vault <contract id> and --invoice <number>.");
  const chain = new Chain();
  const invoiceId = BigInt(values.invoice as string);
  const invoice = await new Vault(chain, values.vault).invoice(invoiceId);
  if (invoice === null) fail(`The vault has no invoice ${invoiceId} on ${chain.networkPassphrase}.`);
  proof = ledgerProof(chain.networkPassphrase, values.vault, invoiceId, invoice.asset);
} else if (values.state !== undefined) {
  if (values.order === undefined) fail("--state needs --order <the order's id>.");
  if (!/^[0-9a-f]{32}$/.test(values.order)) fail("--order needs the order's id: 32 hex digits, in lower case.");
  const vault = stateFile(values.state, "shop.json", (text) => {
    const keys = JSON.parse(text) as { vault?: unknown };
    if (typeof keys.vault !== "string" || !/^C[A-Z2-7]{55}$/.test(keys.vault)) throw new Error("no vault");
    return keys.vault;
  });
  const order = stateFile(values.state, "shop-orders.json", readOrders).find((one) => one.id === values.order);
  if (order === undefined) fail("The shop has no such order.");
  // Only a finished order is put on show, and only one whose own paid event is of this state's vault.
  const problem = publishProblem(order, vault);
  if (problem !== null) fail(PROBLEMS[problem]);
  proof = orderProof(orderView(order, vault, "https://localhost"), new Chain().networkPassphrase, new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
} else {
  fail("Say what to do: --fixture, --ledger --vault <id> --invoice <n>, --state <folder> --order <id>, --check <proof id>, --take <proof id> --from <list>, or --remove <proof id>.");
}

const named = proof?.id;
const replaced = named !== undefined && published.proofs.some((one) => one.id === named);
if (proof !== null) next = withProof(published, proof);
writeFileSync(file, proofsText(next));
if (proof === null) {
  console.log(`Removed. ${next.proofs.length} ${site ? "published" : "left"} in ${file}.`);
} else {
  const what = `${proof.id} (${proof.basis}${proof.merchant === null ? ", ledger alone" : ""})${replaced ? ", in place of the one with that id" : ""}`;
  if (site) {
    console.log(`Published ${what}. ${next.proofs.length} in ${file}; the site shows it after its next build.`);
    console.log(`Open it at /proof/?id=${proof.id}`);
  } else {
    console.log(`Wrote ${what} to ${file}: ${next.proofs.length} there. Not published: the site shows ${SITE} only.`);
    console.log(`Check it with: npm run proof:publish -- --check ${proof.id} --out ${file}`);
  }
}
