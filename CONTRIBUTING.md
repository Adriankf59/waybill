# Contributing

How the code is laid out, how to check a change, and the rules each part
keeps. Someone who only wants to run Waybill needs [README.md](README.md) or
[docs/running.md](docs/running.md); [`docs/`](docs) says how each part
behaves.

## Set up

Node 22.12 or newer. For the contract, Rust 1.84 or newer with the
`wasm32v1-none` target, and Stellar CLI 30.

```sh
npm install
npm run dev         # web app, reconciler service and demo shop on this machine
```

`npm run dev`, then http://localhost:5173/dashboard/, or
http://localhost:5173/shop/ for a whole order from checkout to download (the
shop needs about a minute to set itself up on the first run; its state is in
`.waybill/shop/`). It needs no wallet extension: pick the testnet demo wallet.

## Before you send a change

From the workspace root, what [CI](.github/workflows/ci.yml) runs too, on
every push to `main` and every pull request:

```sh
npm test            # TypeScript tests, no network
npm run typecheck   # the packages, then the web app
npm run demo:recovery:testnet   # an outage around a recorded payment, no network
npm run demo:integration        # the integration example, no network
npm run build       # the static site, to web/out/
cargo fmt --all
cargo clippy --all-targets -- -D warnings
cargo test          # contract tests, no network
stellar contract build
```

