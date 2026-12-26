// Loaded ahead of an example that `examples.test.ts` starts in a process of its
// own: it takes the network away from that process. The ledger it can read has
// no event in it, and its vault opens an invoice without asking anyone, so what
// the example itself does is all there is to see. Whatever else the example
// tries to fetch is an error.
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { Vault, type Invoice } from "../src/index.ts";

/** Newest ledger of the RPC here. A shop's checkpoint lies before it. */
const LATEST = 2000;
/** What an RPC with nothing to tell answers a shop that reads what it missed. */
const ANSWERS: Record<string, unknown> = {
  getHealth: { status: "healthy", latestLedger: LATEST, oldestLedger: 1, ledgerRetentionWindow: LATEST },
  getEvents: { events: [], latestLedger: LATEST, oldestLedger: 1, cursor: `${((BigInt(LATEST + 1) << 32n) - 1n).toString().padStart(19, "0")}-4294967295` },
};

globalThis.fetch = async (_input, init) => {
  const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
  const result = ANSWERS[method];
  if (result === undefined) throw new Error(`Asked for ${method}, and there is no network here`);
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { headers: { "Content-Type": "application/json" } });
};

/** What was opened here, invoice 1 first. */
const opened: Invoice[] = [];

Vault.prototype.issueInvoice = async (_invoicer, { asset, amount, expiresAt = 0n, metaHash }) => {
  // A vault that takes its time, for as long as the test keeps this file.
  while (existsSync("hold")) await sleep(10);
  if (existsSync("refuse")) throw new Error("the checkout key GBAD has no account on rpc.internal.example");
  opened.push({ asset, amount, received: 0n, refunded: 0n, paidOut: 0n, expiresAt, metaHash, status: "Open" });
  console.log(`vault: invoice ${opened.length} opened for ${amount}`);
  return { invoiceId: BigInt(opened.length), receipt: { hash: "ab".repeat(32), ledger: LATEST, returnValue: undefined } };
};
Vault.prototype.invoice = async (invoiceId) => opened[Number(invoiceId) - 1] ?? null;
