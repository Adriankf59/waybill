"use client";
// The page at /proof/?id=<public id>: one published order, checked without a
// wallet.
//
// A proof is looked up by its exact id in the list this site was built with
// (`lib/proofs.json`, written by `npm run proof:publish`). An id that is not
// in it shows no proof at all: there is no nearest match and no default.
//
// What the proof itself says is on screen at once, under a label that calls it
// the published record and says that nothing in it has been checked yet. The
// ledger's side is read again on every visit and on every press of Verify
// again: the invoice, the events about it, the fee rate and the code the vault
// runs, all from Stellar testnet, all read-only. When that read ends its result
// takes the record's place. Events older than testnet's RPC serves come from
// the service's recording, and the page says so once a receipt rests on it;
// Horizon, testnet's other public server, is asked about the same transactions.
// Nothing is sent, signed or stored, and the id is never put into a request. A
// simulated example reads no network: its ledger is a fixture it carries.
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useReducer, useRef, useState, type ReactNode } from "react";

import { useHydrated } from "../hooks/hydrated.ts";
import { useLanguage, useT } from "../hooks/language.tsx";
import { assetOf } from "../lib/config.ts";
import { money } from "../lib/format.ts";
import { followProof, PUBLISHED, type ProofCheck } from "../lib/proof-read.ts";
import { alterOneDigit, controllable, findProof, proofIdFrom, publishedOf, receiptText, restsOnRecording, summaryOf, turn, unchecked, withWitness, type Altered, type OrderProof, type PublicReceipt } from "../lib/proof.ts";
import { invoiceLabel, when } from "../lib/ui.ts";
import { PublishedFacts, PublishedView, ReceiptView, verdictWord } from "./proof-receipt.tsx";
import { AppHeader, Message, Spinner } from "./ui.tsx";

const PUBLISH = "npm run proof:publish";

/**
 * The proof comes from the link, which the server does not have: until
 * hydration the page is its heading. A reader without scripts gets the
 * published records themselves, and the command that checks one.
 */
export function ProofPage() {
  return useHydrated() ? <Proof /> : <Shell />;
}

function Proof() {
  return <ProofFor asked={useSearchParams().get("id")} />;
}

function Shell() {
  const t = useT();
  return (
    <>
      <AppHeader current="proof" />
      <main className="shop proof">
        <Head />
        <noscript>
          <p className="panel__lede">{t("proof.noscript")}</p>
          {(PUBLISHED.ok ? PUBLISHED.proofs.proofs : []).map((proof) => (
            <section className="card panel" key={proof.id}>
              <h2>
                {t(`proof.kind.${kindOf(proof)}`)} · {t("pay.invoice")} {invoiceLabel(BigInt(proof.invoice))}
              </h2>
              <PublishedFacts record={publishedOf(proof)} />
              <p className="lab__cmd">
                <code className="mono">
                  {PUBLISH} -- --check {proof.id}
                </code>
              </p>
            </section>
          ))}
        </noscript>
      </main>
    </>
  );
}

/** The page for what the link asked for: one exact id, or none. Apart from `Proof` so it can be drawn for any address. */
export function ProofFor({ asked }: { asked: string | null }) {
  const t = useT();
  if (!PUBLISHED.ok) {
    return (
      <>
        <AppHeader current="proof" />
        <main className="shop proof">
          <Head />
          <Message kind="bad" title={t("proof.broken")} detail={PUBLISHED.reason} />
          <p className="lab__hint">{t("proof.broken.fine")}</p>
        </main>
      </>
    );
  }
  const proof = findProof(PUBLISHED.proofs, proofIdFrom(asked));
  return (
    <>
      <AppHeader current="proof" />
      <main className="shop proof">
        {proof === null ? (
          <>
            <Head />
            {/* What the link asked for is not shown back, and nothing else is shown in its place. */}
            {asked !== null ? <Message kind="warn" title={t("proof.none")} detail={t("proof.none.fine")} /> : null}
            <Index proofs={PUBLISHED.proofs.proofs} />
          </>
        ) : (
          // A proof is a page of its own: what was read for the one before goes with it.
          <Receipt key={proof.id} proof={proof} />
        )}
      </main>
    </>
  );
}

