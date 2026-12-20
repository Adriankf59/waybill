"use client";
// The demo shop: a storefront, and for each order one page that shows its
// four sides at once: the customer's checkout, the shop's order, the webhook
// the shop's server received, and what Stellar's ledger says.
//
// Each side is read from where it lives. The checkout and the ledger come
// from the vault, by this browser. The order and the webhook come from the
// shop's server. Nothing here decides that an order is paid.
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import { drawingOf } from "../../packages/shop/src/goods.ts";
import { useHydrated } from "../hooks/hydrated.ts";
import { useLanguage, useT } from "../hooks/language.tsx";
import { usePoll } from "../hooks/poll.ts";
import { assetOf, explorerContract, explorerTx } from "../lib/config.ts";
import { money } from "../lib/format.ts";
import {
  downloadUrl,
  loadCatalog,
  loadOrder,
  placeOrder,
  sendForgedWebhook,
  type Catalog,
  type Currency,
  type OrderView,
} from "../lib/shop.ts";
import { invoiceLabel, reason, shorten, when } from "../lib/ui.ts";
import { PayActions, PayDialogs, usePayFlow } from "./pay.tsx";
import { AppHeader, CopyButton, Message, Spinner, StatusChip } from "./ui.tsx";

const CATALOG_POLL_MS = 4000;
const ORDER_POLL_MS = 2500;

/** A product's drawing as an image address. The drawings are this repo's own files, not anything read at run time. */
function artOf(product: string): string | undefined {
  const drawing = drawingOf(product);
  return drawing === null ? undefined : `data:image/svg+xml;utf8,${encodeURIComponent(drawing)}`;
}

/** The order comes from the link, which the server does not have: until hydration only the header is drawn. */
export function ShopPage() {
  return useHydrated() ? <Shop /> : <AppHeader current="shop" />;
}

function Shop() {
  const params = useSearchParams();
  const named = params.get("order");
  const orderId = named !== null && /^[0-9a-f]{32}$/.test(named) ? named : null;
  return (
    <>
      <AppHeader current="shop" />
      {orderId === null ? <Storefront /> : <OrderPage key={orderId} id={orderId} />}
    </>
  );
}

/* --------------------------------------------------------------- storefront */

function Storefront() {
  const t = useT();
  const router = useRouter();
  // Undefined until the shop was asked; null when it did not answer.
  const [catalog, setCatalog] = useState<Catalog | null | undefined>(undefined);
  const [currency, setCurrency] = useState<Currency>("USDC");
  const [buying, setBuying] = useState<string | null>(null);
  const [error, setError] = useState("");

  // Until the shop answers, keep asking: on a first `npm run dev` it is still setting itself up.
  usePoll(async () => setCatalog(await loadCatalog()), CATALOG_POLL_MS, catalog == null);

  const buy = async (product: string) => {
    setError("");
    setBuying(product);
    try {
      const order = await placeOrder(product, currency);
      router.push(`/shop/?order=${order.id}`);
    } catch (failure) {
      setError(reason(failure));
      setBuying(null);
    }
  };

  let body: ReactNode;
  if (catalog === undefined) body = <Message title={t("shop.loading")} />;
  else if (catalog === null) body = <Message kind="warn" title={t("shop.offline")} detail={t("shop.offlineFine")} />;
  else {
    const currencies = (Object.keys(catalog.assets) as Currency[]).filter((code) => catalog.assets[code] !== undefined);
    body = (
      <>
        <div className="shop__bar">
          <h2>{t("shop.forSale")}</h2>
          <div className="shop__payin">
            <span id="shop-payin">{t("shop.payIn")}</span>
            <div className="seg" role="group" aria-labelledby="shop-payin">
              {currencies.map((code) => (
                <button key={code} type="button" aria-pressed={currency === code} disabled={buying !== null} onClick={() => setCurrency(code)}>
                  {code}
                </button>
              ))}
            </div>
          </div>
        </div>
        {error ? <Message kind="bad" title={t("shop.openFailed")} detail={error} /> : null}
        <ul className="goods">
          {catalog.products.map((product) => (
            <li className="card good" key={product.id}>
              <div className="good__art">
                <img alt="" src={artOf(product.id)} />
              </div>
              <h3>{t(`shop.product.${product.id}`)}</h3>
              <p>
                {t(`shop.product.${product.id}.about`)} {t("shop.file")}.
              </p>
              {buying === product.id ? (
                <span className="btn btn--wait">
                  <Spinner />
                  {t("shop.opening")}
                </span>
              ) : (
                <button type="button" className="btn btn--blue" disabled={buying !== null} onClick={() => void buy(product.id)}>
                  {t("shop.buy", { amount: money(BigInt(product.prices[currency])), asset: currency })}
                </button>
              )}
            </li>
          ))}
        </ul>
        <p className="shop__fine">{buying !== null ? t("shop.openingFine") : t("shop.usdcNote")}</p>
        <p className="shop__fine">{t("shop.key", { key: shorten(catalog.checkoutKey, 4) })}</p>
        <p className="shop__fine">
          {t("shop.lab")}{" "}
          <Link className="link" href="/recovery/">
            {t("common.recovery")}
          </Link>
        </p>
      </>
    );
  }

  return (
    <main className="shop">
      <header className="shop__head">
        <h1>{t("shop.title")}</h1>
        <p>{t("shop.lede")}</p>
      </header>
      {body}
    </main>
  );
}

