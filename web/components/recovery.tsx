"use client";
// The recovery lab: a recording of what the delivery engine and the shop's
// server did when the shop could not be reached, replayed step by step.
//
// The recording is a file made by `npm run trace:recovery`, which ran that
// code on one machine against a simulated ledger. This page reads it and
// nothing else: it calls no shop, no service and no network, signs nothing,
// and every number on it is taken from the recording at the step shown.
import Link from "next/link";
import { useEffect, useMemo, useReducer, type KeyboardEvent } from "react";

import { useT } from "../hooks/language.tsx";
import { money } from "../lib/format.ts";
import { begin, loadTrace, reduce, SCENARIOS, viewOf, type Delivery, type LabAction, type LabState, type LabView, type Step, type Trace } from "../lib/recovery.ts";
import recording from "../lib/recovery-trace.json";
import { invoiceLabel } from "../lib/ui.ts";
import { AppHeader, Message, StatusChip } from "./ui.tsx";

/** How long a step stays up while the replay moves by itself: a pace for reading, measured from nothing. */
const STEP_MS = 1500;
const REGENERATE = "npm run trace:recovery";
/** Read once: the recording is part of the page, not something fetched. */
const LOADED = loadTrace(recording);

/** A moment on the lab's clock. */
const clock = (ms: number) => `t+${ms / 1000} s`;
const MARKS = { done: "done", now: "now", todo: "todo", fail: "fail" } as const;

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

