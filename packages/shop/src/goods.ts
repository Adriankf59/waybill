/**
 * What the demo shop sells: three small drawings, each sent as one SVG file.
 * The file is made when it is fetched and names the payment it was bought
 * with, so a buyer can see that the shop shipped on the strength of the
 * webhook and nothing else.
 */
import type { PaidEvent } from "../../reconciler/src/webhook.ts";
import type { Order } from "./orders.ts";

const STROKE = 'fill="none" stroke="#111" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"';

const DRAWINGS: Record<string, { viewBox: string; body: string }> = {
  icons: {
    viewBox: "0 0 216 144",
    body: `
  <g ${STROKE}>
    <g transform="translate(12 12)"><path d="M12 18 24 12 36 18V32L24 38 12 32ZM12 18 24 24 36 18M24 24V38"/></g>
    <g transform="translate(84 12)"><path d="M7 15H28V32H7ZM28 21H36L41 27V32H28"/><circle cx="15" cy="35" r="3.5"/><circle cx="34" cy="35" r="3.5"/></g>
    <g transform="translate(156 12)"><path d="M24 41C24 41 11 29 11 20a13 13 0 0 1 26 0C37 29 24 41 24 41Z"/><circle cx="24" cy="20" r="4.5"/></g>
    <g transform="translate(12 84)"><path d="M14 8H34V40L30 37 26 40 22 37 18 40 14 37ZM19 16H29M19 22H29M19 28H25"/></g>
    <g transform="translate(84 84)"><circle cx="24" cy="24" r="15"/><path d="M24 14V24L31 28"/></g>
    <g transform="translate(156 84)"><circle cx="24" cy="24" r="15"/><path d="M17 24 22 29 31 19"/></g>
  </g>`,
  },
  label: {
    viewBox: "0 0 300 200",
    body: `
  <rect x="6" y="6" width="288" height="188" rx="6" fill="#fff" stroke="#111" stroke-width="2.5"/>
  <path d="M6 62H294M150 62V132M6 132H294" stroke="#111" stroke-width="2"/>
  <g font-family="ui-monospace, Menlo, Consolas, monospace" fill="#111">
    <text x="20" y="30" font-size="11">WAYBILL</text>
    <text x="20" y="48" font-size="16" font-weight="700">PARCEL No. 0001</text>
    <text x="20" y="82" font-size="10">FROM</text>
    <text x="164" y="82" font-size="10">TO</text>
  </g>
  <path d="M20 98H130M20 112H110M164 98H274M164 112H250" stroke="#bbb" stroke-width="6" stroke-linecap="round"/>
  <g fill="#111">
    <rect x="20" y="146" width="3" height="36"/><rect x="26" y="146" width="1.5" height="36"/><rect x="31" y="146" width="5" height="36"/>
    <rect x="40" y="146" width="2" height="36"/><rect x="45" y="146" width="1.5" height="36"/><rect x="50" y="146" width="4" height="36"/>
    <rect x="58" y="146" width="1.5" height="36"/><rect x="63" y="146" width="3" height="36"/><rect x="70" y="146" width="5" height="36"/>
    <rect x="79" y="146" width="1.5" height="36"/><rect x="84" y="146" width="2.5" height="36"/><rect x="90" y="146" width="4" height="36"/>
    <rect x="98" y="146" width="1.5" height="36"/><rect x="103" y="146" width="5" height="36"/><rect x="112" y="146" width="2" height="36"/>
    <rect x="118" y="146" width="3" height="36"/><rect x="125" y="146" width="1.5" height="36"/><rect x="130" y="146" width="4" height="36"/>
  </g>`,
  },
  stamp: {
    viewBox: "0 0 200 200",
    body: `
  <g transform="rotate(-12 100 100)" fill="none" stroke="#1e8e5a">
    <circle cx="100" cy="100" r="84" stroke-width="6"/>
    <circle cx="100" cy="100" r="70" stroke-width="2"/>
    <path d="M34 82H166M34 120H166" stroke-width="2"/>
    <text x="100" y="114" text-anchor="middle" font-family="ui-sans-serif, Helvetica, Arial, sans-serif" font-size="38" font-weight="800" letter-spacing="6" fill="#1e8e5a" stroke="none">PAID</text>
  </g>`,
  },
};

/** A product's drawing as a whole SVG document, for a shop page to show what is for sale. Null for a product without one. */
export function drawingOf(product: string): string | null {
  const drawing = DRAWINGS[product];
  return drawing === undefined ? null : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${drawing.viewBox}">${drawing.body}\n</svg>`;
}

/** The file a paid order ships: its name and its text. Null for a product without a drawing. */
export function goodsFile(order: Order, paid: PaidEvent): { name: string; body: string } | null {
  const drawing = DRAWINGS[order.product];
  if (drawing === undefined) return null;
  // Every value below was checked when the webhook came in (digits, hex, a
  // date), so none of them can close the comment or add markup.
  const licence =
    `Bought at the Waybill demo shop on Stellar testnet. Invoice ${paid.invoice} of vault ${paid.vault}, ` +
    `paid ${paid.paidAt} in transaction ${paid.tx}. Free to use.`;
  return {
    name: `waybill-demo-${order.product}.svg`,
    body: `<?xml version="1.0" encoding="UTF-8"?>\n<!-- ${licence} -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="${drawing.viewBox}">${drawing.body}\n</svg>\n`,
  };
}
