/**
 * A paid order while the shop's server is down, played on a shop that runs on
 * this machine: the second act of the demo (`npm run demo:outage`).
 *
 * It does what a buyer does, over plain HTTP and nothing else: orders, pays
 * with an ordinary token transfer, asks for the file. Before the payment the
 * shop's server is closed, so that nothing listens on its port, and it is
 * started again only after Waybill's service has tried in vain. By then that
 * service is ended too, and a new one is started on a state folder with
 * nothing of the payment in it: neither of the two can know of it but from the
 * ledger. What the act says is read back from the shop, from the service and
 * its state folder, or from the vault, and every promise is a row of a
 * scorecard: one that does not hold is said, and never passed over.
 *
 * What it is played on comes in as an `ActWorld`. On testnet that is a vault
 * made for the run, the reconciler service and a funded buyer
 * (`scripts/outage.ts`). In the tests it is `SimLedger`, the service's own
 * delivery engine and a clock moved by hand, so that the story is checked on
 * every push and needs no network for it.
 */
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import type { DeliveryStatus, StoredWebhook } from "../../reconciler/src/delivery.ts";
import { errorText } from "../../reconciler/src/errors.ts";
import { formatUnits, verifyLines } from "../../reconciler/src/report.ts";
import type { VerifyReport } from "../../reconciler/src/verify.ts";
import { comparePositions, depositAddress, type Invoice, ledgerOf, parseEventId, parseSettlement, type RawEvent } from "../../sdk/src/index.ts";
import type { OrderView } from "./orders.ts";

/* ------------------------------------------------------------- scorecard */

/** One promise, and what came of it. */
export interface Check {
  what: string;
  /** Null while nobody has looked: the act ended before it got there. */
  held: boolean | null;
  /** What was read back, in a few words. */
  found: string;
}

type Verdict = Pick<Check, "found"> & { held: boolean };

/** A promise holds when nothing is wrong. `faults` names what could be, and whether it is. */
export function verdict(found: string, faults: Record<string, boolean>): Verdict {
  const wrong = Object.keys(faults).filter((fault) => faults[fault]);
  return { held: wrong.length === 0, found: wrong.length === 0 ? found : `${found} (wrong: ${wrong.join(", ")})` };
}

/** What an act promises, in the order it is kept. `Name` is for the code, the words are for the reader. */
export class Scorecard<Name extends string> {
  private readonly rows: Record<Name, Check>;

  constructor(private readonly promises: Record<Name, string>) {
    this.rows = Object.fromEntries(Object.entries(promises).map(([name, what]) => [name, { what, held: null, found: "" }])) as Record<Name, Check>;
  }

  get checks(): Check[] {
    return Object.values(this.rows);
  }

  private mark(name: Name, { held, found }: Verdict) {
    this.rows[name] = { what: this.promises[name], held, found };
  }

  /** Does something a promise depends on. Trouble there is what came of the promise, and ends the act. */
  async towards<T>(name: Name, job: () => Promise<T>): Promise<T> {
    try {
      return await job();
    } catch (error) {
      this.mark(name, { held: false, found: errorText(error) });
      throw error;
    }
  }

  /** Looks whether a promise holds. */
  async judge(name: Name, look: () => Promise<Verdict>): Promise<void> {
    this.mark(name, await this.towards(name, look));
  }
}

export const allHeld = (checks: Check[]): boolean => checks.every((check) => check.held === true);

/** The line a scoreboard ends with. */
export const heldLine = (checks: Check[]): string => `${checks.filter((check) => check.held === true).length} of ${checks.length} checks held`;

/** How wide the first column of a scoreboard is. */
export const scoreWidth = (checks: Check[]): number => Math.max(...checks.map((check) => check.what.length));

/** The checks as lines of text: `ok`, `NO`, or `--` for what the act never got to. */
export function scoreLines(checks: Check[], width = scoreWidth(checks)): string[] {
  return checks.map(({ what, held, found }) => {
    const [mark, came] = held === null ? ["--", "not reached"] : [held ? "ok" : "NO", found];
    return `  ${mark}  ${what.padEnd(width)}  ${came}`;
  });
}

