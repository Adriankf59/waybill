"use client";
// The order on the first screen: a real one, on a strip of paper, and a film
// of a few seconds that tells how it went. The film is told by the strip's own
// marks and lines (`site.css`, "the strip's film"). Before it, after it, and
// for whoever does not see it, the strip holds the same words and figures.
import { useCallback, useEffect, useRef, useState } from "react";

import { explorerTx, ORDER } from "../../lib/home.ts";
import { useLive } from "./motion.ts";
import { Again, Mark, Out, type T } from "./pieces.tsx";

const shortHash = (hash: string) => `${hash.slice(0, 8)}…`;

/** How long the seconds take to count up, in milliseconds. */
const COUNT = 900;

/**
 * A real order in three states: paid, turned away, shipped. Its links are its
 * own two transactions on testnet. The second is named for what it shows, the
 * payout: no ledger shows a file being released. The refusals and the seconds
 * are the shop's word and nobody else can show them, so the caption says whose
 * they are, on the strip itself.
 */
export function OrderTape({ t }: { t: T }) {
  const strip = useRef<HTMLElement>(null);
  const live = useLive(strip, 0.8);
  // Each showing after the first is drawn anew, which starts it from its beginning.
  const [film, setFilm] = useState({ showing: 0, on: false });
  const [seconds, setSeconds] = useState<number>(ORDER.releasedAfter);
  const begun = useRef(false);
  const frame = useRef(0);
  const after = useRef<HTMLSpanElement>(null);

  const end = useCallback(() => {
    cancelAnimationFrame(frame.current);
    after.current?.style.removeProperty("min-width");
    setSeconds(ORDER.releasedAfter);
    setFilm(({ showing }) => ({ showing, on: false }));
  }, []);
  // It starts by itself once. Off screen it is at its end, never half told.
  useEffect(() => {
    if (live && !begun.current) {
      begun.current = true;
      setFilm({ showing: 0, on: true });
    }
    return end;
  }, [live, end]);

  const replay = () => {
    end();
    setFilm(({ showing }) => ({ showing: showing + 1, on: true }));
  };
  /** One text, from 0 to the figure in the shop's log, in the room that one takes. The film ends with it. */
  const count = () => {
    if (after.current !== null) after.current.style.minWidth = `${after.current.getBoundingClientRect().width}px`;
    const from = performance.now();
    const tick = (now: number) => {
      const part = Math.min(1, Math.max(0, now - from) / COUNT);
      if (part === 1) return end();
      setSeconds(Math.round(ORDER.releasedAfter * (1 - (1 - part) ** 2)));
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  };

  const refusals = ORDER.answers.filter((answer) => answer >= 500);
  return (
    <figure className="tape" ref={strip}>
      <figcaption className="mono">
        <p>{t("order.caption")}</p>
        <p>{t("order.log")}</p>
      </figcaption>
      <button className="tape__again mono" type="button" onClick={replay}>
        <Again />
        {t("order.replay")}
      </button>
      <ol
        key={film.showing}
        data-film={film.on || undefined}
        onAnimationStart={(event) => {
          if (event.animationName === "clock") count();
        }}
      >
        <li data-s="paid">
          <Mark kind="done" />
          <b id="order-paid">{t("order.paid")}</b>{" "}
          {/* A hash is no name for a link: read aloud, it goes with the state above it. */}
          <a className="tape__tx mono" id="order-paid-tx" aria-labelledby="order-paid order-paid-tx" href={explorerTx(ORDER.payment.tx)} target="_blank" rel="noopener">
            {shortHash(ORDER.payment.tx)}
            <Out />
          </a>
          <i className="tape__notice" aria-hidden="true" />
        </li>
        <li data-s="down">
          <Mark kind="refused" />
          <b>{t("order.down")}</b>{" "}
          <span className="tape__said mono">
            {refusals.map((answer, index) => (
              <span key={index}>{answer} </span>
            ))}
          </span>
          <i className="shutter" aria-hidden="true" />
          <i className="tape__notice" aria-hidden="true" />
        </li>
        <li data-s="done">
          <Mark kind="done" />
          <b>{t("order.done")}</b> <span className="tape__after" ref={after}>{t("order.after", { seconds })}</span>{" "}
          <a className="tape__tx mono" href={explorerTx(ORDER.payout.tx)} target="_blank" rel="noopener">
            {t("order.payout", { hash: shortHash(ORDER.payout.tx) })}
            <Out />
          </a>
        </li>
      </ol>
    </figure>
  );
}
