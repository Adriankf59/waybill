"use client";
// How it works, in four steps that follow the first screen's order. Each has a
// drawing of its own that plays as the step comes into view, and again for a
// pointer that comes back to it. Without either it shows how the step ends.
import { useState, type ReactNode } from "react";

import { ORDER, ORDER_ADDRESS } from "../../lib/home.ts";
import { invoiceLabel, shorten } from "../../lib/ui.ts";
import type { T } from "./pieces.tsx";

/** The strokes of the characters in the order's number, drawn so that the picture adds no text to the page. */
export const STROKES: Record<string, string> = {
  "#": "M1.5 5h8.4M.7 9.6h8.4M4.2 1 2.4 13.6M8.4 1 6.6 13.6",
  "0": "M1.4 4.6a3.6 3.6 0 0 1 7.2 0v5.4a3.6 3.6 0 0 1-7.2 0z",
  "3": "M1.5 2.6C3.4.3 8 .6 8 4 8 6.4 5.8 6.9 4.3 6.9 6.2 6.9 8.7 7.6 8.7 10.2 8.7 14 3 14.6 1.2 11.8",
};

/** The invoice gets its number. */
const Stamped = () => (
  <>
    <path d="M48 8h80v70H48z" />
    <path className="faint" d="M58 20h34M58 29h52" />
    <g className="glyph__no">
      {[...invoiceLabel(ORDER.invoice)].map((sign, index) => (
        <path key={index} d={STROKES[sign]} transform={`translate(${58 + index * 12} 50)`} />
      ))}
    </g>
    <path className="glyph__stamp" d="M83 22h10v12h16v10H67V34h16z" />
  </>
);

/** Money goes to one address among many, and that is how it is known whose it is. */
const Sent = () => (
  <>
    <path d="M1 28h34v30H1zM26 40h9v7h-9z" />
    <path className="faint" d="M35 43h55M92 7h38v18H92zM92 61h38v18H92z" />
    <path d="M92 34h38v18H92z" />
    <path d="M98 39.5l2.6 7 2.7-5 2.7 5 2.6-7" />
    <rect className="glyph__coin" x="114" y="38" width="10" height="10" />
  </>
);

/** What the merchant gets and what the fee is, by their areas: 9.95 and 0.05. */
const Split = () => {
  const [net, fee] = [ORDER.payout.net, ORDER.payout.fee].map(parseFloat) as [number, number];
  const side = 42;
  const small = side * Math.sqrt(fee / net);
  return (
    <>
      <path d="M36 5h20v76H36z" />
      <path className="faint" d="M56 26h30M56 70h49" />
      <rect className="glyph__in" x="0" y="22" width={side} height={side} />
      <rect className="glyph__net" x="86" y="5" width={side} height={side} />
      <rect className="glyph__fee" x={107 - small / 2} y={70 - small / 2} width={small} height={small} />
    </>
  );
};

/** The notice knocks twice at a closed shop, and goes in when it opens. */
const Told = () => (
  <>
    <path className="faint" d="M0 78h72" />
    <path d="M72 14h58v64H72zM66 5h70v9H66z" />
    <path className="glyph__shut" d="M73 15h56v62H73z" />
    <rect className="glyph__notice" x="96" y="67" width="10" height="10" />
  </>
);

/** What each step left on record. The call, the event and the figures stand as the vault and the shop's log have them; the words beside them are the page's. */
const recordsOf = (t: T): [string, string][] => [
  ["issue_invoice", `→ ${invoiceLabel(ORDER.invoice)}`],
  [t("how.1.to", { address: shorten(ORDER_ADDRESS) }), t("how.1.amount", { amount: ORDER.payment.amount })],
  [t("how.2.net", { net: ORDER.payout.net }), t("how.2.fee", { fee: ORDER.payout.fee })],
  ["invoice.paid", `→ ${ORDER.answers.join(" ")}`],
];
const DRAWN = [Stamped, Sent, Split, Told];

export const Steps = ({ t }: { t: T }) => (
  <ol className="steps">
    {DRAWN.map((Drawn, index) => (
      <Step key={index} t={t} index={index} record={recordsOf(t)[index] as [string, string]} from={index === 3 ? t("how.3.log") : undefined}>
        <Drawn />
      </Step>
    ))}
  </ol>
);

/** One step, and the two lines it left on record: on the ledger, or in the record `from` names. */
function Step({ t, index, record, from, children }: { t: T; index: number; record: [string, string]; from: string | undefined; children: ReactNode }) {
  const [again, setAgain] = useState(0);
  return (
    <li data-rise="" data-again={again || undefined} onPointerEnter={() => setAgain(again + 1)}>
      <svg className="glyph" key={again} viewBox="0 0 136 86" aria-hidden="true">
        {children}
      </svg>
      <h3>{t(`how.${index}.t`)}</h3>
      <p>{t(`how.${index}.d`)}</p>
      <p className="steps__record mono">
        <span>{record[0]}</span> <span>{record[1]}</span> {from === undefined ? null : <span className="soft">{from}</span>}
      </p>
    </li>
  );
}
