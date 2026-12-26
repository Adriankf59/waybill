/**
 * The reconciler as a small service: it watches any number of vaults,
 * answers a few HTTP calls so a web page can find it, and tells a shop's
 * server when one of its invoices is paid.
 *
 *   GET  /api/info                          who the reconciler is and what a new vault should name
 *   POST /api/vaults {id}                   ask it to watch a vault
 *   GET  /api/vaults/<id>                   is this vault watched, how did the last pass go, and does a payment wait: for an account to be put right, or because of what it costs to settle
 *   GET  /api/vaults/<id>/history           the service's recording of the vault's events
 *   GET  /api/vaults/<id>/webhook           does the vault have a webhook, and is it getting through
 *   POST /api/vaults/<id>/webhook/challenge a one-time value to sign into a webhook request
 *   PUT  /api/vaults/<id>/webhook           set or remove the webhook: {url, nonce, proof}
 *
 * Anyone may register a vault, and the service signs and pays for what it
 * settles. So it takes on only a vault that runs a build it knows (the
 * published one, or a local one it was started with) and names, in its own
 * on-chain config, this reconciler, this service's fee and its fee account. A
 * client can add `NEW_VAULTS_PER_DAY` of them, and one that nobody uses gives
 * its place back after a day. A vault that is on the list stays, whatever it
 * runs, until its owner names another reconciler. What a settlement may cost
 * is in `costs.ts`. POST and PUT count against a per-client allowance
 * (`WRITES_PER_MINUTE`); reads are answered from memory.
 *
 * It listens on 127.0.0.1 unless told otherwise: on a server, a reverse
 * proxy with TLS faces the internet (see `deploy/`).
 *
 * Only a vault's owner may set its webhook: the request is a transaction
 * signed by the owner's key that cannot be submitted (see `webhookProof` in
 * the SDK), so there are no accounts or passwords here. The ledger is asked
 * whether that key still signs for the owner's account by itself: a key that
 * leaked and was taken out of the account sets nothing.
 *
 * Kept on disk: the reconciler's key, the list of vault ids, since when the
 * new ones among them are unused, and for each webhook its address, its
 * signing secret and the last event delivered. Payment state lives in the
 * vaults.
 *
 * Also kept, in `history/`, is a recording of each watched vault's events:
 * a copy of what the network said, made because the RPC drops events after
 * about a week. Nothing the service decides depends on it. It is there for
 * receipts and audits of older payments, which say when they rest on it.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Keypair, Networks, Operation, StrKey } from "@stellar/stellar-sdk";

import {
  Chain,
  comparePositions,
  emittedBy,
  fetchEvents,
  knownAssets,
  parseEventId,
  parseRecording,
  positionKey,
  provesWebhook,
  PUBLISHED_WASM_HASH,
  recordedEvents,
  recordVault,
  storeCode,
  Vault,
  VAULT_EXTENDS_BELOW_DAYS,
  type Recording,
} from "../../sdk/src/index.ts";
import { executableOf } from "../../release/src/ledger.ts";
import { feeLimits, otherFeeLimits, PutOff, ServedVault, Spending, type PutOffBy } from "./costs.ts";
import { Deliveries, endOfLedger, parseWebhook, type StoredWebhook } from "./delivery.ts";
import { clientKey, Nonces, RateLimiter, SaidBefore } from "./guard.ts";
import { follow, MoreToSettle, NotReconciler, PayoutRefused, type InTurn, type Stopped } from "./reconcile.ts";
import { formatUnits, outcomeKey, reconcileLines } from "./report.ts";
import { backupOf, writeFileAtomic } from "./store.ts";
import { errorText } from "./errors.ts";
import { post, webhookUrlProblem } from "./webhook.ts";

/** From the end of one pass over a vault to the next one over it. */
const PASS_INTERVAL_MS = 3000;
/** Passes that run at the same time, each over another vault. Their settlements still go out one at a time. */
const PASSES_AT_ONCE = 4;
/** How soon a free worker looks again whether a vault is due. */
const IDLE_MS = 250;
/** How long a challenge for setting a webhook can be answered. */
const NONCE_LIFETIME_MS = 5 * 60_000;
/** Requests that make the service do work (register, challenge, set a webhook): this many per client per minute. */
const WRITES_PER_MINUTE = 20;
const DAY_MS = 24 * 60 * 60_000;
/** Vaults one client can add to the watch list: this many at once, and as many again over each day. Only one that was taken on counts. */
const NEW_VAULTS_PER_DAY = 10;
/** A vault that has been on the list for this long without an invoice, a checkout key or a webhook gives its place back. */
const UNUSED_FOR_MS = DAY_MS;
/** That the watch list is full is in the log once in this long. Whoever is turned away can ask as often as they like. */
const FULL_SAID_EVERY_MS = 60 * 60_000;
/** A client gets this long to send its headers, and its whole request. */
const HEADERS_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** A few vaults are passed over at a time, so the list's length sets how long a payment can wait. */
const DEFAULT_MAX_VAULTS = 200;
/** Room for a webhook request: an address and a signed transaction. */
const MAX_BODY_BYTES = 4096;
/** Transfers of which the log remembers that it has named them, a tenth of a kilobyte each. */
const REMEMBERED_LINES = 50_000;
/** How often each watched vault's recording is carried on. */
const RECORD_INTERVAL_MS = 60_000;
/** A recording with nothing new in it is still written this often, so a restart has little to read again. */
const RECORD_SAVE_MS = 10 * 60_000;
/**
 * Events of a vault's own that are held at a time while its shop is told of
 * the paid ones. Every vault can have a round of that under way, and a
 * stranger's vault can have emitted any number of them.
 */
