"use client";
// The recovery lab: a recording of what the delivery engine and the shop's
// server did around a payment, replayed step by step and shown from both
// sides of the order.
//
// The recording is a file made by `npm run trace:recovery`, which ran that
// code on one machine against a simulated ledger. This page reads it and
// nothing else: it calls no shop, no service and no network, signs nothing,
// and every number on it is taken from the recording at the step shown. The
// customer's and the merchant's view are the ones the demo shop's order
// page draws, fed from the recording instead of a live order.
import Link from "next/link";
import { useEffect, useMemo, useReducer, type KeyboardEvent } from "react";

import { useT } from "../hooks/language.tsx";
import { money } from "../lib/format.ts";
import type { StepKey } from "../lib/order.ts";
import { begin, loadTrace, reduce, SCENARIOS, viewOf, type ChangeKey, type Delivery, type LabAction, type LabState, type LabView, type Step, type Trace } from "../lib/recovery.ts";
import recording from "../lib/recovery-trace.json";
import { invoiceLabel } from "../lib/ui.ts";
import { CustomerView, MerchantView, OrderTimeline, OrderViews, PanelHead } from "./order-views.tsx";
import { AppHeader, Message } from "./ui.tsx";

/** How long a step stays up while the replay moves by itself: a pace for reading, measured from nothing. */
const STEP_MS = 1500;
const REGENERATE = "npm run trace:recovery";
/** Read once: the recording is part of the page, not something fetched. */
const LOADED = loadTrace(recording);

/** A moment on the lab's clock. */
const clock = (ms: number) => `t+${ms / 1000} s`;

export function RecoveryPage() {
  return (
    <>
      <AppHeader current="recovery" />
      {LOADED.ok ? <Lab trace={LOADED.trace} /> : <Broken reason={LOADED.reason} />}
    </>
  );
}

function Head() {
  const t = useT();
  return (
    <header className="shop__head">
      <h1>{t("lab.title")}</h1>
      <p>{t("lab.lede")}</p>
    </header>
  );
}

function Command() {
  const t = useT();
  return (
    <p className="lab__cmd">
      <span>{t("lab.about.again")}</span>
      <code className="mono">{REGENERATE}</code>
    </p>
  );
}

/** A recording that is missing or damaged is said to be so. No part of it is shown. */
function Broken({ reason }: { reason: string }) {
  const t = useT();
  return (
    <main className="shop lab">
      <Head />
      <Message kind="bad" title={t("lab.broken")} detail={reason} />
      <p className="lab__hint">{t("lab.broken.fine")}</p>
      <Command />
    </main>
  );
}

