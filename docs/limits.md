# Known limits

Part of [Waybill](../README.md).

Testnet only, and not audited. These are the limits that a user, a merchant or
an integrator can run into, with the reasons.

## Payments and tokens

- Expiry is checked when `settle` runs, not when the payer's transfer landed.
  A payment made just before expiry and reported after it stays in the vault
  as unallocated funds until the owner refunds or withdraws it.
- A payment the token will not pay out to the merchant waits, and every later
  payment to that vault waits behind it. That happens when the payout address
  or the fee account has no trustline for the asset, is not authorized for it,
  or cannot hold that much. The vault's cursor only moves forward, so going on
  would leave the invoice open for good. It is settled within seconds of the
  account being put right, and given up when the owner cancels the invoice or
  the invoice expires; an invoice behind it can expire in the meantime. The
  dashboard says which invoice waits and why, `GET /api/vaults/<id>` says it
  under `waiting`, and nobody is sent a message about it. Whoever holds the
  checkout key can cause this on purpose, with an invoice in a token of their
  own; the owner cancels it and names another key.
- An overpayment is released in full to the merchant; there is no automatic
  change back to the payer. The dashboard and the receipt name the difference,
  and returning it is up to the merchant, from their own wallet.
- A refund does not close an invoice. One that was paid in part can be paid
  again until it expires or the owner cancels it.
- The dashboard's refund sends all that the vault holds for an invoice to one
  address. It fills that address in only when it alone paid everything that
  was counted, because anyone can pay a little towards somebody else's
  invoice. Otherwise it lists who paid what, and the owner chooses. For a
  payment older than what testnet's RPC serves, who paid comes from the
  service's recording. The dialog says so, lists the addresses in full and
  fills none in. The same holds for sending back a transfer that no invoice
  took.
- A part payment under a tenth of the invoice is not counted, unless it covers
  all that is left to pay. So a small transfer sent first to try the address
  does not count either; the owner sends it back. Each payment that counts
  takes a transaction of the service's, and without a floor a stranger could
  keep a customer's payment waiting behind thousands of tiny ones. The pay
  page and the demo shop's order page say under the address how much has to
  come at once.
- A transfer that was sent before its invoice was opened is not counted
  either. That address can be worked out ahead of time, but nobody can have
  been given it.
- Only `transfer` carries a mux id. Tokens that arrive by `mint` or
  `transfer_from` reach the vault without an invoice number.
- A transfer the reconciler does not count stays in the vault as unallocated
  funds until the owner sends it out: one that names no invoice, in another
  asset, too small, sent too early, or to an invoice that had closed or
  expired. That is decided once and for good, so money that went back to its
  sender is not counted later with somebody else's. The dashboard lists these
  transfers with the reason and sends each one back with
  `withdraw_unallocated`. It lists only tokens the app knows or the vault
  bills in, because anyone can deploy a token whose events name a vault, and
  only transfers that the RPC still serves or the service has recorded; older
  funds show as one amount to withdraw.
- Those too small to count are one row for each invoice there, and go back
  together, in one withdrawal of what they come to. When several wallets sent
  them, all of it goes to the one address the owner enters: to give each their
  own, the owner has to send it to a wallet of their own first.
  `npm run verify` knows a return only by the amount of a single transfer, so
  it then notes that no return of any of them is in view.
- Before a payment the pay page, the demo shop and its one-press run ask the
  ledger what was sent to the invoice in the last 2,000 ledgers, close to
  three hours. What the reconciler has counted or will count is not paid
  again. A buyer who comes back later than that while the service is still
  down, or who pays from another app, can still pay twice. The second payment
  is not counted once the first has paid the invoice, and the owner sends it
  back.
- That look took about 0.7 seconds on testnet, and it comes between the press
  and the wallet. Chrome lets a page open a window a few seconds after a press.
  A browser that is stricter may block the window of a wallet that opens one of
  its own. That was not tried with a real wallet, nor in Safari.
- When a payment was signed and sent and what became of it could not be read,
  the page says that and asks the buyer not to pay from another wallet. **Try
  again** looks for the payment on the ledger before it sends anything. Whoever
  pays from another wallet all the same can pay twice.
- A vault works with tokens that move exactly what they say. One that keeps
  part of a transfer, changes balances by itself or can be clawed back leaves
  less in the vault than its events name, and a payment that no longer fits is
  given up. The issuer of USDC can freeze any address: a frozen payout or fee
  account makes payments wait, and a frozen vault can pay nobody in USDC, its
  owner included. An invoice in a token you do not know is better cancelled
  than refunded: cancelling calls no token.