/* ----------------------------------------------------------------- world */

/** Everything the act stands on that is not the act. */
export interface ActWorld {
  /** The shop's vault, and the port of this machine its server listens on while it is up. */
  shop: { vault: string; port: number };
  /** Where the vault pays the merchant out. */
  payout: string;
  /** The buyer's wallet: an ordinary token transfer. Resolves once a ledger holds it, with its transaction and that ledger. */
  pay(asset: string, address: string, amount: bigint): Promise<{ tx: string; ledger: number }>;
  /** The invoice as the vault holds it now, or null when it knows none by that number. */
  invoice(id: bigint): Promise<Invoice | null>;
  /** What the vault itself emitted about an invoice, oldest first. */
  events(id: bigint): Promise<RawEvent[]>;
  /** What `holder` holds of `asset`, in its smallest unit. */
  balance(asset: string, holder: string): Promise<bigint>;
  /** Closes the shop's server. Resolves when nothing listens on its port any more. */
  closeShop(): Promise<void>;
  /** Starts the shop's server again, on the same port and on the files the last one left. */
  openShop(): Promise<Server>;
  /** What the service answers about the shop's webhook. Rejects as `fetch` does when nobody answers. */
  sender(): Promise<Pick<DeliveryStatus, "attempts" | "nextAttemptIn">>;
  /** Why the service could not tell the shop, in the words of its own log. Null when that has nothing about it. */
  complaint(): string | null;
  /** Ends the service. Resolves when nothing of it runs any more. */
  stopService(): Promise<void>;
  /** Starts a new service on the state folder the last one left. */
  startService(): Promise<void>;
  /** Every file in that folder, by its path there, with its text. */
  disk(): Record<string, string>;
  /** Deletes the service's recordings of the vault's events from that folder. */
  deleteRecordings(): void;
  /** The check `npm run verify` makes of the vault. */
  audit(): Promise<VerifyReport>;
  /** Milliseconds, as `Date.now()` gives them. */
  now(): number;
  wait(ms: number): Promise<void>;
  say(line: string): void;
  /** The page of an explorer that shows a transaction, or null when the ledger has none. */
  link(tx: string): string | null;
}

/* ------------------------------------------------------------- the story */

const PRODUCT = "icons";
const CURRENCY = "XLM";
/** Tries of the service that find nobody, before the shop's server is started again. */
const TRIES_WHILE_DOWN = ["first", "second"] as const;
const REPEATS = 3;
const WEBHOOK_PATH = "/shop-api/webhook";
/** What the system says to whoever calls a port that nobody listens on. */
const NOBODY = "ECONNREFUSED";

/** How long each part may take, in seconds. Generous: testnet has slow minutes, and to run out of time is a verdict. */
const PATIENCE = {
  invoice: 150,
  settlement: 150,
  // The service looks for paid events right after it has settled one. Should
  // the RPC not show the event yet, it looks again seconds later, and after
  // that once a minute.
  firstTry: 120,
  nextTry: 90,
  answer: 20,
};

/** The rows of its scorecard. The names are for the code, and the words are for the reader. */
export const PROMISES = {
  opened: "an order with an address of its own",
  paid: "paid while the shop's server is down",
  paidOut: "merchant paid out in the settling call",
  first: "first try to tell the shop",
  second: "second try",
  queue: "nothing queued by the service",
  back: "the shop's server, started again",
  taken: "a new service, its first try",
  released: "the file",
  repeats: `${REPEATS} repeats, sent by the demo`,
  control: "an order that nobody paid",
  audit: "the vault's books, from the ledger",
};

/** The checks of an act that never began. */
export const unplayed = (): Check[] => new Scorecard(PROMISES).checks;

/** Whether an act got as far as a payment, so that the ledger has one to look up. */
export const wasPaid = (checks: Check[]): boolean => checks.some(({ what, held }) => what === PROMISES.paid && held === true);

