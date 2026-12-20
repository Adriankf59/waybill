"use client";
// The integration playground's replay: the recorded run of
// `examples/integration/`, sent one request at a time.
//
// It replays a recording and nothing else. Every answer, count and stored
// record on it is read from the recording at the request shown; nothing is
// sent anywhere, nothing is typed in, and no secret is involved.
import { useReducer } from "react";

import { useT } from "../hooks/language.tsx";
import { answerText, diskText, replay, REPLAY_START, replayView, requestText, type Effect, type RecordedDelivery, type Replay, type ReplayAction, type Run } from "../lib/integration.ts";

/** How an answer is marked. The words say it; the colour only repeats them. */
function tone(delivery: RecordedDelivery, effect: Effect): string {
  if (delivery.status === null) return " lab__tag--warn";
  if (effect === "refused") return " lab__tag--bad";
  return effect === "granted" ? " lab__tag--good" : "";
}

/** The replay at one point of the recording. A pure view: the same recording and point always draw the same panel. */
export function ReplayPanel({ run, state, onAction }: { run: Run; state: Replay; onAction: (action: ReplayAction) => void }) {
  const t = useT();
  const total = run.deliveries.length;
  const view = replayView(run, state);
  const last = view.last;

  return (
    <figure className="play" aria-labelledby="play-title">
      <figcaption className="play__head">
        <strong id="play-title">{t("play.title")}</strong>
        <span className="lab__tags">
          <span className="lab__tag">{t("lab.src.replay")}</span>
          <span className="lab__tag lab__tag--warn">{t("lab.src.ledger")}</span>
          <span className="lab__tag">{t("play.src.sanitized")}</span>
        </span>
      </figcaption>

      <div className="play__controls" role="group" aria-label={t("play.controls")}>
        <button type="button" className="btn btn--blue btn--small" disabled={view.next === null} onClick={() => onAction("next")}>
          {view.next === null ? t("play.done") : t(`play.send.${view.next.kind}`)}
        </button>
        <button type="button" className="btn btn--ghost btn--small" disabled={view.log.length === 0} onClick={() => onAction("reset")}>
          {t("lab.reset")}
        </button>
        <span className="play__count">{t("play.count", { sent: view.log.length, total })}</span>
      </div>

      <dl className="play__meter">
        <div>
          <dt>{t("play.meter.requests")}</dt>
          <dd>{view.log.length}</dd>
        </div>
        <div>
          <dt>{t("play.meter.received")}</dt>
          <dd>{view.received}</dd>
        </div>
        <div>
          <dt>{t("play.meter.entitlements")}</dt>
          <dd>{view.entitlements}</dd>
        </div>
      </dl>

      {/* Said aloud when it changes: what the last request came to. */}
      <p className="play__status" role="status">
        {last === null ? t("play.empty") : `${t(`play.kind.${last.delivery.kind}`)}. ${t(`play.effect.${last.effect}`, { wait: last.delivery.retryInSeconds ?? 0 })}`}
      </p>

      {view.log.length > 0 ? (
        <ol className="play__log" aria-label={t("play.log")}>
          {view.log.map(({ delivery, effect }, index) => (
            <li key={index} data-now={index === view.log.length - 1 ? "true" : undefined}>
              <span className="mono play__when">{t("play.when", { at: delivery.at })}</span>
              <span className="play__what">{t(`play.kind.${delivery.kind}`)}</span>
              <span className={`lab__tag${tone(delivery, effect)}`}>{answerText(delivery) ?? t("play.noAnswer")}</span>
            </li>
          ))}
        </ol>
      ) : null}

      <div className="play__wire">
        {last === null ? null : (
          <div>
            <p className="play__label">{t("play.sent")}</p>
            <pre tabIndex={0}>{requestText(run, last.delivery)}</pre>
          </div>
        )}
        <div>
          <p className="play__label">{t("play.disk")}</p>
          <pre tabIndex={0}>{diskText(run, last?.delivery ?? null)}</pre>
        </div>
      </div>

      <p className="play__fine">{t("play.clock")}</p>
    </figure>
  );
}

/** The replay with its own place in the recording, starting before the first request. */
export function DeliveryReplay({ run }: { run: Run }) {
  const total = run.deliveries.length;
  const [state, dispatch] = useReducer((current: Replay, action: ReplayAction) => replay(current, action, total), REPLAY_START);
  return <ReplayPanel run={run} state={state} onAction={dispatch} />;
}
