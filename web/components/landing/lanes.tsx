"use client";
// One outage as two checkouts see it, for a reader to play with. A notice is a
// blue square that walks along the ledger and knocks at the shop's door. The
// switch closes both shops. The rules it follows are in `lib/home.ts`.
import { useEffect, useRef, useState, type CSSProperties } from "react";

import { nextOf, TAKEN, TRIES, waitBefore, type Notice } from "../../lib/home.ts";
import type { Language } from "../../lib/strings.ts";
import { useLive, useMotion } from "./motion.ts";
import { Mark, type T } from "./pieces.tsx";

/** The first wait, and the way to the door or back, in milliseconds. */
const WAIT = 420;
const KNOCK = 280;

/** How far along the ledger each try is: every way is as long as the wait it stands for. */
const along = (refused: number) => 0.116 * 2 ** Math.min(refused, TRIES - 1);
const PLACES = Array.from({ length: TRIES }, (_, index) => along(index));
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
      <figcaption>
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

/** One checkout's side of it: its notice, the tries it has, and what became of the order. */
function Lane({ t, name, notice, lost, tries, end }: { t: T; name: string; notice: Notice; lost: boolean; tries: number; end: string }) {
  const { refused, at } = notice;
  const ships = at === "taken";
  const x = at === "payment" ? 0 : along(at === "away" ? refused - 1 : refused);
  // The try it is at now. When there is no room for another, the last one is tried again.
  const now = Math.min(refused, TRIES - 1);
  return (
    <div className="lane">
      <h3>{t(name)}</h3>
      <div className="lane__stage" data-at={at} data-lost={lost || undefined}>
        <ol>
          <li>
            <Mark kind="done" />
            <span>{t("lanes.paid")}</span>
          </li>
          <li data-yet={refused === 0 || undefined}>
            <span>503</span> {tries > 1 ? <span>{t("lanes.ledger")}</span> : null}
          </li>
          <li>
            <Mark kind={ships ? "done" : "none"} />
            <span key={end}>{t(end)}</span>
          </li>
        </ol>
        <div className="lane__play" style={vars({ "--x": x, "--stay": `${at === "payment" ? 0 : stay(notice)}ms` })} aria-hidden="true">
          <i className="lane__shop" />
          <i className="lane__way" />
          {PLACES.slice(0, tries).map((place, index) => (
            <i key={place} className="lane__try" style={vars({ "--x": place })} data-tried={index < refused || (index === now && (at === "door" || ships)) || undefined}>
              {ships && index === now ? <Mark kind="done" /> : index < refused ? <Mark kind="refused" /> : null}
            </i>
          ))}
          <i className="shutter" />
          <i className="lane__notice">
            <i />
          </i>
        </div>
      </div>
    </div>
  );
}