CI also packs the SDK and uses the package in a folder outside the repository
(`npm run sdk:pack`, then `npm run sdk:smoke`). Keep the lists in step: this
one, the short one in [AGENTS.md](AGENTS.md#build-and-test), and the workflow.

- `npm run build` checks no types (`next build` cannot load TypeScript 7), so
  `npm run typecheck` is what does.
- `stellar contract build` writes
  `target/wasm32v1-none/release/invoice_vault.wasm`. Do not replace it with
  `cargo build --target wasm32v1-none`; the CLI applies the flags and metadata
  the network expects.
- The contract CI builds is not the released file: the release workflow writes
  `source_repo` into the Wasm, so CI's bytes do not hash to
  `PUBLISHED_WASM_HASH`. CI reports its hash and compares nothing; keep it so.
- `npm run verify:deployment` reads testnet and GitHub and sends nothing; with
  `--fixture packages/release/test/fixture.json` it reads no network.
- A change to the delivery engine, the shop or the examples can change what
  the recordings show. A test then fails and names the command that makes them
  again (`npm run trace:recovery`, `npm run trace:recovery:testnet`,
  `npm run trace:integration`, `npm run proof:publish -- --fixture`).

## Conventions

- Strict TypeScript, with `noUncheckedIndexedAccess`. No `any` and no
  `@ts-ignore`. TypeScript runs through `tsx`: there is no build step, and
  imports keep their `.ts` extension.
- Match the file you are in. Two spaces, LF, a final newline
  ([`.editorconfig`](.editorconfig)); `cargo fmt` for Rust.
- A comment says why, in plain words, not what the next line does.
- A test needs no network and no key. It moves a clock instead of sleeping,
  and a rule that was broken once gets a test that fails without the fix.
- What a user reads exists in English and in natural Indonesian.
- Text says what is the case. Testnet is called testnet, whatever is simulated
  is labelled, and a number comes from a run or from a source that is named.
- A commit's subject names the part and what is true now: "Webhooks: the waits
  start over once a delivery gets through".

## Where things are

**The contract**, `contracts/invoice_vault/src/`: `lib.rs` (entry points),
`types.rs` (stored types and error codes), `events.rs` (one event per state
change), `test.rs` (host-side unit tests, whose `test_snapshots/` are written
by `cargo test`). `Cargo.toml` at the root is the workspace; the crate
inherits `soroban-sdk` from it.

**The SDK**, `packages/sdk/src/`: `address.ts` (W addresses), `assets.ts` (XLM
and USDC), `chain.ts` (simulate, sign, send), `vault.ts` (contract client),
`events.ts` (event reader and parsers), `paid.ts` (the paid event, its strict
reader, and `paidSince`), `recording.ts` (a vault's events kept past the RPC's
seven days), `rent.ts` (carrying a vault's storage on, and topping up who
pays), `webhook.ts` (the request an owner signs to set a webhook),
`published.ts` (the code new vaults run), `index.ts` (what it exports), and
`server.ts` (signing and checking a webhook; Node only, never exported from
`index.ts`). `package.json`, `README.md` and `tsconfig.build.json` beside it
make the package `waybill-sdk`; `test/installed.mjs` is what
`scripts/sdk-smoke.ts` runs on it.

**The reconciler**, `packages/reconciler/src/`: `decide.ts` (settle or skip,
and why a transfer was not counted; pure), `reconcile.ts` (one pass),
`verify.ts` (audit), `report.ts` (how both are told), `cli.ts` (`reconcile`,
`verify`, `record`, `recover`), `service.ts` and `serve.ts` (the reconciler as
a service: watches many vaults, answers `/api/info` and `/api/vaults`, sends
webhooks), `delivery.ts` (which paid events a webhook is owed, and the tries),
`webhook.ts` (what a webhook may be sent to, and the sending), `guard.ts`
(per-client rate limit, what the log has said already, and the signed,
stateless webhook nonces), `costs.ts` (what a settlement and a vault may cost,
and how long a payment that failed is left alone), `store.ts` (state files
written as a whole, read strictly), `errors.ts`.

**The demo shop**, `packages/shop/src/`: `orders.ts` (catalogue, the books of
orders and held events, the checks on a webhook; pure), `goods.ts` (the files
it sells), `shop.ts` (HTTP, and the one place that writes the books),
`allowance.ts` (how much one visitor and all of them together may have: orders
and outages; pure), `shelf.ts` (shipped orders the book has no room for, a
file each), `setup.ts` (its vault, checkout key and webhook, made once),
`serve.ts` (`npm run shop`, `npm run shop:setup`), `sim.ts` (a vault made of
fixtures, for tests and the replay), `act.ts` (the demo's second act and its
scoreboard, played against a shop that is running;
`test/simulated-testnet.ts` is testnet with no network, for the test that
plays it), `lab.ts` (plays the recovery lab's scenarios against the real
engine and shop and records them; Node only),
`trace.ts` (the recording's schema and its strict reader, version 2 for
fixtures and version 3 for a recorded payment; imports nothing, because the
browser bundles it), `recorded.ts` (a real payment from a recording of
testnet, checked, and `RecordedLedger`, the vault the lab runs it against;
Node only), `proof.ts` (a published proof's schema and its strict reader;
imports nothing, for the same reason), `publish.ts` (makes proofs from the
shop's answer; Node only).

**The checks**, `packages/release/src/`: `deployment.ts` (the build and
deployment manifests, what GitHub and `gh` print, and `judge`: evidence
against a manifest, layer by layer; pure), `evidence.ts` (reads the RPC,
GitHub's attestations and `gh attestation verify`; `ghCapability` and
`ghVerdict` decide what gh's answer means), `ledger.ts` (what a contract runs,
read with the RPC alone, shared with the browser), `citations.ts` (what the
README cites, looked up on the RPC, Horizon, GitHub and the site),
`commands.ts` and `cli.ts` (`npm run verify:deployment`,
`npm run verify:evidence`, `npm run release:manifest`).

**The web app**, `web/`: Next.js 16, App Router, exported as static files
(`next.config.ts`: `output: "export"`). Two route groups, each with its own
root layout and stylesheet: `app/(site)/` (the landing page,
`styles/site.css`) and `app/(app)/` (`shop/`, `recovery/`, `proof/`, `judge/`,
`pay/`, `dashboard/`, `docs/`, `styles/app.css`, and `error.tsx`, which a
screen shows when drawing it fails).

- `web/components/`: `pay.tsx` (the pay page, and `usePayFlow` for any page
  that lets someone pay an invoice), `shop.tsx` (the demo shop), `outage.tsx`
  (the switch on an order's page that takes the shop's server offline for that
  order, and what became of it), `outage-run.tsx` (the outage on one press:
  the button, the steps, the stop), `order-views.tsx` (one order's customer
  view and merchant view, and the five steps above them; the shop's order page
  and the lab both draw these), `recovery.tsx` (the recovery lab), `proof.tsx`
  and `proof-receipt.tsx` (order proofs), `judge.tsx`, `dashboard.tsx` and
  `dashboard-forms.tsx`, `docs.tsx` and `integration.tsx` (the guide, and the
  replay in its playground), `wallet-dialog.tsx`, `ui.tsx` (header, dialogs,
  copy button), `landing/` (the page, its drawn pieces, and `motion.ts`, which
  says when one of them may move).
- `web/lib/`, no React: `wallet.ts` (Stellar Wallets Kit and the demo wallet),
  `tokens.ts` (what a wallet holds, trustline and swap), `data.ts` (views,
  invoice details, history, funds outside invoices, receipts, what about an
  invoice needs attention), `strays.ts` (transfers too small to count, as one
  row for each invoice, and which of them went back together; pure),
  `shop.ts` (the demo shop's server, as the page calls it),
  `outage-run.ts` (what a run does next, read from where the order
  stands; pure), `order.ts` (the one model both views of an order are drawn
  from: a ledger reading and the shop's record of the same invoice; pure),
  `recovery.ts` (the lab's model), `proof.ts` (the check of one proof against
  the ledger, and the public receipt; pure but for the injected reads),
  `witness.ts` (a receipt's transactions held against Horizon; pure),
  `horizon.ts` (asks Horizon by hash), `proof-read.ts` (the reads of testnet
  that the proof page and the judge page share), `judge.ts` (what the judge
  page says, worked out from the published proofs, the lab's recording and the
  deployment manifest; pure), `home.ts` (what the landing page shows besides
  its copy), `example.ts` (the vault and the invoice a newcomer is shown),
  `integration.ts` (the playground's recording, its strict reader and the
  replay's model; imports nothing), `docs-content.ts` (the guide's prose),
  `strings.ts` and `site-strings.ts` (English and Indonesian copy),
  `format.ts` (amounts, CSV), `ui.ts` (copy, dates, labels), `qr.ts`,
  `strkey.ts`, `config.ts`.
- Made by a command, never by hand: `web/lib/recovery-trace.json`,
  `recovery-testnet.json`, `integration-run.json` and `proofs.json`.
- `web/hooks/`: `language.tsx` (EN/ID context; a link chooses with `?lang=id`
  or `?lang=en`), `poll.ts`, `ask.ts`, `hydrated.ts`.
- `web/public/` holds the icons and the picture a shared link shows; `web/og/`
  draws them.

**Around them:**

- `examples/`: runnable scripts. `web/app/(app)/docs/page.tsx` reads these
  same files at build time as the guide's code samples, so change the example,
  not a copy of it. `examples/integration/` is the playground: seven steps
  from an invoice to a fulfilled order, one file each, and `simulation.ts`,
  which runs them against a vault made of fixtures and the service's delivery
  engine.
- `scripts/`: `demo.ts` (`npm run demo`: the first act, and the scoreboard),
  `outage.ts` (the stage of the second act: accounts, a vault, the service and
  the shop in one process), `testnet.ts` (testnet as a stranger's machine
  meets it: what is sent again, and every wait's limit), `recovery.ts` (a
  receiver outage replayed locally; with `--recording <file>` around a real
  payment, with `--write` it records the lab's scenarios), `integration.ts`
  (`npm run demo:integration`), `proof.ts` (`npm run proof:publish`),
  `dev.ts`, `rent.ts` (what a vault's storage costs and how long it is paid
  for; with `--send` it extends and tops up from the testnet faucet),
  `sdk-smoke.ts` (the packed SDK, used outside the repository).
- `history/`: recordings of vaults on testnet, by vault id, made with
  `npm run record`; the service serves them, `verify` and `recover` fall back
  on them, and tests read one as a fixture. `history/replay/` holds the copy
  of a recording that the recovery lab's testnet replay is made from; nothing
  else reads that folder.
- `deployments/testnet.json`: the vaults this project keeps on testnet and the
  build each runs.
- `.github/workflows/`: `ci.yml`; `testnet-demo.yml` (the outage on testnet
  every six hours, then `verify:evidence`); `release.yml` (on a version tag:
  one build, its attestation, a GitHub release; it deploys nothing).
- `deploy/`: nginx config, systemd units and the server guide; the headers in
  `nginx.conf` are the ones the site was checked with. `RELEASE.md` is the way
  from a tag to a verified deployment, `PROOF.md` the operator's way from a
  shipped order to a proof on the site, `OUTAGE.md` the way to an outage that
  is recorded, which has not been done. A test plays requests through
  `nginx.conf` and reads the units and the guide
  (`packages/shop/test/deploy.test.ts`); it is no nginx, so `nginx -t` on a
  server has the last word.
- `docs/`: a page for each part.

## Run the flow by hand on testnet

`npm run demo` does all of this by itself. The steps below do the same with
the Stellar CLI. Identities live in the CLI's own config, never in this repo.

```sh
for k in owner reconciler payer payout fee; do
  stellar keys generate waybill-$k --network testnet --fund
done

stellar contract deploy \
  --wasm target/wasm32v1-none/release/invoice_vault.wasm \
  --source waybill-owner --network testnet --alias waybill-vault \
  -- --owner waybill-owner --payout waybill-payout \
     --reconciler waybill-reconciler --fee_recipient waybill-fee --fee_bps 50

XLM=$(stellar contract id asset --asset native --network testnet)

stellar contract invoke --id waybill-vault --source waybill-owner --network testnet \
  -- create_invoice --asset $XLM --amount 250000000 --expires_at 0 \
     --meta_hash 0707070707070707070707070707070707070707070707070707070707070707
```

`create_invoice` prints the invoice number. The payer then transfers to the
vault's muxed address for that number (the `W…` form of the vault id with the
invoice number as mux id):

```sh
stellar contract invoke --id $XLM --source waybill-payer --network testnet \
  -- transfer --from waybill-payer --to <W address> --amount 250000000
```

Then let the reconciler find the transfer and settle it, and audit the result:

```sh
WAYBILL_RECONCILER_SECRET=$(stellar keys secret waybill-reconciler) \
  npm run reconcile -- --vault <vault id>
npm run verify -- --vault <vault id>
```

To call `settle` by hand instead: the transfer event's id from RPC `getEvents`
has the form `<toid>-<index>`, and both numbers go into the cursor.

```sh
stellar contract invoke --id waybill-vault --source waybill-reconciler --network testnet \
  -- settle --cursor '{"toid":<toid>,"event":<index>}' --invoice_id 1 --amount 250000000
```

With the CLI, an `Option<Address>` argument such as `set_invoicer --invoicer`
takes a JSON string: `--invoicer '"G..."'`. A bare identity name is refused.

A native-asset transaction also emits fee events on the same token contract.
Only the event whose first topic is `transfer` and whose destination is the
vault is a payment.

## Rules for changes

### Everywhere

- Every contract rule has a unit test. Add one with any new rule.
- Keep decisions pure and tested (`decide.ts`, `audit` in `verify.ts`);
  network code only fetches and submits.
- No secrets, private keys or `.env` files in the repo.
- State files (`service.json`, the shop's orders and inbox, recordings) go
  through `store.ts`: written as a whole with the old file kept as `.bak`, and
  a file that does not read stops the start. Do not add a fallback to an empty
  state.
- Every string shown in the app screens lives in `web/lib/strings.ts`, the
  landing page's in `web/lib/site-strings.ts`, both in both languages (a test
  checks the keys match); the guide's prose lives in
  `web/lib/docs-content.ts`. The names that only a screen reader says
  (`aria-label`) are such strings too.
- The README is for someone with a few minutes: what Waybill is, how to try
  it, what can be checked, how it works, what is simulated, the limits that
  matter. What a part does in detail goes into its page in `docs/`, a new
  limit into `docs/limits.md`, and the README gets a line only when a reader
  has to know. A test holds it to 230 lines and follows every link between the
  pages. What it and `docs/status.md` cite on testnet is looked up by
  `npm run verify:evidence`: run it after changing either.
- The number of tests stands in README.md (twice), AGENTS.md and
  `docs/running.md`, and a test holds them to one number. Take it from a whole
  run of `npm test`, never from a sum.

### The contract and its releases

- Error codes in `types.rs` are part of the interface; do not renumber them.
- A deployed vault keeps the code it was deployed with. After changing the
  contract, cut a release (`deploy/RELEASE.md`), upload the released file, not
  a local build, and put its hash in `packages/sdk/src/published.ts` and in
  `deployments/testnet.json` together (a test keeps `current` equal to
  `PUBLISHED_WASM_HASH`); older vaults will not have new functions, so the SDK
  must cope with their absence (see `Vault.invoicer`).
- Every contract call goes through `Chain.submit`, which alone knows what to
  do with a fee past `MAX_PLAIN_FEE` (429 XLM, all a transaction's fee field
  holds): it wraps the transaction in a fee bump from the same account. Never
  on the public network, where that is real money. A `Signer` is then asked
  twice and returns the kind of transaction it was given; the demo wallet asks
  its user about the payment only, since a fee bump moves nothing else.
- What a signature allows is written in `chain.ts` and never taken from a
  simulation: one entry, this call, nothing below it. A contract that asks for
  more in the signer's name is refused before anyone is asked to sign. Do not
  build or sign a contract call anywhere else.
- The vault carries its own instance and code on below 29 days
  (`TTL_THRESHOLD`), at the cost of whoever calls it next. `rent.ts` does it
  before that, with money from the testnet faucet. It needs no key, and must
  not be given one. How far ahead the network takes it is read from the
  network (`longestLifetime`): one ledger more is refused, and a simulation
  does not say so.
- `Chain.fund` asks friendbot up to four times when it is busy or silent. Code
  that has a patience of its own passes `{ tries: 1 }`.
- Compute transaction time bounds from the ledger close time, not the local
  clock.
- The workflows pin every action to a commit resolved from the release named
  beside it; do not write one from memory. In `release.yml` the job that
  builds has no right to write or sign, and the job that signs runs nothing
  from the repository. Keep its compiler and CLI the same as `ci.yml`'s.

### Reading the ledger

- `getEvents` scans at most 10,000 ledgers per request and refuses expensive
  ranges; read history through `fetchEvents`, which windows and retries. It
  keeps each event's XDR, so anything read can be recorded.
- `fetchEvents` reads a long range several windows at a time. Keep the windows
  from overlapping, or events are found twice. It ends at the first answer
  that stops short, from a node behind the one that gave the height, and
  leaves out every event after that: the vault's cursor and a webhook's
  checkpoint must never pass a ledger nobody read. Carry a scan on from its
  `latestLedger`, never from the RPC's height. A page the RPC cut (`wasCut`:
  full, or ended for its size) is not the end of a window. Anyone can put more
  events into one ledger than fit on a page: read such a ledger whole
  (`restOfLedger`) or fail, and never leave a part out.
- Whoever reads for others tells `fetchEvents` how many events to hold
  (`most`). A read that is `cut` ends at a whole ledger; go on after its
  `latestLedger`. It never ends within its first four ledgers
  (`LEAST_LEDGERS`), because callers read the last three again: a read cut
  there would be repeated for ever.
- A question to the RPC ends after 20 seconds (`RPC_TIMEOUT_MS` in
  `chain.ts`). Every settlement waits in one queue, so one that got no end
  would hold up all vaults.
- Never start a scan for token transfers over the RPC's whole history for a
  vault that has no invoices; it takes minutes. `reconcileOnce` returns early
  in that case.
- A recording is for readers, never for a decision: no pass of the reconciler
  reads one, and nothing is settled because a recording says so. Delivery
  reads the service's own recording for ledgers the RPC has dropped, only when
  the recording covers every one of them, and what it finds there is sent only
  if the vault still says the invoice is paid. Whoever reads one believes only
  the RPC for the ledgers the RPC serves (see `snapshot` in `verify.ts`,
  `paidSince` in `paid.ts` and `History.refresh`), and says so when a result
  rests on recorded events alone. `parseRecording` checks every field, because
  a recording comes from a file or a server. The service answers with its
  recording as the last round left it (`servedText`), also when that round
  found no event: a reader takes the ledgers `ranges` leaves out for ones
  nobody read.
- An event larger than any payment's (`isOversized`) is left out by whoever
  reads: the reconciler, `verify`, and a recording, which names it in
  `leftOut`. Keep the three alike, or the RPC and a recording differ over it.
  Any contract can emit such events, and what is read of a vault is kept and
  served.

### The reconciler

- The reconciler stores nothing about payments locally. Its only state for a
  vault is the vault's cursor. The service keeps its key, its vault list, and
  per webhook the address, the signing secret and how far it has been told;
  what a webhook still owes is read from the vault's events, never queued. The
  two exceptions are written beside that checkpoint, in the same save that
  moves it: a paid event that could not be read (`parked`), and a stretch of
  ledgers nothing could show (`gap`). See `delivery.ts`.
- The service passes over several vaults at once, but every settlement goes
  through one queue (`inTurn`): they are all signed by the same account.
- A pass takes "no such invoice" and a refused `settle` for the vault's word
  only from a node that had got to the transfer's ledger (`upToDate`,
  `ContractError.ledger`). One that is behind is asked again and then stops
  the pass, or the cursor would pass a payment it never settled. Do not stop
  at every unknown number or refusal: a stray transfer would block the vault.
- A refused `settle` is not always the vault's word: a covered invoice is paid
  out in the same call, and the token can refuse that. `refusedByVault` tells
  them apart by what the vault holds as of the transfer's ledger, never by the
  error's number: both count from 1, and a token can use any. Only the vault's
  own refusal is final. The token's ends the pass there (`stopped`, a
  `PayoutRefused`): settling a later transfer would pass a paid invoice for
  good.
- A pass that cannot settle a payment returns with `stopped`; it throws only
  when the vault or its transfers cannot be read. Whoever calls
  `reconcileOnce` looks at `stopped`. The service goes on delivering webhooks
  then, or one account without a trustline would keep a shop from hearing
  about its other orders, and says in the vault's status which invoice waits.
- What a pass asks the vault must not grow with the transfers it finds
  (`Reader`): anyone can send any number of them. One question covers all
  numbers not given out, and each invoice is read once and then decided about
  from what was read (`readings` in the `Carry`). "Too small" is decided that
  way only once nobody else can have counted a part unseen (`left`, `alone`).
  A pass over one of several vaults ends when it has done its `SHARE` (three
  settlements, a hundred invoices, ten thousand events held), with a
  `MoreToSettle` that is no error, and the next vault has its turn.
- What `decide` skips is skipped for good, and each transfer is decided about
  once (`decided` in the `Carry`). The owner can send such money back; counted
  after that, it would be paid for with the next customer's. So a reason goes
  in only if it can never stop holding. "Unknown invoice" is one because a
  transfer from before its invoice was opened does not count either
  (`openingsOf`). A part payment has a floor (`smallestPart`), because each one
  that counts is a transaction. The dashboard's list and `verify` both ask
  `whyNotCounted` why a transfer was not counted, as of the settlement that
  passed it, and the line under the address on the pay page asks
  `smallestPart`: change a rule in `decide.ts` and nowhere else.
- The service and `npm run reconcile` settle through `ServedVault` (`costs.ts`)
  and never through a plain `Vault`: strangers' contracts decide what a
  settlement costs. For a token that `knownAssets` does not list the service
  has limits of its own, far lower. In `register`, whatever is checked before
  the network is asked is checked again after it, with nothing awaited before
  the vault is added.
- The service has no round that all vaults share: each worker takes the vault
  that has waited longest. Do not make one vault's pass wait for another's,
  and give anything a pass waits for an end. Webhooks are delivered beside the
  passes, one round at a time for a vault (`tell`), and `stop()` waits for
  them. Each gets five seconds in all, however slowly the shop's server talks,
  and one whose connection closes without an answer ends there.
- `verify` says that the totals add up only when every settlement is in view,
  and when it can say of each transfer to an invoice that was not counted why
  (`complete`). `unexplained` shows whether a settlement is missing: the ones in
  view have to come to what the vault says each invoice received. Ledgers that
  nobody read are named in a note, whatever comes of that.
- Between passes the service holds in memory the transfers it read after each
  vault's cursor, and what it read of each invoice (`Carry` in
  `reconcile.ts`), so a pass reads only new ledgers. That is a cache of what
  the network says: it is never written to disk, and a pass without it must
  settle the same, except that it cannot see that the RPC left ledgers out
  (below).
- A pass settles nothing when its answer does not join on to the ledgers read
  last. It knows those only from its `Carry`: without one it cannot tell.
  Whoever makes more than one pass over a vault makes them through `follow`,
  which hands the carry on.

### The service and its webhooks

- The checkpoint of a webhook moves on a 2xx, in the save that sets an
  unreadable event aside, and at the end of a round that has told all it read:
  to the end of that read when it was cut, and otherwise, once it is ten
  thousand ledgers behind, to three ledgers before its end. Never move it past
  an event that was neither delivered nor written down, and never send an event
  for an invoice the vault does not show as paid (`paidEvent` checks).
- A webhook is set only by a key that signs for the owner's account by itself:
  the ledger is asked (`Chain.signsAlone`). And only when `spend` says that the
  one-time value was still unused: the same request can be sent twice at one
  moment.
- The waits between tries double while an event is not taken and start over
  once one is (`send` in `delivery.ts`): a new event's trouble is a row of its
  own. Do not carry a count of failures past a delivery that got through.
- A look for paid events that a payment began, and that told the shop nothing,
  was answered by a node that is behind. One more follows after
  `HOOK_RETRY_MS`, once; after any other look it is a minute (`deliver`).
- A webhook goes only where `webhookUrlProblem` and the guarded lookup in
  `packages/reconciler/src/webhook.ts` allow. Do not add a way around them,
  and do not return a delivery's error text over HTTP. IPv6 is allowed, not
  blocked: public means inside global unicast (`2000::/3`) and outside the
  special blocks listed there. Never unwrap an IPv4 address from an IPv6 form
  to check it; refuse the form. Every address that was found to slip through
  is a test in `reconciler.test.ts`. Caught errors reach the log through
  `errorText` (`errors.ts`): the RPC client throws plain objects too.
- The service listens on 127.0.0.1 by default and answers unexpected errors
  with a generic 500; only `BadRequest` messages go back to the caller. Any
  new endpoint that makes the service call the network or sign is a POST or
  PUT, so the per-client limit covers it. `npm run dev` is for one machine
  only: it allows webhooks to local addresses, so all it starts listens on
  127.0.0.1 unless `WAYBILL_HOST` says otherwise.
- The SDK has two entries. `index.ts` is what a browser gets too, so nothing
  in it may need Node; `server.ts` signs and checks a webhook with
  `node:crypto` and is never exported from `index.ts`. The paid event itself
  (`PaidEvent`, `paidEvent`, `readPaidEvent`) is in `paid.ts`, and the
  reconciler and the shop take it from there.
- `paidSince` and the delivery engine (`Deliveries`) keep the same rules: an
  event counts only when the vault itself calls the invoice paid, a recording
  is believed only for ledgers the RPC has dropped, and what could not be read
  is said. A test runs the two on one ledger, so change them together. They
  differ in one thing: a recording with a hole in it is of no use to the
  engine, and `paidSince` gives what it holds with a `gap` beside it.

### The demo shop

- The demo shop ships on a verified webhook and on nothing else. It never
  reads the chain to decide that an order is paid, and the shop page never
  tells it so. Its server reads `shop.json` only; the vault owner's key in
  `shop-owner.json` belongs to the set-up.
- What the shop puts into the file it ships comes from a webhook, so
  `readPaidEvent` (the SDK's) checks every field's shape. Keep it that way
  when a field is added.
- The shop answers a webhook 2xx only after the change is on disk. Change the
  books through `commit` in `shop.ts` (copy, write, then swap); do not mutate
  them and save afterwards. An order's right to its file is its one
  `fulfilledAt`; do not add a second place that grants one.
- The shop's orders file stays a bare list of orders, which the version before
  it also reads. New kinds of record go in a file of their own.
- The outage a buyer can switch on (`POST /shop-api/orders/<id>/outage`,
  `turnedAway` in `shop.ts`) is one order's and stays small. A vault's events
  are delivered in order, so whatever it turns away holds up every order paid
  after it: never let it refuse more than `OUTAGE_REFUSALS` in all, however
  often it is pressed, and never let it reach another order. It comes after
  the signature check, stores nothing and is not written to disk. The page
  takes its stage from `outageStage`, each try from the shop's answer and the
  wait from the service's `nextAttemptIn`; do not add a count or a success
  that comes from a timer. It is live and leaves no record, so it is no
  evidence of an outage on testnet for the recovery lab (`deploy/OUTAGE.md`).
- The outage on one press (`web/lib/outage-run.ts`) keeps no script and has no
  endpoint, flag or header of its own: what comes next is read from where the
  order stands, each move is a request a button of the page makes, and it pays
  at most once (`payInvoice` asks the ledger what was sent to the invoice after
  the transaction has its sequence number and before it is signed).
- What anyone can ask the shop for has limits (`ORDERS_…` and `OUTAGES_…` in
  `shop.ts`, counted in `allowance.ts`), and none may be one that a single
  visitor can use up for the others. Read and check a request before anything
  is taken of what visitors share, give back what came to nothing, and turn
  people away through `turnAway`, which tells the log. What the book may hold
  (`LIMITS` in `orders.ts`) follows from a day's orders: change the two
  together. A shipped order leaves the book only for the shelf. The log names
  the network an order was counted for (`networkOf`), never a whole address.
- In a browser only pages of the shop's own site may POST to it
  (`askedFromElsewhere`): a page elsewhere would order from its visitors'
  addresses.
- The set-up never puts another vault under orders that exist, and a vault
  that could not be read is no reason to replace it.
- A test of recovery reads the state back through a new server or engine, not
  through the object that wrote it, and moves a clock instead of sleeping. Its
  requests each get a connection of their own (`Connection: close`): a server
  restarted on the port it had is otherwise handed a request on a connection
  kept open to its old self, which fails with ECONNRESET about half the time.

### The demo

- Every promise of `npm run demo` is a row of its scoreboard (`Scorecard` in
  `packages/shop/src/act.ts`), judged from what was read back from the shop,
  the service or the vault, and never from what the demo itself did. A row
  that does not hold is said and ends the command with an error. `act.test.ts`
  plays the second act on the simulated ledger in CI, and tells a lie for
  every fault a row can name: a new promise gets both.
- The outage in it is real: the shop's server is closed before the payment and
  started again on the same port and files. The demo does not use the demo
  shop's outage switch. The row about what the service keeps fails on any file
  or key it does not know, so a new one in the service's state folder is added
  to `STATE_KEYS` in `act.ts`. The act also reads the reason from the service's
  log line `webhook not delivered (<reason>); trying again`: keep it. When a
  payment is not settled it reads why from `waiting: invoice <n> waits: …` and
  `waiting: invoice <n> is set aside: …`: keep those too.
- A step is never started a second time while its last try is still under way.
  `stop()` of the service resolves when nothing of it runs any more, and
  whoever starts another one on the same state folder awaits it.
- No test runs `scripts/demo.ts` itself (the first act, the board, the exit
  code), because it sends transactions. Run it by hand after a change to it.
- The demo reads no setting and no key (`WAYBILL_…` variables are dropped
  before anything starts), and keeps nothing: its accounts, its vaults and its
  state folder are made for the run. It sets two of its own after that, what
  its service may pay (`SERVICE_LIMITS` in `scripts/outage.ts`), and the
  stage's first lines say so. A request that may be sent twice without
  harm is sent again (`patient` and `persist` in `scripts/testnet.ts`), and
  every wait has a limit with a name.

### An order's page

- An order has one model, `modelOf` in `web/lib/order.ts`, and both of its
  views take that model and nothing else about the order's state. Do not work
  a status out in a view, and do not give one view a fact the model does not
  hold. What only one caller has (a pay button, explorer links, the webhook as
  it arrived) goes in through a slot.
- The model joins a ledger reading and a shop record only when network, vault
  and invoice all agree; a reading of anything else is dropped and reported as
  `other-invoice`, never shown. Whether the file is released comes from the
  shop's record alone (`access`): no ledger status, however paid, may open it.
  With no ledger reading, only an event on the shop's disk says the invoice
  was paid.
- The order page keeps the shop's answers through `receive`, which ignores an
  answer for another order than the one on screen, and each order is rendered
  under its own `key`. Opening or refreshing an order's page only reads;
  `placeOrder` is called from the buy button's handler and by a run, which
  starts in the handler of its own button and never from an effect, a poll or
  a link. A link may choose the currency (`?currency=USDC`; XLM is the
  default, through `currencyFrom`) and ask for a run's steps to be shown
  (`?run=outage`, `asksForRun`), and nothing more.
- In a replay the customer's download is drawn switched off and is not a link
  (`replay` on `CustomerView`). Only a live order the shop has released gets
  one. The customer's view names nothing of the shop's own (webhook,
  deliveries, payout, fee), and the merchant's view of a live order reads only
  the fields listed in `PublicOrder`, which the shop tells any holder of the
  order's link. The hosted pay page shows none of it.

### Order proofs

- A published proof is public and is made on purpose. `publish.ts` picks every
  field by name; nothing of an order is copied over as a whole, and
  `parseProofs` refuses a field it does not know. A proof never holds an
  order's id, the address of a file, a signature, a webhook's body or a
  payer's address. Its id is a one-way hash of the order's id; do not add a
  way from a proof back to an order, and do not make the shop's server publish
  by itself.
- `web/lib/proofs.json` is written by `npm run proof:publish`, never by hand.
  A test makes the simulated example again and compares it with the file:
  after a change to the engine or the shop that changes what happens, run
  `npm run proof:publish -- --fixture`.
- A real order's proof is made into a private copy of the list
  (`--state … --out`, run with node and tsx rather than npm, which prints and
  logs a script's arguments, the order's id among them), checked with
  `--check` (the page's own `checkProof`, reading the RPC alone; it exits 1
  while `holdsOf` names a reason: a difference, an unpaid invoice, a ledger
  not read whole or live, a merchant's record that does not agree), and
  brought into the site's list with `--take --from`, which reads and writes
  through `parseProofs` and `proofsText` (`deploy/PROOF.md`). `publishProblem`
  refuses an order whose stored paid event names another vault, invoice, asset
  or amount than its state: orders do not record their vault. A state file
  that does not read is refused with a message of the command's own, never the
  parser's, which quotes the text around the fault.
- The proof page judges three layers apart (ledger, merchant record,
  deployment) and never merges them into one verdict. One confirmed difference
  is `MISMATCH` whatever else agrees or is missing; a check that rests on a
  recording caps its layer at `PARTIAL`; `VERIFIED` is for evidence read from
  a network, and a fixture that agrees is a "Fixture match". A proof of one
  invoice is not an audit of its vault.
- What the proof page draws, prints and exports is one `PublicReceipt`, made
  field by field in `receiptOf`. Give `ReceiptView` nothing else: a fact that
  is not in the receipt is not on the page, the order's steps included
  (`timeline`, null when the invoice was not read, so the shop's word never
  marks a ledger step done). A simulated proof names no transaction, gets no
  explorer link, and its receipt says `MATCH` where it agrees, never
  `VERIFIED`.
- The merchant's layer is held against the vault's own paid event: its
  transaction, its event id (of a fixture, which keeps none, its ledger only),
  its ledger and its time. When that paid event was read from a recording, the
  checks that rest on it carry the source `recorded`, so the layer is
  `PARTIAL` at most, like the ledger's. Each check's source follows its own
  events: `loadInvoiceEvents` says in `reading` which events and transfer
  ledgers came from the recording, the RPC's window, what came of the
  recording (`ArchiveState`) and the ledgers nobody read (`gaps`). A loader
  that fails, or a recording that does not decode, counts as none, and what
  the RPC served is kept. A read without `reading` (a fixture, an older
  caller) is taken whole. `loadInvoiceEvents` calls an invoice's events whole
  only when what was recorded and what the RPC serves run on without a gap
  from its creation, and counts a ledger as read only when the RPC still
  served it.
- A layer that is not verified says why on its card, from the receipt alone
  (`partialReasons`). The ledger shows as read from testnet and the merchant's
  record as a dated snapshot (`stampOf`). A check resting on the recording is
  labelled the service's recording, never a replay. No page line says when the
  RPC will drop anything; estimates live in `deploy/PROOF.md`. The receipt is
  `waybill-public-receipt/4`.
- Until the first read of a proof ends, the page shows only
  `publishedOf(proof)`, under a line that says nothing in it was checked, and
  no verdict.
- Horizon stands beside a proof's checks (`web/lib/witness.ts`): what it
  confirms raises no verdict, a missing answer changes nothing, and a
  difference there makes the layer a `MISMATCH`. Its own `not_found` is a
  difference only when its root says that its history covers that ledger, and
  only after it was asked again; any other 404 is no answer. An event that the
  RPC gives without its transaction counts as not checked (`unnamed`), because
  Horizon could not be asked about it. `withWitness` puts its lines and their
  weight on a receipt together, the control's too.
  `scripts/proof.ts --check` reads the RPC alone.
- The control on the proof page (`alterOneDigit`) runs the page's own check
  over the reading that is on the screen. It is labelled a control for as long
  as it is shown, and its receipt is never exported or printed.
- The proof page only reads. The id from the link goes through `proofIdFrom`
  and is looked up by exact match in the bundled list; it is never shown back
  and never put into a request.

### The recovery lab

- The recovery lab replays a recording and nothing else.
  `web/lib/recovery-trace.json` is written by `npm run trace:recovery` and
  `web/lib/recovery-testnet.json` by `npm run trace:recovery:testnet`, never
  by hand, and a test compares each with a fresh run: after a change to the
  delivery engine or the shop that changes what happens, make both again.
  Every number on the page is read from the recording at the step shown. Do
  not add a count, a status or a success that comes from a timer or a
  constant, and do not copy what the engine or the shop decides into the page:
  `web/lib/recovery.ts` moves through steps and nothing more.
- A recording is public. It holds counts, statuses, amounts and times on the
  lab's clock, and `parseTrace` refuses any field it does not know, so no key,
  signature, header, body, order id or file address can ride along. A version
  2 recording's ledger is `"fixture"` and the page says so; it never claims a
  network.
- A version 3 recording (`web/lib/recovery-testnet.json`, written by
  `npm run trace:recovery:testnet`, never by hand) replays one real payment.
  Its `source` holds only that payment's public facts (transactions, ledgers,
  event ids, amounts, the input recording's SHA-256 and ranges, the proof of
  the same invoice): never the payer, the payout address or any XDR. Only
  `checkRecordedPayment` makes those facts, from a recording it has read with
  the SDK's parsers and held against one paid invoice whole (vault, network,
  opening, every counted transfer by its mux id, asset and amount, the
  settlement that points at it, the paid event in the same transaction, one
  range read in full, no event twice, and the published proof of the same
  invoice). That is a check of a copy against itself, and of its paid event
  against the proof's: it reads no network and cannot tell a true copy from a
  consistent forgery (a changed transfer hash passes, and a test says so).
  Call a recording checked for consistency, never verified. The copy in
  `history/replay/` is named by its SHA-256 in `replay.test.ts`; before
  another recording is replayed, make it from the RPC (`npm run record`) or
  hold it against the RPC, and note when. `parseTrace` holds every scenario
  against them, and offers a recorded payment only the scenarios about
  delivery. The input recording stays a file of its own (`history/replay/`),
  apart from what the run made, and the trace never takes the real shop's
  record: the shop in the run is a new one with no order until the lab places
  one.
- A recorded payment is labelled "Recorded testnet payment · Simulated
  merchant outage" wherever it is shown, in every scenario, with the
  scenario's fault named beside it (the lost answer, for the duplicate), and
  its explorer links are for its own transactions and its vault only. The page
  says where testnet's part ends (the paid event) and that the shop, its
  order, every request and the fault were simulated. A repeat is shown as sent
  by the lab (`lab.try.repeat.lab`): the sender did not send it and no network
  brought it. A trace that says its outage happened on testnet
  (`controlled-testnet`) is refused until there is an experiment that recorded
  the payment, the outage and the shop in one run (`deploy/OUTAGE.md`); two
  runs that happen to sit side by side are not one.
- The lab restarts a shop and a sender as new objects inside its own process,
  so its recordings cannot show state that a module keeps between them.
  `packages/shop/test/restart.test.ts` plays the outage and the lost answer
  with every restart a new operating-system process (`restart-process.ts`),
  ended without warning, and reads the counts from the files. Keep it passing
  when the way state is stored or read back changes, and say of a recording
  that the shop and the sender were restarted, never that processes were. A
  process the test starts is ended by the test, and every wait in it has a
  limit: it must fail, not hang.
- A sentence on the lab's page is filled under names that say what they count
  (`arrivals`, `requests`, `inVault`), never under one two figures could
  share: `received` once meant the shop's arrivals and then the vault's
  amount, and a count was shown as money. A test draws the banner at every
  step of every scenario and reads the figures back.
- The lab's page calls no network and keeps nothing in the browser, so it
  cannot touch a shop or another tab. `lab.ts` is Node only and stays out of
  `web/`; a test follows the page's imports to check both.
- The lab and the guide speak for their replays ("the replay sends nothing"),
  not for the whole page: a host may add a script of its own to what it
  serves, as the live site's does.

### The judge page and the landing page

- The judge page is for someone with three minutes. Its first screen says in
  one sentence what Waybill is, links the source and names the one command
  (`DEMO`). It is no copy of the landing page's first screen, and a test holds
  the two apart. Then three ways in, in this order, each drawn by `Way` with
  what to press, what there is to see, about how long it takes, one label and
  one button: the live outage (`PATHS.outage`, the page's one primary button),
  the proof (named by `WORDS`), and the replay, under the lab's own label,
  whole and in the lab's amber. What to press is the label of the button
  itself (`run.start`, `lab.resume`, `lab.replayAll`), never a copy of it.
  Something new on the page takes the place of something old: a test holds it
  to 580 words.
- The judge page names a proof for what it is (`kindOf`): "Verify an order"
  and "Completed order proof" only for a shipped order of the shop's read from
  a network, "Verify a payment" and "Payment proof" for a proof of the ledger
  alone, and a simulation as one. `featured` takes only proofs on the network
  the site reads, and ranks the demo shop's vault (from the manifest) first,
  then the newest payment (for payments alone the later invoice of the same
  vault), then the id. Its words are `WORDS` in `judge.ts`, one set per kind,
  and a set for no proof at all. The known limit about published proofs is
  part of those words (`limitOf`): it is chosen by the same proof as the way
  in, never written as one fixed sentence, so the top of the page and its foot
  cannot say different things.
- The proof on the judge page is checked by the proof page's own check
  (`followProof`) and framed by what was checked: `summaryOf`'s one sentence,
  then each layer with its count (`layerCoverage`) and its own verdict's word,
  unchanged. Where that sentence points at a part of the proof page,
  `SAID_HERE` says it for this one. Do not add a second count, or a verdict on
  the whole.
- The organisers' four questions (`QUESTIONS`) get one sentence of fact and
  one command or page each, in the tone of the documentation, and nothing that
  speaks of a score. `KEYS` names the contract's functions by whose signature
  they ask for, and a test reads the same out of `lib.rs`.
- The judge page adds no feature and states nothing by hand. Which proof it
  shows, the recovery figures and the release status come from
  `web/lib/judge.ts`, which reads them off the published list, the recording
  and the manifest; change those, not the page. It has no state called
  verified: while the manifest lists no release it says so, and with one it
  names the release and the command that checks it. The word appears only
  through `DEPLOYMENT_CHECK`, a record of when
  `npm run verify:deployment -- --strict` last ended VERIFIED and for which
  contracts. `checkOf` drops the record as soon as the manifest's contracts on
  a release are not exactly those, so renew it from the command's own output
  (`--strict --json`) after every change to the manifest, and never write one
  for a run that did not end VERIFIED. A CI run is a record of a commit and is
  never shown as evidence of a deployment.
- Every link on the judge page is a page the build makes or an address made
  from the repository's name (`REPOSITORY`, which a test holds to the
  manifest's), and a test follows them. Every command on it is a script of
  `package.json`, and one that is cut short stands whole in the quick start.
  Do not add a placeholder link, a badge fetched from another host, or a
  button for something that does not exist yet: the video button is drawn only
  when `VIDEO` in `judge.ts` is set. Its only durations are `SECONDS`, timed
  and rounded up, with how each was timed beside it, and the CI run's own.
- The judge page is drawn at build time and reads nothing of its address but
  the language. Its only request after loading is the read-only check of the
  published proof, and everything else on it works with no network. Its foot
  names the commit the build was made from (`web/next.config.ts`): what
  `WAYBILL_COMMIT` says, or else git, with a note when the tree held changes no
  commit has.
- `CI_RUN` in `web/lib/judge.ts` is a record of one run, always behind the
  page that shows it. Bring it up to date from GitHub (`gh run view`), with
  the counts from the run's log, after the last change to the code has passed;
  never from a local run.
- The landing page follows one real order (`ORDER` in `web/lib/home.ts`): its
  two transactions are on testnet, the 503s and the 34 seconds are in the
  shop's own log, and the page says so on the strip, in the fourth step and in
  `og.png`. A test holds the order's hashes, amounts and day to `history/`.
  From `judge.ts` it takes only the published order's address and
  `VIDEO`, when the site is built. It has no pinned scrolling and reads no
  network. What moves on it moves only on screen, in a tab that is looked at,
  and stands still for a reader who asked for less motion (`motion.ts`); each
  movement ends on the page as the server sent it, and nothing is told by a
  movement alone. With scripts off no button is drawn (`scripting: none` in
  `site.css`): a new one goes into that rule. A press on the illustration's
  switch is read out once, by its one `role="status"` line.
  `web/test/home.test.ts` holds it to that, and to 600 words.
  When its first screen changes, change `web/og/og.html` and run
  `node web/og/render.mjs`.

### The guide, its examples and the playground

- The guide documents only what works. Anything planned goes under "Not
  available yet", and a new example is run on testnet before it is shown. The
  one exception is the integration playground, whose steps run against a vault
  made of fixtures: it is shown as a simulation and says it was not run on
  testnet. Text from the chain or a link goes into JSX as text, never through
  `dangerouslySetInnerHTML`.
- The guide's samples that are files are listed once, in `EXAMPLE_FILES`
  (`web/lib/docs-content.ts`): the page reads its files by that list and a
  test runs the same ones, so what a reader copies is what was tested. Add a
  sample there, never as text in the page.
- An example that listens does so on 127.0.0.1 unless `WAYBILL_HOST` says
  otherwise (set and empty says nothing), and on a port that `npm run dev` does
  not use. It keeps its whole handler in one `try`, cuts the body off, and
  counts nothing as done before it is written.
  `packages/sdk/test/examples.test.ts` starts each one without a network and
  hangs up on it.
- A step of `examples/integration/` is what an integrator would write. It
  imports Node, the Stellar SDK, Waybill's SDK and the steps before it, and
  nothing internal; a test reads its imports, and checks that every name from
  the SDK is one the SDK exports. Only `simulation.ts` plays Waybill's part,
  and it does so with the service's own engine and signature. The steps have
  been run against the fixture vault, not against testnet: say so wherever
  they are shown, until one has been.
- The example's entitlement is also its record of what was handled: one write
  of the whole file grants it, and step 5 reads it. Do not add a separate list
  of handled events beside it, and do not answer a webhook 2xx before the
  write has returned.
- `web/lib/integration-run.json` is written by `npm run trace:integration`,
  never by hand, and a test compares it with a fresh run: after a change to
  the example, the delivery engine or the fixture vault that changes what
  happens, make it again. It is public, so `recordingOf` picks every field by
  name and `parseRun` refuses one it does not know: it holds no signature, no
  secret, no payer and no transaction, and its ledger is `"fixture"`.
- The payloads the playground shows are sanitized and the guide says so next
  to them: they cannot be used to check a real signature. Keep that label, and
  keep the page free of anything to type a secret into or to send a request
  with. The replay moves through the recording and nothing more; what a
  request did is read off the disk before and after it.
- A copy button in the guide never fails in silence: when the clipboard is
  refused the code is selected and the reader is told (`copyText` in
  `web/lib/ui.ts`).

### The web app

- No Next.js server features (Server Actions, route handlers, middleware): the
  site must stay a static export.
- `next`, `react` and `react-dom` are pinned exactly. Raise them only to a
  release that the Next.js/React security advisories name as patched.
- `overrides` in `package.json` puts an empty package in place of what Stellar
  Wallets Kit needs for wallets the app does not offer (WalletConnect, HOT
  Wallet, Ledger, Trezor), and lifts `axios` and `semver`. Take a wallet's
  lines out before adding its module: only WalletConnect's stops the build,
  the others leave the picker wrong without an error.
  `web/test/overrides.test.ts` fails for each of the four.
- Pages that read the query string (`pay`, `dashboard`) render inside
  `<Suspense>` and only in the browser; keep `localStorage` and `location` out
  of anything rendered at build time.
- Polling replaces state, and React keeps the DOM nodes, so a poll never pulls
  a button out from under a click. Keep form state apart from polled data. The
  wallet picker follows the same rule: the demo wallet is first
  (`pickerOptions`), what the kit finds a moment later goes below it, and the
  dialog is held by its top edge (`.picker`), because one that is centred
  slides up as its list grows.
- A change that loads something new in the browser (a wallet module, a font,
  an image host) must still work under the CSP in `deploy/nginx.conf`.
- What is on its way to an invoice is counted with the reconciler's own
  `decide` (`sentTo` in `wallet.ts`), never by adding up transfers: a payment
  that leaves out what the reconciler passes over stays short for good. Every
  payment goes through `send`, which looks at the ledger once the transaction
  has its sequence number.
- A payment that was signed and sent can still arrive, whatever went wrong
  after that. Unless the network itself said no it is `Unconfirmed`: the page
  never calls it unsent, and nothing on it asks for another one meanwhile.
- A reason the app gives itself is thrown as `OwnWords` (`strings.ts`), which
  carries the key of its line, and is drawn through `t`. What a wallet, the
  network or the shop says is quoted as it came.
- Of a vault that was just deployed, an RPC node that is behind says that there
  is none. The dashboard asks again for half a minute before it believes that
  (`saysNoVault`), and forgets no vault meanwhile.
- What a link, a vault or the service says of itself is shown as theirs. It is
  not remembered, not filled into anything the owner signs, and bounded before
  it is drawn. A new vault runs `PUBLISHED_WASM_HASH`, whatever the service
  names (`vaultCode`; only under `npm run dev` is it believed).
- The demo wallet's key signs for testnet and for no other network. A page
  where a wallet signs lets go of the page that opened it (`useWalletPicker`).

### What is deployed, and what is cited

- The deployment manifest holds only what was read from a release or the
  ledger. An unknown value is `null`, never a guess, and an entry is never
  removed while its contract is on the network. A build made outside the
  release workflow is `unattested` for good.
- In `verify:deployment` a layer that could not be read is BLOCKED, never
  PASS, and the word VERIFIED is for evidence read from a network: a fixture
  can only match. Who built a release is taken from the certificate `gh`
  checked, not from the statement, which the workflow writes itself. Do not
  call a build reproducible: nobody else has rebuilt it.
- gh ends with 1 for every failure, so in `verify:deployment` its exit code
  means a refusal only after `ghCapability` has seen
  `gh attestation verify --help` list every flag in `GH_FLAGS`, and only when
  `ghVerdict` finds nothing in the output saying gh never reached the evidence
  (a sign-in, a usage error, a failure to fetch Sigstore's roots, a bundle it
  cannot read). Those, a missing or unstartable gh, a timeout, an exit with no
  word but what it loaded, and output it cannot read are BLOCKED with a `fix`;
  every other non-zero exit, said in words, stays a FAIL. A new flag in the
  call goes into `GH_FLAGS` with it. Tests give gh's answers through a
  `Runner`; none starts gh or reaches a network.
- In `verify:evidence` a source that gives no usable answer leaves an item NOT
  CHECKED, never FAIL and never PASS. A contract that runs code the manifest
  does not know is NOT CHECKED too. Only Horizon's own 404 says there is no
  such transaction. A transaction has to name a contract that each page citing
  it links to, so link the vault on the page that cites its transactions. No
  redirect is followed. The result says what was established and leaves the
  words beside a link to the reader: keep it so. Run it after README.md or
  docs/status.md changes, and after a deploy.
