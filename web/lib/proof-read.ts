// What the proof page and the judge page read to check a published proof:
// the list this site was built with, the deployment manifest, and Stellar
// testnet. Every read here only reads. Nothing is sent, signed or stored,
// and a proof's id is never put into a request: the reads name the vault
// and the invoice.
import manifest from "../../deployments/testnet.json";
import { parseDeployment, type Deployment } from "../../packages/release/src/deployment.ts";
import { executableOf } from "../../packages/release/src/ledger.ts";
import { Vault } from "../../packages/sdk/src/index.ts";
import { chain, vaultRecording } from "./config.ts";
import { loadInvoiceEvents } from "./data.ts";
import type { OrderModel } from "./order.ts";
import { fixtureEvidence, gather, loadProofs, receiptOf, verifyProof, type OrderProof, type PublicReceipt, type Readers } from "./proof.ts";
import published from "./proofs.json";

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

/**
 * Checks a proof now: reads its ledger side again (a simulated one reads the
 * fixture it carries, and no network) and returns the public receipt. A read
 * that fails does not make this fail: it comes back as unavailable.
 */
export async function checkProof(proof: OrderProof): Promise<{ receipt: PublicReceipt; model: OrderModel | null }> {
  const evidence = proof.basis === "fixture" ? fixtureEvidence(proof) : await gather(readersOf(proof));
  const report = verifyProof(proof, evidence, DEPLOYMENT);
  return { receipt: receiptOf(proof, report, new Date().toISOString()), model: report.model };
}
