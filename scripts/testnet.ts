/**
 * Stellar testnet as a stranger's machine meets it: a faucet that is busy, an
 * RPC that answers late or not at all. The demo asks again where that can do
 * no harm, and every step has an end with its name on it.
 */
import { type rpc, type xdr } from "@stellar/stellar-sdk";

import { errorText } from "../packages/reconciler/src/errors.ts";
import { Chain, type Receipt, type Source } from "../packages/sdk/src/index.ts";

const EXPLORER = "https://stellar.expert/explorer/testnet";
export const txLink = (hash: string) => `${EXPLORER}/tx/${hash}`;
export const contractLink = (id: string) => `${EXPLORER}/contract/${id}`;
/** A line of the SDK's log that ends with a transaction, with that as a link below it. */
export const withLink = (line: string) => line.replace(/: ([0-9a-f]{64})$/, (_end, hash: string) => `\n    ${txLink(hash)}`);

/** One request to the RPC gets this long. */
const REQUEST_TIMEOUT_MS = 20_000;
/** Friendbot answers once its transaction is in a ledger, which takes a few seconds on a good day. This is for all the times it is asked about one account. */
const FAUCET_TIMEOUT_S = 180;

export type Say = (line: string) => void;
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * `job`, or an error with the step's name when it fails or is not done in
 * time. What it is doing by then goes on, and nobody waits for it: `over`
 * tells it so, for it to begin nothing more.
 */
export async function within<T>(step: string, seconds: number, job: (over: AbortSignal) => Promise<T>): Promise<T> {
  const limit = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      limit.abort();
      reject(new Error(`not done after ${seconds} s`));
    }, seconds * 1000);
  });
  try {
    return await Promise.race([job(limit.signal), late]);
  } catch (error) {
    throw new Error(`${step}: ${errorText(error)}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A step that may be done again without harm: tried anew when it has failed, a
 * little later each time. One that hangs is not started a second time beside
 * itself, because the two could undo each other's work. So the limit is for
 * all the tries together. `over` ends them early: no other is begun then.
 */
export async function persist<T>(
  step: string,
  job: () => Promise<T>,
  { seconds = 270, tries = 3, pauseMs = 3000, say = () => undefined, over }: { seconds?: number; tries?: number; pauseMs?: number; say?: Say; over?: AbortSignal } = {},
): Promise<T> {
  return within(step, seconds, async (late) => {
    const givenUp = () => late.aborted || over?.aborted === true;
    for (let n = 1; ; n++) {
      if (givenUp()) throw new Error("given up");
      try {
        return await job();
      } catch (error) {
        if (n === tries || givenUp()) throw error;
        say(`  (${step}: ${errorText(error)}; trying again)`);
        await sleep(pauseMs * n);
      }
    }
  });
}

/** Whether a request is worth sending again: nobody answered, or whoever did was overloaded. */
function passing(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

/**
 * Lets an RPC client send a request again. No call is spoilt by that: most of
 * them only read, and the same signed transaction sent twice is still one.
 *
 * One thing has to be put right for it. When the answer about a transaction
 * was lost and it is in a ledger by the time it is sent again, the RPC turns
 * it away ("try again later"), as if it had never been. So such a one is
 * looked up, and passed on as the duplicate it is.
 */
export function patient(server: rpc.Server, { tries = 5, pauseMs = 1000 } = {}): void {
  const { defaults } = server.httpClient;
  const send = defaults.adapter;
  if (send === undefined) throw new Error("This Stellar SDK sends its requests another way");
  defaults.timeout = REQUEST_TIMEOUT_MS;

  /** Signed transactions that went out and were never heard of. */
  const unheard = new Set<string>();
  const inLedger = async (request: Parameters<typeof send>[0], hash: string): Promise<boolean> => {
    const { data } = await send({ ...request, data: { jsonrpc: "2.0", id: 1, method: "getTransaction", params: { hash } } });
    const status = (data as { result?: { status?: string } }).result?.status;
    return status === "SUCCESS" || status === "FAILED";
  };
  defaults.adapter = async (request) => {
    const { method, params } = (request.data ?? {}) as { method?: string; params?: { transaction?: string } };
    const signed = method === "sendTransaction" ? params?.transaction : undefined;
    for (let n = 1; ; n++) {
      try {
        const response = await send(request);
        const { result } = response.data as { result?: { status: string; hash: string } };
        if (signed !== undefined && unheard.has(signed) && result !== undefined && result.status !== "PENDING") {
          if (await inLedger(request, result.hash)) result.status = "DUPLICATE";
        }
        return response;
      } catch (error) {
        if (signed !== undefined) unheard.add(signed);
        if (n === tries || !passing(error)) throw error;
        await sleep(pauseMs * 2 ** (n - 1));
      }
    }
  };
}

/**
 * What a transaction is turned away with when the node that was asked about
 * its account is a ledger behind. It was not taken, so it can be made anew.
 */
const BEHIND = /txBadSeq|Account not found/;

/** The public testnet, with that patience built in. It reads no setting and no key. */
export class Testnet extends Chain {
  /** What was said of friendbot already. A dozen accounts can wait for it at once, and one line is enough for them all. */
  private readonly said = new Set<string>();

  /** `pauses` is how long it waits before it asks again, and longer each time after. A test has no time for that. */
  constructor(
    private readonly say: Say,
    private readonly pauses = { request: 1000, step: 3000 },
  ) {
    super();
    patient(this.server, { pauseMs: pauses.request });
  }

  /** Whether testnet can be reached from here at all, so that a machine without a network hears of it at once. */
  async reach(): Promise<void> {
    await within(this.rpcUrl, REQUEST_TIMEOUT_MS / 1000, () => this.server.getHealth());
  }

  override submit(source: Source, operation: xdr.Operation, entries?: xdr.LedgerKey[]): Promise<Receipt> {
    return this.unlessBehind(() => super.submit(source, operation, entries));
  }

  override submitClassic(source: Source, operations: xdr.Operation[]): Promise<Receipt> {
    return this.unlessBehind(() => super.submitClassic(source, operations));
  }

  /** A new account from friendbot, there to be used: the RPC shows it. */
  override async fund(publicKey: string): Promise<void> {
    const shown = () =>
      this.server.getAccount(publicKey).then(
        () => true,
        () => false,
      );
    const ask = async () => {
      try {
        await super.fund(publicKey, { tries: 1 }); // `persist` asks again, and says so
      } catch (error) {
        // Its answer can get lost after it made the account. Asked again it refuses, and nothing is wrong.
        if (!(await shown())) throw new Error(errorText(error).replace(` ${publicKey}`, ""));
      }
      for (let looks = 1; !(await shown()); looks++) {
        if (looks === 20) throw new Error("the RPC does not show the account it made");
        await sleep(1000);
      }
    };
    const once = (line: string) => {
      if (!this.said.has(line)) this.say(line);
      this.said.add(line);
    };
    await persist("friendbot, testnet's faucet", ask, { seconds: FAUCET_TIMEOUT_S, tries: 4, pauseMs: this.pauses.step, say: once });
  }

  private async unlessBehind<T>(send: () => Promise<T>): Promise<T> {
    for (let n = 1; ; n++) {
      try {
        return await send();
      } catch (error) {
        if (n === 4 || !BEHIND.test(errorText(error))) throw error;
        await sleep(this.pauses.step);
      }
    }
  }
}
