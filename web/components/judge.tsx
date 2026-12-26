"use client";
// The judge page: what Waybill is, three ways to see it work, and where each
// claim can be checked, for someone with a few minutes. It adds no feature of
// its own. Each way in leads to a page that already exists (the demo shop, a
// published order proof, the recovery lab), and what is said about it is read
// off what the repository holds: `lib/judge.ts` works it out from the
// published proofs, the lab's recordings and the deployment manifest.
//
// The page is drawn at build time and reads no address. The one thing it
// does after loading is check the published proof against Stellar testnet,
// read-only. Everything else on it works with no network at all.
import Link from "next/link";
import { Fragment, useCallback, useEffect, useReducer, useRef, type ReactNode } from "react";

import { useLanguage, useT } from "../hooks/language.tsx";
import { chain, explorerContract, explorerTx } from "../lib/config.ts";
import { money } from "../lib/format.ts";
import {
  builtFrom,
  checkOf,
  CI_RUN,
  DEMO,
  DEPLOYMENT_CHECK,
  featured,
  firstProof,
  HACKATHON,
  KEYS,
  kindOf,
  limitOf,
  LINKS,
  noProofLine,
  PATHS,
  proofPath,
  QUESTIONS,
  quickStart,
  recoveryFacts,
  releaseOf,
  REPOSITORY,
  SECONDS,
  seeOf,
  vaultsOf,
  VIDEO,
  wordsOf,
  type BuiltFrom,
  type DeploymentCheck,
  type Featured,
  type ListedVault,
  type Published,
  type ReleaseState,
} from "../lib/judge.ts";
import { DEPLOYMENT, followProof, PUBLISHED } from "../lib/proof-read.ts";
import { horizonAgrees, layerCoverage, onlySignatureLeft, partialReasons, summaryOf, turn, unchecked, type Layer, type OrderProof, type PublicReceipt } from "../lib/proof.ts";
import { loadTrace, shelfOf, type Replay, type SourceKind } from "../lib/recovery.ts";
import testnetRecording from "../lib/recovery-testnet.json";
import fixtureRecording from "../lib/recovery-trace.json";
import { invoiceLabel, shorten, when } from "../lib/ui.ts";
import { AppHeader, CopyButton, Message, RightIcon, Spinner } from "./ui.tsx";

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
  /** The commit this build of the site was made from, for the foot of the page. */
  built: BuiltFrom | null;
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
  // Written in by the build (`next.config.ts`).
  built: builtFrom(process.env.WAYBILL_COMMIT),
};
const LAYERS: Layer[] = ["ledger", "merchant", "deployment"];

/** A replay's label, as the lab itself shows it: a recorded testnet payment always with the outage that was simulated around it. */
const REPLAY_TAGS: Record<SourceKind, string[]> = {
  "recorded-testnet": ["lab.src.recorded", "lab.src.merchantOutage"],
  fixture: ["lab.src.replay", "lab.src.ledger", "lab.src.outage"],
};

/** A link that leaves the site: it opens beside the page, and gives the new one no handle on it. */
const Out = ({ href, title, className = "link", children }: { href: string; title?: string; className?: string; children: ReactNode }) => (
  <a className={className} href={href} title={title} target="_blank" rel="noopener">
    {children}
    <RightIcon />
  </a>
);

/** A block of the page under a heading that names it. */
const Block = ({ id, title, className = "", children }: { id: string; title: string; className?: string; children: ReactNode }) => (
  <section className={`card panel ${className}`.trimEnd()} aria-labelledby={id}>
    <h2 id={id} className="judge__h">
      {title}
    </h2>
    {children}
  </section>
);

export function JudgePage() {
  return <JudgeView data={DATA} />;
}

