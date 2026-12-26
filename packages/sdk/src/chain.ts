import {
  Account,
  Address,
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

/**
 * How long one question to the RPC may take. Without a limit of its own a
 * connection that went silent holds whoever asked for five minutes, and a
 * settlement asks several, in the one queue that all vaults share.
 */
const RPC_TIMEOUT_MS = 20_000;
/** How long a transaction stays valid, counted from the last ledger close. */
const VALID_FOR_SECONDS = 300;
const POLL_INTERVAL_MS = 1000;
const POLL_ATTEMPTS = 60;
/** Friendbot answers once its transaction is in a ledger, about five seconds later. */
const FAUCET_TIMEOUT_MS = 30_000;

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
  /**
   * The most this signer pays the network for one contract call, in stroops.
   * The contracts a call reaches decide what it costs. No limit when left out.
   */
  readonly maxFee?: bigint;
  /**
   * What this signer offers for a place in a ledger, in stroops for each
   * operation. The network takes the lowest offer it let in, so with room for
   * all that is 100 stroops whatever was offered; without room the lowest
   * offers are left out. `BASE_FEE`, the least there is, when left out.
   */
  readonly bid?: string;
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

/** `source`, for a caller that pays at most `maxFee` stroops for one contract call, and offers `bid` of them for its place in a ledger. */
export function payingAtMost(source: Source, maxFee: bigint, bid = BASE_FEE): Signer {
  const signer = asSigner(source);
  return { publicKey: () => signer.publicKey(), signTransaction: (tx, networkPassphrase) => signer.signTransaction(tx, networkPassphrase), maxFee, bid };
}

/**
 * A contract call that was refused before anyone was asked to sign it: the
 * node could not simulate it to its end, or it asked for more than itself.
 */
export class CallRefused extends Error {
  constructor(
    detail: string,
    /** The error code of the contract that refused, or null when none gave one: a trap, a budget used up, a signature missing. */
    readonly code: number | null = null,
    /**
     * Newest ledger of the node that gave the answer. Behind one address
     * there can be several, and one that is behind refuses by what it knows.
     */
    readonly ledger?: number,
  ) {
    super(detail);
    this.name = "CallRefused";
  }
}

/** A contract refused the call with one of its own error codes. */
export class ContractError extends CallRefused {
  constructor(
    override readonly code: number,
    detail: string,
    ledger?: number,
  ) {
    super(`Contract error #${code}: ${detail}`, code, ledger);
    this.name = "ContractError";
  }
}

const inXlm = (stroops: bigint) => Number((Number(stroops) / 1e7).toPrecision(4));

/** The network asks more for a call than its signer pays (`Signer.maxFee`). Nothing was signed or sent. */
export class FeeTooHigh extends Error {
  constructor(
    /** What the network asks, in stroops. */
    readonly fee: bigint,
    readonly maxFee: bigint,
  ) {
    super(`The network asks ${inXlm(fee)} XLM in fees for this, and at most ${inXlm(maxFee)} XLM is paid, so nothing was signed or sent`);
    this.name = "FeeTooHigh";
  }
}

/** A transaction that got into a ledger and failed there. It changed nothing, and the network was paid for it all the same. */
export class FailedInLedger extends Error {
  constructor(
    readonly hash: string,
    readonly ledger: number,
  ) {
    super(`Transaction ${hash} failed in ledger ${ledger}`);
    this.name = "FailedInLedger";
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

function asError({ error: message, latestLedger }: rpc.Api.SimulateTransactionErrorResponse): CallRefused {
  const code = contractErrorCode(message);
  // Host errors carry a long diagnostic dump; the first line says what failed.
  const firstLine = message.split("\n")[0] ?? message;
  return code === null ? new CallRefused(firstLine, null, latestLedger) : new ContractError(code, firstLine, latestLedger);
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

/** What `operation` has a contract do, as an authorization names it. Null when it calls none: code uploaded, a lifetime extended. */
function callOf({ body }: xdr.Operation): xdr.SorobanAuthorizedFunction | null {
  if (body.type !== "invokeHostFunction") return null;
  const { hostFunction } = body.value;
  const named = xdr.SorobanAuthorizedFunction;
  switch (hostFunction.type) {
    case "hostFunctionTypeInvokeContract":
      return named.sorobanAuthorizedFunctionTypeContractFn(hostFunction.value);
    case "hostFunctionTypeCreateContract":
      return named.sorobanAuthorizedFunctionTypeCreateContractHostFn(hostFunction.value);
    case "hostFunctionTypeCreateContractV2":
      return named.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(hostFunction.value);
    case "hostFunctionTypeUploadContractWasm":
      return null;
  }
}

/**
 * `operation` with the signer's leave for the one call it makes, and for
 * nothing the contract goes on to call. A simulation that is given no entry
 * writes down whatever is asked for on the way, a transfer out of the
 * signer's own account included, and the signature on the transaction then
 * covers that too. Given this one, the RPC and the ledger refuse the rest.
 */
function allowingOneCall(operation: xdr.Operation): xdr.Operation {
  const { sourceAccount, body } = operation;
  const call = callOf(operation);
  if (call === null || body.type !== "invokeHostFunction" || body.value.auth.length > 0) return operation;
  const own = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: call, subInvocations: [] }),
  });
  const { hostFunction } = body.value;
  return new xdr.Operation({ sourceAccount, body: xdr.OperationBody.invokeHostFunction(new xdr.InvokeHostFunctionOp({ hostFunction, auth: [own] })) });
}

