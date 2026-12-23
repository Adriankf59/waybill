# Waybill

[![CI](https://github.com/Adriankf59/waybill/actions/workflows/ci.yml/badge.svg)](https://github.com/Adriankf59/waybill/actions/workflows/ci.yml)

Stablecoin checkout on Stellar where a paid order is a finished order. Every
order gets its own deposit address. The moment it is paid, the merchant's
contract pays the merchant out and the shop's server is told with a signed
webhook, so it can ship. The money never passes through that server.

Built for Stellar Hacks: Full Orbit.

## For judges: start here

No wallet, no login. Open **[/judge/](https://waybill.adrianfirmansyah.com/judge/)**,
which puts the project on one screen, or go straight to one of its ways in:

1. **[Recovery lab](https://waybill.adrianfirmansyah.com/recovery/)**, two
   presses. A real Stellar testnet payment (2.00 USDC, invoice 1 of the demo
   shop's release vault), replayed through a merchant outage simulated on one
   machine, and labelled so: *Recorded testnet payment · Simulated merchant
   outage*. It opens with the vault paid out, the first try answered 503 and
   the buyer's file Locked (402). Press **Resume delivery**: a second 503, the
   shop and the sender are restarted, the third try gets through, and the file
   is Released (200). Press **Replay notification 3 times**: the lab sends the
   same notification three more times. The count ends at 6 requests, 4
   arrivals and still 1 right to the file, and the buyer has paid once.
2. **[Order proof](https://waybill.adrianfirmansyah.com/proof/?id=occ6d7d8d9a61b9d7333b169c)**:
   the demo shop's first shipped order on release v0.1.0, read again from
   testnet as the page opens (payment, settlement 1.99 + 0.01 USDC, paid
   event), held against the shop's own record of it.
3. **[Live checkout](https://waybill.adrianfirmansyah.com/shop/?currency=XLM)**:
   one order from checkout to download on Stellar testnet in about a minute,
   with the testnet demo wallet (no extension needed). Press **Take the shop
   offline** before you pay and the same order goes through a real outage:
   paid out on Stellar, 503 at the shop, and the file released once the shop
   is back.

From a clone: after `npm install`, these need no network and no key.

```sh
npm install
npm run demo:recovery:testnet   # Recorded testnet payment · Simulated merchant outage
npm run demo:recovery           # the same outage over a simulated ledger, to compare
npm test
```

What is real and what is simulated, the CI runs, the deployment check and
the known limits are on [/judge/](https://waybill.adrianfirmansyah.com/judge/)
and under [For judges](#for-judges) below. The rest of the app is at
[waybill.adrianfirmansyah.com](https://waybill.adrianfirmansyah.com).

## Who it is for

Shops that take stablecoins, and the developers who build them: bill every
order from your server, get paid out as each one is paid, and be told when to
ship, without running a custodial payment processor. Freelancers and small
businesses get the same from the dashboard, with no code: an invoice, a pay
link, a receipt. The payer needs nothing but a wallet or exchange that can
send to an address.

## What it does beyond handing out an address

- **Pays out by itself.** When an invoice is covered, the vault releases the
  funds to the merchant's payout address in the same call that marks it
  paid. Nobody withdraws.
- **A checkout key that cannot move money.** A shop's server opens invoices
  with a key that can do that and nothing else: no refunds, no withdrawals,
  no change of payout address.
- **Signed webhooks.** The server learns that an order is paid from an
  `invoice.paid` event it can check, and that is delivered again until it is
  taken.
- **The cases around a payment.** Part payments, refunds, cancelling, and
  payments that match no invoice, which the dashboard lists with the reason
  and sends back.
- **Anyone can check the books.** `verify` replays the ledger and audits the
  reconciler's work, in the terminal or the dashboard, and a recording keeps
  that possible after the RPC has dropped the events.

## How it works

A merchant deploys one `invoice_vault` contract. Each invoice gets a number,
and that number becomes the mux id of a muxed contract address (`W…`, CAP-84)
that points at the vault. So the vault has one balance and as many deposit
addresses as it has invoices.

1. The merchant calls `create_invoice` and gets a number, for example `1`.
2. The payer sends a plain token transfer to the vault's `W` address with mux
   id `1`. The payer never calls the vault.
3. The token contract credits the vault and puts `to_muxed_id: 1` in its
   `transfer` event.
4. The reconciler reads that event and reports it to the vault with `settle`.
5. Once the invoice is covered, the vault releases the funds to the merchant's
   payout address in the same call, minus a capped fee.

### What the reconciler can and cannot do

The reconciler is the only off-chain part, so the vault limits it:

- It can only call `settle`. It cannot withdraw, refund, or change any address.
- A report must fit inside funds the vault actually holds and has not already
  attributed to an invoice. Funds cannot be counted twice.
- Every report carries the position of the event it is about, and positions
  must move forward. An event cannot be reported twice.
- A position cannot be in a ledger that has not closed yet. Because the cursor
  only moves forward, one such report would otherwise shut out every transfer
  that came after it.

### A checkout key for shops

The owner can name one more address, the invoicer, that may open invoices and
do nothing else. A shop's server holds that key instead of the owner's, so it
can bill every order without being able to refund, withdraw, or redirect
funds. `examples/checkout-server.ts` is such a server in one file.

The reconciler keeps no database. Its only state is the cursor stored in the
vault, so it can be stopped, restarted or replaced at any time. Between
passes the service remembers the transfers it has read, in memory, so that a
pass reads only the ledgers that closed since the last one; a payment is
seen within a few seconds however many vaults are watched.

What is left: a faulty reconciler could attribute a real payment to the wrong
invoice of the same merchant. Released funds still go only to the merchant's
payout address, and `verify` (below) detects it.

## How to run

### The web app

Needs Node 22.12 or newer, as the Stellar SDK does.

```sh
npm install
npm run dev
```

Open the dashboard link it prints (http://localhost:5173/dashboard/) and:

1. Pick **Testnet demo wallet**, the first in the list, when asked to connect.
   It is a throwaway key made in your browser and funded by friendbot, so no
   extension is needed. Freighter, xBull, Albedo and other wallets found by
   Stellar Wallets Kit are listed below it.
2. Deploy a vault, create an invoice, and open its pay page.
3. Pay it there with the demo wallet. The page shows the transfer, then turns
   to "Paid in full" by itself when the reconciler has settled it.
4. Back on the dashboard: the invoice's activity, **Run verify**, refund and
   cancel.

`npm run dev` also starts the reconciler service that settles the payments. On
first run it makes its own testnet account and keeps the key in `.waybill/`,
which is git-ignored. If ports 5173 or 8787 are taken, set `WAYBILL_WEB_PORT`
and `WAYBILL_SERVICE_PORT`.

The service watches at most 200 vaults; `WAYBILL_MAX_VAULTS` changes that. A
vault whose owner names another reconciler is dropped from the list.

### The demo shop

http://localhost:5173/shop/ (live:
[waybill.adrianfirmansyah.com/shop/](https://waybill.adrianfirmansyah.com/shop/))
is a small shop that is paid through Waybill, to show the whole way from a
checkout to a shipped order. `npm run dev` starts
its server too; on first run the shop sets itself up, which takes about a
minute (testnet accounts, a vault of its own, a checkout key, a webhook).

Buy one of its three files with the testnet demo wallet, in USDC or XLM.
USDC is the choice the shop opens with; a link with `?currency=XLM` opens it
on XLM, which only chooses: nothing is ordered or sent until a button is
pressed. The order's page then shows the one order from both of its sides,
under the five steps it goes through (invoice opened, payment arrived, vault
paid out, webhook received, order shipped):

- **Customer view**: what was bought, the invoice's own deposit address with
  the same pay flow as the pay page, where the payment stands, and the file.
  The download is a link only once the shop has released it.
- **Merchant view**: what a shop's back office would show. The settlement
  (asked, received, paid out, fee, the payment and settlement transactions),
  read by the page from Stellar and not from the shop; whether the webhook
  arrived and how often; the order's status and its right to the file; and
  the webhook as it arrived, header and body. A button sends the shop a
  forged "paid" event from your browser, and the shop answers 401.

Both views are drawn from one model of the order
([`web/lib/order.ts`](web/lib/order.ts)), made from two readings of the same
invoice: the ledger's, and the shop's own record. Three things follow from
that, and each has a test:

- The two sides cannot disagree, and they are joined by network, vault and
  invoice. A reading of anything else is set aside and said to be, never
  shown as this order's.
- The file follows the shop's record and never the ledger. An invoice that
  is paid and paid out, with the shop not told yet, shows as exactly that on
  both sides, with the file locked.
- Each order is a page of its own. An answer that arrives late for the
  order before does not overwrite the one on screen, and opening or
  refreshing an order's page only reads: an order is placed by the buy
  button and by nothing else.

An unpaid order's page also has a switch that **takes the shop's server
offline for that one order**. Pay with it off, and the vault pays the shop out
while the shop knows nothing: its server answers every webhook about the order
with 503 and stores nothing, and the file stays locked. The page shows each try
as the shop's server answered it, and how long until the next one, by the
reconciler service's own word. Bring the shop back, and the next try ships the
order, once. This is the shop's real server and a real payment; three things
keep it from getting in anyone else's way:

- It turns away three webhooks at most and then comes back by itself, whether
  or not the buyer does. A vault's events are delivered in order, so the orders
  behind this one wait for it: the sender's 5, 10 and 20 seconds, and a few
  more for each look at the ledger. Left alone on testnet it took 51 seconds.
- It covers the one order it was pressed for, and it is no way past a check: a
  webhook is turned away for it only after its signature was found good.
- It is kept in memory. A restart of the shop's server ends it, and the event
  is taken on the next try.

On a narrow screen the two views are shown one at a time, chosen with two
buttons; both stay in the page. A real shop keeps its back office to itself:
the merchant view here reads only what the demo shop's server tells anyone
who holds the order's link, and the hosted pay page shows none of it.

The shop's server ([`packages/shop/`](packages/shop/src/shop.ts)) holds two
secrets: the vault's checkout key, which can open invoices and nothing else,
and the signing secret of its webhook. It never asks the chain whether an
order is paid. It ships when a webhook says so, and believes a webhook only
if its signature checks out, it is at most five minutes old, and it names
the shop's vault and the order's invoice, asset and amount.

What it does with a webhook, and why a repeat cannot ship twice:

- It answers 2xx only once the event is on disk. A change is made on a copy
  of its books, the copy is written (to a temporary file, flushed, renamed
  over the old one, with the old one kept as `.bak`), and only then does it
  count. When the write fails it answers 503, nothing is shipped, and the
  sender brings the event again.
- An order has at most one right to its file, because that right is one
  field of the order, set by the first event that matches it. A second
  delivery of the same event, ten at once, or one after a restart finds it
  set and only counts as a repeat.
- A valid event it cannot apply is kept, not just logged: one for an invoice
  it has no order for waits in an inbox and ships the order if that order
  turns up; one that names another amount, asset or vault stays there for a
  person to look at, and opens no download. The order's page shows which.
- A wrong or stale signature gets 401 and changes nothing. A signed body
  that is not an `invoice.paid` event is acknowledged and dropped, since
  sending it again would change nothing.
- A damaged state file stops the start. It is never replaced with an empty
  one; the error names the `.bak` beside it.

`npm run demo:recovery` replays an outage on one machine, with a vault made
of fixtures and a clock moved by hand: the receiver answers 503 twice, shop
and sender are both restarted in between, the third try gets through, the same request
arrives three times more, and the order ends with one right to its file. It
is labelled a simulation, because its ledger is one; the delivery engine and
the shop's server in it are the real ones.

`npm run demo:recovery:testnet` tells the same outage around a real payment:
the demo shop's first order on release v0.1.0 (invoice 1 of vault
`CAI7…ODFNM5`, 2 USDC on Stellar testnet), read from a copy of the service's
recording of that vault in
[`history/replay/`](history/replay/). The recording is checked before it is
used ([`packages/shop/src/recorded.ts`](packages/shop/src/recorded.ts)):
the transfer to the invoice's address (ledger 6360051), the settlement that
points at it and the paid event in the same transaction (ledger 6360053),
all in one stretch of ledgers the recording read in full, and the same paid
event as the published proof of that order. That is a check of the copy
against itself and against the proof's paid event. It reads no network, so
it cannot tell a true copy from a consistent forgery: nothing offline says
where the transfer's or the opening's transaction hash came from. The copy
replayed here is named by its SHA-256, which a test pins; what proves it is
testnet itself, through the explorer links on the page, the published
proof's page, or the RPC for as long as it serves those ledgers. Testnet's part is the invoice's
opening, the payment, its settlement and the paid event. Everything else is
this machine's: a new shop with no order until the replay places one for
that invoice, the sender, the 503s, the restarts, the repeats and the clock.
After the repeats the shop's server starts once more and reads its files,
and the recording keeps what it found (6 requests, 4 arrivals, 1 right). It is labelled **Recorded
testnet payment · Simulated merchant outage**. The real shop had no part in
the outage, and its own record of the order is the published proof.

In both replays a restart is a new server and a new engine started inside
the lab's one process, on the same files, and the repeats are sent by the
lab. [`packages/shop/test/restart.test.ts`](packages/shop/test/restart.test.ts)
plays the outage and the lost answer once more with every restart a new
operating-system process, ended without warning: three shops and three
senders over one state folder for the outage, with the counts read from
the files (6 requests, 4 arrivals, 1 right; 2, 2 and 1 for the lost answer).

### The recovery lab

The same run can be stepped through in a browser at `/recovery/`, with no
wallet and no ledger: a customer has paid, the shop has not been told, and
the buttons take it from there. At every step the page shows the order in
the same customer view and merchant view as the demo shop's order page, fed
from the recording instead of a live order. In a replay the download is
drawn switched off: there is no file to serve.

- **Resume delivery** plays the sender's retries, the restart and the
  delivery that gets through, then starts the shop's server once more to
  show that the one right to the file is on disk.
- **Replay notification 3 times** plays every recorded repeat, one per
  beat, so two presses take the order from Locked to the end of the
  recording.
- **Replay notification** brings the same request again, one recorded
  repeat at a time. The shop counts it, answers 204, and still holds one
  right.
- **Reset** goes back to the opening step. Arrow keys step back and forward.

The lab opens on the recorded testnet payment; **Simulated ledger** switches
to the fixtures, and back. The recorded payment has two scenarios, the shop
offline and the duplicate notification. A panel names what testnet's part
is (the invoice, the payment, the settlement, the paid event, the
recording's digest and the ledgers it holds), with an explorer link for each
transaction and a link to the published proof of the same payment. When its
recording cannot be read, the page says so and shows the fixtures alone.

Seven scenarios were recorded, each on its own. Three are about delivery:
the shop offline (two 503s, then recovery after a restart), a normal
checkout, and a duplicate notification (the shop takes the event, its answer
is lost, and the sender has to send again). Four are about the payment: paid
in two parts (the first releases nothing and sends nothing), paid for
another amount than the shop asked (the shop takes the event, holds the
order for a person and releases nothing), paid after the invoice expired,
and paid after it was cancelled (neither payment is counted, and no event is
ever owed).

The page replays a recording, [`web/lib/recovery-trace.json`](web/lib/recovery-trace.json),
and shows nothing it does not hold. The recording is made by running the
delivery engine and the shop's server and asking each side, after every
step, what it has: the shop over its API, its orders file read back from
disk, the sender's engine and state file. No key, signature, body, order id
or file address is in it.

```sh
npm run trace:recovery            # record the seven scenarios again
npm run demo:recovery -- --scenario mismatch    # tell one in the terminal
npm run trace:recovery:testnet    # record the recorded payment's two scenarios again
npm run demo:recovery:testnet -- --scenario duplicate
```

The recorded payment's replay is a file of its own,
[`web/lib/recovery-testnet.json`](web/lib/recovery-testnet.json)
(`waybill-recovery-trace/3`). It carries the payment's public facts (the
transactions, ledgers and event ids, the amounts, the recording's SHA-256
and the ledgers it holds) and nothing of the payer or the shop. Its reader
holds every scenario against those facts: an order for another invoice,
amount or currency, a payment that is not the recorded one, or a step that
does something to the invoice the recording does not show is refused, and so
is a trace that claims a controlled outage on testnet, which needs one
experiment's own record of the payment, the outage and the shop together
(see [`deploy/OUTAGE.md`](deploy/OUTAGE.md)).

A test records them afresh and compares the result with the file, so a
change to the engine or the shop that changes what happens fails until the
recording is made again. What is simulated is said on the page: for the
fixtures' scenarios the ledger (a vault made of fixtures, not Stellar
testnet), and for both sources the shop's side (a new shop on one machine),
the faults (a door the lab puts in front of the shop) and the clock (moved
by hand, so the times show the sender's waits and measure nothing). To make
a payment on testnet yourself, use the demo shop.

The vault owner's key is made by the set-up and kept in a file the server
never reads (`.waybill/shop/shop-owner.json`); a real shop's owner keeps
that key in a wallet. To run the shop without the web app:

```sh
npm run service      # the reconciler service, in one terminal
npm run shop:setup   # once
npm run shop
```

### For judges

`/judge/` puts the whole project on one screen, for someone with a few
minutes. Its first screen is the problem Waybill is for: **"Paid on Stellar.
Still waiting for the file?"**, and "Waybill retries the payment
notification when your store comes back online." Beside it is a still from
the recovery lab's opening, under the lab's own label (**Recorded testnet
payment · Simulated merchant outage**): the vault has paid the merchant, the
shop's server has not received the notification, and the file is locked
(402). Under it is how the same recording ends: 4 notifications received, 1
download entitlement, with a line saying that one entitlement may serve
several downloads. Every figure is read from the recording the lab opens
with (`openingOf` in `web/lib/judge.ts`); a recording that does not open on
a paid order with a locked file gets no state at all.

Then the ways in, in this order, the first the screen's one primary action:

1. **Try the recovery demo**: the recovery lab, with no wallet: a real
   testnet payment taken from a recording, replayed through a merchant
   outage simulated on one machine, or the same over a simulated ledger.
2. **Verify an order**: a published order proof, one click away, read again
   from testnet as it opens. No wallet and no login. The way in is named for
   the proof it opens: a proof of the ledger alone reads **Verify a
   payment** and is checked as a **Payment proof**, a simulation is called
   one, and "completed order" is said only of a shipped order of the shop's.
3. **Try live checkout**: the demo shop on Stellar testnet, opened on XLM
   (`/shop/?currency=XLM`, no trustline and no swap) or on USDC as anyone
   gets it. The link only chooses the currency. On the order's page the shop's
   server can be taken offline before paying, for a live outage of one's own.

After the three comes the **integration playground** (`/docs/#playground`).
The landing page's first screen says the same problem, shows the same opening
under the same label, and leads the same ways in, in the same order, to the
same places: `homeOf` works that out when the site is built, from the judge
page's own `tourOf`, and only those few fields reach the browser. The landing
page names the ways in in its own copy, which a test holds to the judge
page's words.

The page adds no feature of its own. Under the ways in it checks the
published proof as it loads and shows the three verdicts, then points at the
customer and merchant views, the deployment manifest, the CI runs, a
quick-start that needs no network, and the known limits. The limit about
published proofs is chosen by the same proof as the second way in, so the
top of the page and its foot cannot disagree.

What it says is worked out from what the repository holds
([`web/lib/judge.ts`](web/lib/judge.ts)), not written in: which proof to
show comes from the published list (a shipped order on the network the site
reads before a payment alone, the demo shop's vault before another, the
newest payment first, or for payments alone the later invoice), the
recovery figures from the lab's
recording, and the release status from the deployment manifest. With no
release in the manifest it says **"Not a verified deployment: no release has
been cut"**; with one it names the release and the command that checks it.
"Verified" appears only as a record of that command's own run, with its
date, and only while the record still matches the manifest: who built a
vault's code is a signature's to say, and no browser checks one: the
deployment panel says apart what the manifest names, what the command
printed once, and what a browser checks (the vault's code hash on the
ledger against the manifest, never the release's signature). A passing CI
run is shown as a record of one commit, and is said not to be evidence of
what is deployed: run
[50737301952](https://github.com/Adriankf59/waybill/actions/runs/50737301952)
for `fc3075b` (21 Dec 2026), 250 TypeScript tests and 35 contract tests as
its log reports them. A page cannot hold the run of its own commit, so the
record is always behind the page, and a local count is never shown as a CI
count. There is no video button, because there is no video.

### Order proofs

`/proof/?id=<public id>` shows what anyone can check about one order,
without a wallet. It is for a judge or a customer who wants to see that an
order was paid and settled, not take the shop's word for it.

A proof names one invoice (network, vault, number, asset) and carries the
shop's own record of the order. The page reads the ledger's side again on
every visit and on every press of **Verify again**: the invoice as the vault
stores it, the events about it, the fee rate, and the code the vault runs.
All of it is read-only from Stellar testnet; nothing is sent or signed, and
the id in the link is never put into a request.

What it shows, each with where it was read from:

- **Invoice evidence**, **customer payment** (every counted transfer, with
  its transaction), **merchant payout**, **protocol fee** and the
  **settlement transaction**, from the ledger. Amounts are the ledger's own
  whole numbers, never rounded through a floating-point number.
- **Webhook acknowledgement** and **product entitlement**, from the
  merchant's record. A right to the file is shown as granted only when the
  event the shop acknowledged is the vault's own paid event for that invoice.
  When the paid event the record is held against was read from the
  service's recording, the merchant's layer is `PARTIAL` too, like the
  ledger's; the invoice's opening or a payment taken from the recording
  does not touch it, because each check takes its source from its own
  events. The event is held to the vault's own by transaction, event id,
  ledger and time.
- **Deployment provenance**: the code the vault runs against
  [`deployments/testnet.json`](deployments/testnet.json), through the same
  `judge` that `npm run verify:deployment` uses.
- **Verification coverage**: every check, whether it agrees, differs or
  could not be made, and why.

Three layers are judged apart, and none stands in for another: the ledger,
the merchant's record, the deployment. Each gets one of four words.
`MISMATCH` when something that was read differs from what is claimed, and
that outweighs everything that agrees or is missing. `PARTIAL` when nothing
differs but not everything could be checked, or part of it rests on a
recording of events the RPC no longer serves. `UNAVAILABLE` when nothing
could be checked. `VERIFIED` only when everything was read and agrees. A
layer that is not `VERIFIED` says why on its card: which ledgers came from
the service's recording, which nobody read (a gap), that the recording could
not be had, or that the release's signature is the command's to check. The
ledger is shown as read from testnet, with the time, and the shop's record as a
snapshot, with the time it was copied. A check of one invoice is not an
audit of the vault, and is not presented as one: the reconciler's `audit`
is run over that invoice's own settlements and the transfers they point
at.

Three proofs ship with the site:

- **An order of the live demo shop**: the Shipping icon set, bought for
  2.00 test USDC in the shop's vault on release v0.1.0 (invoice 1 of
  `CAI7…FNM5`, paid and shipped on 21 Dec 2026). Its merchant record was
  copied from the shop's state that day, the way
  [`deploy/PROOF.md`](deploy/PROOF.md) describes, and checked against the
  ledger before it was published: the paid event the shop stored is the
  vault's own, and the order has one right to its file. The judge page
  features it. Its ledger side reads `VERIFIED` while testnet's RPC still
  serves the invoice's events from its opening (estimated from the window
  the RPC reported on 21 Dec 2026, 120,960 ledgers: until about 28 Dec
  03:31 UTC; an estimate, not a promise of the network). After that the page
  takes what the RPC dropped from the service's recording and says
  `PARTIAL`, naming on each layer which ledgers came from the recording and
  which nobody read; the merchant's layer stays `VERIFIED` only while the
  paid event itself is still served. The address of the proof does not
  change. [`deploy/PROOF.md`](deploy/PROOF.md) has the table.
- A **simulated example**: a payment in two parts, made by running the
  delivery engine and the shop's server over a vault of fixtures. It is
  labelled a simulation, names no network and no transaction, and its
  verdict reads "Fixture match", never "Verified".
- **Invoice #1 of the example vault on testnet**, a proof of the ledger
  alone. No shop order stands behind it, so the page says nothing about a
  webhook or a right to a file.

Publishing is a decision, so it is a command the shop's operator runs,
never something the server does by itself. [`deploy/PROOF.md`](deploy/PROOF.md) is the way from a shipped
order to a proof on the site: made in a private copy of the list, checked
against the ledger, read, and only then brought into the site's list.

```sh
npm run proof:publish -- --fixture                         # the simulated example, made again
npm run proof:publish -- --ledger --vault <C…> --invoice 1 # an invoice with no shop order; reads testnet
node node_modules/tsx/dist/cli.mjs scripts/proof.ts --state <folder> --order <id> --out <private list>
                                                           # a shipped order, from the shop's own files;
                                                           # without npm, which prints and logs the order's id
npm run proof:publish -- --check <proof id> --out <list>   # the page's own check, on the RPC alone; exits 1 if it
                                                           # should not go out: a difference, an unpaid invoice, a
                                                           # ledger not read whole
npm run proof:publish -- --take <proof id> --from <list>   # one proof into the site's list, through the reader
npm run proof:publish -- --remove <proof id>
```

`--state` refuses an order that is not shipped, and one whose stored paid
event names another vault, invoice, asset or amount than the state: a
`shop.json` of one set-up beside the orders of another. A state file that
does not read is refused without a line of it being printed.

A proof's id is a one-way hash of the order's id. It opens the proof and
nothing else: no order, no file and no pay link can be reached with it. A
proof carries no order id, no address of a file, no signature, no webhook
body and no payer's address, and the reader refuses any field it does not
know. **Download JSON** and **Print** give the same facts as the screen,
the order's five steps included: all three are drawn from one object,
[`PublicReceipt`](web/lib/proof.ts) (`waybill-public-receipt/3`, which adds
`reading`: the ledgers the RPC was read over, what came of the service's
recording, the ledgers nobody read, and when the shop's record was copied). Of a
simulation the file says `MATCH`, as the page does, never `VERIFIED`, and
the steps are drawn only when the invoice was read: the shop's word does
not mark the ledger's steps done.

### Webhooks

A shop's server can be told when an invoice is paid. The vault's owner opens
**Webhook** at the bottom of the dashboard and enters an address; the
dashboard then shows a signing secret, once. From then on the reconciler
service sends one POST per paid invoice:

```json
{
  "id": "26984476361957376-1",
  "type": "invoice.paid",
  "vault": "C…",
  "invoice": "2",
  "asset": "C… (token contract)",
  "amount": "20000000",
  "net": "19900000",
  "fee": "100000",
  "payout": "G…",
  "ledger": 6282851,
  "tx": "b65bb6b0…",
  "paidAt": "2026-12-16T16:20:11Z"
}
```

- `Waybill-Signature: t=<unix seconds>,v1=<hex>` is an HMAC-SHA256 of
  `<t>.<body>` under the secret. `examples/webhook-receiver.ts` checks it.
- `amount` is what the invoice asked for, not what was received. What was
  really released is `net` + `fee`, which is more than `amount` when the
  payer sent too much: the vault releases all of it.
- A delivery is repeated until the server answers 2xx, waiting from 5 seconds
  up to 5 minutes between tries, and nothing after it is sent before it is
  taken. Once one is taken, the waits start over at 5 seconds. What is owed
  is read from the vault's own events, so a payment settled while the service
  or the shop was down is still delivered. The same event can arrive more
  than once, also after the shop took it (a timeout on the way back is
  enough); its `id` does not change. Delivery is at least once, never exactly
  once: the shop has to make a repeat harmless.
- Three things are written down instead of being skipped. An event whose
  invoice cannot be read is held back and tried again; if it stays
  unreadable it is set aside, so the ones after it go on, and it is tried on
  every later round. An event for an invoice the vault does not show as paid
  is never sent. And when the RPC no longer serves the ledgers after the
  last delivery, the service's recording fills in if it covers all of them;
  otherwise that stretch is kept as a gap. `GET /api/vaults/<id>/webhook`
  reports all of it: `failing`, `attempts`, `nextAttemptAt` (and the same as
  milliseconds from the answer, `nextAttemptIn`, for a reader whose clock is
  another), `parked`, `gap`.
  A gap means paid invoices in those ledgers may never have been reported;
  the vault still says which ones are paid (`get_invoice`, the dashboard,
  its CSV), and that is what to check the shop's orders against.
- Setting a webhook needs no account with the service. The owner's wallet
  signs a transaction that names the vault, the address and a one-time value
  from the service, and that cannot be submitted (its sequence number is 0).
  The service checks it against the owner in the vault's on-chain config.
- The service sends only to public `https` addresses. It checks what a name
  resolves to at the moment it connects, and does not follow redirects. An
  IPv6 address counts as public only inside global unicast (`2000::/3`),
  less the blocks for documentation, 6to4 and protocol assignments such as
  Teredo. So the forms that carry an IPv4 address at a fixed place (mapped,
  SIIT, compatible, 6to4, and NAT64 at the well-known or a local-use prefix)
  are refused, never unwrapped. A NAT64 prefix that a network picks inside
  global unicast, or an ISATAP address, cannot be told from a public one: a
  host behind such a network adds its prefix to `NOT_PUBLIC_IPV6` in
  `packages/reconciler/src/webhook.ts`.
  `npm run dev` also allows local addresses, as does
  `WAYBILL_WEBHOOK_ALLOW_LOCAL=1` for the service on its own; neither belongs
  on a public host.

To build the site as static files (`web/out/`, served by any static host):

```sh
npm run build
```

Set `NEXT_PUBLIC_WAYBILL_API` to the reconciler service's address when
building for a host that does not also serve the service at `/api`.

A vault that already has paid invoices, to look at without a wallet:
http://localhost:5173/dashboard/?vault=CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF

### The demo: one command, Node only

The same flow without a browser. No keys, no accounts, no setup.

```sh
npm run demo
```

It takes about two minutes and runs everything on Stellar testnet: it creates
throwaway accounts, deploys a new vault, opens three invoices, pays them with
plain transfers to their `W` addresses, lets the reconciler settle them, shows
the vault refusing two forged reports, and audits the result. Every
transaction hash is printed with an explorer link.

If the contract has been built locally the demo uploads that build and pays
for its storage from faucet accounts of its own. When there is no build, or
storing it costs more than the faucet gives an account, it deploys from the
copy of the code already on testnet and says so.

### Integrate it

The integration guide is part of the web app: http://localhost:5173/docs/
(English and Indonesian). It covers pay links, deposit addresses for your own
checkout, reading and waiting for an invoice, and creating invoices from code.

Every code sample on that page is a file in `examples/` that runs as it is:

```sh
npx tsx examples/deposit-address.ts <vault id> <invoice number>
npx tsx examples/check-invoice.ts <vault id> <invoice number>
npx tsx examples/wait-for-payment.ts <vault id> <invoice number>
WAYBILL_OWNER_SECRET=S... npx tsx examples/create-invoice.ts <vault id>
WAYBILL_INVOICER_SECRET=S... npx tsx examples/checkout-server.ts <vault id>
```

Without arguments the first three read the example vault on testnet.

#### Integration playground

The guide's **Integration playground** section
(http://localhost:5173/docs/#playground) is the whole way from an order to a
fulfilled one, in seven steps:

1. create an invoice with the checkout key (`Vault.issueInvoice`),
2. generate the checkout link and the invoice's deposit address,
3. receive the payment notification,
4. validate the signed webhook,
5. deduplicate a delivery that comes twice,
6. grant the product entitlement, once and on disk,
7. confirm fulfilment by answering 2xx only for what is on disk.

Each step is one small file in
[`examples/integration/`](examples/integration/), and the page shows those
files as they are. One command runs all seven on your machine, with no
wallet, no key and no network:

```sh
npm run demo:integration
```

It is a simulation, and says so. The vault is made of fixtures
(`packages/shop/src/sim.ts`), so nothing in it is a payment. What is real is
the code on both sides: the seven files as the shop, and the service's own
delivery engine and signature as Waybill. One paid invoice becomes four
requests (a first try at a server that is down, the retry that gets
through, the same event again, and a copy signed with another secret) and
ends with one entitlement on disk.

The page replays a recording of that run
([`web/lib/integration-run.json`](web/lib/integration-run.json), made by
`npm run trace:integration`), one request at a time. The payloads it shows
are sanitized and labelled so: the recording holds no signature, no secret,
no payer and no transaction, so what is shown **cannot be used to check a
real signature**. The replay sends no request and asks for no secret.

Not done here: the seven files were run against the fixture vault and the
real delivery engine, not against testnet. Step 1 makes the same
`issueInvoice` call as `examples/checkout-server.ts` and the demo shop,
which were.

### Tests

```sh
npm test       # reconciler, SDK, shop, release and web logic, 404 tests, no network
npm run demo:recovery   # a receiver outage replayed locally; no network either
npm run trace:recovery  # the recording the recovery lab replays, made again
npm run demo:recovery:testnet   # the same, around a recorded testnet payment; no network
npm run trace:recovery:testnet  # that replay's recording, made again
npm run demo:integration   # the integration example, simulated locally; no network
npm run trace:integration  # the recording the guide's playground replays, made again
npm run typecheck
cargo test     # contract, 35 tests, no network
```

[CI](.github/workflows/ci.yml) runs `npm test`, `npm run typecheck` and
`cargo test` on every push to `main` and every pull request, together with `cargo fmt`, `cargo clippy`, the
build of the static site and the build of the contract; the demo and trace
commands are for running by hand. It reports the hash of the contract it built and keeps the
file as an artifact of the run. It can publish nothing; a release is made by
[another workflow](.github/workflows/release.yml), from a version tag only.

### Build the contract

Needs Rust 1.84 or newer with the `wasm32v1-none` target, and Stellar CLI 30.

```sh
rustup target add wasm32v1-none
stellar contract build
```

### Reconciler and verify against any vault

```sh
# one pass; add --watch to keep running
WAYBILL_RECONCILER_SECRET=S... npm run reconcile -- --vault <contract id>

# read-only audit, no key needed; exits 1 on a mismatch
npm run verify -- --vault <contract id>
```

`verify` replays the token transfers into the vault and the vault's own
events, then checks that every settlement points at a real transfer addressed
to that invoice, in that invoice's asset, for that amount, and that the totals
add up. Anyone can run it against anyone's vault.

`WAYBILL_RPC_URL` and `WAYBILL_NETWORK_PASSPHRASE` select another network; the
default is testnet.

### Storage rent on testnet

Stellar charges rent for what contracts store, and the price climbs steeply
once a network holds more than its target. Testnet has since 22 December
2026: opening one invoice went from 0.15 XLM to over 1,000. Two things keep
Waybill working through that:

- A transaction's own fee field holds at most 429 XLM. A larger fee goes into
  a fee bump from the same account, which the network allows for exactly this.
  A wallet then asks twice, the demo wallet once. On the public network such a
  fee is refused instead: nothing is signed or sent.
- Most of that price is the vault's code, which a vault carries on by itself
  when it has less than 29 days left, at the cost of whoever calls it next.
  This carries it on ahead of time, and tops up the accounts that pay for
  calls, from the testnet faucet. It takes no key, for any vault:

```sh
npm run rent -- --vault <contract id> --account <G…>          # reads only; exits 1 when something runs low
npm run rent -- --vault <contract id> --account <G…> --send   # testnet only: puts it right
```

Vaults that run the same code share that entry, so doing it for one does it
for all of them.

### Check what is deployed

```sh
# which contract runs which build, read from testnet and GitHub; no key
npm run verify:deployment
# the same, ending with an error unless every layer of evidence passes
npm run verify:deployment -- --strict
# the checker itself, on made-up evidence and with no network
npm run verify:deployment -- --fixture packages/release/test/fixture.json --strict
```

[`deployments/testnet.json`](deployments/testnet.json) lists every vault
this project deployed and the build each runs. The command reads the code
each contract's instance runs from the ledger and, for a build made by the
[release workflow](.github/workflows/release.yml), walks back from the hash
to the commit: the code on the network hashes to what the manifest names,
that Wasm names this repository, GitHub holds a build attestation for it,
`gh attestation verify` accepts its signature as the release workflow's, and
the certificate names the manifest's commit and tag. Each layer is PASS,
FAIL or BLOCKED; one that could not be read is BLOCKED, never passed.

The signature layer needs the GitHub CLI with `gh attestation verify` and
every flag the command passes (2.87.0 is the version it has ended VERIFIED
with). gh ends with 1 for every failure, so the command first asks gh what
it can do (`gh attestation verify --help`) and gives its exit code a meaning
only after that: a gh that is missing, too old, asks to be signed in, cannot
reach Sigstore or prints what the checker cannot read leaves that layer
BLOCKED, with a line on how to fix it, never a MISMATCH; a refusal of the
evidence is a FAIL and a MISMATCH. `--strict` exits non-zero for both
([deploy/RELEASE.md](deploy/RELEASE.md#the-github-cli)).

Today it ends with `VERIFIED on testnet`: the demo shop's vault runs
release `v0.1.0`, which the release workflow built and attested and which
was uploaded as released. The four older vaults run builds no workflow
made, and the command says so: it lists them as not covered (see Known
limits).
[`deploy/RELEASE.md`](deploy/RELEASE.md) has the steps from a tag to a
verified deployment, and what an attestation does and does not prove.

### Recordings: history older than the RPC serves

The RPC keeps about seven days of events. After that a vault still says which
invoices are paid, but the events that show how are gone from the RPC. A
recording made while they were served keeps them: every event with its
transaction hash, its topics and value as XDR, and the ledger ranges that
were read in full.

```sh
npm run record -- --vault <contract id>                  # writes history/<contract id>.json, or carries it on
npm run verify -- --vault <contract id>                  # uses that file for what the RPC no longer serves
npm run verify -- --vault <contract id> --no-recording   # what the RPC alone shows
```

[`history/`](history/) holds recordings of the three vaults listed under
"On testnet", made on 20 December 2026 while the RPC still served all of
their events. The reconciler service records every vault it watches and
serves the recording at `/api/vaults/<id>/history`; the dashboard, its
**Run verify** and the receipts use it for what the RPC no longer serves.

What a recording is worth. For ledgers the RPC still serves, only the RPC is
believed: a recorded event it does not show there is ignored. For older
ledgers the recording is all there is, and whoever made it could have left
events out or made some up. So a result that rests on a recording says so
(`verify` ends with "as far as the recording is true", a receipt says where
its record comes from), and every recorded event names its transaction,
which an explorer or an archive node can confirm.

## On testnet

Vault: [`CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF`](https://stellar.expert/explorer/testnet/contract/CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF)

| Step | Transaction |
|---|---|
| Deploy | [`44c87f82…aa6793`](https://stellar.expert/explorer/testnet/tx/44c87f8297c6a79c07af00c924941dff14da543e0900a54dc8a73511ceaa6793) |
| `create_invoice` → invoice 1, 25 XLM | [`6d5d470c…967807`](https://stellar.expert/explorer/testnet/tx/6d5d470cd1435c3fafcd2138344585365a631235fa95a0833e0c5e0c01967807) |
| Payer transfers 25 XLM to `WAT6N25U…AHRUM` | [`7c643311…1b70b8`](https://stellar.expert/explorer/testnet/tx/7c64331141a4a42c19bf93521f5df6fd622caf5c289323c30bb620f3881b70b8) |
| `settle` → paid: 24.875 XLM to payout, 0.125 XLM fee | [`1fc55ca1…6385b7`](https://stellar.expert/explorer/testnet/tx/1fc55ca151dde4b47e373ab23d532d22b09d08db3fdd9d5f1f3f1435ad6385b7) |
| Payer transfers 3 XLM to invoice 2 | [`1b3b816e…520f95`](https://stellar.expert/explorer/testnet/tx/1b3b816e286c71deaf60de2516de8e00b985b6d7b47f85ad0861be5b43520f95) |
| Reconciler finds it and settles | [`33764d89…068d3d`](https://stellar.expert/explorer/testnet/tx/33764d89c55b5f67ba49991346132fd9e9e8d82f30e8630d1e0be235fa068d3d) |

A full run of `npm run demo` is also on testnet, as vault
[`CAZWVZDLQV5N4TM4EATMSUY4BNBALJE7QWTN6UDSHJF35WOJ2ZKS4DQK`](https://stellar.expert/explorer/testnet/contract/CAZWVZDLQV5N4TM4EATMSUY4BNBALJE7QWTN6UDSHJF35WOJ2ZKS4DQK).

A vault with the invoicer role, billed through `examples/checkout-server.ts`:
[`CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU`](https://stellar.expert/explorer/testnet/contract/CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU).
Its two invoices were opened by the checkout key and paid with
[`e2ec34ee…78ce2e`](https://stellar.expert/explorer/testnet/tx/e2ec34ee78d3d5d347c98cfcce49157a694e7d0bb638428f4d54fcaa5278ce2e) and
[`561a2344…667af5`](https://stellar.expert/explorer/testnet/tx/561a23445721f5d1fda2f22d8f8351275fe388a5d3c478b290f5c5e07e667af5).

The live demo shop's vault, created from release `v0.1.0` in
[`c4c09ee7…5d4cb6`](https://stellar.expert/explorer/testnet/tx/c4c09ee71ff84898d51c6d25f582a0fcec3666ceaf59cb3d50d147abbf5d4cb6):
[`CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5`](https://stellar.expert/explorer/testnet/contract/CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5).

The vault the shop ran on until 21 Dec 2026, now `legacy` in the manifest:
[`CA5VSIYZNF72MA5UP5YGMO3GHGYVXGWZWZPVLYAB4MSJALCFB4NW6YLQ`](https://stellar.expert/explorer/testnet/contract/CA5VSIYZNF72MA5UP5YGMO3GHGYVXGWZWZPVLYAB4MSJALCFB4NW6YLQ).
Its first order: invoice 1 opened by the shop's checkout key in
[`a92397b3…b63f54`](https://stellar.expert/explorer/testnet/tx/a92397b3f2930eb48a61cb3612ca3d7b24865b4804f4d5c2ee6f8e72fcb63f54),
paid with a plain transfer of 25 XLM in
[`cb11e0f5…177ea7`](https://stellar.expert/explorer/testnet/tx/cb11e0f56ecdbed52bd3c72c0057efe9acd462694b8aedfe7c26aa8c43177ea7),
settled and paid out in
[`ae3453d0…5fc767`](https://stellar.expert/explorer/testnet/tx/ae3453d0e983fde55b406b62bbfb59d67e281fdba054c27425eca422c75fc767).
The shop's server was told by webhook and released the file 12.5 seconds
after the payment was confirmed.

## Status

| Part | State |
|---|---|
| `invoice_vault` contract | Working, 35 unit tests, deployed on testnet |
| Reconciler | Working on testnet, one pass or `--watch` |
| `verify` | Working on testnet; about ten seconds for a week of history |
| Recordings (`record`, `history/`, the service's own) | Working on testnet: `verify`, the dashboard and receipts fall back on them for events the RPC has dropped, and say so |
| One-command demo | Working on testnet |
| Reconciler service (many vaults, HTTP) | Working on testnet: the live site runs one (see Live site below), set up as `deploy/README.md` describes. Locally through `npm run dev` and `npm run service` |
| Pay page | Working on testnet with the demo wallet, in USDC (trustline, swap, transfer) and XLM. Real wallets go through Stellar Wallets Kit and are not tested yet |
| Merchant dashboard | Working on testnet: deploy vault, create (USDC or XLM), refund, cancel, verify, send back payments no invoice took, share a bill on WhatsApp, export CSV. A "Needs attention" filter gathers invoices paid in part, paid over, or closed with funds still inside |
| Receipt | Working on testnet: a paid invoice's pay link shows who paid, when, and the transactions, and prints |
| Landing page | Working, English and Indonesian. Its first screen says the buyer's problem, shows the recovery replay's opening under its label, and leads the same ways in as the judge page |
| Integration guide and `examples/` | Working; the examples were run on testnet |
| Integration playground | Working: `/docs/#playground` walks seven steps from an invoice to a fulfilled order, each a file in `examples/integration/` that the tests run. `npm run demo:integration` runs them against a vault made of fixtures and the service's real delivery engine, with no wallet or network, and the page replays a sanitized recording of that run. Not run against testnet |
| Checkout key (invoicer role) and `examples/checkout-server.ts` | Working on testnet; set from the dashboard |
| Webhooks | Working on testnet: the reconciler service POSTs a signed `invoice.paid` event to an address the vault's owner sets from the dashboard; `examples/webhook-receiver.ts` receives it |
| Demo shop | Working on testnet, live at [waybill.adrianfirmansyah.com/shop/](https://waybill.adrianfirmansyah.com/shop/): order, payment in USDC or XLM, payout, signed webhook, download. The order's page shows a customer view and a merchant view of the one order, and can take the shop's server offline for it before it is paid |
| Judge page | Working: `/judge/` opens on the problem and a still from the recovery lab's opening, then three ways in, in order (the recovery demo, a published order proof, live checkout in XLM or USDC) and the playground; the proof checked live, and the deployment, CI, quick-start and limits beneath. It names the release and shows, as a record, the last strict check that ended VERIFIED; it checks no signature itself |
| Order proof | Working: `/proof/?id=…` checks one published order without a wallet, in three layers judged apart (ledger, merchant record, deployment), with Verify again, a JSON export and a print view. Ships with a shipped order of the live demo shop (invoice 1 of the release vault, 21 Dec 2026), a ledger-only proof of an invoice of an example vault, and a simulated example |
| Recovery lab | Working: `/recovery/` replays a recording of the delivery engine and the shop's server, in the same two views: around a real testnet payment read from a recording (an outage and a duplicate notification; the outage simulated on one machine), and through seven scenarios with a fixture ledger (an outage, a normal checkout, a duplicate notification, a payment in part, for another amount, too late, and after a cancellation). A static page that calls nothing |
| Verified deployment | Working: release `v0.1.0` is built and attested by the release workflow, and the demo shop's vault runs it. `npm run verify:deployment -- --strict` ends with `VERIFIED on testnet` (21 Dec 2026). The four older vaults run unattested builds and are reported as not covered |
| Pay widget, npm package | Not built |
| Live site | [waybill.adrianfirmansyah.com](https://waybill.adrianfirmansyah.com) on testnet, set up as `deploy/README.md` describes, with its own reconciler service |

## Layout

```
contracts/invoice_vault/   the contract (Rust, Soroban SDK 30)
packages/sdk/              W addresses, vault client, event reader
packages/reconciler/       reconcile, verify, their CLI, and the service
packages/shop/             the demo shop's server: orders, webhook, set-up; the recovery lab's runner
packages/release/          the build and deployment manifests, and the check of what is deployed
deployments/               which contracts on which network run which build
web/                       landing page, pay page, dashboard, guide (Next.js, static export)
history/                   recordings of the example vaults' events, by vault id
examples/                  small scripts the integration guide shows; integration/ is the playground's seven steps
scripts/demo.ts            the one-command demo
scripts/dev.ts             web app, reconciler service and demo shop together
scripts/rent.ts            what a vault's storage costs, and keeping it paid for
deploy/                    nginx and systemd set-up for a server
```

### The web app's stack

The web app is Next.js 16 (App Router) with React 19, exported as static files
(`output: "export"`). No Next.js server runs in production, so the
framework's server-side parts (Server Actions, middleware, the image
optimizer, rendering on request) are not there to attack; every page talks to
Stellar testnet and the reconciler service from the browser.

Versions are pinned exactly in `package.json` (`next` 16.5.2, `react` and
`react-dom` 19.3.1) and are raised by hand after reading the release notes and
advisories. 16.5.2 is the security release of 15 December 2026; the five
advisories it fixes are in server features (Server Actions, route handlers,
image optimization, `distDir`) that a static export does not run.

A static host cannot set response headers from the app, so the host sets
them. [`deploy/nginx.conf`](deploy/nginx.conf) has the set the site was
checked with: a `Content-Security-Policy` (inline scripts and styles allowed,
because Next.js puts each page's data inline; `frame-ancestors 'none'`),
`Strict-Transport-Security`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin` and
`Permissions-Policy: camera=(), microphone=(), geolocation=()`.

### Running it on a server

[`deploy/README.md`](deploy/README.md) sets up a Linux VPS: nginx with TLS
serving `web/out` and passing `/api/` to the service, the service under
systemd as its own user with its state in `/var/lib/waybill`, and a firewall.
The service listens on `127.0.0.1` unless `WAYBILL_HOST` says otherwise, and
limits each client to 20 writes a minute (`WAYBILL_TRUST_PROXY=1` counts
clients by the proxy's `X-Real-IP`). Never run `npm run dev` on a server.

### How the web app stays honest

- There is no login and no server-side account. The dashboard reads any vault;
  writing needs the wallet that owns it.
- An invoice's description and the merchant's name stay off-chain. The vault
  stores their hash. A pay link carries the text, and the pay page shows it
  only if it hashes to what the vault stores.
- The page never decides that an invoice is paid. It shows what the vault says.

## Contract interface

| Function | Caller | Notes |
|---|---|---|
| `__constructor(owner, payout, reconciler, fee_recipient, fee_bps)` | deployer | `fee_bps` is capped at 300 (3%) |
| `create_invoice(asset, amount, expires_at, meta_hash) -> u64` | owner | Numbers start at 1. `expires_at` 0 means no expiry |
| `settle(cursor, invoice_id, amount) -> Status` | reconciler | `cursor` is `{toid, event}` from the RPC event id; it must be after the last one and not ahead of the ledger |
| `issue_invoice(asset, amount, expires_at, meta_hash) -> u64` | invoicer | Same as `create_invoice`, for a shop's server |
| `set_invoicer(Option<Address>)` | owner | Names or removes the invoicer |
| `cancel(invoice_id)` | owner | Open or partially paid invoices only |
| `refund(invoice_id, to, amount)` | owner | From funds still held for that invoice |
| `withdraw_unallocated(asset, to, amount)` | owner | Funds sent with no or an unknown mux id |
| `set_payout(addr)`, `set_reconciler(addr)` | owner | |
| `get_invoice`, `config`, `invoicer`, `cursor`, `next_invoice_id`, `allocated`, `unallocated` | anyone | Read only |

Statuses: `Open`, `Partial`, `Paid`, `Cancelled`, `Refunded`.

## Known limits

- Expiry is checked when `settle` runs, not when the payer's transfer landed.
  A payment made just before expiry and reported after it stays in the vault
  as unallocated funds until the owner refunds or withdraws it.
- An overpayment is released in full to the merchant; there is no automatic
  change back to the payer. The dashboard and the receipt name the
  difference, and returning it is up to the merchant, from their own wallet.
- Only `transfer` carries a mux id. Tokens that arrive by `mint` or
  `transfer_from` reach the vault without an invoice number.
- The reconciler and `verify` read events from the RPC, which keeps about
  seven days of history on testnet. A reconciler that was down for longer
  misses the transfers in between. Without a recording of the vault,
  `verify` then checks settlements but not totals, and says so; with one, it
  checks both and says how much of the result rests on the recording.
- A recording is only as good as whoever made it, for the ledgers the RPC no
  longer serves. The service's recordings are made by the reconciler, the
  party `verify` audits; for an audit that does not rest on it, record the
  vault yourself with `npm run record` while the RPC still serves its
  events. A recording holds at most 2,000 events; a vault with more is
  recorded up to there.
- A transfer the reconciler skips (unknown number, closed or expired invoice)
  stays in the vault as unallocated funds until the owner sends it out. The
  dashboard lists these transfers with the reason and sends each one back to
  its sender with `withdraw_unallocated`. It lists only tokens the app knows
  or the vault bills in, because anyone can deploy a token whose events name
  a vault, and only transfers the RPC still serves; older funds show as one
  amount to withdraw.
- A paid invoice's pay link is its receipt: when it was paid, by whom, and the
  transactions that show it. Those come from events. After about seven days
  on testnet the receipt is read from the service's recording of the vault
  and says so; for a vault the service has no recording of, the page then
  shows that the invoice is paid and no more.
- The replays (the recovery lab and the guide's playground) send no request.
  The live site is served through Cloudflare, which adds an analytics script
  and its beacon to every page; that comes from the host, not from this
  code, and a copy you build yourself has neither.
- The web app makes invoices in USDC and XLM, on testnet. The contract takes
  any token; the web app knows only these two, and USDC only by its testnet
  issuer.
- While testnet holds more contract data than its target, every call that
  stores something costs far more test XLM than usual, a payment into a vault
  included, and the price moves by the hour. An account that runs out makes
  the call fail; `npm run rent` shows the price and tops accounts up.
- USDC needs a trustline on every account it reaches. The dashboard checks
  the payout address before it opens a USDC invoice, the pay page checks the
  payer's wallet, and the reconciler service opens one for the fee account
  when it holds that account's key. A fee account without one makes `settle`
  fail for USDC invoices.
- The pay page's swap from XLM to test USDC uses the testnet DEX and is
  offered on testnet only.
- Descriptions are kept in the browser that created the invoice and in its
  pay link. On another device the dashboard shows the invoice without one.
- The reconciler service only watches vaults that were registered with it,
  which the dashboard does when it deploys or opens one.
- A vault's code cannot be upgraded. The two vaults listed above were deployed
  before the invoicer role existed and do not have it; new vaults do. Vaults
  deployed before 16 Dec 2026 also accept a cursor ahead of the ledger: there,
  a faulty reconciler could stop all later settlements with one report.
- A webhook can be set only for a vault whose owner is a plain account (`G…`),
  and the request is checked against that account's own key, not its other
  signers. The signing secret sits in the service's state file next to the
  reconciler's key.
- Anyone can register a vault with the reconciler service, and the service
  limits each client to 20 registrations, webhook challenges and webhook
  changes a minute. Someone with many addresses can still fill its watch list
  (200 vaults by default) with vaults made for that purpose; the nginx
  limits in `deploy/` slow that down further.
- Invoices opened by a checkout key show in the dashboard without a
  description, because that text stays with the server that made them.
- The demo shop is a demonstration: it keeps its orders in a JSON file, has
  no accounts, and its vault's owner key is made by a script. Anyone with an
  order's link can read that order and fetch its file. A payment in USDC
  needs the testnet DEX to have a path from XLM, which the demo wallet swaps
  from.
- The shop never forgets a paid order, nor an unpaid one until eight days
  after its invoice expired (a payment made in time can be reported that
  late). Past 5,000 orders it takes no new ones rather than drop any. One
  process serves one state folder; two would overwrite each other. Its
  orders and its inbox are two files, each replaced as a whole but not
  together: after a crash between the two, the start puts them in step.
  Restoring the `.bak` of a file goes back by one save, which can be a
  shipped order the sender will not send again.
- Webhook delivery is in order, so a shop that keeps refusing one event with
  an error holds back the ones after it until it takes that one. Only an
  event the service itself cannot read is set aside.
- Only the demo shop's vault runs an attested build: release `v0.1.0`
  (`3604827f…`), which `npm run verify:deployment -- --strict` traces from
  the ledger to the workflow run and its commit. `deployments/testnet.json`
  says what every other vault runs: the vault the shop used before 21 Dec
  2026 `2f528de7…`, and the three example vaults two older builds
  (`d4ae5d2e…`, from before the checkout key, and `9d785424…`). Those were
  built on a Windows machine, and nothing but our word ties them to a
  commit; the command reports their vaults as not covered. Orders the shop
  took before it moved are in its old state folder and are no longer
  served; what was paid for them is on the ledger.
- A build attestation is provenance, not a reproducible build: it says
  which workflow run made the bytes from which commit, on GitHub's word and
  Sigstore's log. Nobody else has rebuilt those bytes, and it says nothing
  about whether the source is right.
- `verify:deployment` reads a contract's code as it is at that moment, and
  only for the contracts the manifest lists. Its signature layer needs the
  GitHub CLI installed; without it the layer is BLOCKED.
- The recovery lab shows how the sender and the shop behave around an
  outage, not what the contract does: its vault is a fixture that follows
  the contract's rules, or one real payment read from a recording, and its
  times are a clock moved by hand. It holds the recorded scenarios and as
  many repeats as were recorded; it is not a place to try arbitrary faults.
- Around the recorded testnet payment, only the payment, its settlement and
  its paid event happened on testnet. The outage, the retries, the restarts
  and the repeats were made on one machine, with a new shop: no outage of
  the real shop is in it, and no recording yet joins a payment, an outage and
  a shop's record from one run on testnet. In the replay, the
  vault's word that the invoice is paid is its recorded events up to the
  recording's last ledger, not a fresh read. The recording names its
  transactions, which anyone can check in an explorer; it cannot show an
  event that was left out of it. It is a copy, checked for consistency when
  a replay is made and never against the network: before replaying another
  one, make it from the RPC with `npm run record`, or hold it against the
  RPC, and note when.
- The outage a buyer can switch on in the demo shop is its server turning that
  order's webhooks away, on testnet and for real, and not a machine that is
  off: the order's page and the rest of the shop go on working, and the orders
  paid after it wait for it. Nothing keeps a record of it. The tries that were
  turned away are counted in memory, so after a restart of the shop the order
  still has its one right to the file and its page no longer says there was an
  outage.
- An order proof's merchant record is a copy made when the proof was
  published. Verify again reads the ledger again, not the shop. Who built a
  vault's code is not checked in the browser: that needs a signature check,
  which `npm run verify:deployment` does. Events older than the RPC serves
  are taken from the service's recording and the ledger's verdict is then
  `PARTIAL`; without the service there is nothing to take them from.
- The merchant view of an order is a demonstration of what a shop could
  show its own staff, drawn from the demo shop's public answer. Waybill has
  no merchant sign-in, and nothing in that view is private to the shop.
- The owner cannot be changed after deployment.
- Amounts are printed with seven decimals, which is right for Stellar assets
  but not for every custom token.

## License

[MIT](LICENSE)
