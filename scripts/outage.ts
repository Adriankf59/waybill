/**
 * The demo's second act on Stellar testnet: a paid order while the shop's
 * server is down.
 *
 *   npm run demo:outage     this act alone
 *   npm run demo            after the first act (`scripts/demo.ts`)
 *
 * The story and its checks are in `packages/shop/src/act.ts`. This file sets
 * the stage it is played on, all of it made for the run and gone after it:
 * accounts from testnet's faucet; a vault for the shop, with a checkout key;
 * and in this one process, each on a port of its own that only this machine
 * can reach, the reconciler service and the demo shop's server, with a
 * webhook from the one to the other. They are the service and the shop that
 * `npm run dev` starts, set up by the same `setUpShop`.
 *
 * Both are ended and started again during the act. That closes the port and
 * leaves the files, and what is started then is a new server, or a new
 * service, in this same process: not a new process.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { Address, Keypair, nativeToScVal, Operation, scValToNative } from "@stellar/stellar-sdk";

import { feeLimits } from "../packages/reconciler/src/costs.ts";
import type { DeliveryStatus } from "../packages/reconciler/src/delivery.ts";
import { errorText } from "../packages/reconciler/src/errors.ts";
import { formatUnits } from "../packages/reconciler/src/report.ts";
import { startService } from "../packages/reconciler/src/service.ts";
import { verify } from "../packages/reconciler/src/verify.ts";
import {
  aboutInvoice,
  extendLifetime,
  fetchEvents,
  knownAssets,
  PUBLISHED_WASM_HASH,
  Vault,
  VAULT_EXTENDS_BELOW_DAYS,
} from "../packages/sdk/src/index.ts";
import { type ActWorld, allHeld, type Check, playOutage, unplayed, wasPaid } from "../packages/shop/src/act.ts";
import { setUpShop } from "../packages/shop/src/setup.ts";
import { startShop } from "../packages/shop/src/shop.ts";
import { contractLink, persist, type Say, sleep, type Testnet, txLink, within, withLink } from "./testnet.ts";

const FEE_BPS = 50; // 0.5%
/** Paid for up front, so that no call of the act has to carry the vault's storage on. */
const PAID_DAYS = VAULT_EXTENDS_BELOW_DAYS + 1;
/** Whose pay page the shop's orders link to. It reads any vault on testnet; the act itself does without it. */
const SITE = "https://waybill.adrianfirmansyah.com";
/**
 * What the demo lets its own service pay (`scripts/demo.ts` sets it): more
 * than a service pays unless told otherwise. The settlement of this act is a
 * vault's first in an asset, the dearest kind. On 22 December 2026 testnet
 * asked 47.7 XLM for one, and past 50 a service waits. The account that pays
 * here has 10,000 XLM from the faucet and is gone after the run.
 */
export const SERVICE_LIMITS = { WAYBILL_MAX_SETTLE_FEE: "1000", WAYBILL_MAX_DAILY_FEES: "4000" };
/** Lines of the servers' logs that are shown when something did not go as promised. */
const LOG_LINES = 20;
/** Ending the service waits for the pass it is in the middle of. That takes a moment, and while the RPC does not answer it takes longer, up to this. */
const END_SECONDS = 120;

/**
 * Where the demo's ports are taken from, one after the other, beginning
 * somewhere in between. The shop's has to be free still when its server comes
 * back to it: below 32768 no system hands ports out by itself, unless it was
 * set up to. And above 10080 there is none that `fetch` refuses to call.
 */
const PORTS = { first: 10_100, last: 32_700 };
let nextPort = PORTS.first + Math.floor(Math.random() * (PORTS.last - PORTS.first));

