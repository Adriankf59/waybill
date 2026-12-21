"use client";
// A public receipt, drawn. Everything on it comes from one `PublicReceipt`
// (`lib/proof.ts`): the same object the JSON export writes and the print
// view prints, so the three cannot show different things.
//
// Each group of facts says where it was read from: Stellar testnet, the
// service's recording of events the RPC no longer serves, the merchant's
// record, a fixture, or the deployment manifest. A value that was not read is
// said to be unavailable; none is filled in. Each layer says how old it is
// (the ledger read again, the merchant's record a snapshot) and, when it is
// not verified, why, from the receipt alone (`partialReasons`).
import type { ReactNode } from "react";

import { useLanguage, useT } from "../hooks/language.tsx";
import { assetOf, chain, explorerContract, explorerTx } from "../lib/config.ts";
import { money } from "../lib/format.ts";
import type { StepKey } from "../lib/order.ts";
import { partialReasons, settlementNote, stampOf, type Check, type Layer, type PublicReceipt, type ReceiptVerdict, type Source } from "../lib/proof.ts";
import { invoiceLabel, shorten, when } from "../lib/ui.ts";
import { OrderTimeline, PanelHead } from "./order-views.tsx";
import { Message, StatusChip } from "./ui.tsx";

type T = ReturnType<typeof useT>;

const SOURCES: Record<Source, string> = {
  ledger: "proof.src.ledger",
  recorded: "proof.src.recorded",
  merchant: "proof.src.merchant",
  fixture: "proof.src.fixture",
  manifest: "proof.src.manifest",
};
const LAYERS: Layer[] = ["ledger", "merchant", "deployment"];
const STATUS_CHIPS: Record<string, { kind: string; label: string }> = {
  awaiting: { kind: "awaiting", label: "status.awaitingPayment" },
  partial: { kind: "partial", label: "status.partial" },
  paid: { kind: "paid", label: "status.paid" },
  expired: { kind: "expired", label: "status.expired" },
  cancelled: { kind: "cancelled", label: "status.cancelled" },
  refunded: { kind: "cancelled", label: "status.refunded" },
};

/** The word for a verdict. A fixture that agrees is a match: "verified" is for what was read from a network. */
export const verdictWord = (verdict: ReceiptVerdict, basis: PublicReceipt["basis"]) => (verdict === "VERIFIED" && basis === "fixture" ? "MATCH" : verdict);

/**
 * The three layers' verdicts, each as a word and what the word means. The colour repeats the word; it does
 * not carry it. Each says how old its evidence is, and a layer that is not verified says why. A difference
 * is said by the check that found it, below.
 */