function Lab({ trace }: { trace: Trace }) {
  const t = useT();
  const [state, dispatch] = useReducer((current: LabState, action: LabAction) => reduce(trace, current, action), trace, (given) => begin(given));
  const view = useMemo(() => viewOf(trace, state), [trace, state]);

  // One timer at most. It belongs to the state it was set in, and leaving
  // that state by any button clears it before another can be set.
  useEffect(() => {
    if (!state.playing) return;
    const timer = setTimeout(() => dispatch({ type: "tick" }), STEP_MS);
    return () => clearTimeout(timer);
  }, [state]);

  const stepWithKeys = (event: KeyboardEvent) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    dispatch({ type: event.key === "ArrowRight" ? "next" : "back" });
  };

  const { scenario, step, counts, can, model } = view;
  const { after } = step;
  const asset = scenario.order.currency;
  const invoice = invoiceLabel(BigInt(scenario.order.invoice));
  const faults = new Set(scenario.steps.flatMap((one) => (one.kind === "delivery" && one.fault !== null ? [one.fault] : [])));
  const repeatsRecorded = scenario.steps.length - 1 - scenario.recovered;
  const simulated = `${t("lab.src.ledger")} · ${t("lab.notTestnet")}`;
  const recorded = `${t("order.src.shop")} · ${t("lab.src.replay")}`;

  const replayNote =
    repeatsRecorded === 0
      ? t("lab.replay.none")
      : view.index < scenario.recovered
        ? t("lab.replay.locked")
        : counts.repeatsLeft > 0
          ? t("lab.replay.left", { n: counts.repeatsLeft })
          : t("lab.replay.done");
  // What the first button does next, in the scenario's own words.
  const go = can.pause ? "lab.pause" : view.lastDelivery !== null ? "lab.resume" : model.stage === "paid_pending" ? "lab.send" : "lab.play";

  return (
    <main className="shop lab">
      <Head />

      <p className="lab__sources">
        <span className="lab__tag">{t("lab.src.replay")}</span>
        {faults.has("outage") ? <span className="lab__tag lab__tag--warn">{t("lab.src.outage")}</span> : null}
        {faults.has("lost-answer") ? <span className="lab__tag lab__tag--warn">{t("lab.src.lost")}</span> : null}
        <span className="lab__tag">{simulated}</span>
        <span className="lab__real">
          {t("lab.real")}{" "}
          <Link className="link" href="/shop/">
            {t("common.shop").toLowerCase()}
          </Link>
          .
        </span>
      </p>

      <div className="lab__pick">
        <span id="lab-scenario">{t("lab.scenario")}</span>
        <div className="seg" role="group" aria-labelledby="lab-scenario">
          {SCENARIOS.map((id) => (
            <button key={id} type="button" aria-pressed={state.scenario === id} onClick={() => dispatch({ type: "pick", scenario: id })}>
              {t(`lab.scenario.${id}`)}
            </button>
          ))}
        </div>
        <p>{t(`lab.about.${state.scenario}`)}</p>
      </div>

      <div className="lab__status" aria-live="polite">
        <Banner view={view} />
      </div>

      <div className="lab__controls" role="group" aria-label={t("lab.controls")} onKeyDown={stepWithKeys}>
        <button type="button" className="btn btn--blue" aria-disabled={!can.resume && !can.pause} onClick={() => dispatch({ type: can.pause ? "pause" : "resume" })}>
          {t(go)}
        </button>
        <button type="button" className="btn btn--ghost" aria-disabled={!can.replay} onClick={() => dispatch({ type: "replay" })}>
          {t("lab.replay")}
        </button>
        <button type="button" className="btn btn--ghost" aria-disabled={!can.reset} onClick={() => dispatch({ type: "reset" })}>
          {t("lab.reset")}
        </button>
        <span className="lab__steps">
          <button type="button" className="lab__nudge" aria-label={t("lab.back")} title={t("lab.back")} aria-disabled={!can.back} onClick={() => dispatch({ type: "back" })}>
            <svg viewBox="0 0 12 10" width="12" height="10" aria-hidden="true">
              <path d="M11 5 H1 M5 1 L1 5 L5 9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <span className="mono">{t("lab.position", { n: view.index + 1, total: view.total })}</span>
          <button type="button" className="lab__nudge" aria-label={t("lab.next")} title={t("lab.next")} aria-disabled={!can.next} onClick={() => dispatch({ type: "next" })}>
            <svg viewBox="0 0 12 10" width="12" height="10" aria-hidden="true">
              <path d="M1 5 H11 M7 1 L11 5 L7 9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </span>
      </div>
      <ol className="lab__track" aria-hidden="true">
        {scenario.steps.map((one, index) => (
          <li
            key={index}
            data-on={index <= view.index}
            data-now={index === view.index}
            data-bad={(one.kind === "delivery" && (one.seen === null || one.seen >= 300)) || (one.kind === "payment" && !one.counted)}
            data-end={index === scenario.recovered && index < scenario.steps.length - 1}
          />
        ))}
      </ol>
      <p className="lab__hint">
        {replayNote} {t("lab.keys")}
      </p>

      <dl className="lab__meter">
        <div className="card">
          <dt>{t("lab.m.requests")}</dt>
          <dd>
            <b>{counts.requests}</b>
            <small>{t("lab.m.requests.fine", { initial: counts.initial, retry: counts.retry, repeat: counts.repeat })}</small>
          </dd>
        </div>
        <div className="card">
          <dt>{t("lab.m.received")}</dt>
          <dd>
            <b>{counts.received}</b>
            <small>{t("lab.m.received.fine", { missed: counts.missed })}</small>
          </dd>
        </div>
        <div className="card" data-rights={counts.rights}>
          <dt>{t("lab.m.rights")}</dt>
          <dd>
            <b>{counts.rights}</b>
            <small>{t("lab.m.rights.fine")}</small>
          </dd>
        </div>
        <div className="card">
          <dt>{t("lab.m.clock")}</dt>
          <dd>
            <b>{clock(step.at)}</b>
            <small>{t("lab.m.clock.fine")}</small>
          </dd>
        </div>
      </dl>

      <p className="lab__changed">
        <b>{t("lab.changed")}</b>
        {view.changed.length === 0 ? (
          <span>{t("lab.changed.none")}</span>
        ) : (
          view.changed.map((change) => (
            <span className="lab__tag" key={change.key}>
              {t(`lab.changed.${change.key}`)} {shown(t, change.key, change.from, asset)} → {shown(t, change.key, change.to, asset)}
            </span>
          ))
        )}
      </p>

      <OrderTimeline
        model={model}
        title={t("views.timeline")}
        who={t("lab.src.replay")}
        note={t("views.timelineNote")}
        titles={{
          opened: t("shop.step.opened", { id: invoice }),
          payment: t("shop.step.payment"),
          settled: t("shop.step.settled"),
          webhook: t("shop.step.webhook"),
          shipped: t("shop.step.shipped"),
        }}
        notes={{
          opened: timelineNote(t, view, "opened"),
          payment: timelineNote(t, view, "payment"),
          settled: timelineNote(t, view, "settled"),
          webhook: timelineNote(t, view, "webhook"),
          shipped: timelineNote(t, view, "shipped"),
        }}
      />

      <OrderViews
        customer={<CustomerView model={model} product={scenario.order.product} asset={asset} who={t("lab.src.replay")} replay />}
        merchant={
          <MerchantView
            model={model}
            asset={asset}
            who={t("lab.src.replay")}
            note={t("views.merchantNote.replay")}
            ledgerTag={simulated}
            shopTag={recorded}
            accessRows={
              <>
                <div>
                  <dt>{t("lab.shop.file")}</dt>
                  <dd>{after.shop.download === 200 ? t("lab.shop.released") : t("lab.shop.locked")}</dd>
                </div>
                <div>
                  <dt>{t("lab.shop.disk")}</dt>
                  <dd className="mono">{after.disk.shipped}</dd>
                </div>
              </>
            }
          />
        }
      />

      <div className="board lab__below">
        <section className="card panel" aria-labelledby="lab-log">
          <PanelHead id="lab-log" who={t("lab.src.replay")} title={t("lab.log")} />
          <ol className="lab__log">
            {view.log.map((one, index) => (
              <LogLine key={index} step={one} previous={index === 0 ? null : (view.log[index - 1] as Step)} now={index === view.index} view={view} />
            ))}
          </ol>
          <p className="invoice__fine lab__more">
            {view.total - 1 - view.index > 0 ? t("lab.log.more", { n: view.total - 1 - view.index }) : t("lab.log.end")}
          </p>
        </section>

        <div className="lab__stack">
          <section className="card panel" aria-labelledby="lab-sender" aria-live="polite">
            <PanelHead id="lab-sender" who={t("lab.src.replay")} title={t("lab.src.sender")} />
            <dl className="facts">
              <div>
                <dt>{t("lab.sender.event")}</dt>
                <dd>{model.ledger?.status !== "paid" ? t("lab.sender.none") : after.sender.owed ? t("lab.sender.owed") : t("lab.sender.acked")}</dd>
              </div>
              <div>
                <dt>{t("lab.sender.failures")}</dt>
                <dd className="mono">{after.sender.failures}</dd>
              </div>
              <div>
                <dt>{t("lab.sender.next")}</dt>
                <dd className="mono">{after.sender.nextTryAt === null ? t("lab.sender.noNext") : clock(after.sender.nextTryAt)}</dd>
              </div>
            </dl>
          </section>

          <section className="card panel" aria-labelledby="lab-about">
            <PanelHead id="lab-about" title={t("lab.aboutTitle")} />
            <ul className="lab__notes">
              {[1, 2, 3, 4, 5].map((n) => (
                <li key={n}>{t(`lab.about.${n}`)}</li>
              ))}
            </ul>
            <Command />
          </section>
        </div>
      </div>
    </main>
  );
}

