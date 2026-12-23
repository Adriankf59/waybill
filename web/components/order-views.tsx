"use client";
// One order shown from its two sides: what the customer sees, and what the
// shop's own back office would show. Both are drawn from one `OrderModel`
// (`lib/order.ts`), so a status cannot differ between them.
//
// The same pieces serve the live order page of the demo shop and the
// recovery lab's replay. What only one of them has (a pay button, links to
// an explorer, the webhook as it arrived) comes in through a slot; what the
// order's state is comes from the model alone.
import { useState, type ReactNode } from "react";

import { drawingOf } from "../../packages/shop/src/goods.ts";
import { useT } from "../hooks/language.tsx";
import { money } from "../lib/format.ts";
import type { LedgerStatus, Mark, OrderModel, StepKey } from "../lib/order.ts";
import { Message, Spinner, StatusChip } from "./ui.tsx";

type T = ReturnType<typeof useT>;

/** A product's drawing as an image address. The drawings are this repo's own files, not anything read at run time. */
export function artOf(product: string): string | undefined {
  const drawing = drawingOf(product);
  return drawing === null ? undefined : `data:image/svg+xml;utf8,${encodeURIComponent(drawing)}`;
}

export function PanelHead({ id, who, title }: { id: string; who?: string; title: string }) {
  return (
    <div className="panel__head">
      <h2 id={id}>{title}</h2>
      {who ? <span className="panel__who">{who}</span> : null}
    </div>
  );
}

const CHIPS: Record<LedgerStatus, { kind: string; label: string }> = {
  awaiting: { kind: "awaiting", label: "status.awaitingPayment" },
  partial: { kind: "partial", label: "status.partial" },
  paid: { kind: "paid", label: "status.paid" },
  expired: { kind: "expired", label: "status.expired" },
  cancelled: { kind: "cancelled", label: "status.cancelled" },
  refunded: { kind: "cancelled", label: "status.refunded" },
};

/* ------------------------------------------------------------------ timeline */

/**
 * The five steps of an order, marked from the model. The caller says what
 * stands under each step: on a live order the transactions, in a replay the
 * amounts of the recording.
 */
