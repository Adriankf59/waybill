"use client";
// The judge page: the problem Waybill is for, on the first screen, and the
// ways to see it work, in the order a judge is asked to take them. It adds
// no feature of its own. Each way in leads to a page that already exists
// (the recovery lab, a published order proof, the demo shop, the guide's
// playground), and what it says about them is read off what the repository
// holds: `lib/judge.ts` works it out from the published proofs, the lab's
// recordings and the deployment manifest.
//
// The first screen is a still from the recovery lab's opening: the vault has
// paid the merchant and the file is still locked. Its figures and its label
// come from the recording the lab opens with, so the page and the lab say the
// same thing about the same replay.
//
// The page is drawn at build time and reads no address. The one thing it
// does after loading is check the published proof against Stellar testnet,
// read-only. Everything else on it works with no network at all.
import Link from "next/link";
import { useCallback, useEffect, useReducer, useRef } from "react";

import { useLanguage, useT } from "../hooks/language.tsx";
import { chain, explorerContract } from "../lib/config.ts";
import { money } from "../lib/format.ts";
import {
  checkOf,
  CI_RUN,
  ciRunUrl,
  DEPLOYMENT_CHECK,
  featured,
  firstProof,
  kindOf,
  limitOf,
  linksOf,
  noProofLine,
  openingOf,
  PATHS,
  proofPath,
  quickStart,
  recoveryFacts,
  releaseOf,
  tourOf,
  VIDEO,
  wordsOf,
  noteOf,
  type DeploymentCheck,
  type Featured,
  type Published,
  type ReleaseState,
} from "../lib/judge.ts";
import { checkProof, DEPLOYMENT, PUBLISHED } from "../lib/proof-read.ts";
import { restsOnRecording, turn, unchecked, type OrderProof, type PublicReceipt } from "../lib/proof.ts";
import { loadTrace, shelfOf, type Replay } from "../lib/recovery.ts";
import testnetRecording from "../lib/recovery-testnet.json";
import fixtureRecording from "../lib/recovery-trace.json";
import { invoiceLabel, shorten, when } from "../lib/ui.ts";
import { Verdicts } from "./proof-receipt.tsx";
import { AppHeader, CopyButton, Message, Spinner } from "./ui.tsx";

/** Everything the page shows, as one value: what the repository holds, read once when the page is built. */
export interface JudgeData {
  /** The published proofs the page points at, by what they are. */
  found: Featured;
  /** Whether the published list could be read, how many proofs it holds, and how many of those are simulations. */
  published: Published;
  /** The recovery lab's recordings that loaded, in the order the lab offers them: the first is the one it opens with. */
  replays: Replay[];
  release: ReleaseState | null;
  /** The last run of the checker that ended VERIFIED, while it is still of this manifest. A record, not a check made here. */
  check: DeploymentCheck | null;
  /** Whether the manifest's contracts are on the network the site reads, so they can be linked to its explorer. */
  onTestnet: boolean;
}

const RELEASE = DEPLOYMENT === null ? null : releaseOf(DEPLOYMENT);
const DATA: JudgeData = {
  found: PUBLISHED.ok ? featured(PUBLISHED.proofs, { network: chain.networkPassphrase, contracts: DEPLOYMENT?.contracts ?? [] }) : { order: null, ledger: null, simulated: null },
  published: {
    ok: PUBLISHED.ok,
    count: PUBLISHED.ok ? PUBLISHED.proofs.proofs.length : 0,
    fixtures: PUBLISHED.ok ? PUBLISHED.proofs.proofs.filter((proof) => proof.basis === "fixture").length : 0,
  },
  // The same shelf as the lab's: a recorded testnet payment first, the simulated ledger second, a damaged one never.
  replays: shelfOf({ recorded: loadTrace(testnetRecording), fixture: loadTrace(fixtureRecording) }).replays,
  release: RELEASE,
  check: RELEASE === null ? null : checkOf(RELEASE, DEPLOYMENT_CHECK),
  onTestnet: RELEASE !== null && DEPLOYMENT?.network.passphrase === chain.networkPassphrase,
};

