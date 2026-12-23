import {
  Account,
  type Asset,
  BASE_FEE,
  Contract,
  type FeeBumpTransaction,
  Keypair,
  Networks,
  rpc,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

export const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";

/** Source for read-only simulations. It signs nothing and need not exist. */
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/** How long a transaction stays valid, counted from the last ledger close. */
const VALID_FOR_SECONDS = 300;
const POLL_INTERVAL_MS = 1000;
const POLL_ATTEMPTS = 60;

/**
 * The most a transaction's own fee field can hold, in stroops: it is 32 bits
 * wide, about 429 XLM. Rent for contract storage goes past that once a
 * network holds more of it than its target, as testnet has since 22 Dec 2026.
 */
export const MAX_PLAIN_FEE = 4_294_967_295n;

/** What a signer is asked for: a transaction, or the fee bump that pays for one it has signed. */
export type Signable = Transaction | FeeBumpTransaction;

export function isFeeBump(tx: Signable): tx is FeeBumpTransaction {
  return "innerTransaction" in tx;
}

/**
 * Whoever signs a transaction: a key held by this process, or a wallet that
 * asks its user first.
 */
export interface Signer {
  publicKey(): string;
  /**
   * Returns the signed transaction. Rejects if the user declines. Asked twice
   * when the fee does not fit a transaction's own fee field: for the
   * transaction, then for the fee bump that carries it and pays.
   */
  signTransaction<T extends Signable>(tx: T, networkPassphrase: string): Promise<T>;
}

/** Anything that can pay for and sign a transaction. */
export type Source = Keypair | Signer;

function asSigner(source: Source): Signer {
  if (!(source instanceof Keypair)) return source;
  return {
    publicKey: () => source.publicKey(),
    signTransaction: async (tx) => {
      tx.sign(source);
      return tx;
    },
  };
}

/** A contract refused the call with one of its own error codes. */
export class ContractError extends Error {
  constructor(
    readonly code: number,
    detail: string,
    /**
     * Newest ledger of the node that gave the answer. Behind one address
     * there can be several, and one that is behind refuses by what it knows.
     */
    readonly ledger?: number,
  ) {
    super(`Contract error #${code}: ${detail}`);
    this.name = "ContractError";
  }
}

export interface Receipt {
  hash: string;
  ledger: number;
  /** What the contract call returned, if anything. */
  returnValue: xdr.ScVal | undefined;
}

/** Pulls `#<code>` out of a host error such as `Error(Contract, #8)`. */
export function contractErrorCode(message: string): number | null {
  const match = /Error\(Contract, #(\d+)\)/.exec(message);
  return match?.[1] === undefined ? null : Number(match[1]);
}

function asError({ error: message, latestLedger }: rpc.Api.SimulateTransactionErrorResponse): Error {
  const code = contractErrorCode(message);
  // Host errors carry a long diagnostic dump; the first line says what failed.
  const firstLine = message.split("\n")[0] ?? message;
  return code === null ? new Error(firstLine) : new ContractError(code, firstLine, latestLedger);
}

/** The network's own word for a refusal, such as `txInsufficientBalance`, and the whole answer after it. */
function refusalOf(result: xdr.TransactionResult | undefined): string {
  if (result === undefined) return "";
  const outcome = result.result;
  const inner = outcome.type === "txFeeBumpInnerFailed" ? ` (${outcome.innerResultPair.result.result.type})` : "";
  return `${outcome.type}${inner} ${result.toXDR("base64")}`;
}

/**
 * `tx` with what its simulation found filled in, for a resource fee that the
 * fee field cannot hold. `rpc.assembleTransaction` refuses to build that one.
 * The network takes it, since protocol 23, inside a fee bump that pays: the
 * fee field then holds the inclusion fee alone, and the resource fee stands
 * where it always does, in the Soroban data.
 */
function assemblePastFeeField(tx: Transaction, sim: rpc.Api.SimulateTransactionSuccessResponse): Transaction {
  const data = sim.transactionData.build();
  const unpriced = new SorobanDataBuilder(data).setResourceFee("0").build();
  const envelope = rpc.assembleTransaction(tx, sim).setSorobanData(unpriced).build().toEnvelope();
  if (envelope.type !== "envelopeTypeTx") throw new Error("Only a plain transaction can be simulated");
  const priced = new xdr.Transaction({ ...envelope.value.tx, ext: xdr.TransactionExt.sorobanData(data) });
  return new Transaction(
    xdr.TransactionEnvelope.envelopeTypeTx(new xdr.TransactionV1Envelope({ tx: priced, signatures: [] })),
    tx.networkPassphrase,
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A network to read from and submit to. */
export class Chain {
  readonly server: rpc.Server;

  constructor(
    readonly rpcUrl: string = TESTNET_RPC_URL,
    readonly networkPassphrase: string = Networks.TESTNET,
  ) {
    this.server = new rpc.Server(rpcUrl);
  }

  /** Close time of the latest ledger, in unix seconds. */
  async now(): Promise<number> {
    const latest = await this.server.getLatestLedger();
    return Number(latest.closeTime);
  }

  /** Calls a contract function without sending anything. */
  async read(contractId: string, method: string, ...args: xdr.ScVal[]): Promise<xdr.ScVal> {
    return (await this.readAt(contractId, method, ...args)).value;
  }

  /** `read`, with the newest ledger of the node that answered. */
  async readAt(contractId: string, method: string, ...args: xdr.ScVal[]): Promise<{ value: xdr.ScVal; ledger: number }> {
    const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(0)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw asError(sim);
    if (sim.result === undefined) throw new Error(`${method} returned nothing`);
    return { value: sim.result.retval, ledger: sim.latestLedger };
  }

  /** Calls a contract function in a transaction signed by `source`. */
  invoke(
    source: Source,
    contractId: string,
    method: string,
    ...args: xdr.ScVal[]
  ): Promise<Receipt> {
    return this.submit(source, new Contract(contractId).call(method, ...args));
  }

  /**
   * Simulates, signs and sends one contract operation, then waits for the
   * result. `entries` are the ledger entries of an operation that does not
   * name them itself, such as a TTL extension.
   *
   * A fee too large for the transaction's own fee field goes into a fee bump
   * from the same account. Not on the public network: a fee past 429 XLM in
   * real money is not something to pay because a button was pressed.
   */
  async submit(source: Source, operation: xdr.Operation, entries: xdr.LedgerKey[] = []): Promise<Receipt> {
    const signer = asSigner(source);
    const tx = await this.build(signer, [operation], entries);
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw asError(sim);
    const fee = BigInt(tx.fee) + BigInt(sim.minResourceFee);
    if (fee <= MAX_PLAIN_FEE) {
      return this.send(await signer.signTransaction(rpc.assembleTransaction(tx, sim).build(), this.networkPassphrase));
    }
    if (this.networkPassphrase === Networks.PUBLIC) {
      throw new Error(`The network asks about ${fee / 10_000_000n} XLM in fees for this, so nothing was signed or sent`);
    }
    const signed = await signer.signTransaction(assemblePastFeeField(tx, sim), this.networkPassphrase);
    const bump = TransactionBuilder.buildFeeBumpTransaction(signer.publicKey(), BASE_FEE, signed, this.networkPassphrase);
    return this.send(await signer.signTransaction(bump, this.networkPassphrase));
  }

  /** What the network asks for one contract operation now, in stroops. Sends nothing. */
  async price(source: string, operation: xdr.Operation, entries: xdr.LedgerKey[] = []): Promise<bigint> {
    const tx = this.draft(new Account(source, "0"), 0, [operation], entries);
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw asError(sim);
    return BigInt(tx.fee) + BigInt(sim.minResourceFee);
  }

  /**
   * Signs and sends classic operations (trustlines, path payments), which
   * need no simulation, then waits for the result.
   */
  async submitClassic(source: Source, operations: xdr.Operation[]): Promise<Receipt> {
    const signer = asSigner(source);
    const tx = await this.build(signer, operations);
    return this.send(await signer.signTransaction(tx, this.networkPassphrase));
  }

  /**
   * The balance and limit of `account`'s trustline to `asset`, in smallest
   * units, or null when it has none (or the account does not exist).
   */
  async trustline(account: string, asset: Asset): Promise<{ balance: bigint; limit: bigint } | null> {
    if (asset.isNative()) throw new Error("Native XLM needs no trustline");
    const key = xdr.LedgerKey.trustline(
      new xdr.LedgerKeyTrustLine({
        accountId: Keypair.fromPublicKey(account).xdrAccountId(),
        asset: asset.toTrustLineXDRObject(),
      }),
    );
    const { entries } = await this.server.getLedgerEntries(key);
    const data = entries[0]?.val;
    if (data?.type !== "trustline") return null;
    return { balance: data.trustLine.balance, limit: data.trustLine.limit };
  }

  /** A transaction from `signer` carrying `operations`, valid for a few minutes. */
  private async build(signer: Signer, operations: xdr.Operation[], entries: xdr.LedgerKey[] = []): Promise<Transaction> {
    const [account, now] = await Promise.all([this.server.getAccount(signer.publicKey()), this.now()]);
    // The expiry is counted from the ledger's clock. A local clock that runs
    // behind would otherwise produce transactions that are already too late.
    return this.draft(account, now + VALID_FOR_SECONDS, operations, entries);
  }

  private draft(account: Account, maxTime: number, operations: xdr.Operation[], entries: xdr.LedgerKey[]): Transaction {
    const builder = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
      timebounds: { minTime: 0, maxTime },
    });
    for (const operation of operations) builder.addOperation(operation);
    if (entries.length > 0) builder.setSorobanData(new SorobanDataBuilder().setReadOnly(entries).build());
    return builder.build();
  }

  /** Sends a signed transaction and waits until it is in a ledger. */
  private async send(prepared: Signable): Promise<Receipt> {
    let sent = await this.server.sendTransaction(prepared);
    for (let i = 0; sent.status === "TRY_AGAIN_LATER" && i < 10; i++) {
      await sleep(2000);
      sent = await this.server.sendTransaction(prepared);
    }
    if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
      throw new Error(`Transaction was not accepted: ${sent.status} ${refusalOf(sent.errorResult)}`.trim());
    }

    for (let i = 0; i < POLL_ATTEMPTS; i++) {
      const result = await this.server.getTransaction(sent.hash);
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return { hash: sent.hash, ledger: result.ledger, returnValue: result.returnValue };
      }
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`Transaction ${sent.hash} failed in ledger ${result.ledger}`);
      }
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error(`Transaction ${sent.hash} did not show up in time`);
  }

  /** Creates and funds an account from the testnet faucet. */
  async fund(publicKey: string): Promise<void> {
    const response = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`);
    if (!response.ok) {
      throw new Error(`Friendbot refused ${publicKey}: HTTP ${response.status}`);
    }
  }
}
