"use client";
// The outage on one press, drawn: the button that starts a run, its steps
// with their state, the seconds, and the way to stop it and go on by hand.
//
// What comes next is worked out in `lib/outage-run.ts`. In here are the real
// shop and the real demo wallet a run works with, through the functions the
// page's own buttons call, and the two cards. A run is started by a button's
// handler and by nothing else: a link that names it only shows the button.
import { useEffect, useLayoutEffect, useReducer, useRef, useState, type FocusEvent, type ReactNode } from "react";

import { useT } from "../hooks/language.tsx";
import {
  clockFrom,
  isSlow,
  nextMove,
  NOTHING_YET,
  runOutage,
  stepsOf,
  type RunClock,
  type RunDeps,
  type RunEnd,
  type RunFacts,
  type RunStep,
} from "../lib/outage-run.ts";
import { loadOrder, placeOrder, switchShop, type OrderView } from "../lib/shop.ts";
import { filledDemoWallet, payInvoice, type Wallet } from "../lib/wallet.ts";
import { Message, Spinner } from "./ui.tsx";

/** What a run buys. It pays in XLM, which the demo wallet has from the start. */
export const RUN_PRODUCT = "icons";

/* ------------------------------------------------------------------ the run */

/** Its clock counts milliseconds on the browser's clock that only goes forward. */
export interface OutageRun extends RunClock {
  /** `none` before one was started on this page. `stopping` while what was under way at the stop is seen through. */
  state: "none" | "going" | "stopping" | RunEnd["state"];
  facts: RunFacts;
  /** Why the last step did not go through, as `RunEnd` has it. Drawn through `t`, which leaves what is no key as it is. */
  why: string;
  /** Null until it has. */
  endedAt: number | null;
}

const NO_RUN: OutageRun = { state: "none", facts: NOTHING_YET, began: 0, times: {}, pressed: 0, whole: true, why: "", endedAt: null };

export const isGoing = (run: OutageRun): boolean => run.state === "going" || run.state === "stopping";

/** Which way a run is pressing the outage switch at this moment. */
export function pressingOf(run: OutageRun): "taking" | "bringing" | null {
  const move = nextMove(run.facts)?.make;
  return move === "offline" ? "taking" : move === "back" ? "bringing" : null;
}

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    if (signal.aborted) end();
    else signal.addEventListener("abort", end);
  });

/** The shop and the wallet of one run, which `signal` can stop. */
function depsOf(signal: AbortSignal, walletName: string, onPlaced: (order: OrderView) => void): RunDeps {
  let wallet: Wallet | null = null;
  return {
    shop: {
      place: async () => {
        const order = await placeOrder(RUN_PRODUCT, "XLM");
        onPlaced(order);
        return order;
      },
      load: loadOrder,
      switchShop,
    },
    wallet: {
      fill: async (order) => {
        // The press that started the run was the yes to its payment. A stop takes it back for as long as nothing is signed.
        const ready = await filledDemoWallet(walletName, BigInt(order.amount), async () => !signal.aborted);
        wallet = ready.wallet;
        return ready.filled ? "filled" : "held";
      },
      pay: async (order) => {
        if (wallet === null) throw new Error("The demo wallet was not opened");
        return payInvoice(wallet, order.vault, BigInt(order.invoice));
      },
    },
    now: () => performance.now(),
    pause,
  };
}

/**
 * The page's one run. `start` begins it from where `from` says an order
 * stands, or with an order of its own; `onPlaced` is told of that order.
 */
export function useOutageRun(onPlaced: (order: OrderView) => void): OutageRun & { start: (from?: RunFacts) => void; stop: () => void } {
  const t = useT();
  const [run, setRun] = useState<OutageRun>(NO_RUN);
  const running = useRef<AbortController | null>(null);

  // Whoever leaves the shop's pages has stopped it. An order that is still being opened then does not call them back.
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
      running.current?.abort();
    };
  }, []);

  const start = (from: RunFacts = NOTHING_YET) => {
    if (running.current !== null) return; // one at a time: a double click starts one
    const controller = new AbortController();
    running.current = controller;
    const clock = clockFrom(from, run, performance.now());
    setRun({ ...NO_RUN, ...clock, state: "going", facts: from });
    const deps = depsOf(controller.signal, t("wallet.demo"), (order) => {
      if (!left.current) onPlaced(order);
    });
    void runOutage(from, deps, controller.signal, (facts, times) => setRun((now) => ({ ...now, facts, times })), clock).then((end) => {
      running.current = null;
      setRun((now) => ({ ...now, state: end.state, why: end.state === "failed" ? end.why : "", endedAt: performance.now() }));
    });
  };
  const stop = () => {
    if (running.current === null) return;
    running.current.abort();
    setRun((now) => (now.state === "going" ? { ...now, state: "stopping" } : now));
  };
  return { ...run, start, stop };
}