/** A port of this machine that is free and can be called. Never the same one twice. */
export async function freePort(): Promise<number> {
  // One that is taken is passed over at once, and Windows can set hundreds in a row aside.
  for (let deaf = 0; deaf < 20; ) {
    const port = nextPort;
    nextPort = port === PORTS.last ? PORTS.first : port + 1;
    const holder = createServer((_request, response) => response.end());
    const listens = await new Promise<boolean>((resolve) => {
      holder.once("error", () => resolve(false));
      holder.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (!listens) continue;
    const callable = await fetch(`http://127.0.0.1:${port}/`, { headers: { Connection: "close" } }).then(
      (answer) => answer.ok,
      () => false,
    );
    await new Promise<void>((resolve) => {
      holder.close(() => resolve());
      holder.closeAllConnections();
    });
    if (callable) return port;
    deaf += 1;
  }
  throw new Error("this machine lets nothing call its own ports (127.0.0.1)");
}

/** Every file under `dir`, by its path from there with `/` on every system, with its text. */
export function filesOf(dir: string): Record<string, string> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return Object.fromEntries(
    files.map(({ parentPath, name }) => {
      const file = join(parentPath, name);
      return [relative(dir, file).split(sep).join("/"), readFileSync(file, "utf8")];
    }),
  );
}

/** Why a delivery did not get through, as the service last logged it. Of several that fail in a row it logs the first. */
export const complaintIn = (log: string[]): string | null =>
  log.map((line) => /webhook not delivered \((.*)\); trying again$/.exec(line)?.[1]).filter((why) => why !== undefined).at(-1) ?? null;

/**
 * Why the service has not settled a payment, in the words of its log, when it
 * has put that off: what it pays for a settlement has limits (`costs.ts`), and
 * one that fails on the ledger is left alone for a while. Null when it has
 * settled since. Unlike a testnet that does not answer, this is not over in a
 * minute.
 */
export function putOffIn(log: string[]): string | null {
  let why: string | null = null;
  for (const line of log) {
    why = / waiting: (invoice \d+ (?:waits|is set aside): .*)$/.exec(line)?.[1] ?? why;
    if (line.includes("  settled  ")) why = null;
  }
  return why;
}

/** What setting the stage leaves behind, whether it was set or not. */
class Remains {
  /** What the service and the shop wrote to their logs. */
  readonly log: string[] = [];
  private folder: string | null = null;
  private readonly ends: (() => unknown)[] = [];
  private readonly closed = new AbortController();
  private closing: Promise<void> | null = null;

  constructor(private readonly say: Say) {}

  /** Says to whoever still sets the stage that nobody waits for it any more. */
  get over(): AbortSignal {
    return this.closed.signal;
  }

  /** Where the two keep their files. */
  get dir(): string {
    return (this.folder ??= mkdtempSync(join(tmpdir(), "waybill-demo-")));
  }

  /** Hands over what ends a thing that was started. One that comes up when all has been closed is ended at once. */
  async started(end: () => Promise<void>): Promise<void> {
    if (this.closing === null) return void this.ends.push(end);
    await this.closing;
    await this.end(end);
    throw new Error("the demo is over");
  }

  /** Ends everything, the last thing first. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed.abort();
      await this.end(...this.ends.reverse());
    })();
    return this.closing;
  }

  /** The folder goes last. One that will not go is no reason to lose what the act found. */
  private async end(...ends: (() => unknown)[]) {
    const remove = () => this.folder !== null && rmSync(this.folder, { recursive: true, force: true, maxRetries: 5 });
    for (const end of [...ends, remove]) {
      try {
        await end();
      } catch (error) {
        this.say(`  (left behind: ${errorText(error)})`);
      }
    }
  }
}

/** Makes everything the act is played on. */
async function setStage(chain: Testnet, say: Say, remains: Remains): Promise<ActWorld> {
  /** One for each of the two, as if they ran on machines of their own. */
  const [serviceDir, shopDir] = [join(remains.dir, "service"), join(remains.dir, "shop")];
  for (const folder of [serviceDir, shopDir]) mkdirSync(folder);
  const done = (what: string, ...hashes: string[]) => {
    say(`  ${what}`);
    for (const hash of hashes) say(`    ${txLink(hash)}`);
  };
  const step = <T>(name: string, job: () => Promise<T>, seconds?: number) => persist(name, job, { say, seconds, over: remains.over });

  const keys = { merchant: Keypair.random(), payout: Keypair.random(), checkout: Keypair.random(), reconciler: Keypair.random(), buyer: Keypair.random() };
  await Promise.all(Object.values(keys).map((key) => chain.fund(key.publicKey())));
  say("  accounts, new and funded by friendbot:");
  say(`    merchant      ${keys.merchant.publicKey()}  owns the vault`);
  say(`    payout        ${keys.payout.publicKey()}  where the vault pays the merchant out`);
  say(`    checkout key  ${keys.checkout.publicKey()}  the shop's: it can open invoices and nothing else`);
  say(`    reconciler    ${keys.reconciler.publicKey()}  Waybill's: it can settle and nothing else, and gets the fee`);
  say(`    buyer         ${keys.buyer.publicKey()}`);
  const [here, usual] = [feeLimits(process.env), feeLimits({})].map(({ settlement }) => formatUnits(settlement));
  say(`  Waybill's service may pay up to ${here} XLM in network fees for one settlement, out of that money. Most take less than 0.1`);
  say(`    (unless told otherwise a service stops at ${usual}, and on 22 December testnet asked nearly that for a vault's first)`);

  const deploy = async () => {
    const { vault, receipt } = await step("deploying the shop's vault", () =>
      Vault.deploy(chain, keys.merchant, Buffer.from(PUBLISHED_WASM_HASH, "hex"), {
        owner: keys.merchant.publicKey(),
        payout: keys.payout.publicKey(),
        reconciler: keys.reconciler.publicKey(),
        feeRecipient: keys.reconciler.publicKey(),
        feeBps: FEE_BPS,
      }),
    );
    done(`vault ${vault.id}, from the published code (${PUBLISHED_WASM_HASH.slice(0, 12)}…)`, receipt.hash);
    // While testnet's rent is high this takes several accounts from the faucet, one after the other.
    const paidFor = (line: string) => say(`  its storage, paid for ahead from the faucet. ${withLink(line)}`);
    await step("paying for the vault's storage", () => extendLifetime(chain, vault.id, PAID_DAYS, paidFor), 600);
    const named = await step("naming the checkout key", () => vault.setInvoicer(keys.merchant, keys.checkout.publicKey()));
    done("the merchant names the checkout key", named.hash);
    return { vault, since: receipt.ledger };
  };
  /** The accounts that get a customer's money have to be able to hold what a shop bills in. The act itself pays in XLM. */
  const billed = knownAssets(chain.networkPassphrase).filter((known) => known.needsTrustline);
  const trust = (key: Keypair) =>
    step("opening a trustline", () => chain.submitClassic(key, billed.map(({ asset }) => Operation.changeTrust({ asset }))));
  const [{ vault, since }, ...trusts] = await Promise.all([deploy(), trust(keys.payout), trust(keys.reconciler)]);
  done(`the payout and the fee account can hold ${billed.map(({ code }) => code).join(", ")} too`, ...trusts.map((receipt) => receipt.hash));

  // The service and the set-up look for their keys in their state files, and make what is not there one after the
  // other. Put there first, the accounts and the vault made above are what they find.
  const keep = (file: string, what: object) => writeFileSync(file, `${JSON.stringify(what)}\n`, { mode: 0o600 });
  keep(join(serviceDir, "service.json"), { secret: keys.reconciler.secret(), vaults: [], webhooks: {} });
  keep(join(shopDir, "shop.json"), { vault: vault.id, invoicerSecret: keys.checkout.secret() });
  keep(join(shopDir, "shop-owner.json"), { ownerSecret: keys.merchant.secret(), payoutSecret: keys.payout.secret() });

  /** Waybill's service, on this run's state folder. Started a second time, it knows what the first one left there. */
  const startWaybill = () =>
    step("starting Waybill's service", async () => {
      const port = await freePort();
      // Webhooks to a local address: the shop's server is on this machine too, as with `npm run dev`.
      const service = await startService({ port, stateDir: serviceDir, chain, allowLocalWebhooks: true, log: (line) => remains.log.push(`[service] ${line}`) });
      // Ended when nothing of it runs any more. Until then it could still tell the shop, and write to its folder.
      const stop = () => within("ending Waybill's service", END_SECONDS, service.stop);
      await remains.started(stop);
      return { url: `http://127.0.0.1:${port}`, stop };
    });
  let waybill = await startWaybill();

  const shopPort = await freePort();
  const webhookUrl = `http://127.0.0.1:${shopPort}/shop-api/webhook`;
  const shopLog: Say = (line) => remains.log.push(`[shop] ${line}`);
  const shopKeys = await step("setting the shop's webhook", () => setUpShop({ stateDir: shopDir, serviceUrl: waybill.url, webhookUrl, chain, log: shopLog }));
  if (shopKeys.vault !== vault.id) throw new Error("setting the shop's webhook: the set-up did not find the vault that was made for it");
  const openShop = () =>
    step("starting the shop's server", async () => {
      const { server, stop: close } = await startShop({ port: shopPort, stateDir: shopDir, keys: shopKeys, site: SITE, chain, log: shopLog });
      const stop = () => within("closing the shop's server", END_SECONDS, close);
      await remains.started(stop);
      return { server, stop };
    });
  let shop = await openShop();
  say(`  webhook, set with the merchant's signature: Waybill's service will tell ${webhookUrl}`);

  return {
    shop: { vault: vault.id, port: shopPort },
    payout: keys.payout.publicKey(),
    pay: async (asset, address, amount) => {
      const [from, to] = [new Address(keys.buyer.publicKey()).toScVal(), new Address(address).toScVal()];
      const { hash, ledger } = await within("the buyer's transfer", 150, () => chain.invoke(keys.buyer, asset, "transfer", from, to, nativeToScVal(amount, { type: "i128" })));
      return { tx: hash, ledger };
    },
    invoice: (id) => vault.invoice(id),
    events: async (id) => (await fetchEvents(chain.server, [aboutInvoice(vault.id, id)], since)).events,
    balance: async (asset, holder) => BigInt(scValToNative(await chain.read(asset, "balance", new Address(holder).toScVal()))),
    closeShop: () => shop.stop(),
    openShop: async () => {
      shop = await openShop();
      return shop.server;
    },
    sender: async () => {
      // On a connection of its own, or one that the service left open would stand between the question and a port that is closed.
      const answer = await fetch(`${waybill.url}/api/vaults/${vault.id}/webhook`, { headers: { Connection: "close" }, signal: AbortSignal.timeout(10_000) });
      return (await answer.json()) as DeliveryStatus;
    },
    complaint: () => complaintIn(remains.log),
    stopService: () => waybill.stop(),
    startService: async () => {
      waybill = await startWaybill();
    },
    disk: () => filesOf(serviceDir),
    deleteRecordings: () => rmSync(join(serviceDir, "history"), { recursive: true, force: true }),
    // Nothing about this vault is older than the vault.
    audit: () => step("the audit", () => verify(vault, since)),
    now: Date.now,
    wait: sleep,
    say,
    link: txLink,
  };
}

/**
 * The act and its stage. The stage is set from the moment this is called, so
 * that `npm run demo` has it ready when the first act is over; what there is
 * to say about it is held back until `play`. `close` ends whatever was
 * started and removes its files; `play` calls it itself. `putOff` is whether
 * the service had put the payment off when the act ended, which `play` says.
 */
export function outageAct(chain: Testnet, say: Say): { play: () => Promise<Check[]>; close: () => Promise<void>; putOff: () => boolean } {
  const remains = new Remains(say);
  let putOff = false;
  let heldBack: string[] | null = [];
  const stage = setStage(chain, (line) => (heldBack === null ? say(line) : heldBack.push(line)), remains);
  stage.catch(() => undefined); // `play` hears of it

  const play = async (): Promise<Check[]> => {
    say("\nThe stage: on Stellar testnet a new vault for a shop; on this machine the shop's server and Waybill's service, both inside this demo's own process");
    for (const line of heldBack ?? []) say(line);
    heldBack = null;
    let checks = unplayed();
    try {
      const world = await stage;
      checks = await playOutage(world);
      const { vault } = world.shop;
      if (wasPaid(checks)) {
        say("\nTo look again yourself, for as long as the RPC keeps these ledgers (about a week):");
        say(`  npm run verify -- --vault ${vault}    the same audit`);
        say(`  npm run recover -- --vault ${vault}   the paid order, from the ledger alone and with no service`);
        say(`  ${contractLink(vault)}`);
      } else say(`\nThe vault of this run: ${contractLink(vault)}`);
    } catch (error) {
      say(`\n  The stage could not be set: ${errorText(error)}`);
    }
    if (!allHeld(checks) && remains.log.length > 0) {
      say("\n  What the service and the shop logged last:");
      for (const line of remains.log.slice(-LOG_LINES)) say(`    ${line}`);
      const why = putOffIn(remains.log);
      if (why !== null) say(`\n  The payment was not settled, because the service put that off. In its own words: ${why}`);
      putOff = why !== null;
    }
    await remains.close();
    return checks;
  };
  return { play, close: () => remains.close(), putOff: () => putOff };
}