/** The entries that a signature on `tx` covers. */
const authOf = (tx: Transaction): xdr.SorobanAuthorizationEntry[] =>
  tx.operations.flatMap((operation) => (operation.type === "invokeHostFunction" ? (operation.auth ?? []) : []));

function nameOf(call: xdr.SorobanAuthorizedFunction | null): string {
  if (call === null) return "this transaction";
  if (call.type !== "sorobanAuthorizedFunctionTypeContractFn") return "the deployment of a contract";
  const { contractAddress, functionName } = call.value;
  return `${String(functionName)} on ${Address.fromScAddress(contractAddress).toString()}`;
}

/** So many of the calls that were asked for on the way are named. A contract can ask for hundreds. */
const NAMED_AT_MOST = 3;

/**
 * What `entries` hold besides leave for `call` in the name of the account that
 * signs the transaction, in words. Null when there is nothing else in them.
 */
function beyond(call: xdr.SorobanAuthorizedFunction | null, entries: xdr.SorobanAuthorizationEntry[]): string | null {
  const own = call?.toXDR("base64");
  for (const { credentials, rootInvocation } of entries) {
    const others = [...(rootInvocation.function.toXDR("base64") === own ? [] : [rootInvocation]), ...rootInvocation.subInvocations];
    if (others.length > 0) {
      const names = others.slice(0, NAMED_AT_MOST).map((other) => nameOf(other.function));
      const more = others.length > names.length ? ` and ${others.length - names.length} more` : "";
      return `${nameOf(call)} also asks for ${names.join(", ")}${more} in the signer's name`;
    }
    if (credentials.type !== "sorobanCredentialsSourceAccount") {
      const { address } = "address" in credentials.value ? credentials.value : credentials.value.addressCredentials;
      return `${nameOf(call)} asks for the signature of ${Address.fromScAddress(address).toString()}, which is not the account that signs this`;
    }
  }
  return null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A network to read from and submit to. */
export class Chain {
  readonly server: rpc.Server;

  constructor(
    readonly rpcUrl: string = TESTNET_RPC_URL,
    readonly networkPassphrase: string = Networks.TESTNET,
  ) {
    this.server = new rpc.Server(rpcUrl, { timeout: RPC_TIMEOUT_MS });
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
   * The signature is for this one call. A vault, and the token an invoice is
   * billed in, can be anybody's: when a contract asks for more in the
   * signer's name, or for a signature that is not the signer's, that is a
   * `CallRefused` which says what it asked for, and nobody is asked to sign.
   *
   * A fee above the signer's `maxFee` is a `FeeTooHigh`. One too large for the
   * transaction's own fee field goes into a fee bump from the same account.
   * Not on the public network: a fee past 429 XLM in real money is not
   * something to pay because a button was pressed.
   */
  async submit(source: Source, operation: xdr.Operation, entries: xdr.LedgerKey[] = []): Promise<Receipt> {
    const signer = asSigner(source);
    const bid = signer.bid ?? BASE_FEE;
    const tx = await this.build(signer, [allowingOneCall(operation)], entries);
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw await this.whyRefused(sim, signer, operation, entries);
    const quoted = BigInt(tx.fee) + BigInt(sim.minResourceFee);
    const fits = quoted <= MAX_PLAIN_FEE;
    if (!fits && this.networkPassphrase === Networks.PUBLIC) {
      throw new Error(`The network asks about ${quoted / 10_000_000n} XLM in fees for this, so nothing was signed or sent`);
    }
    const ready = fits ? rpc.assembleTransaction(tx, sim).build() : assemblePastFeeField(tx, sim);
    // The fee that would be signed for, not the one the node names beside it. A fee bump pays for one operation more.
    const fee = fits ? BigInt(ready.fee) : sim.transactionData.build().resourceFee + 2n * BigInt(bid);
    if (signer.maxFee !== undefined && fee > signer.maxFee) throw new FeeTooHigh(fee, signer.maxFee);
    // What the node says is asked for, and what the signature would cover.
    const more = beyond(callOf(operation), [...(sim.result?.auth ?? []), ...authOf(ready)]);
    if (more !== null) throw new CallRefused(`${more}. Nothing was signed or sent`, null, sim.latestLedger);
    const signed = await signer.signTransaction(ready, this.networkPassphrase);
    if (fits) return this.send(signed);
    const bump = TransactionBuilder.buildFeeBumpTransaction(signer.publicKey(), bid, signed, this.networkPassphrase);
    return this.send(await signer.signTransaction(bump, this.networkPassphrase));
  }

  /**
   * Why a node refused a call. Of a signature that is missing it says that and
   * no more. Asked once more, with no entry to hold the call to, it writes
   * down what the call asks for, and then there is something to tell.
   */
  private async whyRefused(
    sim: rpc.Api.SimulateTransactionErrorResponse,
    signer: Signer,
    operation: xdr.Operation,
    entries: xdr.LedgerKey[],
  ): Promise<CallRefused> {
    const refused = asError(sim);
    if (!/Error\(Auth, /.test(refused.message)) return refused;
    const open = await this.server.simulateTransaction(this.draft(new Account(signer.publicKey(), "0"), 0, [operation], entries)).catch(() => null);
    const more = open === null || rpc.Api.isSimulationError(open) ? null : beyond(callOf(operation), open.result?.auth ?? []);
    return more === null ? refused : new CallRefused(`${more}. Nothing was signed or sent`, null, refused.ledger);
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

  /**
   * Whether the key that an account's address is made of can still approve a
   * contract call for the account by itself. Its owner can take that away,
   * after the key has leaked say: by giving it no weight, or by asking for
   * more than it has. False only when the ledger says so of the account.
   */
  async signsAlone(account: string): Promise<boolean> {
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(account).xdrAccountId() }));
    const { entries } = await this.server.getLedgerEntries(key);
    const data = entries[0]?.val;
    if (data?.type !== "account") return true;
    // The key's own weight, and what a contract call takes: low, medium and high follow it.
    const [weight = 0, , medium = 0] = data.account.thresholds.value;
    return weight > 0 && weight >= medium;
  }

  /** A transaction from `signer` carrying `operations`, valid for a few minutes. */
  private async build(signer: Signer, operations: xdr.Operation[], entries: xdr.LedgerKey[] = []): Promise<Transaction> {
    const [account, now] = await Promise.all([this.server.getAccount(signer.publicKey()), this.now()]);
    // The expiry is counted from the ledger's clock. A local clock that runs
    // behind would otherwise produce transactions that are already too late.
    return this.draft(account, now + VALID_FOR_SECONDS, operations, entries, signer.bid);
  }

  private draft(account: Account, maxTime: number, operations: xdr.Operation[], entries: xdr.LedgerKey[], bid = BASE_FEE): Transaction {
    const builder = new TransactionBuilder(account, {
      fee: bid,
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
        throw new FailedInLedger(sent.hash, result.ledger);
      }
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error(`Transaction ${sent.hash} did not show up in time`);
  }

  /**
   * Creates and funds an account from the testnet faucet, or fills one up
   * again. Everybody shares that faucet, and at times it is too busy or does
   * not answer. It is then asked again, `tries` times in all, after a wait
   * that starts at `pauseMs` and doubles.
   */
  async fund(publicKey: string, { tries = 4, pauseMs = 2000 }: { tries?: number; pauseMs?: number } = {}): Promise<void> {
    for (let n = 1; ; n++) {
      let failure: Error;
      let passing = true;
      try {
        const response = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`, { signal: AbortSignal.timeout(FAUCET_TIMEOUT_MS) });
        if (response.ok) return;
        // The account is there and full. So it is also after a first answer that got lost.
        if (response.status === 400 && /already funded|already_exists/.test(await response.text())) return;
        failure = new Error(`Friendbot refused ${publicKey}: HTTP ${response.status}`);
        passing = response.status === 429 || response.status >= 500;
      } catch (error) {
        failure = new Error(`Friendbot did not answer ${publicKey}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      if (!passing || n >= tries) throw failure;
      await sleep(pauseMs * 2 ** (n - 1));
    }
  }
}