/* ---------------------------------------------------------------- the cards */

/** What stands under each step: what only the page knows, such as a link to a transaction. */
export type RunNotes = Partial<Record<RunStep, ReactNode>>;

/** The seconds a run has taken so far, or took. */
function useSeconds(run: OutageRun): number {
  const [, tick] = useReducer((count: number) => count + 1, 0);
  const going = isGoing(run);
  useEffect(() => {
    if (!going) return;
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [going]);
  return Math.floor(((run.endedAt ?? performance.now()) - run.began) / 1000);
}

/** Whether nothing on the page has the keyboard's focus, as after the element that had it was taken away. */
const focusIsLost = () => document.activeElement === null || document.activeElement === document.body;

/**
 * Every button of a run goes when it is pressed, and another comes in its
 * place. The keyboard's focus would go with it, back to the top of the page. So
 * the card's heading gets it: the next button is a Tab away, and a second press
 * of the same key presses nothing. Only when the focus was in the card, or
 * `handed` to it by a button of the page before: whoever is elsewhere on the
 * page stays there. `card` goes on the card's element, `title` on its heading.
 */
function useFocusKept(handed = false) {
  const heading = useRef<HTMLHeadingElement>(null);
  const inside = useRef(false);
  useLayoutEffect(() => {
    if (handed && focusIsLost()) heading.current?.focus({ preventScroll: true });
  }, []);
  // After every drawing: which button went, and with which one, is not for this to know.
  useLayoutEffect(() => {
    if (inside.current && focusIsLost()) heading.current?.focus({ preventScroll: true });
  });
  return {
    title: { ref: heading, tabIndex: -1 },
    card: {
      onFocus: () => {
        inside.current = true;
      },
      // An element that is taken away says nothing. One that still is the page's active element has lost it to another window, not to this page.
      onBlur: ({ target }: FocusEvent) => {
        inside.current = document.activeElement === target;
      },
    },
  };
}

const Clock = ({ run, seconds }: { run: OutageRun; seconds: number }) => {
  const t = useT();
  // Not read out: it changes every second. At the end it says what it has counted: all of it, or what came after a reload.
  return (
    <p className="run__clock mono" role="timer">
      {run.state === "done" ? t(run.whole ? "run.inAll" : "run.sinceOn", { seconds: run.times.release ?? seconds }) : t("run.seconds", { seconds })}
    </p>
  );
};

/** The steps, each with its mark, what is known of it, and the second it was through. The one a run stands at is under way only while it is `going`. */
function Steps({ facts, going, failed = false, times = {}, notes = {} }: { facts: RunFacts; going: boolean; failed?: boolean; times?: RunClock["times"]; notes?: RunNotes }) {
  const t = useT();
  return (
    <ol className="progress steps run__steps">
      {stepsOf(facts, failed).map(({ key, mark }) => (
        <li key={key} data-p={mark}>
          <span>
            {t(`run.step.${key}`)} <i className="run__mark">({t(mark === "now" && !going ? "run.mark.next" : `run.mark.${mark}`)})</i>
          </span>
          {times[key] !== undefined ? <b className="run__at mono">{t("run.seconds", { seconds: times[key] })}</b> : null}
          {notes[key] ? <small>{notes[key]}</small> : null}
        </li>
      ))}
    </ol>
  );
}

/** Stops a run, and says what a stop cannot take back. */
function StopButton({ run, onStop }: { run: OutageRun; onStop: () => void }) {
  const t = useT();
  if (run.state === "stopping") {
    return (
      <>
        <span className="btn btn--wait btn--small">
          <Spinner />
          {t("run.stopping")}
        </span>
        <p className="run__fine">{t("run.stopping.fine")}</p>
      </>
    );
  }
  return (
    <button type="button" className="btn btn--ghost btn--small" onClick={onStop}>
      {t("run.stop")}
    </button>
  );
}

/**
 * The storefront's card: what a run does, and the button that starts one.
 * `open` shows its steps before any is taken, for whoever followed a link to
 * it. Once started, it holds the first step: the order that is being opened.
 */
export function RunOffer({
  run,
  amount,
  open,
  disabled,
  onStart,
  onStop,
}: {
  run: OutageRun;
  /** What the run pays, as text. */
  amount: string;
  open: boolean;
  disabled: boolean;
  onStart: () => void;
  onStop: () => void;
}) {
  const t = useT();
  const seconds = useSeconds(run);
  // A run that has its order goes on on that order's page, and is still drawn here until that page has come. One that
  // was left there is stopped, and is no business of the storefront's.
  const going = run.state === "going" || (run.state === "stopping" && run.facts.order === null);
  const { card, title } = useFocusKept();
  return (
    <section className={`card panel run${open || going ? " run--open" : ""}`} data-state={going ? run.state : "none"} aria-labelledby="run-title" {...card}>
      <div className="run__main">
        <h2 id="run-title" {...title}>
          {t("shop.outage.offer")}
        </h2>
        <p>{t("run.offer.fine", { amount })}</p>
      </div>
      <div className="run__do" aria-live="polite">
        {run.state === "failed" && run.facts.order === null ? <Message kind="bad" title={t("shop.openFailed")} detail={t(run.why)} /> : null}
        {going ? (
          <>
            <span className="btn btn--wait">
              <Spinner />
              {t("shop.opening")}
            </span>
            <StopButton run={run} onStop={onStop} />
          </>
        ) : (
          <button type="button" className="btn btn--blue" disabled={disabled} onClick={onStart}>
            {t("run.start")}
          </button>
        )}
      </div>
      {going ? null : <p className="run__fine">{t("run.byHand")}</p>}
      {open || going ? (
        <div className="run__list">
          {going ? <Clock run={run} seconds={seconds} /> : null}
          <Steps facts={going ? run.facts : NOTHING_YET} going={going} times={going ? run.times : undefined} />
        </div>
      ) : null}
    </section>
  );
}

/**
 * The card on an order's page. `run` is the page's run when it is about this
 * order, and null when none is: after a reload, or for whoever was sent the
 * link. `facts` says where the order stands either way, so the steps are
 * there in both cases. `children` is the outage card, which tells what the
 * shop answers.
 */
export function RunPanel({
  run,
  facts,
  notes,
  disabled,
  onStop,
  onGoOn,
  children,
}: {
  run: OutageRun | null;
  facts: RunFacts;
  notes: RunNotes;
  /** The run cannot go on at this moment. */
  disabled: boolean;
  onStop: () => void;
  onGoOn: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const seconds = useSeconds(run ?? NO_RUN);
  const going = run !== null && isGoing(run);
  const failed = run?.state === "failed";
  const over = nextMove(facts) === null;
  // A run that is going when this card comes was started by a button of the storefront, which has gone.
  const { card, title } = useFocusKept(going);
  return (
    <section className="card panel run run--open run--order" data-state={run?.state ?? "none"} aria-labelledby="run-title" {...card}>
      <div className="run__main">
        <h2 id="run-title" {...title}>
          {t("run.title")}
        </h2>
        {children}
      </div>
      <div className="run__do" aria-live="polite">
        {going ? (
          <>
            <StopButton run={run} onStop={onStop} />
            {isSlow(facts, run, seconds) ? <p className="run__fine">{t("run.slow")}</p> : null}
          </>
        ) : over ? null : (
          <>
            <Message kind={failed ? "bad" : ""} title={t(failed ? "run.failed" : "run.stopped")} detail={failed ? t(run.why) : undefined} />
            <button type="button" className="btn btn--blue btn--small" disabled={disabled} onClick={onGoOn}>
              {t("run.continue")}
            </button>
            <p className="run__fine">{t("run.stopped.fine")}</p>
          </>
        )}
      </div>
      <div className="run__list">
        {run !== null ? <Clock run={run} seconds={seconds} /> : null}
        <Steps facts={facts} going={going} failed={failed} times={run?.times} notes={notes} />
      </div>
    </section>
  );
}