export function OrderTimeline({
  model,
  title,
  who,
  note,
  titles,
  notes,
}: {
  /** Only the steps are read: an order's model, or a public receipt that carries them. */
  model: Pick<OrderModel, "timeline">;
  title: string;
  who: string;
  note?: string;
  titles: Record<StepKey, string>;
  notes: Partial<Record<StepKey, ReactNode>>;
}) {
  // Old style sheets know "done", "now" and "todo"; the two others are drawn as their own.
  const marks: Record<Mark, string> = { done: "done", now: "now", todo: "todo", fail: "fail", ended: "ended" };
  return (
    <section className="card panel view__steps" aria-labelledby="order-steps" aria-live="polite">
      <PanelHead id="order-steps" who={who} title={title} />
      {note ? <p className="panel__lede">{note}</p> : null}
      <ol className="progress steps steps--row">
        {model.timeline.map((item) => (
          <li key={item.key} data-p={marks[item.mark]}>
            <span>{titles[item.key]}</span>
            {notes[item.key] ? <small>{notes[item.key]}</small> : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

/* --------------------------------------------------------------- both views */

/**
 * The two views side by side. On a narrow screen one is shown at a time,
 * chosen with two buttons; both stay in the page, so a change on the side
 * that is not shown is there when it is switched to.
 */
export function OrderViews({ customer, merchant }: { customer: ReactNode; merchant: ReactNode }) {
  const t = useT();
  const [show, setShow] = useState<"customer" | "merchant">("customer");
  return (
    <div className="views" data-show={show}>
      <div className="seg views__switch" role="group" aria-label={t("views.switch")}>
        <button type="button" aria-pressed={show === "customer"} onClick={() => setShow("customer")}>
          {t("views.customer")}
        </button>
        <button type="button" aria-pressed={show === "merchant"} onClick={() => setShow("merchant")}>
          {t("views.merchant")}
        </button>
      </div>
      <div className="board">
        {customer}
        {merchant}
      </div>
    </div>
  );
}

/** The amounts a message may name, from the model. */
function varsOf(model: OrderModel, asset: string) {
  return {
    asset,
    asked: money(model.shop.asked),
    received: money(model.ledger?.received ?? 0n),
    // In a replay the tries that stopped in front of the shop; on a live order the ones its server turned away.
    missed: model.sender?.missed ?? model.shop.refused,
  };
}

/* ----------------------------------------------------------------- customer */

/**
 * What the customer sees: the thing bought, where the payment stands, and
 * whether the file can be had. Nothing of the shop's own: no webhook, no
 * count of deliveries, no fee.
 *
 * `pay` is the live page's payment block. `file` is where the file is
 * fetched once it is released; a replay passes none, and its button is
 * drawn switched off.
 */
export function CustomerView({
  model,
  product,
  asset,
  who,
  pay,
  file,
  replay = false,
}: {
  model: OrderModel;
  product: string;
  asset: string;
  who: string;
  pay?: ReactNode;
  file?: string | null;
  replay?: boolean;
}) {
  const t = useT();
  // To the customer an order that took the shop three tries is an order that arrived.
  const stage = model.stage === "recovered" ? "fulfilled" : model.stage;
  // A first reading that is still on its way is no trouble, and is not drawn as one.
  const kind = stage === "fulfilled" ? "good" : stage === "review" || stage === "expired" || stage === "cancelled" || stage === "unknown" ? "warn" : "";
  const fine = t(`order.c.${stage}.fine`, varsOf(model, asset));
  const released = model.access === "released";
  return (
    <section className="card panel view view--customer" aria-labelledby="view-customer" aria-live="polite">
      <PanelHead id="view-customer" who={who} title={t("views.customer")} />
      <div className="panel__item">
        <img alt="" src={artOf(product)} />
        <span>
          <b>{t(`shop.product.${product}`)}</b>
          <small>{t("shop.file")}</small>
        </span>
        <p>
          {money(model.shop.asked)} <small>{asset}</small>
        </p>
      </div>
      <Message kind={kind} title={t(`order.c.${stage}`)} detail={fine} />
      {pay}
      <div className="panel__ship view__file" data-access={model.access}>
        <p className="view__label">
          <span>{t("order.file")}</span>
          <span className={`lab__tag ${released ? "lab__tag--good" : ""}`}>{t(released ? "order.file.released" : "order.file.locked")}</span>
        </p>
        {released && !replay && file ? (
          <>
            <a className="btn btn--blue" href={file} download>
              <DownloadIcon />
              <span>{t("shop.download")}</span>
            </a>
            <p className="invoice__fine">{t("shop.downloadFine")}</p>
          </>
        ) : released ? (
          <>
            {/* Not a link: a replay has no file to serve, and must not look as if it had. */}
            <span className="btn btn--blue" aria-disabled="true">
              <DownloadIcon />
              <span>{t("shop.download")}</span>
            </span>
            <p className="invoice__fine">{t("order.file.replay")}</p>
          </>
        ) : (
          <p className="invoice__fine">{t("order.file.wait")}</p>
        )}
      </div>
    </section>
  );
}

const DownloadIcon = () => (
  <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
    <path d="M7 1v8M3.5 6 7 9.5 10.5 6M2 12.5h10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/* ----------------------------------------------------------------- merchant */

function Group({ title, tag, children }: { title: string; tag: string; children: ReactNode }) {
  return (
    <div className="lab__side">
      <h3>
        {title}
        <span className="panel__who">{tag}</span>
      </h3>
      {children}
    </div>
  );
}

const None = ({ t, reading }: { t: T; reading?: boolean }) => (reading ? <Spinner /> : <span className="facts__none">{t("order.none")}</span>);

/**
 * What the shop's back office would show: what the vault settled and paid
 * out, whether the notification arrived, and what the order is entitled to.
 *
 * `ledgerTag` and `shopTag` say where each group's facts come from. The
 * slots add what only one caller has: `ledgerRows` and `accessRows` more
 * facts, `reading` that the payout is still being read, `more` anything
 * below.
 */
export function MerchantView({
  model,
  asset,
  who,
  note,
  ledgerTag,
  shopTag,
  ledgerRows,
  ledgerNotes,
  accessRows,
  reading = false,
  more,
}: {
  model: OrderModel;
  asset: string;
  who: string;
  note: string;
  ledgerTag: string;
  shopTag: string;
  ledgerRows?: ReactNode;
  ledgerNotes?: ReactNode;
  accessRows?: ReactNode;
  reading?: boolean;
  more?: ReactNode;
}) {
  const t = useT();
  const { ledger, shop, stage } = model;
  const vars = varsOf(model, asset);
  const kind = stage === "fulfilled" || stage === "recovered" ? "good" : stage === "paid_pending" || stage === "review" || stage === "unknown" ? "warn" : "";
  const hook = shop.state === "retrying" ? (shop.refused > 0 ? "refused" : "retrying") : shop.review !== null ? "review" : shop.taken ? "received" : "none";
  const chip = ledger === null ? null : CHIPS[ledger.status];
  return (
    <section className="card panel view view--merchant" aria-labelledby="view-merchant" aria-live="polite">
      <PanelHead id="view-merchant" who={who} title={t("views.merchant")} />
      <p className="panel__lede">{note}</p>
      <Message kind={kind} title={t(`order.m.${stage}`, vars)} />

      <Group title={t("order.settlement")} tag={ledgerTag}>
        {ledger === null ? (
          <Message
            kind={model.ledgerGap === "reading" ? "" : "warn"}
            title={t(model.ledgerGap === "other-invoice" ? "order.otherInvoice" : model.ledgerGap === "reading" ? "order.reading" : "order.unread")}
          />
        ) : (
          <dl className="facts">
            <div>
              <dt>{t("order.ledger.invoice")}</dt>
              <dd>{chip ? <StatusChip kind={chip.kind} label={t(chip.label)} /> : null}</dd>
            </div>
            <div>
              <dt>{t("order.ledger.asked")}</dt>
              <dd className="mono">
                {money(ledger.asked)} {asset}
              </dd>
            </div>
            <div>
              <dt>{t("order.ledger.received")}</dt>
              <dd className="mono">
                {money(ledger.received)} {asset}
              </dd>
            </div>
            <div>
              <dt>{t("order.ledger.net")}</dt>
              <dd className="mono">{ledger.settlement === null ? <None t={t} reading={reading} /> : `${money(ledger.settlement.net)} ${asset}`}</dd>
            </div>
            <div>
              <dt>{t("order.ledger.fee")}</dt>
              <dd className="mono">{ledger.settlement === null ? <None t={t} reading={reading} /> : `${money(ledger.settlement.fee)} ${asset}`}</dd>
            </div>
            {ledgerRows}
          </dl>
        )}
        {model.amountsDiffer && ledger !== null ? (
          <Message kind="warn" className="panel__note" title={t("order.amountsDiffer", { ledger: money(ledger.asked), shop: money(shop.asked), asset })} />
        ) : null}
        {model.paidOver !== null ? (
          <Message
            className="panel__note"
            title={t("shop.paidOver", { received: money((ledger?.received ?? shop.told?.received) ?? 0n), asked: money((ledger?.asked ?? shop.told?.asked) ?? 0n), asset })}
          />
        ) : null}
        {ledgerNotes}
      </Group>

      <Group title={t("order.webhook")} tag={shopTag}>
        <dl className="facts">
          <div>
            <dt>{t("order.hook.state")}</dt>
            <dd>{t(`order.hook.${hook}`)}</dd>
          </div>
          <div>
            <dt>{t("shop.deliveries")}</dt>
            <dd className="mono">{shop.received}</dd>
          </div>
        </dl>
        {shop.state === "retrying" ? <Message kind="warn" className="panel__note" title={t(shop.refused > 0 ? "shop.refused" : "shop.retrying")} /> : null}
        {shop.review !== null ? <Message kind="warn" className="panel__note" title={t(`shop.review.${shop.review}`)} /> : null}
      </Group>

      <Group title={t("order.access")} tag={shopTag}>
        <dl className="facts">
          <div>
            <dt>{t("shop.state")}</dt>
            <dd>{t(`shop.state.${shop.state}`)}</dd>
          </div>
          <div>
            <dt>{t("shop.entitlements")}</dt>
            <dd className="mono">{shop.rights}</dd>
          </div>
          {accessRows}
        </dl>
      </Group>
      {more}
    </section>
  );
}
