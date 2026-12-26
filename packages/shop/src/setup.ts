/**
 * Sets the demo shop up, once: a vault of its own, a checkout key for its
 * server, and a webhook from the reconciler service to that server.
 *
 * It is the part a shop's owner does by hand in the dashboard (deploy a
 * vault, name a checkout key, set a webhook), done here with keys made for
 * the purpose so the demo needs no wallet. Two files come out of it:
 *
 *   shop.json        what the shop's server runs with: the vault's id, the
 *                    checkout key and the webhook's signing secret
 *   shop-owner.json  the owner's and the payout account's keys. The server
 *                    never reads this file, and it need not stay on the
 *                    machine that runs the shop.
 *
 * Running it again changes nothing that is already in place. It starts over
 * with a new vault only when the network says that the old one is not there,
 * or when the old one names another reconciler than the service it is pointed
 * at, and then only in a folder without orders: an order does not say which
 * vault it was made in, and a new vault counts its invoices from 1 again. A
 * vault that could not be read is no reason to replace it.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Keypair, Networks, Operation, StrKey } from "@stellar/stellar-sdk";

import { errorText } from "../../reconciler/src/errors.ts";
import { backupOf, writeFileAtomic } from "../../reconciler/src/store.ts";
import { executableOf } from "../../release/src/ledger.ts";
import { Chain, knownAssets, PUBLISHED_WASM_HASH, Vault, webhookProof } from "../../sdk/src/index.ts";

/** What the shop's server needs to run. */
export interface ShopKeys {
  vault: string;
  invoicerSecret: string;
  webhookSecret: string;
  webhookUrl: string;
}

interface OwnerKeys {
  ownerSecret?: string;
  payoutSecret?: string;
}

const KEYS_FILE = "shop.json";
const OWNER_FILE = "shop-owner.json";

function readObject(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is not valid JSON. Repair it, or move it away to set the shop up anew.`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${file} is not a JSON object.`);
  return raw as Record<string, unknown>;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const secretKey = (value: unknown): string | undefined =>
  typeof value === "string" && StrKey.isValidEd25519SecretSeed(value) ? value : undefined;

/** The keys in a shop.json, as far as they are there. */
export function parseShopKeys(raw: Record<string, unknown>): Partial<ShopKeys> {
  const vault = text(raw.vault);
  return {
    vault: vault !== undefined && StrKey.isValidContract(vault) ? vault : undefined,
    invoicerSecret: secretKey(raw.invoicerSecret),
    webhookSecret: text(raw.webhookSecret),
    webhookUrl: text(raw.webhookUrl),
  };
}

const isWhole = (keys: Partial<ShopKeys>): keys is ShopKeys =>
  keys.vault !== undefined && keys.invoicerSecret !== undefined && keys.webhookSecret !== undefined && keys.webhookUrl !== undefined;

/** The shop's keys from `stateDir`, or null when the shop was not set up there. */
export function loadShopKeys(stateDir: string): ShopKeys | null {
  const keys = parseShopKeys(readObject(join(stateDir, KEYS_FILE)));
  return isWhole(keys) ? keys : null;
}

export interface SetUpOptions {
  stateDir: string;
  /** Where the reconciler service answers, for example http://127.0.0.1:8787. */
  serviceUrl: string;
  /** Where the service is to send the shop's webhooks. */
  webhookUrl: string;
  /**
   * The code a new vault is made from: the released build unless given. Not
   * the one the service names, because a vault keeps its code for good and
   * whoever runs the service could name any. `npm run dev` gives the build
   * that its own service has uploaded.
   */
  wasmHash?: string;
  chain?: Chain;
  log?: (line: string) => void;
}

interface Answer<T> {
  status: number;
  body: T & { error?: string };
}

/**
 * Why the shop's vault cannot be used with this service, or null when it can.
 * Throws when the vault could not be read. That says nothing about it: one
 * answer that did not come must not cost the shop its vault.
 */
async function whyReplace(chain: Chain, vaultId: string, reconciler: string): Promise<string | null> {
  try {
    const named = (await new Vault(chain, vaultId).config()).reconciler;
    return named === reconciler ? null : "names another reconciler than this service";
  } catch (error) {
    // Was that the network saying that there is no such vault, or saying nothing? The ledger entry itself tells.
    const gone = await executableOf(chain.server, vaultId).then(
      (runs) => runs === null,
      () => false,
    );
    if (gone) return "is not on the network any more, as after a reset of testnet";
    throw new Error(`The shop's vault ${vaultId} could not be read: ${errorText(error).split("\n")[0]}. Nothing was changed; try again.`);
  }
}

/** Whether a shop has kept books in this folder: its orders, its inbox, a backup of either, or the orders it put away. */
const holdsOrders = (stateDir: string): boolean => readdirSync(stateDir).some((name) => /^shop-(orders|inbox|shipped)\b/.test(name));