function Head() {
  const t = useT();
  return (
    <header className="shop__head">
      <h1>{t("proof.title")}</h1>
      <p>{t("proof.lede")}</p>
    </header>
  );
}

const kindOf = (proof: OrderProof) => (proof.basis === "fixture" ? "fixture" : proof.merchant === null ? "ledger" : "order");

function Index({ proofs }: { proofs: OrderProof[] }) {
  const t = useT();
  return (
    <section className="card panel" aria-labelledby="proof-index">
      <div className="panel__head">
        <h2 id="proof-index">{t("proof.index")}</h2>
      </div>
      <p className="panel__lede">{t("proof.index.lede")}</p>
      {proofs.length === 0 ? (
        <Message title={t("proof.index.none")} />
      ) : (
        <ul className="proof__list">
          {proofs.map((proof) => (
            <li key={proof.id}>
              <span>
                <b>{t(`proof.kind.${kindOf(proof)}`)}</b>
                <small className="mono">
                  {t("pay.invoice")} {invoiceLabel(BigInt(proof.invoice))} · {proof.id}
                </small>
              </span>
              <Link className="btn btn--ghost btn--small" href={`/proof/?id=${proof.id}`}>
                {t("proof.open")}
              </Link>
            </li>
          ))}
        </ul>
      )}
      <p className="lab__cmd">
        <span>{t("proof.index.how")}</span>
        <code className="mono">{PUBLISH}</code>
      </p>
    </section>
  );
}

