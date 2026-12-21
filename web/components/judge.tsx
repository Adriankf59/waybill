"use client";
// The judge page: what Waybill is for, and three ways to see it work, on one
// screen. It adds no feature of its own. Each way in leads to a page that
// already exists (the demo shop, the recovery lab, a published order proof),
// and what it says about them is read off what the repository holds:
// `lib/judge.ts` works it out from the published proofs, the lab's recording
// and the deployment manifest.
//
// The page is drawn at build time and reads no address. The one thing it
// does after loading is check the published proof against Stellar testnet,
// read-only. Everything else on it works with no network at all.
import Link from "next/link";
import { useCallback, useEffect, useReducer, useRef } from "react";

import { useLanguage, useT } from "../hooks/language.tsx";
import { chain, explorerContract } from "../lib/config.ts";
import { checkOf, CI_RUN, ciRunUrl, DEPLOYMENT_CHECK, featured, firstProof, kindOf, linksOf, noProofLine, PATHS, proofPath, quickStart, recoveryFacts, releaseOf, VIDEO, wordsOf, type Featured } from "../lib/judge.ts";
import { checkProof, DEPLOYMENT, PUBLISHED } from "../lib/proof-read.ts";
import { turn, unchecked, type OrderProof, type PublicReceipt } from "../lib/proof.ts";
import { loadTrace } from "../lib/recovery.ts";
import recording from "../lib/recovery-trace.json";
import { invoiceLabel, shorten, when } from "../lib/ui.ts";
import { Verdicts } from "./proof-receipt.tsx";
import { AppHeader, CopyButton, Message, Spinner } from "./ui.tsx";

const TRACE = loadTrace(recording);
const FOUND: Featured = PUBLISHED.ok ? featured(PUBLISHED.proofs, { network: chain.networkPassphrase, contracts: DEPLOYMENT?.contracts ?? [] }) : { order: null, ledger: null, simulated: null };
const RELEASE = DEPLOYMENT === null ? null : releaseOf(DEPLOYMENT);
/** The last run of the checker that ended VERIFIED, while it is still of this manifest. A record, not a check made here. */
const CHECK = RELEASE === null ? null : checkOf(RELEASE, DEPLOYMENT_CHECK);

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