export async function setUpShop(options: SetUpOptions): Promise<ShopKeys> {
  const log = options.log ?? console.log;
  const chain = options.chain ?? new Chain();
  if (chain.networkPassphrase !== Networks.TESTNET) {
    throw new Error("The demo shop makes its own accounts, which only works on testnet.");
  }
  mkdirSync(options.stateDir, { recursive: true });
  const keysFile = join(options.stateDir, KEYS_FILE);
  const ownerFile = join(options.stateDir, OWNER_FILE);
  const keys = parseShopKeys(readObject(keysFile));
  const ownerRaw = readObject(ownerFile);
  const ownerKeys: OwnerKeys = { ownerSecret: secretKey(ownerRaw.ownerSecret), payoutSecret: secretKey(ownerRaw.payoutSecret) };
  const save = () => {
    for (const [file, what] of [[keysFile, keys], [ownerFile, ownerKeys]] as const) {
      const whole = `${JSON.stringify(what, null, 2)}\n`;
      // A file that is right is left alone: whatever interrupts a write of it could cost a key.
      if (!existsSync(file) || readFileSync(file, "utf8") !== whole) writeFileAtomic(file, whole);
    }
    // Whoever moves the owner's keys off this machine should not leave a copy behind.
    rmSync(backupOf(ownerFile), { force: true });
  };

  const service = async <T>(path: string, init?: RequestInit): Promise<Answer<T>> => {
    const response = await fetch(`${options.serviceUrl}${path}`, { ...init, signal: AbortSignal.timeout(20_000) });
    return { status: response.status, body: (await response.json()) as T & { error?: string } };
  };
  const json = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const info = await service<{ reconciler: string; feeRecipient: string; feeBps: number }>("/api/info");
  if (info.status !== 200) throw new Error(`The reconciler service at ${options.serviceUrl} did not answer /api/info`);

  /** An account from its saved key, or a new one funded by the testnet faucet. */
  const account = async (saved: string | undefined, name: string): Promise<Keypair> => {
    if (saved !== undefined) return Keypair.fromSecret(saved);
    const keypair = Keypair.random();
    for (let attempt = 1; ; attempt++) {
      try {
        await chain.fund(keypair.publicKey());
        break;
      } catch (error) {
        if (attempt === 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
    log(`Made the shop's ${name} account: ${keypair.publicKey()}`);
    return keypair;
  };

  const owner = await account(ownerKeys.ownerSecret, "owner");
  ownerKeys.ownerSecret = owner.secret();
  const payout = await account(ownerKeys.payoutSecret, "payout");
  ownerKeys.payoutSecret = payout.secret();
  const invoicer = await account(keys.invoicerSecret, "checkout key");
  keys.invoicerSecret = invoicer.secret();
  save();

  // A paid invoice is released to the payout account, which must be able to hold the asset.
  for (const { code, asset, needsTrustline } of knownAssets(chain.networkPassphrase)) {
    if (!needsTrustline || (await chain.trustline(payout.publicKey(), asset)) !== null) continue;
    await chain.submitClassic(payout, [Operation.changeTrust({ asset })]);
    log(`Opened a ${code} trustline for the payout account`);
  }

  if (keys.vault !== undefined) {
    const why = await whyReplace(chain, keys.vault, info.body.reconciler);
    if (why !== null) {
      if (holdsOrders(options.stateDir)) {
        throw new Error(`The shop's vault ${keys.vault} ${why}, and ${options.stateDir} holds orders made in it. Nothing was changed. To set the shop up anew, move that folder away or name another one.`);
      }
      log(`The shop's vault ${keys.vault} ${why}; deploying a new one`);
      keys.vault = undefined;
      keys.webhookSecret = undefined;
      keys.webhookUrl = undefined;
    }
  }
  if (keys.vault === undefined) {
    const { vault } = await Vault.deploy(chain, owner, Buffer.from(options.wasmHash ?? PUBLISHED_WASM_HASH, "hex"), {
      owner: owner.publicKey(),
      payout: payout.publicKey(),
      reconciler: info.body.reconciler,
      feeRecipient: info.body.feeRecipient,
      feeBps: info.body.feeBps,
    });
    keys.vault = vault.id;
    save();
    log(`Deployed the shop's vault: ${vault.id}`);
  }
  const vault = new Vault(chain, keys.vault);

  if ((await vault.invoicer()) !== invoicer.publicKey()) {
    await vault.setInvoicer(owner, invoicer.publicKey());
    log(`Named ${invoicer.publicKey()} as the vault's checkout key`);
  }

  const watched = await service<{ watched?: boolean }>("/api/vaults", json("POST", { id: vault.id }));
  if (watched.body.watched !== true) {
    throw new Error(`The service will not watch the shop's vault: ${watched.body.error ?? `HTTP ${watched.status}`}`);
  }

  const hook = await service<{ set?: boolean; host?: string | null }>(`/api/vaults/${vault.id}/webhook`);
  const inPlace =
    keys.webhookSecret !== undefined &&
    keys.webhookUrl === options.webhookUrl &&
    hook.body.set === true &&
    hook.body.host === new URL(options.webhookUrl).host;
  if (!inPlace) {
    // The same steps the dashboard takes: a one-time value from the service,
    // signed by the owner into a transaction that cannot be submitted.
    const challenge = await service<{ nonce?: string }>(`/api/vaults/${vault.id}/webhook/challenge`, { method: "POST" });
    const nonce = challenge.body.nonce;
    if (nonce === undefined) throw new Error(`No webhook challenge from the service: ${challenge.body.error ?? challenge.status}`);
    const request = { vaultId: vault.id, url: options.webhookUrl, nonce };
    const proof = webhookProof(owner.publicKey(), chain.networkPassphrase, request);
    proof.sign(owner);
    const set = await service<{ secret?: string }>(
      `/api/vaults/${vault.id}/webhook`,
      json("PUT", { url: options.webhookUrl, nonce, proof: proof.toXDR() }),
    );
    if (set.body.secret === undefined) {
      throw new Error(`The service refused the shop's webhook: ${set.body.error ?? `HTTP ${set.status}`}`);
    }
    keys.webhookSecret = set.body.secret;
    keys.webhookUrl = options.webhookUrl;
    save();
    log(`Webhook set to ${options.webhookUrl}`);
  }

  if (!isWhole(keys)) throw new Error("The shop's set-up did not finish");
  return keys;
}
