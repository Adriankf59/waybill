/**
 * Publishes an order proof: adds one to the list the page at /proof/ shows.
 * Publishing is a decision, so it is a command someone runs, never something
 * the shop's server does by itself.
 *
 *   npm run proof:publish -- --fixture
 *       The simulated example, made again: a shop and Waybill's sender run
 *       on this machine over a vault made of fixtures. No network.
 *
 *   npm run proof:publish -- --ledger --vault <C…> --invoice <n>
 *       An invoice no shop order stands behind: a proof of the ledger alone.
 *       Reads the invoice from testnet to learn its asset. Sends nothing.
 *
 *   npm run proof:publish -- --state <folder> --order <order id>
 *       A shipped order of a shop, from the shop's own files. Reads
 *       shop.json for the vault's id and the orders file for the order;
 *       asks no network and sends nothing. The order's id is hashed into
 *       the proof's id and appears nowhere, here or in the file.
 *
 *   npm run proof:publish -- --remove <proof id>
 *
 * `--out <file>` names another list than web/lib/proofs.json. The list is
 * written through the reader the page uses: a proof it would refuse cannot
 * be written.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { Chain, Vault } from "../packages/sdk/src/index.ts";
import { playForProof } from "../packages/shop/src/lab.ts";
import { orderView, readOrders } from "../packages/shop/src/orders.ts";
import { parseProofs, PROOF_ID, type OrderProof } from "../packages/shop/src/proof.ts";
import { emptyProofs, EXAMPLE, fixtureProof, ledgerProof, orderProof, proofsText, withProof } from "../packages/shop/src/publish.ts";

const { values } = parseArgs({
  options: {
    fixture: { type: "boolean", default: false },
    ledger: { type: "boolean", default: false },
    vault: { type: "string" },
    invoice: { type: "string" },
    state: { type: "string" },
    order: { type: "string" },
    remove: { type: "string" },
    out: { type: "string", default: "web/lib/proofs.json" },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const file = values.out;
const published = existsSync(file) ? parseProofs(JSON.parse(readFileSync(file, "utf8"))) : emptyProofs();

let next = published;
let proof: OrderProof | null = null;
if (values.remove !== undefined) {
  if (!PROOF_ID.test(values.remove)) fail("That is not a proof's id.");
  if (!published.proofs.some((one) => one.id === values.remove)) fail("No published proof has that id.");
  next = { ...published, proofs: published.proofs.filter((one) => one.id !== values.remove) };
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
  if (!/^[0-9a-f]{32}$/.test(values.order ?? "")) fail("--state needs --order <the order's id>.");
  const keys = JSON.parse(readFileSync(join(values.state, "shop.json"), "utf8")) as { vault?: unknown };
  if (typeof keys.vault !== "string") fail("shop.json names no vault.");
  const order = readOrders(readFileSync(join(values.state, "shop-orders.json"), "utf8")).find((one) => one.id === values.order);
  if (order === undefined) fail("The shop has no such order.");
  // Only a finished order is put on show: one that is still open says nothing yet.
  if (order.fulfilledAt === null) fail("That order is not shipped. Only a shipped order is published.");
  proof = orderProof(orderView(order, keys.vault, "https://localhost"), new Chain().networkPassphrase, new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
} else {
  fail("Say what to publish: --fixture, --ledger --vault <id> --invoice <n>, --state <folder> --order <id>, or --remove <proof id>.");
}

if (proof !== null) next = withProof(published, proof);
writeFileSync(file, proofsText(next));
console.log(proof === null ? `Removed. ${next.proofs.length} published in ${file}.` : `Published ${proof.id} (${proof.basis}${proof.merchant === null ? ", ledger alone" : ""}). ${next.proofs.length} in ${file}.`);
console.log(proof === null ? "" : `Open it at /proof/?id=${proof.id}`);
