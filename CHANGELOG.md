# Changelog

By day, newest first; days are in UTC+7, as the commits are. What is under 24
December was committed on the 26th. The contract has releases of its own:
`v0.1.0`, of 21 December, is the only one, and the contract's source has not
changed since the first commit.

## 27 December 2026

- Landing page: a new look. The order strip of the first screen is a card on
  the dark ground, the illustration's switch reads Offline and Online and each
  lane names the shop and how often it is tried, and the four steps are drawn
  as who sends what to whom. What the page says and the rules it keeps are
  the same.
- Judge page: a button opens the demo video, 88 seconds, on YouTube.

## 26 December 2026

What a last review found, put right:

- Webhooks: when the RPC's first answer after a settlement is a ledger behind
  and does not show the payment, the service looks again after about five
  seconds. Until now the shop heard of it a minute late.
- `npm run verify` no longer says that everything adds up when it cannot say
  why a transfer to an invoice was not counted. A note says so, and the last
  line is `No mismatches in the settlements that could be checked.`
- `npm run recover` ends with exit code 1 also when it left out a paid event
  that it could not read.
- Demo: the service it starts may pay more than a real one, up to 1,000 XLM in
  network fees for one settlement where a service stops at 50 unless told
  otherwise. The first lines of the second act say so. Without it a jump in the
  price of testnet's storage could end a run before the order was settled.
- Pay page: a payment that was signed and sent, and of which nothing was heard
  since, is called just that. Until now the page said that it was not sent. It
  asks not to pay from another wallet, and **Try again** looks on the ledger
  before it sends anything.
- Pay page: a link with a number that no invoice can have is said to name no
  invoice, and a receipt keeps two payments of one transaction apart.
- Dashboard: a vault that was just deployed is not taken for missing when a
  node answers that has not got to its ledger. It is asked again for half a
  minute. **Run verify** says that not everything could be checked, where it
  said that the totals were not.
- Order proofs: Horizon's line about a transfer has the number that the
  transfer has among the payments.
- The Indonesian pages say in Indonesian why a payment or a step of a run was
  not made, when the reason is the app's own. When testnet's exchange gave no
  price or has no offer, the pay page says so in either language. What a screen
  reader calls the QR code, the search field and the field for a vault's id is
  in the page's language too.
- Landing page: the strip that follows the order cuts nothing off in a window
  narrower than 360 pixels, and on a wide one larger text wraps. The phone's
  menu closes for whoever goes on beside it, and Escape gives the focus back to
  its button. With scripts off no button is drawn, since none could do
  anything. The records under the four steps and the code sample's comments are
  in Indonesian too. A press on the illustration's switch is read out once, and
  the code sample shows when the keyboard is on it.
- The service and the shop take a port that is set and empty for none, and the
  service's log names the port it listens on. A webhook request that holds only
  `null` is told what to send.
- The workflow that plays the outage every six hours is red when an id the
  README cites is missing, and not when the live site turned its runner away.

## 24 December 2026

- `npm run demo` plays the outage on real testnet as its second act: an order
  paid while the shop's server is closed, two tries of the service that find
  nobody, both started again with nothing of the payment on disk, and the file
  released once. `npm run demo:outage` plays it alone. It ends with a count of
  checks, and gives the service's reason when a payment was put off.
- SDK: `paidSince` reads a vault's paid orders back from the ledger with no
  Waybill server, and `verifyWebhook` checks a webhook. `npm run recover` and
  `examples/recover-from-ledger.ts` use them, and `npm run sdk:pack` makes a
  package of the SDK.
- `npm run verify:evidence` looks up every contract, transaction and page the
  README cites on public sources, and prints what each transaction did.
- Demo shop: **Run the outage for me** plays the whole outage on one press.
- Paying, by hand or in a run, looks at the ledger first. What the reconciler
  has counted or will count is not paid again, and what it passes over is not
  taken off the price.
- Order proofs show the published record at once, ask Horizon about the same
  transactions, and have a control that changes one digit. A payment that was
  counted although it was sent before its invoice was opened is a mismatch.
- What is signed allows one call and nothing below it. Until now a stranger's
  token could have had the reconciler, or a vault's owner, sign away their own
  money.
- The service takes on only vaults that run the published build on its own
  terms, ten a day from one address, and drops one nobody uses after a day. A
  settlement and a vault's day have a highest price, far lower for invoices in
  a token it does not know, and a settlement that fails on the ledger waits
  longer each time. `npm run reconcile` has a highest price too.
