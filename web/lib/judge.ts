// What the judge page says, worked out from what the repository holds: the
// published proofs, the recording of the recovery lab, and the deployment
// manifest. No React and no network.
//
// The page claims nothing this file cannot read off one of those. In
// particular it never calls a deployment verified: who built a vault's code
// is a signature's to say, and no browser checks one.
import type { Build, Deployment } from "../../packages/release/src/deployment.ts";
import type { OrderProof, Proofs } from "./proof.ts";
import { scenarioOf, viewOf, type Trace } from "./recovery.ts";

/** The demo video's address. Null until there is one that opens: the page then draws no button for it. */
export const VIDEO: string | null = null;

/** Where the three ways in lead. All of them are pages of this site. */
export const PATHS = {
  /** The demo shop, opened on XLM: no trustline and no swap. The link only chooses the currency. */
  xlm: "/shop/?currency=XLM",
  /** The demo shop as anyone gets it: USDC. */
  usdc: "/shop/",
  lab: "/recovery/",
  proofs: "/proof/",
  docs: "/docs/",
  /** The guide's playground: seven steps from an invoice to a fulfilled order, and a replay of their run. */
  playground: "/docs/#playground",
  dashboard: "/dashboard/",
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

/** The published proofs the page points at, by what they are and not by their ids. */
export function featured(proofs: Proofs): Featured {
  const onNetwork = proofs.proofs.filter((proof) => proof.basis === "testnet");
  return {
    order: onNetwork.find((proof) => proof.merchant !== null && proof.merchant.entitlements === 1) ?? null,
    ledger: onNetwork.find((proof) => proof.merchant === null) ?? null,
    simulated: proofs.proofs.find((proof) => proof.basis === "fixture") ?? null,
  };
}

/** The proof "Verify an order" opens: what was read from a network before what was simulated. */
export const firstProof = (found: Featured): OrderProof | null => found.order ?? found.ledger ?? found.simulated;

/**
 * Where the project stands on releases, as the manifest says.
 * - `none`: no build listed was made and attested by a workflow.
 * - `recorded`: the build new vaults are made from is a release. The page
 *   then names it and says how to check it. It still does not call it
 *   verified.
 */
export interface ReleaseState {
  state: "none" | "recorded";
  repository: string;
  network: string;
  /** The build a new vault is created from. */
  current: { sha256: string; kind: Build["kind"]; tag: string | null };
  releases: number;
  /** Every contract the manifest lists, with what it runs. */
  contracts: { id: string; role: string; build: string; kind: Build["kind"] }[];
}

export function releaseOf(deployment: Deployment): ReleaseState {
  const buildOf = (sha256: string) => deployment.builds.find((build) => build.sha256 === sha256) as Build;
  const current = buildOf(deployment.current);
  return {
    state: current.kind === "release" ? "recorded" : "none",
    repository: deployment.repository,
    network: deployment.network.name,
    current: { sha256: current.sha256, kind: current.kind, tag: current.kind === "release" ? current.tag : null },
    releases: deployment.builds.filter((build) => build.kind === "release").length,
    contracts: deployment.contracts.map((contract) => ({ id: contract.id, role: contract.role, build: contract.build, kind: buildOf(contract.build).kind })),
  };
}

/** What the recorded outage came to, read from its last step. */
export function recoveryFacts(trace: Trace) {
  const outage = scenarioOf(trace, "outage");
  const end = viewOf(trace, { scenario: "outage", at: outage.steps.length - 1, playing: false });
  const story = viewOf(trace, { scenario: "outage", at: outage.recovered, playing: false });
  return {
    /** Tries of the sender's that did not get through before one did. */
    failed: story.counts.failed,
    restarts: outage.steps.filter((step) => step.kind === "restart").length,
    /** Requests at the receiver's door by the end, repeats included. */
    requests: end.counts.requests,
    repeats: end.counts.repeat,
    received: end.counts.received,
    rights: end.counts.rights,
    scenarios: trace.scenarios.length,
  };
}

/** The pages on GitHub the evidence points at. All are made from the manifest's repository name. */
export function linksOf(repository: string) {
  const repo = `https://github.com/${repository}`;
  return {
    repo,
    ci: `${repo}/actions/workflows/ci.yml`,
    ciFile: `${repo}/blob/main/.github/workflows/ci.yml`,
    releaseFile: `${repo}/blob/main/.github/workflows/release.yml`,
    releaseGuide: `${repo}/blob/main/deploy/RELEASE.md`,
    manifest: `${repo}/blob/main/deployments/testnet.json`,
    releases: `${repo}/releases`,
    limits: `${repo}#known-limits`,
  };
}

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
 *   gh run view <id> --log | grep -E "ℹ tests|test result"
 */
export const CI_RUN = {
  id: "50658016343",
  commit: "29c7ec450dee8fc49e89e931561fa6332e5d9ed0",
  conclusion: "success",
  at: "2026-12-20T17:39:46Z",
  /** What that run's two jobs did, read from its log. */
  tests: { node: 233, contract: 35 },
} as const;

export const ciRunUrl = (repository: string) => `https://github.com/${repository}/actions/runs/${CI_RUN.id}`;

/** A first look without a wallet, a network or a key. Every command is a script of this repository. */
export function quickStart(repository: string): string[] {
  return [
    `git clone https://github.com/${repository}.git`,
    "cd waybill && npm install",
    "npm run demo:recovery",
    "npm run demo:integration",
    "npm test",
    "npm run verify:deployment -- --fixture packages/release/test/fixture.json",
  ];
}