const OWN_EVENTS_AT_ONCE = 1000;

export interface ServiceInfo {
  networkPassphrase: string;
  rpcUrl: string;
  /** Address a vault must name as its reconciler to be served. */
  reconciler: string;
  feeRecipient: string;
  feeBps: number;
  /** Code new vaults are deployed from. */
  wasmHash: string;
  vaults: number;
}

interface VaultStatus {
  /** When a pass last got through every transfer. */
  lastPassAt: number | null;
  /** What ended the last pass before that. */
  lastError: string | null;
  /**
   * A paid invoice whose token refuses to pay it out: an account has to be
   * put right first, and every later payment waits behind it. `transfer` is
   * the event id of the payment, `code` the token's own error.
   */
  waiting: { invoice: string; transfer: string; code: PayoutRefused["code"]; since: string } | null;
  /**
   * A payment that is not settled for now because of what settling it costs
   * (`PutOffBy` in `costs.ts` has the reasons, `lastError` says it in words),
   * and when it is tried again. Every later payment waits behind it.
   */
  putOff: { invoice: string; transfer: string; by: PutOffBy; until: string } | null;
}

const newStatus = (): VaultStatus => ({ lastPassAt: null, lastError: null, waiting: null, putOff: null });

/** The payment that a pass ended at because of what settling it costs. */
function putOffBy(stopped: Stopped | null): VaultStatus["putOff"] {
  if (!(stopped?.error instanceof PutOff) || stopped.transfer === null) return null;
  const { by, until } = stopped.error;
  return { invoice: String(stopped.invoiceId), transfer: positionKey(stopped.transfer.position), by, until: new Date(until).toISOString() };
}

/** The payment that waits after a pass, given what ended the pass and the one that waited before. */
export function waitingAfter(before: VaultStatus["waiting"], stopped: Stopped | null): VaultStatus["waiting"] {
  // One that got as far as a price, or into a ledger, is not refused by its token.
  if (stopped === null || stopped.error instanceof PutOff) return null;
  // With a share of what there is to read done, the pass got past all that it had read. Without an answer it got nowhere.
  if (stopped.transfer === null) return stopped.error instanceof MoreToSettle ? null : before;
  const { position } = stopped.transfer;
  const transfer = positionKey(position);
  if (stopped.error instanceof PayoutRefused) {
    const { invoiceId, code } = stopped.error;
    const since = before?.transfer === transfer ? before.since : new Date().toISOString();
    return { invoice: invoiceId.toString(), transfer, code, since };
  }
  // Trouble on the network at that payment, or before it, says nothing about
  // it. Only a pass that got past it has settled it, or given it up.
  return before !== null && comparePositions(position, parseEventId(before.transfer)) <= 0 ? before : null;
}

export type { StoredWebhook } from "./delivery.ts";

interface StoredState {
  secret?: string;
  vaults: string[];
  /**
   * When a vault was registered, by its id, for as long as nobody is known to
   * use it. A vault on the list that is not in here stays, and so does every
   * one that was on it before this was kept.
   */
  unusedSince: Record<string, number>;
  /** By vault id. */
  webhooks: Record<string, StoredWebhook>;
}

export interface ServiceOptions {
  port: number;
  /**
   * Address to listen on. 127.0.0.1 unless given: in front of the internet
   * sits a reverse proxy with TLS, not this process.
   */
  host?: string;
  /**
   * Counts requests against the address in the `X-Real-IP` header instead of
   * the connection's. Only behind a proxy that sets that header itself;
   * WAYBILL_TRUST_PROXY=1 sets it when this is left out.
   */
  trustProxy?: boolean;
  /** Folder for the key and the vault list. Must stay out of version control. */
  stateDir: string;
  chain?: Chain;
  /** Local contract build to upload at start, if there is one. */
  wasmPath?: string;
  /**
   * Folder of recordings to serve as they are, by vault id: the repository's
   * `history/`. For vaults this service does not watch, whose events the RPC
   * has dropped.
   */
  recordingsDir?: string;
  /**
   * Lets webhooks go to plain http and to private addresses. For development
   * on one machine only; WAYBILL_WEBHOOK_ALLOW_LOCAL=1 sets it when this is
   * left out.
   */
  allowLocalWebhooks?: boolean;
  log?: (line: string) => void;
}

