/**
 * Shipped orders that the book has no more room for, each in a file of its
 * own.
 *
 * The book is written as a whole on every change, so it has to stay small.
 * But a buyer who paid keeps the right to the file, so a shipped order is
 * never dropped: the oldest ones move here, and one is read when somebody
 * asks for it. The folder is made when the first of them does, which is once
 * the book holds `keepShipped` others. Only their names stay in memory.
 */
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { readStored, writeFileAtomic } from "../../reconciler/src/store.ts";
import { type Order, ordersText, readOrders } from "./orders.ts";

/** What a file is called: the order's invoice, by which an event names it, and its id, by which its buyer does. */
const NAME = /^(\d{1,20})-([0-9a-f]{32})\.json$/;

export class Shelf {
  /** The invoice of each order that is here, by the order's id. */
  private readonly invoiceOf = new Map<string, string>();
  private readonly invoices = new Set<string>();

  constructor(private readonly folder: string) {
    if (!existsSync(folder)) return;
    for (const name of readdirSync(folder)) {
      const [, invoice, id] = NAME.exec(name) ?? [];
      if (invoice !== undefined && id !== undefined) this.note(id, invoice);
    }
  }

  private note(id: string, invoice: string) {
    this.invoiceOf.set(id, invoice);
    this.invoices.add(invoice);
  }

  private fileOf = (id: string, invoice: string) => join(this.folder, `${invoice}-${id}.json`);

  /** Writes an order's file, over the one it may have had. Throws when that fails. */
  put(order: Order) {
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.fileOf(order.id, order.invoice), ordersText([order]));
    this.note(order.id, order.invoice);
  }

  /** The order with this id, if it is here. Throws when its file is damaged. */
  get(id: string): Order | undefined {
    const invoice = this.invoiceOf.get(id);
    return invoice === undefined ? undefined : readStored(this.fileOf(id, invoice), readOrders)?.[0];
  }

  /** Whether the order for this invoice is here, which is to say that it has shipped. */
  holds(invoice: string): boolean {
    return this.invoices.has(invoice);
  }
}