export function JudgeView({ data }: { data: JudgeData }) {
  const t = useT();
  const { found, published, replays, release, check, onTestnet, built } = data;
  const first = firstProof(found);
  const words = wordsOf(first);
  const lab = replays[0] ?? null;
  const facts = lab === null ? null : recoveryFacts(lab.trace);

  return (
    <>
      <AppHeader current="judge" />
      <main className="shop judge">
        <div className="judge__top">
          <header className="shop__head judge__head">
            <p className="judge__eyebrow">{t("judge.eyebrow")}</p>
            <h1>{t("judge.title")}</h1>
            <p>{t("judge.what")}</p>
            <div className="judge__go">
              <Out className="btn btn--ghost btn--small" href={LINKS.repo}>
                {`github.com/${REPOSITORY}`}
              </Out>
              {VIDEO !== null ? (
                <Out className="btn btn--ghost btn--small" href={VIDEO}>
                  {t("judge.video")}
                </Out>
              ) : null}
            </div>
          </header>
          <figure className="code judge__cmd">
            <figcaption className="code__bar">
              <span>{t("judge.cmd")}</span>
              <CopyButton text={DEMO} label={t("common.copy")} />
            </figcaption>
            <pre tabIndex={0}>
              <code>{DEMO}</code>
            </pre>
          </figure>
        </div>

        <ol className="judge__paths" aria-label={t("judge.paths")}>
          <Way
            n={1}
            seconds={SECONDS.outage}
            title={t("judge.path.outage")}
            press={`${t("run.start")}.`}
            see={t("judge.path.outage.see")}
            tag={t("judge.path.outage.tag")}
            href={PATHS.outage}
            go={t("judge.path.outage.go")}
          />
          <Way
            n={2}
            seconds={SECONDS.proof}
            title={t(words.path)}
            press={t("judge.path.proof.press")}
            see={t(seeOf(first, published))}
            tag={words.tag === null ? null : t(words.tag)}
            href={first === null ? PATHS.proofs : proofPath(first)}
            go={t(first === null ? "proof.index" : "judge.path.proof.go")}
          />
          <Way
            n={3}
            seconds={SECONDS.lab}
            title={t("judge.path.replay")}
            press={t("judge.path.lab.press", { resume: t("lab.resume"), repeat: t("lab.replayAll", { n: facts?.repeats ?? 0 }) })}
            see={facts === null ? t("lab.broken") : t("judge.path.lab.facts", facts)}
            tag={lab === null ? null : REPLAY_TAGS[lab.source].map((key) => t(key)).join(" · ")}
            simulated
            href={PATHS.lab}
            go={t("judge.path.lab.go")}
          />
        </ol>

        {first === null ? <Message kind="warn" title={t(noProofLine(published))} /> : <LiveProof key={first.id} proof={first} />}
        <Questions />
        <div className="board judge__board">
          <Keys />
          <Run vault={release === null ? null : (vaultsOf(release).shop?.id ?? null)} />
          <Origin release={release} check={check} onTestnet={onTestnet} />
          <Limits published={limitOf(first, published)} />
        </div>
      </main>
      <footer className="foot judge__foot">
        <a href={LINKS.repo}>GitHub</a>
        <a href={HACKATHON}>Stellar Hacks: Full Orbit</a>
        <a href={LINKS.limits}>{t("judge.limits.more")}</a>
        {built === null ? null : (
          <a href={`${LINKS.repo}/commit/${built.commit}`}>{t(built.changed ? "judge.foot.changed" : "judge.foot.commit", { commit: built.commit.slice(0, 7) })}</a>
        )}
      </footer>
    </>
  );
}

/**
 * One way in: what to press, what there is to see, about how long it takes,
 * and one label for where what it shows comes from, in amber when part of it
 * is simulated. The first is the page's one primary action.
 */
function Way({
  n,
  seconds,
  title,
  press,
  see,
  tag,
  simulated = false,
  href,
  go,
}: {
  n: number;
  seconds: number;
  title: string;
  press: string;
  see: string;
  tag: string | null;
  simulated?: boolean;
  href: string;
  go: string;
}) {
  const t = useT();
  return (
    <li className="card">
      <p className="judge__n mono">
        <span>{n}</span> <span>{t("judge.path.time", { seconds })}</span>
      </p>
      <h2>{title}</h2>
      <dl>
        <dt>{t("judge.path.press")}</dt>
        <dd>{press}</dd>
        <dt>{t("judge.path.see")}</dt>
        <dd>{see}</dd>
      </dl>
      {tag === null ? null : <p className={`lab__tag lab__tag--source${simulated ? " lab__tag--warn" : ""}`}>{tag}</p>}
      <Link className={`btn ${n === 1 ? "btn--blue" : "btn--ghost"}`} href={href}>
        {go}
        <RightIcon />
      </Link>
    </li>
  );
}

