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
 * with a new vault only when the old one names another reconciler than the
 * service it is pointed at.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, Networks, Operation, StrKey } from "@stellar/stellar-sdk";

import { Chain, knownAssets, Vault, webhookProof } from "../../sdk/src/index.ts";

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
  chain?: Chain;
  log?: (line: string) => void;
}

interface Answer<T> {
  status: number;
  body: T & { error?: string };
}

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
    writeFileSync(keysFile, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 });
    writeFileSync(ownerFile, `${JSON.stringify(ownerKeys, null, 2)}\n`, { mode: 0o600 });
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

  const info = await service<{ reconciler: string; feeRecipient: string; feeBps: number; wasmHash: string }>("/api/info");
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
    const named = await new Vault(chain, keys.vault).config().then(
      (config) => config.reconciler,
      () => null,
    );
    if (named !== info.body.reconciler) {
      log(`The shop's vault ${keys.vault} names another reconciler than this service; deploying a new one`);
      keys.vault = undefined;
      keys.webhookSecret = undefined;
      keys.webhookUrl = undefined;
    }
  }
  if (keys.vault === undefined) {
    const { vault } = await Vault.deploy(chain, owner, Buffer.from(info.body.wasmHash, "hex"), {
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
