"use client";
// One outage as two checkouts see it, for a reader to play with. A notice is a
// blue square that goes down from the payment to the shop, and past it to the
// order once the shop takes it. Each answer stays beside the shop. The switch
// takes both shops offline. The rules it follows are in `lib/home.ts`.
import { useEffect, useRef, useState, type CSSProperties } from "react";

import { nextOf, TAKEN, TRIES, waitBefore, type Notice } from "../../lib/home.ts";
import type { Language } from "../../lib/strings.ts";
import { useLive, useMotion } from "./motion.ts";
import { Mark, SERVER, type T } from "./pieces.tsx";

/** The first wait, and the way to the server or back, in milliseconds. */
const WAIT = 400;
const KNOCK = 560;

const stay = ({ refused, at }: Notice) => (at === "ledger" ? waitBefore(refused) * WAIT : KNOCK);
const vars = (values: Record<string, string | number>) => values as CSSProperties;

/**
 * An illustration, and labelled as one: there is no server, clock or ledger
 * behind it. The page has it at its end, the shop back and the order shipped.
 * For a reader who scrolls to it, it plays the outage through once by itself;
 * from the first press of the switch on it is theirs.
 */
export function Lanes({ t, lang }: { t: T; lang: Language }) {
  const figure = useRef<HTMLElement>(null);
  const welcome = useMotion();
  const live = useLive(figure);
  const met = useLive(figure, 0.6);
  const [down, setDown] = useState(false);
  const [notice, setNotice] = useState<Notice>(TAKEN);
  const [alone, setAlone] = useState(false);
  const [played, setPlayed] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [said, setSaid] = useState("");
  const door = useRef(down);
  door.current = down;

  useEffect(() => {
    if (!met || played || scrollY === 0) return;
    setPlayed(true);
    setAlone(true);
    setDown(true);
    setNotice({ refused: 0, at: "payment" });
  }, [met, played]);
  // Played alone it does not stop halfway: out of sight it goes to its end.
  useEffect(() => {
    if (live || !alone) return;
    setAlone(false);
    setDown(false);
    setNotice(TAKEN);
  }, [live, alone]);
  // One step after the other, each when the one before has had its time.
  useEffect(() => {
    if (!live || notice.at === "taken") return;
    const next = setTimeout(() => setNotice(nextOf(notice, door.current)), stay(notice));
    return () => clearTimeout(next);
  }, [live, notice]);
  // Alone, the shop comes back while the last notice is on its way.
  useEffect(() => {
    if (alone && notice.at === "ledger" && notice.refused === TRIES - 1) setDown(false);
    if (alone && notice.at === "taken") setAlone(false);
  }, [alone, notice]);

  const press = (closes: boolean) => {
    setPlayed(true);
    setPressed(true);
    setAlone(false);
    setDown(closes);
    // Another order is paid as the shop goes down; one still on its way just finds the door shut again.
    if (closes && notice.at === "taken") setNotice(welcome ? { refused: 0, at: "payment" } : { ...TAKEN, at: "ledger" });
    if (!closes && !welcome) setNotice(TAKEN);
  };

  // Sent once, the notice shares the first try and has no other.
  const once: Notice = notice.refused === 0 ? notice : { refused: 1, at: "away" };
  const onceEnds = once.at === "taken" ? "lanes.ships" : once.refused === 0 || down ? "lanes.wait" : "lanes.never";
  const againEnds = notice.at === "taken" ? "lanes.ships" : "lanes.wait";

  // Read aloud, a press is told by what it led to at each checkout. With the shop back, that is known once the notice is taken.
  const known = pressed && (down || notice.at === "taken");
  useEffect(() => {
    setSaid(known ? `${t("lanes.once")}: ${t(onceEnds)}. ${t("lanes.again")}: ${t(againEnds)}.` : "");
  }, [known, onceEnds, againEnds]);
  // A change of language empties it: put into the other one it would be read out again, and nothing has happened.
  useEffect(() => setSaid(""), [lang]);
  return (
    <figure className="lanes" ref={figure} data-down={down || undefined} data-played={played || undefined}>
      <figcaption data-rise="">
        <span className="tag mono">{t("lanes.tag")}</span>{" "}
        <span className="switch" role="group" aria-label={t("lanes.server")}>
          <span>{t("lanes.server")}</span>{" "}
          <button type="button" aria-pressed={down} onClick={() => press(true)}>
            {t("lanes.down")}
          </button>{" "}
          <button type="button" aria-pressed={!down} onClick={() => press(false)}>
            {t("lanes.back")}
          </button>
        </span>
      </figcaption>
      <p className="sr" role="status">
        {said}
      </p>
      <Lane t={t} name="lanes.once" notice={once} lost={once.refused > 0} tries={1} end={onceEnds} />
      <Lane t={t} name="lanes.again" notice={notice} lost={false} tries={TRIES} end={againEnds} />
    </figure>
  );
}

/** One checkout's side of it: its notice, the tries it has made, and what became of the order. */
function Lane({ t, name, notice, lost, tries, end }: { t: T; name: string; notice: Notice; lost: boolean; tries: number; end: string }) {
  const { refused, at } = notice;
  const ships = at === "taken";
  // The try it is at now. When there is no room for another, the last one is tried again.
  const now = Math.min(refused, TRIES - 1);
  return (
    <div className="lane" data-rise="">
      <h3>{t(name)}</h3>
      <div className="lane__stage" data-at={at} data-lost={lost || undefined} style={vars({ "--stay": `${at === "payment" ? 0 : stay(notice)}ms` })}>
        <ol>
          <li>
            <Mark kind="done" />
            <span>{t("lanes.paid")}</span>
          </li>
          <li>
            <span>{t("lanes.shop")}</span> <small>{t(tries > 1 ? "lanes.more" : "lanes.one")}</small>
          </li>
          <li>
            <Mark kind={ships ? "done" : "none"} />
            <span key={end}>{t(end)}</span>
          </li>
        </ol>
        <div className="lane__play" aria-hidden="true">
          <i className="lane__down" />
          <i className="lane__line" />
          <i className="lane__line" />
          <i className="lane__notice">
            <i />
          </i>
          <Server />
          {/* What the shop answered to each try. */}
          <span className="lane__tries">
            {Array.from({ length: tries }, (_, index) => (
              <i key={index}>{ships && index === now ? <Mark kind="done" /> : index < refused ? <Mark kind="refused" /> : null}</i>
            ))}
          </span>
        </div>
      </div>
    </div>
  );
}

/** The shop's server, as it runs and as it does not. The stylesheet shows one of the two. */
const Server = () => (
  <svg className="lane__server" viewBox="0 0 48 48" aria-hidden="true">
    <g className="lane__on">
      <rect width="48" height="48" rx="8" />
      <path d={SERVER.units} />
      <path d={SERVER.lights} />
    </g>
    <g className="lane__off">
      <rect x="0.75" y="0.75" width="46.5" height="46.5" rx="7.25" />
      <path d={SERVER.units} />
      <path d="M12 36 36 12" />
    </g>
  </svg>
);
