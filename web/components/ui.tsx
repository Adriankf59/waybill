"use client";
// Pieces shared by the app screens: logo, header, icons, status chips,
// messages, copy buttons and dialogs. Class names are the ones in
// `styles/app.css`.
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useLanguage, useT } from "../hooks/language.tsx";
import type { Language } from "../lib/strings.ts";

export function Logo({ href = "/", className = "logo" }: { href?: string; className?: string }) {
  return (
    <a className={className} href={href} aria-label="Waybill">
      <svg viewBox="0 0 26 20" width="26" height="20" aria-hidden="true">
        <path
          d="M3 3 L7.25 17 L11.5 6.5 L15.75 17 L20 3"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.75"
          strokeLinecap="square"
        />
        <rect className="logo__tag" x="21" y="13.5" width="5" height="5" />
      </svg>
      <span>Waybill</span>
    </a>
  );
}

export const ArrowIcon = () => (
  <svg className="arrow" viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
    <path
      d="M1 1 V6 Q1 9 4 9 H13 M9.5 5.5 L13 9 L9.5 12.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const RightIcon = () => (
  <svg viewBox="0 0 12 10" width="12" height="10" aria-hidden="true">
    <path d="M1 5 H11 M7 1 L11 5 L7 9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export function LangToggle() {
  const { lang, setLang } = useLanguage();
  const languages: Language[] = ["en", "id"];
  return (
    <div className="lang" role="group" aria-label={lang === "id" ? "Bahasa" : "Language"}>
      {languages.map((code) => (
        <button key={code} type="button" aria-pressed={lang === code} onClick={() => setLang(code)}>
          {code.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

type Page = "dashboard" | "shop" | "recovery" | "proof" | "judge" | "docs";

/** Top bar of the app screens. `nav` shows the links between them; `right` goes before the language switch. */
export function AppHeader({ current, nav = true, right }: { current?: Page; nav?: boolean; right?: ReactNode }) {
  const t = useT();
  const here = (page: Page) => (current === page ? "page" : undefined);
  return (
    <header className="top">
      <div className="top__bar">
        <Logo />
        <i className="top__rule" aria-hidden="true" />
        {nav ? (
          <>
            <Link className="top__link" href="/dashboard/" aria-current={here("dashboard")}>
              {t("dash.title")}
            </Link>
            <Link className="top__link" href="/shop/" aria-current={here("shop")}>
              {t("common.shop")}
            </Link>
            <Link className="top__link" href="/recovery/" aria-current={here("recovery")}>
              {t("common.recovery")}
            </Link>
            <Link className="top__link" href="/proof/" aria-current={here("proof")}>
              {t("common.proof")}
            </Link>
            <Link className="top__link" href="/judge/" aria-current={here("judge")}>
              {t("common.judge")}
            </Link>
            <Link className="top__link" href="/docs/" aria-current={here("docs")}>
              {t("common.docs")}
            </Link>
            <a className="top__link" href="/">
              {t("common.back")}
            </a>
          </>
        ) : (
          <span className="chip">{t("common.testnet")}</span>
        )}
      </div>
      <div className="top__right">
        {right}
        <LangToggle />
      </div>
    </header>
  );
}

export const StatusChip = ({ kind, label }: { kind: string; label: string }) => (
  <span className="status" data-s={kind}>
    {label}
  </span>
);

/** A notice line: `kind` is "", "good", "warn" or "bad". */
export function Message({ kind = "", title, detail, className }: { kind?: string; title: ReactNode; detail?: ReactNode; className?: string }) {
  return (
    <div className={["msg", kind ? `msg--${kind}` : "", className ?? ""].filter(Boolean).join(" ")}>
      <span>
        <b>{title}</b>
        {detail ? <small>{detail}</small> : null}
      </span>
    </div>
  );
}

export const Spinner = () => <i className="spinner" />;

/** Copies `text` and says so on the button for a moment. A blocked clipboard leaves the text on screen to select. */
export function CopyButton({
  text,
  label,
  className,
  disabled,
  children,
}: {
  text: string | (() => string);
  label: string;
  className?: string;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(typeof text === "function" ? text() : text);
      setCopied(true);
    } catch {
      /* clipboard blocked */
    }
  };
  return (
    <button type="button" className={className} disabled={disabled} onClick={() => void copy()}>
      {children}
      {children ? <span>{copied ? t("common.copied") : label}</span> : copied ? t("common.copied") : label}
    </button>
  );
}

/**
 * A modal <dialog>, open while `open` is true. Escape, the close button and
 * a click on the backdrop all call `onClose`.
 */
export function Dialog({
  open,
  onClose,
  labelledBy,
  className,
  children,
}: {
  open: boolean;
  onClose: () => void;
  labelledBy: string;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={className}
      aria-labelledby={labelledBy}
      onClose={() => {
        if (open) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {open ? children : null}
    </dialog>
  );
}

export function DialogHead({ id, title, onClose }: { id: string; title: ReactNode; onClose: () => void }) {
  const t = useT();
  return (
    <div className="dialog__head">
      <h2 id={id}>{title}</h2>
      <button type="button" className="dialog__close" aria-label={t("common.close")} onClick={onClose} />
    </div>
  );
}

/** A form field with its hint and error line, wired up for screen readers. */
export function Field({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string;
  label?: ReactNode;
  hint?: ReactNode;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="field">
      {label ? <label htmlFor={id}>{label}</label> : null}
      {children}
      {hint ? <small id={`${id}-hint`}>{hint}</small> : null}
      <output id={`${id}-error`} role="alert">
        {error ?? ""}
      </output>
    </div>
  );
}
