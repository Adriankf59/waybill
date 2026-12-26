# Running it

Part of [Waybill](../README.md).

Needs Node 22.12 or newer, as the Stellar SDK does. No environment variable,
no key and no wallet: every setting this page names is optional.

## The demo: one command, Node only

On Stellar testnet and from nothing, without a browser. No keys, no accounts,
no setup.

```sh
npm install
npm run demo          # both acts, about three minutes
npm run demo:outage   # the second act alone, about a minute and a half
```

**The first act is the vault by itself.** It creates throwaway accounts,
deploys a new vault, opens three invoices, pays two of them with plain
transfers to their `W` addresses, lets the reconciler settle those, shows the
vault's code refusing three forged reports when testnet's RPC simulates them
(none of them is sent), and audits the result.

**The second act puts a shop on top of it**, and pays an order while the
shop's server is closed. In the same process it starts Waybill's service and
the demo shop's server, each on a free port that only this machine can reach,
with a new vault, a checkout key and a signed webhook. Then:

1. A buyer orders a file over plain HTTP. Asked for the file, the shop answers
   402. A second order, which nobody will pay, is the control.
2. The shop's server is closed: nothing listens on its port, and a connection
   to it is refused. The buyer pays with an ordinary token transfer. The vault
   settles it and pays the merchant out in the same call.
3. Waybill's service tries twice to tell the shop, and nobody answers. The
   demo reads that from the service: how many tries in a row have failed, when
   the next is due, and the reason in its log (`connect ECONNREFUSED`).
4. The service is ended too. Its state folder holds its key, the vault it
   watches, and for the shop an address, a secret and a checkpoint from before
   the payment: no queue, and nothing of the payment. If the service has made
   its copy of the vault's events by then (`history/`, for audits), the demo
   deletes it, so that only the ledger knows of the payment. Any other file or
   key there fails the row.
5. The shop's server is started again, on the same port and its old files. It
   has the order as pending, its file locked (402), and has heard of no
   payment.
6. A new service is started on that state folder. It counts no failed tries,
   reads the paid event from the ledger, and its first try is answered 204.
   The file is released (200).
7. The demo sends the same signed notification three more times: still one
   right to the file. The second order is still locked. The vault's books are
   audited from the ledger.

