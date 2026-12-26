// What the landing page shows besides its copy (`site-strings.ts`): the order
// its first screen follows, where its links lead, the rules its illustration
// plays by, and the code sample. No React and no network.
// `app/(site)/page.tsx` adds what comes from the repository's records (`Home`)
// when the site is built.
import { decodeContract, encodeMuxedContract } from "./strkey.ts";

/** Where the site is served, for link previews: those need whole addresses. */
export const SITE_URL = "https://waybill.adrianfirmansyah.com";
/** The source. A test holds it to the repository the deployment manifest names. */
export const REPO = "https://github.com/Adriankf59/waybill";

export const explorerTx = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;

/**
 * The order the page follows from its first screen on: invoice 3 of the live
 * demo shop's vault, placed on testnet on 23 December 2026. The payment, the
 * payout and their amounts are on the ledger. What the shop's server answered
 * and when the file was released are in the shop's own log and nowhere else: a
 * refusal leaves nothing on the ledger. The page says so wherever it shows
 * them, and asks the reader to cause one.
 */
export const ORDER = {
  vault: "CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5",
  invoice: 3,
  payment: { tx: "44bb10d5f27237fe421c6cdc76f51506680d3a4ee52652609184e2b7fef8205a", amount: "10 XLM" },
  payout: { tx: "36b668deaf872d857bd1e1dcb6561a4039a0bd8081952f4b6c169fe5ee649ac3", net: "9.95 XLM", fee: "0.05 XLM" },
  /** What the shop's server answered to the webhook, in order. By its own log. */
  answers: [503, 503, 204],
  /** Seconds from the payment to the file. By the same log. */
  releasedAfter: 34,
} as const;

/** The deposit address that belongs to one order of that vault alone: the vault's id with the invoice number inside. Nothing is asked of a network. */
export const addressOf = (invoice: number) => encodeMuxedContract(decodeContract(ORDER.vault), invoice);
export const ORDER_ADDRESS = addressOf(ORDER.invoice);

/** Where the page's links lead, apart from the site's plain pages. */
export const PLACES = {
  /** The demo shop on XLM (no trustline, no swap), offering to take its server offline before the payment. */
  outage: "/shop/?currency=XLM&run=outage",
  playground: "/docs/#playground",
  contract: `${REPO}/tree/main/contracts/invoice_vault`,
  reconciler: `${REPO}/tree/main/packages/reconciler`,
  limits: `${REPO}/blob/main/docs/limits.md`,
  hackathon: "https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail",
} as const;

/** What the page takes from the repository's records when the site is built. */
export interface Home {
  /** The proof page, opened on a shipped order of the demo shop, or on the published list when it holds none. */
  proof: string;
  /** The demo video's address. Null while there is none: the page then draws no link to it. */
  video: string | null;
}

/**
 * A notice of the illustration, sent until it is taken: at the payment it is
 * about, on its way along the ledger to its next try, at the shop's door,
 * turned away from it, or taken. There is no server, clock or ledger behind
 * it, and what is drawn of it is labelled an illustration.
 */
export interface Notice {
  refused: number;
  at: "payment" | "ledger" | "door" | "away" | "taken";
}
/** The tries there is room to draw. */
export const TRIES = 4;
/** How the illustration ends, and what the page shows of it before anybody plays: refused three times, then taken. */
export const TAKEN: Notice = { refused: TRIES - 1, at: "taken" };

/** What the notice does next, with the shop's server down or not. Once it is taken nothing follows. */
export function nextOf({ refused, at }: Notice, down: boolean): Notice {
  if (at === "taken") return { refused, at };
  if (at === "ledger") return { refused, at: "door" };
  if (at === "door") return down ? { refused: refused + 1, at: "away" } : { refused, at: "taken" };
  return { refused, at: "ledger" };
}

/**
 * The wait before a try, counted in first waits. Each is twice the one before,
 * as the service's are (`packages/reconciler/src/delivery.ts`), up to the last
 * there is room for; it stays that long from there on, as the service's does.
 */
export const waitBefore = (refused: number) => (refused === 0 ? 1 : 2 ** (Math.min(refused, TRIES - 1) - 1));

/**
 * What a shop's backend writes, start to end. `shipOnce` is the shop's own:
 * it ships the event's order, unless an event with that id shipped it before.
 * A test runs these lines as they stand, over the SDK's own address and
 * webhook check, and plays the vault and the ledger itself; the samples to
 * copy a whole file from are in `examples/`. The page puts a comment over each
 * call, in its own language (`dev.call.` in `site-strings.ts`).
 */
export const SAMPLE = `const { invoiceId } = await vault.issueInvoice(checkoutKey, order);
const payTo = depositAddress(vault.id, invoiceId);

const event = verifyWebhook(request.headers["waybill-signature"], body, secret);
if (event) await shipOnce(event);

const { events, checkpoint } = await paidSince(chain, vault.id, lastSeen);
for (const event of events) await shipOnce(event);
lastSeen = checkpoint;`;