type T = ReturnType<typeof useT>;

/** A ledger status in the words the rest of the app uses for it. */
const LEDGER_WORDS: Record<string, string> = {
  awaiting: "status.awaitingPayment",
  partial: "status.partial",
  paid: "status.paid",
  expired: "status.expired",
  cancelled: "status.cancelled",
  refunded: "status.refunded",
};

/** A changed value as the screen says it: statuses and yes/no in words, amounts as amounts, counts as they are. */
function shown(t: T, key: ChangeKey, value: string, asset: string): string {
  if (key === "state") return t(`shop.state.${value}`);
  if (key === "owed") return t(value === "true" ? "lab.yes" : "lab.no");
  if (key === "ledger") return value === "" ? "—" : t(LEDGER_WORDS[value] ?? value);
  if (key === "review") return t(value === "" ? "lab.no" : "lab.yes");
  if (key === "counted") return `${money(BigInt(value))} ${asset}`;
  return value;
}

/** What stands under each of the five steps, from the recording. */
function timelineNote(t: T, view: LabView, key: StepKey): string {
  const { model, firstReached, counts, scenario } = view;
  const asset = scenario.order.currency;
  const ledger = model.ledger;
  const mark = model.timeline.find((item) => item.key === key)?.mark;
  const simulated = t("lab.src.ledger");
  switch (key) {
    case "opened":
      return t("lab.step.openedSub", { amount: money(model.shop.asked), asset });
    case "payment":
      if (mark === "ended") return t("order.step.closed");
      if (mark !== "done" || ledger === null) return t("shop.step.paymentWait");
      return `${t("lab.step.paymentSub", { amount: money(ledger.received), asset })} · ${simulated}`;
    case "settled":
      if (ledger?.settlement != null) return `${t("lab.step.settledSub", { net: money(ledger.settlement.net), asset, fee: money(ledger.settlement.fee) })} · ${simulated}`;
      if (ledger?.status === "partial") return `${t("lab.step.partSub", { received: money(ledger.received), asked: money(ledger.asked), asset })} · ${simulated}`;
      return mark === "ended" ? t("order.step.closed") : t("shop.step.settledWait");
    case "webhook":
      if (firstReached !== null) return t("lab.step.webhook.done", { request: firstReached.request });
      if (counts.requests > 0) return t("lab.step.webhook.fail", { failed: counts.failed });
      return mark === "ended" ? t("order.step.unsent") : t("lab.step.webhook.none");
    case "shipped":
      if (counts.rights === 1) return t("lab.step.shipped.done", { rights: counts.rights });
      if (model.stage === "review") return t("order.step.held");
      return mark === "ended" ? t("order.step.unshipped") : t("lab.step.shipped.wait");
  }
}

