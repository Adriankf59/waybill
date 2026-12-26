// What the judge page says, worked out from what the repository holds: the
// published proofs, the recording of the recovery lab, the deployment
// manifest, and one CI run's log. No React and no network.
//
// The page claims nothing this file cannot read off one of those. In
// particular it never calls a deployment verified: who built a vault's code
// is a signature's to say, and no browser checks one.
import type { Build, Deployment } from "../../packages/release/src/deployment.ts";
import type { OrderProof, Proofs } from "./proof.ts";
import { scenarioOf, viewOf, type Trace } from "./recovery.ts";

/** The demo video's address: 88 seconds, on YouTube. Were it null, the page would draw no button for it. */
export const VIDEO: string | null = "https://youtu.be/Z-Z2cpdCcTo";

/**
 * The source. The deployment manifest names the same repository (a test holds
 * the two together), but the page's first link must not hang on that file.
 */
export const REPOSITORY = "Adriankf59/waybill";
/** The hackathon the project was built for. */
export const HACKATHON = "https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail";
/** The one command that starts the demo, as the README's "How to run" gives it. */
export const DEMO = "npm run demo";
/** Lists a vault's paid orders from the ledger, with no server of Waybill's. It has to be told which vault. */
const RECOVER = "npm run recover -- --vault";

/** Where the page's links on this site lead. */
export const PATHS = {
  /** The demo shop on XLM, set to take its server offline before the payment. Nothing is ordered until a button is pressed. */
  outage: "/shop/?currency=XLM&run=outage",
  lab: "/recovery/",
  proofs: "/proof/",
  docs: "/docs/",
} as const;

export const proofPath = (proof: OrderProof) => `${PATHS.proofs}?id=${proof.id}`;

export interface Featured {
  /** A shipped order of the shop's on a network, with the merchant's record: the fullest proof there can be. */
  order: OrderProof | null;
  /** An invoice on a network with no shop order behind it. */
  ledger: OrderProof | null;
  /** A simulated example. */
  simulated: OrderProof | null;
}

/** What a proof is, as the pages name it: a shop's order, a payment on the ledger alone, or a simulation. */
export type ProofKind = "order" | "ledger" | "fixture";
export const kindOf = (proof: OrderProof): ProofKind => (proof.basis === "fixture" ? "fixture" : proof.merchant === null ? "ledger" : "order");

/** The network the site reads, and the vaults the deployment manifest names with their roles. */
export interface Site {
  network: string;
  contracts: readonly { id: string; role: string }[];
}

/**
 * The published proofs the page points at, by what they are and not by their
 * ids. A proof on another network than the one the site reads is never one
 * of them: its ledger side cannot be read here. Of several that qualify, the
 * one on the vault the manifest names as the demo shop comes first, then one
 * on another vault it lists, then the rest; among those the newest payment,
 * which the RPC is likeliest still to serve (for a payment alone, which
 * carries no time, the later invoice of the same vault); and last the id, so
 * that the same list always gives the same answer.
 */
