"use client";
// The page at /proof/?id=<public id>: one published order, checked without a
// wallet.
//
// A proof is looked up by its exact id in the list this site was built with
// (`lib/proofs.json`, written by `npm run proof:publish`). An id that is not
// in it shows no proof at all: there is no nearest match and no default.
//
// The ledger's side is read again on every visit and on every press of
// Verify again: the invoice, the events about it, the fee rate and the code
// the vault runs, all from Stellar testnet, all read-only. Events older than
// testnet's RPC serves come from the service's recording, and the page says
// so once a receipt rests on it. Nothing is sent, signed or stored, and the
// id is never put into a request. A simulated example reads no network: its
// ledger is a fixture it carries.
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useReducer, useRef } from "react";

import { useHydrated } from "../hooks/hydrated.ts";
import { useLanguage, useT } from "../hooks/language.tsx";
import { checkProof, PUBLISHED } from "../lib/proof-read.ts";
import { findProof, proofIdFrom, receiptText, restsOnRecording, turn, unchecked, type OrderProof } from "../lib/proof.ts";
import { invoiceLabel, when } from "../lib/ui.ts";
import { ReceiptView } from "./proof-receipt.tsx";
import { AppHeader, Message, Spinner } from "./ui.tsx";

const PUBLISH = "npm run proof:publish";

/** The proof comes from the link, which the server does not have: until hydration only the header is drawn. */
export function ProofPage() {
  return useHydrated() ? <Proof /> : <AppHeader current="proof" />;
}

function Proof() {
  return <ProofFor asked={useSearchParams().get("id")} />;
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

  const check = useCallback(() => {
    const run = ++runs.current;
    dispatch({ type: "start", id: proof.id });
    void checkProof(proof).then((receipt) => dispatch({ type: "done", id: proof.id, run, receipt }));
  }, [proof]);
  useEffect(() => check(), [check]);

  const { receipt } = state;
  // Once the receipt rests on the service's recording in part, the page's sources and its line say so.
  const recorded = receipt !== null && restsOnRecording(receipt);
  const save = () => {
    if (receipt === null) return;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([receiptText(receipt)], { type: "application/json" }));
    link.download = `waybill-receipt-${receipt.id}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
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
        <button type="button" className="btn btn--ghost" aria-disabled={receipt === null} onClick={save}>
          {t("proof.export")}
        </button>
        <button type="button" className="btn btn--ghost" aria-disabled={receipt === null} onClick={() => (receipt === null ? undefined : window.print())}>
          {t("proof.print")}
        </button>
        <span className="lab__steps mono" aria-live="polite">
          {receipt === null ? t("proof.checking") : t("proof.checked", { time: when(lang, Date.parse(receipt.checkedAt), true), n: state.run })}
        </span>
      </div>

      {receipt === null ? <Message title={t("proof.first")} detail={t(proof.basis === "fixture" ? "proof.first.fixture" : "proof.first.fine")} /> : <ReceiptView receipt={receipt} />}
    </>
  );
}