/**
 * Reads the state file's text. Every vault on the list is kept, once, however
 * long the list is: whoever registered it was told that it is watched. An
 * entry that is no contract id, and a webhook that cannot be read, are passed
 * over, and `say` is told so.
 *
 * Text that is not the expected JSON is an error, not an empty state: starting
 * empty would make a new key and save it over the old one, and every vault
 * that names the old key would stop being served.
 */
export function parseState(text: string, say: (line: string) => void = () => undefined): StoredState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("not a JSON object");
  const { secret, vaults = [], unusedSince, webhooks } = raw as { secret?: unknown; vaults?: unknown; unusedSince?: unknown; webhooks?: unknown };
  if (secret !== undefined && typeof secret !== "string") throw new Error('"secret" is not text');
  if (!Array.isArray(vaults)) throw new Error('"vaults" is not a list');
  const ids = vaults.filter((id): id is string => typeof id === "string" && StrKey.isValidContract(id));
  if (ids.length < vaults.length) say(`${vaults.length - ids.length} of the ${vaults.length} entries on the vault list are no contract ids; they are passed over`);
  const watched = [...new Set(ids)];
  const byVault = (value: unknown): [string, unknown][] =>
    typeof value === "object" && value !== null ? Object.entries(value).filter(([id]) => watched.includes(id)) : [];

  // A webhook is kept only whole, and only for a vault that is watched.
  const kept: Record<string, StoredWebhook> = {};
  for (const [id, value] of byVault(webhooks)) {
    const hook = parseWebhook(value);
    if (hook !== null) kept[id] = hook;
    else say(`the webhook of ${id} cannot be read; it is passed over, and its owner has to set it anew`);
  }
  // Without a time that can be read the vault counts as used, and stays.
  const unused = byVault(unusedSince).filter((entry): entry is [string, number] => typeof entry[1] === "number");
  return { secret, vaults: watched, unusedSince: Object.fromEntries(unused), webhooks: kept };
}

function loadState(file: string, log: (line: string) => void): StoredState {
  if (!existsSync(file)) return { vaults: [], unusedSince: {}, webhooks: {} };
  try {
    return parseState(readFileSync(file, "utf8"), (line) => log(`${file}: ${line}`));
  } catch (error) {
    const why = errorText(error);
    const backup = existsSync(backupOf(file)) ? ` The file from before its last save is at ${backupOf(file)}.` : "";
    throw new Error(`${file} is ${why}.${backup} Repair it, or move it away to start with a new key and an empty watch list.`);
  }
}

/** The recordings in `dir`, by vault id. A file that is not a recording of the vault it is named after is passed over. */
export function loadRecordings(dir: string, networkPassphrase: string): Map<string, Recording> {
  const found = new Map<string, Recording>();
  if (!existsSync(dir)) return found;
  for (const name of readdirSync(dir)) {
    const id = /^([A-Z2-7]{56})\.json$/.exec(name)?.[1];
    if (id === undefined) continue;
    try {
      const recording = parseRecording(JSON.parse(readFileSync(join(dir, name), "utf8")));
      if (recording !== null && recording.vault === id && recording.networkPassphrase === networkPassphrase) found.set(id, recording);
    } catch {
      /* not JSON: not a recording */
    }
  }
  return found;
}

/**
 * What `GET /api/vaults/<id>/history` answers after a round of recording:
 * `held` and `text` are the recording and the answer before it, `next` is the
 * recording after it. A round that found no event still read more ledgers, so
 * it changes the answer too: a reader takes the ledgers that `ranges` leaves
 * out for ones nobody read. The answer stays only when the recording does: it
 * is full, or the round could read no ledger.
 */
export function servedText(held: Recording | null, next: Recording, text: string | undefined): string {
  return next === held && text !== undefined ? text : JSON.stringify(next);
}

/** Most vaults the service watches, from WAYBILL_MAX_VAULTS when that is a whole number above zero. */
export function maxVaults(setting: string | undefined): number {
  const wanted = Number(setting);
  return Number.isInteger(wanted) && wanted > 0 ? wanted : DEFAULT_MAX_VAULTS;
}

/** The reconciler's key: from the environment, from disk, or newly made on testnet. */
async function reconcilerKey(
  chain: Chain,
  state: StoredState,
  save: () => void,
  log: (line: string) => void,
): Promise<Keypair> {
  const fromEnv = process.env.WAYBILL_RECONCILER_SECRET;
  if (fromEnv !== undefined) return Keypair.fromSecret(fromEnv);
  if (state.secret !== undefined) return Keypair.fromSecret(state.secret);
  if (chain.networkPassphrase !== Networks.TESTNET) {
    throw new Error("Set WAYBILL_RECONCILER_SECRET; a key is only generated on testnet.");
  }
  const keypair = Keypair.random();
  await chain.fund(keypair.publicKey());
  state.secret = keypair.secret();
  save();
  log(`Made a testnet reconciler account: ${keypair.publicKey()}`);
  return keypair;
}