/** What came of calling a server on this machine: "answered", "refused" when nobody listens on its port, or else what went wrong. */
async function called(ask: () => Promise<unknown>): Promise<string> {
  try {
    await ask();
    return "answered";
  } catch (error) {
    // `fetch` says only that it failed. The system's own word for it is the cause of that.
    const { cause } = error as { cause?: { code?: unknown } };
    return cause?.code === NOBODY ? "refused" : String(cause?.code ?? errorText(error));
  }
}

/** The buyer's side of the shop: HTTP, each request on a connection of its own. */
function browserAt(port: number) {
  const call = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}, seconds = PATIENCE.invoice) => {
    const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
      ...init,
      headers: { ...init.headers, Connection: "close" },
      signal: AbortSignal.timeout(seconds * 1000),
    });
    return { status: answer.status, text: await answer.text() };
  };
  const post = (path: string, body: string, headers: Record<string, string> = {}) =>
    call(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
  return {
    place: () => post("/shop-api/orders", JSON.stringify({ product: PRODUCT, currency: CURRENCY })),
    /** An order as the shop tells it. */
    order: async (id: string): Promise<OrderView> => {
      const { status, text } = await call(`/shop-api/orders/${id}`);
      if (status !== 200) throw new Error(`the shop answered HTTP ${status} when asked about the order`);
      return JSON.parse(text) as OrderView;
    },
    file: (id: string) => call(`/shop-api/orders/${id}/download`),
    /** Whether it is there at all. */
    knock: () => called(() => call("/shop-api/catalog", {}, PATIENCE.answer)),
    /** Brings the shop a notification it has had before, as it was. */
    repeat: async (signature: string, body: string) => (await post(WEBHOOK_PATH, body, { "Waybill-Signature": signature })).status,
  };
}

/**
 * The status of every webhook a server of the shop's answered, oldest first,
 * read off its own responses. Those go to the service and nobody else sees
 * them: this is how the act can say "204" and mean what was sent.
 */
function webhookAnswers(server: Server): number[] {
  const answers: number[] = [];
  server.prependListener("request", (request: IncomingMessage, response: ServerResponse) => {
    if (request.method === "POST" && request.url === WEBHOOK_PATH) response.on("finish", () => answers.push(response.statusCode));
  });
  return answers;
}

/** What a service that queues nothing has in its state, and in there for a webhook. The vaults in `unusedSince` never had an invoice. */
const STATE_KEYS = ["secret", "vaults", "unusedSince", "webhooks"];
const WEBHOOK_KEYS = ["url", "secret", "after"];

/** What the service keeps on disk, all of it, read as somebody would who looks for the payment there. */
function keptOf(files: Record<string, string>, vault: string) {
  let hook: StoredWebhook | undefined;
  /** Copies of the vault's events. The service makes them for audits. */
  const recordings: string[] = [];
  /** Whatever is there besides: a file, a key of its state, or something about another vault. */
  const more: string[] = [];
  for (const [name, text] of Object.entries(files)) {
    if ([`history/${vault}.json`, `history/${vault}.json.bak`].includes(name)) recordings.push(name);
    // The state, and what it was before its last save.
    else if (["service.json", "service.json.bak"].includes(name)) {
      const state = JSON.parse(text) as { vaults?: string[]; unusedSince?: object; webhooks?: Record<string, StoredWebhook> };
      const { vaults = [], unusedSince = {}, webhooks = {} } = state;
      const odd = [
        ...Object.keys(state).filter((key) => !STATE_KEYS.includes(key)),
        ...[...vaults, ...Object.keys(unusedSince), ...Object.keys(webhooks)].filter((id) => id !== vault),
        ...Object.keys(webhooks[vault] ?? {}).filter((key) => !WEBHOOK_KEYS.includes(key)),
      ];
      more.push(...odd.map((what) => `${what} in ${name}`));
      if (name === "service.json") hook = webhooks[vault];
    } else more.push(name);
  }
  if (hook === undefined) throw new Error("the service's state folder has no webhook for the shop's vault");
  return { hook, recordings, more };
}

