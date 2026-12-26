"use client";
// The landing page. It says one thing, that a paid order still ships when the
// shop's server was down, shows a real order it happened to, and says how to
// check it. Its drawings move to explain that, and a reader can play with
// them; `motion.ts` has when, `site.css` how. The page the server sends is the
// one they all end on, so nothing is told by a movement alone.
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useLanguage } from "../../hooks/language.tsx";
import { PLACES, REPO, SAMPLE, type Home } from "../../lib/home.ts";
import { SITE_STRINGS } from "../../lib/site-strings.ts";
import type { Language } from "../../lib/strings.ts";
import { translate } from "../../lib/ui.ts";
import { Addresses } from "./addresses.tsx";
import { Lanes } from "./lanes.tsx";
import { useArrivals } from "./motion.ts";
import { Arrow, Logo, Out, Right, Roll, Words, type T } from "./pieces.tsx";
import { Sky } from "./sky.tsx";
import { Steps } from "./steps.tsx";
import { OrderTape } from "./tape.tsx";

const LANGUAGES: Language[] = ["en", "id"];
/** The sample's three calls, which an empty line keeps apart. */
const CALLS = SAMPLE.split("\n\n");

/** `home` is what the page takes from the repository's records, worked out when the site is built. */
export function Landing({ home }: { home: Home }) {
  const { lang, setLang } = useLanguage();
  // The built page has the English title and description; they follow the language from here on.
  useEffect(() => {
    document.title = translate(SITE_STRINGS, lang, "meta.title");
    document.querySelector('meta[name="description"]')?.setAttribute("content", translate(SITE_STRINGS, lang, "meta.description"));
  }, [lang]);
  return <LandingView home={home} lang={lang} onLanguage={setLang} />;
}