/* --------------------------------------------------------- the checked proof */

/**
 * The published proof, checked as the page loads by the proof page's own
 * check: testnet's RPC first, then Horizon about the same transactions. When
 * the ledger cannot be reached it says so, offers to read again, and names
 * what still works without it.
 */
function LiveProof({ proof }: { proof: OrderProof }) {
  const [state, dispatch] = useReducer(turn, proof.id, unchecked);
  // Mirrors the reducer's count, so an answer can say which run asked for it.
  const runs = useRef(0);
  const check = useCallback(() => {
    const run = ++runs.current;
    dispatch({ type: "start", id: proof.id });
    void followProof(proof, ({ receipt }) => dispatch({ type: "done", id: proof.id, run, receipt }));
  }, [proof]);
  useEffect(() => check(), [check]);
  return <ProofStatus proof={proof} receipt={state.receipt} checking={state.checking} onAgain={check} />;
}

/** What `LiveProof` draws for a state: what was published, at once and with no verdict on it, then what was checked. No state of its own. */
export function ProofStatus({ proof, receipt, checking, onAgain }: { proof: OrderProof; receipt: PublicReceipt | null; checking: boolean; onAgain: () => void }) {
  const t = useT();
  const { lang } = useLanguage();
  const simulated = proof.basis === "fixture";
  return (
    <section className="card panel proof judge__proof" aria-labelledby="judge-proof">
      <div className="judge__bar">
        <h2 id="judge-proof">{t(wordsOf(proof).title)}</h2>
        <span className="panel__who">{t(simulated ? "proof.src.fixture" : "proof.src.ledger")}</span>
        <div className="judge__go">
          {receipt === null ? null : <p className="invoice__fine">{t("judge.live.at", { time: when(lang, Date.parse(receipt.checkedAt), true) })}</p>}
          <button type="button" className="btn btn--ghost btn--small" aria-disabled={checking} onClick={() => (checking ? undefined : onAgain())}>
            {t(checking ? "proof.checking" : "judge.live.again")}
          </button>
          <Link className="btn btn--ghost btn--small" href={proofPath(proof)}>
            {t("judge.live.open")}
            <RightIcon />
          </Link>
        </div>
      </div>
      <p className="panel__lede">
        {t(`proof.kind.${kindOf(proof)}`)} · {t("pay.invoice")} {invoiceLabel(BigInt(proof.invoice))}. {simulated ? t("proof.simulated") : <Paid proof={proof} />}
      </p>
      <div aria-live="polite">
        {receipt === null ? (
          <p className="judge__wait">
            <Spinner />
            {t(simulated ? "proof.published.reading.fixture" : "proof.published.reading")}
          </p>
        ) : (
          <Checked receipt={receipt} />
        )}
      </div>
    </section>
  );
}

/** What the published record says was paid, and the transaction that paid it out. Nothing for a proof with no shop order behind it. */
function Paid({ proof: { merchant } }: { proof: OrderProof }) {
  const t = useT();
  if (merchant === null || merchant.event === null) return null;
  const { asked, net, fee, tx } = merchant.event;
  const units = (amount: string) => money(BigInt(amount));
  return (
    <>
      {t("judge.live.paid", { asked: units(asked), currency: merchant.currency, net: units(net), fee: units(fee) })}{" "}
      {tx === null ? null : (
        <Out className="link mono" href={explorerTx(tx)} title={tx}>
          {shorten(tx, 6)}
        </Out>
      )}
    </>
  );
}

/** The proof page's sentences that point at a part of that page, and what is said here: the full proof is a link away. */
const SAID_HERE: Record<string, string> = {
  "proof.sum.differ": "judge.live.differ",
  "proof.sum.horizon": "judge.live.horizon",
  "proof.sum.open": "judge.live.left",
};