export function JudgePage() {
  const t = useT();
  const { lang } = useLanguage();
  const first = firstProof(FOUND);
  const words = wordsOf(first);
  const facts = TRACE.ok ? recoveryFacts(TRACE.trace) : null;
  const links = RELEASE === null ? null : linksOf(RELEASE.repository);
  const onTestnet = RELEASE !== null && DEPLOYMENT?.network.passphrase === chain.networkPassphrase;
  const commands = RELEASE === null ? [] : quickStart(RELEASE.repository);

  return (
    <>
      <AppHeader current="judge" />
      <main className="shop judge">
        <header className="shop__head">
          <p className="judge__eyebrow">{t("judge.eyebrow")}</p>
          <h1>{t("judge.title")}</h1>
          <p>{t("judge.lede")}</p>
          {VIDEO !== null ? (
            <a className="btn btn--ghost btn--small judge__video" href={VIDEO} target="_blank" rel="noopener">
              {t("judge.video")}
            </a>
          ) : null}
        </header>

        <ol className="judge__paths" aria-label={t("judge.paths")}>
          <li className="card">
            <p className="judge__n mono">1</p>
            <h2>{t("judge.path.checkout")}</h2>
            <p className="judge__tags">
              <span className="lab__tag">{t("proof.src.ledger")}</span>
              <span className="lab__tag">{t("judge.tag.wallet")}</span>
            </p>
            <p>{t("judge.path.checkout.fine")}</p>
            <p className="invoice__fine">{t("shop.usdcNote")}</p>
            <div className="judge__go">
              <Link className="btn btn--blue" href={PATHS.xlm}>
                {t("judge.path.checkout.xlm")}
                <Arrow />
              </Link>
              <Link className="btn btn--ghost" href={PATHS.usdc}>
                {t("judge.path.checkout.usdc")}
              </Link>
            </div>
          </li>

          <li className="card">
            <p className="judge__n mono">2</p>
            <h2>{t("judge.path.lab")}</h2>
            <p className="judge__tags">
              <span className="lab__tag">{t("lab.src.replay")}</span>
              <span className="lab__tag lab__tag--warn">{t("lab.src.outage")}</span>
              <span className="lab__tag">{t("judge.tag.noWallet")}</span>
            </p>
            <p>{t("judge.path.lab.fine")}</p>
            <p className="invoice__fine">{facts === null ? t("lab.broken") : t("judge.path.lab.facts", facts)}</p>
            <div className="judge__go">
              <Link className="btn btn--blue" href={PATHS.lab}>
                {t("judge.path.lab.go")}
                <Arrow />
              </Link>
            </div>
          </li>

          <li className="card">
            <p className="judge__n mono">3</p>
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
            {words.note === null ? null : <p className="invoice__fine">{t(words.note)}</p>}
            <div className="judge__go">
              {first === null ? (
                <Link className="btn btn--blue" href={PATHS.proofs}>
                  {t("proof.index")}
                  <Arrow />
                </Link>
              ) : (
                <Link className="btn btn--blue" href={proofPath(first)}>
                  {t("judge.path.proof.go")}
                  <Arrow />
                </Link>
              )}
              {FOUND.simulated !== null && FOUND.simulated !== first ? (
                <Link className="btn btn--ghost" href={proofPath(FOUND.simulated)}>
                  {t("judge.path.proof.simulated")}
                </Link>
              ) : null}
            </div>
          </li>
        </ol>

        {first === null ? (
          <Message kind="warn" title={t(noProofLine({ ok: PUBLISHED.ok, count: PUBLISHED.ok ? PUBLISHED.proofs.proofs.length : 0 }))} />
        ) : (
          <LiveProof key={first.id} proof={first} />
        )}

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
            {RELEASE === null || links === null ? (
              <Message kind="warn" title={t("judge.dep.unreadable")} />
            ) : (
              <>
                {RELEASE.state === "none" ? (
                  <Message kind="warn" title={t("judge.dep.none")} detail={t("judge.dep.none.fine")} />
                ) : CHECK !== null ? (
                  <Message
                    kind="good"
                    title={t("judge.dep.checked", { tag: RELEASE.current.tag ?? "", time: when(lang, Date.parse(CHECK.at), true) })}
                    detail={t("judge.dep.checked.fine", { contracts: CHECK.contracts.length })}
                  />
                ) : (
                  <Message title={t("judge.dep.recorded", { tag: RELEASE.current.tag ?? "" })} detail={t("judge.dep.recorded.fine")} />
                )}
                <dl className="facts judge__facts">
                  <div>
                    <dt>{t("judge.dep.current")}</dt>
                    <dd>
                      <span className="mono" title={RELEASE.current.sha256}>
                        {shorten(RELEASE.current.sha256, 6)}
                      </span>{" "}
                      · {t(RELEASE.current.kind === "release" ? "proof.dep.release" : "proof.dep.unattested", { tag: RELEASE.current.tag ?? "" })}
                    </dd>
                  </div>
                  {RELEASE.contracts.map((contract) => (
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
                <p className="lab__cmd">
                  <span>{t("judge.dep.check")}</span>
                  <code className="mono">{RELEASE.state === "none" ? "npm run verify:deployment" : "npm run verify:deployment -- --strict"}</code>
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
            {links === null || RELEASE === null ? null : (
              <>
                <dl className="facts judge__facts">
                  <div>
                    <dt>
                      {t("judge.ci.run")}{" "}
                      <a className="mono" href={ciRunUrl(RELEASE.repository)} target="_blank" rel="noopener">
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
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <li key={n}>{t(`judge.limits.${n}`)}</li>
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
  return (
    <section className="card panel judge__proof proof" aria-labelledby="judge-proof">
      <div className="panel__head">
        <h2 id="judge-proof">{t(wordsOf(proof).title)}</h2>
        <span className="panel__who">{t(simulated ? "proof.src.fixture" : "proof.src.ledger")}</span>
      </div>
      <p className="panel__lede">
        {t(`proof.kind.${kindOf(proof)}`)} · {t("pay.invoice")} {invoiceLabel(BigInt(proof.invoice))}. {t(simulated ? "proof.simulated" : "judge.live.lede")}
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
        <Link className="btn btn--blue" href={proofPath(proof)}>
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
