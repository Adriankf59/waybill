// A shop that was down catches up when it starts, from the ledger: the paid
// orders it was not told about are events of its vault, and a public RPC
// serves those for about seven days. No key, no webhook, no server of Waybill's.
//
// Read from an RPC you trust. It is believed about the events and about the
// vault alike, so one that lies could have this shop ship what nobody paid
// for. `new Chain()` asks the one the Stellar Development Foundation runs for
// testnet; `new Chain(url, passphrase)` asks another.
//
//   npx tsx examples/recover-from-ledger.ts [vault id]
//
// Without a vault id it reads the demo shop's vault on testnet, and it only
// reads. Run it twice: the second run goes on from where the first one stopped
// and ships nothing again.
//
// With WAYBILL_WEBHOOK_SECRET set it then stays up and takes webhooks, as
// `webhook-receiver.ts` does. Both ways in lead to one function, `onPaid`.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

import { Chain, paidSince, type LedgerRange, type PaidEvent } from "../packages/sdk/src/index.ts";
import { verifyWebhook } from "../packages/sdk/src/server.ts";

const [vaultId = "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5"] = process.argv.slice(2);

/** What this shop remembers between two starts. A real one keeps it in its database, next to its orders. */
interface Books {
  /** How far the ledger has been read. Null before the first start: read back as far as there is something to read. */
  checkpoint: string | null;
  /** The event that paid for each order that was shipped, by invoice number. */
  shipped: Record<string, string>;
  /** Ledgers nobody could show. The orders from then have to be checked against the vault. */
  unread: LedgerRange[];
}

const FOLDER = ".waybill"; // not under version control here
const FILE = `${FOLDER}/example-shop-${vaultId}.json`;
let books: Books = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as Books) : { checkpoint: null, shipped: {}, unread: [] };

/**
 * Writes the file beside the old one, then swaps it in: a crash leaves one of
 * the two, never half of one. Only then do the new books count. When the write
 * fails it throws, and nothing has changed.
 */
function save(next: Books) {
  mkdirSync(FOLDER, { recursive: true });
  writeFileSync(`${FILE}.tmp`, JSON.stringify(next, null, 2));
  renameSync(`${FILE}.tmp`, FILE);
  books = next;
}

/**
 * Ships a paid order, once. Ledger and webhook can both bring it, and either
 * can bring it twice. A real shop looks the invoice up in its own orders first
 * and compares what it asked for.
 */
function onPaid(event: PaidEvent) {
  if (books.shipped[event.invoice] !== undefined) return console.log(`Invoice ${event.invoice} again: its order has shipped already`);
  save({ ...books, shipped: { ...books.shipped, [event.invoice]: event.id } });
  console.log(`Invoice ${event.invoice} was paid at ${event.paidAt}: its order ships now (tx ${event.tx})`);
}

const { events, checkpoint, gap } = await paidSince(new Chain(), vaultId, books.checkpoint);
for (const event of events) onPaid(event);
if (gap !== null) console.warn(`Ledgers ${gap[0]}–${gap[1]} could not be read. Check the orders still open from then with vault.invoice(number).`);
// Last of all: had the shop stopped before this, the next start would read the same events again and lose none.
save({ ...books, checkpoint, unread: gap === null ? books.unread : [...books.unread, gap] });
console.log(`Caught up: ${events.length} paid since the last start. The next one reads on from ${checkpoint}.`);

const secret = process.env.WAYBILL_WEBHOOK_SECRET;
if (secret) {
  const port = Number(process.env.PORT ?? 8791);
  const host = process.env.WAYBILL_HOST || "127.0.0.1"; // this machine only: a proxy that speaks https stands in front
  const server = createServer(async (request, response) => {
    // All of it in one `try`: what an async handler lets through ends the whole server.
    try {
      if (request.method !== "POST") return response.writeHead(404).end();
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 4096) return response.writeHead(413).end(); // an event is a few hundred characters
      }
      const event = verifyWebhook(request.headers["waybill-signature"], body, secret);
      if (event === null) return response.writeHead(401).end();
      onPaid(event);
      response.writeHead(204).end();
    } catch (error) {
      // The sender hung up half-way, or the file could not be written. Not answered 2xx, Waybill brings it again.
      console.error("A webhook was not taken:", error instanceof Error ? error.message : error);
      if (!response.headersSent) response.writeHead(503).end();
    }
  });
  server.listen(port, host, () => console.log(`Waiting for webhooks on http://${host}:${port}`));
}