/**
 * A checked proof, by what was checked: the proof page's one sentence about
 * the whole, then a line for each layer with how many of its checks agree,
 * its own verdict, and what keeps it from verified. When the one thing left
 * is the release's signature, or nothing could be read, the sentence has said
 * so, and the lines do not say it again.
 */
function Checked({ receipt }: { receipt: PublicReceipt }) {
  const t = useT();
  const { lang } = useLanguage();
  const sum = summaryOf(receipt);
  const told = sum.key === "proof.sum.signature" || sum.key === "proof.sum.unread";
  return (
    <>
      <div className="judge__checked">
        <p className="judge__sum">
          <b aria-hidden="true">{`${receipt.coverage.agree}/${receipt.coverage.checks}`}</b> <span>{t(SAID_HERE[sum.key] ?? sum.key, sum.values)}</span>
        </p>
        <dl className="judge__layers">
          {LAYERS.map((layer) => {
            const { agree, checks } = layerCoverage(receipt, layer);
            const word = receipt.verdicts[layer];
            const reasons = !told && (word === "PARTIAL" || word === "UNAVAILABLE") ? partialReasons(receipt, layer) : [];
            // A payment alone comes with no merchant's record: nothing there was to be checked.
            return checks === 0 ? null : (
              <div key={layer} data-layer={layer}>
                <dt>{t(`proof.layer.${layer}`)}</dt>
                <dd className="mono">{t("judge.live.layer", { agree, checks })}</dd>
                <dd data-v={word} data-left={onlySignatureLeft(receipt, layer) ? "signature" : undefined}>
                  {t(`proof.verdict.${word}`)}
                </dd>
                {reasons.map((reason) => (
                  <dd className="judge__why" key={`${reason.key} ${JSON.stringify(reason.values)}`}>
                    {t(reason.key, { ...reason.values, at: reason.at === null ? "" : when(lang, Date.parse(reason.at), true) })}
                  </dd>
                ))}
                {layer === "ledger" && (word === "PARTIAL" || word === "UNAVAILABLE") && horizonAgrees(receipt) ? <dd className="judge__why">{t("proof.horizon.card")}</dd> : null}
              </div>
            );
          })}
        </dl>
      </div>
      {receipt.verdicts.ledger === "UNAVAILABLE" ? <Message kind="warn" className="panel__note" title={t("judge.live.offline")} detail={t("judge.live.offline.fine")} /> : null}
    </>
  );
}

/* ------------------------------------------------- where each claim is checked */

