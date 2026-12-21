// One process of `restart.test.ts`: the demo shop's server, or the service's
// delivery engine, started on a state folder and told nothing but what that
// folder holds. Every run of this file is an operating-system process of its
// own. The test starts them, ends them without warning, and reads the folder
// in between.
//
//   restart-process.ts shop <state folder>            serves until the test ends it
//   restart-process.ts sender <state folder> <tries>  makes up to that many tries, then exits
//
// The ledger is the recorded testnet payment the lab replays
// (`history/replay/`), checked by `src/recorded.ts`: each process brings it to
// where testnet stood, and nothing here reaches a network. The keys in the
// folder are made by the test for one run and removed with it.
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";

import { Deliveries, parseWebhook } from "../../reconciler/src/delivery.ts";
import { writeFileAtomic } from "../../reconciler/src/store.ts";
import { parseProofs } from "../src/proof.ts";
import { checkRecordedPayment, RecordedLedger } from "../src/recorded.ts";
import type { ShopKeys } from "../src/setup.ts";
import { startShop } from "../src/shop.ts";
import { TESTNET } from "../src/trace.ts";

const VAULT = "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5";

function recorded() {
  const proofs = parseProofs(JSON.parse(readFileSync("web/lib/proofs.json", "utf8"))).proofs;
  return checkRecordedPayment(readFileSync(`history/replay/${VAULT}.json`), { network: TESTNET, vault: VAULT, invoice: 1n }, proofs);
}

/** One POST on a connection of its own. Resolves with the status; rejects when no answer comes back. */
function post(url: string, headers: Record<string, string>, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const sent = request(
      { host: target.hostname, port: target.port, path: target.pathname, method: "POST", agent: false, headers: { ...headers, Connection: "close", "Content-Length": Buffer.byteLength(body) } },
      (answer) => {
        answer.resume();
        answer.on("end", () => resolve(answer.statusCode ?? 0));
      },
    );
    sent.on("error", reject);
    sent.end(body);
  });
}

const [mode, dir, count] = process.argv.slice(2);
if (dir === undefined || (mode !== "shop" && mode !== "sender")) throw new Error("restart-process.ts shop|sender <state folder> [tries]");

if (mode === "shop") {
  const keys = JSON.parse(readFileSync(join(dir, "restart-keys.json"), "utf8")) as ShopKeys;
  // Only the first shop opens the invoice. One started later finds its order in the folder, or has none.
  const ledger = new RecordedLedger(recorded());
  const shop = await startShop({ port: 0, stateDir: dir, keys, site: "http://localhost", issue: async (invoice) => ledger.issue(invoice), log: () => undefined });
  console.log(JSON.stringify({ ready: true, pid: process.pid, port: shop.port }));
  // No stop and no farewell: the test ends this process as a crash would.
} else {
  const payment = recorded();
  // Testnet's part, as it stood when the sender looked: the invoice opened, every recorded payment settled.
  const ledger = new RecordedLedger(payment);
  ledger.issue({ asset: payment.facts.asset, amount: BigInt(payment.facts.opened.asked) });
  for (const one of payment.facts.payments) ledger.pay(BigInt(payment.facts.invoice), BigInt(one.amount));

  const file = join(dir, "sender.json");
  const hook = parseWebhook((JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>)[VAULT]);
  if (hook === null) throw new Error("the sender's state file does not hold the webhook");
  const hooks = { [VAULT]: hook };
  // The engine's waits are passed over, not slept through.
  let ahead = 0;
  const now = () => Date.now() + ahead;
  /** What each request of this process was answered with; null when no answer came back. */
  const saw: (number | null)[] = [];
  const engine = new Deliveries(hooks, {
    ownEvents: async (_id, fromLedger) => ledger.scan(fromLedger),
    invoice: async (_id, invoiceId) => ledger.read(invoiceId),
    post: async (url, headers, body) => {
      try {
        const status = await post(url, headers, body);
        saw.push(status);
        return status;
      } catch (error) {
        saw.push(null);
        throw error;
      }
    },
    now,
    save: () => writeFileAtomic(file, JSON.stringify(hooks)),
    log: () => undefined,
  });
  for (let n = 0; n < Number(count ?? 1); n++) {
    await engine.deliver(VAULT, n === 0);
    const status = engine.status(VAULT);
    if (!status.failing || status.nextAttemptAt === null) break;
    ahead = status.nextAttemptAt - Date.now();
  }
  const end = engine.status(VAULT);
  // The line is on its way before the process ends: on some systems a pipe is written to after `exit` would have run.
  process.stdout.write(`${JSON.stringify({ pid: process.pid, saw, failing: end.failing, failures: end.attempts, gap: end.gap })}\n`, () => process.exit(0));
}
