# Waybill, for agents

Stablecoin checkout on Stellar testnet: a paid order still ships when the
shop's server was down as the money arrived. A Soroban contract per merchant,
a TypeScript service that reports payments to it and tells the shop, an SDK, a
demo shop and a web app. For shops that take stablecoins, and the developers
who build them. [README.md](README.md) says more, and [`docs/`](docs) how each
part behaves.

## How to run

Node 22.12 or newer. No environment variables, no keys and no wallet.

```sh
npm install
npm run demo
```

Every command below ends with exit code 0 when what it checks holds, and with
another when it does not. (`verify:evidence` needs `-- --strict` to end with an
error also when a source did not answer.)

| Command | Takes | Look for, near the end | What it shows |
|---|---|---|---|
| `npm run demo` | 2 to 3 min, testnet | `16 of 16 checks held, on Stellar testnet` | The vault by itself: plain transfers credited to their invoices, the merchant paid out, three forged reports refused when simulated, the books audited. Then an order paid while the shop's server is closed, and shipped once when it is started again |
| `npm run demo:outage` | 1 to 2 min, testnet | `12 of 12 checks held, on Stellar testnet` | The second half alone |
| `npm run demo:recovery:testnet` | 15 s, no network | `6 requests in all, and 1 right to the file` | A real payment from a recording, replayed through an outage simulated on this machine |
| `npm run demo:integration` | 15 s, no network | `One paid invoice, four requests, one entitlement.` | An integrator's seven files, against a simulated vault |
| `npm test` | 1 to 4 min, no network | `fail 0` | 810 tests |
| `npm run verify:evidence` | 20 s, reads only | `Result: CONFIRMED` | Every contract, transaction and page the README links to, looked up on public sources: the ids exist, the transactions succeeded, the contracts run a known build. What each transaction did is printed for you to compare with the line that cites it |
| `npm run recover -- --vault CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5` | 15 s, reads only | `The vault itself says that each is paid.` | The live shop's paid orders, with no Waybill server: testnet's RPC for the last seven days, this repository's recording before that |
| `npm run verify -- --vault CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5` | 1 to 2 min, reads only | `No mismatches: every settlement matches a transfer` | The live vault's books, audited |
| `npm run verify:deployment -- --strict` | 30 s, reads only | `Result: VERIFIED on testnet` | The live contract is the attested build of release v0.1.0. Needs the GitHub CLI, signed in: without it the result is `NOT VERIFIED` and the exit code 1 |

`npm install` ends with `found 0 vulnerabilities`. The demo prints each
transaction with an explorer link. If testnet does not answer, the commands
that say "no network" still work.

If `npm run verify` says that the totals were not checked (its exit code is 0
all the same), the live shop has sold something in ledgers that testnet's RPC
has dropped since and this repository's recording does not have. The live
service's own recording has them:

```sh
npm run verify -- --vault CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5 \
  --recording https://waybill.adrianfirmansyah.com/api/vaults/CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5/history
```

In a browser, with nothing to install: open
<https://waybill.adrianfirmansyah.com/shop/?currency=XLM&run=outage> and press
**Run the outage for me**. `npm run dev` starts the same on this machine.

## On testnet

| What | Id |
|---|---|
| The live demo shop's vault | `CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5` |
| Its code, release v0.1.0 | `3604827f7b29efb8e3c22fc2a202f6a7618c1aa736005a0970b71cf0e411c9e0` |
| An order paid while the shop was offline: paid | `44bb10d5f27237fe421c6cdc76f51506680d3a4ee52652609184e2b7fef8205a` |
| and paid out | `36b668deaf872d857bd1e1dcb6561a4039a0bd8081952f4b6c169fe5ee649ac3` |
| The published order proof: opened | `68828bc4ffa3c2a0a0e662b0b212316a67c0231ab725ff8b2ac76662a946f6b4` |
| paid, 2 USDC | `7be4cff2630aea450ec0462f8aba945956b294990e93da013bf11687c45edf61` |
| and settled | `2142fdc2c621fb007a1c1c1a03d3e9c84a9545885df2f0c2b96c44a756c294ee` |

The other vaults and transactions are in [docs/status.md](docs/status.md). The
RPC forgets a transaction after about a week; Horizon and the explorer keep it.

## What is not done

Testnet only, and not audited. No merchant outside the project uses it yet. The
SDK is not on the npm registry. Only the built-in demo wallet and this
project's scripts have paid so far; other wallets are not tested. The outage
in `npm run demo` is real: the shop's server is closed and nothing listens on
its port. But that server and Waybill's service run in the demo's own process
on one machine, and what is started again is new in that process, not a new
process. The switch on the live shop's order page is another thing: there the
server goes on and turns away one order's webhooks. More in
[docs/limits.md](docs/limits.md).

## Build and test

```sh
npm test            # TypeScript tests, no network
npm run typecheck
npm run build       # the static site, to web/out/
cargo test          # contract tests, no network
cargo fmt --all
cargo clippy --all-targets -- -D warnings
stellar contract build
```

[CI](.github/workflows/ci.yml) runs the same on every push to `main` and every
pull request, with the two demos that need no network.

## Before you change code

[CONTRIBUTING.md](CONTRIBUTING.md) has the map of the files and the rules each
part keeps, by part: read the one you are about to touch. These hold
everywhere:

- No secret, private key or `.env` file goes into the repository. Never touch
  `.waybill/`, which holds a running service's state.
- What a run makes is never written by hand: `web/lib/*.json`, `history/` and
  the contract's `test_snapshots/` each have a command.
- A recording, a cache or a timer never decides that something was paid. Only
  the vault does.
- What is simulated is labelled where it is shown, and testnet is called
  testnet.
- Text a user reads exists in English and in Indonesian. A new rule gets a
  test, and a test needs no network.
- The contract's source is what release v0.1.0 was built from. Changing it
  means a new release ([deploy/RELEASE.md](deploy/RELEASE.md)).
- What is signed is written in `packages/sdk/src/chain.ts` and nowhere else:
  one call, and nothing a contract asks for on the way.
- `overrides` in `package.json` puts an empty package in place of what Stellar
  Wallets Kit needs for WalletConnect, HOT Wallet, Ledger and Trezor. Take a
  wallet's lines out before you add its module: only WalletConnect's stops the
  build, and the others leave the picker wrong without an error.
  `web/test/overrides.test.ts` fails when one is forgotten.

| Folder | What is in it |
|---|---|
| `contracts/invoice_vault/` | The contract (Rust, Soroban SDK 30) |
| `packages/sdk/` | W addresses, the vault's client, the event reader, `paidSince`, `verifyWebhook` |
| `packages/reconciler/` | The service, its passes, its webhooks, the audit and the CLI |
| `packages/shop/` | The demo shop's server, the demo's second act, the recovery lab's runner |
| `packages/release/` | The checks of what is deployed and what the README cites |
| `web/` | Landing page, demo shop, order proofs, recovery lab, judge page, pay page, dashboard, guide |
| `examples/`, `scripts/` | Samples that run as they are; the demos and tools behind `npm run` |
| `docs/`, `deploy/` | How each part behaves; running it on a server |
