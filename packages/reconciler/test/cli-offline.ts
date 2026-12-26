// Loaded ahead of `cli.ts`, which `cli.test.ts` starts in a process of its own:
// it puts one vault in memory in the place of the network. Invoice 1 was paid
// longer ago than the RPC here goes back, a recording of that is served at the
// address a service would serve it at, and the payment of invoice 2 waits. A
// settlement gets into a ledger and fails there, whoever tries it.
import { Keypair, rpc } from "@stellar/stellar-sdk";

import { FailedInLedger } from "../../sdk/src/chain.ts";
import { Chain, parseEventId, recordVault, Vault } from "../../sdk/src/index.ts";
import { MemoryVault, someone } from "./ledger.ts";

/** The passes a watch gets before this ends it. */
const PASSES = 30;

const secret = process.env.WAYBILL_RECONCILER_SECRET;
const m = new MemoryVault(secret === undefined ? someone(9) : Keypair.fromSecret(secret).publicKey());
m.open(1000n);
m.open(1000n);
m.settle(parseEventId(m.pay(someone(1), 1n, 1000n)), 1n, 1000n);
m.wait(300);
const memory = m.vault();
const { server } = memory.chain;
const recording = await recordVault(server, memory.chain.networkPassphrase, m.id);
m.oldest = m.ledger - 100;
if (process.argv.includes("reconcile")) m.pay(someone(2), 2n, 1000n);

rpc.Server.prototype.getHealth = server.getHealth.bind(server);
rpc.Server.prototype.getEvents = server.getEvents.bind(server);
Chain.prototype.now = memory.chain.now;
for (const name of ["cursor", "nextInvoiceId", "numbering", "invoice", "allocated", "unallocatedAt", "config"] as const) {
  Object.defineProperty(Vault.prototype, name, { value: memory[name] });
}

globalThis.fetch = async (input) => {
  const { origin, pathname } = new URL(String(input));
  if (origin !== "https://service.test") throw new Error(`Asked for ${origin}, and there is no network here`);
  if (pathname === "/") return new Response("<h1>Welcome</h1>");
  return pathname === `/api/vaults/${m.id}/history` ? new Response(JSON.stringify(recording)) : new Response("{}", { status: 404 });
};

let tried = 0;
Vault.prototype.settle = async (signer) => {
  tried += 1;
  console.log(`network: a settlement for at most ${"maxFee" in signer ? signer.maxFee : "any number of"} stroops`);
  throw new FailedInLedger("ab".repeat(32), m.ledger);
};

// The wait between two passes ends at once, and the clock does not move.
let passes = 0;
const later = globalThis.setTimeout;
globalThis.setTimeout = ((run: () => void, ms: number, ...rest: unknown[]) => {
  if (ms !== 5000) return later(run, ms, ...rest);
  passes += 1;
  if (passes < PASSES) return setImmediate(run);
  console.log(`network: ${tried} tried in ${passes} passes`);
  process.exit(0);
}) as unknown as typeof setTimeout;