/** What a vault's `invoice_paid` event says left the vault, and where it went. */
function releaseOf(event: RawEvent): { to: unknown; net: bigint; fee: bigint } {
  const { payout, net, fee } = (event.data ?? {}) as Record<string, unknown>;
  if (typeof net !== "bigint" || typeof fee !== "bigint") throw new Error("the vault's paid event lacks its amounts");
  return { to: payout, net, fee };
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** What asking for an order's file came to: 200 is the file, and 402 the shop's "not paid for yet". */
const lockOf = (status: number) => `${status === 402 ? "locked" : status === 200 ? "released" : "neither locked nor released"} (${status})`;

/** Plays the act to its end, or to the first step that does not get through, and says what it sees as it goes. */
export async function playOutage(world: ActWorld): Promise<Check[]> {
  const card = new Scorecard(PROMISES);
  const { vault, port } = world.shop;
  const shop = browserAt(port);
  const began = world.now();

  const chapter = (title: string) => world.say(`\n${title}`);
  /** One thing that was seen, when, and what belongs under it. */
  const tell = (what: string, ...under: (string | null)[]) => {
    const seconds = Math.round((world.now() - began) / 1000);
    world.say(`  t+${String(seconds).padStart(3)}s  ${what}`);
    for (const line of under) if (line !== null) world.say(`          ${line}`);
  };
  const money = (units: bigint | string) => `${formatUnits(BigInt(units))} ${CURRENCY}`;

  /**
   * Asks until there is an answer. Trouble on the way is no answer yet: a
   * network that is away for a moment comes back. What does not come in time
   * ends the act, under its own name.
   */
  async function until<T>(what: string, seconds: number, every: number, ask: () => Promise<T | null>): Promise<T> {
    const limit = world.now() + seconds * 1000;
    for (;;) {
      let trouble = "";
      try {
        const answer = await ask();
        if (answer !== null) return answer;
      } catch (error) {
        trouble = `: ${errorText(error)}`;
      }
      if (world.now() >= limit) throw new Error(`waited ${seconds} s for ${what}${trouble}`);
      await world.wait(every);
    }
  }

  /**
   * Orders at the shop. When Stellar opens no invoice (503), or someone asked
   * too often (429), nothing was ordered and one may ask again.
   */
  const place = () =>
    until("the shop to open an invoice", PATIENCE.invoice, 10_000, async () => {
      const { status, text } = await shop.place();
      if (status === 201) return JSON.parse(text) as OrderView;
      if (status === 503 || status === 429) return null;
      throw new Error(`the shop answered the order with HTTP ${status}`);
    });

  /** The first order, held against what the vault says of its invoice. */
  async function opened(): Promise<OrderView> {
    const order = await card.towards("opened", place);
    await card.judge("opened", async () => {
      const id = BigInt(order.invoice);
      const invoice = await until(`the vault to show invoice ${id}`, PATIENCE.answer, 1000, () => world.invoice(id));
      const file = await shop.file(order.id);
      tell(`the shop opens invoice ${id} for ${money(invoice.amount)}, with a deposit address of its own:`, order.address, world.link(order.openTx));
      tell(`the file it is for is ${lockOf(file.status)}: that is what its download answers`);
      return verdict(`invoice ${id} asks ${money(invoice.amount)}, file ${lockOf(file.status)}`, {
        "the address is not this invoice's": order.address !== depositAddress(vault, id),
        "the vault asks for another asset": invoice.asset !== order.asset,
        "the vault asks for another amount": invoice.amount !== BigInt(order.amount),
        "the invoice is not open": invoice.status !== "Open",
        "the file is not locked": file.status !== 402,
      });
    });
    return order;
  }

  /** The buyer pays, and the vault does the rest. The shop is not there. Returns when that was, and the vault's paid event. */
  async function paid(order: OrderView): Promise<{ at: number; event: RawEvent }> {
    const id = BigInt(order.invoice);
    const amount = BigInt(order.amount);
    const before = await card.towards("paid", () => world.balance(order.asset, world.payout));
    const down = await shop.knock();
    const sent = await card.towards("paid", () => world.pay(order.asset, order.address, amount));
    const at = world.now();
    tell(`${money(amount)} sent to that address: an ordinary token transfer, and the buyer never calls the vault`, world.link(sent.tx));

    const [settled, event] = await card.towards("paid", () =>
      until("the vault to settle the payment and pay the merchant out", PATIENCE.settlement, 1000, async (): Promise<[RawEvent, RawEvent] | null> => {
        const events = await world.events(id);
        const [settling, paying] = ["invoice_settled", "invoice_paid"].map((name) => events.find((one) => one.topics[0] === name));
        return settling === undefined || paying === undefined ? null : [settling, paying];
      }),
    );
    const still = await shop.knock();
    await card.judge("paid", async () => {
      const settlement = parseSettlement(settled);
      if (settlement === null) throw new Error("the vault's settled event cannot be read");
      return verdict(`${money(amount)} credited to invoice ${id}. A connection to the shop, before and after: ${down}, ${still}`, {
        "the shop was there before the payment": down !== "refused",
        "the shop was there after it": still !== "refused",
        "the vault settled another transfer": ledgerOf(settlement.reported) !== sent.ledger,
        "the vault settled another amount": settlement.amount !== amount,
      });
    });

    await card.judge("paidOut", async () => {
      const { to, net, fee } = releaseOf(event);
      const oneCall = settled.txHash === event.txHash;
      tell(`the vault settles it and pays the merchant out${oneCall ? " in the same call" : ""}: ${money(net)}, and ${money(fee)} fee`, world.link(event.txHash));
      const holds = await until("the payout to show in the merchant's balance", PATIENCE.answer, 1000, async () => {
        const now = await world.balance(order.asset, world.payout);
        return now === before ? null : now;
      });
      tell(`the merchant's account holds ${money(holds - before)} more than before the payment`);
      return verdict(`${money(net)}, and ${money(fee)} fee`, {
        "not in the settling call": !oneCall,
        "not to the merchant's address": to !== world.payout,
        "not all of the payment": net + fee !== amount,
        [`the merchant's balance rose by ${money(holds - before)}`]: holds - before !== net,
      });
    });
    return { at, event };
  }

  /** The service tries to tell the shop, and nobody is there. The shop has no part in it, so what came of a try is asked of the service. */
  async function unanswered() {
    for (const [index, name] of TRIES_WHILE_DOWN.entries()) {
      const n = index + 1;
      await card.judge(name, async () => {
        const { attempts, nextAttemptIn } = await until(`try ${n} of the service`, n === 1 ? PATIENCE.firstTry : PATIENCE.nextTry, 250, async () => {
          const now = await world.sender();
          return now.attempts >= n ? now : null;
        });
        const came = await shop.knock();
        // It is logged once for a row of failures, with the first of them.
        const why = world.complaint() ?? "its log does not say why";
        const again = nextAttemptIn === null ? "" : `, and it tries again in ${Math.ceil(nextAttemptIn / 1000)} s`;
        tell(
          `try ${n}: nobody answers. By the service's count that is ${attempts} in a row${again}`,
          n === 1 ? `the reason, from its log: ${why}` : `a connection to the shop, once more: ${came}`,
        );
        return verdict(n === 1 ? `no answer (${why})` : `no answer, ${attempts} in a row have failed. A connection to the shop: ${came}`, {
          "the shop is there": came !== "refused",
          "the service gives another reason": why !== `connect ${NOBODY} 127.0.0.1:${port}`,
        });
      });
    }
  }

  /** The service is ended, and its state folder searched for the payment. A new service knows what is in there, and no more. */
  async function queued(event: RawEvent) {
    await card.towards("queue", () => world.stopService());
    await card.judge("queue", async () => {
      const came = await called(() => world.sender());
      const { recordings, more } = keptOf(world.disk(), vault);
      // A delivery turns to them only for ledgers that the RPC has dropped. Without them nobody has to take that on trust.
      world.deleteRecordings();
      const files = world.disk();
      const left = keptOf(files, vault);
      const besides = [...new Set([...more, ...left.more, ...left.recordings])];
      const found = verdict("on its disk: an address, a secret, a checkpoint from before the payment", {
        [`the service is still there: ${came}`]: came !== "refused",
        [`there is more: ${besides.join(", ")}`]: besides.length > 0,
        "the address is not the shop's": left.hook.url !== `http://127.0.0.1:${port}${WEBHOOK_PATH}`,
        "the checkpoint has passed the payment": comparePositions(parseEventId(left.hook.after), parseEventId(event.id)) >= 0,
        "the payment is named there": Object.values(files).some((text) => text.includes(event.txHash)),
      });
      if (found.held) {
        tell(`Waybill's service is ended. A connection to its port: ${came}`);
        tell(
          "its disk has its key, the vault it watches, and for the shop an address, a secret and a checkpoint from before the payment.",
          "There is no queue, and no word of the payment",
          recordings.length === 0 ? null : "(It also had a copy of the vault's events, made for audits. The demo deleted that: now only the ledger knows of the payment)",
        );
      }
      return found;
    });
  }

  /** The shop's server is back. All it can know is what is in its files, and it has to say that it knows of no payment. */
  async function back(order: OrderView, downSince: number): Promise<number[]> {
    const answers = webhookAnswers(await card.towards("back", () => world.openShop()));
    await card.judge("back", async () => {
      const [now, file] = [await shop.order(order.id), await shop.file(order.id)];
      tell(
        `the shop's server is started again after ${Math.round((world.now() - downSince) / 1000)} s, on the same port and the files it left`,
        `asked, it has the order as ${now.state}, its file ${lockOf(file.status)}, and heard of it ${now.attempts} times`,
      );
      return verdict(`order ${now.state}, file ${lockOf(file.status)}, ${count(now.attempts, "arrival")}`, {
        "the order is not pending": now.state !== "pending",
        "the file is not locked": file.status !== 402,
        "somebody told it already": now.attempts !== 0,
      });
    });
    return answers;
  }

  /** A new service, which has only the ledger to know it from, tells the shop of the payment. */
  async function taken(order: OrderView, event: RawEvent, paidAt: number, answers: number[]) {
    await card.towards("taken", () => world.startService());
    await card.judge("taken", async () => {
      const { attempts } = await world.sender();
      tell(`a new service is started on that state folder, in this same process. It counts ${attempts} failed tries`);
      const answer = await until("the new service's first try", PATIENCE.nextTry, 250, async () => answers[0] ?? null);
      const waited = Math.round((world.now() - paidAt) / 1000);
      const { delivery } = await shop.order(order.id);
      const same = delivery?.eventId === event.id;
      tell(`its first try: the shop answers ${answer}, ${waited} s after the payment`, same ? `what it took is the vault's own paid event, ${event.id}` : null);
      await until("the service to move its checkpoint", PATIENCE.answer, 250, async () =>
        comparePositions(parseEventId(keptOf(world.disk(), vault).hook.after), parseEventId(event.id)) >= 0 ? true : null,
      );
      return verdict(`answered ${answer}, ${waited} s after the payment`, {
        "it knows of the old one's tries": attempts !== 0,
        "it was not taken": answer !== 204,
        "what the shop took is not the vault's paid event": !same,
        "the shop counts it more than once": delivery !== null && delivery.times !== 1,
      });
    });
    await card.judge("released", async () => {
      const [now, file] = [await shop.order(order.id), await shop.file(order.id)];
      const named = file.text.includes(event.txHash);
      tell(
        `the file is ${lockOf(file.status)}${named ? ", and names the transaction that settled its payment" : ""}`,
        "the live site's pay page shows the payment too, read from the ledger for as long as the RPC keeps it:",
        now.payLink,
      );
      return verdict(`${lockOf(file.status)}, ${count(now.entitlements, "right")} to it`, {
        "it cannot be fetched": file.status !== 200,
        "it does not name the settling transaction": !named,
        "the order is not fulfilled": now.state !== "fulfilled",
        "the order has not exactly one right to it": now.entitlements !== 1,
      });
    });
  }

  /** A sender that never heard the shop's answer sends the same thing again. So does the act, while the signature is good. */
  async function repeated(order: OrderView, answers: number[]) {
    await card.judge("repeats", async () => {
      const first = await shop.order(order.id);
      if (first.delivery === null) throw new Error("the shop holds no notification to repeat");
      const statuses: number[] = [];
      for (let n = 0; n < REPEATS; n++) statuses.push(await shop.repeat(first.delivery.signature, first.delivery.body));
      const now = await shop.order(order.id);
      tell(`the demo sends that signed notification ${REPEATS} times more, as if the shop's answer had been lost on its way: ${statuses.join(", ")}`);
      tell(`arrivals the shop counts: ${now.attempts}, of which ${now.delivery?.times ?? 0} for one and the same event. Rights to the file: ${now.entitlements}`);
      return verdict(`${statuses.join(", ")}: ${count(now.attempts, "arrival")} in all, ${count(now.entitlements, "right")} to the file`, {
        "one was not acknowledged": statuses.some((status) => status !== 204),
        "the shop does not take them for the same event": now.delivery?.times !== 1 + REPEATS,
        "the shop counts other arrivals than its server answered": now.attempts !== answers.length,
        "the rights to the file are no longer one": now.entitlements !== 1,
        "the order was released anew": now.fulfilledAt !== first.fulfilledAt,
      });
    });
  }

  /** The order nobody paid went through the same shop, and through the same outage. */
  async function neverPaid(order: OrderView) {
    await card.judge("control", async () => {
      const [now, file, invoice] = [await shop.order(order.id), await shop.file(order.id), await world.invoice(BigInt(order.invoice))];
      tell(`the second order, invoice ${order.invoice}, went through the same outage, and nobody paid it`);
      tell(`at the vault it is ${invoice?.status}; the shop heard of it ${now.attempts} times; its file is ${lockOf(file.status)}`);
      return verdict(`file ${lockOf(file.status)}, ${count(now.attempts, "arrival")}`, {
        "the vault has it as paid": invoice?.status !== "Open",
        "the vault has money for it": invoice?.received !== 0n,
        "the shop was told something": now.attempts !== 0,
        "it has a right to its file": now.entitlements !== 0,
        "the file is not locked": file.status !== 402,
      });
    });
  }

  async function audited() {
    await card.judge("audit", async () => {
      const report = await world.audit();
      const [first = "", ...rest] = verifyLines(report);
      tell(first, ...rest);
      const mismatches = report.findings.filter((finding) => finding.level === "mismatch").length;
      const seen = `${count(report.transfers, "payment")} in, ${count(report.settlements, "settlement")}`;
      return verdict(`${seen}, ${mismatches === 0 ? "no" : mismatches} mismatch${mismatches > 1 ? "es" : ""}`, {
        "the books do not match the ledger": !report.ok,
        "not all of the vault's history was in view": !report.complete,
        "that is not the one payment there was": report.transfers !== 1,
        "it was not settled once": report.settlements !== 1,
      });
    });
  }

  try {
    chapter("1. The buyer orders");
    const order = await opened();
    // Now, because the server that takes orders is about to go. It is held against the first one in 7.
    const unpaid = await card.towards("control", place);
    tell(`a second order gets invoice ${unpaid.invoice}. Nobody will pay it`, world.link(unpaid.openTx));

    chapter("2. The shop's server goes down");
    await card.towards("paid", () => world.closeShop());
    const downSince = world.now();
    tell(`its server is closed. A connection to port ${port}, where it listened: ${await shop.knock()}`);

    chapter("3. The buyer pays, and the vault pays the merchant");
    const { at, event } = await paid(order);

    chapter("4. Waybill's service tells the shop, and nobody is there");
    await unanswered();

    chapter("5. Waybill's service is ended too, and both are started again");
    await queued(event);
    const answers = await back(order, downSince);
    await taken(order, event, at, answers);

    chapter("6. The demo sends the same notification again");
    await repeated(order, answers);

    chapter("7. An order that nobody paid");
    await neverPaid(unpaid);

    chapter("8. The vault's books, audited from the ledger");
    await audited();
  } catch (error) {
    world.say(`\n  The act ends here: ${errorText(error)}`);
  }
  return card.checks;
}
