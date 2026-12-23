# Running it

Part of [Waybill](../README.md).

## The web app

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

To build the site as static files (`web/out/`, served by any static host):

```sh
npm run build
```

Set `NEXT_PUBLIC_WAYBILL_API` to the reconciler service's address when
building for a host that does not also serve the service at `/api`.

A vault that already has paid invoices, to look at without a wallet:
http://localhost:5173/dashboard/?vault=CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF

## The demo: one command, Node only

The same flow without a browser. No keys, no accounts, no setup.

```sh
npm run demo
```

It takes about two minutes and runs everything on Stellar testnet: it creates
throwaway accounts, deploys a new vault, opens three invoices, pays two of them
with plain transfers to their `W` addresses, lets the reconciler settle those,
shows the vault refusing three forged reports, and audits the result. Every
transaction hash is printed with an explorer link.

If the contract has been built locally the demo uploads that build and pays
for its storage from faucet accounts of its own. When there is no build, or
storing it costs more than the faucet gives an account, it deploys from the
copy of the code already on testnet and says so.

## Tests

```sh
npm test       # reconciler, SDK, shop, release and web logic, 448 tests, no network
npm run demo:recovery   # a receiver outage replayed locally; no network either
npm run trace:recovery  # the recording the recovery lab replays, made again
npm run demo:recovery:testnet   # the same, around a recorded testnet payment; no network
npm run trace:recovery:testnet  # that replay's recording, made again
npm run demo:integration   # the integration example, simulated locally; no network
npm run trace:integration  # the recording the guide's playground replays, made again
npm run typecheck
cargo test     # contract, 35 tests, no network
```

[CI](../.github/workflows/ci.yml) runs `npm test`, `npm run typecheck` and
`cargo test` on every push to `main` and every pull request, together with
`cargo fmt`, `cargo clippy`, the build of the static site and the build of the
contract; the demo and trace commands are for running by hand. It reports the
hash of the contract it built and keeps the file as an artifact of the run. It
can publish nothing; a release is made by [another
workflow](../.github/workflows/release.yml), from a version tag only.

## Building the contract

Needs Rust 1.84 or newer with the `wasm32v1-none` target, and Stellar CLI 30.

```sh
rustup target add wasm32v1-none
stellar contract build
```

## Storage rent on testnet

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

## The web app's stack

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
them. [`deploy/nginx.conf`](../deploy/nginx.conf) has the set the site was
checked with: a `Content-Security-Policy` (inline scripts and styles allowed,
because Next.js puts each page's data inline; `frame-ancestors 'none'`),
`Strict-Transport-Security`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin` and
`Permissions-Policy: camera=(), microphone=(), geolocation=()`.

## How the web app stays honest

- There is no login and no server-side account. The dashboard reads any vault;
  writing needs the wallet that owns it.
- An invoice's description and the merchant's name stay off-chain. The vault
  stores their hash. A pay link carries the text, and the pay page shows it
  only if it hashes to what the vault stores.
- The page never decides that an invoice is paid. It shows what the vault says.

## On a server

[`deploy/README.md`](../deploy/README.md) sets up a Linux VPS: nginx with TLS
serving `web/out` and passing `/api/` to the service, the service under
systemd as its own user with its state in `/var/lib/waybill`, and a firewall.
The service listens on `127.0.0.1` unless `WAYBILL_HOST` says otherwise, and
limits each client to 20 writes a minute (`WAYBILL_TRUST_PROXY=1` counts
clients by the proxy's `X-Real-IP`). Never run `npm run dev` on a server.