- USDC needs a trustline on every account it reaches. The dashboard checks the
  payout address before it opens a USDC invoice, the pay page checks the
  payer's wallet, and the reconciler service opens one for the fee account
  when it holds that account's key. Invoices made in code are not checked: see
  the payments that wait, above.
- The web app makes invoices in USDC and XLM, on testnet. The contract takes
  any token; the web app knows only these two, and USDC only by its testnet
  issuer.
- The pay page's swap from XLM to test USDC uses the testnet DEX and is
  offered on testnet only.
- Wallets that need WalletConnect, HOT Wallet, Ledger or Trezor are not
  offered. Those that are, the built-in demo wallet apart, have not been
  tested with a real extension.
- A pay link carries the merchant's name and the invoice's text in its address
  (`?d=`). Whoever hosts the site sees them, and so does Cloudflare in front
  of the live one.
- The name on a pay page is what the vault's owner wrote, and anybody can
  deploy a vault. The page says whose word it is and that Waybill has not
  checked it, and the receipt shows in full the address the money was paid out
  to. A name that is empty or longer than 80 characters, a description longer
  than 200, and text with line breaks, control or bidirectional characters are
  not shown.
- Amounts are printed with seven decimals, which is right for Stellar assets
  but not for every custom token.

## A vault and its keys