export function LandingView({ home, lang, onLanguage }: { home: Home; lang: Language; onLanguage: (lang: Language) => void }) {
  const t: T = (key, vars) => translate(SITE_STRINGS, lang, key, vars);
  const page = useRef<HTMLElement>(null);
  useArrivals(page);
  return (
    <>
      <a className="skip" href="#top">
        {t("nav.skip")}
      </a>
      <Header t={t} lang={lang} onLanguage={onLanguage} />
      <main ref={page}>
        <section className="hero" id="top">
          <Sky />
          <div className="hero__copy">
            <h1>
              <span>{t("hero.l1")}</span> <span className="soft">{t("hero.l2")}</span>
            </h1>
            <p className="hero__lede">{t("hero.lede")}</p>
            <div className="hero__actions">
              <a className="btn btn--blue" href={PLACES.outage}>
                <Arrow />
                <span>{t("hero.cta")}</span>
              </a>
              <a className="btn btn--ghost" href="/judge/">
                {t("hero.judge")}
              </a>
              {home.video === null ? null : <Away href={home.video}>{t("hero.video")}</Away>}
            </div>
            <p className="hero__fine">{t("hero.fine")}</p>
          </div>
          <OrderTape t={t} />
        </section>

        <section className="why" id="why">
          <Heading t={t} of="why" />
          <ol className="why__says">
            {[0, 1, 2].map((index) => (
              <li key={index} data-rise="">
                <h3>{t(`why.${index}.t`)}</h3>
                <p>{t(`why.${index}.d`)}</p>
              </li>
            ))}
          </ol>
          <Lanes t={t} lang={lang} />
        </section>

        <section className="how" id="how">
          <Heading t={t} of="how" />
          <Steps t={t} />
          <p className="figures" data-rise="">
            <span>
              <b>1</b> {t("how.contracts")}
            </span>
            <i> · </i>
            <span>
              <b>
                2<i className="sr">^</i>
                <sup>64</sup>
              </b>{" "}
              {t("how.addresses")}
            </span>
            <i> · </i>
            <span>
              <b>0</b> {t("how.custodians")}
            </span>
          </p>
          <Addresses t={t} />
          <div className="new">
            <h3 data-rise="">{t("new.h")}</h3>
            <div>
              <p data-rise="">{t("new.p")}</p>
              <ul>
                {[0, 1, 2].map((index) => (
                  <li key={index} data-rise="">
                    {t(`new.${index}`)}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        <section className="check" id="check">
          <Heading t={t} of="check" />
          <i className="rule" data-rise="" aria-hidden="true" />
          <ul className="ways">
            <Way t={t} index={0}>
              <a className="btn btn--blue" href={PLACES.outage}>
                <Arrow />
                <span>{t("check.0.go")}</span>
              </a>
            </Way>
            <Way t={t} index={1}>
              <a className="btn btn--ghost" href={home.proof}>
                {t("check.1.go")}
              </a>
            </Way>
            <Way t={t} index={2}>
              <a className="btn btn--ghost" href="/recovery/">
                {t("check.2.go")}
              </a>
            </Way>
          </ul>
          <div className="command" data-rise="">
            <code className="mono">npm run demo</code>
            <p>{t("check.command")}</p>
          </div>
        </section>

        <section className="dev" id="developers">
          <div>
            <Heading t={t} of="dev" />
            <p className="dev__lede" data-rise="">
              {t("dev.p")}
            </p>
            <p className="dev__links" data-rise="">
              <a className="link" href="/docs/">
                <span>{t("dev.guide")}</span>
                <Right />
              </a>
              <a className="link" href={PLACES.playground}>
                <span>{t("dev.playground")}</span>
                <Right />
              </a>
              <Away href={REPO}>{t("dev.source")}</Away>
            </p>
          </div>
          <div className="sample" data-rise="">
            <pre className="code mono" tabIndex={0} role="region" aria-label={t("dev.code")}>
              <code>
                {CALLS.map((call, number) => (
                  <span key={call} className="code__call">
                    <span className="code__note">{`// ${t(`dev.call.${number}`)}\n`}</span>
                    {`${call}\n`}
                    {number < CALLS.length - 1 ? "\n" : null}
                  </span>
                ))}
              </code>
            </pre>
          </div>
        </section>

        <section className="limits" id="limits">
          <div>
            <Heading t={t} of="limits" />
            <p data-rise="">
              <Away href={PLACES.limits}>{t("limits.all")}</Away>
            </p>
          </div>
          <dl>
            {[0, 1, 2, 3].map((index) => (
              <div key={index} data-rise="">
                <dt>{t(`limits.${index}.q`)}</dt>
                <dd>{t(`limits.${index}.a`)}</dd>
              </div>
            ))}
          </dl>
        </section>
      </main>
      <Footer t={t} />
    </>
  );
}

/* ---------------------------------------------------------------- parts */

function Header({ t, lang, onLanguage }: { t: T; lang: Language; onLanguage: (lang: Language) => void }) {
  // On a phone the links wait behind one button; the same links are the bar on anything wider.
  const [open, setOpen] = useState(false);
  const bar = useRef<HTMLElement>(null);
  const menu = useRef<HTMLButtonElement>(null);
  // Open, they lie over the page, so they close once the reader goes on beside them: with a press, or with the focus.
  // A focus that goes nowhere closes nothing: in Safari a press on one of the links does that, before the link is followed.
  const wentTo = (place: EventTarget | null) => {
    if (place instanceof Node && !bar.current?.contains(place)) setOpen(false);
  };
  useEffect(() => {
    if (!open) return;
    const press = (event: PointerEvent) => wentTo(event.target);
    document.addEventListener("pointerdown", press);
    return () => document.removeEventListener("pointerdown", press);
  }, [open]);
  return (
    <header
      className="nav"
      ref={bar}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        setOpen(false);
        // A link that had the focus goes with the others, so the focus goes to what brings them back.
        menu.current?.focus();
      }}
      onBlur={(event) => wentTo(event.relatedTarget)}
    >
      <div className="nav__bar">
        <Logo />
        <button className="nav__menu" type="button" ref={menu} aria-expanded={open} aria-controls="nav-links" onClick={() => setOpen(!open)}>
          {t("nav.menu")}
        </button>
        <nav id="nav-links" className={`nav__links${open ? " is-open" : ""}`} aria-label={t("nav.sections")} onClick={() => setOpen(false)}>
          <a href="#how">
            <Roll text={t("nav.how")} />
          </a>
          <a href="/shop/">
            <Roll text={t("nav.shop")} />
          </a>
          <a href="/docs/">
            <Roll text={t("nav.docs")} />
          </a>
          <a href="/judge/">
            <Roll text={t("nav.judge")} />
          </a>
          <a href={REPO} target="_blank" rel="noopener">
            <Roll text="GitHub" />
          </a>
        </nav>
      </div>
      <div className="lang" role="group" aria-label={t("nav.language")}>
        {LANGUAGES.map((code) => (
          <button key={code} type="button" lang={code} aria-pressed={lang === code} onClick={() => onLanguage(code)}>
            {code.toUpperCase()}
          </button>
        ))}
      </div>
    </header>
  );
}

/** A section's heading in its two tones: a firm first part and a soft second one. */
const Heading = ({ t, of }: { t: T; of: string }) => {
  const [firm, soft] = [t(`${of}.h1`), t(`${of}.h2`)];
  return (
    <h2 data-rise="">
      <span>
        <Words text={firm} />
      </span>{" "}
      <span className="soft">
        <Words text={soft} from={firm.split(" ").length} />
      </span>
    </h2>
  );
};

/** One way to check the page's claim: what it is read from, what to do, and the way there. */
const Way = ({ t, index, children }: { t: T; index: number; children: ReactNode }) => (
  <li data-rise="">
    <p className="tag mono">{t(`check.${index}.tag`)}</p>
    <h3>{t(`check.${index}.t`)}</h3>
    <p>{t(`check.${index}.d`)}</p>
    {children}
  </li>
);

/** A link that leaves the site, and opens beside it. */
const Away = ({ href, children }: { href: string; children: string }) => (
  <a className="link" href={href} target="_blank" rel="noopener">
    <span>{children}</span>
    <Out />
  </a>
);

const Footer = ({ t }: { t: T }) => (
  <footer className="footer">
    <div className="footer__brand">
      <Logo />
      <p>{t("foot.status")}</p>
      <Away href={PLACES.hackathon}>{t("foot.note")}</Away>
    </div>
    <div>
      <h2>{t("foot.product")}</h2>
      <a href="/shop/">
        <Roll text={t("nav.shop")} />
      </a>
      <a href="/dashboard/">
        <Roll text={t("foot.dashboard")} />
      </a>
      <a href="/recovery/">
        <Roll text={t("foot.lab")} />
      </a>
      <a href="/proof/">
        <Roll text={t("foot.proofs")} />
      </a>
      <a href="/judge/">
        <Roll text={t("nav.judge")} />
      </a>
    </div>
    <div>
      <h2>{t("foot.dev")}</h2>
      <a href="/docs/">
        <Roll text={t("dev.guide")} />
      </a>
      <a href={PLACES.contract} target="_blank" rel="noopener">
        <Roll text={t("foot.contract")} />
      </a>
      <a href={PLACES.reconciler} target="_blank" rel="noopener">
        <Roll text={t("foot.reconciler")} />
      </a>
      <a href={REPO} target="_blank" rel="noopener">
        <Roll text="GitHub" />
      </a>
    </div>
  </footer>
);