/**
 * What the banner says for where the order stands. Every figure comes from
 * the step shown, under a name that says what it counts: a sentence about
 * arrivals at the shop must never be filled with an amount of money.
 */
export function Banner({ view }: { view: LabView }) {
  const t = useT();
  const { scenario, step, counts, model, firstReached, lastPayment } = view;
  const asset = scenario.order.currency;
  const next = step.after.sender.nextTryAt === null ? "" : clock(step.after.sender.nextTryAt);
  const vars = {
    id: invoiceLabel(BigInt(scenario.order.invoice)),
    amount: money(model.shop.asked),
    asked: money(model.shop.asked),
    ledgerAsked: money(model.ledger?.asked ?? 0n),
    /** What the vault holds or has taken for the invoice, as an amount. */
    inVault: money(model.ledger?.received ?? 0n),
    paid: lastPayment === null ? "" : money(BigInt(lastPayment.amount)),
    asset,
    net: model.ledger?.settlement == null ? "" : money(model.ledger.settlement.net),
    fee: model.ledger?.settlement == null ? "" : money(model.ledger.settlement.fee),
    failed: counts.failed,
    next,
    request: firstReached?.request ?? "",
    answer: firstReached?.answer ?? "",
    requests: counts.requests,
    /** Webhooks the shop's own record counts, as a whole number. */
    arrivals: counts.received,
    repeat: counts.repeat,
  };
  // A payment that came after the invoice closed, and was not counted.
  const late = lastPayment !== null && !lastPayment.counted;
  switch (view.phase) {
    case "ordered":
    case "paid":
    case "partial":
      return <Message title={t(`lab.phase.${view.phase}`)} detail={t(`lab.phase.${view.phase}.fine`, vars)} />;
    case "undelivered":
      return <Message kind="warn" title={t("lab.phase.undelivered")} detail={t(next === "" ? "lab.phase.undelivered.restart" : "lab.phase.undelivered.fine", vars)} />;
    case "unacknowledged":
    case "review":
      return <Message kind="warn" title={t(`lab.phase.${view.phase}`)} detail={t(`lab.phase.${view.phase}.fine`, vars)} />;
    case "expired":
    case "cancelled":
      return <Message kind="warn" title={t(`lab.phase.${view.phase}`)} detail={t(late ? `lab.phase.${view.phase}.late` : `lab.phase.${view.phase}.fine`, vars)} />;
    case "delivered":
      return <Message kind="good" title={t("lab.phase.delivered", vars)} detail={t("lab.phase.delivered.fine", vars)} />;
    case "kept":
      // "Recovered" only where there was something to recover from.
      return <Message kind="good" title={t(scenario.id === "outage" ? "lab.phase.kept" : `lab.phase.kept.${scenario.id}`)} detail={t("lab.phase.kept.fine", vars)} />;
    case "repeated":
      return <Message kind="good" title={t(counts.repeat === 1 ? "lab.phase.repeated.one" : "lab.phase.repeated", vars)} detail={t("lab.phase.repeated.fine", vars)} />;
  }
}