function Receipt({ proof }: { proof: OrderProof }) {
  const t = useT();
  const { lang } = useLanguage();
  const [state, dispatch] = useReducer(turn, proof.id, unchecked);
  // Mirrors the reducer's count, so an answer can say which run asked for it.
  const runs = useRef(0);
  // The check of the receipt on screen, for the control: it runs over the same reading.
  const recheck = useRef<ProofCheck["recheck"] | null>(null);
  const [control, setControl] = useState<{ altered: Altered; receipt: PublicReceipt } | null>(null);

  const check = useCallback(() => {
    const run = ++runs.current;
    setControl(null);
    dispatch({ type: "start", id: proof.id });
    void followProof(proof, (answer) => {
      if (run === runs.current) recheck.current = answer.recheck;
      dispatch({ type: "done", id: proof.id, run, receipt: answer.receipt });
    });
  }, [proof]);
  useEffect(() => check(), [check]);

  const { receipt } = state;
  // Once the receipt rests on the service's recording in part, the page's sources and its line say so.
  const recorded = receipt !== null && restsOnRecording(receipt);
  // Only the published proof's own receipt is exported or printed: never the control's.
  const own = control === null ? receipt : null;
  const save = () => {
    if (own === null) return;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([receiptText(own)], { type: "application/json" }));
    link.download = `waybill-receipt-${own.id}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
  };
  const runControl = () => {
    const altered = alterOneDigit(proof);
    if (altered === null || receipt === null || recheck.current === null) return;
    // The verifier itself, over what was just read. Horizon was asked about transactions, which the control leaves alone, so
    // its answers stand beside this receipt too, with the weight they have beside the published proof's own.
    setControl({ altered, receipt: withWitness(recheck.current(altered.proof), receipt.horizon) });
  };

  return (
    <>
      <header className="shop__head">
        <Link className="link proof__back" href="/proof/">
          <svg viewBox="0 0 12 10" width="12" height="10" aria-hidden="true">
            <path d="M11 5H1M5 1 1 5l4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {t("proof.index")}
        </Link>
        <h1>{t(kindOf(proof) === "ledger" ? "proof.title.payment" : "proof.title")}</h1>
        <p className="mono">
          {t(`proof.kind.${kindOf(proof)}`)} · {t("pay.invoice")} {invoiceLabel(BigInt(proof.invoice))} · {proof.id}
        </p>
      </header>

      <p className="lab__sources">
        <span className="lab__tag">{t(proof.basis === "fixture" ? "proof.src.fixture" : "proof.src.ledger")}</span>
        {recorded ? <span className="lab__tag">{t("proof.src.recorded")}</span> : null}
        {proof.merchant !== null ? <span className="lab__tag">{t("proof.src.merchant")}</span> : null}
        {proof.basis === "fixture" ? <span className="lab__tag lab__tag--warn">{t("lab.notTestnet")}</span> : null}
        <span className="lab__real">{t(proof.basis === "fixture" ? "proof.simulated" : recorded ? "proof.live.recorded" : "proof.live")}</span>
      </p>

      <div className="lab__controls proof__actions" role="group" aria-label={t("proof.actions")}>
        <button type="button" className="btn btn--blue" aria-disabled={state.checking} onClick={() => (state.checking ? undefined : check())}>
          {state.checking ? <Spinner /> : null}
          {t(state.checking ? "proof.checking" : "proof.again")}
        </button>
        <button type="button" className="btn btn--ghost" title={own === null ? t("proof.actions.off") : undefined} aria-disabled={own === null} onClick={save}>
          {t("proof.export")}
        </button>
        <button type="button" className="btn btn--ghost" title={own === null ? t("proof.actions.off") : undefined} aria-disabled={own === null} onClick={() => (own === null ? undefined : window.print())}>
          {t("proof.print")}
        </button>
        <span className="lab__steps mono" aria-live="polite">
          {receipt === null ? t("proof.checking") : t("proof.checked", { time: when(lang, Date.parse(receipt.checkedAt), true), n: state.shown })}
        </span>
      </div>

      {receipt === null ? (
        <>
          <Line kind="reading">
            <b>{t(proof.basis === "fixture" ? "proof.published.reading.fixture" : "proof.published.reading")}</b>
            <small>{t("proof.published.unchecked")}</small>
          </Line>
          <PublishedView record={publishedOf(proof)} />
        </>
      ) : control !== null ? (
        <>
          <Line kind="control" button={t("proof.control.back")} onPress={() => setControl(null)}>
            <ControlWords altered={control.altered} receipt={control.receipt} />
          </Line>
          <ReceiptView receipt={control.receipt} />
        </>
      ) : (
        <>
          <Line kind="result" button={controllable(receipt) ? t("proof.control") : undefined} onPress={runControl}>
            <b>{t(summaryOf(receipt).key, summaryOf(receipt).values)}</b>
          </Line>
          <ReceiptView receipt={receipt} />
        </>
      )}
    </>
  );
}

/**
 * The line over the three layers: that what follows is the published record
 * and not checked yet; then the result in one sentence, with the control
 * beside it; or, while the control is on screen, that this is what it is.
 */
function Line({ kind, button, onPress, children }: { kind: "reading" | "result" | "control"; button?: string; onPress?: () => void; children: ReactNode }) {
  return (
    <div className="proof__line" data-kind={kind}>
      {kind === "reading" ? <Spinner /> : null}
      <p role="status">{children}</p>
      {button === undefined ? null : (
        <button type="button" className="btn btn--ghost btn--small" onClick={onPress}>
          {button}
        </button>
      )}
    </div>
  );
}

/** What was changed for the control, and what the same check answered. If it did not notice, that is said too. */
export function ControlWords({ altered, receipt }: { altered: Altered; receipt: PublicReceipt }) {
  const t = useT();
  const asset = assetOf(receipt.asset)?.code ?? receipt.merchant?.currency ?? "";
  const verdict = verdictWord(receipt.verdicts.merchant, receipt.basis);
  const caught = verdict === "MISMATCH";
  return (
    <>
      <b>{t("proof.control.title", { from: money(BigInt(altered.from)), to: money(BigInt(altered.to)), asset })}</b>
      <small>{t(caught ? "proof.control.caught" : "proof.control.missed", { verdict: t(`proof.verdict.${verdict}`) })}</small>
    </>
  );
}
