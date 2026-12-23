// The npm package, not Node's builtin, so the same code runs in a browser.
import { Buffer } from "buffer";
import { Address, Contract, hash, nativeToScVal, Operation, scValToNative, xdr } from "@stellar/stellar-sdk";

import { Chain, ContractError, type Receipt, type Source } from "./chain.ts";
import type { Position } from "./events.ts";

export type Status = "Open" | "Partial" | "Paid" | "Cancelled" | "Refunded";

export interface Invoice {
  /** Token contract the invoice is denominated in. */
  asset: string;
  /** Amount due, in the asset's smallest unit. */
  amount: bigint;
  received: bigint;
  refunded: bigint;
  paidOut: bigint;
  /** Unix seconds; 0 means no expiry. */
  expiresAt: bigint;
  metaHash: Buffer;
  status: Status;
}

/** Funds attributed to the invoice that are still inside the vault. */
export function held(invoice: Invoice): bigint {
  return invoice.received - invoice.refunded - invoice.paidOut;
}

export interface VaultConfig {
  owner: string;
  payout: string;
  reconciler: string;
  feeRecipient: string;
  feeBps: number;
}

/** Error codes of the contract, as numbered in `types.rs`. */
export const VAULT_ERRORS: Record<number, string> = {
  1: "FeeTooHigh",
  2: "InvalidAmount",
  3: "InvalidExpiry",
  4: "InvoiceNotFound",
  5: "NotPayable",
  6: "Expired",
  7: "StaleCursor",
  8: "ExceedsUnallocated",
  9: "ExceedsHeld",
  10: "NotCancellable",
  11: "NoInvoicer",
  12: "FutureCursor",
};

const INVOICE_NOT_FOUND = 4;

const address = (value: string) => new Address(value).toScVal();
const u32 = (value: number) => nativeToScVal(value, { type: "u32" });
const u64 = (value: bigint) => nativeToScVal(value, { type: "u64" });
const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
const symbol = (value: string) => xdr.ScVal.scvSymbol(value);

/** The contract's `Cursor` struct. Struct fields travel as a map sorted by name. */
function cursorScVal(position: Position): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: symbol("event"), val: u32(position.event) }),
    new xdr.ScMapEntry({ key: symbol("toid"), val: u64(position.toid) }),
  ]);
}

/** Unit enum variants arrive as a one-element list holding the variant name. */
function statusOf(value: unknown): Status {
  const name = Array.isArray(value) ? value[0] : value;
  return name as Status;
}

function returned(receipt: Receipt): unknown {
  if (receipt.returnValue === undefined) {
    throw new Error(`Transaction ${receipt.hash} returned nothing`);
  }
  return scValToNative(receipt.returnValue);
}

/** Client for one deployed `invoice_vault` contract. */
export class Vault {
  constructor(
    readonly chain: Chain,
    readonly id: string,
  ) {}

  /** Uploads the contract code and returns its hash. Safe to repeat. */
  static async upload(chain: Chain, source: Source, wasm: Buffer): Promise<Buffer> {
    await chain.submit(source, Operation.uploadContractWasm({ wasm }));
    return Buffer.from(hash(wasm));
  }

  /** Deploys a new vault from uploaded code and runs its constructor. */
  static async deploy(
    chain: Chain,
    deployer: Source,
    wasmHash: Buffer,
    config: VaultConfig,
  ): Promise<{ vault: Vault; receipt: Receipt }> {
    const receipt = await chain.submit(
      deployer,
      Operation.createCustomContract({
        address: new Address(deployer.publicKey()),
        wasmHash,
        salt: Buffer.from(crypto.getRandomValues(new Uint8Array(32))),
        constructorArgs: [
          address(config.owner),
          address(config.payout),
          address(config.reconciler),
          address(config.feeRecipient),
          u32(config.feeBps),
        ],
      }),
    );
    return { vault: new Vault(chain, String(returned(receipt))), receipt };
  }

