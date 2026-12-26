/**
 * Whether what the README cites is there. The stellar.expert links of
 * README.md and docs/status.md are looked up on the network itself: on the
 * RPC, and on Horizon for the transactions the RPC has dropped. So is the
 * payment an order proof names, when they link to one. What the README calls
 * live is asked whether it answers, and the demo shop's vault is held against
 * the deployment manifest by the `judge` of `verify:deployment`, short of the
 * signature, which takes the GitHub CLI.
 *
 * Whether the words beside a link are right is left to the reader. That a
 * transaction went through, and that it names a contract its page links to,
 * is held here. What it did is printed, to be held against the line that
 * cites it, and the result says so.
 *
 * It takes no key and sends nothing but public ids and hashes. A source that
 * gives no usable answer leaves an item NOT CHECKED: never FAIL, never PASS.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { Address, extractBaseAddress, hash as sha256, type OperationRecord, rpc, scValToNative, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

import { errorText } from "../../reconciler/src/errors.ts";
import { isFeeBump, knownAssets, PUBLISHED_WASM_HASH, TESTNET_RPC_URL } from "../../sdk/src/index.ts";
import type { OrderProof } from "../../shop/src/proof.ts";
import { artifactOf, judge, sha256Hex, short, type Artifact, type Deployed, type Deployment, type Reading } from "./deployment.ts";
import { attestationsOf, codeOf, executableOf, GITHUB_API } from "./evidence.ts";

/** The pages whose links are looked up, as seen from the repository's root. */
export const CITING = ["README.md", "docs/status.md"];
/** The deployment the README calls live. */
export const SITE = "https://waybill.adrianfirmansyah.com";
/** The pages of it a reader is sent to. */
const LIVE_PAGES = ["/", "/judge/", "/shop/", "/recovery/", "/proof/", "/docs/"];
/**
 * Testnet's Horizon, run by the SDF like the RPC. The RPC keeps about seven
 * days and answers NOT_FOUND alike for an older transaction and for one
 * nobody sent. Horizon keeps the network's history: on 24 Dec 2026 it still
 * returned the transactions of 14 Dec that the RPC no longer had.
 */
export const HORIZON_URL = "https://horizon-testnet.stellar.org";

/** Who is asked, under the names the report gives them. */
export const sourcesOf = (site: string) => ({ RPC: TESTNET_RPC_URL, Horizon: HORIZON_URL, GitHub: GITHUB_API, site });
type Source = keyof ReturnType<typeof sourcesOf>;

// --- the links -------------------------------------------------------------------

/** The text of the citing pages, by file name. */
export type Pages = Record<string, string>;

/** What `link` captures in `pages`: each link once, with every line that has it (`README.md:40`), in the order they first appear. */
function linksIn(pages: Pages, link: RegExp): { parts: (string | undefined)[]; cited: string[] }[] {
  const found = new Map<string, { parts: (string | undefined)[]; cited: string[] }>();
  for (const [page, text] of Object.entries(pages)) {
    for (const [index, line] of text.split("\n").entries()) {
      for (const [, ...parts] of line.matchAll(link)) {
        const known = found.get(parts.join("/")) ?? { parts, cited: [] };
        const place = `${page}:${index + 1}`;
        if (!known.cited.includes(place)) known.cited.push(place);
        found.set(parts.join("/"), known);
      }
    }
  }
  return [...found.values()];
}

/** A link to the explorer. */
export interface Citation {
  /** As the link says it: `testnet`, `public`. */
  network: string;
  /** As the link says it: `tx`, `contract`. */
  kind: string;
  id: string;
  cited: string[];
}

const EXPLORER_LINK = /https?:\/\/(?:www\.)?stellar\.expert\/explorer\/([\w-]+)\/([\w-]+)\/([\w-]*)/g;

export const citationsOf = (pages: Pages): Citation[] =>
  linksIn(pages, EXPLORER_LINK).map(({ parts: [network = "", kind = "", id = ""], cited }) => ({ network, kind, id, cited }));

const OUR_SITE = SITE.replaceAll(".", "\\.");
/** A page's address ends with a slash, which tells it from `/api/info`. Only the front page may go without. */
const PAGE_LINK = new RegExp(`${OUR_SITE}((?:/[\\w-]+)*/)?(?![\\w/-])`, "g");
const PROOF_LINK = new RegExp(`${OUR_SITE}/proof/\\?id=([\\w-]*)`, "g");

