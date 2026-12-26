"use client";
// The demo shop: a storefront, and for each order one page that shows it
// from both sides at once: what the customer sees, and what the shop's own
// back office would show. Both are drawn from one model of the order
// (`lib/order.ts`), under the five steps an order goes through.
//
// Each fact is read from where it lives. The invoice, the payment and the
// payout come from the vault, by this browser. The order, the webhook and
// the right to the file come from the shop's server. Nothing here decides
// that an order is paid. Between the steps and the two views the buyer can
// take the shop's server offline for this order (`outage.tsx`), and one press
// on the storefront does all of it for them (`outage-run.tsx`).
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";

import { useHydrated } from "../hooks/hydrated.ts";
import { useLanguage, useT } from "../hooks/language.tsx";
import { usePoll } from "../hooks/poll.ts";
import { assetOf, chain, explorerContract, explorerTx } from "../lib/config.ts";
import { money } from "../lib/format.ts";
import { ledgerReadingOf, modelOf, opened, receive, shopRecordOf, type StepKey } from "../lib/order.ts";
import { canRun, endedByItself, type RunFacts } from "../lib/outage-run.ts";
import {
  asksForRun,
  CURRENCY_CHOICES,
  currencyFrom,
  downloadUrl,
  loadCatalog,
  loadOrder,
  orderPath,
  placeOrder,
  sendForgedWebhook,
  switchShop,
  type Catalog,
  type Currency,
  type OrderView,
} from "../lib/shop.ts";
import { invoiceLabel, reason, shorten, when } from "../lib/ui.ts";
import { artOf, CustomerView, MerchantView, OrderTimeline, OrderViews } from "./order-views.tsx";
import { isGoing, pressingOf, RUN_PRODUCT, RunOffer, RunPanel, useOutageRun, type RunNotes } from "./outage-run.tsx";
import { Outage } from "./outage.tsx";
import { LeastPart, PayActions, PayDialogs, PutOffNote, usePayFlow } from "./pay.tsx";
import { AppHeader, CopyButton, Message, Spinner } from "./ui.tsx";

const CATALOG_POLL_MS = 4000;
const ORDER_POLL_MS = 2500;

/** The order comes from the link, which the server does not have: until hydration only the header is drawn. */
export function ShopPage() {
  return useHydrated() ? <Shop /> : <AppHeader current="shop" />;
}

type Run = ReturnType<typeof useOutageRun>;

function Shop() {
  const params = useSearchParams();
  const router = useRouter();
  const named = params.get("order");
  const orderId = named !== null && /^[0-9a-f]{32}$/.test(named) ? named : null;
  // A link can ask to be shown the outage on one press. The press is the visitor's.
  const asked = asksForRun(params.get("run"));
  const run = useOutageRun((order) => router.push(orderPath(order.id, true)));
  // A run works on the page of its order. Whoever leaves that page has stopped it.
  const runsOn = run.facts.order?.id ?? null;
  useEffect(() => {
    if (runsOn !== null && runsOn !== orderId) run.stop();
  }, [orderId]);
  return (
    <>
      <AppHeader current="shop" />
      {/* A new order is a new page: what was read for the one before goes with it. */}
      {orderId === null ? (
        <Storefront preferred={currencyFrom(params.get("currency"))} run={run} asked={asked} />
      ) : (
        <OrderPage key={orderId} id={orderId} run={run} asked={asked} />
      )}
    </>
  );
}

/* --------------------------------------------------------------- storefront */

/**
 * A product's button. While its order is being opened it stays where it is
 * and only does nothing: a button that is taken away or switched off drops the
 * keyboard's focus, which then starts again at the top of the page.
 */
export function BuyButton({ label, opening, disabled, onClick }: { label: string; opening: boolean; disabled: boolean; onClick: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      className={`btn ${opening ? "btn--wait" : "btn--blue"}`}
      disabled={disabled && !opening}
      aria-disabled={opening}
      onClick={opening ? undefined : onClick}
    >
      {opening ? <Spinner /> : null}
      {opening ? t("shop.opening") : label}
    </button>
  );
}