export function Verdicts({ receipt }: { receipt: PublicReceipt }) {
  const t = useT();
  const { lang } = useLanguage();
  const time = (iso: string) => when(lang, Date.parse(iso), true);
  return (
    <dl className="proof__verdicts">
      {LAYERS.map((layer) => {
        const word = verdictWord(receipt.verdicts[layer], receipt.basis);
        const stamp = stampOf(receipt, layer);
        const reasons = word === "PARTIAL" || word === "UNAVAILABLE" ? partialReasons(receipt, layer) : [];
        return (
          <div className="card" key={layer} data-layer={layer}>
            <dt>
              {t(`proof.layer.${layer}`)}
              {stamp === null ? null : (
                <>
                  {" "}
                  <span className="lab__tag lab__tag--source" data-stamp={stamp.kind}>
                    {t(stamp.kind === "snapshot" ? "proof.snapshot" : "proof.reread", { time: time(stamp.at) })}
                  </span>
                </>
              )}
            </dt>
            <dd>
              <b data-v={word}>{t(`proof.verdict.${word}`)}</b>
              <small>{t(`proof.verdict.${word}.fine`)}</small>
              {reasons.map((reason) => (
                <small className="proof__why" data-reason={reason.key} key={`${reason.key} ${JSON.stringify(reason.values)}`}>
                  {t(reason.key, { ...reason.values, at: reason.at === null ? "" : time(reason.at) })}
                </small>
              ))}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function Section({ title, sources, children }: { title: string; sources: (Source | null)[]; children: ReactNode }) {
  const t = useT();
  const named = [...new Set(sources.filter((source): source is Source => source !== null))];
  return (
    <div className="lab__side">
      <h3>
        {title}
        {named.map((source) => (
          <span className="panel__who" data-src={source} key={source}>
            {t(SOURCES[source])}
          </span>
        ))}
      </h3>
      {children}
    </div>
  );
}

const None = ({ t, text = "proof.unavailable" }: { t: T; text?: string }) => <span className="facts__none">{t(text)}</span>;

export function ReceiptView({ receipt }: { receipt: PublicReceipt }) {
  const t = useT();
  const { lang } = useLanguage();
  const { ledger, merchant, deployment } = receipt;
  const code = assetOf(receipt.asset)?.code ?? merchant?.currency ?? shorten(receipt.asset, 4);
  const amount = (units: string) => `${money(BigInt(units))} ${code}`;
  const time = (iso: string | null) => (iso === null ? <None t={t} /> : when(lang, Date.parse(iso), true));
  // An explorer is linked only for what is on the network this site reads. A fixture has nothing to link to.
  const linked = receipt.basis === "testnet" && receipt.network === chain.networkPassphrase;
  const tx = (hash: string | null) =>
    hash === null ? (
      <None t={t} text={receipt.basis === "fixture" ? "proof.noTx" : "proof.unavailable"} />
    ) : linked ? (
      <a className="mono" href={explorerTx(hash)} target="_blank" rel="noopener" title={hash}>
        {shorten(hash, 6)}
      </a>
    ) : (
      <span className="mono">{shorten(hash, 6)}</span>
    );
  const chip = ledger.invoice === null ? null : STATUS_CHIPS[ledger.invoice.status];
  const asked = merchant?.asked ?? ledger.invoice?.asked ?? null;
  const of = (layer: Layer) => receipt.checks.filter((check) => check.layer === layer);
  // Under the settlement: that it came from the recording, or why a paid invoice's could not be shown.
  const note = settlementNote(receipt);

  const notes: Partial<Record<StepKey, ReactNode>> = {
    opened: asked === null ? "" : t("lab.step.openedSub", { amount: money(BigInt(asked)), asset: code }),
    payment: ledger.invoice === null ? "" : t("lab.step.paymentSub", { amount: money(BigInt(ledger.invoice.received)), asset: code }),
    settled: ledger.settlement === null ? "" : t("lab.step.settledSub", { net: money(BigInt(ledger.settlement.net)), asset: code, fee: money(BigInt(ledger.settlement.fee)) }),
    webhook: merchant?.acknowledgedAt == null ? "" : when(lang, Date.parse(merchant.acknowledgedAt), true),
    shipped: merchant?.entitlements === 1 ? t("lab.step.shipped.done", { rights: 1 }) : "",
  };

  return (
    <div className="proof__receipt">
      <Verdicts receipt={receipt} />

      {receipt.timeline !== null ? (
        <OrderTimeline
          model={{ timeline: receipt.timeline }}
          title={t("views.timeline")}
          who={`${t(SOURCES[receipt.basis === "fixture" ? "fixture" : "ledger"])} · ${t(SOURCES.merchant)}`}
          titles={{
            opened: t("shop.step.opened", { id: invoiceLabel(BigInt(receipt.invoice)) }),
            payment: t("shop.step.payment"),
            settled: t("shop.step.settled"),
            webhook: t("shop.step.webhook"),
            shipped: t("shop.step.shipped"),
          }}
          notes={notes}
        />
      ) : null}

      <div className="board">
        <section className="card panel" aria-labelledby="proof-ledger">
          <PanelHead id="proof-ledger" title={t("proof.ledger")} who={t(SOURCES[receipt.basis === "fixture" ? "fixture" : "ledger"])} />
          <Section title={t("proof.h.invoice")} sources={[ledger.invoice?.source ?? null]}>
            <dl className="facts">
              <div>
                <dt>{t("proof.f.vault")}</dt>
                <dd>
                  {linked ? (
                    <a className="mono" href={explorerContract(receipt.vault)} target="_blank" rel="noopener" title={receipt.vault}>
                      {shorten(receipt.vault, 6)}
                    </a>
                  ) : (
                    <span className="mono">{shorten(receipt.vault, 6)}</span>
                  )}
                </dd>
              </div>
              <div>
                <dt>{t("proof.f.invoice")}</dt>
                <dd className="mono">{invoiceLabel(BigInt(receipt.invoice))}</dd>
              </div>
              <div>
                <dt>{t("proof.f.asset")}</dt>
                <dd className="mono">{code}</dd>
              </div>
              <div>
                <dt>{t("proof.f.status")}</dt>
                <dd>{chip ? <StatusChip kind={chip.kind} label={t(chip.label)} /> : <None t={t} />}</dd>
              </div>
              <div>
                <dt>{t("proof.f.asked")}</dt>
                <dd className="mono">{ledger.invoice === null ? <None t={t} /> : amount(ledger.invoice.asked)}</dd>
              </div>
            </dl>
          </Section>

          <Section title={t("proof.h.payment")} sources={[ledger.invoice?.source ?? null, ...ledger.payments.map((one) => one.source)]}>
            <dl className="facts">
              <div>
                <dt>{t("proof.f.received")}</dt>
                <dd className="mono">{ledger.invoice === null ? <None t={t} /> : amount(ledger.invoice.received)}</dd>
              </div>
              {ledger.payments.map((payment, index) => (
                <div key={index}>
                  <dt>
                    {t("proof.f.payment", { n: index + 1 })} <span className="mono">{amount(payment.amount)}</span>
                  </dt>
                  <dd>{tx(payment.tx)}</dd>
                </div>
              ))}
              {ledger.invoice !== null && ledger.invoice.refunded !== "0" ? (
                <div>
                  <dt>{t("proof.f.refunded")}</dt>
                  <dd className="mono">{amount(ledger.invoice.refunded)}</dd>
                </div>
              ) : null}
            </dl>
            {ledger.payments.length === 0 ? <p className="invoice__fine">{t("proof.payments.none")}</p> : null}
            {/* Said once: when the settlement came from the recording too, its note below says it for both. */}
            {ledger.payments.some((payment) => payment.source === "recorded") && note !== "proof.recorded" ? <p className="invoice__fine">{t("proof.recorded")}</p> : null}
            {ledger.invoice !== null && BigInt(ledger.invoice.received) > BigInt(ledger.invoice.asked) ? (
              <p className="invoice__fine">{t("proof.over", { over: amount((BigInt(ledger.invoice.received) - BigInt(ledger.invoice.asked)).toString()) })}</p>
            ) : null}
          </Section>

          <Section title={t("proof.h.payout")} sources={[ledger.settlement?.source ?? null]}>
            <dl className="facts">
              <div>
                <dt>{t("proof.f.net")}</dt>
                <dd className="mono">{ledger.settlement === null ? <None t={t} /> : amount(ledger.settlement.net)}</dd>
              </div>
              <div>
                <dt>{t("proof.f.payoutTo")}</dt>
                <dd className="mono">{ledger.settlement === null ? <None t={t} /> : shorten(ledger.settlement.payout, 4)}</dd>
              </div>
            </dl>
          </Section>

          <Section title={t("proof.h.fee")} sources={[ledger.settlement?.source ?? null]}>
            <dl className="facts">
              <div>
                <dt>{t("proof.f.fee")}</dt>
                <dd className="mono">{ledger.settlement === null ? <None t={t} /> : amount(ledger.settlement.fee)}</dd>
              </div>
              <div>
                <dt>{t("proof.f.rate")}</dt>
                <dd className="mono">{ledger.feeBps === null ? <None t={t} /> : `${ledger.feeBps / 100}%`}</dd>
              </div>
            </dl>
          </Section>

          <Section title={t("proof.h.settlement")} sources={[ledger.settlement?.source ?? null]}>
            <dl className="facts">
              <div>
                <dt>{t("proof.f.tx")}</dt>
                <dd>{ledger.settlement === null ? <None t={t} /> : tx(ledger.settlement.tx)}</dd>
              </div>
              <div>
                <dt>{t("proof.f.paidAt")}</dt>
                <dd>{ledger.settlement === null ? <None t={t} /> : time(ledger.settlement.paidAt)}</dd>
              </div>
            </dl>
            {note === null ? null : <p className="invoice__fine">{t(note)}</p>}
          </Section>
        </section>

        <div className="lab__stack">
          <section className="card panel" aria-labelledby="proof-merchant">
            <PanelHead id="proof-merchant" title={t("proof.merchant")} who={t(SOURCES.merchant)} />
            {merchant === null ? (
              <Message title={t("proof.merchant.none")} detail={t("proof.merchant.none.fine")} />
            ) : (
              <>
                <p className="panel__lede">{t("proof.merchant.lede", { time: when(lang, Date.parse(merchant.recordedAt), true) })}</p>
                <Section title={t("proof.h.webhook")} sources={["merchant"]}>
                  <dl className="facts">
                    <div>
                      <dt>{t("proof.f.ack")}</dt>
                      <dd>{time(merchant.acknowledgedAt)}</dd>
                    </div>
                    <div>
                      <dt>{t("proof.f.deliveries")}</dt>
                      <dd className="mono">{merchant.deliveries}</dd>
                    </div>
                    <div>
                      <dt>{t("proof.f.event")}</dt>
                      <dd className="mono">{merchant.event === null ? <None t={t} /> : merchant.event.id}</dd>
                    </div>
                    <div>
                      <dt>{t("proof.f.eventTx")}</dt>
                      <dd>{merchant.event === null ? <None t={t} /> : tx(merchant.event.tx)}</dd>
                    </div>
                  </dl>
                  {merchant.review !== null ? <Message kind="warn" className="panel__note" title={t(`shop.review.${merchant.review}`)} /> : null}
                </Section>
                <Section title={t("proof.h.entitlement")} sources={["merchant"]}>
                  <dl className="facts">
                    <div>
                      <dt>{t("proof.f.product")}</dt>
                      <dd>{t(`shop.product.${merchant.product}`)}</dd>
                    </div>
                    <div>
                      <dt>{t("proof.f.orderAsks")}</dt>
                      <dd className="mono">{amount(merchant.asked)}</dd>
                    </div>
                    <div>
                      <dt>{t("shop.state")}</dt>
                      <dd>{t(`shop.state.${merchant.state}`)}</dd>
                    </div>
                    <div>
                      <dt>{t("shop.entitlements")}</dt>
                      <dd className="mono">{merchant.entitlements}</dd>
                    </div>
                    <div>
                      <dt>{t("proof.f.fulfilled")}</dt>
                      <dd>{merchant.fulfilledAt === null ? <None t={t} text="order.none" /> : time(merchant.fulfilledAt)}</dd>
                    </div>
                  </dl>
                  <p className="invoice__fine">{t("proof.rights.note")}</p>
                </Section>
              </>
            )}
          </section>

          <section className="card panel" aria-labelledby="proof-deployment">
            <PanelHead id="proof-deployment" title={t("proof.h.deployment")} />
            {receipt.basis === "fixture" ? (
              <Message title={t("proof.dep.fixture")} />
            ) : (
              <Section title={t("proof.dep.code")} sources={[deployment.runs === null ? null : "ledger", deployment.build === null ? null : "manifest"]}>
                <dl className="facts">
                  <div>
                    <dt>{t("proof.f.runs")}</dt>
                    <dd className="mono" title={deployment.runs ?? undefined}>
                      {deployment.runs === null ? <None t={t} /> : shorten(deployment.runs, 6)}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("proof.f.build")}</dt>
                    <dd className="mono" title={deployment.build ?? undefined}>
                      {deployment.build === null ? <None t={t} text="proof.dep.notListed" /> : shorten(deployment.build, 6)}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("proof.f.kind")}</dt>
                    <dd>
                      {deployment.kind === null ? <None t={t} /> : deployment.kind === "release" ? t("proof.dep.release", { tag: deployment.tag ?? "" }) : t("proof.dep.unattested")}
                    </dd>
                  </div>
                </dl>
                <p className="invoice__fine">{t(deployment.kind === "release" ? "proof.dep.release.fine" : deployment.kind === "unattested" ? "proof.dep.unattested.fine" : "proof.dep.notListed.fine")}</p>
              </Section>
            )}
          </section>
        </div>
      </div>

      <section className="card panel proof__coverage" aria-labelledby="proof-coverage">
        <PanelHead id="proof-coverage" title={t("proof.h.coverage")} />
        <p className="panel__lede">{t("proof.coverage.line", receipt.coverage)}</p>
        {LAYERS.map((layer) =>
          of(layer).length === 0 ? null : (
            <div className="lab__side" key={layer}>
              <h3>
                {t(`proof.layer.${layer}`)}
                <span className="panel__who" data-v={verdictWord(receipt.verdicts[layer], receipt.basis)}>
                  {t(`proof.verdict.${verdictWord(receipt.verdicts[layer], receipt.basis)}`)}
                </span>
              </h3>
              <ul className="proof__checks">
                {of(layer).map((check) => (
                  <CheckLine key={check.key} check={check} />
                ))}
              </ul>
            </div>
          ),
        )}
        {receipt.merchant === null ? <p className="invoice__fine">{t("proof.merchant.none")}</p> : null}
      </section>
    </div>
  );
}

function CheckLine({ check }: { check: Check }) {
  const t = useT();
  return (
    <li data-status={check.status}>
      <span className={`lab__tag ${check.status === "pass" ? "lab__tag--good" : check.status === "mismatch" ? "lab__tag--bad" : ""}`}>{t(`proof.status.${check.status}`)}</span>
      <p>
        {t(`proof.check.${check.key}`)}
        {check.source !== null ? <small> · {t(SOURCES[check.source])}</small> : null}
        {check.status === "mismatch" && check.expected !== null && check.found !== null ? (
          <small className="proof__diff">{t("proof.diff", { expected: check.expected, found: check.found })}</small>
        ) : check.status === "mismatch" && check.found !== null ? (
          <small className="proof__diff">{check.found}</small>
        ) : null}
        {check.why !== null && check.status !== "mismatch" ? <small className="proof__why">{t(`proof.why.${check.why}`)}</small> : null}
      </p>
    </li>
  );
}
