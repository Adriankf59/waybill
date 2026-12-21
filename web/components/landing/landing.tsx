"use client";
// The landing page. Hero that stays put while a white sheet slides over it,
// the address diagram, odometer numbers, the pinned four-step flow, who it is
// for, the FAQ, and a footer revealed from underneath.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useLanguage } from "../../hooks/language.tsx";
import type { Home } from "../../lib/judge.ts";
import { SITE_STRINGS } from "../../lib/site-strings.ts";
import type { Language } from "../../lib/strings.ts";
import { translate, type Vars } from "../../lib/ui.ts";
import { useLatestLedger, usePointer, useReducedMotion, useScrollScene, useSmoothScroll } from "./motion.ts";
import {
  addressOf,
  EDGE_END,
  EDGE_TOP,
  EXAMPLE_CONTRACT,
  FIRST_ROWS,
  FooterMark,
  HERO_LIGHTS,
  HERO_TAGS,
  invoiceLabel,
  Matrix,
  MAX_ROWS,
  nextRow,
  Reel,
  RollLetters,
  shortAddress,
  useSeen,
  vars,
  type Row,
} from "./pieces.tsx";

type T = (key: string, vars?: Vars) => string;

const CURTAIN_MS = 620;
const STEPS = [0, 1, 2, 3] as const;
const FAQ_COUNT = 6;