export function featured(proofs: Proofs, site?: Site): Featured {
  const rank = (proof: OrderProof) => {
    const role = site?.contracts.find((contract) => contract.id === proof.vault)?.role;
    return role === "demo-shop" ? 0 : role === undefined ? 2 : 1;
  };
  const paid = (proof: OrderProof) => Date.parse(proof.merchant?.event?.paidAt ?? "") || 0;
  const later = (a: OrderProof, b: OrderProof) => (a.vault !== b.vault ? 0 : BigInt(b.invoice) > BigInt(a.invoice) ? 1 : BigInt(b.invoice) < BigInt(a.invoice) ? -1 : 0);
  const best = (candidates: OrderProof[]) =>
    [...candidates].sort((a, b) => rank(a) - rank(b) || paid(b) - paid(a) || later(a, b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0] ?? null;
  const onNetwork = proofs.proofs.filter((proof) => proof.basis === "testnet" && (site === undefined || proof.network === site.network));
  return {
    order: best(onNetwork.filter((proof) => proof.merchant !== null && proof.merchant.entitlements === 1)),
    ledger: best(onNetwork.filter((proof) => proof.merchant === null)),
    simulated: best(proofs.proofs.filter((proof) => proof.basis === "fixture")),
  };
}

/** The proof the second way in opens: a shipped order before a payment alone, and both before what was simulated. */
export const firstProof = (found: Featured): OrderProof | null => found.order ?? found.ledger ?? found.simulated;

/** The keys of what the way in to a proof and the checked proof are called. */
export interface Words {
  /** The way in's name, and what there is to see behind it. */
  path: string;
  see: string;
  /** Its one label: where what it shows is read from. Null: there is nothing to read. */
  tag: string | null;
  /** The heading of the checked proof. */
  title: string;
  /** The known limit about published proofs, which says the same as the way in above it. Null: the page has no proof to name, and says why (`noProofLine`). */
  limit: string | null;
}

/**
 * What the way in to a proof and the checked proof are called, by what the
 * proof is. "Verify an order" and "Completed order proof" only for a shipped
 * order of the shop's, read from a network; a payment on the ledger alone is
 * called a payment, a simulation a simulation, and with no proof to open the
 * way in is the list of published proofs. The limit at the foot of the page
 * is chosen by the same proof, so the top and the bottom cannot disagree.
 */
export const WORDS: Record<ProofKind | "none", Words> = {
  order: { path: "judge.path.proof", see: "judge.path.proof.see", tag: "judge.path.proof.tag", title: "judge.live.title", limit: "judge.limits.3.order" },
  ledger: { path: "judge.path.payment", see: "judge.path.payment.see", tag: "judge.path.proof.tag", title: "judge.live.title.payment", limit: "judge.limits.3.ledger" },
  fixture: { path: "judge.path.simulated", see: "judge.limits.3.fixture", tag: "proof.src.fixture", title: "judge.live.title.simulated", limit: "judge.limits.3.fixture" },
  none: { path: "proof.index", see: "proof.index.lede", tag: null, title: "judge.live.none", limit: null },
};

export const wordsOf = (proof: OrderProof | null): Words => WORDS[proof === null ? "none" : kindOf(proof)];

/** Whether the published list could be read, how many proofs it holds, and how many of those are simulations. */
export interface Published {
  ok: boolean;
  count: number;
  fixtures: number;
}

/** What the page says where the checked proof would be, when there is none to check. */
export const noProofLine = (published: { ok: boolean; count: number }) => (!published.ok ? "proof.broken" : published.count === 0 ? "judge.live.none" : "judge.live.elsewhere");

/**
 * A simulation shown because every proof read from a network is of another
 * network than the one the site reads. "Nothing read from a network is
 * published" would then be untrue, so the page says what is the case.
 */
const simulationFor = (proof: OrderProof | null, published: Published) => proof !== null && kindOf(proof) === "fixture" && published.count > published.fixtures;

/** The third known limit, about what is published: from the proof the page opens, or with none, why there is none. */
export const limitOf = (proof: OrderProof | null, published: Published): string =>
  simulationFor(proof, published) ? "judge.limits.3.elsewhere" : (wordsOf(proof).limit ?? noProofLine(published));

/** What the way in to a proof says there is to see: the proof's own words, with the same exception as `limitOf`. */
export const seeOf = (proof: OrderProof | null, published: Published): string => (simulationFor(proof, published) ? "judge.limits.3.elsewhere" : wordsOf(proof).see);

/**
 * About how long each of the page's three ways in takes, in seconds, timed on
 * 24 Dec 2026 and rounded up:
 * - `outage`: two runs on testnet took 45 and 56, from the press to the file.
 * - `proof`: a browser had read and checked it 5 to 13 after opening it.
 * - `lab`: its two presses play for 7.5 in all; the rest is reading.
 * The first line of the page promises three minutes. A test holds the sum
 * below that, so that there is time left for the rest of the page.
 */
export const SECONDS = { outage: 60, proof: 15, lab: 45 } as const;

/**
 * Where the project stands on releases, as the manifest says.
 * - `none`: no build listed was made and attested by a workflow.
 * - `recorded`: the build new vaults are made from is a release. The page
 *   then names it and says how to check it. It still does not call it
 *   verified.
 */
export interface ReleaseState {
  state: "none" | "recorded";
  /** The build a new vault is created from. When it is a release: its tag, and its page on GitHub. */
  current: { sha256: string; tag: string | null; page: string | null };
  /** Every contract the manifest lists, with what it runs. */
  contracts: ListedVault[];
}

export interface ListedVault {
  id: string;
  role: string;
  build: string;
  kind: Build["kind"];
}

export function releaseOf(deployment: Deployment): ReleaseState {
  const buildOf = (sha256: string) => deployment.builds.find((build) => build.sha256 === sha256) as Build;
  const current = buildOf(deployment.current);
  return {
    state: current.kind === "release" ? "recorded" : "none",
    current: { sha256: current.sha256, tag: current.kind === "release" ? current.tag : null, page: current.kind === "release" ? current.release : null },
    contracts: deployment.contracts.map((contract) => ({ id: contract.id, role: contract.role, build: contract.build, kind: buildOf(contract.build).kind })),
  };
}

/** The vault the page speaks of, which the live demo shop runs on, and the ones it folds away: every other in the manifest. */
export function vaultsOf(release: ReleaseState): { shop: ListedVault | null; others: ListedVault[] } {
  const shop = release.contracts.find((contract) => contract.role === "demo-shop") ?? null;
  return { shop, others: release.contracts.filter((contract) => contract !== shop) };
}

/**
 * What `npm run verify:deployment -- --strict` ended with, the last time it
 * ended VERIFIED: when, and which contracts it found on a released build.
 * A record of that run, like `CI_RUN`, and not a check this page makes: no
 * browser checks the signature of an attestation. Null until the command
 * has ended that way.
 *
 * Bring it up to date from the command's own output (`--strict --json`)
 * after the manifest changes. Until then `checkOf` leaves it out.
 */
export interface DeploymentCheck {
  /** When the command was run. */
  at: string;
  /** The contracts it reported as running a released, attested build. */
  contracts: string[];
}

export const DEPLOYMENT_CHECK: DeploymentCheck | null = {
  at: "2026-12-23T20:06:52Z",
  contracts: ["CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5"],
};

/**
 * The record of the last check, but only while it is of the manifest as it
 * stands: new vaults are made from a release, and the contracts on released
 * builds are exactly the ones the command reported. After any other change
 * to the manifest the record says nothing, and the page goes back to naming
 * the release and the command.
 */
export function checkOf(release: ReleaseState, record: DeploymentCheck | null): DeploymentCheck | null {
  if (record === null || release.state !== "recorded") return null;
  const released = release.contracts.filter((contract) => contract.kind === "release").map((contract) => contract.id).sort();
  const reported = [...record.contracts].sort();
  if (released.length === 0 || released.length !== reported.length || released.some((id, at) => id !== reported[at])) return null;
  return record;
}

/** What the recorded outage came to, read from its last step. */
export function recoveryFacts(trace: Trace) {
  const outage = scenarioOf(trace, "outage");
  const end = viewOf(trace, { scenario: "outage", at: outage.steps.length - 1, playing: false });
  const story = viewOf(trace, { scenario: "outage", at: outage.recovered, playing: false });
  return {
    /** Tries of the sender's that did not get through before one did. */
    failed: story.counts.failed,
    /** Times the shop and the sender were stopped and started again, both at once. */
    restarts: outage.steps.filter((step) => step.kind === "restart").length,
    /** The same request, arriving again after it was taken. */
    repeats: end.counts.repeat,
    rights: end.counts.rights,
  };
}

/**
 * The four questions the organisers score by, in their order. The page
 * answers each with one sentence of fact and one place to check it: a command
 * of this repository, or a page of this site. A command that ends in `…` is
 * written out whole in the quick start.
 */
export const QUESTIONS: readonly { key: "working" | "innovation" | "market" | "code"; check: { command: string } | { href: string } }[] = [
  { key: "working", check: { command: DEMO } },
  { key: "innovation", check: { command: `${RECOVER} …` } },
  { key: "market", check: { href: PATHS.docs } },
  { key: "code", check: { command: "npm run verify:evidence" } },
];

/**
 * The three keys around a vault, with the contract's functions that ask for
 * each one's signature. A test reads the same out of the contract's source,
 * so no call can be missing here and none can be made up.
 */
export const KEYS: readonly { key: "owner" | "checkout" | "reconciler"; calls: readonly string[] }[] = [
  { key: "owner", calls: ["create_invoice", "cancel", "refund", "withdraw_unallocated", "set_payout", "set_reconciler", "set_invoicer"] },
  { key: "checkout", calls: ["issue_invoice"] },
  { key: "reconciler", calls: ["settle"] },
];

/**
 * One run of the CI workflow, as GitHub showed it when this was written. It
 * is a record of that commit, not a live status: the page says so and links
 * to the runs themselves.
 *
 * It is always behind the page that shows it, because a commit cannot hold
 * the run of itself. Bring it up to date after the last change to the code
 * has passed, from what GitHub says and not from a local run:
 *
 *   gh run list --workflow CI --limit 1 --json databaseId,headSha,conclusion,createdAt
 *   gh run view <id> --log | grep -E "ℹ (tests|pass|fail|duration_ms)|test result"
 */
export const CI_RUN = {
  id: "51960876275",
  commit: "536b57292a67ad20dc8bd8d97e418aa131b274fc",
  conclusion: "success",
  at: "2026-12-26T14:25:13Z",
  /** What that run's two jobs did, read from its log: "ℹ tests 834 / ℹ pass 834 / ℹ fail 0" and "test result: ok. 35 passed; 0 failed". */
  tests: { node: 834, contract: 35 },
  /** How long its Node tests took, from the same log: "ℹ duration_ms 54408.556151". */
  seconds: 54,
} as const;

const ON_GITHUB = `https://github.com/${REPOSITORY}`;
/** The pages on GitHub the page points at. All are made from the repository's name. */
export const LINKS = {
  repo: ON_GITHUB,
  ci: `${ON_GITHUB}/actions/workflows/ci.yml`,
  ciRun: `${ON_GITHUB}/actions/runs/${CI_RUN.id}`,
  limits: `${ON_GITHUB}/blob/main/docs/limits.md`,
} as const;

/** The commit a build of the site was made from. `changed`: the tree also held changes that no commit had yet. */
export interface BuiltFrom {
  commit: string;
  changed: boolean;
}

/** What `next.config.ts` found out about that and wrote into the page, or null when there was nobody to ask. */
export function builtFrom(said: string | undefined): BuiltFrom | null {
  const [, commit, changed] = /^([0-9a-f]{7,40})(\+?)$/.exec(said ?? "") ?? [];
  return commit === undefined ? null : { commit, changed: changed === "+" };
}

/** Commands to run together. The note above them is a comment on a line of its own, so that none can be taken for a command. */
export interface Commands {
  note: string | null;
  lines: string[];
}

/**
 * From nothing to the demo and the tests, with no key and no wallet. Every
 * command is a script of this repository and runs as it stands here: `vault`
 * is the live demo shop's, for the one that asks for a vault.
 */
export const quickStart = (vault: string | null): Commands[] => [
  { note: null, lines: [`git clone ${LINKS.repo}.git`, "cd waybill", "npm install"] },
  { note: "judge.run.demo", lines: [DEMO] },
  ...(vault === null ? [] : [{ note: "judge.run.recover", lines: [`${RECOVER} ${vault}`] }]),
  { note: "judge.run.test", lines: ["npm test"] },
];
