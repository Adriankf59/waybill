"use client";
// "1 contract, 2^64 addresses" as something to press: the next order's deposit
// address, worked out in the page from the contract's id and the number. They
// are the addresses the SDK gives; a test holds one to the other.
import { useState } from "react";

import { addressOf, ORDER } from "../../lib/home.ts";
import { invoiceLabel, shorten } from "../../lib/ui.ts";
import type { T } from "./pieces.tsx";

/** Rows there is room for. One more is drawn, and leaves as the next one arrives. */
const ROWS = 4;
/** An address starts with its kind and the contract, 33 bytes, which fill this many letters. The number and a checksum follow. */
const CONTRACT = 53;

export function Addresses({ t }: { t: T }) {
  const [last, setLast] = useState<number>(ORDER.invoice);
  const more = last > ORDER.invoice;
  const rows = Array.from({ length: Math.min(ROWS + 1, last - ORDER.invoice + 1) }, (_, index) => last - index);
  return (
    <div className="addresses" data-rise="">
      <div>
        <button className="btn btn--line" type="button" onClick={() => setLast(last + 1)}>
          <i className="notice" aria-hidden="true" />
          <span>{t("addresses.next")}</span>
        </button>
        <p>{t("addresses.note")}</p>
        {/* Read aloud, the new address is told by its two ends. */}
        <p className="sr" role="status">
          {more ? `${invoiceLabel(last)} ${shorten(addressOf(last))}` : null}
        </p>
      </div>
      <div className="addresses__paper">
        {/* Drawn anew for each order, so that the paper moves on by a row each time. */}
        <ol className="mono" key={last} data-more={more || undefined}>
          {rows.map((invoice) => {
            const address = addressOf(invoice);
            return (
              <li key={invoice}>
                <span>{invoiceLabel(invoice)}</span>{" "}
                <span className="address">
                  <span>{address.slice(0, CONTRACT)}</span>
                  <b>{address.slice(CONTRACT)}</b>
                </span>
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}
