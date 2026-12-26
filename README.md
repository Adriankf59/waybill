# Waybill

[![CI](https://github.com/Adriankf59/waybill/actions/workflows/ci.yml/badge.svg)](https://github.com/Adriankf59/waybill/actions/workflows/ci.yml)
[![Testnet demo](https://github.com/Adriankf59/waybill/actions/workflows/testnet-demo.yml/badge.svg)](https://github.com/Adriankf59/waybill/actions/workflows/testnet-demo.yml)

**Stablecoin checkout on Stellar where a paid order ships, even if the shop's server was
down when the money arrived.**

For shops that take stablecoins, and the developers who build them. Live on Stellar
testnet: **[waybill.adrianfirmansyah.com](https://waybill.adrianfirmansyah.com)** · [for judges](https://waybill.adrianfirmansyah.com/judge/) · [integration guide](https://waybill.adrianfirmansyah.com/docs/). Built
for Stellar Hacks: Full Orbit.

## Try it: one press, about a minute

Open the **[demo shop](https://waybill.adrianfirmansyah.com/shop/?currency=XLM&run=outage)** and press **Run the outage for me**. Nothing to install, and no
funds of yours. The page orders a file, takes the shop's server offline for that order,
pays 10 test XLM from a throwaway wallet, shows the shop refusing the webhook twice,
brings the shop back, and the file is released, once. The same by hand:

1. Buy the icon set in the [demo shop](https://waybill.adrianfirmansyah.com/shop/?currency=XLM), and on the order's page press **Take the shop
   offline**.
2. Press **Pay with wallet**, pick **Testnet demo wallet**, then **Pay** and **Approve**.
3. The page says *Paid on Stellar. The shop does not know.* The contract has paid the
   merchant, the shop answers that order's webhooks with 503, and the file is locked.
4. Press **Bring the shop back**.
5. The next try is taken, and the file is released: one payment, one right to the file.

![An order on the live demo shop, paid and paid out on testnet. The shop's server has turned the webhook away twice with HTTP 503, the next try is due in 8 seconds, and a button brings the shop back.](docs/images/shop-offline.jpg)

*A real order on the live shop, 23 December 2026. The ledger shows it paid and paid out.
By the shop's own log its webhook was turned away twice, and taken 34 seconds after the
payment. No ledger shows a refusal, so cause one yourself.*

Without a payment, the **[recovery lab](https://waybill.adrianfirmansyah.com/recovery/)** steps through an outage (*Recorded testnet
payment · Simulated merchant outage*), and an **[order proof](https://waybill.adrianfirmansyah.com/proof/?id=occ6d7d8d9a61b9d7333b169c)** holds the shop's record of a
shipped order against the ledger as you open it: its events come from testnet's RPC for
about seven days, then from the service's recording, with Horizon as a second source.

## On testnet

| What | Where |
|---|---|
| The demo shop's vault | [`CAI7…FNM5`](https://stellar.expert/explorer/testnet/contract/CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5), running [release v0.1.0](https://github.com/Adriankf59/waybill/releases/tag/v0.1.0), which GitHub Actions built and attested |
| The order in the picture | [paid 10 XLM](https://stellar.expert/explorer/testnet/tx/44bb10d5f27237fe421c6cdc76f51506680d3a4ee52652609184e2b7fef8205a), [paid out 9.95 XLM](https://stellar.expert/explorer/testnet/tx/36b668deaf872d857bd1e1dcb6561a4039a0bd8081952f4b6c169fe5ee649ac3) |
| The order in the proof | [opened](https://stellar.expert/explorer/testnet/tx/68828bc4ffa3c2a0a0e662b0b212316a67c0231ab725ff8b2ac76662a946f6b4), [paid 2 USDC](https://stellar.expert/explorer/testnet/tx/7be4cff2630aea450ec0462f8aba945956b294990e93da013bf11687c45edf61), [settled](https://stellar.expert/explorer/testnet/tx/2142fdc2c621fb007a1c1c1a03d3e9c84a9545885df2f0c2b96c44a756c294ee) |

`npm run verify:evidence` looks every one of them up again on public sources, with no key,
and prints what each did, for you to hold against these words ([more transactions](docs/status.md)).

## The organisers' four questions

| Question | Answer | Where to check |
|---|---|---|
| Working product | The demo pays for an order on testnet while the shop's server is closed, ships it once, and ends with a count of checks | `npm run demo` |
| Innovation | A shop that was down reads its paid orders back from the ledger itself, with no Waybill server, under the same event id the webhook carries | `npm run recover -- --vault …` ([in full below](#how-to-run)) |
| Market fit | Shops that take stablecoins and the developers who build them. Testnet only, no outside users yet | [Integration guide](https://waybill.adrianfirmansyah.com/docs/) |
| Code quality | 834 Node and 35 contract tests, which [CI](https://github.com/Adriankf59/waybill/actions/workflows/ci.yml) runs on every push to `main`, and what this page cites on testnet can be looked up | `npm run verify:evidence` |

## What is new here

Not new on Stellar: an address per order, which rests on muxed contract addresses
([CAP-84](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md), here since [Protocol 30](https://developers.stellar.org/docs/networks/software-versions) in November 2026), and webhooks from ledger
events with retries. Waybill's part, as far as we found:

- A shop that was down reads its paid orders back from the ledger itself, with no Waybill
  server, under the same event id the webhook carries (`paidSince`, `npm run recover`).
- The payout happens in the call that marks the invoice paid.
- The shop's checkout key cannot move money.

Elsewhere a sender gives up: Stripe retries [for up to three days](https://docs.stripe.com/webhooks#automatic-retries), and in WooCommerce
11.4 ["the seventh consecutive failed delivery disables the webhook"](https://woocommerce.com/document/webhooks/#automatic-disabling) unless a shop
changes that. And paid is not yet delivered: a buyer of paid API calls on another network,
who publishes tools against it, [counted 25,011 of them](https://github.com/x402-foundation/x402/issues/4367), and 1,080 were settled on the ledger
without a usable answer.

## How it works

A buyer pays, the transfer lands, and the shop never hears of it: its server was down, or
its answer was lost. The money is there and the order is not.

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
    S--xW: no answer, the server is down
    Note over V,W: nothing was queued:<br/>the paid event is read<br/>from the ledger again
    W->>S: the same invoice.paid
    S-->>W: 204, on disk, and the order ships once
```

- **One contract per merchant, one address per order.** An invoice's number is the mux id
  of a `W…` address that points at the vault: one balance, and as many deposit addresses
  as invoices. The payer never calls the vault.
- **The ledger is the queue.** The paid event is read from the vault's own events again
  until the shop takes it: there is no queue to lose, and no last try. It can arrive more
  than once, so a shop makes a repeat harmless, as the demo shop does with one field.
- **Waybill holds no funds.** Its service can call `settle` and nothing else. What it
  reports has to fit money the vault holds outside invoices, and its reports only move
  forward. What is left to trust is that it credits each payment to the right invoice, and
  in time; `npm run verify` checks that against the ledger, for any vault, without a key.

A merchant is paid out without withdrawing anything, gets signed webhooks, can sort out
part payments, refunds and stray payments, and has books that anyone can check. Without
code there is a dashboard: an invoice, a pay link, a receipt ([more](docs/integrate.md#what-a-merchant-gets)).

## What is real, and what is simulated

| | Real | Simulated |
|---|---|---|
| `npm run demo` | Payment and payout on testnet. The outage: the shop's server is closed, and a connection to it is refused | Three forged reports, which testnet's RPC runs on the vault's code and nobody sends. The shop and Waybill's service run inside the demo's own process, and starting one again is a new server or a new service on the old files, not a new process |
| The demo shop's outage switch | Payment and payout on testnet; the webhooks and the 503s, between two servers | Nothing. The shop's server goes on and refuses one order's webhooks; it is not a machine that is off |
| Recovery lab | The payment, from a recording of testnet | The shop, the outage, the restarts and the clock, on one machine |
| Order proof | The ledger, held against the shop's record as the page opens: from testnet's RPC for about seven days, then from the service's recording of the same events, with Horizon as a second source. The shop's record is a dated copy | Nothing |
| Integration playground | The code on both sides | The ledger |

## How to run

Needs Node 22.12 or newer. No environment variables, no keys and no wallet.

```sh
npm install
npm run demo    # on testnet, about three minutes
```

Two acts. The vault by itself: three invoices, two of them paid with plain transfers,
settled and paid out, three forged reports refused when simulated, and the books audited.
Then a shop on top of it: an order is paid while the shop's server is closed, so that
nothing listens on its port. Waybill's service tries twice and finds nobody. Both are
started again, with nothing of the payment on either's disk, and the new service reads it
from the ledger: its first try is taken, and the file is released once. Each transaction
comes with an explorer link, and the scoreboard ends with
`16 of 16 checks held, on Stellar testnet`.

| Also | What it does | Network |
|---|---|---|
| `npm run demo:outage` | The second act alone, in about a minute and a half | Testnet |
| `npm run demo:recovery:testnet` | An outage simulated around a recorded testnet payment, in seconds | None |
| `npm run demo:integration` | A shop's seven files, from an invoice to a shipped order, on a simulated vault | None |
| `npm test` | 834 tests | None |
| `npm run verify:evidence` | Looks up what this page cites: that the ids exist, the transactions succeeded and the contracts run a known build. Prints what each transaction did, and ends with `Result: CONFIRMED` | Reads only |
| `npm run recover -- --vault CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5` | The live shop's paid orders, with no Waybill server: testnet's RPC for the last seven days, this repository's recording before that | Reads only |
| `npm run verify:deployment -- --strict` | Walks from the live contract back to its signed build: `VERIFIED on testnet`. Needs the [GitHub CLI](https://cli.github.com), signed in; without it the signature is reported as not checked and the result is `NOT VERIFIED` | Reads only |
| `npm run dev` | The web app, the service and the demo shop on this machine | Testnet |

`npm install` ends with `found 0 vulnerabilities`, thanks to [ten overrides](docs/running.md#what-npm-install-prints). The contract is
Rust: `cargo test` and `stellar contract build`. More, from settings to a server of your
own, is in [docs/running.md](docs/running.md).

## What the vault refuses

The contract checks what the service reports. The demo forges three reports and has
testnet's RPC run them on the vault's code. None is sent:

| Reported | Refused with |
|---|---|
| 5 XLM for an invoice, when only 2 XLM in the vault are unaccounted for | `ExceedsUnallocated` (#8) |
| The last settled payment once more, for another invoice | `StaleCursor` (#7) |
| A payment from a ledger far in the future | `FutureCursor` (#12) |

All twelve errors are in [docs/contract.md](docs/contract.md#what-the-vault-refuses).

## Integrate it

The three calls of a shop's server:

```ts
// Open an invoice. This key opens invoices and can do nothing else
const { invoiceId } = await vault.issueInvoice(checkoutKey, { asset: USDC, amount: 25_0000000n, metaHash });
const payTo = depositAddress(vault.id, invoiceId); // this order's own W… address

// Check a webhook: all of it in one `try`, with a 503 in its `catch`. It comes again until it is answered 2xx
const event = verifyWebhook(request.headers["waybill-signature"], body, secret);
if (event === null) return response.writeHead(401).end();
await onPaid(event); // on disk before the answer; a repeat has the same event.id
response.writeHead(204).end();

// Catch up from the ledger after an outage. No key and no server of Waybill's, only an RPC you trust
const { events, checkpoint, gap } = await paidSince(new Chain(), VAULT, lastCheckpoint);
for (const event of events) await onPaid(event); // the function your webhook calls
if (gap !== null) console.warn("Ledgers nobody could show:", gap); // older than the RPC's seven days
await store(checkpoint);
```

Files that run as they are: [`checkout-server.ts`](examples/checkout-server.ts), [`webhook-receiver.ts`](examples/webhook-receiver.ts),
[`recover-from-ledger.ts`](examples/recover-from-ledger.ts), and the whole way in seven steps in [`examples/integration/`](examples/integration/).
The SDK is not on npm yet; `npm run sdk:pack` makes [a package that installs](packages/sdk/README.md).

## Known limits

- Testnet only, and not audited.
- Only the built-in demo wallet and this project's scripts have paid so far. Other wallets
  are not tested, and many exchanges cannot send to a `W` address.
- A vault's payments are settled, and its events delivered, in order. One the token cannot
  pay out, or a shop keeps refusing, holds back the ones after it.
- The RPC serves about seven days of events. What is older rests on a recording, and says
  so; Horizon keeps the transactions, not the events.
- A payment made in time but reported after the expiry is not counted, nor is a part under a
  tenth of the invoice that does not cover the rest; the owner sends it back from the dashboard.

**When not to use it:** for real money; for buyers who pay straight from an exchange;
where a buyer must be able to reverse a payment; or for a few sales a week that you match
by eye, where a plain transfer to your wallet is enough. More in [docs/limits.md](docs/limits.md); what
each key can do is in [SECURITY.md](SECURITY.md).

## Read more

- **Use it:** [the demo shop](docs/shop.md), [webhooks](docs/webhooks.md), [integrating](docs/integrate.md), [the contract](docs/contract.md)
- **Check it:** [checking it yourself](docs/verify.md), [order proofs](docs/proofs.md), [replaying an outage](docs/recovery-lab.md),
  [the judge page](docs/judge-page.md), [status, with every transaction](docs/status.md)
- **Run and change it:** [running it](docs/running.md), [a server](deploy/README.md), [releases](deploy/RELEASE.md), [publishing a proof](deploy/PROOF.md),
  [contributing](CONTRIBUTING.md), [changelog](CHANGELOG.md)

## Layout

`contracts/` is the contract (Rust); `packages/` the SDK, the service, the demo shop and the
checks of what is deployed; `web/` the site; `examples/` the guide's samples; `scripts/` the
demos; `history/` recordings of vaults. File by file: [CONTRIBUTING.md](CONTRIBUTING.md#where-things-are).

## License

[MIT](LICENSE)
