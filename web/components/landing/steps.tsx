"use client";
// How it works, in four steps that follow the first screen's order. All four
// are drawn alike: who acts, a line, and where it leads. A blue square goes
// down the line, what it reaches turns blue, and a green tick says that the
// step is done. That plays as the step comes into view, and again for a pointer that comes back to it. Without either the
// drawing shows how the step ends.
import { useState, type ReactNode } from "react";

import { ORDER, ORDER_ADDRESS } from "../../lib/home.ts";
import { invoiceLabel, shorten } from "../../lib/ui.ts";
import { SERVER, type T } from "./pieces.tsx";

/** The strokes of the characters in the order's number, drawn so that the picture adds no text to the page. */
export const STROKES: Record<string, string> = {
  "#": "M1.5 5h8.4M.7 9.6h8.4M4.2 1 2.4 13.6M8.4 1 6.6 13.6",
  "0": "M1.4 4.6a3.6 3.6 0 0 1 7.2 0v5.4a3.6 3.6 0 0 1-7.2 0z",
  "3": "M1.5 2.6C3.4.3 8 .6 8 4 8 6.4 5.8 6.9 4.3 6.9 6.2 6.9 8.7 7.6 8.7 10.2 8.7 14 3 14.6 1.2 11.8",
};

/** What stands in the boxes, each drawn in a box of 48. */
const Shop = () => (
  <>
    <path d={SERVER.units} />
    <path className="dots" d={SERVER.lights} />
  </>
);
const Wallet = () => (
  <>
    <path d="M34 19.5v-4H16a3 3 0 0 0 0 6h19v12H16a3 3 0 0 1-3-3v-12" />
    <path className="dots" d="M30 27.5h.01" />
  </>
);
const Contract = () => <path d="M20 16.5 12.5 24l7.5 7.5M28 16.5l7.5 7.5-7.5 7.5" />;
const LETTER = "M3 3 L7.25 17 L11.5 6.5 L15.75 17 L20 3";

/** Who acts, at the left end of the line. */
const From = ({ children }: { children: ReactNode }) => (
  <g transform="translate(24 36)">
    <rect className="box" width="48" height="48" rx="8" />
    {children}
  </g>
);
/** Where it leads, at the right end. `lit` is the box as it is once reached. */
const To = ({ lit, children }: { lit: ReactNode; children: ReactNode }) => (
  <g transform="translate(168 36)">
    <rect className="box" width="48" height="48" rx="8" />
    {lit}
    {children}
  </g>
);
const Lit = () => <rect className="glyph__lit" width="48" height="48" rx="8" />;
/** Done: a green tick on the corner of what was reached. */
const Done = ({ x = 216, y = 36 }: { x?: number; y?: number }) => (
  <g className="glyph__ok">
    <circle cx={x - 1} cy={y + 1} r="10" />
    <path d={`m${x - 5.4} ${y + 1.3} 3 3 5.6-6.2`} />
  </g>
);
/** The line, as far as `to`, and what travels on it. At its end the square is behind the box it went to. */
const Way = ({ to = 158, knocks = false }: { to?: number; knocks?: boolean }) => (
  <>
    <path className="faint" d={`M82 60H${to}`} />
    <rect className={knocks ? "glyph__knock" : "glyph__go"} x="179" y="55" width="10" height="10" />
  </>
);

/** The shop opens an invoice, and it gets its number. */
const Opened = () => (
  <>
    <Way to={150} />
    <From>
      <Shop />
    </From>
    <rect className="paper" x="160" y="26" width="64" height="60" rx="8" />
    <path className="faint" d="M170 39h26M170 48.5h38" />
    <g className="glyph__no">
      {[...invoiceLabel(ORDER.invoice)].map((sign, index) => (
        <path key={index} d={STROKES[sign]} transform={`translate(${170 + index * 9.2} 62.5) scale(0.75)`} />
      ))}
    </g>
    <Done x={224} y={26} />
  </>
);

/** The payer's wallet sends to the order's own W address. */
const Sent = () => (
  <>
    <Way />
    <From>
      <Wallet />
    </From>
    <To lit={<Lit />}>
      <path d={LETTER} transform="translate(12.5 14)" />
    </To>
    <Done />
  </>
);

/** The contract pays the merchant and the fee, drawn by their areas: 9.95 and 0.05. */
const Split = () => {
  const [net, fee] = [ORDER.payout.net, ORDER.payout.fee].map(parseFloat) as [number, number];
  const side = 48;
  const small = side * Math.sqrt(fee / net);
  return (
    <>
      <path className="faint" d="M120 60V21a8 8 0 0 1 8-8h46" />
      <circle className="faint" cx="192" cy="13" r="9" />
      <Way />
      <From>
        <Contract />
      </From>
      <To lit={<rect className="glyph__net" width={side} height={side} rx="8" />}>
        <Wallet />
      </To>
      <rect className="glyph__fee" x={192 - small / 2} y={13 - small / 2} width={small} height={small} />
      <Done />
    </>
  );
};

/** The notice is turned away twice, as this order's was, and then taken. */
const Told = () => (
  <>
    <Way knocks />
    <From>
      <path d={LETTER} transform="translate(9.5 14)" />
      <rect className="glyph__dot" x="31.5" y="28" width="5" height="5" />
    </From>
    <To lit={<Lit />}>
      <Shop />
    </To>
    <Done />
  </>
);

/** What each step left on record. The call, the event and the figures stand as the vault and the shop's log have them; the words beside them are the page's. */
const recordsOf = (t: T): [string, string][] => [
  ["issue_invoice", `→ ${invoiceLabel(ORDER.invoice)}`],
  [t("how.1.to", { address: shorten(ORDER_ADDRESS) }), t("how.1.amount", { amount: ORDER.payment.amount })],
  [t("how.2.net", { net: ORDER.payout.net }), t("how.2.fee", { fee: ORDER.payout.fee })],
  ["invoice.paid", `→ ${ORDER.answers.join(" ")}`],
];
const DRAWN = [Opened, Sent, Split, Told];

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
      {/* The names in the picture say no more than the words below it, so the stylesheet draws them. */}
      <div className="drawn" aria-hidden="true">
        <div>
          <svg className="glyph" key={again} viewBox="0 0 240 120" aria-hidden="true">
            {children}
          </svg>
          {(index === 2 ? ["from", "into", "side"] : ["from", "into"]).map((end) => (
            <i key={end} className={`drawn__${end}`} data-text={t(`how.${index}.${end}`)} />
          ))}
        </div>
      </div>
      <h3>{t(`how.${index}.t`)}</h3>
      <p>{t(`how.${index}.d`)}</p>
      <p className="steps__record mono">
        <span>{record[0]}</span> <span>{record[1]}</span> {from === undefined ? null : <span className="soft">{from}</span>}
      </p>
    </li>
  );
}
