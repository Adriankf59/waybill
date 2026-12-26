// What the proof page and the judge page read to check a published proof:
// the list this site was built with, the deployment manifest, and Stellar
// testnet. Every read here only reads. Nothing is sent, signed or stored,
// and a proof's id is never put into a request: the reads name the vault and
// the invoice, and Horizon is asked for transactions by their hashes.
import manifest from "../../deployments/testnet.json";
import { parseDeployment, type Deployment } from "../../packages/release/src/deployment.ts";
import { executableOf } from "../../packages/release/src/ledger.ts";
import { Vault } from "../../packages/sdk/src/index.ts";
import { chain, vaultRecording } from "./config.ts";
import { loadInvoiceEvents } from "./data.ts";
import { horizonAnswers } from "./horizon.ts";
import { fixtureEvidence, gather, loadProofs, receiptOf, verifyProof, type OrderProof, type PublicReceipt, type Readers } from "./proof.ts";
import published from "./proofs.json";
import { transactionsOf, withHorizon } from "./witness.ts";

/** Read once: the published proofs are part of the site, not something fetched. */
export const PUBLISHED = loadProofs(published);

/** The deployment manifest of this repository. One that does not read is treated as none. */
export const DEPLOYMENT: Deployment | null = (() => {
  try {
    return parseDeployment(manifest);
  } catch {
    return null;
  }
})();

/** The reads a check makes of testnet. */
export function readersOf(proof: OrderProof): Readers {
  const vault = new Vault(chain, proof.vault);
  const invoice = BigInt(proof.invoice);
  return {
    network: async () => (await chain.server.getNetwork()).passphrase,
    invoice: () => vault.invoice(invoice),
    events: () => loadInvoiceEvents(vault, invoice, () => vaultRecording(proof.vault)),
    feeBps: async () => (await vault.config()).feeBps,
    executable: () => executableOf(chain.server, proof.vault),
  };
}

/** One reading of a proof's ledger side: the receipt it gives, and the same check run again over it. */
export interface ProofCheck {
  receipt: PublicReceipt;
  /** Checks another version of the proof against what was read for this one, asking no network again. The page's control uses it. */
  recheck: (proof: OrderProof) => PublicReceipt;
}

/**
 * Reads a proof's ledger side now and checks it. A simulated one reads the
 * fixture it carries, and no network. A read that fails does not make this
 * fail: it comes back as unavailable.
 */
export async function readProof(proof: OrderProof): Promise<ProofCheck> {
  const evidence = proof.basis === "fixture" ? fixtureEvidence(proof) : await gather(readersOf(proof));
  const readAt = new Date().toISOString();
  const recheck = (one: OrderProof) => receiptOf(one, verifyProof(one, evidence, DEPLOYMENT), readAt);
  return { receipt: recheck(proof), recheck };
}

/**
 * Checks a proof now and returns the public receipt, which is all the page
 * draws, prints and exports. Only testnet's RPC is read, and the service's
 * recording for what the RPC no longer serves.
 */
export const checkProof = async (proof: OrderProof): Promise<PublicReceipt> => (await readProof(proof)).receipt;

/** The receipt with testnet's other public server asked about its transactions. The same receipt when it names none on this network. */
export async function askHorizon(receipt: PublicReceipt): Promise<PublicReceipt> {
  const hashes = receipt.network === chain.networkPassphrase ? transactionsOf(receipt) : [];
  if (hashes.length === 0) return receipt;
  const { answers, history } = await horizonAnswers(hashes);
  return withHorizon(receipt, answers, new Date().toISOString(), history);
}

/**
 * A check as a page follows it. `show` is called as soon as testnet's RPC has
 * been read, so the result does not wait for a second server, and once more
 * when Horizon has answered about the same transactions.
 */
export async function followProof(proof: OrderProof, show: (check: ProofCheck) => void): Promise<void> {
  const check = await readProof(proof);
  show(check);
  const receipt = await askHorizon(check.receipt);
  if (receipt !== check.receipt) show({ ...check, receipt });
}