const Arrow = () => (
  <svg viewBox="0 0 12 10" width="12" height="10" aria-hidden="true">
    <path d="M1 5h10M7 1l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
/** A link that leaves the site. It says so to a screen reader, and opens beside the page. */
const Out = ({ href, children }: { href: string; children: string }) => (
  <a className="link" href={href} target="_blank" rel="noopener">
    {children}
    <Arrow />
  </a>
);

/** The labels of a replay's sources, as the lab itself shows them: a recorded testnet payment is one label, never split. */
function SourceTags({ replay }: { replay: Replay | null }) {
  const t = useT();
  if (replay === null) return null;
  return replay.source === "recorded-testnet" ? (
    <span className="lab__tag lab__tag--warn lab__tag--source">{`${t("lab.src.recorded")} · ${t("lab.src.merchantOutage")}`}</span>
  ) : (
    <>
      <span className="lab__tag">{t("lab.src.replay")}</span>
      <span className="lab__tag">{t("lab.src.ledger")}</span>
      <span className="lab__tag lab__tag--warn">{t("lab.src.outage")}</span>
    </>
  );
}

export function JudgePage() {
  return <JudgeView data={DATA} />;
}

export function JudgeView({ data }: { data: JudgeData }) {
  const t = useT();
  const { lang } = useLanguage();
  const { found, published, replays, release, check, onTestnet } = data;
  const first = firstProof(found);
  const words = wordsOf(first);
  const note = noteOf(first, published);
  const tour = tourOf(first);
  const lab = replays[0] ?? null;
  const facts = lab === null ? null : recoveryFacts(lab.trace);
  const opening = openingOf(replays);
  const links = release === null ? null : linksOf(release.repository);
  const commands = release === null ? [] : quickStart(release.repository);
  // The third limit is chosen by the proof the page opens, so it says what the way in above says.
  const limits = ["judge.limits.1", "judge.limits.2", limitOf(first, published), "judge.limits.4", "judge.limits.5", "judge.limits.6"];

  return (
    <>
      <AppHeader current="judge" />
      <main className="shop judge">
        <div className="judge__top">
          <header className="shop__head judge__head">
            <p className="judge__eyebrow">{t("judge.eyebrow")}</p>
            <h1>{t("judge.title")}</h1>
            <p>{t("judge.lede")}</p>
            {VIDEO !== null ? (
              <a className="btn btn--ghost btn--small judge__video" href={VIDEO} target="_blank" rel="noopener">
                {t("judge.video")}
              </a>
            ) : null}
          </header>

          {/* The ways in, in the order asked for: the first is the one primary action of the screen. */}
          <nav className="judge__tour" aria-label={t("judge.tour")}>
            <ol>
              {tour.map((way, index) => (
                <li key={way.key}>
                  <Link className={index === 0 ? "btn btn--blue" : way.key === "playground" ? "link" : "btn btn--ghost"} href={way.href}>
                    {t(way.label)}
                    {index === 0 || way.key === "playground" ? <Arrow /> : null}
                  </Link>
                </li>
              ))}
            </ol>
          </nav>

          {/* A still from the lab's opening, under the lab's own label for its source. */}
          <section className="card judge__state" aria-labelledby="judge-state">
            <p className="judge__tags">
              <SourceTags replay={lab} />
            </p>
            {opening === null ? (
              <>
                <h2 id="judge-state">{t("lab.title")}</h2>
                <p className="invoice__fine">{t(lab === null ? "lab.broken" : "judge.state.none")}</p>
              </>
            ) : (
              <>
                <h2 id="judge-state">{t("judge.state.title")}</h2>
                <dl className="judge__status">
                  <div>
                    <dt>{t("judge.state.merchant")}</dt>
                    <dd>{t("judge.state.paid.fine", { net: money(BigInt(opening.net)), fee: money(BigInt(opening.fee)), currency: opening.currency })}</dd>
                  </div>
                  <div>
                    <dt>{t("judge.state.store")}</dt>
                    <dd>{t("judge.state.store.fine", { failed: opening.failed })}</dd>
                  </div>
                  <div>
                    <dt>{t("judge.state.file")}</dt>
                    <dd>{t("judge.state.file.fine")}</dd>
                  </div>
                </dl>
                <p className="judge__result">
                  {t("judge.state.after", { repeats: opening.repeats })} <b>{t("judge.state.result", { received: opening.received, rights: opening.rights })}</b>
                </p>
                <p className="invoice__fine">{t("judge.state.rights")}</p>
              </>
            )}
          </section>

        </div>

        <ol className="judge__paths" aria-label={t("judge.paths")}>
          <li className="card">
            <p className="judge__n mono">1</p>
            <h2>{t("judge.path.lab")}</h2>
            <p className="judge__tags">
              <SourceTags replay={lab} />
              <span className="lab__tag">{t("judge.tag.noWallet")}</span>
            </p>
            <p>{t("judge.path.lab.fine")}</p>
            <p className="invoice__fine">{facts === null ? t("lab.broken") : t("judge.path.lab.facts", facts)}</p>
            <div className="judge__go">
              <Link className="btn btn--ghost" href={PATHS.lab}>
                {t("judge.path.lab.go")}
                <Arrow />
              </Link>
            </div>
          </li>

          <li className="card">
            <p className="judge__n mono">2</p>
            <h2>{t(words.path)}</h2>
            <p className="judge__tags">
              {words.tags.map((tag) => (
                <span className="lab__tag" key={tag}>
                  {t(tag)}
                </span>
              ))}
              <span className="lab__tag">{t("judge.tag.noWallet")}</span>
            </p>
            <p>{t(words.fine)}</p>
            {note === null ? null : <p className="invoice__fine">{t(note)}</p>}
            <div className="judge__go">
              {first === null ? (
                <Link className="btn btn--ghost" href={PATHS.proofs}>
                  {t("proof.index")}
                  <Arrow />
                </Link>
              ) : (
                <Link className="btn btn--ghost" href={proofPath(first)}>
                  {t("judge.path.proof.go")}
                  <Arrow />
                </Link>
              )}
              {found.simulated !== null && found.simulated !== first ? (
                <Link className="btn btn--ghost" href={proofPath(found.simulated)}>
                  {t("judge.path.proof.simulated")}
                </Link>
              ) : null}
            </div>
          </li>

          <li className="card">
            <p className="judge__n mono">3</p>
            <h2>{t("judge.path.checkout")}</h2>
            <p className="judge__tags">
              <span className="lab__tag">{t("proof.src.ledger")}</span>
              <span className="lab__tag">{t("judge.tag.wallet")}</span>
            </p>
            <p>{t("judge.path.checkout.fine")}</p>
            <p className="invoice__fine">{t("shop.usdcNote")}</p>
            <div className="judge__go">
              <Link className="btn btn--ghost" href={PATHS.xlm}>
                {t("judge.path.checkout.xlm")}
                <Arrow />
              </Link>
              <Link className="btn btn--ghost" href={PATHS.usdc}>
                {t("judge.path.checkout.usdc")}
              </Link>
            </div>
          </li>
        </ol>

        {first === null ? <Message kind="warn" title={t(noProofLine(published))} /> : <LiveProof key={first.id} proof={first} />}

        <section className="card panel judge__demo" aria-labelledby="judge-demo">
          <div className="panel__head">
            <h2 id="judge-demo">{t("judge.demo.title")}</h2>
          </div>
          <p className="panel__lede">{t("judge.demo.lede")}</p>
          <p className="judge__links">
            <Link className="link" href={PATHS.lab}>
              {t("judge.demo.lab")}
              <Arrow />
            </Link>
            <Link className="link" href={PATHS.xlm}>
              {t("judge.demo.shop")}
              <Arrow />
            </Link>
          </p>
        </section>

        <div className="board judge__board">
          <section className="card panel" aria-labelledby="judge-dep">
            <div className="panel__head">
              <h2 id="judge-dep">{t("judge.dep.title")}</h2>
              <span className="panel__who">{t("proof.src.manifest")}</span>
            </div>
            {release === null || links === null ? (
              <Message kind="warn" title={t("judge.dep.unreadable")} />
            ) : (
              <>
                {release.state === "none" ? (
                  <Message kind="warn" title={t("judge.dep.none")} detail={t("judge.dep.none.fine")} />
                ) : check !== null ? (
                  <Message
                    kind="good"
                    title={t("judge.dep.checked", { tag: release.current.tag ?? "", time: when(lang, Date.parse(check.at), true) })}
                    detail={t("judge.dep.checked.fine", { contracts: check.contracts.length })}
                  />
                ) : (
                  <Message title={t("judge.dep.recorded", { tag: release.current.tag ?? "" })} detail={t("judge.dep.recorded.fine")} />
                )}
                <dl className="facts judge__facts">
                  <div>
                    <dt>{t("judge.dep.current")}</dt>
                    <dd>
                      <span className="mono" title={release.current.sha256}>
                        {shorten(release.current.sha256, 6)}
                      </span>{" "}
                      · {t(release.current.kind === "release" ? "proof.dep.release" : "proof.dep.unattested", { tag: release.current.tag ?? "" })}
                    </dd>
                  </div>
                  {release.contracts.map((contract) => (
                    <div key={contract.id}>
                      <dt>
                        {t(`judge.dep.role.${contract.role}`)} ·{" "}
                        {onTestnet ? (
                          <a className="mono" href={explorerContract(contract.id)} target="_blank" rel="noopener" title={contract.id}>
                            {shorten(contract.id, 6)}
                          </a>
                        ) : (
                          <span className="mono">{shorten(contract.id, 6)}</span>
                        )}
                      </dt>
                      <dd>
                        <span className="mono" title={contract.build}>
                          {shorten(contract.build, 6)}
                        </span>{" "}
                        · {t(contract.kind === "release" ? "judge.dep.attested" : "judge.dep.unattested")}
                      </dd>
                    </div>
                  ))}
                </dl>
                <p className="invoice__fine judge__browser">
                  <b>{t("judge.dep.layer.browser")}</b> {t("judge.dep.browser")}
                </p>
                <p className="lab__cmd">
                  <span>{t("judge.dep.check")}</span>
                  <code className="mono">{release.state === "none" ? "npm run verify:deployment" : "npm run verify:deployment -- --strict"}</code>
                </p>
                <p className="judge__links">
                  <Out href={links.manifest}>{t("judge.dep.manifest")}</Out>
                  <Out href={links.releaseGuide}>{t("judge.dep.guide")}</Out>
                </p>
              </>
            )}
          </section>

          <section className="card panel" aria-labelledby="judge-ci">
            <div className="panel__head">
              <h2 id="judge-ci">{t("judge.ci.title")}</h2>
              <span className="panel__who">GitHub</span>
            </div>
            <p className="panel__lede">{t("judge.ci.lede")}</p>
            {links === null || release === null ? null : (
              <>
                <dl className="facts judge__facts">
                  <div>
                    <dt>
                      {t("judge.ci.run")}{" "}
                      <a className="mono" href={ciRunUrl(release.repository)} target="_blank" rel="noopener">
                        {CI_RUN.id}
                      </a>
                    </dt>
                    <dd>{t(`judge.ci.${CI_RUN.conclusion}`)}</dd>
                  </div>
                  <div>
                    <dt>{t("judge.ci.commit")}</dt>
                    <dd className="mono">{CI_RUN.commit.slice(0, 7)}</dd>
                  </div>
                  <div>
                    <dt>{t("judge.ci.tests")}</dt>
                    <dd className="mono">{t("judge.ci.tests.fine", CI_RUN.tests)}</dd>
                  </div>
                </dl>
                <p className="invoice__fine">{t("judge.ci.recorded", { time: when(lang, Date.parse(CI_RUN.at), true) })}</p>
                <Message className="panel__note" title={t("judge.ci.notDeploy")} />
                <p className="judge__links">
                  <Out href={links.ci}>{t("judge.ci.runs")}</Out>
                  <Out href={links.ciFile}>{t("judge.ci.file")}</Out>
                  <Out href={links.releaseFile}>{t("judge.ci.release")}</Out>
                </p>
              </>
            )}
          </section>
        </div>

        <div className="board judge__board">
          <section className="card panel" aria-labelledby="judge-dev">
            <div className="panel__head">
              <h2 id="judge-dev">{t("judge.dev.title")}</h2>
            </div>
            <p className="panel__lede">{t("judge.dev.lede")}</p>
            <figure className="code judge__code">
              <figcaption className="code__bar">
                <span>sh</span>
                <CopyButton text={commands.join("\n")} label={t("common.copy")} />
              </figcaption>
              <pre tabIndex={0}>
                <code>{commands.join("\n")}</code>
              </pre>
            </figure>
            <p className="invoice__fine">{t("judge.dev.note")}</p>
            <p className="judge__links">
              <Link className="link" href={PATHS.playground}>
                {t("judge.dev.playground")}
                <Arrow />
              </Link>
              <Link className="link" href={PATHS.docs}>
                {t("judge.dev.docs")}
                <Arrow />
              </Link>
              {links === null ? null : <Out href={links.repo}>{t("judge.dev.repo")}</Out>}
            </p>
          </section>

          <section className="card panel" aria-labelledby="judge-limits">
            <div className="panel__head">
              <h2 id="judge-limits">{t("judge.limits.title")}</h2>
            </div>
            <ul className="lab__notes">
              {limits.map((key) => (
                <li key={key}>{t(key)}</li>
              ))}
            </ul>
            {links === null ? null : (
              <p className="judge__links">
                <Out href={links.limits}>{t("judge.limits.more")}</Out>
              </p>
            )}
          </section>
        </div>
      </main>
    </>
  );
}

/**
 * The published proof, checked as the page loads: three verdicts, read from
 * Stellar testnet just now. When the ledger cannot be reached it says so,
 * offers to read again, and names what still works without it.
 */
function LiveProof({ proof }: { proof: OrderProof }) {
  const [state, dispatch] = useReducer(turn, proof.id, unchecked);
  // Mirrors the reducer's count, so an answer can say which run asked for it.
  const runs = useRef(0);
  const check = useCallback(() => {
    const run = ++runs.current;
    dispatch({ type: "start", id: proof.id });
    void checkProof(proof).then((receipt) => dispatch({ type: "done", id: proof.id, run, receipt }));
  }, [proof]);
  useEffect(() => check(), [check]);
  return <ProofStatus proof={proof} receipt={state.receipt} checking={state.checking} onAgain={check} />;
}

/** What `LiveProof` draws for a state: still reading, three verdicts, or the ledger out of reach. No state of its own. */
export function ProofStatus({ proof, receipt, checking, onAgain }: { proof: OrderProof; receipt: PublicReceipt | null; checking: boolean; onAgain: () => void }) {
  const t = useT();
  const { lang } = useLanguage();
  const simulated = proof.basis === "fixture";
  const dark = receipt !== null && receipt.verdicts.ledger === "UNAVAILABLE";
  // Once the RPC has dropped part of the invoice's ledgers, part of the reading is the service's recording, and the line says so.
  const recorded = receipt !== null && restsOnRecording(receipt);
  return (
    <section className="card panel judge__proof proof" aria-labelledby="judge-proof">
      <div className="panel__head">
        <h2 id="judge-proof">{t(wordsOf(proof).title)}</h2>
        <span className="panel__who">{t(simulated ? "proof.src.fixture" : "proof.src.ledger")}</span>
      </div>
      <p className="panel__lede">
        {t(`proof.kind.${kindOf(proof)}`)} · {t("pay.invoice")} {invoiceLabel(BigInt(proof.invoice))}. {t(simulated ? "proof.simulated" : recorded ? "judge.live.lede.recorded" : "judge.live.lede")}
      </p>
      <div aria-live="polite">
        {receipt === null ? (
          <p className="judge__wait">
            <Spinner />
            {t(simulated ? "proof.first.fixture" : "judge.live.reading")}
          </p>
        ) : (
          <>
            <Verdicts receipt={receipt} />
            <p className="invoice__fine">
              {t("judge.live.summary", { agree: receipt.coverage.agree, checks: receipt.coverage.checks, time: when(lang, Date.parse(receipt.checkedAt), true) })}
            </p>
            {dark ? <Message kind="warn" className="panel__note" title={t("judge.live.offline")} detail={t("judge.live.offline.fine")} /> : null}
          </>
        )}
      </div>
      <div className="judge__go">
        <Link className="btn btn--ghost" href={proofPath(proof)}>
          {t("judge.live.open")}
          <Arrow />
        </Link>
        <button type="button" className="btn btn--ghost" aria-disabled={checking} onClick={() => (checking ? undefined : onAgain())}>
          {t(checking ? "proof.checking" : "judge.live.again")}
        </button>
      </div>
    </section>
  );
}