const Arrow = () => (
  <svg className="arrow" viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
    <path d="M1 1 V6 Q1 9 4 9 H13 M9.5 5.5 L13 9 L9.5 12.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const Right = () => (
  <svg viewBox="0 0 12 10" width="12" height="10" aria-hidden="true">
    <path d="M1 5 H11 M7 1 L11 5 L7 9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const Chevron = () => (
  <svg className="chev" viewBox="0 0 10 6" width="8" height="5" aria-hidden="true">
    <path d="M1 1 5 5 9 1" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
function Logo({ className = "logo" }: { className?: string }) {
  return (
    <a className={className} href="#top" aria-label="Waybill">
      <svg viewBox="0 0 26 20" width="26" height="20" aria-hidden="true">
        <path d="M3 3 L7.25 17 L11.5 6.5 L15.75 17 L20 3" fill="none" stroke="currentColor" strokeWidth="2.75" strokeLinecap="square" />
        <rect className="logo__tag" x="21" y="13.5" width="5" height="5" />
      </svg>
      <span>Waybill</span>
    </a>
  );
}

/** Two-tone chips joined by a line, as in "Invoice — Gateway". */
const Chips = ({ a, b, dark = false }: { a: ReactNode; b: ReactNode; dark?: boolean }) => (
  <p className={`chips${dark ? " chips--dark" : ""}`}>
    <span>{a}</span>
    <i />
    <span>{b}</span>
  </p>
);

/** What the landing page calls a way in, in its own copy: the proof's by what the proof is, the checkout as its own call to action. */
function wayLabel(key: Home["tour"][number]["key"], home: Home): string {
  if (key === "proof") return `hero.go.${home.proof?.kind ?? "none"}`;
  if (key === "checkout") return "hero.cta";
  return `hero.go.${key}`;
}

/**
 * The landing page. `home` is what its first screen says about the recovery
 * replay and the published proof, worked out when the site is built from the
 * same sources as the judge page (`homeOf` in `lib/judge.ts`).
 */
export function Landing({ home }: { home: Home }) {
  const { lang, setLang } = useLanguage();
  const t: T = useCallback((key: string, vars?: Vars) => translate(SITE_STRINGS, lang, key, vars), [lang]);
  const [reduce, reduceRef] = useReducedMotion();

  /* -------------------------------------------------------------- language */

  // Switching language runs behind a dark curtain that crosses the screen.
  const [curtain, setCurtain] = useState("");
  const switching = useRef(false);
  const switchLanguage = (next: Language) => {
    if (next === lang || switching.current) return;
    if (reduceRef.current) return setLang(next);
    switching.current = true;
    setCurtain("is-up");
    setTimeout(() => {
      setLang(next);
      setCurtain("is-out");
      setTimeout(() => {
        setCurtain("");
        switching.current = false;
      }, CURTAIN_MS);
    }, CURTAIN_MS);
  };

  /* ------------------------------------------------------------ nav menus */

  // The bar itself grows downward into a menu when a trigger is hovered,
  // focused or tapped, and switches menus without closing in between.
  const [menu, setMenu] = useState("");
  const [shownMenu, setShownMenu] = useState("");
  const [dropHeight, setDropHeight] = useState(0);
  const menuRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const navBar = useRef<HTMLDivElement>(null);

  const openMenu = (name: string) => {
    clearTimeout(closeTimer.current);
    setMenu(name);
    setShownMenu(name);
    setDropHeight(menuRefs.current[name]?.offsetHeight ?? 0);
  };
  const closeMenu = useCallback(() => {
    clearTimeout(closeTimer.current);
    setMenu("");
    setDropHeight(0);
    closeTimer.current = setTimeout(() => setShownMenu(""), 900);
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [closeMenu]);

  /* ---------------------------------------------------------------- motion */

  const nav = useRef<HTMLElement>(null);
  const hero = useRef<HTMLElement>(null);
  const main = useRef<HTMLElement>(null);
  const flow = useRef<HTMLDivElement>(null);
  const cursor = useRef<HTMLDivElement>(null);
  const cursorLabel = useRef<HTMLSpanElement>(null);
  const cursorX = useRef<HTMLElement>(null);
  const cursorY = useRef<HTMLElement>(null);

  const [step, setStep] = useState(0);
  const glideTo = useSmoothScroll(reduceRef);
  useScrollScene({ nav, hero, main, flow, reduce: reduceRef, onStep: setStep, onLeave: closeMenu });
  usePointer({ cursor, label: cursorLabel, x: cursorX, y: cursorY, reduce: reduceRef, text: t });

  // Stepper buttons jump to their panel.
  const jumpToStep = (index: number) => {
    const scroll = flow.current;
    if (scroll === null) return;
    const top = scroll.getBoundingClientRect().top + scrollY;
    const travel = scroll.offsetHeight - innerHeight;
    glideTo(top + (travel * index) / (STEPS.length - 1));
  };
  const stepButtons = useRef<(HTMLButtonElement | null)[]>([]);
  const [pill, setPill] = useState({ x: 0, w: 0 });
  useLayoutEffect(() => {
    const button = stepButtons.current[step];
    if (button) setPill({ x: button.offsetLeft, w: button.offsetWidth });
  }, [step, lang]);

  /* --------------------------------------------------------------- diagram */

  const [rows, setRows] = useState<Row[]>(FIRST_ROWS);
  const [added, setAdded] = useState(false);
  const [diagramRef, diagramSeen] = useSeen<HTMLDivElement>(0.25);
  const addInvoice = () => {
    setRows((now) => (now.length >= MAX_ROWS ? now : [...now, nextRow(now)]));
    setAdded(true);
  };
  const full = rows.length >= MAX_ROWS;

  const ledger = useLatestLedger();
  const [faqOpen, setFaqOpen] = useState(() => new Set([0]));
  const [footerIn, setFooterIn] = useState(false);
  const onFooterSeen = useCallback(() => setFooterIn(true), []);

  /* --------------------------------------------------------------- render */

  const roll = (key: string) => <RollLetters text={t(key)} />;
  const menuItem = (group: "how" | "who", index: number, href: string, icon: ReactNode) => (
    <a key={index} className="nav__item" href={href} style={vars({ "--n": index })} onClick={closeMenu}>
      <span className="nav__icon">{icon}</span>
      <span>
        <b>{t(`menu.${group}.${index}.t`)}</b>
        <small>{t(`menu.${group}.${index}.d`)}</small>
      </span>
    </a>
  );
  const trigger = (name: "how" | "who", key: string) => (
    <button
      className="nav__trigger"
      type="button"
      aria-expanded={menu === name}
      aria-controls={`menu-${name}`}
      aria-label={t(key)}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") openMenu(name);
      }}
      onClick={() => (menu === name ? closeMenu() : openMenu(name))}
    >
      <span className="roll">{roll(key)}</span>
      <Chevron />
    </button>
  );
  const rollLink = (href: string, key: string) => (
    <a className="roll" href={href} aria-label={t(key)} onPointerEnter={closeMenu}>
      {roll(key)}
    </a>
  );
  const exact = "18,446,744,073,709,551,616";

  return (
    <>
      <a className="skip" href="#how">
        Skip to content
      </a>

      <header className="nav" ref={nav}>
        <div
          className="nav__bar"
          ref={navBar}
          onPointerLeave={() => {
            closeTimer.current = setTimeout(closeMenu, 160);
          }}
          onPointerEnter={() => clearTimeout(closeTimer.current)}
          onBlur={(event) => {
            if (!navBar.current?.contains(event.relatedTarget as Node | null)) closeMenu();
          }}
        >
          <div className="nav__row">
            <Logo />
            <i className="nav__rule" aria-hidden="true" />
            <nav className="nav__links" aria-label="Sections">
              {trigger("how", "nav.how")}
              {rollLink("#flow", "nav.flow")}
              {trigger("who", "nav.who")}
              {rollLink("#faq", "nav.faq")}
              {rollLink("/docs/", "nav.docs")}
            </nav>
          </div>
          <div className="nav__drop" style={{ height: `${dropHeight}px` }}>
            <div className={`nav__menu${shownMenu === "how" ? " is-open" : ""}`} id="menu-how" ref={(node) => void (menuRefs.current.how = node)}>
              {menuItem("how", 0, "#how", <IconBox />)}
              {menuItem("how", 1, "#numbers", <IconGrid />)}
              {menuItem("how", 2, "#faq", <IconWarn />)}
            </div>
            <div className={`nav__menu${shownMenu === "who" ? " is-open" : ""}`} id="menu-who" ref={(node) => void (menuRefs.current.who = node)}>
              {menuItem("who", 0, "#who", <IconShop />)}
              {menuItem("who", 1, "#who", <IconCode />)}
              {menuItem("who", 2, "#who", <IconPerson />)}
            </div>
          </div>
        </div>
        <div className="nav__right">
          <p className="nav__live mono">
            <i className="dot" aria-hidden="true" />
            <span>{ledger ? t("hero.live") : t("hero.offline")}</span> <span>{ledger ?? ""}</span>
          </p>
          <div className="lang" role="group" aria-label="Language">
            <i className="lang__globe" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3">
                <circle cx="8" cy="8" r="6.2" />
                <path d="M1.8 8h12.4M8 1.8c2 2 2 10.4 0 12.4M8 1.8c-2 2-2 10.4 0 12.4" />
              </svg>
            </i>
            {(["en", "id"] as const).map((code) => (
              <button key={code} type="button" aria-pressed={lang === code} onClick={() => switchLanguage(code)}>
                {code.toUpperCase()}
              </button>
            ))}
          </div>
          <a className="nav__cta magnetic" href="/dashboard/">
            <Arrow />
            <span>{t("nav.cta")}</span>
          </a>
        </div>
      </header>

      <main ref={main}>
        {/* 01 Hero: stays put while the white sheet slides over it */}
        <section className="hero" id="top" ref={hero}>
          <div className="hero__light" aria-hidden="true">
            {HERO_LIGHTS.map((light, index) => (
              <i key={index} style={vars(light)} />
            ))}
          </div>
          <div className="hero__cols" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
            <i />
          </div>
          <div className="hero__tags mono" aria-hidden="true">
            {HERO_TAGS.map(([id, x, y], index) => (
              <span key={id} style={vars({ "--x": x, "--y": y, "--n": index })}>
                {invoiceLabel(id)}
                <b>{shortAddress(addressOf(id))}</b>
              </span>
            ))}
          </div>

          <div className="hero__body">
            <div className="hero__kicker">
              <Chips dark a={t("chip.invoice")} b={t("chip.gateway")} />
              <p className="hero__sub">{t("hero.sub")}</p>
            </div>
            <h1 className="hero__title">
              <span className="line">
                <span>{t("hero.l1")}</span>
              </span>
              <span className="line line--soft">
                <span>{t("hero.l2")}</span>
              </span>
            </h1>
            <p className="hero__lede">{t("hero.lede")}</p>
            {/* A still from the recovery replay's opening, under the label of its source. Nothing when the replay holds no such state. */}
            {home.opening === null || home.source === null ? null : (
              <p className="hero__state">
                <span className="hero__src mono">{t(`hero.src.${home.source}`)}</span>
                <span className="hero__sr">. </span>
                <b>{t("hero.state")}</b>
                <span className="hero__sr">. </span>
                <span>{t("hero.state.after", { repeats: home.opening.repeats, received: home.opening.received, rights: home.opening.rights })}</span>
                <span className="hero__note">{t("hero.state.rights")}</span>
              </p>
            )}
            {/* The judge page's ways in, in its order and to its places (`homeOf`): replay the outage, check a proof, buy something, then the playground. */}
            <nav className="hero__actions" aria-label={t("hero.go")}>
              <ol>
                {home.tour.map((way, index) => (
                  <li key={way.key}>
                    <a className={index === 0 ? "btn btn--blue magnetic" : way.key === "playground" ? "hero__link" : "btn btn--ghost magnetic"} href={way.href}>
                      {way.key === "playground" ? null : <Arrow />}
                      <span>{t(wayLabel(way.key, home))}</span>
                      {way.key === "playground" ? <Right /> : null}
                    </a>
                  </li>
                ))}
              </ol>
            </nav>
          </div>

          <div className="hero__foot">
            <a className="hero__scroll" href="#how">
              <span>{t("hero.scroll")}</span>
              <svg viewBox="0 0 10 6" width="10" height="6" aria-hidden="true">
                <path d="M1 1 L5 5 L9 1" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </a>
            <p className="hero__xy mono" aria-hidden="true">
              <span>
                x: <b ref={cursorX}>0</b>
              </span>
              <span>
                y: <b ref={cursorY}>0</b>
              </span>
            </p>
          </div>
        </section>

        <div className="sheet">
          <div className="sheet__edge" aria-hidden="true">
            {EDGE_TOP.map((thickness, index) => (
              <i key={index} style={vars({ "--t": thickness })} />
            ))}
          </div>
          <div className="sheet__body">
            {/* 02 Mechanism */}
            <section className="mech" id="how">
              <div className={`diagram${diagramSeen || added ? " is-in" : ""}`} ref={diagramRef}>
                <div className="diagram__head">
                  <p className="diagram__node mono">
                    <span>{t("mech.contract")}</span>
                    <b>{`${EXAMPLE_CONTRACT.slice(0, 4)}…${EXAMPLE_CONTRACT.slice(-4)}`}</b>
                  </p>
                  <p className="mono diagram__meta">invoice_vault · testnet</p>
                </div>
                <ol className="diagram__rows" aria-live="polite">
                  {rows.map((row, index) => {
                    const address = addressOf(row.id);
                    return (
                      <li
                        key={row.id}
                        className={`row${added && index === rows.length - 1 && index >= FIRST_ROWS.length ? " is-new" : ""}`}
                        style={vars({ "--n": index })}
                        title={address}
                      >
                        <span className="row__no mono">{invoiceLabel(row.id)}</span>
                        <span className="row__amount">{row.amount} USDC</span>
                        <span className="row__addr mono">{shortAddress(address)}</span>
                        <span className="status" data-s={row.status}>
                          {t(`status.${row.status}`)}
                        </span>
                      </li>
                    );
                  })}
                </ol>
                <p className="mono diagram__note">{t("mech.note")}</p>
              </div>
              <div className="mech__copy">
                <Chips a={t("chip.how")} b={t("chip.works")} />
                <h2>
                  <span>{t("mech.h1")}</span> <span className="soft">{t("mech.h2")}</span>
                </h2>
                <p className="body">{t("mech.p")}</p>
                <button className="btn btn--blue magnetic" type="button" disabled={full} onClick={addInvoice}>
                  <Arrow />
                  <span>{t(full ? "mech.full" : "mech.add")}</span>
                </button>
                <dl className="facts">
                  {[0, 1, 2].map((index) => (
                    <div key={index}>
                      <dt>{t(`mech.f${index}.t`)}</dt>
                      <dd>{t(`mech.f${index}.d`)}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            </section>

            {/* 03 Numbers */}
            <section className="numbers" id="numbers">
              <div className="numbers__intro">
                <h2>
                  <span>{t("num.h1")}</span> <span className="soft">{t("num.h2")}</span>
                </h2>
                <p className="body">{t("num.p")}</p>
              </div>
              <div className="numbers__list">
                <Chips a={t("chip.in")} b={t("chip.numbers")} />
                <Figure kind="one" label={t("num.0")}>
                  <p className="figure__num">
                    <span aria-label="1">
                      <Reel text="1" />
                    </span>
                  </p>
                </Figure>
                <Figure kind="pow" label={t("num.1")}>
                  <p className="figure__num">
                    <span aria-label="2">
                      <Reel text="2" />
                    </span>
                    <sup aria-label="64">
                      <Reel text="64" />
                    </sup>
                  </p>
                  <ExactNumber text={lang === "id" ? exact.replaceAll(",", ".") : exact} />
                </Figure>
                <Figure kind="zero" label={t("num.2")}>
                  <p className="figure__num">
                    <span aria-label="0" data-down="">
                      <Reel text="0" />
                    </span>
                  </p>
                </Figure>
              </div>
            </section>

            {/* 04 Flow: four panels that pin and stack */}
            <section className="flow" id="flow">
              <header className="flow__head">
                <div>
                  <Chips a={t("chip.the")} b={t("chip.flow")} />
                  <h2>
                    <span>{t("flow.h1")}</span> <span className="soft">{t("flow.h2")}</span>
                  </h2>
                </div>
                <p className="body">{t("flow.p")}</p>
              </header>
              <div className="flow__scroll" ref={flow}>
                <div className="flow__pin" data-cursor="cursor.scroll">
                  <div className="flow__track">
                    <Panel step={0} t={t}>
                      <span>create_invoice(</span>
                      <span>{"  USDC, 120.00, 21 Dec"}</span>
                      <span>)</span>
                      <span className="hit">→ invoice #0041</span>
                    </Panel>
                    <Panel step={1} t={t}>
                      <span>transfer</span>
                      <span>
                        {"  to     "}
                        <b>{shortAddress(addressOf(41))}</b>
                      </span>
                      <span>{"  amount 120.00 USDC"}</span>
                      <span className="hit">{t("flow.1.hit")}</span>
                    </Panel>
                    <Panel step={2} t={t}>
                      <span>event transfer</span>
                      <span>{"  amount       120.00"}</span>
                      <span>{"  to_muxed_id  41"}</span>
                      <span className="hit">→ settle(#0041)</span>
                    </Panel>
                    <Panel step={3} t={t}>
                      <span>fee      0.60 USDC</span>
                      <span>payout 119.40 USDC</span>
                      <span className="hit">{t("flow.3.hit")}</span>
                    </Panel>
                  </div>
                  <div className="flow__bar">
                    <ol className="stepper">
                      {STEPS.map((index) => (
                        <li key={index}>
                          <button
                            type="button"
                            ref={(node) => void (stepButtons.current[index] = node)}
                            aria-current={step === index ? "step" : undefined}
                            onClick={() => jumpToStep(index)}
                          >
                            {t(`flow.s${index}`)}
                          </button>
                        </li>
                      ))}
                      <i className="stepper__pill" aria-hidden="true" style={vars({ "--x": `${pill.x}px`, "--w": `${pill.w}px` })} />
                    </ol>
                    <p className={`flow__hint${step === STEPS.length - 1 ? " is-done" : ""}`}>
                      <span>{t("flow.hint")}</span>
                      <Right />
                    </p>
                  </div>
                </div>
              </div>
            </section>

            {/* 05 Who it's for */}
            <section className="who" id="who">
              <div className="who__head">
                <Chips dark a={t("chip.who")} b={t("chip.for")} />
                <p className="who__lead">{t("who.lead")}</p>
              </div>
              <div className="who__rows">
                {(["shop", "dev", "doc"] as const).map((icon, index) => (
                  <Audience key={icon}>
                    <Matrix icon={icon} reduceMotion={reduce} />
                    <h3>{t(`who.${index}.t`)}</h3>
                    <div>
                      <p>{t(`who.${index}.d`)}</p>
                      <a className="pill-link" href="#flow">
                        <span>{t("who.link")}</span>
                        <Right />
                      </a>
                    </div>
                  </Audience>
                ))}
              </div>
            </section>

            {/* 06 FAQ */}
            <section className="faq" id="faq">
              <div className="faq__intro">
                <h2>
                  <span>{t("faq.h1")}</span> <span className="soft">{t("faq.h2")}</span>
                </h2>
                <p className="body">{t("faq.p")}</p>
              </div>
              <div className="faq__main">
                <Chips a={t("chip.q")} b={t("chip.a")} />
                <div className="faq__list">
                  {Array.from({ length: FAQ_COUNT }, (_, index) => (
                    <div key={index} className="faq__item">
                      <button
                        className="faq__q"
                        type="button"
                        aria-expanded={faqOpen.has(index)}
                        aria-controls={`faq-a${index}`}
                        onClick={() =>
                          setFaqOpen((now) => {
                            const next = new Set(now);
                            if (next.has(index)) next.delete(index);
                            else next.add(index);
                            return next;
                          })
                        }
                      >
                        <span>{t(`faq.q${index}`)}</span>
                        <i />
                      </button>
                      <div className="faq__a" id={`faq-a${index}`}>
                        <div>
                          <p>{t(`faq.a${index}`)}</p>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          </div>
          <div className="sheet__edge sheet__edge--end" aria-hidden="true">
            {EDGE_END.map((thickness, index) => (
              <i key={index} style={vars({ "--t": thickness })} />
            ))}
          </div>
        </div>
      </main>

      {/* 07 Footer: revealed from underneath as the sheet scrolls away */}
      <footer className={`footer${footerIn ? " is-in" : ""}`}>
        <div className="footer__top">
          <div className="footer__brand">
            <Logo className="logo logo--xl" />
            <p className="footer__place">
              <i className="footer__flag" aria-hidden="true" />
              <span>{t("foot.place.a")}</span>
              <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
                <path d="M2 8 8 2M3.5 2H8v4.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span>{t("foot.place.b")}</span>
            </p>
          </div>
          <div className="footer__cols">
            <div>
              <p>{t("foot.product")}</p>
              <a href="#how">{t("nav.how")}</a>
              <a href="#flow">{t("nav.flow")}</a>
              <a href="#who">{t("nav.who")}</a>
              <a href="/shop/">{t("nav.shop")}</a>
              <a href="/recovery/">{t("foot.lab")}</a>
              <a href="/judge/">{t("foot.judge")}</a>
            </div>
            <div>
              <p>{t("foot.dev")}</p>
              <a href="/docs/">{t("foot.docs")}</a>
              <a href="#flow">{t("foot.contract")}</a>
              <a href="#flow">{t("foot.reconciler")}</a>
              <a href="#faq">{t("nav.faq")}</a>
            </div>
            <div>
              <p>{t("foot.hack")}</p>
              <a href="https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail" rel="noopener">
                Stellar Hacks: Full Orbit
              </a>
            </div>
            <div>
              <p>{t("foot.statusH")}</p>
              <span>{t("foot.s0")}</span>
              <span>{t("foot.s1")}</span>
              <span className="footer__small">{t("foot.note")}</span>
            </div>
          </div>
        </div>
        <FooterMark onSeen={onFooterSeen} />
      </footer>

      <div className={`curtain${curtain ? ` ${curtain}` : ""}`} aria-hidden="true" />
      <div className="cursor" aria-hidden="true" ref={cursor}>
        <i className="cursor__dot" />
        <span className="cursor__label" ref={cursorLabel} />
      </div>
    </>
  );
}

/* ------------------------------------------------------------- sections */

function Figure({ kind, label, children }: { kind: string; label: string; children: ReactNode }) {
  const [ref, seen] = useSeen<HTMLDivElement>(0.45);
  return (
    <div ref={ref} className={`figure${seen ? " is-in" : ""}`} data-figure={kind}>
      <p className="figure__label">{label}</p>
      {children}
    </div>
  );
}

const ExactNumber = ({ text }: { text: string }) => (
  <p className="figure__exact mono" aria-label={text}>
    <Reel text={text} />
  </p>
);

function Audience({ children }: { children: ReactNode }) {
  const [ref, seen] = useSeen<HTMLElement>(0.35);
  return (
    <article ref={ref} className={`aud${seen ? " is-in" : ""}`}>
      {children}
    </article>
  );
}

function Panel({ step, t, children }: { step: number; t: T; children: ReactNode }) {
  return (
    <article className="panel" data-step={step}>
      <pre className="mono panel__art">{children}</pre>
      <p className="panel__num" aria-hidden="true">
        {step + 1}
      </p>
      <div className="panel__copy">
        <Chips a={`0${step + 1}`} b={t(`flow.s${step}`)} />
        <h3>{t(`flow.${step}.t`)}</h3>
        <p className="panel__text">{t(`flow.${step}.d`)}</p>
      </div>
      <ul className="pills">
        <li>{t(`flow.${step}.p0`)}</li>
        <li>{t(`flow.${step}.p1`)}</li>
        <li>{t(`flow.${step}.p2`)}</li>
      </ul>
    </article>
  );
}

/* ---------------------------------------------------------------- icons */

const iconProps = {
  viewBox: "0 0 16 16",
  width: 16,
  height: 16,
  "aria-hidden": true,
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;
const IconBox = () => (
  <svg {...iconProps}>
    <rect x="2" y="2" width="12" height="12" rx="2" />
    <rect x="8.5" y="8.5" width="3" height="3" fill="currentColor" stroke="none" />
  </svg>
);
const IconGrid = () => (
  <svg {...iconProps}>
    <path d="M5.5 2v12M10.5 2v12M2 6h12M2 10h12" />
  </svg>
);
const IconWarn = () => (
  <svg {...iconProps}>
    <path d="M8 2 14.5 13.5h-13ZM8 6.5v3.5M8 12v.01" />
  </svg>
);
const IconPerson = () => (
  <svg {...iconProps}>
    <circle cx="8" cy="5.5" r="2.5" />
    <path d="M3 14c0-2.8 2.2-4.5 5-4.5s5 1.7 5 4.5" />
  </svg>
);
const IconShop = () => (
  <svg {...iconProps}>
    <path d="M2 6l1.2-3.5h9.6L14 6M2.5 6v7.5h11V6M6.5 13.5v-4h3v4" />
  </svg>
);
const IconCode = () => (
  <svg {...iconProps}>
    <path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />
  </svg>
);
