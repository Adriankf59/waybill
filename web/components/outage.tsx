"use client";
// The shop, taken offline for one order: the buyer switches its server off,
// pays, sees each webhook turned away, brings it back, and the file arrives.
//
// The outage is the server's own (`packages/shop/src/shop.ts`), on a real
// payment. Where it stands comes from `outageStage` in `lib/order.ts`, each
// try from the shop's answer, and the wait from the sender's; nothing here
// is counted or timed by the page itself, except the seconds in between.
import Link from "next/link";
import { useEffect, useReducer, useState } from "react";

import { useT } from "../hooks/language.tsx";
import { usePoll } from "../hooks/poll.ts";
import { webhookStatus } from "../lib/config.ts";
import { outageStage, triesOf, type OrderModel, type OutageStage } from "../lib/order.ts";
import type { OrderView } from "../lib/shop.ts";
import { reason } from "../lib/ui.ts";
import { Message, RightIcon, Spinner } from "./ui.tsx";

const STATUS_POLL_MS = 3000;
/** A press takes at least this long, so that a double click is one press and not a switch there and back. */
const PRESS_MS = 500;

/**
 * Seconds until the sender's next try, by the service's own word, counted
 * down in between. Null while it has said nothing. The service gives the
 * wait and not a time of day, so a browser whose clock is off counts right.
 */
function useNextTry(vault: string, waiting: boolean): number | null {
  const [due, setDue] = useState<number | null>(null);
  const [, tick] = useReducer((count: number) => count + 1, 0);
  usePoll(
    async () => {
      const status = await webhookStatus(vault);
      const wait = status?.failing ? (status.nextAttemptIn ?? null) : null;
      setDue(wait === null ? null : performance.now() + wait);
    },
    STATUS_POLL_MS,
    waiting,
  );
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [waiting]);
  return waiting && due !== null ? Math.max(0, Math.ceil((due - performance.now()) / 1000)) : null;
}

type Pressing = "taking" | "bringing" | null;

/**
 * The card on an order's page. Draws nothing for an order that has no outage
 * to show or to offer. `onSwitch` asks the shop, and rejects with its reason.
 *
 * `run` is there while a run (`outage-run.tsx`) is going on this order: it
 * holds the switch then, so the card shows what it presses and has no button
 * of its own.
 */
export function Outage({
  order,
  model,
  onSwitch,
  run,
}: {
  order: OrderView;
  model: OrderModel;
  onSwitch: (down: boolean) => Promise<void>;
  run?: { pressing: Pressing };
}) {
  const stage = outageStage(model, order.outage);
  // The sender's word on a vault is about the event it is stuck on. That is this order's once the shop has turned one of its away.
  const next = useNextTry(order.vault, (stage === "unheard" || stage === "back") && model.shop.refused > 0);
  /** Which way the switch was pressed, until it is through. The order can have moved on by then, so the stage does not say. */
  const [busy, setBusy] = useState<Pressing>(null);
  const [error, setError] = useState("");

  const press = async (down: boolean) => {
    setError("");
    setBusy(down ? "taking" : "bringing");
    const pause = new Promise((resolve) => setTimeout(resolve, PRESS_MS));
    try {
      await onSwitch(down);
    } catch (failure) {
      setError(reason(failure));
    }
    await pause;
    setBusy(null);
  };

  if (stage === null) return null;
  return (
    <OutageCard
      stage={stage}
      tries={triesOf(order)}
      most={order.outage.most}
      next={next}
      busy={run === undefined ? busy : run.pressing}
      hands={run === undefined}
      error={error}
      onPress={(down) => void press(down)}
    />
  );
}

export function OutageCard({
  stage,
  tries,
  most,
  next,
  busy,
  hands = true,
  error,
  onPress,
}: {
  stage: OutageStage;
  tries: ReturnType<typeof triesOf>;
  /** After how many refusals the server comes back by itself. */
  most: number;
  /** Seconds to the sender's next try, where it is known. */
  next: number | null;
  busy: Pressing;
  /** Whether the switch is the visitor's. It is not while a run is going. */
  hands?: boolean;
  error: string;
  onPress: (down: boolean) => void;
}) {
  const t = useT();
  const offline = stage === "off" || stage === "paying" || stage === "unheard";
  return (
    <section className="card panel outage" data-stage={stage} aria-labelledby="order-outage">
      <div className="outage__say" aria-live="polite">
        <h2 id="order-outage">{t(`shop.outage.${stage}`)}</h2>
        <p>{t(stage === "off" && !hands ? "run.off.fine" : `shop.outage.${stage}.fine`, { tries: tries.length })}</p>
        {offline ? <p>{t("shop.outage.most", { most })}</p> : null}
      </div>
      <div className="outage__do">
        {busy !== null ? (
          <span className="btn btn--wait">
            <Spinner />
            {t(busy === "taking" ? "shop.outage.taking" : "shop.outage.bringing")}
          </span>
        ) : !hands ? null : stage === "offer" ? (
          <button type="button" className="btn btn--ghost" onClick={() => onPress(true)}>
            {t("shop.outage.take")}
          </button>
        ) : offline ? (
          // Blue only once it is the next thing to do: until then that is to pay.
          <button type="button" className={`btn ${stage === "unheard" ? "btn--blue" : "btn--ghost"}`} onClick={() => onPress(false)}>
            {t("shop.outage.bring")}
          </button>
        ) : stage === "recovered" ? (
          <Link className="link" href="/recovery/">
            {t("shop.outage.lab")}
            <RightIcon />
          </Link>
        ) : null}
        {/* Not in the part that is read out: it changes every second. */}
        {next !== null ? (
          <p className="outage__next mono" role="timer">
            {next > 0 ? t("shop.outage.next", { seconds: next }) : t("shop.outage.nextNow")}
          </p>
        ) : null}
      </div>
      {tries.length > 0 ? (
        <ol className="outage__tries" aria-label={t("shop.outage.tries")}>
          {tries.map((one, index) => (
            <li key={index} data-answer={one.answer}>
              <b className="mono">{one.answer}</b>
              <span>{t(one.answer === 204 ? "shop.outage.stored" : "shop.outage.refused")}</span>
              {one.after !== null ? <small>{t("shop.outage.later", { seconds: one.after })}</small> : null}
            </li>
          ))}
        </ol>
      ) : null}
      {error ? <Message kind="bad" className="outage__error" title={t("shop.outage.failed")} detail={error} /> : null}
    </section>
  );
}
