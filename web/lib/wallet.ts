// Wallets the app can sign with.
//
// Real wallets go through Stellar Wallets Kit, loaded on demand so a page
// works without it. The demo wallet is a throwaway testnet key kept in this
// browser, for trying the app with no extension installed.
import { Keypair, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";

import { isFeeBump, type Signable, type Signer } from "../../packages/sdk/src/index.ts";
import { chain } from "./config.ts";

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

async function demoWallet(role: Role, name: string, approve?: Approval): Promise<Wallet> {
  let secret: string | null = null;
  try {
    secret = localStorage.getItem(demoKey(role));
  } catch {
    /* private mode: a new key every visit */
  }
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
    const [{ StellarWalletsKit }, { defaultModules }] = await Promise.all([
      import("@creit.tech/stellar-wallets-kit/sdk"),
      import("@creit.tech/stellar-wallets-kit/modules/utils"),
    ]);
    StellarWalletsKit.init({ modules: defaultModules() });
    return StellarWalletsKit;
  })();
  return kitPromise;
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
