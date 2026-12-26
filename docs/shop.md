# The demo shop

Part of [Waybill](../README.md).

[waybill.adrianfirmansyah.com/shop/](https://waybill.adrianfirmansyah.com/shop/)
is a small shop that is paid through Waybill, to show the whole way from a
checkout to a shipped order. `npm run dev` starts one of your own at
http://localhost:5173/shop/; on first run that shop sets itself up, which
takes about a minute (testnet accounts, a vault of its own, a checkout key, a
webhook).

Buy one of its three files with the testnet demo wallet, in USDC or XLM. XLM
is the choice the shop opens with, because the test wallet has it from the
start; a link with `?currency=USDC` opens it on USDC. A link only chooses:
nothing is ordered or sent until a button is pressed. The order's page then
shows the one order from both of its sides, under the five steps it goes
through (invoice opened, payment arrived, vault paid out, webhook received,
order shipped):

- **Customer view**: what was bought, the invoice's own deposit address with
  the same pay flow as the pay page, where the payment stands, and the file.
  The download is a link only once the shop has released it.
- **Merchant view**: what a shop's back office would show. The settlement
  (asked, received, paid out, fee, the payment and settlement transactions),
  read by the page from Stellar and not from the shop; whether the webhook
  arrived and how often; the order's status and its right to the file; and the
  webhook as it arrived, header and body. A button sends the shop a forged
  "paid" event from your browser, and the shop answers 401.

Under the address the page says how small a part is not counted. When the
reconciler service has put the settlement off, because of what it costs or
because it failed on the ledger ([limits.md](limits.md#the-service)), the page
tells whoever has paid that the payment arrived, why it is not confirmed yet,
and not to send it again.

Both views are drawn from one model of the order
([`web/lib/order.ts`](../web/lib/order.ts)), made from two readings of the
same invoice: the ledger's, and the shop's own record. Three things follow
from that, and each has a test:

- The two sides cannot disagree, and they are joined by network, vault and
  invoice. A reading of anything else is set aside and said to be, never shown
  as this order's.
- The file follows the shop's record and never the ledger. An invoice that is
  paid and paid out, with the shop not told yet, shows as exactly that on both
  sides, with the file locked.
- Each order is a page of its own. An answer that arrives late for the order
  before does not overwrite the one on screen, and opening or refreshing an
  order's page only reads: an order is placed by the buy button, or by the one
  that starts a run (below), and by nothing else.

An unpaid order's page also has a switch that **takes the shop's server
offline for that one order**. Pay with it off, and the vault pays the shop out
while the shop knows nothing: its server answers every webhook about the order
with 503 and stores nothing, and the file stays locked. The page shows each
try as the shop's server answered it, and how long until the next one, by the
reconciler service's own word. Bring the shop back, and the next try ships the
order, once. This is the shop's real server and a real payment; three things
keep it from getting in anyone else's way:

- It turns away three webhooks at most and then comes back by itself, whether
  or not the buyer does. A vault's events are delivered in order, so the
  orders behind this one wait for it: the sender's 5, 10 and 20 seconds, and a
  few more for each look at the ledger. Left alone on testnet it took 51
  seconds.
- It covers the one order it was pressed for, and it is no way past a check: a
  webhook is turned away for it only after its signature was found good.
- It is kept in memory. A restart of the shop's server ends it, and the event
  is taken on the next try.

One press does all of it: **Run the outage for me** on the shop page, or a
link to
[`/shop/?currency=XLM&run=outage`](https://waybill.adrianfirmansyah.com/shop/?currency=XLM&run=outage),
which shows the same button with its steps and presses nothing by itself. The
page then opens an order, takes the shop offline for it, fills the demo wallet
from friendbot if it holds too little, pays, brings the shop back after two
refusals and waits for the file. Each step is a request one of the page's own
buttons makes. It can be stopped at any step and gone on with by hand, and
after a stop, a failure or a reload it goes on from where the order stands
([`web/lib/outage-run.ts`](../web/lib/outage-run.ts)). Runs on testnet took 45
to 56 seconds when no other order was in front of them. The shop allows 8
outages an hour for one visitor and 40 for all of them together, because each
holds up the orders behind it; past that a run stops at its second step and
says why, and until when, in the page's language. With `npm run dev` there is
one visitor, who may have what all may have.

An order is paid once, by a run or by hand. Before anything is signed, the
page asks the ledger what was sent to that order's address in the last 2,000
ledgers, close to three hours, so a payment made from another tab, or before a
reload, is found and not made again. It takes off only what the reconciler has
counted or will count: with anything else taken off, the order would stay a
little short for good ([limits.md](limits.md#payments-and-tokens)). When
nothing was heard of a payment since it was signed and sent, the page says so,
and **Try again** looks for it on the ledger before it sends anything. The
seconds a run shows at the end are counted from the first press, also when it
stood still in between; after a reload it says that it counts from there.

The same story in a terminal, with a shop and a service of its own that no
visitor shares, is the second act of the demo: `npm run demo:outage`
([running.md](running.md#the-demo-one-command-node-only)). There the shop's
server is closed outright, so that nothing listens on its port; here it goes
on, and turns away one order's webhooks.

On a narrow screen the two views are shown one at a time, chosen with two
buttons; both stay in the page. A real shop keeps its back office to itself:
the merchant view here reads only what the demo shop's server tells anyone who
holds the order's link, and the hosted pay page shows none of it.

The shop's server ([`packages/shop/`](../packages/shop/src/shop.ts)) holds two
secrets: the vault's checkout key, which can open invoices and nothing else,
and the signing secret of its webhook. It never asks the chain whether an
order is paid. It ships when a webhook says so, and believes a webhook only if
its signature checks out, it is at most five minutes old, and it names the
shop's vault and the order's invoice, asset and amount.

What it does with a webhook, and why a repeat cannot ship twice:

- It answers 2xx only once the event is on disk. A change is made on a copy of
  its books, the copy is written (to a temporary file, flushed, renamed over
  the old one, with the old one kept as `.bak`), and only then does it count.
  When the write fails it answers 503, nothing is shipped, and the sender
  brings the event again.
- An order has at most one right to its file, because that right is one field
  of the order, set by the first event that matches it. A second delivery of
  the same event, ten at once, or one after a restart finds it set and only
  counts as a repeat; after twenty repeats it is acknowledged and no longer
  counted.
- A valid event it cannot apply is kept, not just logged: one for an invoice
  it has no order for waits in an inbox and ships the order if that order
  turns up; one that names another amount, asset or vault stays there for a
  person to look at, and opens no download. The order's page shows which.
- A wrong or stale signature gets 401 and changes nothing. A signed body that
  is not an `invoice.paid` event is acknowledged and dropped, since sending it
  again would change nothing.
- A damaged state file stops the start. It is never replaced with an empty
  one; the error names the `.bak` beside it.

What anyone can ask it for has limits: orders and outages for one visitor, and
for all of them together ([limits.md](limits.md#the-dashboard-and-the-demo-shop)).
In a browser only the pages of its own site (`WAYBILL_SITE`) can order, press
the outage switch or read its answers.

How the sender and this shop's server behave around an outage can also be
replayed on one machine, or stepped through in a browser with nothing to pay:
[recovery-lab.md](recovery-lab.md).

## Running the shop without the web app

The vault owner's key is made by the set-up and kept in a file the server
never reads (`.waybill/shop/shop-owner.json`); a real shop's owner keeps that
key in a wallet. To run the shop without the web app:

```sh
npm run service      # the reconciler service, in one terminal
npm run shop:setup   # once
npm run shop
```

The set-up can be run again and keeps the vault it made. When that vault cannot
be read, or names another reconciler while the folder holds orders, it stops
and says what to do: it never puts another vault under orders that exist.
