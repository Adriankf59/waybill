"use client";
// A public receipt, drawn. Everything on it comes from one `PublicReceipt`
// (`lib/proof.ts`): the same object the JSON export writes and the print
// view prints, so the three cannot show different things.
//
// Each column says where it was read from, and a group of facts says so again
// only when it came from somewhere else: the service's recording of events the
// RPC no longer serves, or Horizon. A value that was not read is said to be
// unavailable; none is filled in. Each layer says how old it is (the ledger
// read again, the merchant's record a snapshot) and, when it is not verified,
// why, from the receipt alone (`partialReasons`).
//
// `PublishedView` is what stands here before there is a receipt: what the proof
// itself says, with no verdict on it.
import type { ReactNode } from "react";

import { useLanguage, useT } from "../hooks/language.tsx";
import { assetOf, chain, explorerContract, explorerTx, HORIZON } from "../lib/config.ts";
import { money } from "../lib/format.ts";
import type { StepKey } from "../lib/order.ts";
import {
  horizonAgrees,
  layerCoverage,
  onlySignatureLeft,
  partialReasons,
  settlementNote,
  stampOf,
  type Check,
  type HorizonLine,
  type Layer,
  type MerchantRecord,
  type PublicReceipt,
  type PublishedRecord,
  type ReceiptVerdict,
  type Source,
} from "../lib/proof.ts";
import { invoiceLabel, shorten, when } from "../lib/ui.ts";
import { OrderTimeline, PanelHead } from "./order-views.tsx";
import { Message, StatusChip } from "./ui.tsx";

type T = ReturnType<typeof useT>;