- Whoever holds the reconciler's key can mark an order paid with another
  customer's payment, in every vault that names that key, and can leave the
  payments that are on their way behind the cursor. They cannot take the
  money: it goes to each merchant's payout address. An owner ends it by naming
  another reconciler, and sends out by hand what was left behind
  ([contract.md](contract.md#what-the-reconciler-can-and-cannot-do)).
- The fee account and the fee are fixed when a vault is deployed, like the
  owner. If the fee account can never be paid in an asset again, the vault
  pays out no invoice in that asset any more: its owner takes the payments out
  by hand and deploys another.
- The owner cannot be changed after deployment.
- A vault's code cannot be upgraded. The two oldest vaults in
  [status.md](status.md#the-first-vault), `CAT6…BNIF` and `CAZW…4DQK`, were
  deployed before the invoicer role existed and do not have it; new vaults do.
  Vaults deployed before 16 Dec 2026 also accept a cursor ahead of the ledger:
  there, a faulty reconciler could stop all later settlements with one report.

## The service

- The reconciler service only watches vaults that were registered with it,
  which the dashboard does when it deploys or opens one.
- Anyone can register a vault with the reconciler service, which then signs
  and pays for its settlements. So it takes on only vaults that run the
  published build (`npm run dev` also takes the local one) and name this
  service as their reconciler, with its own fee and fee account. One address
  can add ten a day. A vault with no invoice, no checkout key and no webhook a
  day after it was registered leaves the list; opening it in the dashboard
  brings it back. The list ends at 200 vaults unless told otherwise, and
  someone with many addresses who opens an invoice in each vault can still
  fill it. The service is one process run by one operator; a merchant who must
  not depend on it runs their own.
- The service pays at most 50 XLM in network fees for one settlement and 200
  for one vault in a day, unless told otherwise (`WAYBILL_MAX_SETTLE_FEE`,
  `WAYBILL_MAX_DAILY_FEES`). For invoices in a token it does not know, any but
  XLM and USDC, it is 1 XLM and 5 (`WAYBILL_MAX_SETTLE_FEE_OTHER`,
  `WAYBILL_MAX_DAILY_FEES_OTHER`). On testnet a usual one is quoted less than a
  tenth of an XLM; the dearest of 22 December 2026, when storage jumped in
  price, were quoted 47.7. A payment that costs more waits until the price
  falls or the limit is raised, and the ones after it in the same vault wait
  with it; an invoice can expire in the meantime. A settlement that fails on
  the ledger is tried again after 15 seconds, then after twice as long each
  time, and from the fifth failure on once an hour. Other vaults are not held
  up.
- `GET /api/vaults/<id>` says which invoice waits for that and why, in
  `lastError` and `putOff`, and the dashboard shows it above the invoices. The
  pay page and the demo shop's order page tell whoever has paid that the
  payment arrived, why it is not confirmed yet, and not to send it again.
  Whoever has not paid yet is not told, and a payment made then can miss its
  invoice's expiry.
- A vault whose token is made to be dear can still cost the operator those 5
  XLM a day, and two hundred such vaults, the most the list takes, two hundred
  times that. Where XLM is money, set the limits lower. `npm run reconcile`,
  the same pass from a terminal, has the first two limits, for any token.
- Anyone can send a vault any number of transfers, of any token. A pass over
  that vault then has more to read, so its own payments are seen that much
  later. Payments are settled one at a time, in the order they came, and the
  service signs for all its vaults with one account. A pass settles at most
  three payments of one vault, asks about a hundred of its invoices or reads
  about ten thousand events, and then another vault has its turn.
  `npm run verify` and `npm run reconcile` have no such share: they hold all
  they read in the memory of the machine they run on.
- So a stranger who pays open invoices in ten parts each, the most one takes,
  still holds up what was paid to that vault after them: ten transactions of
  five seconds or more for each invoice, and they have paid the whole price of
  each. One who keeps many vaults of their own busy holds up the others too:
  with ten such vaults a payment to another one waited up to five and a half
  minutes, measured on one machine at 5.5 seconds a settlement.
- What the service has read it keeps in memory. After a start it asks once
  more about every invoice named by a transfer since the vault's last
  settlement: for 500 of them that took a minute and a half on the same
  machine. In those first moments an answer from a server that is behind can
  also make the last part of a payment look too small to count. It then stays
  in the vault, and the owner sends it back.
- Behind the RPC's address there can be several servers, and one of them may
  lag or leave ledgers out. The service then settles nothing for that vault
  and asks again, because a vault's cursor only moves forward. It goes on
  without such ledgers after forty passes, two minutes or more: by then the
  RPC has dropped them.
- A server that lags can also make a webhook late. When the read after a
  settlement does not show the paid event, the service looks once more about
  five seconds later. When one pass settled two payments and that read shows
  only the first, the second one's webhook waits for the next regular look, up
  to a minute.
- Webhook delivery is in order, so a shop that keeps refusing one event with
  an error holds back its own later ones until it takes that one. Settlements
  and other shops go on meanwhile. Only an event the service itself cannot
  read is set aside.
- A webhook can be set only for a vault whose owner is a plain account (`G…`),
  and the request is checked against that account's own key, not its other
  signers. That key has to sign for the account by itself: when its owner has
  taken it out, or the account asks for more than it weighs, the request is
  refused. The signing secret sits in the service's state file next to the
  reconciler's key.
- The service answers web pages of any site, because a dashboard may be hosted
  elsewhere. Such a page can do what anyone can: read what the service says of
  a vault, and register one.
- A port that is set and empty (`PORT=`) counts as none for the service and the
  shop when each is started on its own. `npm run dev` and the examples that
  listen take it for 0: the system then picks a free port, and the addresses
  they print or call still say 0. Leave the variable out there.

## What the RPC no longer serves

- The reconciler and `verify` read events from the RPC, which keeps about
  seven days of history on testnet. A reconciler that was down for longer
  misses the transfers in between.
- A recording of the vault fills in what is older, and `verify` says how much
  of the result rests on it. A recording ends where it was last added to, so
  there can be ledgers nobody read, and `verify` names them. It still says that
  the totals add up when every settlement is in view, which it knows because
  they come to what the vault says each invoice received; a transfer in those
  ledgers that was not counted would not show. When a settlement is missing it
  says that the totals were not checked. Nor does it say that they add up when
  a transfer to an invoice was not counted and too little is in view to say
  why: that one may have been passed over wrongly. A recording that goes on to
  the ledgers the RPC still serves shows whether it was.
- `verify` calls one harmless thing a mismatch for a while: a second full
  payment of an invoice that still waits behind the first, when the owner has
  already sent its money back. Once the reconciler has passed it, that is a
  note.
- A recording is only as good as whoever made it, for the ledgers the RPC no
  longer serves. The service's recordings are made by the reconciler, the
  party `verify` audits; for an audit that does not rest on it, record the
  vault yourself with `npm run record` while the RPC still serves its events.
  A recording holds at most 2,000 events, and two million characters of them;
  a vault with more is recorded up to there.
- Any contract can emit an event that names a vault and fill it with what it
  likes. One of more than 2,048 characters, several times a payment's, is left
  out by the service, by `verify` and by a recording alike. A recording names
  those it left out, and `verify` says how many there were.
- A paid invoice's pay link is its receipt: when it was paid, by whom, and the
  transactions that show it. Those come from events. After about seven days on
  testnet the receipt is read from the service's recording of the vault and
  says so; for a vault the service has no recording of, the page then shows
  that the invoice is paid and no more.

## Testnet's storage and its price

- While testnet holds more contract data than its target, every call that
  stores something costs far more test XLM than usual, a payment into a vault
  included, and the price moves by the hour. An account that runs out makes
  the call fail; `npm run rent` shows the price and tops accounts up.
- Storage on the ledger is paid for ahead of time and runs out. The older and
  example vaults in [status.md](status.md#on-testnet) were paid for on 24
  December 2026 as far as the network takes it, until June 2027. The demo
  shop's is carried on by a timer on the server. An invoice's own entry is
  carried on for 30 days whenever it is written to, and after it is closed
  only by hand, with `npm run rent -- --vault <id> --invoice <number> --send`.
  The two that the published proofs read were, on 24 December 2026, until June
  2027. What has run out is archived, not lost: a call that writes to it can
  bring it back at the caller's cost, and the RPC still answers reads of it.
  The reads were tried the same day on another project's archived contract;
  none of Waybill's invoices has run out yet.

## The dashboard and the demo shop

- Descriptions are kept in the browser that created the invoice and in its pay
  link. On another device the dashboard shows the invoice without one. The
  demo shop's vault is the exception: there the texts come from the shop's
  public catalogue, and each is shown only where it hashes to what the vault
  stores.
- Invoices opened by a checkout key show in the dashboard without a
  description, because that text stays with the server that made them (the
  demo shop's, above, apart).
- The dashboard opens a vault again by itself only when it was deployed or
  opened by hand in this browser. One that a link names is shown and not
  remembered.
- The dashboard reads the newest 2,000 invoices of a vault and says when there
  are older ones. An invoice that expires after the year 275760 is shown
  without an expiry.
- When the dashboard says why a transfer was not counted, it goes by the
  invoice as it was then. Until it has read the settlement that passed the
  transfer, it goes by the invoice as it is now; the next read puts that right.
- The demo shop is a demonstration: it keeps its orders in a JSON file, has no
  accounts, and its vault's owner key is made by a script. Anyone with an
  order's link can read that order and fetch its file. A payment in USDC needs
  the testnet DEX to have a path from XLM, which the demo wallet swaps from.
- The shop never forgets a paid order: the newest 1,000 shipped ones are in
  its orders file, and each older one in a file of its own. An unpaid order is
  kept until eight days after its invoice expired (a payment made in time can
  be reported that late) or, once there are 3,000 of them, until a new order
  needs its place, but for two days at least. One process serves one state
  folder; two would overwrite each other. Its orders and its inbox are two
  files, each replaced as a whole but not together: after a crash between the
  two, the start puts them in step. Restoring the `.bak` of a file goes back
  by one save, which can be a shipped order the sender will not send again.
- The shop opens 30 orders a day for one visitor, and 240 an hour and 500 a
  day for all visitors together. It goes offline for 8 orders an hour for one
  visitor and 40 for all. The last quarter of what all share is kept for
  visitors who have had none lately, so one visitor cannot use it up, and
  neither can a few. A visitor is an IPv4 address, or the /48 of an IPv6 one:
  people behind one office address share one visitor's part. Somebody with
  hundreds of addresses can still use up a day's orders; the shop then opens
  one more about every three minutes, and its log says so. Orders paid while
  the shop is offline for them hold up the ones paid after: eight of them for
  about five minutes, forty for about 26, measured on a simulated vault.
- Whoever the shop turns away is told why, and until when, in the language the
  page has at that moment. Switching the language afterwards does not change
  the line.
- The one-press run signs for the amount that the shop's answer names, in test
  XLM, and for no more. It does not hold that against the price on its button.
- When a payment fails, what Waybill says of it itself is in the page's
  language. What a wallet or the network says is quoted as it came, mostly in
  English.
- An order's steps go by the ledger and the shop alone. While the service has
  put a settlement off, a payment from a wallet the page does not know of
  leaves the second step at *Waiting for the customer*, although the note
  above it says that the payment has arrived.
- The outage a buyer can switch on in the demo shop is its server turning that
  order's webhooks away, on testnet and for real, and not a machine that is
  off: the order's page and the rest of the shop go on working, and the orders
  paid after it wait for it. Nothing keeps a record of it. The tries that were
  turned away are counted in memory, so after a restart of the shop the order
  still has its one right to the file and its page no longer says there was an
  outage.
- In `npm run demo` the shop's server is really closed, and nothing listens on
  its port. It is no crash of a machine, though: the shop and the service run
  inside the demo's own process, and what is started again is a new server and
  a new service in that process, on the files of the old ones.
- The demo's own service may pay more than a real one: up to 1,000 XLM in
  network fees for one settlement and 4,000 in a day, where a service stops at
  50 and 200 unless told otherwise. Each run settles a new vault's first
  payment, the dearest kind. On a day when testnet asks more than 50 XLM for
  one, the demo goes through and a payment through another service waits. The
  first lines of the second act say so.
- The merchant view of an order is a demonstration of what a shop could show
  its own staff, drawn from the demo shop's public answer. Waybill has no
  merchant sign-in, and nothing in that view is private to the shop.
- The landing page and what moves on it were looked at in Chrome. In Firefox
  only larger text was tried on it, and in Safari nothing. With Firefox's zoom
  for text alone at 200%, in a window as narrow as a phone's, the strip that
  follows the order still cuts off the two 503s and the seconds, the button for
  Indonesian lies off the screen, and in the illustration a checkout's name
  lies over what became of its order. Zooming the whole page does none of that.
- With scripts switched off the landing page draws no button, since none could
  do anything. When scripts are on and the page's own do not load, the buttons
  are there and do nothing.
- The site's headers do not stop two things yet that they could:
  [SECURITY.md](../SECURITY.md#what-is-still-open) names them.

## Proofs and replays

- An order proof's merchant record is a copy made when the proof was
  published. Verify again reads the ledger again, not the shop. Who built a
  vault's code is not checked in the browser: that needs a signature check,
  which `npm run verify:deployment` does. Events older than the RPC serves are
  taken from the service's recording and the ledger's verdict is then
  `PARTIAL`; without the service there is nothing to take them from. Horizon
  still has the transactions then, with their amounts, and the page shows
  them; it does not have the vault's own events, so what it confirms raises no
  verdict, and what it contradicts is a mismatch, a transaction it does not
  have in a history that covers that ledger included.
- The recovery lab shows how the sender and the shop behave around an outage,
  not what the contract does: its vault is a fixture that follows the
  contract's rules, or one real payment read from a recording, and its times
  are a clock moved by hand. It holds the recorded scenarios and as many
  repeats as were recorded; it is not a place to try arbitrary faults.
- Around the recorded testnet payment, only the payment, its settlement and
  its paid event happened on testnet. The outage, the retries, the restarts
  and the repeats were made on one machine, with a new shop: no outage of the
  real shop is in it, and no recording yet joins a payment, an outage and a
  shop's record from one run on testnet. `npm run demo:outage` plays all three
  in one run, and leaves no record of it but the transactions. In the replay,
  the vault's word that the invoice is paid is its recorded events up to the
  recording's last ledger, not a fresh read. The recording names its
  transactions, which anyone can check in an explorer; it cannot show an event
  that was left out of it. It is a copy, checked for consistency when a replay
  is made and never against the network: before replaying another one, make it
  from the RPC with `npm run record`, or hold it against the RPC, and note
  when.
- The replays (the recovery lab and the guide's playground) send no request.
  The live site is served through Cloudflare, which adds scripts of its own to
  the pages: one that examines the browser, and at times an analytics beacon.
  They come from the host, not from this code, and a copy you build yourself
  has neither.

## What is deployed

- Of the vaults in the manifest, only the demo shop's runs an attested build:
  release `v0.1.0` (`3604827f…`), which
  `npm run verify:deployment -- --strict` traces from the ledger to the
  workflow run and its commit. The vaults that the dashboard and the demo make
  run it too and are not listed there, and neither is the one in
  [status.md](status.md#a-payment-that-had-to-wait).
  `deployments/testnet.json` says what the other four run: the vault the shop
  used before 21 Dec 2026 `2f528de7…`, and the three example vaults two older
  builds (`d4ae5d2e…`, from before the checkout key, and `9d785424…`). Those
  were built on a Windows machine, and nothing but our word ties them to a
  commit; the command reports their vaults as not covered. Orders the shop
  took before it moved are in its old state folder and are no longer served;
  what was paid for them is on the ledger.
- A build attestation is provenance, not a reproducible build: it says which
  workflow run made the bytes from which commit, on GitHub's word and
  Sigstore's log. Nobody else has rebuilt those bytes, and it says nothing
  about whether the source is right.
- `verify:deployment` reads a contract's code as it is at that moment, and
  only for the contracts the manifest lists. Its signature layer needs the
  GitHub CLI, installed and signed in. Without it the layer is BLOCKED, the
  command ends NOT VERIFIED, and with `--strict` it exits with an error.
  `npm run verify:evidence` needs no GitHub CLI: it checks the same layers of
  the shop's vault but for that signature.