  // --- reads ---------------------------------------------------------------

  async config(): Promise<VaultConfig> {
    const raw = scValToNative(await this.chain.read(this.id, "config")) as Record<string, unknown>;
    return {
      owner: String(raw.owner),
      payout: String(raw.payout),
      reconciler: String(raw.reconciler),
      feeRecipient: String(raw.fee_recipient),
      feeBps: Number(raw.fee_bps),
    };
  }

  /** Position of the last settled transfer event, or null before the first. */
  async cursor(): Promise<Position | null> {
    const raw = scValToNative(await this.chain.read(this.id, "cursor")) as {
      toid: bigint;
      event: number;
    } | null;
    return raw === null ? null : { toid: BigInt(raw.toid), event: Number(raw.event) };
  }

  /**
   * The address that may open invoices besides the owner: null when the owner
   * has named none, undefined when the vault's code predates the role.
   */
  async invoicer(): Promise<string | null | undefined> {
    try {
      const raw: unknown = scValToNative(await this.chain.read(this.id, "invoicer"));
      return raw === null || raw === undefined ? null : String(raw);
    } catch (error) {
      // An older vault has no such function; anything else is a real failure.
      if (error instanceof Error && /non-existent contract function|MissingValue/i.test(error.message)) {
        return undefined;
      }
      throw error;
    }
  }

  /** Number the next invoice will get. */
  async nextInvoiceId(): Promise<bigint> {
    return BigInt(scValToNative(await this.chain.read(this.id, "next_invoice_id")));
  }

  /**
   * The same, with the newest ledger of the node that says so. Invoices are
   * numbered from 1 up, so this answers for every number at once; but a node
   * that is behind has not seen the newest ones.
   */
  async numbering(): Promise<{ next: bigint; ledger: number }> {
    const { value, ledger } = await this.chain.readAt(this.id, "next_invoice_id");
    return { next: BigInt(scValToNative(value)), ledger };
  }

  /**
   * The invoice with this number, or null if there is none.
   *
   * A node that is behind the others does not know the newest invoices. With
   * `asOf`, there is none only if a node says so that had got to that ledger;
   * the refusal of one that had not is thrown, and worth asking again.
   */
  async invoice(invoiceId: bigint, asOf = 0): Promise<Invoice | null> {
    let raw: Record<string, unknown>;
    try {
      raw = scValToNative(await this.chain.read(this.id, "get_invoice", u64(invoiceId)));
    } catch (error) {
      if (error instanceof ContractError && error.code === INVOICE_NOT_FOUND && (error.ledger ?? asOf) >= asOf) return null;
      throw error;
    }
    return {
      asset: String(raw.asset),
      amount: BigInt(raw.amount as bigint),
      received: BigInt(raw.received as bigint),
      refunded: BigInt(raw.refunded as bigint),
      paidOut: BigInt(raw.paid_out as bigint),
      expiresAt: BigInt(raw.expires_at as bigint),
      metaHash: Buffer.from(raw.meta_hash as Uint8Array),
      status: statusOf(raw.status),
    };
  }

  /** Funds in `asset` held for invoices. */
  async allocated(asset: string): Promise<bigint> {
    return BigInt(scValToNative(await this.chain.read(this.id, "allocated", address(asset))));
  }

  /** Funds in `asset` the vault holds outside of invoices. */
  async unallocated(asset: string): Promise<bigint> {
    return BigInt(scValToNative(await this.chain.read(this.id, "unallocated", address(asset))));
  }

  /** The same, with the newest ledger of the node that says so: one that is behind has not seen the newest transfers. */
  async unallocatedAt(asset: string): Promise<{ amount: bigint; ledger: number }> {
    const { value, ledger } = await this.chain.readAt(this.id, "unallocated", address(asset));
    return { amount: BigInt(scValToNative(value)), ledger };
  }