/** Where a group of facts can come from: a check's own sources, and testnet's other public server beside them. */
type From = Source | "horizon";
const SOURCES: Record<From, string> = {
  ledger: "proof.src.ledger",
  recorded: "proof.src.recorded",
  merchant: "proof.src.merchant",
  fixture: "proof.src.fixture",
  manifest: "proof.src.manifest",
  horizon: "proof.src.horizon",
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

/* ---------------------------------------------------------- the three verdicts */

/**
 * The three layers' verdicts, each as a word and what the word means. The colour repeats the word; it does
 * not carry it. Each says how old its evidence is, and a layer that is not verified says why. One that lacks
 * nothing but the release's signature says how many checks it made and what the last one needs: it is as
 * partial as before, and nothing in it failed. A difference is said by the check that found it, below. With no
 * merchant's record there was nothing of that layer to check: its card says so and has no verdict on it.
 */
export function Verdicts({ receipt }: { receipt: PublicReceipt }) {
  const t = useT();
  const { lang } = useLanguage();
  const time = (iso: string) => when(lang, Date.parse(iso), true);
  return (
    <dl className="proof__verdicts">
      {LAYERS.map((layer) => {
        if (layer === "merchant" && receipt.merchant === null) {
          return (
            <div className="card" key={layer} data-layer={layer}>
              <dt>{t("proof.layer.merchant")}</dt>
              <dd>
                <b aria-hidden="true">—</b>
                <small>{t("proof.merchant.none")}</small>
              </dd>
            </div>
          );
        }
        const word = verdictWord(receipt.verdicts[layer], receipt.basis);
        const stamp = stampOf(receipt, layer);
        const signature = onlySignatureLeft(receipt, layer);
        const reasons = !signature && (word === "PARTIAL" || word === "UNAVAILABLE") ? partialReasons(receipt, layer) : [];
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
              <b data-v={word} data-left={signature ? "signature" : undefined}>
                {signature ? t("proof.left.count", { ...layerCoverage(receipt, layer) }) : t(`proof.verdict.${word}`)}
              </b>
              <small>{t(signature ? "proof.left.signature" : `proof.verdict.${word}.fine`)}</small>
              {reasons.map((reason) => (
                <small className="proof__why" data-reason={reason.key} key={`${reason.key} ${JSON.stringify(reason.values)}`}>
                  {t(reason.key, { ...reason.values, at: reason.at === null ? "" : time(reason.at) })}
                </small>
              ))}
              {/* Beside a ledger that rests on the recording: what a server nobody here runs still shows of the same transactions. */}
              {layer === "ledger" && (word === "PARTIAL" || word === "UNAVAILABLE") && horizonAgrees(receipt) ? <small className="proof__why">{t("proof.horizon.card")}</small> : null}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/* ----------------------------------------------------------------- the pieces */

const None = ({ t, text = "proof.unavailable" }: { t: T; text?: string }) => <span className="facts__none">{t(text)}</span>;

/** How one invoice's amounts, times and transactions are written, for a receipt and for a published record alike. */
function useWords(of: Pick<PublicReceipt, "basis" | "network" | "vault" | "asset" | "merchant">) {
  const t = useT();
  const { lang } = useLanguage();
  const code = assetOf(of.asset)?.code ?? of.merchant?.currency ?? shorten(of.asset, 4);
  // An explorer is linked only for what is on the network this site reads. A fixture has nothing to link to.
  const linked = of.basis === "testnet" && of.network === chain.networkPassphrase;
  const date = (iso: string) => when(lang, Date.parse(iso), true);
  return {
    t,
    code,
    date,
    units: (amount: string) => money(BigInt(amount)),
    amount: (amount: string) => `${money(BigInt(amount))} ${code}`,
    time: (iso: string | null) => (iso === null ? <None t={t} /> : date(iso)),
    tx: (hash: string | null) =>
      hash === null ? (
        <None t={t} text={of.basis === "fixture" ? "proof.noTx" : "proof.unavailable"} />
      ) : linked ? (
        <a className="mono" href={explorerTx(hash)} target="_blank" rel="noopener" title={hash}>
          {shorten(hash, 6)}
        </a>
      ) : (
        <span className="mono">{shorten(hash, 6)}</span>
      ),
    vault: linked ? (
      <a className="mono" href={explorerContract(of.vault)} target="_blank" rel="noopener" title={of.vault}>
        {shorten(of.vault, 6)}
      </a>
    ) : (
      <span className="mono">{shorten(of.vault, 6)}</span>
    ),
  };
}
type Words = ReturnType<typeof useWords>;

const Fact = ({ name, mono = false, children }: { name: ReactNode; mono?: boolean; children: ReactNode }) => (
  <div>
    <dt>{name}</dt>
    <dd className={mono ? "mono" : undefined}>{children}</dd>
  </div>
);

/** A group of facts. It names its sources only when they are not, all of them, the one its column is already labelled with. */
function Section({ title, sources, column = null, children }: { title: string; sources: (From | null)[]; column?: From | null; children: ReactNode }) {
  const t = useT();
  const named = [...new Set(sources.filter((source): source is From => source !== null))];
  const labels = named.every((source) => source === column) ? [] : named;
  return (
    <div className="lab__side">
      <h3>
        {title}
        {labels.map((source) => (
          <span className="panel__who" data-src={source} key={source}>
            {t(SOURCES[source])}
          </span>
        ))}
      </h3>
      {children}
    </div>
  );
}

/* --------------------------------------------------------------- the receipt */

export function ReceiptView({ receipt }: { receipt: PublicReceipt }) {
  const words = useWords(receipt);
  const { t, code, units } = words;
  const { ledger, merchant } = receipt;
  const asked = merchant?.asked ?? ledger.invoice?.asked ?? null;

  const notes: Partial<Record<StepKey, ReactNode>> = {
    opened: asked === null ? "" : t("lab.step.openedSub", { amount: units(asked), asset: code }),
    payment: ledger.invoice === null ? "" : t("lab.step.paymentSub", { amount: units(ledger.invoice.received), asset: code }),
    settled: ledger.settlement === null ? "" : t("lab.step.settledSub", { net: units(ledger.settlement.net), asset: code, fee: units(ledger.settlement.fee) }),
    webhook: merchant?.acknowledgedAt == null ? "" : words.date(merchant.acknowledgedAt),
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
        <LedgerPanel receipt={receipt} words={words} />
        <div className="lab__stack">
          <MerchantPanel merchant={merchant} words={words} lede="proof.merchant.lede" />
          <DeploymentPanel receipt={receipt} t={t} />
        </div>
      </div>

      <Coverage receipt={receipt} />
    </div>
  );
}

function LedgerPanel({ receipt, words }: { receipt: PublicReceipt; words: Words }) {
  const { t, amount, time, tx } = words;
  const { ledger } = receipt;
  const column: From = receipt.basis === "fixture" ? "fixture" : "ledger";
  const chip = ledger.invoice === null ? null : STATUS_CHIPS[ledger.invoice.status];
  // Under the settlement: that it came from the recording, or why a paid invoice's could not be shown.
  const note = settlementNote(receipt);
  const over = ledger.invoice === null ? 0n : BigInt(ledger.invoice.received) - BigInt(ledger.invoice.asked);
  // Horizon's lines start with the transfers that have a transaction to ask about (`withHorizon`), and each keeps the number it has in the list of payments.
  const numbers = ledger.payments.flatMap((payment, index) => (payment.tx === null ? [] : [index + 1]));
  return (
    <section className="card panel" aria-labelledby="proof-ledger">
      <PanelHead id="proof-ledger" title={t("proof.ledger")} who={t(SOURCES[column])} />
      <Section title={t("proof.h.invoice")} sources={[ledger.invoice?.source ?? null]} column={column}>
        <dl className="facts">
          <Fact name={t("proof.f.vault")}>{words.vault}</Fact>
          <Fact name={t("proof.f.invoice")} mono>
            {invoiceLabel(BigInt(receipt.invoice))}
          </Fact>
          <Fact name={t("proof.f.asset")} mono>
            {words.code}
          </Fact>
          <Fact name={t("proof.f.status")}>{chip ? <StatusChip kind={chip.kind} label={t(chip.label)} /> : <None t={t} />}</Fact>
          <Fact name={t("proof.f.asked")} mono>
            {ledger.invoice === null ? <None t={t} /> : amount(ledger.invoice.asked)}
          </Fact>
        </dl>
      </Section>

      <Section title={t("proof.h.payment")} sources={[ledger.invoice?.source ?? null, ...ledger.payments.map((one) => one.source)]} column={column}>
        <dl className="facts">
          <Fact name={t("proof.f.received")} mono>
            {ledger.invoice === null ? <None t={t} /> : amount(ledger.invoice.received)}
          </Fact>
          {ledger.payments.map((payment, index) => (
            <Fact
              key={index}
              name={
                <>
                  {t("proof.f.payment", { n: index + 1 })} <span className="mono">{amount(payment.amount)}</span>
                </>
              }
            >
              {tx(payment.tx)}
            </Fact>
          ))}
          {ledger.invoice !== null && ledger.invoice.refunded !== "0" ? (
            <Fact name={t("proof.f.refunded")} mono>
              {amount(ledger.invoice.refunded)}
            </Fact>
          ) : null}
        </dl>
        {ledger.payments.length === 0 ? <p className="invoice__fine">{t("proof.payments.none")}</p> : null}
        {/* Said once: when the settlement came from the recording too, its note below says it for both. */}
        {ledger.payments.some((payment) => payment.source === "recorded") && note !== "proof.recorded" ? <p className="invoice__fine">{t("proof.recorded")}</p> : null}
        {over > 0n ? <p className="invoice__fine">{t("proof.over", { over: amount(over.toString()) })}</p> : null}
      </Section>

      <Section title={t("proof.h.payout")} sources={[ledger.settlement?.source ?? null]} column={column}>
        <dl className="facts">
          <Fact name={t("proof.f.net")} mono>
            {ledger.settlement === null ? <None t={t} /> : amount(ledger.settlement.net)}
          </Fact>
          <Fact name={t("proof.f.payoutTo")} mono>
            {ledger.settlement === null ? <None t={t} /> : shorten(ledger.settlement.payout, 4)}
          </Fact>
        </dl>
      </Section>

      <Section title={t("proof.h.fee")} sources={[ledger.settlement?.source ?? null]} column={column}>
        <dl className="facts">
          <Fact name={t("proof.f.fee")} mono>
            {ledger.settlement === null ? <None t={t} /> : amount(ledger.settlement.fee)}
          </Fact>
          <Fact name={t("proof.f.rate")} mono>
            {ledger.feeBps === null ? <None t={t} /> : `${ledger.feeBps / 100}%`}
          </Fact>
        </dl>
      </Section>

      <Section title={t("proof.h.settlement")} sources={[ledger.settlement?.source ?? null]} column={column}>
        <dl className="facts">
          <Fact name={t("proof.f.tx")}>{ledger.settlement === null ? <None t={t} /> : tx(ledger.settlement.tx)}</Fact>
          <Fact name={t("proof.f.paidAt")}>{ledger.settlement === null ? <None t={t} /> : time(ledger.settlement.paidAt)}</Fact>
        </dl>
        {note === null ? null : <p className="invoice__fine">{t(note)}</p>}
      </Section>

      {receipt.horizon === null ? null : (
        <Section title={t("proof.h.horizon")} sources={["horizon"]} column={column}>
          <ul className="proof__checks">
            {receipt.horizon.transactions.map((line, index) => (
              <HorizonCheck key={`${line.of} ${index}`} line={line} n={numbers[index] ?? index + 1} words={words} />
            ))}
          </ul>
          <p className="invoice__fine proof__second">{t("proof.horizon.fine")}</p>
        </Section>
      )}
    </section>
  );
}

const statusTag = (status: Check["status"]) => (status === "pass" ? "lab__tag--good" : status === "mismatch" ? "lab__tag--bad" : "");

/** What a transaction moved, by which one it is. Of the one only the shop's record names, nothing says where its money was to go. */
const MOVED: Record<HorizonLine["of"], string> = { payment: "proof.horizon.toInvoice", settlement: "proof.horizon.toPayout", event: "proof.horizon.outOfVault" };

/** One side of a difference with Horizon, in the reader's language. Amounts, times and a hash are written the same in both. */
function sideOf(t: T, differs: HorizonLine["differs"], said: string): string {
  if (differs === "result") return t(`proof.horizon.result.${said}`);
  if (differs === "ledger") return t("proof.horizon.inLedger", { ledger: said });
  if (differs === "missing") return said === "none" ? t("proof.horizon.missing") : shorten(said, 6);
  return said;
}

/** One transaction as Horizon has it: which one, whether it agrees, what Horizon shows, and Horizon's own record of it for whoever wants to look. */
function HorizonCheck({ line, n, words }: { line: HorizonLine; n: number; words: Words }) {
  const { t, amount } = words;
  const what = t(`proof.horizon.${line.of}`, { n });
  const where = { what, ledger: line.ledger ?? "", time: line.closedAt === null ? "" : words.date(line.closedAt) };
  return (
    <li data-status={line.status} data-horizon={line.of}>
      <span className={`lab__tag ${statusTag(line.status)}`}>{t(`proof.status.${line.status}`)}</span>
      <p>
        {line.successful === null ? what : t(line.successful ? "proof.horizon.succeeded" : "proof.horizon.failed", where)}
        {line.amount === null ? null : ` ${t(MOVED[line.of], { amount: amount(line.amount), fee: amount(line.fee ?? "0") })}`}
        {line.status === "mismatch" && line.expected !== null && line.found !== null ? (
          <small className="proof__diff" title={line.differs === "missing" ? line.tx : undefined}>
            {t("proof.diff", { expected: sideOf(t, line.differs, line.expected), found: sideOf(t, line.differs, line.found) })}
          </small>
        ) : line.why !== null ? (
          <small className="proof__why">{t(`proof.horizon.${line.why}`)}</small>
        ) : null}
        {line.successful === null ? null : (
          <small className="proof__why">
            <a href={`${HORIZON}/transactions/${line.tx}`} target="_blank" rel="noopener" title={line.tx}>
              {t("proof.horizon.record")}
            </a>
          </small>
        )}
      </p>
    </li>
  );
}

/** The shop's record. The same panel before the ledger was read and after: the record is a copy either way, and `lede` says which it is. */
function MerchantPanel({ merchant, words, lede }: { merchant: MerchantRecord | null; words: Words; lede: "proof.merchant.lede" | "proof.merchant.lede.unread" }) {
  const { t, amount, date, time, tx } = words;
  return (
    <section className="card panel" aria-labelledby="proof-merchant">
      <PanelHead id="proof-merchant" title={t("proof.merchant")} />
      {merchant === null ? (
        <Message title={t("proof.merchant.none")} detail={t("proof.merchant.none.fine")} />
      ) : (
        <>
          <p className="panel__lede">{t(lede, { time: date(merchant.recordedAt) })}</p>
          <Section title={t("proof.h.webhook")} sources={["merchant"]} column="merchant">
            <dl className="facts">
              <Fact name={t("proof.f.ack")}>{time(merchant.acknowledgedAt)}</Fact>
              <Fact name={t("proof.f.deliveries")} mono>
                {merchant.deliveries}
              </Fact>
              <Fact name={t("proof.f.event")} mono>
                {merchant.event === null ? <None t={t} /> : merchant.event.id}
              </Fact>
              <Fact name={t("proof.f.eventTx")}>{merchant.event === null ? <None t={t} /> : tx(merchant.event.tx)}</Fact>
            </dl>
            {merchant.review !== null ? <Message kind="warn" className="panel__note" title={t(`shop.review.${merchant.review}`)} /> : null}
          </Section>
          <Section title={t("proof.h.entitlement")} sources={["merchant"]} column="merchant">
            <dl className="facts">
              <Fact name={t("proof.f.product")}>{t(`shop.product.${merchant.product}`)}</Fact>
              <Fact name={t("proof.f.orderAsks")} mono>
                {amount(merchant.asked)}
              </Fact>
              <Fact name={t("shop.state")}>{t(`shop.state.${merchant.state}`)}</Fact>
              <Fact name={t("shop.entitlements")} mono>
                {merchant.entitlements}
              </Fact>
              <Fact name={t("proof.f.fulfilled")}>{merchant.fulfilledAt === null ? <None t={t} text="order.none" /> : time(merchant.fulfilledAt)}</Fact>
            </dl>
            <p className="invoice__fine">{t("proof.rights.note")}</p>
          </Section>
        </>
      )}
    </section>
  );
}

function DeploymentPanel({ receipt, t }: { receipt: PublicReceipt; t: T }) {
  const { deployment } = receipt;
  return (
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
            <Fact name={t("proof.f.kind")}>
              {deployment.kind === null ? <None t={t} /> : deployment.kind === "release" ? t("proof.dep.release", { tag: deployment.tag ?? "" }) : t("proof.dep.unattested")}
            </Fact>
          </dl>
          <p className="invoice__fine">{t(deployment.kind === "release" ? "proof.dep.release.fine" : deployment.kind === "unattested" ? "proof.dep.unattested.fine" : "proof.dep.notListed.fine")}</p>
        </Section>
      )}
    </section>
  );
}

/** Every check, by layer, with the layer's word beside it as its card gives it. */
function Coverage({ receipt }: { receipt: PublicReceipt }) {
  const t = useT();
  const of = (layer: Layer) => receipt.checks.filter((check) => check.layer === layer);
  return (
    <section className="card panel proof__coverage" aria-labelledby="proof-coverage">
      <PanelHead id="proof-coverage" title={t("proof.h.coverage")} />
      <p className="panel__lede">
        {t("proof.coverage.line", { ...receipt.coverage })}
        {receipt.coverage.horizonDiffers > 0 ? ` ${t("proof.coverage.horizon", { count: receipt.coverage.horizonDiffers })}` : null}
      </p>
      {LAYERS.map((layer) => {
        const word = verdictWord(receipt.verdicts[layer], receipt.basis);
        const signature = onlySignatureLeft(receipt, layer);
        return of(layer).length === 0 ? null : (
          <div className="lab__side" key={layer}>
            <h3>
              {t(`proof.layer.${layer}`)}
              <span className="panel__who" data-v={word} data-left={signature ? "signature" : undefined}>
                {signature ? t("proof.left.count", { ...layerCoverage(receipt, layer) }) : t(`proof.verdict.${word}`)}
              </span>
            </h3>
            <ul className="proof__checks">
              {of(layer).map((check) => (
                <CheckLine key={check.key} check={check} />
              ))}
            </ul>
          </div>
        );
      })}
      {receipt.merchant === null ? <p className="invoice__fine">{t("proof.merchant.none")}</p> : null}
    </section>
  );
}

function CheckLine({ check }: { check: Check }) {
  const t = useT();
  return (
    <li data-status={check.status}>
      <span className={`lab__tag ${statusTag(check.status)}`}>{t(`proof.status.${check.status}`)}</span>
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

/* -------------------------------------------------- before the ledger is read */

/**
 * What the proof itself says of the invoice and its payment, as facts under
 * no verdict. The amounts and the transaction are the ones the shop's record
 * names. A proof of the ledger alone names an invoice and nothing more.
 */
export function PublishedFacts({ record }: { record: PublishedRecord }) {
  const words = useWords(record);
  const { t, amount, time, tx } = words;
  const event = record.merchant?.event ?? null;
  return (
    <>
      <dl className="facts">
        <Fact name={t("proof.f.vault")}>{words.vault}</Fact>
        <Fact name={t("proof.f.invoice")} mono>
          {invoiceLabel(BigInt(record.invoice))}
        </Fact>
        {event === null ? (
          <Fact name={t("proof.f.asset")} mono>
            {words.code}
          </Fact>
        ) : (
          <>
            <Fact name={t("proof.f.asked")} mono>
              {amount(event.asked)}
            </Fact>
            <Fact name={t("proof.f.net")} mono>
              {amount(event.net)}
            </Fact>
            <Fact name={t("proof.f.fee")} mono>
              {amount(event.fee)}
            </Fact>
            <Fact name={t("proof.h.settlement")}>{tx(event.tx)}</Fact>
            <Fact name={t("proof.f.paidAt")}>{time(event.paidAt)}</Fact>
          </>
        )}
      </dl>
      {event === null ? <p className="invoice__fine proof__second">{t("proof.published.alone")}</p> : null}
    </>
  );
}

/**
 * The page while the ledger is being read: the published record at once, and
 * no verdict, because nothing has been checked yet. The three cards say what
 * each layer waits for. The merchant's panel is the one the receipt draws:
 * that record is a copy and is not read again.
 */
export function PublishedView({ record }: { record: PublishedRecord }) {
  const words = useWords(record);
  const { t } = words;
  const simulated = record.basis === "fixture";
  return (
    <div className="proof__receipt">
      <dl className="proof__verdicts">
        {LAYERS.map((layer) => (
          <div className="card" key={layer} data-layer={layer}>
            <dt>
              {t(`proof.layer.${layer}`)}
              {layer === "merchant" && record.merchant !== null ? (
                <>
                  {" "}
                  <span className="lab__tag lab__tag--source" data-stamp="snapshot">
                    {t("proof.snapshot", { time: words.date(record.merchant.recordedAt) })}
                  </span>
                </>
              ) : null}
            </dt>
            <dd>
              <b data-waiting="true">{t("proof.waiting")}</b>
              <small>{t(simulated ? "proof.waiting.fixture" : layer === "merchant" && record.merchant === null ? "proof.merchant.none" : `proof.waiting.${layer}`)}</small>
            </dd>
          </div>
        ))}
      </dl>
      <div className="board">
        <section className="card panel" aria-labelledby="proof-published">
          <PanelHead id="proof-published" title={t("proof.published.title")} who={t("proof.src.published")} />
          <PublishedFacts record={record} />
        </section>
        <MerchantPanel merchant={record.merchant} words={words} lede="proof.merchant.lede.unread" />
      </div>
    </div>
  );
}
