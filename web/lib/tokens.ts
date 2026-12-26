// What a wallet holds of an asset, and the two classic steps a payer may need
// before paying in an issued asset such as USDC: open a trustline, and (on
// testnet) swap some XLM for it on the Stellar DEX.
import { Address, Asset, Operation, scValToNative, type Transaction } from "@stellar/stellar-sdk";

import type { KnownAsset, Receipt, Signer } from "../../packages/sdk/src/index.ts";
import { chain, HORIZON } from "./config.ts";
import { toAmountText } from "./format.ts";
import { OwnWords } from "./strings.ts";

export interface Holding {
  /** Smallest units held; 0 when it cannot hold the asset yet. */
  balance: bigint;
  /** False when the account needs a trustline before it can receive the asset. */
  canHold: boolean;
}

/** What `account` holds of `known`. An account that does not exist yet holds nothing. */
export async function holding(known: KnownAsset, account: string): Promise<Holding> {
  if (!known.needsTrustline) {
    try {
      const raw = await chain.read(known.contract, "balance", new Address(account).toScVal());
      return { balance: BigInt(scValToNative(raw)), canHold: true };
    } catch {
      return { balance: 0n, canHold: true };
    }
  }
  const line = await chain.trustline(account, known.asset);
  return line === null ? { balance: 0n, canHold: false } : { balance: line.balance, canHold: true };
}

/** Whether `account` (a G… address) can receive `known`. Contracts always can. */
export async function canReceive(known: KnownAsset, account: string): Promise<boolean> {
  if (!known.needsTrustline || !account.startsWith("G")) return true;
  return (await chain.trustline(account, known.asset)) !== null;
}

export function addTrustline(signer: Signer, known: KnownAsset): Promise<Receipt> {
  return chain.submitClassic(signer, [Operation.changeTrust({ asset: known.asset })]);
}

/** Slack on top of the quoted price, so a moving DEX doesn't fail the swap. */
const SLIPPAGE_PERCENT = 3n;

/** Smallest units of XLM that buy `amount` of `known` on the DEX right now, with some slack. */
export async function quoteInXlm(known: KnownAsset, amount: bigint): Promise<{ sendMax: bigint; path: Asset[] }> {
  const query = new URLSearchParams({
    source_assets: "native",
    destination_asset_type: known.asset.getAssetType(),
    destination_asset_code: known.asset.getCode(),
    destination_asset_issuer: known.asset.getIssuer() ?? "",
    destination_amount: toAmountText(amount),
  });
  const response = await fetch(`${HORIZON}/paths/strict-receive?${query}`);
  if (!response.ok) throw new OwnWords("pay.swap.noQuote");
  type Hop = { asset_type: string; asset_code?: string; asset_issuer?: string };
  const body = (await response.json()) as { _embedded?: { records?: { source_amount: string; path: Hop[] }[] } };
  const best = body._embedded?.records?.[0];
  if (best === undefined) throw new OwnWords("pay.swap.noPath");
  const [whole = "0", fraction = ""] = best.source_amount.split(".");
  const quoted = BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, "0").slice(0, 7));
  return {
    sendMax: quoted + (quoted * SLIPPAGE_PERCENT) / 100n,
    path: best.path.map((hop) =>
      hop.asset_type === "native" ? Asset.native() : new Asset(hop.asset_code ?? "", hop.asset_issuer ?? ""),
    ),
  };
}

/** Swaps XLM for exactly `amount` of `known`, into the signer's own account. */
export async function buyWithXlm(signer: Signer, known: KnownAsset, amount: bigint): Promise<Receipt> {
  const { sendMax, path } = await quoteInXlm(known, amount);
  return chain.submitClassic(signer, [
    Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: toAmountText(sendMax),
      destination: signer.publicKey(),
      destAsset: known.asset,
      destAmount: toAmountText(amount),
      path,
    }),
  ]);
}

/** What a transaction asks for, in a form a confirmation dialog can show. */
export type Request =
  | { kind: "trustline"; code: string }
  | { kind: "swap"; code: string; receive: string; payAtMost: string }
  | { kind: "contract" };

export function describe(tx: Transaction): Request {
  const operation = tx.operations[0];
  if (operation?.type === "changeTrust" && "code" in operation.line) return { kind: "trustline", code: operation.line.code };
  if (operation?.type === "pathPaymentStrictReceive") {
    return { kind: "swap", code: operation.destAsset.code, receive: operation.destAmount, payAtMost: operation.sendMax };
  }
  return { kind: "contract" };
}