function PanelHead({ id, who, title }: { id: string; who: string; title: string }) {
  return (
    <div className="panel__head">
      <h2 id={id}>{title}</h2>
      <span className="panel__who">{who}</span>
    </div>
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

  const { scenario, step, counts, can } = view;
  const { after } = step;
  const asset = scenario.order.currency;
  const invoice = invoiceLabel(BigInt(scenario.order.invoice));
  const asked = money(BigInt(scenario.order.amount));
  const faults = new Set(scenario.steps.flatMap((one) => (one.kind === "delivery" && one.fault !== null ? [one.fault] : [])));
  const repeatsRecorded = scenario.steps.length - 1 - scenario.recovered;

  const replayNote =
    repeatsRecorded === 0
      ? t("lab.replay.none")
      : view.index < scenario.recovered
        ? t("lab.replay.locked")
        : counts.repeatsLeft > 0
          ? t("lab.replay.left", { n: counts.repeatsLeft })
          : t("lab.replay.done");

  return (
    <main className="shop lab">
      <Head />

      <p className="lab__sources">
        <span className="lab__tag">{t("lab.src.replay")}</span>
        {faults.has("outage") ? <span className="lab__tag lab__tag--warn">{t("lab.src.outage")}</span> : null}
        {faults.has("lost-answer") ? <span className="lab__tag lab__tag--warn">{t("lab.src.lost")}</span> : null}
        <span className="lab__tag">
          {t("lab.src.ledger")} · {t("lab.notTestnet")}
        </span>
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
          {can.pause ? t("lab.pause") : t(view.lastDelivery === null ? "lab.send" : "lab.resume")}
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
            data-bad={one.kind === "delivery" && (one.seen === null || one.seen >= 300)}
            data-end={index === scenario.recovered}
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
              {t(`lab.changed.${change.key}`)} {shown(t, change.key, change.from)} → {shown(t, change.key, change.to)}
            </span>
          ))
        )}
      </p>

      <div className="board">
        <div className="board__col">
          <section className="card panel" aria-labelledby="lab-order">
            <PanelHead id="lab-order" who={t("lab.src.replay")} title={t("lab.order")} />
            <ol className="progress steps">
              {view.timeline.map((item) => (
                <li key={item.key} data-p={MARKS[item.mark]}>
                  <span>{t(`shop.step.${item.key}`, { id: invoice })}</span>
                  <small>{timelineNote(t, view, item.key, asked)}</small>
                </li>
              ))}
            </ol>
          </section>

          <section className="card panel" aria-labelledby="lab-sides">
            <div className="panel__head">
              <h2 id="lab-sides">{t("lab.sides")}</h2>
            </div>
            <div className="lab__side">
              <h3>
                {t("shop.ledgerTitle")}
                <span className="panel__who">
                  {t("lab.src.ledger")} · {t("lab.notTestnet")}
                </span>
              </h3>
              <dl className="facts">
                <div>
                  <dt>
                    {t("lab.ledger.status")} {invoice}
                  </dt>
                  <dd>
                    {after.ledger === "Paid" ? (
                      <StatusChip kind="paid" label={t("status.paid")} />
                    ) : (
                      <StatusChip kind="awaiting" label={t("status.awaitingPayment")} />
                    )}
                  </dd>
                </div>
                <div>
                  <dt>{t("lab.ledger.asked")}</dt>
                  <dd className="mono">
                    {asked} {asset}
                  </dd>
                </div>
                <div>
                  <dt>{t("lab.ledger.net")}</dt>
                  <dd className="mono">{view.payment === null ? <None /> : `${money(BigInt(view.payment.net))} ${asset}`}</dd>
                </div>
                <div>
                  <dt>{t("lab.ledger.fee")}</dt>
                  <dd className="mono">{view.payment === null ? <None /> : `${money(BigInt(view.payment.fee))} ${asset}`}</dd>
                </div>
              </dl>
            </div>
            <div className="lab__side">
              <h3>
                {t("lab.src.sender")}
                <span className="panel__who">{t("lab.src.replay")}</span>
              </h3>
              <dl className="facts">
                <div>
                  <dt>{t("lab.sender.event")}</dt>
                  <dd>{view.payment === null ? t("lab.sender.none") : after.sender.owed ? t("lab.sender.owed") : t("lab.sender.acked")}</dd>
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
            </div>
            <div className="lab__side">
              <h3>
                {t("lab.src.shop")}
                <span className="panel__who">{t("lab.src.replay")}</span>
              </h3>
              <dl className="facts">
                <div>
                  <dt>{t("shop.state")}</dt>
                  <dd>{t(`shop.state.${after.shop.state}`)}</dd>
                </div>
                <div>
                  <dt>{t("shop.deliveries")}</dt>
                  <dd className="mono">{after.shop.received}</dd>
                </div>
                <div>
                  <dt>{t("shop.entitlements")}</dt>
                  <dd className="mono">{after.shop.rights}</dd>
                </div>
                <div>
                  <dt>{t("lab.shop.file")}</dt>
                  <dd>{after.shop.download === 200 ? t("lab.shop.released") : t("lab.shop.locked")}</dd>
                </div>
                <div>
                  <dt>{t("lab.shop.disk")}</dt>
                  <dd className="mono">{after.disk.shipped}</dd>
                </div>
              </dl>
            </div>
          </section>
        </div>

        <div className="board__col">
          <section className="card panel" aria-labelledby="lab-log">
            <PanelHead id="lab-log" who={t("lab.src.replay")} title={t("lab.log")} />
            <ol className="lab__log">
              {view.log.map((one, index) => (
                <LogLine key={index} step={one} previous={index === 0 ? null : (view.log[index - 1] as Step)} now={index === view.index} invoice={invoice} />
              ))}
            </ol>
            <p className="invoice__fine lab__more">
              {view.total - 1 - view.index > 0 ? t("lab.log.more", { n: view.total - 1 - view.index }) : t("lab.log.end")}
            </p>
          </section>

          <section className="card panel" aria-labelledby="lab-about">
            <div className="panel__head">
              <h2 id="lab-about">{t("lab.aboutTitle")}</h2>
            </div>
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

const None = () => {
  const t = useT();
  return <span className="facts__none">{t("lab.ledger.none")}</span>;
};

type T = ReturnType<typeof useT>;