function Storefront({ preferred, run, asked }: { preferred: Currency; run: Run; asked: boolean }) {
  const t = useT();
  const router = useRouter();
  // Undefined until the shop was asked; null when it did not answer.
  const [catalog, setCatalog] = useState<Catalog | null | undefined>(undefined);
  // XLM unless the link asked for USDC. Either way nothing is ordered until a button is pressed.
  const [currency, setCurrency] = useState<Currency>(preferred);
  const [buying, setBuying] = useState<string | null>(null);
  const [error, setError] = useState("");

  // Until the shop answers, keep asking: on a first `npm run dev` it is still setting itself up.
  usePoll(async () => setCatalog(await loadCatalog()), CATALOG_POLL_MS, catalog == null);

  const buy = async (product: string) => {
    setError("");
    setBuying(product);
    try {
      const order = await placeOrder(product, currency);
      router.push(orderPath(order.id));
    } catch (failure) {
      setError(reason(failure));
      setBuying(null);
    }
  };

  let body: ReactNode;
  if (catalog === undefined) body = <Message title={t("shop.loading")} />;
  else if (catalog === null) body = <Message kind="warn" title={t("shop.offline")} detail={t("shop.offlineFine")} />;
  else {
    const currencies = CURRENCY_CHOICES.filter((code) => catalog.assets[code] !== undefined);
    const inRun = catalog.products.find((product) => product.id === RUN_PRODUCT);
    const busy = buying !== null || isGoing(run);
    body = (
      <>
        {inRun !== undefined && currencies.includes("XLM") ? (
          <RunOffer run={run} amount={money(BigInt(inRun.prices.XLM))} open={asked} disabled={busy} onStart={() => run.start()} onStop={run.stop} />
        ) : null}
        <div className="shop__bar">
          <h2>{t("shop.forSale")}</h2>
          <div className="shop__payin">
            <span id="shop-payin">{t("shop.payIn")}</span>
            <div className="seg" role="group" aria-labelledby="shop-payin">
              {currencies.map((code) => (
                <button key={code} type="button" aria-pressed={currency === code} disabled={busy} onClick={() => setCurrency(code)}>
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
              <BuyButton
                label={t("shop.buy", { amount: money(BigInt(product.prices[currency])), asset: currency })}
                opening={buying === product.id}
                disabled={busy}
                onClick={() => void buy(product.id)}
              />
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

function OrderPage({ id, run, asked }: { id: string; run: Run; asked: boolean }) {
  const t = useT();
  /** What the shop last told a run of this order, when there is one. */
  const told = run.facts.order?.id === id ? run.facts.order : null;
  const running = told !== null && isGoing(run);
  // What the shop said of this order. An answer that comes late, for another one or to an earlier question, is dropped by `receive`.
  const [{ order, offline }, dispatch] = useReducer(receive, { ...opened(id), order: told ?? undefined });
  const questions = useRef(0);
  // A run asks the shop in this page's place, one question after the other. What it is told is an answer like any other,
  // and is on the page before it is painted: a step's mark and the second beside it come together.
  useLayoutEffect(() => {
    if (told !== null) dispatch({ id, asked: (questions.current += 1), order: told });
  }, [id, told]);

  // A shipped order does not change any more, and one the shop does not know will not appear.
  const settled = order === null || (order !== undefined && order.fulfilledAt !== null);
  usePoll(
    async () => {
      const asked = (questions.current += 1);
      try {
        dispatch({ id, asked, order: await loadOrder(id) });
      } catch {
        dispatch({ id, asked, failed: true }); // keep what was last read and try again on the next tick
      }
    },
    ORDER_POLL_MS,
    !settled && !running,
  );
  /** Takes the shop's server offline for this order, or brings it back. The shop answers with the order; rejects with its reason. */
  const onSwitch = async (down: boolean) => {
    const asked = (questions.current += 1);
    dispatch({ id, asked, order: await switchShop(id, down) });
  };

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
  return <OrderBoard order={order} offline={offline || (running && run.facts.silent)} onSwitch={onSwitch} run={run} asked={asked} />;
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

const TxLink = ({ hash }: { hash: string }) => (
  <a className="mono" href={explorerTx(hash)} target="_blank" rel="noopener" title={hash}>
    {shorten(hash, 6)}
  </a>
);

/** What stands under a run's steps: the transactions, with their links, and what the shop answered. */
function runNotes(
  t: ReturnType<typeof useT>,
  { order, purse, refused, paymentTx, settleTx, file, seconds }: { order: OrderView; purse: RunFacts["purse"]; refused: number; paymentTx: string | null; settleTx: string | null; file: string | null; seconds: number | null },
): RunNotes {
  return {
    order: (
      <>
        {t("pay.invoice")} {invoiceLabel(BigInt(order.invoice))} <TxLink hash={order.openTx} />
      </>
    ),
    fund: purse === null ? null : t(purse === "filled" ? "run.filled" : "run.held"),
    pay: paymentTx === null ? null : <TxLink hash={paymentTx} />,
    unheard:
      settleTx === null && refused === 0 ? null : (
        <>
          {settleTx === null ? null : (
            <span>
              {t("run.paidOut")} <TxLink hash={settleTx} />
            </span>
          )}
          {refused === 0 ? null : <span>{t("run.refused", { times: refused })}</span>}
        </>
      ),
    back: endedByItself(order) ? t("run.byItself", { times: refused }) : null,
    release:
      file === null ? null : (
        <>
          {seconds === null ? null : <span>{t("shop.step.shippedSub", { seconds })}</span>}
          <a href={file} download>
            {t("shop.download")}
          </a>
        </>
      ),
  };
}

/** In place of the pay buttons while a run pays the invoice, so that it is not paid twice. */
function RunPays({ tx }: { tx: string | null }) {
  const t = useT();
  return tx === null ? (
    <span className="btn btn--wait">
      <Spinner />
      {t("run.pays")}
    </span>
  ) : (
    <>
      <Message title={t("pay.sent")} />
      <p className="invoice__fine">
        {t("pay.sentFine")}{" "}
        <a className="link" href={explorerTx(tx)} target="_blank" rel="noopener">
          {t("pay.viewTx")}
        </a>
      </p>
    </>
  );
}

function OrderBoard({
  order,
  offline,
  onSwitch,
  run,
  asked,
}: {
  order: OrderView;
  offline: boolean;
  onSwitch: (down: boolean) => Promise<void>;
  /** The page's run, which can be about another order or not have been started. */
  run: Run;
  /** The link asks for the run's steps on this page. */
  asked: boolean;
}) {
  const t = useT();
  const { lang } = useLanguage();
  const invoiceId = BigInt(order.invoice);
  const flow = usePayFlow(order.vault, invoiceId, order.details);
  const code = assetOf(order.asset)?.code ?? order.currency;
  const amount = BigInt(order.amount);
  const productName = t(`shop.product.${order.product}`);

  const mine = run.facts.order?.id === order.id;
  const running = mine && isGoing(run);
  /** The payment a run made or found. What the visitor pays by hand is the flow's to know. */
  const byRun = mine ? run.facts.payment : null;

  // How long the order took, on this browser's own clock: the shop's server
  // and the ledger each keep their own, and they need not agree to the second.
  const [sentAt, setSentAt] = useState<number | null>(null);
  const [shippedAt, setShippedAt] = useState<number | null>(null);
  const justSent = flow.phase === "sent" || byRun?.fresh === true;
  useEffect(() => {
    if (justSent) setSentAt((at) => at ?? Date.now());
  }, [justSent]);
  const shipped = order.fulfilledAt !== null;
  useEffect(() => {
    if (shipped) setShippedAt((at) => at ?? Date.now());
  }, [shipped]);
  const seconds = sentAt !== null && shippedAt !== null && shippedAt >= sentAt ? Math.max(1, Math.round((shippedAt - sentAt) / 1000)) : null;

  /** The event the shop's server was sent, for the lines that quote it. The server checked it; this only reads it. */
  const event = useMemo(() => {
    if (order.delivery === null) return null;
    try {
      return JSON.parse(order.delivery.body) as { net?: string; fee?: string; payout?: string; tx?: string };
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

  const record = flow.record ?? null;
  const paymentTx = flow.tx?.hash ?? byRun?.tx ?? null;
  // Both views below are this one model: the shop's answer and the ledger's, of the same invoice.
  const network = chain.networkPassphrase;
  // Until the vault has answered once, the ledger's side is on its way, which is not the same as out of reach.
  const pending = !flow.data.loaded && !flow.data.offline;
  const model = modelOf(shopRecordOf(order, network), ledgerReadingOf(order, network, flow.invoice, flow.record), null, paymentTx !== null || byRun !== null, pending);
  const paid = model.ledger?.status === "paid";
  const arrived = model.timeline[1]?.mark === "done";
  const settled = model.timeline[2]?.mark === "done";
  /** A step that will not happen for this order as it stands: its invoice closed, or the shop holds it. */
  const ended = (key: StepKey) => model.timeline.some((item) => item.key === key && item.mark === "ended");
  const net = record?.net ?? (event?.net !== undefined && /^\d+$/.test(event.net) ? BigInt(event.net) : null);
  const fee = record?.fee ?? (event?.fee !== undefined && /^\d+$/.test(event.fee) ? BigInt(event.fee) : null);
  const payout = record?.payout || event?.payout || null;
  // A paid invoice's record takes a few seconds to read from the ledger. Until
  // it is there, the ledger's side says so rather than "not yet".
  const reading = paid && flow.record === undefined;
  const awaited = reading ? <Spinner /> : <span className="facts__none">{paid ? "—" : t("shop.notYet")}</span>;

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

  // Where a run stands, or would go on from: by the order alone, so also after a reload and for whoever was sent the link.
  const covered = arrived && model.stage !== "partial";
  const facts: RunFacts = { order, silent: false, purse: mine ? run.facts.purse : null, payment: byRun ?? (covered ? { tx: paymentTx, fresh: false } : null) };
  const showRun = asked && canRun(order) && model.stage !== "expired" && model.stage !== "cancelled" && model.stage !== "review";
  const settleTx = record?.settleTx ?? (event?.tx !== undefined && /^[0-9a-f]{64}$/.test(event.tx) ? event.tx : null);
  const file = downloadUrl(order);
  const outage = <Outage order={order} model={model} onSwitch={onSwitch} run={running ? { pressing: pressingOf(run) } : undefined} />;

  const ledgerTag = t("shop.who.ledger");
  const shopTag = t("order.src.shop");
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
      <PutOffNote flow={flow} sent={byRun !== null} />
      {showRun ? (
        <RunPanel
          run={mine ? run : null}
          facts={facts}
          notes={runNotes(t, { order, purse: facts.purse, refused: model.shop.refused, paymentTx, settleTx, file, seconds })}
          // A payment the visitor is approving by hand is not on the ledger yet, and one that was sent may not be: the run would make another one.
          disabled={flow.phase === "confirm" || flow.phase === "sending" || flow.phase === "unknown"}
          onStop={run.stop}
          onGoOn={() => run.start({ ...facts, purse: null })}
        >
          {outage}
        </RunPanel>
      ) : null}

      <OrderTimeline
        model={model}
        title={t("views.timeline")}
        who={`${ledgerTag} · ${shopTag}`}
        note={t("views.timelineNote")}
        titles={{
          opened: t("shop.step.opened", { id: invoiceLabel(invoiceId) }),
          payment: t("shop.step.payment"),
          settled: t("shop.step.settled"),
          webhook: t("shop.step.webhook"),
          shipped: t("shop.step.shipped"),
        }}
        notes={{
          opened: <TxLink hash={order.openTx} />,
          payment: paymentTx !== null ? <TxLink hash={paymentTx} /> : arrived ? "" : ended("payment") ? t("order.step.closed") : t("shop.step.paymentWait"),
          settled:
            settled && net !== null && fee !== null && payout !== null
              ? t("shop.step.settledSub", { net: money(net), asset: code, payout: shorten(payout, 4), fee: money(fee) })
              : settled
                ? ""
                : ended("settled")
                  ? t("order.step.closed")
                  : t("shop.step.settledWait"),
          webhook:
            order.delivery !== null
              ? when(lang, Date.parse(order.delivery.receivedAt), true)
              : order.review != null
                ? when(lang, Date.parse(order.review.at), true)
                : ended("webhook")
                  ? t("order.step.unsent")
                  : model.shop.refused > 0
                    ? t("shop.step.webhookRefused", { times: model.shop.refused })
                    : t("shop.step.webhookWait"),
          shipped: shipped
            ? seconds === null
              ? ""
              : t("shop.step.shippedSub", { seconds })
            : model.stage === "review"
              ? t("order.step.held")
              : ended("shipped")
                ? t("order.step.unshipped")
                : t("shop.step.shippedWait"),
        }}
      />

      {showRun ? null : outage}

      <OrderViews
        customer={
          <CustomerView
            model={model}
            product={order.product}
            asset={code}
            who={t("shop.who.customer")}
            file={file}
            pay={
              <div className="view__pay">
                <p className="invoice__label">{paid ? t("pay.sentTo") : t("pay.sendTo")}</p>
                <div className="address">
                  <code>{order.address}</code>
                  <CopyButton className="copy" text={order.address} label={t("common.copy")} />
                </div>
                <p className="invoice__note">
                  {t("shop.memo")}: {t("shop.memoNone")}. {t("pay.note", { id: order.invoice })}
                </p>
                {running || byRun !== null ? null : <LeastPart flow={flow} />}
                <div className="invoice__actions">
                  {flow.invoice === null ? (
                    <span className="btn btn--wait">
                      <Spinner />
                      {flow.data.offline ? t("pay.offline") : t("pay.loading")}
                    </span>
                  ) : (running || byRun !== null) && !paid ? (
                    <RunPays tx={paymentTx} />
                  ) : (
                    <PayActions flow={flow} receipt={false} />
                  )}
                </div>
              </div>
            }
          />
        }
        merchant={
          <MerchantView
            model={model}
            asset={code}
            who={t("shop.who.shop")}
            note={t("views.merchantNote")}
            ledgerTag={ledgerTag}
            shopTag={shopTag}
            reading={reading}
            ledgerRows={
              <>
                <div>
                  <dt>{t("shop.vault")}</dt>
                  <dd>
                    <a className="mono" href={explorerContract(order.vault)} target="_blank" rel="noopener" title={order.vault}>
                      {shorten(order.vault, 6)}
                    </a>
                  </dd>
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
                  <dt>{t("order.ledger.payout")}</dt>
                  <dd>{record !== null ? <span className="mono">{shorten(record.payout, 4)}</span> : awaited}</dd>
                </div>
              </>
            }
            ledgerNotes={
              <>
                {paid && flow.record === null ? <p className="invoice__fine panel__old">{t("receipt.old")}</p> : null}
                {record?.recorded ? <p className="invoice__fine panel__old">{t("receipt.recorded")}</p> : null}
              </>
            }
            more={
              <>
                <div className="lab__side panel--hook">
                  <h3>
                    {t("shop.hookTitle")}
                    <span className="panel__who">{t("shop.who.server")}</span>
                  </h3>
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
                </div>
                <p className="panel__links">
                  <Link className="link" href={`/dashboard/?vault=${order.vault}`}>
                    {t("shop.audit")}
                  </Link>
                  <a className="link" href={order.payLink} target="_blank" rel="noopener">
                    {paid ? t("shop.receipt") : t("shop.hosted")}
                  </a>
                </p>
              </>
            }
          />
        }
      />
      <PayDialogs flow={flow} />
    </main>
  );
}
