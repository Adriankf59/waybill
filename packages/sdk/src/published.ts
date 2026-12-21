/**
 * Hash of the `invoice_vault` code that new vaults are created from: the
 * file of release v0.1.0, built and attested by this repository's release
 * workflow from the tagged commit, and uploaded to testnet on 21 Dec 2026.
 * Lets a vault be deployed without building the contract first. A testnet
 * reset removes the code; uploading the released file again brings it back
 * under the same hash.
 *
 * `deployments/testnet.json` lists it as `current`, and a test keeps the two
 * equal: change them together, to the hash of a released file
 * (`deploy/RELEASE.md`). Vaults made before 21 Dec 2026 run older builds
 * that no workflow made; the manifest says which.
 */
export const PUBLISHED_WASM_HASH =
  "3604827f7b29efb8e3c22fc2a202f6a7618c1aa736005a0970b71cf0e411c9e0";