- The service is harder to hold up. Webhooks are sent beside the settlements,
  so a shop that is slow, or answers in an unexpected way, delays nobody's
  payment. A vault gets three payments a turn, crowds of tiny or worthless
  transfers cost one question for each invoice, and questions to the RPC and to
  name servers have an end. A settlement offers a hundredth of an XLM for its
  place in a ledger.
- A webhook can be set only with a key that still signs for the owner's account
  by itself, and a request that is sent twice counts once. For a shop that
  sells nothing for a week no gap is noted any more.
- A part payment under a tenth of its invoice is not counted, nor is a
  transfer that was sent before its invoice was opened, and what is passed
  over once never counts later. `npm run verify` says why for each, and calls
  a payment that was wrongly passed over a mismatch. The pay page says how
  small a part is not counted, before anyone sends one.
- `npm run verify` names the ledgers that neither the RPC nor a recording
  shows, and still says that the totals add up when no settlement is missing.
  `--recording` takes a web address too, such as the live service's own
  recording.
- Dashboard: a refund starts with an address only when that one paid all of
  it. Otherwise, or when only the service's recording says who paid, the owner
  sees who paid what, and chooses. It says when the service has put a
  settlement off and why, and whoever has paid is told on the pay page and the
  order's page. Transfers too small to count are one row for each invoice, and
  go back together.
- Dashboard: a new vault runs the released code, whatever the service names. A
  vault that only a link names is shown and not remembered.
- Pay page: it says that the name on an invoice is the vault owner's word, and
  shows none that is empty, too long or made to change the words beside it. The
  receipt has the payout address in full.
- Demo shop: no single visitor can use up the orders or the outage button for
  the others, strangers cannot fill its books, and in a browser only its own
  pages can order. Its set-up no longer replaces a vault that it could not
  read. Its reasons for a refusal come in the page's language, and its log
  names the network an order was counted for, never a whole address.
- `npm run dev` and the examples listen on this machine only, also when
  `WAYBILL_HOST` is set and empty. The examples get over a request that breaks
  off, and the checkout takes its prices from a list of its own and listens on
  port 8792, beside `npm run dev`.
- The server guide has a user for each service, copies a build's scripts
  before its pages, and keeps order ids out of the web server's log.
- State files: a disk that takes only a part of a write no longer leaves half
  a file.
- `npm install` ends with `found 0 vulnerabilities`, where npm had counted 35
  packages.
- The landing page and the judge page are rebuilt around one real order; the
  dashboard's activity no longer waits for a scan of every transfer. What moves
  on the landing page moves only on screen, and stands still for a reader who
  asked for less motion.
- Every six hours a workflow is to play the outage on testnet and look up what
  the README cites.

## 23 December 2026

- Demo shop: a switch takes its server offline for one order, on a real
  payment.
- A payment the token will not pay out waits, and holds up no other vault;
  nothing is settled past a payment the network has not shown whole.
- Webhooks: the waits between tries start over once a delivery gets through.
- Fees larger than a transaction's fee field are paid through a fee bump, and
  vaults' storage is kept paid for ahead of time (`npm run rent`), after
  testnet's storage price had jumped the day before.
- The README became a page one reads in a few minutes, with the detail in
  `docs/`.

## 21 December 2026

- Release `v0.1.0` of the contract: built and attested by a workflow. The demo
  shop moved to a vault that runs it.
- Recovery lab: an outage replayed in the browser, also around a recorded
  testnet payment.
- Order proofs, and the demo shop's first order on `v0.1.0` published as one.
- A judge page, a customer view and a merchant view of one order, and an
  integration playground in the guide.
- Webhooks: an IPv6 address is public only inside global unicast.

## 20 December 2026

- Demo shop: an order from checkout to download, paid through Waybill.
- Recordings keep a vault's events past the RPC's seven days.
- Recovery: a paid event is never skipped, and the shop keeps what it is told.
- CI on every push; an attested release build, a deployment manifest and a
  check of both (`npm run verify:deployment`).
- Dashboard: the invoices that need attention, gathered.

## 17 December 2026

- First commit, at 00:09: the contract, the SDK, the reconciler with its
  service, webhooks and audit, the web app with pay page, dashboard and guide,
  and the examples. It holds the work of the three days before.
- The service made fit for a server, with a guide to set one up.

## 14 to 16 December 2026

- Work began. The first vault on testnet, its first two payments and the first
  run of the demo are from 14 December, between 19:03 and 19:22 UTC
  ([docs/status.md](docs/status.md#the-first-vault)).