/**
 * The fee is paid in each invoice's own asset, and a payout to an account
 * without a trustline makes `settle` fail. Opens the trustlines the fee
 * account needs when this service holds its key, and warns otherwise.
 */
async function prepareFeeAccount(chain: Chain, reconciler: Keypair, feeRecipient: string, log: (line: string) => void) {
  for (const { code, asset, needsTrustline } of knownAssets(chain.networkPassphrase)) {
    if (!needsTrustline || (await chain.trustline(feeRecipient, asset)) !== null) continue;
    if (feeRecipient !== reconciler.publicKey()) {
      log(`Warning: fee recipient ${feeRecipient} has no ${code} trustline; ${code} invoices cannot settle.`);
      continue;
    }
    await chain.submitClassic(reconciler, [Operation.changeTrust({ asset })]);
    log(`Opened a ${code} trustline for the fee account`);
  }
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  });
  response.end(JSON.stringify(body));
}

/** A request the client got wrong. Its message is safe to send back. */
class BadRequest extends Error {}

async function readJson(request: IncomingMessage): Promise<unknown> {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > MAX_BODY_BYTES) throw new BadRequest("Request body too large");
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new BadRequest("The body is not JSON");
  }
}

export async function startService(
  options: ServiceOptions,
): Promise<{ info: () => ServiceInfo; server: Server; stop: () => Promise<void> }> {
  const log = options.log ?? console.log;
  const chain = options.chain ?? new Chain();
  mkdirSync(options.stateDir, { recursive: true });
  const stateFile = join(options.stateDir, "service.json");
  const limit = maxVaults(process.env.WAYBILL_MAX_VAULTS);
  const spending = new Spending(feeLimits(process.env));
  const spendingOnOthers = new Spending(otherFeeLimits(process.env));
  const state = loadState(stateFile, log);
  if (state.vaults.length > limit) {
    log(`The watch list holds ${state.vaults.length} vaults, more than WAYBILL_MAX_VAULTS (${limit}). All of them stay watched, and no other is taken on`);
  }
  // In one step, so a crash mid-save leaves the last whole state and not half a file.
  const save = () => writeFileAtomic(stateFile, `${JSON.stringify(state, null, 2)}\n`);

  const reconciler = await reconcilerKey(chain, state, save, log);
  const feeRecipient = process.env.WAYBILL_FEE_RECIPIENT ?? reconciler.publicKey();
  const feeBps = Number(process.env.WAYBILL_FEE_BPS ?? 50);
  await prepareFeeAccount(chain, reconciler, feeRecipient, log);

  let wasmHash = PUBLISHED_WASM_HASH;
  if (options.wasmPath !== undefined && existsSync(options.wasmPath)) {
    // Kept past the point where a vault would pay for it out of its next caller's account.
    const stored = await storeCode(chain, readFileSync(options.wasmPath), VAULT_EXTENDS_BELOW_DAYS + 1, log);
    if (stored === null) log("The local contract build is not used: storing it costs more test XLM than the faucet gives an account right now");
    else {
      wasmHash = stored.toString("hex");
      log(`Uploaded the local contract build (${wasmHash.slice(0, 12)}…)`);
    }
  }

  const statuses = new Map<string, VaultStatus>();
  for (const id of state.vaults) statuses.set(id, newStatus());

  /* ------------------------------------------------------------ recordings */

  const historyDir = join(options.stateDir, "history");
  mkdirSync(historyDir, { recursive: true });
  // What this service recorded itself, for the vaults it watches, and what
  // came with the code. Each is kept as the text it is served as.
  const recordings = new Map<string, Recording>();
  const served = new Map<string, string>();
  for (const [id, recording] of loadRecordings(historyDir, chain.networkPassphrase)) {
    if (!state.vaults.includes(id)) continue;
    recordings.set(id, recording);
    served.set(id, JSON.stringify(recording));
  }
  const shipped = new Map<string, string>();
  if (options.recordingsDir !== undefined) {
    for (const [id, recording] of loadRecordings(options.recordingsDir, chain.networkPassphrase)) {
      shipped.set(id, JSON.stringify(recording));
    }
  }
  const savedAt = new Map<string, number>();
  const forgetRecording = (id: string) => {
    recordings.delete(id);
    served.delete(id);
    savedAt.delete(id);
    for (const file of [join(historyDir, `${id}.json`), backupOf(join(historyDir, `${id}.json`))]) rmSync(file, { force: true });
  };

  /** Carries one vault's recording on. Never rejects: recording is a convenience, and the next round tries again. */
  async function record(id: string) {
    try {
      const held = recordings.get(id) ?? null;
      // Before its first invoice a vault has no history worth a scan.
      if (held === null && (await new Vault(chain, id).nextInvoiceId()) === 1n) return;
      const next = await recordVault(chain.server, chain.networkPassphrase, id, held);
      if (!statuses.has(id)) return; // dropped from the watch list meanwhile
      // No ledger read yet: nothing to keep or to answer with. A first read
      // too large to hold is kept as full, so it is not made again.
      if (next.ranges.length === 0 && !next.truncated) return;
      const grew = next.own.length + next.transfers.length !== (held === null ? 0 : held.own.length + held.transfers.length);
      recordings.set(id, next);
      served.set(id, servedText(held, next, served.get(id)));
      if (grew || held === null || Date.now() - (savedAt.get(id) ?? 0) > RECORD_SAVE_MS) {
        writeFileAtomic(join(historyDir, `${id}.json`), `${JSON.stringify(next)}\n`, 0o644);
        savedAt.set(id, Date.now());
      }
      if (held === null) log(`${id.slice(0, 8)}… recording started: ${next.own.length} vault events, ${next.transfers.length} transfers in`);
    } catch {
      /* the RPC was busy or away; nothing is lost that the next round cannot read */
    }
  }
  const info = (): ServiceInfo => ({
    networkPassphrase: chain.networkPassphrase,
    rpcUrl: chain.rpcUrl,
    reconciler: reconciler.publicKey(),
    feeRecipient,
    feeBps,
    wasmHash,
    vaults: state.vaults.length,
  });

  /* ------------------------------------------------------------ the watch list */

  /** Code a vault may run to be taken on: the published build, and the local one if this service was started with it. */
  const builds = new Set([PUBLISHED_WASM_HASH, wasmHash]);
  const newVaults = new RateLimiter(NEW_VAULTS_PER_DAY, DAY_MS);
  let fullSaidAt = -Infinity;

  /** The answer to a vault there is no room for. The operator is told too, but not each time. */
  function full(id: string): [number, unknown] {
    if (Math.abs(Date.now() - fullSaidAt) >= FULL_SAID_EVERY_MS) {
      fullSaidAt = Date.now();
      log(`The watch list is full (${state.vaults.length} of ${limit}, WAYBILL_MAX_VAULTS). ${id} was turned away, and so is every other vault until there is room`);
    }
    return [503, { error: "The watch list is full" }];
  }

  /**
   * What speaks against settling for a vault, as the answer to whoever asked,
   * or null when nothing does. Its code comes first: a contract of a
   * stranger's making can say anything of itself, and its `settle` can do
   * anything. The known builds pay the merchant and the fee account and nobody
   * else, and a vault keeps its code for good.
   */
  async function objection(id: string): Promise<[number, unknown] | null> {
    const runs = await executableOf(chain.server, id);
    if (runs === null) return [404, { error: "No vault found at that id" }];
    if (!builds.has(runs)) return [409, { error: `That contract runs code this service does not know (${runs}). It watches vaults that run ${[...builds].join(" or ")}` }];
    const config = await new Vault(chain, id).config();
    if (config.reconciler !== reconciler.publicKey()) return [409, { error: `That vault names another reconciler (${config.reconciler})` }];
    if (config.feeRecipient !== feeRecipient || config.feeBps !== feeBps) {
      return [409, { error: `That vault pays a fee of ${config.feeBps} basis points to ${config.feeRecipient}. This service works for ${feeBps}, paid to ${feeRecipient}` }];
    }
    return null;
  }

  /** Takes a vault onto the list, if it is one this service settles for and there is room. */
  async function register(id: unknown, client: string): Promise<[number, unknown]> {
    if (typeof id !== "string" || !StrKey.isValidContract(id)) {
      return [400, { error: "id must be a contract id" }];
    }
    const standing = (): [number, unknown] | null => {
      if (statuses.has(id)) return [200, { watched: true }];
      return state.vaults.length >= limit ? full(id) : null;
    };
    const before = standing();
    if (before !== null) return before;
    const against = await objection(id);
    if (against !== null) return against;
    // Others have asked while the network answered, for this vault too. From here on nothing is waited for.
    const now = standing();
    if (now !== null) return now;
    if (!newVaults.take(client)) {
      return [429, { error: `This service takes on ${NEW_VAULTS_PER_DAY} new vaults a day from one address; ask again later` }];
    }
    state.vaults.push(id);
    state.unusedSince[id] = Date.now();
    statuses.set(id, newStatus());
    try {
      save();
    } catch (error) {
      // The next start would not know of it, so nobody is told that it is watched.
      state.vaults.pop();
      delete state.unusedSince[id];
      statuses.delete(id);
      throw error;
    }
    log(`Watching ${id}`);
    return [200, { watched: true }];
  }

  /* -------------------------------------------------------------- webhooks */

  const allowLocal = options.allowLocalWebhooks ?? process.env.WAYBILL_WEBHOOK_ALLOW_LOCAL === "1";
  if (allowLocal) log("Webhooks may go to local addresses: development only.");
  // One-time values an owner signs into a webhook request. Handing one out stores nothing.
  const nonces = new Nonces(NONCE_LIFETIME_MS);
  // Who is owed which paid event, and how the tries are going. See `delivery.ts`.
  const deliveries = new Deliveries(state.webhooks, {
    ownEvents: (id, fromLedger) => fetchEvents(chain.server, [emittedBy(id)], fromLedger, undefined, OWN_EVENTS_AT_ONCE),
    invoice: (id, invoiceId) => new Vault(chain, id).invoice(invoiceId),
    post: (url, headers, body) => post(url, headers, body, allowLocal),
    // For ledgers the RPC has dropped. The engine sends a recorded event only
    // if the vault itself still says the invoice is paid.
    recorded: (id) => {
      const recording = recordings.get(id);
      return recording === undefined ? null : { ranges: recording.ranges, own: recordedEvents(recording).own };
    },
    now: Date.now,
    save,
    log,
  });

  function challenge(id: string): [number, unknown] {
    return [200, { nonce: nonces.issue(id) }];
  }

  /**
   * Sets, replaces or removes (`url: null`) a vault's webhook. The request
   * must be signed by the vault's owner over a nonce this service issued.
   */
  async function setWebhook(id: string, body: { url?: unknown; nonce?: unknown; proof?: unknown } | null): Promise<[number, unknown]> {
    const { url, nonce, proof } = body ?? {};
    if ((url !== null && typeof url !== "string") || typeof nonce !== "string" || typeof proof !== "string") {
      return [400, { error: "Send url (or null), nonce and proof" }];
    }
    const used: [number, unknown] = [403, { error: "That request is too old or was already used; sign a new one" }];
    if (!nonces.valid(nonce, id)) return used;
    if (url !== null) {
      const problem = webhookUrlProblem(url, allowLocal);
      if (problem !== null) return [400, { error: `The address ${problem}` }];
    }
    const owner = (await new Vault(chain, id).config()).owner;
    if (!provesWebhook(proof, owner, chain.networkPassphrase, { vaultId: id, url: url ?? "", nonce })) {
      return [403, { error: "Not signed by the key of this vault's owner" }];
    }
    // A proof shows the key in the owner's address, and the ledger shows whether that key still speaks for the account.
    if (!(await chain.signsAlone(owner))) {
      return [403, { error: "That key alone no longer signs for the owner's account" }];
    }
    // Only now: a request someone else made up must not use up the owner's value.
    // And from here on nothing is waited for before it is, or the same request sent twice would be accepted twice.
    if (!nonces.spend(nonce)) return used;

    if (url === null) {
      delete state.webhooks[id];
      deliveries.forget(id);
      save();
      log(`${id.slice(0, 8)}… webhook removed`);
      return [200, { set: false }];
    }
    // A new secret every time. Events from before the first webhook are not
    // sent; a replaced one carries on from where the old one stood.
    const latest = (await chain.server.getLatestLedger()).sequence;
    const secret = randomBytes(32).toString("hex");
    // It may have left the list while the network answered.
    if (!statuses.has(id)) return [404, { error: "That vault is not watched here" }];
    // What the old webhook was still owed stays owed: its checkpoint, the
    // events set aside, and any gap on record carry over.
    const old = state.webhooks[id];
    state.webhooks[id] = { ...old, url, secret, after: old?.after ?? endOfLedger(latest) };
    // How the tries at the old address went says nothing about this one.
    deliveries.forget(id);
    // Its owner has signed for it, so the vault is in use before its first invoice too.
    delete state.unusedSince[id];
    save();
    log(`${id.slice(0, 8)}… webhook set to ${new URL(url).host}`);
    return [200, { set: true, secret }];
  }

  const trustProxy = options.trustProxy ?? process.env.WAYBILL_TRUST_PROXY === "1";
  const writes = new RateLimiter(WRITES_PER_MINUTE, 60_000);
  /** Who a request counts against: the client's address, or the one the proxy in front reports. */
  const clientOf = (request: IncomingMessage): string => {
    const forwarded = request.headers["x-real-ip"];
    const address = trustProxy && typeof forwarded === "string" && forwarded !== "" ? forwarded : request.socket.remoteAddress;
    return clientKey(address ?? "unknown");
  };

  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (request.method === "OPTIONS") return send(response, 204, {});
      // Reads are answered from memory. Anything that makes the service call
      // the network or sign counts against the client's allowance.
      if ((request.method === "POST" || request.method === "PUT") && !writes.take(clientOf(request))) {
        response.setHeader("Retry-After", "10");
        return send(response, 429, { error: "Too many requests; wait a little and try again" });
      }
      if (request.method === "GET" && path === "/api/info") return send(response, 200, info());
      if (request.method === "POST" && path === "/api/vaults") {
        const body = (await readJson(request)) as { id?: unknown } | null;
        const [status, result] = await register(body?.id, clientOf(request));
        return send(response, status, result);
      }
      const hook = /^\/api\/vaults\/([A-Z2-7]{56})\/webhook(\/challenge)?$/.exec(path);
      if (hook?.[1] !== undefined) {
        const id = hook[1];
        if (!statuses.has(id)) return send(response, 404, { error: "That vault is not watched here" });
        if (hook[2] !== undefined) {
          if (request.method !== "POST") return send(response, 404, { error: "Not found" });
          const [status, result] = challenge(id);
          return send(response, status, result);
        }
        if (request.method === "GET") return send(response, 200, deliveries.status(id));
        if (request.method === "PUT") {
          const [status, result] = await setWebhook(id, (await readJson(request)) as Record<string, unknown> | null);
          return send(response, status, result);
        }
        return send(response, 404, { error: "Not found" });
      }
      const history = /^\/api\/vaults\/([A-Z2-7]{56})\/history$/.exec(path);
      if (request.method === "GET" && history?.[1] !== undefined) {
        const text = served.get(history[1]) ?? shipped.get(history[1]);
        if (text === undefined) return send(response, 404, { error: "No recording of that vault here" });
        response.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
        return response.end(text);
      }
      const match = /^\/api\/vaults\/([A-Z2-7]{56})$/.exec(path);
      if (request.method === "GET" && match?.[1] !== undefined) {
        const status = statuses.get(match[1]);
        return send(response, 200, status === undefined ? { watched: false } : { watched: true, ...status });
      }
      send(response, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof BadRequest) return send(response, 400, { error: error.message });
      // Network and RPC trouble stays in the log: its text is no business of the caller's.
      log(`Request ${request.method} ${request.url ?? ""} failed: ${errorText(error)}`);
      if (!response.headersSent) send(response, 500, { error: "Something went wrong; try again" });
    }
  });
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  // An empty setting is none. To Node an empty host is every address there is.
  const host = options.host || "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, resolve);
  });
  const { port } = server.address() as AddressInfo;
  log(`Listening on ${host}:${port}${trustProxy ? ", counting clients by X-Real-IP" : ""}`);
  const { settlement, day } = spending.limits;
  log(`Pays at most ${formatUnits(settlement)} XLM in network fees for one settlement, and ${formatUnits(day)} for one vault in a day`);
  const other = spendingOnOthers.limits;
  log(`For invoices in tokens it does not know: at most ${formatUnits(other.settlement)} XLM, and ${formatUnits(other.day)} in a day`);

  // Skipped transfers can be looked at again; print each one once, and once more when it is settled after all.
  const printed = new SaidBefore(REMEMBERED_LINES);
  // The next pass over each vault, which goes on from what the last one read.
  // In memory only: a restart reads everything again.
  const passes = new Map<string, ReturnType<typeof follow>>();
  // Every settlement is signed by the same account, and its sequence number
  // allows one transaction at a time, whichever vault it is for.
  let lastSettle: Promise<unknown> = Promise.resolve();
  const inTurn: InTurn = (job) => {
    const run = lastSettle.then(job, job);
    lastSettle = run.catch(() => undefined);
    return run;
  };

  /**
   * Whether a vault has been on the list for a day and nobody uses it. Anyone
   * can register vaults and the list has an end, so such a one does not keep
   * its place. One that has an invoice is in use, and so is one whose owner
   * has named a checkout key (or set a webhook: see `setWebhook`): that shop
   * is being built, and its first order can come on any day. The vault is
   * asked once, and stays from then on.
   */
  async function unusedForLong(id: string): Promise<boolean> {
    const since = state.unusedSince[id];
    if (since === undefined || Date.now() - since < UNUSED_FOR_MS) return false;
    const vault = new Vault(chain, id);
    const [next, checkoutKey] = await Promise.all([vault.nextInvoiceId(), vault.invoicer()]);
    if (next === 1n && (checkoutKey ?? null) === null) return true;
    delete state.unusedSince[id];
    save();
    return false;
  }

  /** Takes a vault off the list, with everything that is kept for it. Registering it again brings it back. */
  function drop(id: string, why: string) {
    state.vaults = state.vaults.filter((watched) => watched !== id);
    delete state.unusedSince[id];
    delete state.webhooks[id];
    statuses.delete(id);
    passes.delete(id);
    forgetRecording(id);
    deliveries.forget(id);
    log(`${id.slice(0, 8)}… ${why}; no longer watching it`);
    try {
      save();
    } catch (error) {
      // The next save writes it. Should a new start come first, the vault is asked again.
      log(`That could not be saved: ${errorText(error)}`);
    }
  }

  /**
   * The shops that are being told of paid invoices, and whether another one
   * was paid since that began. Telling runs beside the passes. A shop that is
   * slow to answer, or has a day's orders to hear of, holds up its own news
   * then, and nobody's settlements. One round at a time for a vault, or two
   * would send the same event.
   */
  const telling = new Map<string, { again: boolean; done: Promise<void> }>();
  function tell(id: string, paid: boolean) {
    const under = telling.get(id);
    if (under !== undefined) {
      under.again ||= paid;
      return;
    }
    const round = { again: paid, done: Promise.resolve() };
    telling.set(id, round);
    round.done = (async () => {
      do {
        const paidNow = round.again;
        round.again = false;
        await deliveries.deliver(id, paidNow);
      } while (round.again);
      telling.delete(id);
    })();
  }

  /**
   * One pass over one vault. Never rejects: what goes wrong is kept as the
   * vault's status. True when it ended because it had done its share, and
   * there is more to settle.
   */
  async function pass(id: string): Promise<boolean> {
    const status = statuses.get(id);
    if (status === undefined) return false;
    const failed = (error: unknown, invoiceId: bigint | null = null) => {
      const said = errorText(error);
      // With the invoice, whatever went wrong there: the payments after it wait, and its owner can cancel it.
      const message = invoiceId === null || said.startsWith("invoice ") ? said : `invoice ${invoiceId}: ${said}`;
      const waits = error instanceof PayoutRefused || error instanceof PutOff;
      if (status.lastError !== message) log(`${id.slice(0, 8)}… ${waits ? "waiting" : "pass failed"}: ${message}`);
      status.lastError = message;
    };
    try {
      if (await unusedForLong(id)) {
        drop(id, "has had no invoice, no checkout key and no webhook for a day");
        return false;
      }
      const next = passes.get(id) ?? follow(new ServedVault(chain, id, spending, spendingOnOthers), reconciler, 0, inTurn);
      passes.set(id, next);
      const report = await next();
      const fresh = report.outcomes.filter((outcome) => printed.isNew(`${id}:${outcomeKey(outcome)}`));
      if (fresh.length > 0) {
        log(`${id.slice(0, 8)}… ${reconcileLines({ ...report, outcomes: fresh, stopped: null }).slice(1).join("\n")}`);
      }
      const { stopped } = report;
      status.waiting = waitingAfter(status.waiting, stopped);
      status.putOff = putOffBy(stopped);
      const more = stopped?.error instanceof MoreToSettle;
      if (stopped === null) {
        status.lastPassAt = Date.now();
        status.lastError = null;
      } else if (more) {
        // Nothing went wrong. It has had its share, and goes on when the others have had theirs.
        status.lastError = null;
      } else failed(stopped.error, stopped.invoiceId);
      // A payment that cannot be settled keeps no shop from hearing about the
      // ones that are. Only when the network did not even answer about it is
      // this no time to ask it for more, unless the pass has just paid an invoice.
      const paid = report.outcomes.some((outcome) => outcome.kind === "settled" && outcome.status === "Paid");
      const silent = stopped !== null && stopped.transfer !== null && stopped.invoiceId === null;
      if (paid || !silent) tell(id, paid);
      return more;
    } catch (error) {
      // The owner named another reconciler. Nothing can be settled for
      // this vault any more, so it gives its place on the list back; if
      // it names this one again, registering it again brings it back.
      if (error instanceof NotReconciler) drop(id, "names another reconciler now");
      else failed(error);
      return false;
    }
  }

  let running = true;
  /** What ends each sleep under way before its time. `stop` does, or it would wait a minute for the recorder. */
  const sleeping = new Set<() => void>();
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (!running) return resolve();
      const wake = () => {
        clearTimeout(timer);
        sleeping.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      sleeping.add(wake);
    });
  // A few workers, each with the vault that has waited longest. Reading is
  // most of a pass, and how long a vault waits for its turn is how long a
  // payment to it can go unseen. There are no rounds that all vaults share:
  // someone can send one vault thousands of transfers, and that must hold up
  // one worker and not the other vaults.
  const dueAt = new Map<string, number>();
  const busy = new Set<string>();
  const next = () => {
    const now = Date.now();
    const due = (id: string) => dueAt.get(id) ?? 0;
    return state.vaults
      // Due further ahead than one interval means that this clock was set back.
      .filter((id) => !busy.has(id) && (due(id) <= now || due(id) > now + PASS_INTERVAL_MS))
      .sort((a, b) => due(a) - due(b))[0];
  };
  const work = async () => {
    while (running) {
      const id = next();
      if (id === undefined) {
        await sleep(IDLE_MS);
        continue;
      }
      busy.add(id);
      const more = await pass(id);
      busy.delete(id);
      // One that has more to settle is due again at once, behind the ones that have waited longer. Alone it loses nothing by its share.
      dueAt.set(id, Date.now() + (more ? 0 : PASS_INTERVAL_MS));
    }
  };
  const workers = Array.from({ length: PASSES_AT_ONCE }, work);

  // Recording runs beside the passes and never holds them up.
  const recorder = (async () => {
    while (running) {
      for (const id of [...state.vaults]) {
        if (!running) break;
        await record(id);
      }
      await sleep(RECORD_INTERVAL_MS);
    }
  })();
  const ended = Promise.all([...workers, recorder]);

  return {
    info,
    server,
    /**
     * Ends the service, and resolves when it has ended. A pass, a recording,
     * a round of telling a shop or a request under way is finished first:
     * until then it can still send an event, and write to the state folder.
     */
    stop: async () => {
      running = false;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const wake of [...sleeping]) wake();
      await ended;
      // Only a pass starts one of these, and the passes have ended.
      await Promise.all([...telling.values()].map(({ done }) => done));
      // Whoever still holds a connection open gets as long as a request does, and no longer.
      const cut = setTimeout(() => server.closeAllConnections(), REQUEST_TIMEOUT_MS);
      await closed;
      clearTimeout(cut);
    },
  };
}
