// How a vault's owner tells the reconciler service where to send webhooks,
// without the service keeping accounts or passwords: the owner's wallet signs
// a transaction that names the vault and the address, and that can never be
// sent to the network.
//
// The npm package, not Node's builtin, so the same code runs in a browser.
import { Buffer } from "buffer";
import {
  Account,
  FeeBumpTransaction,
  hash,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";

const PROOF_NAME = "waybill webhook";

export interface WebhookRequest {
  vaultId: string;
  /** Where the events should go. Empty to stop sending them. */
  url: string;
  /** One-time value from the service, so a signed request cannot be used twice. */
  nonce: string;
}

/**
 * The transaction the owner signs to make `request`. Every wallet can sign a
 * transaction, which is why the request is one. Its sequence number is 0,
 * which no account can be at, so nobody can submit it.
 */
export function webhookProof(owner: string, networkPassphrase: string, request: WebhookRequest): Transaction {
  const said = Buffer.from(hash(Buffer.from(`${request.vaultId}\n${request.url}\n${request.nonce}`, "utf8")));
  return new TransactionBuilder(new Account(owner, "-1"), { fee: "100", networkPassphrase })
    .addOperation(Operation.manageData({ name: PROOF_NAME, value: said }))
    .setTimeout(0)
    .build();
}

/**
 * Whether `signedXdr` is exactly that transaction, signed by the owner's own
 * key. False for anything else: another vault, address, nonce or network, a
 * transaction that could be submitted, or an owner that is not a plain
 * account (a contract or a muxed address has no key to check against).
 */
export function provesWebhook(signedXdr: string, owner: string, networkPassphrase: string, request: WebhookRequest): boolean {
  if (!StrKey.isValidEd25519PublicKey(owner)) return false;
  try {
    const signed = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
    if (signed instanceof FeeBumpTransaction) return false;
    // The hash covers the source, sequence number, operation and network.
    const digest = webhookProof(owner, networkPassphrase, request).hash();
    if (!Buffer.from(signed.hash()).equals(Buffer.from(digest))) return false;
    const key = Keypair.fromPublicKey(owner);
    return signed.signatures.some((signature) => key.verify(digest, signature.signature));
  } catch {
    return false;
  }
}
