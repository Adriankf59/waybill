"use client";
// Small things the landing page draws in more than one place: the logo, the
// icons, what became of a step, and the header's rolling labels.
import type { Vars } from "../../lib/ui.ts";

/** The page's copy, in the language it is shown in. */
export type T = (key: string, vars?: Vars) => string;

/* ------------------------------------------------------- logo and icons */

export function Logo() {
  return (
    <a className="logo" href="#top">
      <svg viewBox="0 0 26 20" width="26" height="20" aria-hidden="true">
        <path d="M3 3 L7.25 17 L11.5 6.5 L15.75 17 L20 3" fill="none" stroke="currentColor" strokeWidth="2.75" strokeLinecap="square" />
        <rect x="21" y="13.5" width="5" height="5" />
      </svg>
      <span>Waybill</span>
    </a>
  );
}

const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" } as const;

/** The brand's turned arrow, on buttons. */
export const Arrow = () => (
  <svg className="arrow" viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
    <path d="M1 1 V6 Q1 9 4 9 H13 M9.5 5.5 L13 9 L9.5 12.5" {...stroke} />
  </svg>
);
/** On a link to another page of the site. */
export const Right = () => (
  <svg viewBox="0 0 12 10" width="12" height="10" aria-hidden="true">
    <path d="M1 5 H11 M7 1 L11 5 L7 9" {...stroke} />
  </svg>
);
/** On a link that leaves the site. */
export const Out = () => (
  <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
    <path d="M2 8 8 2M3.5 2H8v4.5" {...stroke} />
  </svg>
);

/** On what starts over. */
export const Again = () => (
  <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
    <path d="M12.2 8.2 A5.4 5.4 0 1 1 10.9 3.2 L12.6 4.9 M12.8 1.4 V5 H9.2" {...stroke} />
  </svg>
);

/**
 * What became of a step: it happened, it was refused, or it never came. The
 * ring of the last one is under the other two as well, for the moments a mark
 * is still waited for, and a tick is drawn by taking the cover off it.
 */
export const Mark = ({ kind }: { kind: "done" | "refused" | "none" }) => (
  <svg className="mark" data-kind={kind} viewBox="0 0 24 24" aria-hidden="true">
    <circle className="mark__wait" cx="12" cy="12" r="11" />
    {kind === "none" ? null : (
      <g className="mark__face" key={kind}>
        <circle cx="12" cy="12" r="11" />
        <path d={kind === "done" ? "m7.4 12.5 3.1 3.1 6.1-6.8" : "m8.6 8.6 6.8 6.8m0-6.8-6.8 6.8"} />
        {kind === "done" ? <rect className="mark__cover" x="6" y="7.4" width="12" height="9.6" /> : null}
      </g>
    )}
  </svg>
);

/**
 * A label that rolls over to a copy of itself on hover. CSS draws the copy
 * from `data-text`, so the label is in the page's text once.
 */
export const Roll = ({ text }: { text: string }) => (
  <span className="roll">
    <span>{text}</span>
    <i aria-hidden="true" data-text={text} />
  </span>
);
