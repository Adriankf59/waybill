// Assets the Waybill tools know by name. A vault accepts any token; these are
// the ones the web app offers and the reconciler service prepares for.
import { Asset, Networks } from "@stellar/stellar-sdk";

/** Circle's USDC issuer on Stellar testnet. */
export const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

export interface KnownAsset {
  /** Short name shown next to amounts. */
  code: string;
  /** The classic asset behind the token. */
  asset: Asset;
  /** Stellar Asset Contract address of the token. */
  contract: string;
  /** Whether holders need a trustline before they can receive it. */
  needsTrustline: boolean;
}

function known(asset: Asset, networkPassphrase: string): KnownAsset {
  return {
    code: asset.isNative() ? "XLM" : asset.getCode(),
    asset,
    contract: asset.contractId(networkPassphrase),
    needsTrustline: !asset.isNative(),
  };
}

/** USDC first: invoices are meant to be in a stablecoin; XLM stays for quick tests. */
export function knownAssets(networkPassphrase: string = Networks.TESTNET): KnownAsset[] {
  const list = [known(Asset.native(), networkPassphrase)];
  if (networkPassphrase === Networks.TESTNET) list.unshift(known(new Asset("USDC", TESTNET_USDC_ISSUER), networkPassphrase));
  return list;
}
