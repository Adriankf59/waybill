# Known limits

Part of [Waybill](../README.md).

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
- Anyone can send a vault any number of transfers, of any token. A pass over
  that vault then has more to read, so its own payments are seen that much
  later; it keeps one of the service's four workers busy meanwhile, and the
  other vaults are passed over by the rest. With over 1,000 transfers to
  numbers the vault has not given out, each pass reads them all again.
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
  when it holds that account's key. Invoices made in code are not checked:
  see the payments that wait, above.
- The pay page's swap from XLM to test USDC uses the testnet DEX and is
  offered on testnet only.
- Descriptions are kept in the browser that created the invoice and in its
  pay link. On another device the dashboard shows the invoice without one.
- The reconciler service only watches vaults that were registered with it,
  which the dashboard does when it deploys or opens one.
- A vault's code cannot be upgraded. The first two vaults in
  [status.md](status.md#on-testnet) were deployed before the invoicer role
  existed and do not have it; new vaults do. Vaults deployed before 16 Dec 2026
  also accept a cursor ahead of the ledger: there, a faulty reconciler could
  stop all later settlements with one report.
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
