"use client";
// The recovery lab: a recording of what the delivery engine and the shop's
// server did around a payment, replayed step by step and shown from both
// sides of the order.
//
// The recordings are two files. `npm run trace:recovery:testnet` ran that
// code on one machine around a real payment, read from a recording of
// testnet: the payment is testnet's, the outage is the lab's. `npm run
// trace:recovery` ran it against a simulated ledger. This page reads them and
// nothing else: it calls no shop, no service and no network, signs nothing,
// and every number on it is taken from the recording at the step shown. The
// customer's and the merchant's view are the ones the demo shop's order
// page draws, fed from the recording instead of a live order.
import Link from "next/link";
import { useEffect, useMemo, useReducer, type KeyboardEvent } from "react";

import { useLanguage, useT } from "../hooks/language.tsx";
import { money } from "../lib/format.ts";
import type { StepKey } from "../lib/order.ts";
import { parseProofs, type OrderProof } from "../../packages/shop/src/proof.ts";
import {
  explorer,
  linkedProof,
  loadTrace,
  openDesk,
  RECORDED_TRACE_SCHEMA,
  reduceDesk,
  replayOf,
  scenariosOf,
  shelfOf,
  viewOf,
  type ChangeKey,
  type Delivery,
  type DeskAction,
  type DeskState,
  type LabView,
  type Missing,
  type RecordedPayment,
  type Replay,
  type SourceKind,
  type Step,
} from "../lib/recovery.ts";
import published from "../lib/proofs.json";
import testnetRecording from "../lib/recovery-testnet.json";
import fixtureRecording from "../lib/recovery-trace.json";
import { invoiceLabel, when } from "../lib/ui.ts";
import { CustomerView, MerchantView, OrderTimeline, OrderViews, PanelHead } from "./order-views.tsx";
import { AppHeader, Message } from "./ui.tsx";

/** How long a step stays up while the replay moves by itself: a pace for reading, measured from nothing. */
const STEP_MS = 1500;
const REGENERATE: Record<SourceKind, string> = { "recorded-testnet": "npm run trace:recovery:testnet", fixture: "npm run trace:recovery" };
/** Read once: the recordings are part of the page, not something fetched. */
const SHELF = shelfOf({ recorded: loadTrace(testnetRecording), fixture: loadTrace(fixtureRecording) });
/** The proofs the site publishes: a recorded payment's link to one is drawn only when the two name the same paid event. */
const PROOFS: OrderProof[] = (() => {
  try {
    return parseProofs(published).proofs;
  } catch {
    return [];
  }
})();

/** A moment on the lab's clock. */
const clock = (ms: number) => `t+${ms / 1000} s`;