function deliveryText(t: T, delivery: Delivery, previous: Step | null): string {
  if (!delivery.reached) return t("lab.log.outage");
  const answer = delivery.answer ?? "";
  // Released by this request, held by the shop for a person, or held already when it came.
  const released = previous !== null && previous.after.shop.rights === 0 && delivery.after.shop.rights === 1;
  if (released) return t(delivery.fault === "lost-answer" ? "lab.log.lost" : "lab.log.shipped", { answer });
  if (delivery.after.shop.rights === 0 && delivery.after.shop.review !== null) return t("lab.log.held", { answer });
  return t("lab.log.again", { answer });
}

function LogLine({ step, previous, now, view }: { step: Step; previous: Step | null; now: boolean; view: LabView }) {
  const t = useT();
  const asset = view.scenario.order.currency;
  let text: string;
  if (step.kind === "order") text = t("lab.log.order", { id: invoiceLabel(BigInt(view.scenario.order.invoice)) });
  else if (step.kind === "payment") {
    const amount = money(BigInt(step.amount));
    if (!step.counted) text = t("lab.log.late", { amount, asset, reason: t(step.reason === "invoice expired" ? "lab.reason.expired" : "lab.reason.closed") });
    else if (step.net === null) text = t("lab.log.part", { amount, asset, asked: money(BigInt(step.after.ledger.asked)) });
    else text = t("lab.log.payment", { amount, asset });
  } else if (step.kind === "restart") text = t("lab.log.restart");
  else if (step.kind === "reload") text = t("lab.log.reload", { shipped: step.after.disk.shipped, rights: step.after.shop.rights });
  else if (step.kind === "wait") text = t("lab.log.wait");
  else if (step.kind === "cancel") text = t("lab.log.cancel");
  else text = deliveryText(t, step, previous);

  const failed = step.kind === "delivery" && (step.seen === null || step.seen >= 300);
  return (
    <li data-now={now} aria-current={now ? "step" : undefined}>
      <span className="mono lab__when">{clock(step.at)}</span>
      {step.kind === "delivery" ? (
        <p className="lab__tags">
          <b>{t("lab.log.request", { n: step.request })}</b>
          <span className="lab__tag">{t(`lab.try.${step.try}`)}</span>
          <span className={`lab__tag ${failed ? "lab__tag--bad" : "lab__tag--good"}`}>{step.seen === null ? t("lab.log.noAnswer") : step.seen}</span>
          {step.fault === "outage" ? <span className="lab__tag lab__tag--warn">{t("lab.src.outage")}</span> : null}
          {step.fault === "lost-answer" ? <span className="lab__tag lab__tag--warn">{t("lab.src.lost")}</span> : null}
        </p>
      ) : step.kind === "payment" || step.kind === "wait" || step.kind === "cancel" ? (
        <p className="lab__tags">
          <span className="lab__tag">{t("lab.src.ledger")}</span>
          {step.kind === "payment" && !step.counted ? <span className="lab__tag lab__tag--bad">{t("lab.log.notCounted")}</span> : null}
        </p>
      ) : null}
      <p>{text}</p>
    </li>
  );
}