/** A changed value as the screen says it: statuses and yes/no in words, counts as they are. */
function shown(t: T, key: LabView["changed"][number]["key"], value: string): string {
  if (key === "state") return t(`shop.state.${value}`);
  if (key === "owed") return t(value === "true" ? "lab.yes" : "lab.no");
  return value;
}

function timelineNote(t: T, view: LabView, key: LabView["timeline"][number]["key"], asked: string): string {
  const asset = view.scenario.order.currency;
  const { payment, firstReached, counts } = view;
  switch (key) {
    case "opened":
      return t("lab.step.openedSub", { amount: asked, asset });
    case "payment":
      return payment === null ? t("shop.step.paymentWait") : `${t("lab.step.paymentSub", { amount: money(BigInt(payment.amount)), asset })} · ${t("lab.src.ledger")}`;
    case "settled":
      return payment === null
        ? t("shop.step.settledWait")
        : `${t("lab.step.settledSub", { net: money(BigInt(payment.net)), asset, fee: money(BigInt(payment.fee)) })} · ${t("lab.src.ledger")}`;
    case "webhook":
      if (firstReached !== null) return t("lab.step.webhook.done", { request: firstReached.request });
      return counts.requests === 0 ? t("lab.step.webhook.none") : t("lab.step.webhook.fail", { failed: counts.failed });
    case "shipped":
      return counts.rights === 1 ? t("lab.step.shipped.done", { rights: counts.rights }) : t("lab.step.shipped.wait");
  }
}

/** What the banner says for where the order stands. Every figure comes from the step shown. */
function Banner({ view }: { view: LabView }) {
  const t = useT();
  const { scenario, step, counts, payment, firstReached } = view;
  const asset = scenario.order.currency;
  const next = step.after.sender.nextTryAt === null ? "" : clock(step.after.sender.nextTryAt);
  const vars = {
    id: invoiceLabel(BigInt(scenario.order.invoice)),
    amount: money(BigInt(scenario.order.amount)),
    asset,
    net: payment === null ? "" : money(BigInt(payment.net)),
    fee: payment === null ? "" : money(BigInt(payment.fee)),
    failed: counts.failed,
    next,
    request: firstReached?.request ?? "",
    answer: firstReached?.answer ?? "",
    requests: counts.requests,
    received: counts.received,
    shipped: step.after.disk.shipped,
    repeat: counts.repeat,
  };
  switch (view.phase) {
    case "ordered":
    case "paid":
      return <Message title={t(`lab.phase.${view.phase}`)} detail={t(`lab.phase.${view.phase}.fine`, vars)} />;
    case "undelivered":
      return <Message kind="warn" title={t("lab.phase.undelivered")} detail={t(next === "" ? "lab.phase.undelivered.restart" : "lab.phase.undelivered.fine", vars)} />;
    case "unacknowledged":
      return <Message kind="warn" title={t("lab.phase.unacknowledged")} detail={t("lab.phase.unacknowledged.fine", vars)} />;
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
  // Released by this request, or held already when it came.
  const released = previous !== null && previous.after.shop.rights === 0 && delivery.after.shop.rights === 1;
  if (!released) return t("lab.log.again", { answer });
  return t(delivery.fault === "lost-answer" ? "lab.log.lost" : "lab.log.shipped", { answer });
}

function LogLine({ step, previous, now, invoice }: { step: Step; previous: Step | null; now: boolean; invoice: string }) {
  const t = useT();
  let text: string;
  if (step.kind === "order") text = t("lab.log.order", { id: invoice });
  else if (step.kind === "payment") text = t("lab.log.payment");
  else if (step.kind === "restart") text = t("lab.log.restart");
  else if (step.kind === "reload") text = t("lab.log.reload", { shipped: step.after.disk.shipped, rights: step.after.shop.rights });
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
      ) : step.kind === "payment" ? (
        <p className="lab__tags">
          <span className="lab__tag">{t("lab.src.ledger")}</span>
        </p>
      ) : null}
      <p>{text}</p>
    </li>
  );
}
