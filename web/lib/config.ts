// Where the web app reads from: Stellar testnet, and the reconciler service
// that `npm run dev` starts next to it.
import { Asset } from "@stellar/stellar-sdk";

import type { PutOffBy } from "../../packages/reconciler/src/costs.ts";
import { Chain, knownAssets, parseRecording, type KnownAsset, type Recording } from "../../packages/sdk/src/index.ts";

export const chain = new Chain();
/** Contract of native XLM. */
export const XLM = Asset.native().contractId(chain.networkPassphrase);
/** Assets invoices can be made in from the dashboard, USDC first. */
export const ASSETS: KnownAsset[] = knownAssets(chain.networkPassphrase);
/** The known asset behind a token contract, if the app knows it. */
export const assetOf = (contract: string | undefined): KnownAsset | undefined =>
  ASSETS.find((known) => known.contract === contract);
/** Testnet Horizon, for DEX paths. Contract calls go through `chain` (RPC). */
export const HORIZON = "https://horizon-testnet.stellar.org";
/** A vault on testnet with paid invoices, for looking around without a wallet. */
export const EXAMPLE_VAULT = "CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF";

export const explorerTx = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const explorerContract = (id: string) => `https://stellar.expert/explorer/testnet/contract/${id}`;

/**
 * Where the reconciler service answers. `npm run dev` sets it to the local
 * service; empty means the same origin as the page.
 */
const API = process.env.NEXT_PUBLIC_WAYBILL_API ?? "";

export interface ServiceInfo {
  reconciler: string;
  feeRecipient: string;
  feeBps: number;
  wasmHash: string;
}

async function api<T>(path: string, init?: RequestInit): Promise<T | null> {
  try {
    const response = await fetch(`${API}${path}`, { ...init, signal: AbortSignal.timeout(8000) });
    const type = response.headers.get("content-type") ?? "";
    if (!type.includes("application/json")) return null; // a static host answering with a page
    const body = (await response.json()) as T & { error?: string };
    return response.ok ? body : null;
  } catch {
    return null;
  }
}

let cachedInfo: ServiceInfo | null = null;
/** The reconciler service's terms, or null when it can't be reached. */
export async function serviceInfo(): Promise<ServiceInfo | null> {
  cachedInfo ??= await api<ServiceInfo>("/api/info");
  return cachedInfo;
}

/** Asks the service to watch a vault. False when it refused or can't be reached. */
export async function registerVault(id: string): Promise<boolean> {
  const result = await api<{ watched: boolean }>("/api/vaults", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  });
  return result?.watched === true;
}

/** What the service says about a vault's webhook. It names only the host: the answer is public. */
export interface WebhookStatus {
  set: boolean;
  host: string | null;
  /** The last delivery did not get through; the service keeps trying. */
  failing: boolean;
  /** Milliseconds from this answer to the next try, while one is failing. A service from before it said so leaves it out. */
  nextAttemptIn?: number | null;
}

export const webhookStatus = (id: string) => api<WebhookStatus>(`/api/vaults/${id}/webhook`);

/** A one-time value for the owner to sign into a webhook request. Null when the service can't be reached. */
export async function webhookNonce(id: string): Promise<string | null> {
  return (await api<{ nonce: string }>(`/api/vaults/${id}/webhook/challenge`, { method: "POST" }))?.nonce ?? null;
}

/**
 * Sets a vault's webhook, or removes it with `url: null`. `proof` is the
 * request signed by the vault's owner. On success, `secret` is the new signing
 * secret, shown this once; on refusal, `error` is the service's reason.
 */
export async function saveWebhook(
  id: string,
  url: string | null,
  nonce: string,
  proof: string,
): Promise<{ secret: string | null } | { error: string }> {
  try {
    const response = await fetch(`${API}/api/vaults/${id}/webhook`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, nonce, proof }),
      signal: AbortSignal.timeout(15000),
    });
    const body = (await response.json()) as { secret?: string; error?: string };
    if (!response.ok) return { error: body.error ?? `HTTP ${response.status}` };
    return { secret: body.secret ?? null };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const recordings = new Map<string, Recording>();
/**
 * The service's recording of a vault's events, for what the RPC no longer
 * serves. Null when it has none or cannot be reached. It comes from a server,
 * so it is checked field by field, and whoever shows something read from it
 * says so.
 */
export async function vaultRecording(id: string): Promise<Recording | null> {
  const known = recordings.get(id);
  if (known !== undefined) return known;
  const recording = parseRecording(await api<unknown>(`/api/vaults/${id}/history`));
  if (recording === null || recording.vault !== id || recording.networkPassphrase !== chain.networkPassphrase) return null;
  recordings.set(id, recording);
  return recording;
}

/** A paid invoice whose token refuses to pay it out, and that every later payment waits behind. */
export interface WaitingPayout {
  /** Its number, as text. */
  invoice: string;
  /** The token contract's own error code. */
  code: number;
}

/** A payment that has arrived and that the service does not settle for now, because of what that costs. Every later one waits behind it. */
export interface PutOff {
  /** The number of its invoice, as text. */
  invoice: string;
  /** Position of the payment's transfer, as text. */
  transfer: string;
  by: PutOffBy;
  /** When the service tries it again, as an ISO date. */
  until: string;
}

export interface VaultWatch {
  watched: boolean;
  waiting: WaitingPayout | null;
  putOff: PutOff | null;
  /** What ended the service's last pass over the vault, in its own words. They are English. */
  lastError: string | null;
}

/** What the service says about a vault, or null when it can't be reached. */
export async function vaultWatch(id: string): Promise<VaultWatch | null> {
  // A service from before it said so leaves the rest out, and so does one that does not watch the vault.
  const result = await api<Pick<VaultWatch, "watched"> & Partial<VaultWatch>>(`/api/vaults/${id}`);
  return result === null ? null : { watched: result.watched, waiting: result.waiting ?? null, putOff: result.putOff ?? null, lastError: result.lastError ?? null };
}