export function RecoveryPage() {
  return (
    <>
      <AppHeader current="recovery" />
      {SHELF.replays.length > 0 ? <Lab replays={SHELF.replays} missing={SHELF.missing} /> : <Broken reasons={SHELF.missing.map((one) => one.reason)} />}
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

function Command({ sources }: { sources: SourceKind[] }) {
  const t = useT();
  return (
    <p className="lab__cmd">
      <span>{t("lab.about.again")}</span>
      {sources.map((source) => (
        <code key={source} className="mono">
          {REGENERATE[source]}
        </code>
      ))}
    </p>
  );
}

/** Recordings that are missing or damaged are said to be so. No part of them is shown. */
function Broken({ reasons }: { reasons: string[] }) {
  const t = useT();
  return (
    <main className="shop lab">
      <Head />
      <Message kind="bad" title={t("lab.broken")} detail={reasons.join(" ")} />
      <p className="lab__hint">{t("lab.broken.fine")}</p>
      <Command sources={["recorded-testnet", "fixture"]} />
    </main>
  );
}

/** The lab itself. `start` opens it elsewhere than the first recording's opening step, for a test that draws a given step. */
export function Lab({ replays, missing, start }: { replays: Replay[]; missing: Missing[]; start?: DeskState }) {
  const t = useT();
  const [desk, dispatch] = useReducer((current: DeskState, action: DeskAction) => reduceDesk(replays, current, action), replays, (given) => start ?? openDesk(given));
  const { source, trace } = replayOf(replays, desk.source);
  const state = desk.lab;
  const view = useMemo(() => viewOf(trace, state), [trace, state]);
  const recorded: RecordedPayment | null = trace.schema === RECORDED_TRACE_SCHEMA ? trace.source : null;

  // One timer at most. It belongs to the state it was set in, and leaving
  // that state by any button, the source included, clears it before another can be set.
  useEffect(() => {
    if (!desk.lab.playing) return;
    const timer = setTimeout(() => dispatch({ type: "tick" }), STEP_MS);
    return () => clearTimeout(timer);
  }, [desk]);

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
  // What the ledger part is, in a word and as the label under the merchant's view: a recorded testnet payment, or fixtures.
  const ledgerWord = recorded === null ? t("lab.src.ledger") : t("lab.src.recorded");
  const ledgerTag = recorded === null ? `${t("lab.src.ledger")} · ${t("lab.notTestnet")}` : t("lab.src.recorded");
  const shopTag = `${t("order.src.shop")} · ${t("lab.src.replay")}`;

  const replayNote =
    repeatsRecorded === 0
      ? t("lab.replay.none")
      : view.index < scenario.recovered
        ? t("lab.replay.locked")
        : counts.repeatsLeft > 0
          ? t("lab.replay.left", { n: counts.repeatsLeft })
          : t("lab.replay.done");
  // The replay-all button in the words of the step shown: how many repeats are left, or, once they have all been played, how many were.
  const replayAllLabel =
    counts.repeatsLeft === 0 && view.index > scenario.recovered
      ? t("lab.replayAll.done", { n: counts.repeat })
      : counts.repeatsLeft === 1
        ? t("lab.replayAll.one")
        : t("lab.replayAll", { n: counts.repeatsLeft > 0 ? counts.repeatsLeft : repeatsRecorded });
  // What the first button does next, in the scenario's own words.
  const go = can.pause ? "lab.pause" : view.lastDelivery !== null ? "lab.resume" : model.stage === "paid_pending" ? "lab.send" : "lab.play";

  return (
    <main className="shop lab">
      <Head />

      {missing.map((one) => (
        <Message
          key={one.source}
          kind="warn"
          title={t(one.source === "recorded-testnet" ? "lab.recorded.unavailable" : "lab.fixture.unavailable")}
          detail={one.code === "other-source" ? t("lab.missing.otherSource") : one.reason}
        />
      ))}

      {/* The two choices on one row, so the buttons and the counts above them fit the first screen; what each choice is follows below. */}
      <div className="lab__picks">
        {replays.length > 1 ? (
          <div className="lab__pick">
            <span id="lab-source">{t("lab.source")}</span>
            <div className="seg" role="group" aria-labelledby="lab-source">
              {replays.map((one) => (
                <button key={one.source} type="button" aria-pressed={desk.source === one.source} onClick={() => dispatch({ type: "source", source: one.source })}>
                  {t(one.source === "recorded-testnet" ? "lab.src.recorded" : "lab.src.ledger")}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <div className="lab__pick">
          <span id="lab-scenario">{t("lab.scenario")}</span>
          <div className="seg" role="group" aria-labelledby="lab-scenario">
            {scenariosOf(trace).map((id) => (
              <button key={id} type="button" aria-pressed={state.scenario === id} onClick={() => dispatch({ type: "pick", scenario: id })}>
                {t(`lab.scenario.${id}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {recorded === null ? (
        <p className="lab__sources">
          <span className="lab__tag">{t("lab.src.replay")}</span>
          {faults.has("outage") ? <span className="lab__tag lab__tag--warn">{t("lab.src.outage")}</span> : null}
          {faults.has("lost-answer") ? <span className="lab__tag lab__tag--warn">{t("lab.src.lost")}</span> : null}
          <span className="lab__tag">{ledgerTag}</span>
          <span className="lab__real">
            {t("lab.real")}{" "}
            <Link className="link" href="/shop/">
              {t("common.shop").toLowerCase()}
            </Link>
            .
          </span>
        </p>
      ) : (
        <p className="lab__sources">
          <span className="lab__tag">{t("lab.src.replay")}</span>
          {/* The one label this source is shown under, in every scenario: the payment is testnet's, the shop's side is the lab's. */}
          <span className="lab__tag lab__tag--warn lab__tag--source">{`${t("lab.src.recorded")} · ${t("lab.src.merchantOutage")}`}</span>
          {faults.has("lost-answer") ? <span className="lab__tag lab__tag--warn">{t("lab.src.lost")}</span> : null}
          <span className="lab__real">
            {t("lab.recorded.split")} {t("lab.real.recorded")}{" "}
            <Link className="link" href="/shop/">
              {t("common.shop").toLowerCase()}
            </Link>
            .
          </span>
        </p>
      )}

      <p className="lab__about">
        <b>{t(`lab.scenario.${state.scenario}`)}.</b> {t(`lab.about.${state.scenario}`)}
      </p>

      {/* What happened in words, and beside it where the order stands, right above the buttons that move it: the buyer's
          file and the three counts a press changes. The cards further down say what each one counts. */}
      <div className="lab__console">
        <div className="lab__status" aria-live="polite">
          <Banner view={view} />
        </div>

        <dl className="lab__score" aria-label={t("lab.score")}>
          <div data-access={after.shop.download === 200 ? "released" : "locked"}>
            <dt>{t("lab.score.file")}</dt>
            <dd>{after.shop.download === 200 ? t("lab.shop.released") : t("lab.shop.locked")}</dd>
          </div>
          <div>
            <dt>{t("lab.m.requests")}</dt>
            <dd>{counts.requests}</dd>
          </div>
          <div>
            <dt>{t("lab.m.received")}</dt>
            <dd>{counts.received}</dd>
          </div>
          <div data-rights={counts.rights}>
            <dt>{t("lab.m.rights")}</dt>
            <dd>{counts.rights}</dd>
          </div>
        </dl>
      </div>

      <div className="lab__controls" role="group" aria-label={t("lab.controls")} onKeyDown={stepWithKeys}>
        {/* Blue only while it can act, so one blue button at most stands for the next press. */}
        <button type="button" className={`btn ${can.resume || can.pause ? "btn--blue" : "btn--ghost"}`} aria-disabled={!can.resume && !can.pause} onClick={() => dispatch({ type: can.pause ? "pause" : "resume" })}>
          {t(go)}
        </button>
        {/* Every recorded repeat with one press, played one per beat; the buttons beside it still step one at a time. */}
        {repeatsRecorded > 1 ? (
          <button type="button" className={`btn ${can.replayAll ? "btn--blue" : "btn--ghost"}`} aria-disabled={!can.replayAll} onClick={() => dispatch({ type: "replayAll" })}>
            {replayAllLabel}
          </button>
        ) : null}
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
          opened: timelineNote(t, view, "opened", ledgerWord),
          payment: timelineNote(t, view, "payment", ledgerWord),
          settled: timelineNote(t, view, "settled", ledgerWord),
          webhook: timelineNote(t, view, "webhook", ledgerWord),
          shipped: timelineNote(t, view, "shipped", ledgerWord),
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
            ledgerTag={ledgerTag}
            shopTag={shopTag}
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
              <LogLine key={index} step={one} previous={index === 0 ? null : (view.log[index - 1] as Step)} now={index === view.index} view={view} ledgerWord={ledgerWord} />
            ))}
          </ol>
          {view.index === view.total - 1 && scenario.reopened !== undefined ? (
            <p className="invoice__fine lab__more">
              {t("lab.reopened", { arrivals: scenario.reopened.shop.received, rights: scenario.reopened.shop.rights, shipped: scenario.reopened.disk.shipped })}
            </p>
          ) : null}
          <p className="invoice__fine lab__more">
            {view.total - 1 - view.index > 0 ? t("lab.log.more", { n: view.total - 1 - view.index }) : t("lab.log.end")}
          </p>
        </section>

        <div className="lab__stack">
          {recorded !== null ? <RecordedFacts payment={recorded} /> : null}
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
              {/* The second note says what the ledger part is: fixtures, or a recorded testnet payment. Around that payment the third says who sent the repeats too. */}
              {[1, 2, 3, 4, 5].map((n) => (
                <li key={n}>{recorded !== null && n === 2 ? t("lab.about.recorded") : recorded !== null && n === 3 ? t("lab.about.recorded.door") : t(`lab.about.${n}`)}</li>
              ))}
            </ul>
            <Command sources={[source]} />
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

/** What stands under each of the five steps, from the recording. `simulated` names where the ledger part comes from. */
function timelineNote(t: T, view: LabView, key: StepKey, simulated: string): string {
  const { model, firstReached, counts, scenario } = view;
  const asset = scenario.order.currency;
  const ledger = model.ledger;
  const mark = model.timeline.find((item) => item.key === key)?.mark;
  switch (key) {
    case "opened":
      // Around a recorded payment the invoice is the recorded one, opened on testnet: its step says so, like the payment's.
      return scenario.reopened === undefined ? t("lab.step.openedSub", { amount: money(model.shop.asked), asset }) : `${t("lab.step.openedSub", { amount: money(model.shop.asked), asset })} · ${simulated}`;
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

function LogLine({ step, previous, now, view, ledgerWord }: { step: Step; previous: Step | null; now: boolean; view: LabView; ledgerWord: string }) {
  const t = useT();
  const asset = view.scenario.order.currency;
  let text: string;
  // Around a recorded payment the order is the replay's own, for an invoice the recording shows opened on testnet.
  if (step.kind === "order") text = t(view.scenario.reopened !== undefined ? "lab.log.order.recorded" : "lab.log.order", { id: invoiceLabel(BigInt(view.scenario.order.invoice)) });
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
          {/* Around a recorded payment a repeat is the lab's own: the sender did not send it, and no network brought it. */}
          <span className="lab__tag">{t(step.try === "repeat" && view.scenario.reopened !== undefined ? "lab.try.repeat.lab" : `lab.try.${step.try}`)}</span>
          <span className={`lab__tag ${failed ? "lab__tag--bad" : "lab__tag--good"}`}>{step.seen === null ? t("lab.log.noAnswer") : step.seen}</span>
          {step.fault === "outage" ? <span className="lab__tag lab__tag--warn">{t("lab.src.outage")}</span> : null}
          {step.fault === "lost-answer" ? <span className="lab__tag lab__tag--warn">{t("lab.src.lost")}</span> : null}
        </p>
      ) : step.kind === "payment" || step.kind === "wait" || step.kind === "cancel" ? (
        <p className="lab__tags">
          <span className="lab__tag">{ledgerWord}</span>
          {step.kind === "payment" && !step.counted ? <span className="lab__tag lab__tag--bad">{t("lab.log.notCounted")}</span> : null}
        </p>
      ) : null}
      <p>{text}</p>
    </li>
  );
}

/** A hash or an id cut short, whole in its title and its link. */
const short = (text: string) => `${text.slice(0, 8)}…${text.slice(-4)}`;

function TxLink({ hash }: { hash: string }) {
  return (
    <a className="mono" href={explorer.tx(hash)} target="_blank" rel="noopener" title={hash}>
      {short(hash)}
    </a>
  );
}

/**
 * What the recording says of the payment, with the explorer's page of each
 * of its transactions and of its vault: the only links to a network on this
 * page, and only for the part that happened on one. Every value is the
 * trace's own.
 */
function RecordedFacts({ payment }: { payment: RecordedPayment }) {
  const t = useT();
  const { lang } = useLanguage();
  const asset = payment.currency;
  const range = payment.recording.ranges.find(([from, to]) => from <= payment.opened.ledger && to >= payment.settlement.ledger);
  const proof = linkedProof(payment, PROOFS);
  return (
    <section className="card panel lab__facts" aria-labelledby="lab-recorded">
      <PanelHead id="lab-recorded" who={t("lab.src.recorded")} title={t("lab.recorded.title")} />
      <p className="invoice__fine">{t("lab.recorded.fine")}</p>
      <dl className="facts">
        <div>
          <dt>{t("lab.recorded.vault")}</dt>
          <dd>
            {invoiceLabel(BigInt(payment.invoice))} ·{" "}
            <a className="mono" href={explorer.contract(payment.vault)} target="_blank" rel="noopener" title={payment.vault}>
              {short(payment.vault)}
            </a>
          </dd>
        </div>
        <div>
          <dt>{t("lab.recorded.opened")}</dt>
          <dd>
            {t("lab.recorded.ledger", { ledger: payment.opened.ledger })} · <TxLink hash={payment.opened.tx} />
          </dd>
        </div>
        {payment.payments.map((one) => (
          <div key={one.event}>
            <dt>{t("lab.recorded.payment")}</dt>
            <dd>
              {t("lab.recorded.paymentFine", { amount: money(BigInt(one.amount)), asset, mux: one.muxId })} · {t("lab.recorded.ledger", { ledger: one.ledger })} · <TxLink hash={one.tx} />
            </dd>
          </div>
        ))}
        <div>
          <dt>{t("lab.recorded.settlement")}</dt>
          <dd>
            {t("lab.recorded.settlementFine", { net: money(BigInt(payment.settlement.net)), fee: money(BigInt(payment.settlement.fee)), asset })} · {t("lab.recorded.ledger", { ledger: payment.settlement.ledger })} ·{" "}
            <TxLink hash={payment.settlement.tx} />
          </dd>
        </div>
        <div>
          <dt>{t("lab.recorded.event")}</dt>
          <dd className="mono" title={payment.settlement.paid}>
            {payment.settlement.paid}
          </dd>
        </div>
        <div>
          <dt>{t("lab.recorded.recording")}</dt>
          <dd className="mono" title={payment.recording.sha256}>
            {t("lab.recorded.recordingFine", { sha: short(payment.recording.sha256), from: range?.[0] ?? "", to: range?.[1] ?? "", at: when(lang, Date.parse(payment.recording.recordedAt), true) })}
          </dd>
        </div>
      </dl>
      {proof === null ? null : (
        <p className="invoice__fine">
          <Link className="link" href={`/proof/?id=${proof}`}>
            {t("lab.recorded.proofGo")}
          </Link>
          . {t("lab.recorded.proofFine")}
        </p>
      )}
    </section>
  );
}