  // --- writes --------------------------------------------------------------

  /** Opens an invoice. Signed by the owner. */
  async createInvoice(
    owner: Source,
    invoice: { asset: string; amount: bigint; expiresAt?: bigint; metaHash: Buffer },
  ): Promise<{ invoiceId: bigint; receipt: Receipt }> {
    const receipt = await this.chain.invoke(
      owner,
      this.id,
      "create_invoice",
      address(invoice.asset),
      i128(invoice.amount),
      u64(invoice.expiresAt ?? 0n),
      xdr.ScVal.scvBytes(invoice.metaHash),
    );
    return { invoiceId: BigInt(returned(receipt) as bigint), receipt };
  }

  /**
   * Opens an invoice, signed by the invoicer instead of the owner. The
   * invoicer key can do this and nothing else, so it is the one to give a
   * shop's server.
   */
  async issueInvoice(
    invoicer: Source,
    invoice: { asset: string; amount: bigint; expiresAt?: bigint; metaHash: Buffer },
  ): Promise<{ invoiceId: bigint; receipt: Receipt }> {
    const receipt = await this.chain.invoke(
      invoicer,
      this.id,
      "issue_invoice",
      address(invoice.asset),
      i128(invoice.amount),
      u64(invoice.expiresAt ?? 0n),
      xdr.ScVal.scvBytes(invoice.metaHash),
    );
    return { invoiceId: BigInt(returned(receipt) as bigint), receipt };
  }

  /** What opening one more invoice costs in network fees now, in stroops. Sends nothing. */
  async invoicePrice(asset: string): Promise<bigint> {
    const invoicer = (await this.invoicer()) ?? null;
    return this.chain.price(
      invoicer ?? (await this.config()).owner,
      new Contract(this.id).call(
        invoicer === null ? "create_invoice" : "issue_invoice",
        address(asset),
        i128(1n),
        u64(0n),
        xdr.ScVal.scvBytes(Buffer.alloc(32)),
      ),
    );
  }

  /** Names the invoicer, or removes it with null. Signed by the owner. */
  setInvoicer(owner: Source, invoicer: string | null): Promise<Receipt> {
    const value = invoicer === null ? xdr.ScVal.scvVoid() : address(invoicer);
    return this.chain.invoke(owner, this.id, "set_invoicer", value);
  }

  /** Reports one transfer event for an invoice. Signed by the reconciler. */
  async settle(
    reconciler: Source,
    reported: Position,
    invoiceId: bigint,
    amount: bigint,
  ): Promise<{ status: Status; receipt: Receipt }> {
    const receipt = await this.chain.invoke(
      reconciler,
      this.id,
      "settle",
      cursorScVal(reported),
      u64(invoiceId),
      i128(amount),
    );
    return { status: statusOf(returned(receipt)), receipt };
  }

  /** Closes an unpaid invoice. Signed by the owner. */
  cancel(owner: Source, invoiceId: bigint): Promise<Receipt> {
    return this.chain.invoke(owner, this.id, "cancel", u64(invoiceId));
  }

  /** Sends funds held for an invoice to `to`. Signed by the owner. */
  refund(owner: Source, invoiceId: bigint, to: string, amount: bigint): Promise<Receipt> {
    return this.chain.invoke(owner, this.id, "refund", u64(invoiceId), address(to), i128(amount));
  }

  /** Changes where paid invoices are released to. Signed by the owner. */
  setPayout(owner: Source, payout: string): Promise<Receipt> {
    return this.chain.invoke(owner, this.id, "set_payout", address(payout));
  }

  /** Withdraws funds that belong to no invoice. Signed by the owner. */
  withdrawUnallocated(owner: Source, asset: string, to: string, amount: bigint): Promise<Receipt> {
    return this.chain.invoke(
      owner,
      this.id,
      "withdraw_unallocated",
      address(asset),
      address(to),
      i128(amount),
    );
  }
}
