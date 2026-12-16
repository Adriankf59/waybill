/**
 * Hash of the `invoice_vault` code as uploaded to testnet on 16 Dec 2026
 * (the build that refuses a cursor ahead of the ledger).
 * Lets a vault be deployed without building the contract first. A testnet
 * reset removes the code; `stellar contract build` and an upload bring it back.
 */
export const PUBLISHED_WASM_HASH =
  "2f528de74b0204e5668ec0af88e4ccbe3c370a6fc78f2e905e3060c5bb1ad3a0";