/* -------------------------------------------------------------------- order */

function OrderPage({ id }: { id: string }) {
  const t = useT();
  // Undefined until the shop was asked; null when it has no such order.
  const [order, setOrder] = useState<OrderView | null | undefined>(undefined);
  const [offline, setOffline] = useState(false);

  // A shipped order does not change any more, and one the shop does not know will not appear.
  const settled = order === null || (order !== undefined && order.fulfilledAt !== null);
  usePoll(
    async () => {
      try {
        setOrder(await loadOrder(id));
        setOffline(false);
      } catch {
        setOffline(true); // keep what was last read and try again on the next tick
      }
    },
    ORDER_POLL_MS,
    !settled,
  );

  if (order === undefined || order === null) {
    return (
      <main className="shop">
        <header className="shop__head">
          <BackLink />
          <h1>{t("shop.orderTitle")}</h1>
        </header>
        {order === null ? (
          <Message title={t("shop.noOrder")} detail={t("shop.noOrderFine")} />
        ) : offline ? (
          <Message kind="warn" title={t("shop.offline")} />
        ) : (
          <Message title={t("pay.loading")} />
        )}
      </main>
    );
  }
  return <OrderBoard order={order} offline={offline} />;
}

const BackLink = () => {
  const t = useT();
  return (
    <Link className="link" href="/shop/">
      <svg viewBox="0 0 12 10" width="12" height="10" aria-hidden="true">
        <path d="M11 5H1M5 1 1 5l4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {t("shop.again")}
    </Link>
  );
};

function PanelHead({ id, who, title }: { id: string; who: string; title: string }) {
  return (
    <div className="panel__head">
      <h2 id={id}>{title}</h2>
      <span className="panel__who">{who}</span>
    </div>
  );
}

const TxLink = ({ hash }: { hash: string }) => (
  <a className="mono" href={explorerTx(hash)} target="_blank" rel="noopener" title={hash}>
    {shorten(hash, 6)}
  </a>
);

type StepState = "done" | "now" | "todo";

