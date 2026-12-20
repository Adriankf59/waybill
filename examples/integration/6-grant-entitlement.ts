// Step 6. Grant the entitlement: once, and on disk before anyone is told.
//
// The entitlement is also the record step 5 reads. There is no separate
// list of handled events that could disagree with it after a crash.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import type { PaidEvent } from "./3-receive-webhook.ts";
import { decide, type Decision, type Order } from "./5-deduplicate.ts";

/** A verified event that granted nothing, kept for a person to look at. */
export interface SetAside {
  event: string;
  invoice: string;
  why: "no-order" | "mismatch";
  at: string;
}

interface Books {
  orders: Order[];
  aside: SetAside[];
}

export class Orders {
  private books: Books;

  constructor(
    private readonly file: string,
    private readonly shopVault: string,
  ) {
    // A file that is there and does not parse stops the start. Carrying on
    // with an empty list would write over every order in it.
    this.books = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Books) : { orders: [], aside: [] };
  }

  /** Writes the whole file beside the old one, then swaps it in: a crash leaves the old file or the new one, never half of either. */
  private save(next: Books) {
    writeFileSync(`${this.file}.tmp`, JSON.stringify(next, null, 2));
    renameSync(`${this.file}.tmp`, this.file);
    this.books = next;
  }

  /** A new order. Keep it before the customer is given anything to pay with. */
  add(order: Omit<Order, "entitlement">) {
    this.save({ ...this.books, orders: [...this.books.orders, { ...order, entitlement: null }] });
  }

  get(invoice: string): Order | undefined {
    return this.books.orders.find((order) => order.invoice === invoice);
  }

  /**
   * Applies an event whose signature was checked, and says what it meant.
   * Once this returns, that is on disk. When the write fails it throws, and
   * nothing has changed.
   */
  take(event: PaidEvent, at: string): Decision {
    const order = this.get(event.invoice);
    const decision = decide(order, this.shopVault, event);

    if (order === undefined || decision === "mismatch") {
      // Nothing is granted, but the event is written down: an answer of 2xx
      // must never be the only trace of it.
      const why = order === undefined ? "no-order" : "mismatch";
      const seen = this.books.aside.some((entry) => entry.event === event.id);
      if (!seen) this.save({ ...this.books, aside: [...this.books.aside, { event: event.id, invoice: event.invoice, why, at }] });
      return decision;
    }

    const granted = order.entitlement;
    const entitlement = granted === null ? { event: event.id, grantedAt: at, received: 1 } : { ...granted, received: granted.received + 1 };
    this.save({ ...this.books, orders: this.books.orders.map((kept) => (kept === order ? { ...kept, entitlement } : kept)) });
    return decision;
  }
}
