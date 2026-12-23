# Waybill

[![CI](https://github.com/Adriankf59/waybill/actions/workflows/ci.yml/badge.svg)](https://github.com/Adriankf59/waybill/actions/workflows/ci.yml)

**Stablecoin checkout on Stellar where a paid order ships, even if the shop's
server was down when the money arrived.**

A buyer pays, the transfer lands, and the shop never hears of it: its server
was down, or its answer was lost. The money is there and the order is not.

With Waybill the merchant owns one contract, and every order gets its own
deposit address in it. When an order is covered, the contract pays the merchant
out in the same call, and Waybill tells the shop's server with a signed
webhook. If the server does not take it, Waybill reads the paid event from the
ledger again and keeps trying until it does. The money never passes through
that server, and there is no queue to lose.

Live on Stellar testnet: **[waybill.adrianfirmansyah.com](https://waybill.adrianfirmansyah.com)**
· [for judges](https://waybill.adrianfirmansyah.com/judge/)
· [integration guide](https://waybill.adrianfirmansyah.com/docs/).
Built for Stellar Hacks: Full Orbit.

## Try it: take the shop offline, then pay

About two minutes on testnet. Nothing to install, and no funds of yours.

1. Open the **[demo shop](https://waybill.adrianfirmansyah.com/shop/?currency=XLM)**
   and buy the icon set for 10 test XLM.
2. On the order's page press **Take the shop offline**.
3. Press **Pay with wallet**, pick **Testnet demo wallet** (the first in the
   list, a throwaway key in your browser), then **Pay** and **Approve**.
4. The page now says *Paid on Stellar. The shop does not know.* The contract
   has paid the merchant, the shop's server answers every webhook about the
   order with 503, and the file is locked.
5. Press **Bring the shop back**. The next try is taken and the file is
   released: one payment, one right to the file.

![An order on the live demo shop, paid and paid out on testnet. The shop's server has turned the webhook away twice with HTTP 503, the next try is due in 8 seconds, and a button brings the shop back.](docs/images/shop-offline.jpg)

*The live shop on 23 December 2026: [paid](https://stellar.expert/explorer/testnet/tx/44bb10d5f27237fe421c6cdc76f51506680d3a4ee52652609184e2b7fef8205a)
and [paid out](https://stellar.expert/explorer/testnet/tx/36b668deaf872d857bd1e1dcb6561a4039a0bd8081952f4b6c169fe5ee649ac3)
on the ledger, turned away twice, and taken 34 seconds after the payment. The
ledger does not show the refusals, so try it yourself.*

With no time for a payment, and no wallet at all:

- **[Recovery lab](https://waybill.adrianfirmansyah.com/recovery/)**: the same
  story in two presses, from a recording (*Recorded testnet payment · Simulated
  merchant outage*). The file goes from Locked (402) to Released (200), the
  same notification arrives three more times, and there is still one right to
  the file.
- **[Order proof](https://waybill.adrianfirmansyah.com/proof/?id=occ6d7d8d9a61b9d7333b169c)**:
  a shipped order of the demo shop, read again from testnet as the page opens
  and held against the shop's own record of it.
- **[/judge/](https://waybill.adrianfirmansyah.com/judge/)**: all of it on one
  screen, with the CI runs, what is deployed, and the limits.

## How it works

```mermaid
sequenceDiagram
    participant P as Payer
    participant S as Shop's server
    participant V as Vault, the merchant's contract
    participant W as Waybill's service
    S->>V: issue_invoice, with a key that can do only that
    V-->>S: invoice 3, with a W address of its own
    P->>V: plain token transfer to that address
    W->>V: settle, this transfer is for invoice 3
    Note over V: covered, so the merchant is paid out in this call
    W->>S: invoice.paid, signed
    S--xW: 503, the server is down
    Note over V,W: nothing was queued:<br/>the paid event is read<br/>from the ledger again
    W->>S: the same invoice.paid
    S-->>W: 204, on disk, and the order ships once
```

- **One contract per merchant, one address per order.** An invoice's number is
  the mux id of a muxed contract address (`W…`, CAP-84) that points at the
  vault: one balance, and as many deposit addresses as there are invoices, with
  no account or contract to create for any of them. The payer sends an ordinary
  transfer and never calls the vault.
- **The ledger is the queue.** What a shop has yet to be told is read from the
  vault's own events, after the last one the shop acknowledged, so a restart
  of the shop or of Waybill loses nothing. Delivery is at least once, and a
  shop has to make a repeat harmless; the demo shop does it with one field per
  order.
- **Waybill holds no funds.** Its service can call `settle` and nothing else:
  it cannot withdraw, refund or change an address, a report has to fit funds
  the vault really holds, and no transfer can be reported twice. What is left
  to trust is that it credits a payment to the right invoice of the same
  merchant, and `npm run verify` replays the ledger to check that, for any
  vault, without a key.

## What a merchant gets

For shops that take stablecoins, and the developers who build them: bill every
order from your own server and be told when to ship, without running a custodial
payment processor. Freelancers and small businesses get the same from the
dashboard, with no code: an invoice, a pay link, a receipt.

- **Paid out by itself**, to the merchant's own address, in the call that marks
  the invoice paid. Nobody withdraws.
- **A checkout key that cannot move money.** The shop's server opens invoices
  with a key that can do that and nothing else.
- **Signed webhooks**, checked with a secret, delivered again until taken.
- **The cases around a payment**: part payments, refunds, cancelling, and
  payments that match no invoice, which the dashboard lists with the reason
  and sends back.
- **Books anyone can check**, in the terminal or the dashboard, also after the
  RPC has dropped the events.

## What is real, and what is simulated

| | Real | Simulated |
|---|---|---|
| Demo shop and its outage switch | Payment, payout, webhooks and the 503s, on testnet | Nothing. It is the server refusing one order's webhooks, three at most, and not a machine that is off |
| Recovery lab | The payment, from a recording of testnet | The shop, the outage, the restarts and the clock, on one machine |
| Order proof | The ledger, read as the page opens; the shop's record is a dated copy | Nothing |
| Integration playground | The code on both sides | The ledger |

The demo shop's vault,
[`CAI7…FNM5`](https://stellar.expert/explorer/testnet/contract/CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5),
runs release `v0.1.0`, which GitHub Actions built and attested. `npm run
verify:deployment -- --strict` walks from the code on the ledger back to the
signed build and its commit, and ends with `VERIFIED on testnet`.

## How to run

Needs Node 22.12 or newer. No environment variables, no keys and no wallet.

```sh
npm install
npm run demo    # the demo: the whole flow on testnet, about two minutes
```

It creates throwaway accounts, deploys a vault, opens three invoices, pays two
of them with plain transfers, settles those, shows the vault refusing three
forged reports, and audits the result. Every transaction is printed with an
explorer link.

```sh
npm run dev                     # dashboard, pay page, demo shop and service on this machine
npm run demo:recovery:testnet   # the outage, replayed around a recorded testnet payment; no network
npm test                        # 448 tests, no network
```

The contract is Rust: `cargo test` (35 tests) and `stellar contract build`.
More, from settings to a server of your own, is in
[docs/running.md](docs/running.md).

## Integrate it

Every sample in the [guide](https://waybill.adrianfirmansyah.com/docs/) is a
file in [`examples/`](examples/) that runs as it is:

- [`checkout-server.ts`](examples/checkout-server.ts) opens an invoice per
  order with the checkout key;
- [`webhook-receiver.ts`](examples/webhook-receiver.ts) checks a webhook and
  takes it;
- [`integration/`](examples/integration/) is the whole way in seven small
  files, from an invoice to a fulfilled order. `npm run demo:integration` runs
  them on your machine, with no wallet and no network.

## Known limits

- Testnet only, and not audited. There is no widget and no npm package yet.
- Paid so far with the built-in demo wallet. Other wallets go through Stellar
  Wallets Kit and are not tested yet, and many exchanges cannot send to a `W`
  address.
- A vault's payments are settled, and its events delivered, in order. One the
  token cannot pay out (no trustline, say) or a shop keeps refusing holds back
  the ones after it.
- The RPC serves about seven days of events. What is older rests on a
  recording, and whatever rests on one says so.
- A payment made just before an invoice expires and reported after it is not
  counted; the owner sends it back from the dashboard.
- A vault's code cannot be upgraded, and its owner cannot be changed.

The full list, with the reasons, is in [docs/limits.md](docs/limits.md).

## Read more

| Page | What is in it |
|---|---|
| [The demo shop](docs/shop.md) | Both sides of an order, the outage switch, and why a repeat cannot ship twice |
| [Webhooks](docs/webhooks.md) | The event, its signature, the retries, and what is written down instead of skipped |
| [The contract](docs/contract.md) | Its functions, the checkout key, and what the reconciler can and cannot do |
| [Integrating](docs/integrate.md) | The samples, and the seven steps of the playground |
| [Checking it yourself](docs/verify.md) | Auditing any vault, recordings of old events, and which build each vault runs |
| [Order proofs](docs/proofs.md) | What a published proof shows, and how one is made |
| [Replaying an outage](docs/recovery-lab.md) | The recorded outage, in the terminal and in the lab |
| [The judge page](docs/judge-page.md) | Where every statement on it comes from |
| [Running it](docs/running.md) | The web app, the tests, the contract, storage rent, a server |
| [Status](docs/status.md) | What works, part by part, with the transactions on testnet |
| [`deploy/`](deploy/README.md) | A server, [releases](deploy/RELEASE.md), [publishing a proof](deploy/PROOF.md) |

## Layout

```
contracts/invoice_vault/   the contract (Rust, Soroban SDK 30)
packages/sdk/              W addresses, vault client, event reader
packages/reconciler/       reconcile, verify, their CLI, and the service
packages/shop/             the demo shop's server, and the recovery lab's runner
packages/release/          the check of what is deployed
deployments/               which contracts on which network run which build
web/                       landing page, pay page, dashboard, shop, guide (Next.js, static export)
history/                   recordings of the example vaults' events, by vault id
examples/                  the samples the integration guide shows
scripts/                   demo, dev, storage rent, recordings, proofs
deploy/                    nginx and systemd set-up for a server
docs/                      everything this page leaves out
```

## License

[MIT](LICENSE)