Every transaction is printed with an explorer link. The demo ends with a
scoreboard, a row for each promise, and then says how many of them held. This
is the end of a run of 24 December 2026, whose transactions are in
[status.md](status.md#a-paid-order-through-an-outage-from-the-demo):

```
Scoreboard
The vault by itself
  ok  two invoices, paid by plain transfers   35 XLM in, 34.825 to the merchant, 0.175 fee
  ok  a third pass over the ledger            3 settled by the first two, 0 by the third
  ok  three forged reports                    refused in simulation, none sent: ExceedsUnallocated, StaleCursor, FutureCursor
  ok  the vault's books, from the ledger      4 transfers in, 3 settlements, no mismatch
A paid order while the shop's server is down
  ok  an order with an address of its own     invoice 1 asks 10 XLM, file locked (402)
  ok  paid while the shop's server is down    10 XLM credited to invoice 1. A connection to the shop, before and after: refused, refused
  ok  merchant paid out in the settling call  9.95 XLM, and 0.05 XLM fee
  ok  first try to tell the shop              no answer (connect ECONNREFUSED 127.0.0.1:18457)
  ok  second try                              no answer, 2 in a row have failed. A connection to the shop: refused
  ok  nothing queued by the service           on its disk: an address, a secret, a checkpoint from before the payment
  ok  the shop's server, started again        order pending, file locked (402), 0 arrivals
  ok  a new service, its first try            answered 204, 22 s after the payment
  ok  the file                                released (200), 1 right to it
  ok  3 repeats, sent by the demo             204, 204, 204: 4 arrivals in all, 1 right to the file
  ok  an order that nobody paid               file locked (402), 0 arrivals
  ok  the vault's books, from the ledger      1 payment in, 1 settlement, no mismatch

16 of 16 checks held, on Stellar testnet, in 2 min 39 s.
```

`npm run demo:outage` has 12 of those 16. Either ends with exit code 1 when a
row did not hold, and says which. A request that testnet's faucet or RPC
leaves unanswered is sent again a few times; a step that still did not get
through says so, and the next run is likely to. When the service has put the
payment off, because of what a settlement costs or because it failed on the
ledger, the demo says that and gives the service's reason. When testnet cannot
be reached at all the demo says so at once, and names the commands that need no
network.

What it is not: a machine that is off. The shop's server is really closed, but
it and the service run inside the demo's own process, and the ones started
again are a new server and a new service on the old files, not new processes.
`packages/shop/test/restart.test.ts` is where every restart is a new process
([recovery-lab.md](recovery-lab.md)).

The demo reads no setting: it ignores every `WAYBILL_` variable, so that a
real service's key can never sign in it.

It lets its own service pay more than a real one: up to 1,000 XLM in network
fees for one settlement and 4,000 in a day, out of the faucet's money, where a
service stops at 50 and 200 unless told otherwise. Most settlements take less
than 0.1 XLM, but a new vault's first is the dearest kind: on 22 December 2026
testnet asked 47.7 for one. The first lines of the second act say so.

If the contract has been built locally the first act uploads that build and
pays for its storage from faucet accounts of its own. When there is no build,
or storing it costs more than the faucet gives an account, it deploys from the
copy of the code already on testnet and says so. The second act always uses
that copy, which is release `v0.1.0`.

## The web app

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

`npm run dev` also starts the reconciler service that settles the payments,
and the demo shop's server. On first run the service makes its own testnet
account and keeps the key in `.waybill/`, which is git-ignored. If ports 5173,
8787 or 8790 are taken, set `WAYBILL_WEB_PORT`, `WAYBILL_SERVICE_PORT` or
`WAYBILL_SHOP_PORT`. All three listen on this machine only. To open the site
from a phone, set `WAYBILL_HOST` to this machine's own address on the network
and open that address there; whoever else is on that network can use it then
too.

The service watches at most 200 vaults; `WAYBILL_MAX_VAULTS` changes that. It
takes on vaults that run the published build, or the local one it uploaded at
its start, on its own terms, ten a day from one address. One that nobody uses
for a day leaves the list, and so does one whose owner names another
reconciler. It pays at most 50 XLM in network fees for one settlement
(`WAYBILL_MAX_SETTLE_FEE`) and 200 for one vault in a day
(`WAYBILL_MAX_DAILY_FEES`). For invoices in a token it does not know, any but
XLM and USDC, it is 1 XLM and 5 (`WAYBILL_MAX_SETTLE_FEE_OTHER`,
`WAYBILL_MAX_DAILY_FEES_OTHER`), and never more than the first two unless they
are set. Its log names all four at the start, and a value that is not an amount
above zero stops it there.

To build the site as static files (`web/out/`, served by any static host):

```sh
npm run build
```

Set `NEXT_PUBLIC_WAYBILL_API` to the reconciler service's address when
building for a host that does not also serve the service at `/api`. The foot
of the judge page names the commit the build was made from: the one git gives,
or what `WAYBILL_COMMIT` says, for a build from a copy without git.

A vault that already has paid invoices, to look at without a wallet:
http://localhost:5173/dashboard/?vault=CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5

## The commands

| Command | What it does | Network |
|---|---|---|
| `npm run demo` | Both acts on testnet, above | Testnet, sends test transactions |
| `npm run demo:outage` | The second act alone | Testnet, sends test transactions |
| `npm run demo:recovery:testnet` | The outage, replayed around a recorded testnet payment | None |
| `npm run demo:recovery` | The same outage over a vault made of fixtures | None |
| `npm run demo:integration` | The seven files of the integration example, run against a simulated vault | None |
| `npm test` | The tests | None |
| `npm run verify:evidence` | Looks up what the README cites ([verify.md](verify.md#what-the-readme-cites)) | Testnet and GitHub, reads only |
| `npm run recover -- --vault <contract id>` | A vault's paid orders, with no Waybill server: the RPC for the last seven days, and `history/<contract id>.json` before that when there is one ([webhooks.md](webhooks.md#catching-up-from-the-ledger)) | Testnet, reads only |
| `npm run verify -- --vault <contract id>` | Audits any vault's books ([verify.md](verify.md)) | Testnet, reads only |
| `npm run record -- --vault <contract id>` | Keeps a vault's events past the RPC's seven days, in `history/` ([verify.md](verify.md#recordings-history-older-than-the-rpc-serves)) | Testnet, reads only |
| `npm run reconcile -- --vault <contract id>` | One pass of the service over a vault of your own, with its reconciler's key ([verify.md](verify.md#the-books-of-any-vault)) | Testnet, sends settlements |
| `npm run verify:deployment -- --strict` | Traces the deployed code to its signed build; needs the GitHub CLI, signed in ([verify.md](verify.md#what-is-deployed)) | Testnet and GitHub, reads only |
| `npm run rent -- --vault <contract id>` | How long a vault's storage is paid for, [below](#storage-rent-on-testnet) | Testnet, reads only without `--send` |
| `npm run dev` | The web app, the service and the demo shop on this machine | Testnet |

What is left in `package.json` starts one part alone (`service`, and `shop` in
[shop.md](shop.md#running-the-shop-without-the-web-app)), builds or packs
(`build` above, `sdk:pack` in [integrate.md](integrate.md)), publishes a proof
([proofs.md](proofs.md)), writes a release's manifest for the workflow, or
belongs to the [tests](#tests).

## What `npm install` prints

It ends with `found 0 vulnerabilities`, as it did on 24 December 2026. That is
the work of `overrides` in `package.json`. Without them npm counted 35
packages that day (15 high, 8 moderate, 12 low), because of ten advisories in
seven of them: `axios`, `elliptic`, `es-toolkit`, `semver`, `stream-json`,
`uuid` and `zod`. None of the seven is loaded by a command, a server or a page
of this repository, and the built site is the same with and without the
overrides, but for the build's random id.

Two of the ten lines lift `axios` and `semver` to versions npm has no advisory
for. The other eight put an empty package in place of what Stellar Wallets Kit
needs for WalletConnect, HOT Wallet, Ledger and Trezor, which this app does
not offer. Take a wallet's lines out before offering it: only WalletConnect's
would stop the build. With the other three the build passes and the wallet
list is wrong without an error, so `web/test/overrides.test.ts` holds the
wallets the app offers against the overrides.

## Tests

```sh
npm test       # reconciler, SDK, shop, release and web logic, 834 tests, no network
npm run demo:recovery   # a receiver outage replayed locally; no network either
npm run trace:recovery  # the recording the recovery lab replays, made again
npm run demo:recovery:testnet   # the same, around a recorded testnet payment; no network
npm run trace:recovery:testnet  # that replay's recording, made again
npm run demo:integration   # the integration example, simulated locally; no network
npm run trace:integration  # the recording the guide's playground replays, made again
npm run typecheck
cargo test     # contract, 35 tests, no network
```

[CI](../.github/workflows/ci.yml) runs `npm test`, `npm run typecheck`, the
two demos that need no network (`demo:recovery:testnet` and
`demo:integration`) and `cargo test` on every push to `main` and every pull
request, together with `cargo fmt`, `cargo clippy`, the build of the static
site and the build of the contract. It also packs the SDK, installs the
package in a folder outside the checkout and uses it there
(`npm run sdk:pack`, `npm run sdk:smoke`). The trace commands are for running
by hand. It reports the hash of the contract it built and keeps the file as an
artifact of the run. It can publish nothing; a release is made by
[another workflow](../.github/workflows/release.yml), from a version tag only.

A [third workflow](../.github/workflows/testnet-demo.yml) plays
`npm run demo:outage` on testnet every six hours, and then looks up what the
README cites (`npm run verify:evidence`): a cited id that is missing ends the
run red, and a page of the live site that turned the runner away is printed as
`NOT CHECKED`. It stands apart from CI because it depends on other people's
servers: a red run can also mean that testnet did not answer, and the run's
summary shows what each command printed.

## Building the contract

Needs Rust 1.84 or newer with the `wasm32v1-none` target, and Stellar CLI 30.

```sh
rustup target add wasm32v1-none
stellar contract build
```

## Storage rent on testnet

Stellar charges rent for what contracts store, and the price climbs steeply
once a network holds more than its target. Testnet's did on 22 December 2026:
opening one invoice went from 0.15 XLM to over 1,000, and two days later it
was 0.02. Two things keep Waybill working through that:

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

`--days` says how far ahead: 45 unless given and 180 at most, which the
command cuts to what the network takes, a ledger less. Vaults that run the same
code share that entry, so doing it for one does it for all of them.

An invoice is an entry of its own. The vault carries it on for 30 days each
time it writes to it, and one that was paid is not written to again. To look
after invoices as well, add `--invoice <number>`, as often as there are
numbers, or `--invoices all`.

## The web app's stack

The web app is Next.js 16 (App Router) with React 19, exported as static files
(`output: "export"`). No Next.js server runs in production, so the framework's
server-side parts (Server Actions, middleware, the image optimizer, rendering
on request) are not there to attack. What a page needs from Stellar testnet,
the reconciler service or the demo shop it asks from the browser; the landing
page needs nothing.

Versions are pinned exactly in `package.json` (`next` 16.5.2, `react` and
`react-dom` 19.3.1) and are raised by hand after reading the release notes and
advisories. [16.5.2](https://github.com/vercel/next.js/releases/tag/v16.5.2)
is the security release of 15 December 2026 and names eight advisories. Seven
are in parts a static export does not run: Server Actions, route handlers,
middleware, image optimization, `distDir` and the fetching of fonts at build
time. The eighth is in the browser's side of the router, which it does run: a
link to an address an attacker chose (CVE-2026-154810). This version has the
fix, and the app's own links all start with a fixed path of the site.

A static host cannot set response headers from the app, so the host sets them.
[`deploy/nginx.conf`](../deploy/nginx.conf) has the set the site was checked
with: a `Content-Security-Policy` (inline scripts and styles allowed, because
Next.js puts each page's data inline; `frame-ancestors 'none'`),
`Strict-Transport-Security`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin` and
`Permissions-Policy: camera=(), microphone=(), geolocation=()`. What that set
does not stop is in [SECURITY.md](../SECURITY.md#what-is-still-open).

## How the web app stays honest

- There is no login and no server-side account. The dashboard reads any vault;
  writing needs the wallet that owns it.
- An invoice's description and the merchant's name stay off-chain. The vault
  stores their hash. A pay link carries the text, and the pay page shows it
  only if it hashes to what the vault stores. Under the name the page says that
  it is the vault owner's word, which Waybill has not checked.
- The page never decides that an invoice is paid. It shows what the vault
  says.
- Before a wallet is asked for a payment the page looks at the ledger for what
  was sent already, and signs for no more than is left
  ([limits.md](limits.md#payments-and-tokens)).
- Of a payment that was signed and sent, and whose result it could not read,
  the page says just that. It does not say that nothing was sent.
- A vault that the dashboard deploys runs the released code
  (`PUBLISHED_WASM_HASH`), whatever the service names. Only under
  `npm run dev` does it run the contract built on this machine, when there is
  one.

## On a server

[`deploy/README.md`](../deploy/README.md) sets up a Linux VPS: nginx with TLS
serving `web/out` and passing `/api/` to the service, the service and the demo
shop under systemd, each as a user of its own that alone can read its state,
and a firewall. Both listen on `127.0.0.1` unless `WAYBILL_HOST` says
otherwise, and the service limits each client to 20 writes a minute
(`WAYBILL_TRUST_PROXY=1` counts clients by the proxy's `X-Real-IP`). Never run
`npm run dev` on a server.