const proofLinksIn = (pages: Pages) => linksIn(pages, PROOF_LINK).map(({ parts: [id = ""], cited }) => ({ id, cited }));

/** The site's pages to ask for, by path, with the lines that link to them: the known ones, and any other the pages link to. */
export function livePagesOf(pages: Pages): Map<string, string[]> {
  const live = new Map<string, string[]>(LIVE_PAGES.map((path) => [path, []]));
  // The front page is linked to with its slash and without.
  for (const { parts: [path = "/"], cited } of linksIn(pages, PAGE_LINK)) live.set(path, [...(live.get(path) ?? []), ...cited]);
  return live;
}

// --- asking ----------------------------------------------------------------------

/** One read of a public source. What goes wrong with it becomes a reason, never an answer. */
export type Ask = <T>(who: string, read: () => Promise<T>) => Promise<Reading<T>>;

/** Links looked up side by side. The servers are other people's. */
const AT_ONCE = 8;

/** `read`, or an error once it has taken `limitMs`: a source that says nothing must not hold up the rest. */
async function within<T>(limitMs: number, read: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`nothing in ${limitMs / 1000} seconds`)), limitMs);
  });
  try {
    return await Promise.race([read(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What went wrong, short enough for one line. Node's fetch says "fetch failed" and keeps the reason in `cause`. */
function reason(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  const code = typeof cause === "object" && cause !== null && "code" in cause ? `: ${String(cause.code)}` : "";
  return `${errorText(error).split("\n")[0]}${code}`.slice(0, 160);
}

/** Asks a source, and once more after a pause when the first try fails. */
export function asking({ pauseMs = 1_000, limitMs = 10_000 } = {}): Ask {
  return async (who, read) => {
    const attempt = () => within(limitMs, read);
    try {
      return { read: true, value: await attempt().catch(() => sleep(pauseMs).then(attempt)) };
    } catch (error) {
      return { read: false, why: `${who} gave no usable answer (${reason(error)})` };
    }
  };
}

/** For --offline. No read is ever started, so nobody can be asked by mistake. */
export const askNobody: Ask = async (who) => ({ read: false, why: `would ask ${who}` });

interface Answer {
  status: number;
  body: string;
  /** Where a redirect leads, or null. */
  to: string | null;
}

/**
 * One GET. A redirect is an answer like any other and is not followed: what
 * stands at its end, on this host or on another, would pass for the address
 * that was asked.
 */
async function get(url: string): Promise<Answer> {
  const response = await fetch(url, { headers: { "user-agent": "waybill-verify-evidence" }, redirect: "manual" });
  return { status: response.status, body: await response.text(), to: response.headers.get("location") };
}

/** The fields of a JSON object, or none when the text is not one. */
function fieldsOf(body: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// --- the ledger --------------------------------------------------------------------

/** What a transaction did, as its own envelope says. */
export interface Deed {
  /** In a few words: enough to hold it against the line that cites it. */
  did: string;
  /** The contracts it names, by their whole ids. */
  names: string[];
}

/** A transaction, as the RPC or Horizon tells it. */
interface Sent extends Deed {
  by: Source;
  successful: boolean;
  /** When its ledger closed, in UTC. */
  closed: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const brief = (id: string) => (id.length > 20 ? `${id.slice(0, 5)}…${id.slice(-5)}` : id);
const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;

/** Who was paid. A `W…` address is a vault's id with the number of an invoice after it. */
function payeeOf(address: string): string {
  if (!StrKey.isValidMuxedContract(address)) return brief(address);
  const invoice = Buffer.from(StrKey.decodeMuxedContract(address)).readBigUInt64BE(32);
  return `${brief(address)}, invoice ${invoice} of ${brief(extractBaseAddress(address))}`;
}

/** The id of the contract an operation made. It follows from its maker, a salt and the network. */
function madeId({ contractIdPreimage }: xdr.CreateContractArgs | xdr.CreateContractArgsV2, passphrase: string): string {
  const networkId = sha256(Buffer.from(passphrase));
  const named = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({ networkId, contractIdPreimage }));
  return StrKey.encodeContract(sha256(named.toXDR()));
}

const settling = (invoice: string, vault: string) => `settle invoice ${invoice} on ${brief(vault)}`;

/** An amount of a token this project knows, or null for one it does not: how many decimals that has is not known here. */
function sumOf(token: string, units: xdr.ScVal, passphrase: string): string | null {
  const known = knownAssets(passphrase).find(({ contract }) => contract === token);
  return known === undefined ? null : `${Number(scValToNative(units)) / 1e7} ${known.code}`;
}

/** What one operation did, in a few words. */
function didOf(operation: OperationRecord, passphrase: string): string {
  if (operation.type !== "invokeHostFunction") return operation.type;
  const { func } = operation;
  if (func.type === "hostFunctionTypeUploadContractWasm") return "uploaded code";
  if (func.type !== "hostFunctionTypeInvokeContract") {
    const { executable } = func.value;
    const runs = executable.type === "contractExecutableWasm" ? short(hex(executable.wasmHash.value)) : executable.type;
    return `created ${brief(madeId(func.value, passphrase))} from ${runs}`;
  }
  const { contractAddress, args } = func.invokeContract;
  const called = String(func.invokeContract.functionName);
  const contract = Address.fromScAddress(contractAddress).toString();
  const [first, second, third] = args;
  // transfer(from, to, amount) of a token, and the vault's settle(cursor, invoice, amount).
  if (called === "transfer" && second !== undefined && third !== undefined) {
    const sum = sumOf(contract, third, passphrase);
    if (sum !== null) return `${sum} to ${payeeOf(String(scValToNative(second)))}`;
  }
  if (called === "settle" && second !== undefined) return settling(String(scValToNative(second)), contract);
  // issue_invoice(asset, amount, …), signed by the checkout key, and create_invoice, by the owner.
  if (/^(issue|create)_invoice$/.test(called) && first !== undefined && second !== undefined) {
    const sum = sumOf(String(scValToNative(first)), second, passphrase);
    if (sum !== null) return `${called} for ${sum} on ${brief(contract)}`;
  }
  return `${called} on ${brief(contract)}`;
}

/**
 * The contracts one operation names: the one it calls or makes, and those
 * among its arguments. An invoice's address names the vault it belongs to. A
 * token everyone uses is left out: that a payment was in USDC says nothing
 * about whose it was.
 */
function namedBy(operation: OperationRecord, passphrase: string): string[] {
  if (operation.type !== "invokeHostFunction") return [];
  const { func } = operation;
  if (func.type === "hostFunctionTypeUploadContractWasm") return [];
  if (func.type !== "hostFunctionTypeInvokeContract") return [madeId(func.value, passphrase)];
  const { contractAddress, args } = func.invokeContract;
  const tokens = knownAssets(passphrase).map((known) => known.contract);
  return [contractAddress, ...args.flatMap((arg) => (arg.type === "scvAddress" ? [arg.address] : []))]
    .map((named) => Address.fromScAddress(named).toString())
    .map((named) => (StrKey.isValidMuxedContract(named) ? extractBaseAddress(named) : named))
    .filter((named) => StrKey.isValidContract(named) && !tokens.includes(named));
}

/**
 * What transaction `hash` did, from the envelope a source gave for it. The
 * envelope has to hash to it. That takes in the network's passphrase, so
 * neither another transaction nor another network's passes for this one.
 */
export function deedOf(envelope: xdr.TransactionEnvelope | string, hash: string, passphrase: string): Deed {
  const sent = TransactionBuilder.fromXDR(envelope, passphrase);
  const tx = isFeeBump(sent) ? sent.innerTransaction : sent;
  if (![sent, tx].some((one) => hex(one.hash()) === hash)) throw new Error("the envelope it gave is another transaction's");
  const all = tx.operations.map((operation) => didOf(operation, passphrase));
  return {
    did: all.length > 3 ? `${all.slice(0, 3).join(", ")} and ${all.length - 3} more` : all.join(", "),
    names: [...new Set(tx.operations.flatMap((operation) => namedBy(operation, passphrase)))],
  };
}

async function sentByRpc(server: rpc.Server, hash: string, passphrase: string): Promise<Sent | null> {
  const found = await server.getTransaction(hash);
  if (found.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return null;
  const successful = found.status === rpc.Api.GetTransactionStatus.SUCCESS;
  return { by: "RPC", successful, closed: utc(Number(found.createdAt) * 1000), ...deedOf(found.envelopeXdr, hash, passphrase) };
}

interface Horizon {
  passphrase: string;
  /** The oldest ledger it keeps. */
  since: number;
}

async function horizonItself(): Promise<Horizon> {
  const { status, body } = await get(`${HORIZON_URL}/`);
  if (status !== 200) throw new Error(`HTTP ${status}`);
  const { network_passphrase: passphrase, history_elder_ledger: since } = fieldsOf(body);
  if (typeof passphrase !== "string" || typeof since !== "number") throw new Error("it does not say which network it serves");
  return { passphrase, since };
}

/** Horizon's own word for "no such transaction". A 404 from something in front of it does not carry this. */
const NO_SUCH = "https://stellar.org/horizon-errors/not_found";
/** A history that starts within a network's first hours has left out nothing these pages could cite. */
const FROM_THE_START = 10_000;

async function sentByHorizon({ passphrase, since }: Horizon, hash: string): Promise<Sent | null> {
  const { status, body } = await get(`${HORIZON_URL}/transactions/${hash}`);
  const { type, successful, created_at: created, envelope_xdr: envelope } = fieldsOf(body);
  if (status === 404 && type === NO_SUCH) {
    if (since > FROM_THE_START) throw new Error(`it does not have it, and keeps nothing from before ledger ${since}`);
    return null;
  }
  if (status !== 200) throw new Error(`HTTP ${status}`);
  if (typeof successful !== "boolean" || typeof created !== "string" || typeof envelope !== "string") throw new Error("not a transaction");
  return { by: "Horizon", successful, closed: utc(Date.parse(created)), ...deedOf(envelope, hash, passphrase) };
}

/**
 * A server of the ledger, asked first which network it serves. One that does
 * not say, or serves another, is asked nothing more: what it would answer
 * counts for nothing, and a run with no way out ends soon.
 */
async function openSource<T extends { passphrase: string }>(who: string, passphrase: string, ask: Ask, identify: () => Promise<T>) {
  const itself = await ask(who, identify);
  const usable: Reading<T> = itself.read && itself.value.passphrase !== passphrase ? { read: false, why: `${who} serves another network` } : itself;
  return {
    itself,
    read: async <R>(read: (itself: T) => Promise<R>): Promise<Reading<R>> => (usable.read ? ask(who, () => read(usable.value)) : usable),
  };
}

/** What the ledger says about an id. A value of null is its word that there is no such thing. */
interface Ledger {
  /** The passphrase of the network the RPC serves. */
  network: Reading<string>;
  /** What a contract runs, as `executableOf` says it. */
  runs: (contract: string) => Promise<Reading<string | null>>;
  code: (sha256: string) => Promise<Reading<Artifact | null>>;
  sent: (hash: string) => Promise<Reading<Sent | null>>;
}

async function openLedger(passphrase: string, ask: Ask): Promise<Ledger> {
  const server = new rpc.Server(TESTNET_RPC_URL);
  const [recent, whole] = await Promise.all([
    openSource("the RPC", passphrase, ask, () => server.getNetwork()),
    openSource("Horizon", passphrase, ask, horizonItself),
  ]);
  return {
    network: recent.itself.read ? { read: true, value: recent.itself.value.passphrase } : recent.itself,
    runs: (contract) => recent.read(() => executableOf(server, contract)),
    code: (sha256) =>
      recent.read(async () => {
        const code = await codeOf(server, sha256);
        return code === null ? null : artifactOf(code);
      }),
    // The RPC first, then Horizon for what the RPC does not have. Only Horizon can say that there is no such transaction.
    sent: async (hash) => {
      const now = await recent.read(() => sentByRpc(server, hash, passphrase));
      if (now.read && now.value !== null) return now;
      const ever = await whole.read((horizon) => sentByHorizon(horizon, hash));
      if (ever.read) return ever;
      return { read: false, why: `${now.read ? "the RPC, which keeps about seven days, does not have it" : now.why}; ${ever.why}` };
    },
  };
}

// --- the verdicts --------------------------------------------------------------------

export type Status = "PASS" | "FAIL" | "NOT CHECKED";
export type Group = "contract" | "transaction" | "other" | "proof" | "live" | "release" | "control";

/** One thing that was looked up, and what came of it. */
export interface Item {
  group: Group;
  /** A contract id, a transaction hash, a proof's id, an address on the site, or a layer of the release. */
  subject: string;
  status: Status;
  detail: string;
  /** Who answered, or null when nobody did or nobody had to be asked. */
  source: Source | null;
  /** The lines that cite it. */
  cited: string[];
}
type Verdict = Pick<Item, "status" | "detail" | "source">;

/** Whether something that is there is what it should be, and how to say so. Null is neither: nothing here says what it should be. */
type Holds<T> = (found: T) => [holds: boolean | null, detail: string];

const unchecked = (detail: string): Verdict => ({ status: "NOT CHECKED", detail, source: null });

function verdictOf<T>(reading: Reading<T | null>, source: Source, holds: Holds<T>): Verdict {
  if (!reading.read) return unchecked(reading.why);
  const [ok, detail] = reading.value === null ? [false, "not found"] : holds(reading.value);
  return { status: ok === null ? "NOT CHECKED" : ok ? "PASS" : "FAIL", detail, source };
}

/** A control asks for what is not there. Finding it would mean that this lookup finds anything. */
function controlVerdict(reading: Reading<unknown>, source: Source): Verdict {
  if (!reading.read) return unchecked(reading.why);
  if (reading.value !== null) return { status: "FAIL", detail: "found, though nobody made it: this lookup cannot say no", source };
  return { status: "PASS", detail: "not found, which is what this control expects", source };
}

/** Who answered about a transaction: whoever has it, and Horizon when nobody does. */
const teller = (sent: Reading<Sent | null>): Source => (sent.read && sent.value !== null ? sent.value.by : "Horizon");

/** The pages that `cited` is on: `README.md:40` is on README.md. */
const pagesOf = (cited: string[]) => [...new Set(cited.map((place) => place.slice(0, place.lastIndexOf(":"))))];

/**
 * A cited transaction has to have gone through, and each page that cites it
 * has to link to a contract it names: there a reader can hold the one against
 * the other. A transaction that names no contract, such as a new trustline,
 * and a page that links to none leave nothing to compare.
 */
const wentThrough =
  ({ network, cited }: Citation, citations: Citation[]): Holds<Sent> =>
  ({ successful, closed, did, names }) => {
    if (!successful) return [false, `failed on the ledger ${closed}: ${did}`];
    const contracts = citations.filter((one) => one.kind === "contract" && one.network === network);
    const about = (page: string) => {
      const linked = contracts.filter((one) => pagesOf(one.cited).includes(page));
      return linked.length === 0 || linked.some(({ id }) => names.includes(id));
    };
    const others = names.length === 0 ? [] : pagesOf(cited).filter((page) => !about(page));
    const done = `succeeded ${closed}: ${did}`;
    if (others.length === 0) return [true, done];
    return [false, `${done}; ${names.map(brief).join(" or ")} is not among the contracts ${others.join(" or ")} links to`];
  };

/** The payment an order proof names has to be what settled its invoice in its vault, at the time the proof gives. */
const paysFor =
  ({ invoice, vault }: OrderProof, tx: string, paidAt: string): Holds<Sent> =>
  ({ successful, closed, did, names }) => {
    const said = utc(Date.parse(paidAt));
    // The words cut a vault's id short. `names` has the whole of it.
    if (successful && did === settling(invoice, vault) && names.includes(vault) && closed === said) return [true, `paid by ${short(tx)}, ${closed}: ${did}`];
    return [false, `says that ${short(tx)} paid invoice ${invoice} of ${brief(vault)} at ${said}; it ${successful ? "succeeded" : "failed"} ${closed}: ${did}`];
  };

/**
 * A contract the manifest lists has to run what the manifest says. One it does
 * not list passes when it runs a build the manifest knows, which the line then
 * names. Of any other code nothing here says whether it is the right one.
 */
const rightCode =
  (id: string, { builds, contracts }: Deployment): Holds<string> =>
  (runs) => {
    const listed = contracts.find((contract) => contract.id === id);
    if (listed !== undefined && listed.build !== runs) return [false, `runs ${short(runs)}, the manifest says ${short(listed.build)}`];
    const build = builds.find(({ sha256 }) => sha256 === runs);
    if (build === undefined) return [null, `runs ${short(runs)}, no build the manifest knows, and nothing here says what it should run`];
    const named = `runs ${short(runs)}, ${build.kind === "release" ? `release ${build.tag}` : "a build no workflow made"}`;
    return [true, listed === undefined ? `${named}; the manifest lists this build, not this contract` : named];
  };

/** An answer of the site that has to be a 200, and then what `holds` makes of its body. */
const served =
  (holds: Holds<string>): Holds<Answer> =>
  ({ status, body, to }) =>
    status === 200 ? holds(body) : [false, `answers HTTP ${status}${to === null ? "" : ` and leads to ${to}`}`];

const ourPage: Holds<string> = (body) => {
  const title = /<title>([^<]*)<\/title>/.exec(body)?.[1] ?? "";
  return title.includes("Waybill") ? [true, `200, "${title}"`] : [false, `200, but not a page of Waybill's (its title is "${title}")`];
};

/** The body is the proof page's, with its scripts' behind it when the page alone had no such proof. */
const hasProof =
  (id: string): Holds<string> =>
  (body) =>
    body.includes(id) ? [true, "200, with this proof in it"] : [false, "200, and neither the page nor a script of it has this proof"];

/** The site's control. One that answers for a page nobody made would answer for a page that is gone. */
const noSuchPage: Holds<Answer> = ({ status }) =>
  status === 404 ? [true, "not found, which is what this control expects"] : [false, `answers HTTP ${status} for a page nobody made: this lookup cannot say no`];

const publishedCode: Holds<string> = (body) => {
  const { wasmHash } = fieldsOf(body);
  if (wasmHash === PUBLISHED_WASM_HASH) return [true, `names ${short(PUBLISHED_WASM_HASH)}, the code in packages/sdk/src/published.ts`];
  return [false, `names ${typeof wasmHash === "string" ? short(wasmHash) : "no code"}, packages/sdk/src/published.ts has ${short(PUBLISHED_WASM_HASH)}`];
};

/** The shop has to use the vault the README links to, and the manifest has to list that one as the shop's. */
const linkedVault =
  (citations: Citation[], shop: Deployed): Holds<string> =>
  (body) => {
    const { vault } = fieldsOf(body);
    if (typeof vault !== "string") return [false, "names no vault"];
    const linked = citations.some(({ id, cited }) => id === vault && cited.some((place) => place.startsWith("README.md:")));
    if (!linked) return [false, `names ${brief(vault)}, which README.md does not link to`];
    if (vault !== shop.id) return [false, `names ${brief(vault)}, the manifest lists ${brief(shop.id)} as the shop's`];
    return [true, `names ${brief(vault)}, the vault README.md links to`];
  };

// --- the check -------------------------------------------------------------------------

export interface Plan {
  pages: Pages;
  deployment: Deployment;
  /** The order proofs this repository publishes. */
  proofs: OrderProof[];
  /** Where the live deployment is looked for. */
  site: string;
}

async function citedVerdict(citation: Citation, citations: Citation[], deployment: Deployment, ledger: Ledger): Promise<Verdict> {
  const { network, kind, id } = citation;
  if (kind !== "tx" && kind !== "contract") return unchecked("only contracts and transactions are looked up");
  const wellFormed = kind === "tx" ? HEX64.test(id) : StrKey.isValidContract(id);
  if (!wellFormed) return { status: "FAIL", detail: `the link names no ${kind === "tx" ? "transaction" : "contract"}`, source: null };
  if (network !== deployment.network.name) return unchecked(`on ${network}, and only ${deployment.network.name} is read here`);
  if (kind === "contract") return verdictOf(await ledger.runs(id), "RPC", rightCode(id, deployment));
  const sent = await ledger.sent(id);
  return verdictOf(sent, teller(sent), wentThrough(citation, citations));
}

async function linkItems(citations: Citation[], deployment: Deployment, ledger: Ledger): Promise<Item[]> {
  const itemOf = async (citation: Citation): Promise<Item> => {
    const { kind, id, cited } = citation;
    const group: Group = kind === "contract" ? "contract" : kind === "tx" ? "transaction" : "other";
    return { group, subject: group === "other" ? `${kind}/${id}` : id, ...(await citedVerdict(citation, citations, deployment, ledger)), cited };
  };
  const items: Item[] = [];
  for (let i = 0; i < citations.length; i += AT_ONCE) items.push(...(await Promise.all(citations.slice(i, i + AT_ONCE).map(itemOf))));
  return items;
}

/** Of each proof the pages link to: that it is published here, and the payment it names. The rest is what its own page checks. */
async function proofItems({ pages, proofs }: Plan, ledger: Ledger): Promise<Item[]> {
  const verdict = async (id: string): Promise<Verdict> => {
    const proof = proofs.find((one) => one.id === id);
    if (proof === undefined) return { status: "FAIL", detail: "no published proof has this id", source: null };
    const event = proof.merchant?.event;
    if (typeof event?.tx !== "string") return unchecked("names no transaction to look up");
    const sent = await ledger.sent(event.tx);
    return verdictOf(sent, teller(sent), paysFor(proof, event.tx, event.paidAt));
  };
  return Promise.all(proofLinksIn(pages).map(async ({ id, cited }): Promise<Item> => ({ group: "proof", subject: id, ...(await verdict(id)), cited })));
}

/** What the site answers for `path`. */
async function fromSite(site: string, path: string): Promise<Answer> {
  const got = await get(`${site}${path}`);
  // Turned away by a limit or a filter in front of the site, which says nothing about the page behind it.
  if (got.status === 403 || got.status === 429) throw new Error(`HTTP ${got.status}`);
  return got;
}

/** The scripts of a page that are on its own host. */
const OWN_SCRIPT = /<script[^>]* src="(\/(?!\/)[^"]+)"/g;

/**
 * What the site has under a link to a proof. The page lists every published
 * proof for a reader without scripts. A build from before it did has them in
 * one of its scripts, which are read when the page has no such proof.
 */
async function proofPage(site: string, path: string, id: string): Promise<Answer> {
  const page = await fromSite(site, path);
  if (page.status !== 200 || page.body.includes(id)) return page;
  const scripts = await Promise.all([...page.body.matchAll(OWN_SCRIPT)].map(([, script = ""]) => fromSite(site, script)));
  const missing = scripts.find(({ status }) => status !== 200);
  if (missing !== undefined) throw new Error(`HTTP ${missing.status} for a script of the page`);
  return { ...page, body: [page, ...scripts].map(({ body }) => body).join("\n") };
}

async function liveItems({ pages, proofs, site }: Plan, citations: Citation[], shop: Deployed, ask: Ask): Promise<Item[]> {
  const itemOf = async (path: string, holds: Holds<string>, cited: string[] = [], read = () => fromSite(site, path)): Promise<Item> => {
    const answer = await ask("the site", read);
    return { group: "live", subject: path, ...verdictOf(answer, "site", served(holds)), cited };
  };
  return Promise.all([
    ...[...livePagesOf(pages)].map(([path, cited]) => itemOf(path, ourPage, cited)),
    // One that is not published here has failed already, and an id cut short could turn up in any page.
    ...proofLinksIn(pages)
      .filter(({ id }) => proofs.some((proof) => proof.id === id))
      .map(({ id, cited }) => {
        const path = `/proof/?id=${id}`;
        return itemOf(path, hasProof(id), cited, () => proofPage(site, path, id));
      }),
    itemOf("/api/info", publishedCode),
    itemOf("/shop-api/catalog", linkedVault(citations, shop)),
  ]);
}

/** The layers of `verify:deployment` for the shop's vault and the release it runs, but for the signature. */
async function releaseItems(deployment: Deployment, shop: Deployed, ledger: Ledger, ask: Ask): Promise<Item[]> {
  const [runs, artifact, statements] = await Promise.all([
    ledger.runs(shop.id),
    ledger.code(shop.build),
    ask("GitHub", async () => (await attestationsOf(deployment.repository, shop.build)).statements),
  ]);
  const { layers } = judge(
    { ...deployment, builds: deployment.builds.filter(({ sha256 }) => sha256 === shop.build), contracts: [shop] },
    {
      source: "live",
      network: ledger.network,
      executables: { [shop.id]: runs },
      builds: { [shop.build]: { artifact, statements, signature: { read: false, why: "left to verify:deployment" } } },
    },
  );
  return layers
    .filter(({ layer }) => layer !== "signature")
    .map(({ layer, status, detail }): Item => {
      const source: Source = layer === "attestation" || layer === "source" ? "GitHub" : "RPC";
      return { group: "release", subject: layer, ...(status === "BLOCKED" ? unchecked(detail) : { status, detail, source }), cited: [] };
    });
}

/** The SHA-256 of a sentence. No transaction and no contract has it, and nobody can make one that does. */
export const NOBODYS = sha256Hex(Buffer.from("Waybill: nobody sent this transaction and nobody made this contract"));

async function controlItems(site: string, ledger: Ledger, ask: Ask): Promise<Item[]> {
  const contract = StrKey.encodeContract(Buffer.from(NOBODYS, "hex"));
  const page = `/${short(NOBODYS)}/`;
  const [sent, runs, answer] = await Promise.all([ledger.sent(NOBODYS), ledger.runs(contract), ask("the site", () => fromSite(site, page))]);
  return [
    { group: "control", subject: NOBODYS, ...controlVerdict(sent, teller(sent)), cited: [] },
    { group: "control", subject: contract, ...controlVerdict(runs, "RPC"), cited: [] },
    { group: "control", subject: page, ...verdictOf(answer, "site", noSuchPage), cited: [] },
  ];
}

/** Looks up everything `plan` names. Every read goes through `ask`. */
export async function checkCitations(plan: Plan, ask: Ask): Promise<Item[]> {
  const { pages, deployment } = plan;
  const shop = deployment.contracts.find(({ role }) => role === "demo-shop");
  if (shop === undefined) throw new Error("The manifest lists no demo shop");
  const citations = citationsOf(pages);
  const ledger = await openLedger(deployment.network.passphrase, ask);
  const groups = await Promise.all([
    linkItems(citations, deployment, ledger),
    proofItems(plan, ledger),
    liveItems(plan, citations, shop, ask),
    releaseItems(deployment, shop, ledger, ask),
    controlItems(plan.site, ledger, ask),
  ]);
  return groups.flat();
}

// --- the report -------------------------------------------------------------------------

/** Each group's title, in the order they are printed. */
const TITLES: Record<Group, string> = {
  contract: "Contracts the pages link to, and what each one runs",
  transaction: "Transactions the pages link to, and what each one did (the RPC keeps about seven days, Horizon answers for older ones)",
  other: "Other links to the explorer",
  proof: "Order proofs the pages link to, by the payment each one names",
  live: "What the README calls live",
  release: "The demo shop's vault, held against deployments/testnet.json",
  control: "Controls: a transaction, a contract and a page nobody made, which the same lookups have to miss",
};

export interface Tally {
  pass: number;
  fail: number;
  notChecked: number;
}

export function tallyOf(items: Item[]): Tally {
  const count = (status: Status) => items.filter((item) => item.status === status).length;
  return { pass: count("PASS"), fail: count("FAIL"), notChecked: count("NOT CHECKED") };
}

const nameOf = ({ subject }: Item) => (HEX64.test(subject) ? short(subject) : StrKey.isValidContract(subject) ? brief(subject) : subject);

/**
 * What is established when nothing failed and everything was checked, and what
 * is not: whether a transaction fits the words of the line that cites it.
 */
const ESTABLISHED =
  "Read just now from public sources: every id cited exists, every transaction succeeded, and every contract runs a build the manifest knows. " +
  "What each transaction did is printed above, for you to hold against the line that cites it.";

/** The report as lines of text: a line per item, then by name what did not pass, and the result last. */
export function citationLines(items: Item[], offline: boolean): string[] {
  const lines: string[] = [];
  for (const [group, title] of Object.entries(TITLES)) {
    const members = items.filter((item) => item.group === group);
    if (members.length === 0) continue;
    lines.push(title);
    const width = Math.max(...members.map((item) => nameOf(item).length));
    for (const item of members) {
      const cited = item.cited.length === 0 ? "" : `  [${item.cited.join(", ")}]`;
      lines.push(`  ${item.status.padEnd(11)}  ${nameOf(item).padEnd(width)}  ${(item.source ?? "-").padEnd(7)}  ${item.detail}${cited}`);
    }
    lines.push("");
  }
  const named = (status: Status) => items.filter((item) => item.status === status).map(nameOf).join(", ");
  const { pass, fail, notChecked } = tallyOf(items);
  if (fail > 0) lines.push(`Failed: ${named("FAIL")}`);
  if (notChecked > 0 && !offline) lines.push(`Not checked: ${named("NOT CHECKED")}`);
  lines.push("Not looked at here: the release's signature (npm run verify:deployment) and a vault's books (npm run verify -- --vault <id>).");
  lines.push(`${items.length} items: ${pass} PASS, ${fail} FAIL, ${notChecked} NOT CHECKED.`);
  if (fail > 0) lines.push(`Result: NOT CONFIRMED. ${fail} of ${items.length} items failed.`);
  else if (offline) lines.push("Result: NOTHING CHECKED. With --offline this is a list of what would be.");
  else if (notChecked > 0) lines.push(`Result: INCOMPLETE. Nothing failed, but ${notChecked} of ${items.length} items could not be checked.`);
  else lines.push(`Result: CONFIRMED. ${ESTABLISHED}`);
  return lines;
}