function OrderBoard({ order, offline }: { order: OrderView; offline: boolean }) {
  const t = useT();
  const { lang } = useLanguage();
  const invoiceId = BigInt(order.invoice);
  const flow = usePayFlow(order.vault, invoiceId, order.details);
  const code = assetOf(order.asset)?.code ?? order.currency;
  const amount = BigInt(order.amount);
  const productName = t(`shop.product.${order.product}`);

  // How long the order took, on this browser's own clock: the shop's server
  // and the ledger each keep their own, and they need not agree to the second.
  const [sentAt, setSentAt] = useState<number | null>(null);
  const [shippedAt, setShippedAt] = useState<number | null>(null);
  useEffect(() => {
    if (flow.phase === "sent") setSentAt((at) => at ?? Date.now());
  }, [flow.phase]);
  const shipped = order.fulfilledAt !== null;
  useEffect(() => {
    if (shipped) setShippedAt((at) => at ?? Date.now());
  }, [shipped]);
  const seconds = sentAt !== null && shippedAt !== null && shippedAt >= sentAt ? Math.max(1, Math.round((shippedAt - sentAt) / 1000)) : null;

  /** The event the shop's server was sent, for the lines that quote it. The server checked it; this only reads it. */
  const event = useMemo(() => {
    if (order.delivery === null) return null;
    try {
      return JSON.parse(order.delivery.body) as { net?: string; fee?: string; payout?: string };
    } catch {
      return null;
    }
  }, [order.delivery]);
  const hookText = useMemo(() => {
    if (order.delivery === null) return "";
    let body = order.delivery.body;
    try {
      body = JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      /* shown as it arrived */
    }
    return `POST /shop-api/webhook\nContent-Type: application/json\nWaybill-Signature: ${order.delivery.signature}\n\n${body}`;
  }, [order.delivery]);

  const status = flow.invoice?.status;
  const paid = status === "paid";
  const record = flow.record ?? null;
  const paymentTx = flow.tx?.hash ?? null;
  const arrived = paid || status === "partial" || paymentTx !== null;
  const net = record?.net ?? (event?.net !== undefined && /^\d+$/.test(event.net) ? BigInt(event.net) : null);
  const fee = record?.fee ?? (event?.fee !== undefined && /^\d+$/.test(event.fee) ? BigInt(event.fee) : null);
  const payout = record?.payout || event?.payout || null;
  // A paid invoice's record takes a few seconds to read from the ledger. Until
  // it is there, the ledger's side says so rather than "not yet".
  const reading = paid && flow.record === undefined;
  const awaited = reading ? <Spinner /> : <span className="facts__none">{paid ? "—" : t("shop.notYet")}</span>;

  // The first step that is not done is the one being waited for.
  const done = [true, arrived, paid, order.delivery !== null, shipped];
  const stateOf = (index: number): StepState => (done[index] ? "done" : done.slice(0, index).every(Boolean) ? "now" : "todo");
  const steps: { title: string; sub: ReactNode }[] = [
    { title: t("shop.step.opened", { id: invoiceLabel(invoiceId) }), sub: <TxLink hash={order.openTx} /> },
    { title: t("shop.step.payment"), sub: paymentTx !== null ? <TxLink hash={paymentTx} /> : arrived ? "" : t("shop.step.paymentWait") },
    {
      title: t("shop.step.settled"),
      sub:
        paid && net !== null && fee !== null && payout !== null
          ? t("shop.step.settledSub", { net: money(net), asset: code, payout: shorten(payout, 4), fee: money(fee) })
          : paid
            ? ""
            : t("shop.step.settledWait"),
    },
    {
      title: t("shop.step.webhook"),
      sub: order.delivery !== null ? when(lang, Date.parse(order.delivery.receivedAt), true) : t("shop.step.webhookWait"),
    },
    {
      title: t("shop.step.shipped"),
      sub: shipped ? (seconds === null ? "" : t("shop.step.shippedSub", { seconds })) : t("shop.step.shippedWait"),
    },
  ];

  const [forged, setForged] = useState<{ kind: "good" | "bad"; text: string } | null>(null);
  const [forging, setForging] = useState(false);
  const forge = async () => {
    setForging(true);
    try {
      const answer = await sendForgedWebhook(order);
      setForged(
        answer === 401
          ? { kind: "good", text: t("shop.forgeRefused", { status: answer }) }
          : { kind: "bad", text: t("shop.forgeAccepted", { status: answer }) },
      );
    } catch (failure) {
      setForged({ kind: "bad", text: t("shop.forgeFailed", { reason: reason(failure) }) });
    }
    setForging(false);
  };

  // Where the order stands at the shop, from the shop's own record. A server
  // from before these fields existed sends none; then it is read off the rest.
  const state = order.state ?? (order.fulfilledAt !== null ? "fulfilled" : "pending");
  const paidOver = order.paid != null && BigInt(order.paid.received) > BigInt(order.paid.asked) ? order.paid : null;

  const file = downloadUrl(order);
  const chip = paid ? (
    <StatusChip kind="paid" label={t("status.paid")} />
  ) : status === "expired" || status === "cancelled" || status === "refunded" ? (
    <StatusChip kind={status === "expired" ? "expired" : "cancelled"} label={t(`status.${status === "refunded" ? "cancelled" : status}`)} />
  ) : status === "partial" ? (
    <StatusChip kind="partial" label={t("status.partial")} />
  ) : status === undefined ? null : (
    <StatusChip kind="awaiting" label={t("status.awaitingPayment")} />
  );

  return (
    <main className="shop">
      <header className="shop__head">
        <BackLink />
        <h1>{productName}</h1>
        <p className="mono">
          {t("pay.invoice")} {invoiceLabel(invoiceId)} · {money(amount)} {code}
        </p>
      </header>
      {offline ? <Message kind="warn" title={t("shop.offline")} /> : null}

      <div className="board">
        <div className="board__col">
          <section className="card panel panel--checkout" aria-labelledby="shop-checkout" aria-live="polite">
            <PanelHead id="shop-checkout" who={t("shop.who.customer")} title={t("shop.checkout")} />
            <div className="panel__item">
              <img alt="" src={artOf(order.product)} />
              <span>
                <b>{productName}</b>
                <small>{t("shop.file")}</small>
              </span>
              <p>
                {money(amount)} <small>{code}</small>
              </p>
            </div>
            <p className="invoice__label">{paid ? t("pay.sentTo") : t("pay.sendTo")}</p>
            <div className="address">
              <code>{order.address}</code>
              <CopyButton className="copy" text={order.address} label={t("common.copy")} />
            </div>
            <p className="invoice__note">
              {t("shop.memo")}: {t("shop.memoNone")}. {t("pay.note", { id: order.invoice })}
            </p>
            <div className="invoice__actions">
              {flow.invoice === null ? (
                <span className="btn btn--wait">
                  <Spinner />
                  {flow.data.offline ? t("pay.offline") : t("pay.loading")}
                </span>
              ) : (
                <PayActions flow={flow} receipt={false} />
              )}
            </div>
          </section>

          <section className="card panel panel--ledger" aria-labelledby="shop-ledger">
            <PanelHead id="shop-ledger" who={t("shop.who.ledger")} title={t("shop.ledgerTitle")} />
            <p className="panel__lede">{t("shop.ledgerLede")}</p>
            <dl className="facts">
              <div>
                <dt>{t("shop.vault")}</dt>
                <dd>
                  <a className="mono" href={explorerContract(order.vault)} target="_blank" rel="noopener" title={order.vault}>
                    {shorten(order.vault, 6)}
                  </a>
                </dd>
              </div>
              <div>
                <dt>{t("shop.invoice")}</dt>
                <dd className="mono">{invoiceLabel(invoiceId)}</dd>
              </div>
              <div>
                <dt>{t("shop.status")}</dt>
                <dd>{chip ?? <Spinner />}</dd>
              </div>
              <div>
                <dt>{t("shop.paymentTx")}</dt>
                <dd>{paymentTx !== null ? <TxLink hash={paymentTx} /> : awaited}</dd>
              </div>
              <div>
                <dt>{t("shop.settleTx")}</dt>
                <dd>{record !== null ? <TxLink hash={record.settleTx} /> : awaited}</dd>
              </div>
              <div>
                <dt>{t("shop.paidOut")}</dt>
                <dd>
                  {record !== null
                    ? t("shop.paidOutValue", { net: money(record.net), asset: code, payout: shorten(record.payout, 4) })
                    : awaited}
                </dd>
              </div>
              {record !== null ? (
                <div>
                  <dt>{t("shop.fee")}</dt>
                  <dd>
                    {money(record.fee)} {code}
                  </dd>
                </div>
              ) : null}
            </dl>
            {paid && flow.record === null ? <p className="invoice__fine panel__old">{t("receipt.old")}</p> : null}
            {record?.recorded ? <p className="invoice__fine panel__old">{t("receipt.recorded")}</p> : null}
            <p className="panel__links">
              <Link className="link" href={`/dashboard/?vault=${order.vault}`}>
                {t("shop.audit")}
              </Link>
              <a className="link" href={order.payLink} target="_blank" rel="noopener">
                {paid ? t("shop.receipt") : t("shop.hosted")}
              </a>
            </p>
          </section>
        </div>

        <div className="board__col">
          <section className="card panel panel--order" aria-labelledby="shop-order" aria-live="polite">
            <PanelHead id="shop-order" who={t("shop.who.shop")} title={t("shop.orderTitle")} />
            <ol className="progress steps">
              {steps.map((step, index) => (
                <li key={step.title} data-p={stateOf(index)}>
                  <span>{step.title}</span>
                  {step.sub ? <small>{step.sub}</small> : null}
                </li>
              ))}
            </ol>
            <dl className="facts facts--shop">
              <div>
                <dt>{t("shop.state")}</dt>
                <dd>{t(`shop.state.${state}`)}</dd>
              </div>
              <div>
                <dt>{t("shop.deliveries")}</dt>
                <dd className="mono">{order.attempts ?? order.delivery?.times ?? 0}</dd>
              </div>
              <div>
                <dt>{t("shop.entitlements")}</dt>
                <dd className="mono">{order.entitlements ?? (order.fulfilledAt !== null ? 1 : 0)}</dd>
              </div>
            </dl>
            {state === "retrying" ? <Message kind="warn" className="panel__note" title={t("shop.retrying")} /> : null}
            {state === "needs_review" && order.review != null ? (
              <Message kind="warn" className="panel__note" title={t(`shop.review.${order.review.reason}`)} />
            ) : null}
            {paidOver !== null ? (
              <Message
                className="panel__note"
                title={t("shop.paidOver", { received: money(BigInt(paidOver.received)), asked: money(BigInt(paidOver.asked)), asset: code })}
              />
            ) : null}
            {file !== null ? (
              <div className="panel__ship">
                <a className="btn btn--blue" href={file} download>
                  <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
                    <path d="M7 1v8M3.5 6 7 9.5 10.5 6M2 12.5h10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  <span>{t("shop.download")}</span>
                </a>
                <p className="invoice__fine">{t("shop.downloadFine")}</p>
              </div>
            ) : null}
          </section>

          <section className="card panel panel--hook" aria-labelledby="shop-hook" aria-live="polite">
            <PanelHead id="shop-hook" who={t("shop.who.server")} title={t("shop.hookTitle")} />
            {order.delivery === null ? (
              <Message title={t("shop.hookNone")} detail={t("shop.hookNoneFine")} />
            ) : (
              <>
                <figure className="code">
                  <figcaption className="code__bar">
                    <span>invoice.paid</span>
                    <CopyButton text={hookText} label={t("common.copy")} />
                  </figcaption>
                  <pre tabIndex={0}>
                    <code>{hookText}</code>
                  </pre>
                </figure>
                <Message
                  kind="good"
                  title={t("shop.hookGot", { time: when(lang, Date.parse(order.delivery.receivedAt), true) })}
                  detail={order.delivery.times > 1 ? t("shop.hookRepeats", { times: order.delivery.times }) : undefined}
                />
              </>
            )}
            <div className="panel__forge">
              <button type="button" className="btn btn--ghost btn--small" disabled={forging} onClick={() => void forge()}>
                {t("shop.forge")}
              </button>
              <p className="invoice__fine">{t("shop.forgeFine")}</p>
              {forged !== null ? <Message kind={forged.kind} title={forged.text} /> : null}
            </div>
          </section>
        </div>
      </div>
      <PayDialogs flow={flow} />
    </main>
  );
}