/** The organisers' four questions, each with one sentence of fact and one command or page to check it. */
function Questions() {
  const t = useT();
  return (
    <Block id="judge-ask" title={t("judge.ask.title")} className="judge__ask">
      <table>
        <tbody>
          {QUESTIONS.map(({ key, check }) => (
            <tr key={key}>
              <th scope="row">{t(`judge.ask.${key}`)}</th>
              <td>{t(`judge.ask.${key}.fact`, CI_RUN.tests)}</td>
              <td>
                {"command" in check ? (
                  <code>{check.command}</code>
                ) : (
                  <Link className="link" href={check.href}>
                    {t(`judge.ask.${key}.go`)}
                    <RightIcon />
                  </Link>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Block>
  );
}

/** Who signs for what: the contract's functions each key can call, and what it cannot do. */
function Keys() {
  const t = useT();
  return (
    <Block id="judge-keys" title={t("judge.keys.title")}>
      <dl className="judge__keys">
        {KEYS.map(({ key, calls }) => (
          <div key={key}>
            <dt>{t(`judge.keys.${key}`)}</dt>
            <dd>{calls.flatMap((call) => [<code key={call}>{call}</code>, " "])}</dd>
            <dd>{t(`judge.keys.${key}.not`)}</dd>
          </div>
        ))}
      </dl>
    </Block>
  );
}

/** From a clone to the demo and the tests. A comment has a line of its own, and no line wraps: neither can pass for a command. */
function Run({ vault }: { vault: string | null }) {
  const t = useT();
  const blocks = quickStart(vault).map(({ note, lines }) => ({ comment: note === null ? "" : `# ${t(note)}\n`, commands: lines.join("\n") }));
  return (
    <Block id="judge-run" title={t("judge.run.title")}>
      <figure className="code">
        <figcaption className="code__bar">
          <span>{t("judge.run.needs")}</span>
          <CopyButton text={blocks.map(({ comment, commands }) => comment + commands).join("\n")} label={t("common.copy")} />
        </figcaption>
        <pre tabIndex={0}>
          <code>
            {blocks.map(({ comment, commands }, index) => (
              <Fragment key={commands}>
                {index === 0 ? null : "\n"}
                {comment === "" ? null : <span className="c">{comment}</span>}
                {commands}
              </Fragment>
            ))}
          </code>
        </pre>
      </figure>
    </Block>
  );
}

/** What the tests and the deployed code rest on: one run of the CI workflow, and one vault on one release. */
function Origin({ release, check, onTestnet }: { release: ReleaseState | null; check: DeploymentCheck | null; onTestnet: boolean }) {
  const t = useT();
  const { lang } = useLanguage();
  return (
    <Block id="judge-from" title={t("judge.from.title")}>
      <dl className="judge__from">
        <dt>{t("judge.from.ci")}</dt>
        <dd>
          <p>{t("judge.from.ci.fine", { ...CI_RUN.tests, seconds: CI_RUN.seconds, commit: CI_RUN.commit.slice(0, 7), time: when(lang, Date.parse(CI_RUN.at), true) })}</p>
          <p className="judge__links">
            <Out href={LINKS.ciRun}>{t("judge.from.ci.run", { id: CI_RUN.id })}</Out>
            <Out href={LINKS.ci}>{t("judge.from.ci.all")}</Out>
          </p>
        </dd>
        <dt>{t("judge.from.vault")}</dt>
        <dd>{release === null ? t("judge.from.unreadable") : <Deployed release={release} check={check} onTestnet={onTestnet} />}</dd>
      </dl>
    </Block>
  );
}

/**
 * The demo shop's vault, the release it runs, and the command that checks the
 * release's signature, with when it last ended VERIFIED. Every other vault of
 * the manifest is folded away under it. The page itself calls none verified.
 */
function Deployed({ release, check, onTestnet }: { release: ReleaseState; check: DeploymentCheck | null; onTestnet: boolean }) {
  const t = useT();
  const { lang } = useLanguage();
  const { shop, others } = vaultsOf(release);
  const { tag, page } = release.current;
  const vault = ({ id }: ListedVault) =>
    onTestnet ? (
      <Out className="link mono" href={explorerContract(id)} title={id}>
        {shorten(id, 6)}
      </Out>
    ) : (
      <span className="mono" title={id}>
        {shorten(id, 6)}
      </span>
    );
  return (
    <>
      <p>{tag === null || shop?.kind !== "release" ? t("judge.from.none") : t("judge.from.vault.fine", { tag })}</p>
      <p className="judge__links">
        {shop === null ? null : vault(shop)}
        {tag === null || page === null ? null : <Out href={page}>{t("proof.dep.release", { tag })}</Out>}
      </p>
      {release.state === "none" ? null : (
        <p>
          <code>npm run verify:deployment -- --strict</code> {check === null ? t("judge.from.check.todo") : t("judge.from.check.done", { time: when(lang, Date.parse(check.at), true) })}
        </p>
      )}
      <details className="judge__others">
        <summary>{t("judge.from.others", { count: others.length })}</summary>
        <ul>
          {others.map((one) => (
            <li key={one.id}>
              {t(`judge.from.role.${one.role}`)} {vault(one)} {t(one.kind === "release" ? "proof.dep.release" : "proof.dep.unattested", { tag: tag ?? "" })}
            </li>
          ))}
        </ul>
      </details>
    </>
  );
}

/** The known limits. The third is chosen by the proof the page opens, so it says what the way in above says. */
function Limits({ published }: { published: string }) {
  const t = useT();
  return (
    <Block id="judge-limits" title={t("judge.limits.title")}>
      <ul className="lab__notes">
        {["judge.limits.1", "judge.limits.2", published, "judge.limits.4", "judge.limits.5", "judge.limits.6"].map((key) => (
          <li key={key}>{t(key)}</li>
        ))}
      </ul>
    </Block>
  );
}
