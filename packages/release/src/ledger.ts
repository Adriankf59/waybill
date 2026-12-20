/**
 * What a contract on the ledger runs, read with nothing but the RPC. Kept
 * apart from `evidence.ts`, which also runs `gh` and writes files: this one
 * a browser can use.
 */
import { Buffer } from "buffer";
import { Contract, type rpc } from "@stellar/stellar-sdk";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/**
 * What the instance of `contractId` runs: the hash of its Wasm, a word for an
 * executable that is not uploaded Wasm, or null when the network has no such
 * contract.
 */
export async function executableOf(server: rpc.Server, contractId: string): Promise<string | null> {
  const { entries } = await server.getLedgerEntries(new Contract(contractId).getFootprint());
  const entry = entries[0]?.val;
  if (entry === undefined) return null;
  if (entry.type !== "contractData" || entry.contractData.val.type !== "scvContractInstance") {
    throw new Error("The RPC answered with something that is not a contract instance");
  }
  const { executable } = entry.contractData.val.instance;
  // A built-in asset contract has no Wasm, and a reference (CAP-85) runs
  // whatever another contract sets: neither is the code a manifest names.
  return executable.type === "contractExecutableWasm" ? hex(executable.wasmHash.value) : executable.type;
}
