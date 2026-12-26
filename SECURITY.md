# Security

Waybill runs on **Stellar testnet only and has not been audited**. Do not
point it at the public network, and do not put a key into it that guards real
money.

## Reporting a problem

Please report a weakness in private: open the repository's
[Security tab](https://github.com/Adriankf59/waybill/security) and choose
**Report a vulnerability**. Only the maintainer sees such a report. Say which
part it is about, what somebody could do with it, and how you found it; a
transaction on testnet or a failing test helps. If the button is not there,
open an issue that says only that you have something to report, without the
details.

In scope: the contract, the SDK, the reconciler service, the demo shop, the
web app, and the live site at
[waybill.adrianfirmansyah.com](https://waybill.adrianfirmansyah.com). Please
try things on a copy of your own (`npm run dev`) rather than on the live site:
other people are using it. Fixes go to `main`; there is no older version that
is kept up.

## What each key can do

| Key | Where it is held | Can | Cannot |
|---|---|---|---|
| The vault owner's | The merchant's wallet | Open, cancel and refund invoices, send out money no invoice took, name the payout address, the reconciler and the checkout key | Change the fee, the fee account, the owner or the code |
| The checkout key | The shop's server | Open invoices | Cancel, refund, withdraw, or change where money goes |
| The reconciler's | The service, in its state file | Say which invoice a payment was for (`settle`) | Withdraw, refund, change an address, or pay anybody but the merchant's payout address and the capped fee |
| The webhook's secret | The service and the shop's server | Sign a "paid" notification that the shop believes | Move money |

What somebody could do with a stolen one:

- **The checkout key**: open invoices nobody asked for, which cost its account
  fees, and in a token of their own making. The owner names another key and
  cancels them. Cancel an invoice in a token you do not know, and do not
  refund it: cancelling calls no token.
- **The reconciler's key**: mark an order paid with another customer's
  payment, in every vault that names that key, or leave payments behind that
  are on their way. The money still goes to the merchants. Each owner ends it
  with `set_reconciler`.
- **The webhook's secret**: ship orders nobody paid for. The owner sets the
  webhook again in the dashboard, which makes a new secret.

The checkout key and the reconciler's are Stellar accounts too, with some XLM
for network fees. Whoever has the key has that XLM as well, so keep little in
them.

What is trusted besides: Stellar's RPC, for which transfers there were; and
for who built the contract, GitHub's runner and Sigstore's log
([deploy/RELEASE.md](deploy/RELEASE.md)). `npm run verify` holds what a
reconciler did against the ledger, for any vault and without a key. Past the
RPC's seven days it needs a recording, and its notes name what it could not
read or judge ([docs/limits.md](docs/limits.md#what-the-rpc-no-longer-serves)).
The service is not trusted for two things it says: its recording of older
payments fills no address into a refund, and the code hash it names is not what
the dashboard deploys a new vault with.

## What the vault refuses

A report of more money than the vault holds outside its invoices, one from a
position that was passed already, and one from a ledger that has not closed
yet, among others. The whole list, with the error for each, is in
[docs/contract.md](docs/contract.md#what-the-vault-refuses).

## What the service refuses

- **To sign for more than one call.** The vault, and the token an invoice is
  billed in, can be anybody's. What the reconciler signs allows the one call
  it makes, and nothing that call's contracts ask for in its name on the way.
  The dashboard and the pay page sign the same way: whatever asks for more is
  refused before a wallet is asked.
- **A vault it does not know.** It settles only for vaults that run the
  published build, on its own terms: itself as the reconciler, its fee and its
  fee account. One address can add ten a day, and one that nobody uses leaves
  the list after a day.
- **To pay any price.** One settlement may cost 50 XLM in network fees and one
  vault 200 in a day, or 1 and 5 for invoices in a token the service does not
  know, unless the operator sets other limits, and one that fails on the
  ledger is tried again after a longer wait each time.
- **To be kept waiting.** A webhook gets five seconds in all, whatever the
  shop's server answers or does not, and is sent beside the settlements, so it
  delays nobody's payment. A question to the RPC gets twenty.
- **Webhook addresses that are not public.** A webhook goes to an address a
  stranger typed, so the service takes only `https`, looks up what the name
  resolves to at the moment it connects, refuses this machine's, private and
  link-local addresses, and never follows a redirect. An IPv6 address counts
  as public only inside global unicast (`2000::/3`), less the blocks for
  documentation, 6to4 and protocol assignments. A form that carries an IPv4
  address inside is refused, never unwrapped
  ([docs/webhooks.md](docs/webhooks.md)).
- **A webhook set by anybody but the owner.** The request is a transaction the
  owner's key signs over the vault, the address and a one-time value that
  expires after five minutes. It cannot be submitted to the network. A key that
  the owner has since taken out of the account sets nothing, and a request that
  is sent twice counts once.
- **Too much at once.** Registering a vault and setting a webhook count
  against 20 requests a minute for each client, and a request's body ends at 4
  KB.
- **To say more than it should.** Errors from the network go to its log and
  not back to the caller.

The demo shop ships on a webhook alone: signed, at most five minutes old, and
naming its vault and the order's invoice, asset and amount. A buyer's browser
cannot mark an order paid. In a browser only the shop's own pages can place an
order, and no single visitor can use up what all of them share: 30 orders a
day and 8 outages an hour for one, and a last quarter of what there is for all
kept for visitors who have had none lately. What is left open is in
[docs/limits.md](docs/limits.md#the-service), for the service and for the shop.

## What is still open

- **The site's Content-Security-Policy is wide.** The one in
  [`deploy/nginx.conf`](deploy/nginx.conf) allows inline scripts, which hold
  each page's data, and connections to any `https` host. So it would not stop a
  script that somebody got into a page. A review of 24 December 2026 found no
  way to get one in.
- **A site that opened one of our pages can swap it later.** The pages where a
  wallet signs (pay page, demo shop, dashboard) let go of whoever opened them.
  The landing page, the order proofs, the recovery lab, the judge page and the
  guide do not, and `deploy/nginx.conf` sends no `Cross-Origin-Opener-Policy`,
  so the site that opened one can put a copy from another address in its place.
  Look at the address again before you believe a page that a link opened.
- **One account settles for every vault,** one transaction at a time. Whoever
  keeps many vaults of their own busy delays the payments to all others, by
  minutes and not for good ([docs/limits.md](docs/limits.md#the-service)).

## On your own machine

On a developer's machine `npm run dev` and the examples that listen answer
`127.0.0.1` only, unless `WAYBILL_HOST` names another address. Set and empty is
the same as not set, there and for the service and the shop. On 24 December 2026
`npm audit` found nothing in what `npm install` brings
([docs/running.md](docs/running.md#what-npm-install-prints)).

## Secrets

None is in this repository. The service and the shop make their testnet keys
on first run and keep them in `.waybill/`, or in the folder
`WAYBILL_STATE_DIR` and `WAYBILL_SHOP_STATE_DIR` name, in files only their
user can read; `.waybill/` and `.env` files are ignored by git. The demo
wallet's key is made in the visitor's browser, holds test money, and is kept
in that browser only. It signs for testnet and for no other network.

What else there is to know before relying on any of it is in
[docs/limits.md](docs/limits.md).
