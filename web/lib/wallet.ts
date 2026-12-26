// Wallets the app can sign with.
//
// Real wallets go through Stellar Wallets Kit, loaded on demand so a page
// works without it. The demo wallet is a throwaway testnet key kept in this
// browser, for trying the app with no extension installed.
import { Buffer } from "buffer";
import type { Networks as KitNetworks } from "@creit.tech/stellar-wallets-kit/types";
import { Address, Keypair, nativeToScVal, Networks, scValToNative, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";

import { decide, openingsOf } from "../../packages/reconciler/src/decide.ts";
import {
  aboutInvoice,
  CallRefused,
  comparePositions,
  ContractError,
  depositAddress,
  FailedInLedger,
  fetchEvents,
  held,
  isFeeBump,
  parseSettlement,
  parseTransfer,
  transfersTo,
  Vault,
  type Chain,
  type Invoice,
  type Position,
  type Receipt,
  type Signable,
  type Signer,
  type Transfer,
} from "../../packages/sdk/src/index.ts";
import { chain, XLM } from "./config.ts";
import { owesTheSame, toView, type InvoiceView } from "./data.ts";
import { OwnWords } from "./strings.ts";

/** The user said no in their wallet. Nothing was signed. */
export class Declined extends Error {
  constructor() {
    super("Declined in the wallet");
    this.name = "Declined";
  }
}

export interface Wallet extends Signer {
  id: string;
  name: string;
  demo: boolean;
  /** Network the wallet is set to, when it can tell. */
  networkPassphrase(): Promise<string | null>;
}

/** Which demo key to use: the two sides of a payment are different people. */
export type Role = "merchant" | "customer";
/** Shown before the demo wallet signs. Resolve false to decline. */
export type Approval = (tx: Transaction) => Promise<boolean>;

/** Id of the demo wallet in the picker. */
export const DEMO_ID = "demo";
const demoKey = (role: Role) => `waybill:demo-wallet:${role}`;
const chosenKey = (role: Role) => `waybill:wallet:${role}`;

/** The demo key this browser keeps. Null when there is none yet, and in private mode: a new key every visit. */
function savedSecret(role: Role): string | null {
  try {
    return localStorage.getItem(demoKey(role));
  } catch {
    return null;
  }
}

/**
 * The demo key lies in this browser in plain text, for test money. So it is
 * neither opened nor used on another network, whatever the rest of the app is
 * set to one day.
 */
function onlyOnTestnet(networkPassphrase: string) {
  if (networkPassphrase !== Networks.TESTNET) throw new Error("The demo wallet is for testnet only");
}

async function demoWallet(role: Role, name: string, approve?: Approval): Promise<Wallet> {
  onlyOnTestnet(chain.networkPassphrase);
  const secret = savedSecret(role);
  let keypair: Keypair;
  if (secret === null) {
    keypair = Keypair.random();
    await chain.fund(keypair.publicKey());
    try {
      localStorage.setItem(demoKey(role), keypair.secret());
    } catch {
      /* ignore */
    }
  } else {
    keypair = Keypair.fromSecret(secret);
  }
  return {
    id: DEMO_ID,
    name,
    demo: true,
    publicKey: () => keypair.publicKey(),
    networkPassphrase: async () => chain.networkPassphrase,
    signTransaction: async (tx) => {
      // The network is part of what is signed, so it is asked of the transaction itself.
      onlyOnTestnet(tx.networkPassphrase);
      // A fee bump moves nothing: it pays the network, in test XLM, for the
      // transaction the customer has just approved. That is asked once.
      if (!isFeeBump(tx) && approve !== undefined && !(await approve(tx))) throw new Declined();
      tx.sign(keypair);
      return tx;
    },
  };
}

type Kit = typeof import("@creit.tech/stellar-wallets-kit/sdk").StellarWalletsKit;
let kitPromise: Promise<Kit> | null = null;
function loadKit(): Promise<Kit> {
  kitPromise ??= (async () => {
    const [{ StellarWalletsKit }, { defaultModules }, { GHOSTSIG_ID, GhostsigModule }] = await Promise.all([
      import("@creit.tech/stellar-wallets-kit/sdk"),
      import("@creit.tech/stellar-wallets-kit/modules/utils"),
      import("@creit.tech/stellar-wallets-kit/modules/ghostsig"),
    ]);
    // GHOSTSIG is a web page and no extension, so every browser is offered it. Unless it is told, it starts on mainnet, and nothing
    // here can be paid from there.
    const network = chain.networkPassphrase as KitNetworks;
    const modules = defaultModules({ filterBy: ({ productId }) => productId !== GHOSTSIG_ID });
    StellarWalletsKit.init({ network, modules: [...modules, new GhostsigModule({ network })] });
    return StellarWalletsKit;
  })();
  return kitPromise;
}

/** The one transfer of a token that `tx` makes, read from the transaction itself, or null when it does anything else. */
export function transferIn(tx: Transaction): { asset: string; to: string; amount: bigint } | null {
  const [operation, more] = tx.operations;
  if (operation?.type !== "invokeHostFunction" || more !== undefined) return null;
  if (operation.func.type !== "hostFunctionTypeInvokeContract") return null;
  const { contractAddress, functionName, args } = operation.func.value;
  if (functionName.toString() !== "transfer") return null;
  const [, to, amount] = args.map((arg) => scValToNative(arg) as unknown);
  if (typeof to !== "string" || typeof amount !== "bigint") return null;
  return { asset: Address.fromScAddress(contractAddress).toString(), to, amount };
}

function looksDeclined(error: unknown): boolean {
  const message = error instanceof Error ? error.message : JSON.stringify(error ?? "");
  return /reject|declin|denied|cancel/i.test(message);
}

async function kitWallet(id: string, name: string): Promise<Wallet> {
  const kit = await loadKit();
  kit.setWallet(id);
  const { address } = await kit.fetchAddress();
  return {
    id,
    name,
    demo: false,
    publicKey: () => address,
    networkPassphrase: async () => {
      try {
        return (await kit.getNetwork()).networkPassphrase;
      } catch {
        return null; // not every wallet reports its network
      }
    },
    signTransaction: async <T extends Signable>(tx: T, networkPassphrase: string) => {
      try {
        const { signedTxXdr } = await kit.signTransaction(tx.toXDR(), { networkPassphrase, address });
        return TransactionBuilder.fromXDR(signedTxXdr, networkPassphrase) as T;
      } catch (error) {
        if (looksDeclined(error)) throw new Declined();
        throw error instanceof Error ? error : new Error(JSON.stringify(error));
      }
    },
  };
}

/** Wallets found in this browser, by the kit's own detection. */
export async function installedWallets(): Promise<{ id: string; name: string }[]> {
  try {
    const kit = await loadKit();
    const all = await kit.refreshSupportedWallets();
    return all.filter((wallet) => wallet.isAvailable).map(({ id, name }) => ({ id, name }));
  } catch {
    return []; // the kit failed to load: the demo wallet still works
  }
}

/** A line of the wallet picker. */
export interface PickerOption {
  id: string;
  name: string;
  /** The letter in front of the name. */
  badge: string;
  sub: string;
}

/**
 * What the wallet picker lists, in order. The demo wallet comes first: it is
 * the one a visitor without a wallet can use, and the only one that is known
 * at once. The wallets the kit finds a moment later go below it, and the
 * dialog is held by its top edge (`.picker`), so no line moves from under a
 * click.
 */
export const pickerOptions = (found: { id: string; name: string }[], demo: { name: string; sub: string }): PickerOption[] => [
  { id: DEMO_ID, name: demo.name, badge: "T", sub: demo.sub },
  ...found.map(({ id, name }) => ({ id, name, badge: name.slice(0, 1).toUpperCase(), sub: "" })),
];

function remember(role: Role, id: string | null) {
  try {
    if (id === null) sessionStorage.removeItem(chosenKey(role));
    else sessionStorage.setItem(chosenKey(role), id);
  } catch {
    /* ignore */
  }
}

/**
 * Connects the wallet picked in the wallet dialog. Rejects if the wallet
 * could not be reached.
 */
export async function connectWallet(
  choice: { id: string; name: string },
  role: Role,
  approve?: Approval,
): Promise<Wallet> {
  const wallet =
    choice.id === DEMO_ID ? await demoWallet(role, choice.name, approve) : await kitWallet(choice.id, choice.name);
  remember(role, choice.id);
  return wallet;
}

/** Brings back the demo wallet after a reload. Other wallets are asked again. */
export async function restoreWallet(role: Role, name: string, approve?: Approval): Promise<Wallet | null> {
  try {
    if (sessionStorage.getItem(chosenKey(role)) !== DEMO_ID) return null;
    return await demoWallet(role, name, approve);
  } catch {
    return null;
  }
}

export function forgetWallet(role: Role) {
  remember(role, null);
}

/* ------------------------------------------------ the demo wallet, paying by itself */
// For a page that pays on one press: the press is the approval, so there is
// no dialog. A payment by hand goes through `payShown`, below.

/** Stays in an account that pays in XLM, for its minimum balance and the network's fee. */
const XLM_RESERVE = 15_000_000n;

/** XLM in an account, in its smallest unit. Nothing when there is no such account, as after a reset of testnet. */
async function xlmIn(account: string): Promise<bigint> {
  try {
    return BigInt(scValToNative(await chain.read(XLM, "balance", new Address(account).toScVal())));
  } catch (error) {
    if (error instanceof ContractError) return 0n;
    throw error; // it was not read, which says nothing of what is there
  }
}

/**
 * The customer's demo wallet with `amount` of XLM to spend. Friendbot fills
 * it when this browser has none yet, and when what it holds does not do;
 * `filled` says whether it had to. The press was a yes to that amount, and
 * nobody is asked again. What is due is the vault's word, so a transfer of
 * more, or of another token, is not signed.
 */
export async function filledDemoWallet(name: string, amount: bigint, approve: Approval): Promise<{ wallet: Wallet; filled: boolean }> {
  const isNew = savedSecret("customer") === null;
  const wallet = await connectWallet({ id: DEMO_ID, name }, "customer", async (tx) => {
    const transfer = transferIn(tx);
    if (transfer?.asset !== XLM || transfer.amount > amount) throw new OwnWords("pay.why.price");
    return approve(tx);
  });
  if (isNew) return { wallet, filled: true }; // connecting has made and filled it
  if ((await xlmIn(wallet.publicKey())) >= amount + XLM_RESERVE) return { wallet, filled: false };
  await chain.fund(wallet.publicKey());
  return { wallet, filled: true };
}

/** Where this browser notes the payment it signed for a deposit address. Every tab of it reads the same note. */
const sentKey = (address: string) => `waybill:sent:${address}`;
/** Looks at the ledger for such a payment, a second apart: longer than a transaction takes to get into one. */
const SENT_LOOKS = 8;

function noteSent(address: string, hash: string) {
  try {
    localStorage.setItem(sentKey(address), hash);
  } catch {
    /* ignore */
  }
}

/** The payment this browser signed for `address` before, if the ledger took it. */
async function sentBefore(address: string): Promise<string | null> {
  let hash: string | null = null;
  try {
    hash = localStorage.getItem(sentKey(address));
  } catch {
    /* ignore */
  }
  if (hash === null) return null;
  const { status } = await chain.server.pollTransaction(hash, { attempts: SENT_LOOKS });
  return status === "SUCCESS" ? hash : null;
}

/* ------------------------------------------------------ paying an invoice, once */
// The vault does not know of a payment until it is reported, a few seconds
// later, or as long as it takes when the service is down. By then it can have
// been made: from another tab, by hand before a reload, or from somebody
// else's wallet. So before anything is signed the ledger itself is asked what
// was sent to the invoice, and what is there is not paid again; when it does
// not answer, nothing is signed either.

/** Ledgers a payment is looked for in, close to three hours of them: an order of the demo shop can be paid for one. */
const LOOK_BACK = 2_000;
/** Reads of those ledgers, a second apart, until one goes as far as what was already read of the invoice. */
const CATCH_UP_LOOKS = 10;

/** An invoice as its vault has it, and the newest ledger of the node that said so: what happened to it since is in later ones. */
async function readInvoice(vault: string, id: bigint): Promise<{ invoice: Invoice | null; asOf: number }> {
  let asOf = 0;
  const noting: Chain = Object.create(chain);
  noting.read = async (...ask) => {
    const { value, ledger } = await chain.readAt(...ask);
    asOf = ledger;
    return value;
  };
  const invoice = await new Vault(noting, vault).invoice(id);
  return { invoice, asOf };
}

/**
 * The transfers into a vault and its events about one invoice, and the
 * ledger's clock. Behind one address there can be several nodes. One that has
 * not got to `asOf` shows a payment as not counted that is, or not where the
 * invoice was opened, so it is asked again.
 */
async function eventsUntil(asOf: number, vault: string, id: bigint) {
  for (let look = 1; look <= CATCH_UP_LOOKS; look++) {
    const { sequence, closeTime } = await chain.server.getLatestLedger();
    const { events, latestLedger } = await fetchEvents(chain.server, [transfersTo(vault), aboutInvoice(vault, id)], sequence - LOOK_BACK);
    if (latestLedger >= asOf) return { events, now: Number(closeTime) };
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new OwnWords("pay.why.behind");
}

/** What a vault will have received for an invoice, and the last payment in it: null when that one is older than the ledgers that were read. */
interface Sent {
  received: bigint;
  last: { hash: string; ledger: number } | null;
}

/**
 * What was sent to an invoice, by the rules the reconciler goes by: what the
 * vault had counted when it was read, what it has counted since, and what
 * `decide` will have it count next. Anybody can send to an invoice's address,
 * as little as they like and before it is opened, and the reconciler passes
 * over that. So it may not be left out of a payment either: an invoice that is
 * one unit short is never paid.
 */
async function sentTo(vault: string, id: bigint, invoice: Invoice, asOf: number): Promise<Sent> {
  const { events, now } = await eventsUntil(asOf, vault, id);
  // What reaches the vault after the expiry is not counted, and it goes by the ledger's clock, not by this device's.
  if (toView(vault, id, invoice, null, now * 1000).status === "expired") throw new OwnWords("pay.why.expired");
  let received = invoice.received;
  let counted: Position | null = null;
  for (const event of events) {
    const settlement = parseSettlement(event);
    if (settlement?.invoiceId !== id) continue;
    counted = settlement.reported;
    if (event.ledger > asOf) received += settlement.amount;
  }
  const opened = openingsOf(events).get(id);
  let last: Transfer | null = null;
  for (const event of events) {
    const one = parseTransfer(event);
    if (one === null || one.to !== vault || one.muxId !== id) continue;
    // The vault counts in the order of the ledger. What lies before the last one it has counted is counted too, or passed over for good.
    const isNext = counted === null || comparePositions(one.position, counted) > 0;
    if (isNext && decide(one, { ...invoice, received }, now, opened).action === "skip") continue;
    if (isNext) received += one.amount;
    last = one;
  }
  return { received, last: last === null ? null : { hash: last.txHash, ledger: last.ledger } };
}

/** Thrown in place of a signature: by what the ledger shows, less is left to pay than the transaction would send. */
class OnItsWay extends Error {
  constructor(
    readonly sent: Sent,
    /** What is left to pay. */
    readonly left: bigint,
  ) {
    super("Another payment of this invoice is on the ledger already");
    this.name = "OnItsWay";
  }
}

/**
 * A payment that was signed and sent, and that nobody has heard of since: the
 * connection failed, or no ledger had it within a minute. It can still get into
 * one, so nobody may be told that it was not sent. `cause` is what went wrong.
 */
export class Unconfirmed extends OwnWords {
  constructor(cause: unknown) {
    super("pay.unknown", { cause });
    this.name = "Unconfirmed";
  }
}

/** Whether the network itself said no to a payment that was sent: it did not take it, or it failed in a ledger. Then nothing was paid. */
const wasRefused = (error: unknown) => error instanceof FailedInLedger || (error instanceof Error && error.message.startsWith("Transaction was not accepted"));

/**
 * Sends `amount` to an invoice's deposit address in a plain transfer, unless
 * the ledger shows that less is left to pay. That is asked once the
 * transaction has its sequence number: a payment from this same wallet that
 * gets into a ledger from then on carries the same number, and the ledger
 * takes only one of the two. And what is signed is noted in this browser, so
 * that a run that comes in the seconds before it is in a ledger waits for that
 * one instead of making another. Rejects with `Unconfirmed` when it was sent
 * and what came of it could not be read.
 */
function send(wallet: Wallet, vault: string, id: bigint, { invoice, asOf }: { invoice: Invoice; asOf: number }, amount: bigint, onSigned?: () => void): Promise<Receipt> {
  const address = depositAddress(vault, id);
  /** Asks the ledger. Throws when it shows that less is left to pay. */
  const look = async () => {
    const sent = await sentTo(vault, id, invoice, asOf);
    const left = invoice.amount - held({ ...invoice, received: sent.received });
    if (left < amount) throw new OnItsWay(sent, left);
  };
  /** Whether everything has its signature. What goes wrong after that goes wrong once the payment is on its way. */
  let isSigned = false;
  const signer: Signer = {
    publicKey: () => wallet.publicKey(),
    signTransaction: async (tx, networkPassphrase) => {
      isSigned = false; // a signed payment does not go out without its fee bump
      // A fee bump carries a payment that was looked for a moment ago.
      if (!isFeeBump(tx)) await look();
      const signed = await wallet.signTransaction(tx, networkPassphrase);
      noteSent(address, Buffer.from(signed.hash()).toString("hex"));
      onSigned?.();
      isSigned = true;
      return signed;
    },
  };
  const sending = chain.invoke(
    signer,
    invoice.asset,
    "transfer",
    new Address(wallet.publicKey()).toScVal(),
    new Address(address).toScVal(),
    nativeToScVal(amount, { type: "i128" }),
  );
  return sending.catch(async (error: unknown) => {
    // Refused before anybody was asked to sign. A wallet that has just paid this invoice with all it had cannot pay it again: then the payment is there.
    const found = error instanceof CallRefused ? await look().catch((one: unknown) => one) : null;
    if (found instanceof OnItsWay) throw found;
    throw isSigned && !wasRefused(error) ? new Unconfirmed(error) : error;
  });
}

/**
 * Pays an invoice from `wallet` without asking: the invoice is read again
 * right before, and what it still owes is sent. `fresh` says that this call
 * sent the payment; one that was there already is not made twice, and its
 * transaction is null when only the vault's word says that it was.
 */
export async function payInvoice(wallet: Wallet, vault: string, id: bigint): Promise<{ tx: string | null; fresh: boolean }> {
  const before = await sentBefore(depositAddress(vault, id));
  if (before !== null) return { tx: before, fresh: false };
  const { invoice, asOf } = await readInvoice(vault, id);
  if (invoice === null) throw new OwnWords("proof.why.no-invoice");
  const { status, due } = toView(vault, id, invoice, null);
  if (status === "paid") return { tx: null, fresh: false };
  // One that is open and asks for nothing: no released vault has such an invoice.
  if (due === 0n) throw new OwnWords(status === "awaiting" || status === "partial" ? "pay.qrClosed" : `pay.why.${status}`);
  let amount = due;
  for (;;) {
    try {
      const receipt = await send(wallet, vault, id, { invoice, asOf }, amount);
      return { tx: receipt.hash, fresh: true };
    } catch (error) {
      if (!(error instanceof OnItsWay)) throw error;
      if (error.left <= 0n) return { tx: error.sent.last?.hash ?? null, fresh: false };
      amount = error.left; // a part of it is there: the rest is paid, and no more
    }
  }
}

/** What came of a press on a page's Pay button. */
export type Pressed =
  /** The ledger shows all of it: sent by this press (`fresh`), or there before it. */
  | { paid: true; fresh: boolean; tx: { hash: string; ledger: number } | null }
  /** Nothing was signed: the invoice asks for something else than the page showed. */
  | { paid: false; invoice: Invoice | null; seen: bigint };

/**
 * Pays what a page shows of an invoice, by hand. What the page shows can be
 * one poll old, and a payment on its way to the vault is not in it at all. So
 * the invoice is read again and the ledger is asked, and when less is left
 * than was shown nothing is signed: the page takes the new state, and the
 * payer decides from that. `seen` is what the last such look brought
 * (`toView`). `onSigned` is called once the wallet has said yes. After that it
 * rejects with `Unconfirmed` when the payment may have been made all the same.
 */
export async function payShown(wallet: Wallet, vault: string, id: bigint, shown: InvoiceView, seen: bigint, onSigned: () => void): Promise<Pressed> {
  const { invoice, asOf } = await readInvoice(vault, id);
  if (invoice === null) return { paid: false, invoice, seen };
  const now = toView(vault, id, invoice, null, Date.now(), seen);
  if (now.asset !== shown.asset || !owesTheSame(shown, now)) return { paid: false, invoice, seen };
  try {
    const { hash, ledger } = await send(wallet, vault, id, { invoice, asOf }, shown.due, onSigned);
    return { paid: true, fresh: true, tx: { hash, ledger } };
  } catch (error) {
    if (!(error instanceof OnItsWay)) throw error;
    if (error.left <= 0n) return { paid: true, fresh: false, tx: error.sent.last };
    return { paid: false, invoice, seen: error.sent.received };
  }
}
