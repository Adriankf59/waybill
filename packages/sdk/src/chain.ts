import {
  Account,
  type Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  rpc,
  type Transaction,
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
 * Whoever signs a transaction: a key held by this process, or a wallet that
 * asks its user first.
 */
export interface Signer {
  publicKey(): string;
  /** Returns the signed transaction. Rejects if the user declines. */
  signTransaction(tx: Transaction, networkPassphrase: string): Promise<Transaction>;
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

function asError(message: string): Error {
  const code = contractErrorCode(message);
  // Host errors carry a long diagnostic dump; the first line says what failed.
  const firstLine = message.split("\n")[0] ?? message;
  return code === null ? new Error(firstLine) : new ContractError(code, firstLine);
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
    const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(0)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw asError(sim.error);
    if (sim.result === undefined) throw new Error(`${method} returned nothing`);
    return sim.result.retval;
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

  /** Simulates, signs and sends one contract operation, then waits for the result. */
  async submit(source: Source, operation: xdr.Operation): Promise<Receipt> {
    const signer = asSigner(source);
    const tx = await this.build(signer, [operation]);
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw asError(sim.error);
    return this.send(await signer.signTransaction(rpc.assembleTransaction(tx, sim).build(), this.networkPassphrase));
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
  private async build(signer: Signer, operations: xdr.Operation[]): Promise<Transaction> {
    const [account, now] = await Promise.all([this.server.getAccount(signer.publicKey()), this.now()]);
    // The expiry is counted from the ledger's clock. A local clock that runs
    // behind would otherwise produce transactions that are already too late.
    const builder = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
      timebounds: { minTime: 0, maxTime: now + VALID_FOR_SECONDS },
    });
    for (const operation of operations) builder.addOperation(operation);
    return builder.build();
  }

  /** Sends a signed transaction and waits until it is in a ledger. */
  private async send(prepared: Transaction): Promise<Receipt> {
    let sent = await this.server.sendTransaction(prepared);
    for (let i = 0; sent.status === "TRY_AGAIN_LATER" && i < 10; i++) {
      await sleep(2000);
      sent = await this.server.sendTransaction(prepared);
    }
    if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
      const detail = sent.errorResult?.toXDR("base64") ?? "";
      throw new Error(`Transaction was not accepted: ${sent.status} ${detail}`.trim());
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
