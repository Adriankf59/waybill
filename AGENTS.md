# Agent instructions

Waybill is a Soroban contract (`contracts/invoice_vault`, SDK 30) plus a
TypeScript reconciler that reports incoming payments to it. See
[README.md](README.md) for what it does, and [`docs/`](docs) for how each part
behaves.

## Layout

- `Cargo.toml` — workspace root; contract crates inherit `soroban-sdk` from here
- `contracts/invoice_vault/src/lib.rs` — contract entry points
- `contracts/invoice_vault/src/types.rs` — stored types and error codes
- `contracts/invoice_vault/src/events.rs` — one event per state change
- `contracts/invoice_vault/src/test.rs` — host-side unit tests
- `packages/sdk/src/` — `address.ts` (W addresses), `chain.ts` (simulate, sign,
  send), `vault.ts` (contract client), `events.ts` (event reader and parsers),
  `recording.ts` (a vault's events kept past the RPC's seven days),
  `rent.ts` (carrying a vault's storage on, and topping up who pays)
- `history/` — recordings of the example vaults, by vault id, made with
  `npm run record`; the service serves them, and tests read one as a fixture.
  `history/replay/` holds the copy of a recording the recovery lab's testnet
  replay is made from; nothing else reads that folder
- `packages/reconciler/src/` — `decide.ts` (settle or skip, pure),
  `reconcile.ts` (one pass), `verify.ts` (audit), `report.ts`, `cli.ts`,
  `delivery.ts` (which paid events a webhook is owed, and the tries),
  `store.ts` (state files written as a whole, read strictly)
- `packages/*/test/` — unit tests for the pure parts (`node:test` through `tsx`)
- `packages/reconciler/src/service.ts` — the reconciler as a service: watches
  many vaults, answers `/api/info` and `/api/vaults`, sends webhooks
- `packages/reconciler/src/guard.ts` — per-client rate limit and the signed,
  stateless webhook nonces
- `packages/shop/src/` — the demo shop's server: `orders.ts` (catalogue,
  the books of orders and held events, the checks on a webhook; pure),
  `goods.ts` (the files it sells), `shop.ts` (HTTP, and the one place that
  writes the books), `setup.ts` (its vault, checkout key and webhook, made
  once), `serve.ts` (`npm run shop`, `npm run shop:setup`), `sim.ts` (a
  vault made of fixtures, for tests and the replay), `lab.ts` (plays the
  recovery lab's scenarios against the real engine and shop and records
  them; Node only), `trace.ts` (the recording's schema and its strict
  reader, version 2 for fixtures and version 3 for a recorded payment;
  imports nothing, because the browser bundles it), `recorded.ts` (a real
  payment from a recording of testnet, checked, and `RecordedLedger`, the
  vault the lab runs it against; Node only)
- `packages/release/src/` — `deployment.ts` (the build and deployment
  manifests, what GitHub and `gh` print, and `judge`: evidence against a
  manifest, layer by layer; pure), `evidence.ts` (reads the RPC, GitHub's
  attestations and `gh attestation verify`; `ghCapability` and `ghVerdict`
  decide what gh's answer means), `commands.ts` and `cli.ts`
  (`npm run verify:deployment`, `npm run release:manifest`)
- `deployments/testnet.json` — every contract this project deployed on
  testnet and the build it runs
- `.github/workflows/release.yml` — on a version tag: one build, its
  attestation, a GitHub release. It deploys nothing
- `deploy/` — nginx config, systemd units and the server guide; the headers in
  `nginx.conf` are the ones the site was checked with. `RELEASE.md` is the
  way from a tag to a verified deployment
- `docs/` — a page for each part: `shop.md`, `webhooks.md`, `contract.md`,
  `integrate.md`, `verify.md`, `proofs.md`, `recovery-lab.md`,
  `judge-page.md`, `running.md`, `status.md`, `limits.md`
- `packages/reconciler/src/webhook.ts` — what a webhook may be sent to, its
  signature and its body; `packages/sdk/src/webhook.ts` — the request an owner
  signs to set one (shared with the web app, so no Node imports)
- `web/` — Next.js 16 App Router app, exported as static files
  (`next.config.ts`: `output: "export"`). Two route groups with their own root
  layout and stylesheet: `app/(site)/` (landing, `styles/site.css`) and
  `app/(app)/` (`pay/`, `dashboard/`, `shop/`, `docs/`, `styles/app.css`)
- `examples/` — runnable scripts; `web/app/(app)/docs/page.tsx` reads these
  same files at build time as the guide's code samples, so change the example,
  not a copy of it
- `web/components/` — `pay.tsx` (the pay page, and `usePayFlow` for any page
  that lets someone pay an invoice), `shop.tsx` (the demo shop),
  `outage.tsx` (the switch on an order's page that takes the shop's server
  offline for that order, and what became of it),
  `order-views.tsx` (one order's customer view and merchant view, and the
  five steps above them; the shop's order page and the lab both draw these),
  `recovery.tsx` (the recovery lab at `/recovery/`),
  `dashboard.tsx` + `dashboard-forms.tsx`, `docs.tsx`, `wallet-dialog.tsx`,
  `ui.tsx` (header, dialogs, copy button), `landing/` (page, drawn pieces,
  motion hooks)
- `web/lib/` — no React: `wallet.ts` (Stellar Wallets Kit and the demo wallet),
  `data.ts` (views, invoice details, history, funds outside invoices,
  receipts, what about an invoice needs attention), `shop.ts` (the demo
  shop's server, as the page calls it), `order.ts` (the one model both
  views of an order are drawn from: a ledger reading and the shop's record
  of the same invoice; pure), `recovery.ts` (the lab's model: a
  reducer over a recording, what the screen shows at a step, and the desk
  that holds two recordings, one per source) and
  `recovery-trace.json` (the fixtures' recording, written by `npm run
  trace:recovery`) and `recovery-testnet.json` (a recorded testnet payment's,
  written by `npm run trace:recovery:testnet`),
  `format.ts` (amounts, CSV), `ui.ts` (copy,
  dates, labels), `strings.ts` and `site-strings.ts` (English and Indonesian
  copy), `config.ts`, `docs-content.ts` (the guide's prose), `strkey.ts`
- `web/hooks/` — `language.tsx` (EN/ID context), `poll.ts`, `ask.ts`
- `scripts/demo.ts` — the whole flow on testnet in one command
- The judge page: `web/lib/judge.ts` (what the page says, worked out from
  the published proofs, the lab's recording and the deployment manifest;
  pure), `web/components/judge.tsx` (the page at `/judge/`),
  `web/lib/proof-read.ts` (the reads of testnet that the proof page and the
  judge page share)
- Order proofs: `packages/shop/src/proof.ts` (a published proof's schema
  and its strict reader; imports nothing, because the browser bundles it),
  `packages/shop/src/publish.ts` (makes proofs from the shop's answer; Node
  only), `scripts/proof.ts` (`npm run proof:publish`; `deploy/PROOF.md` is
  the operator's way from a shipped order to a proof on the site),
  `web/lib/proofs.json` (the published list, written by that command),
  `web/lib/proof.ts` (the check of one proof against the ledger, and the
  public receipt; pure but for the injected reads),
  `web/components/proof.tsx` and `proof-receipt.tsx` (the page at
  `/proof/`), `packages/release/src/ledger.ts` (what a contract runs, read
  with the RPC alone, shared with the browser)
- `scripts/recovery.ts` — a receiver outage replayed locally, no network;
  with `--write` it records the lab's scenarios (`npm run trace:recovery`);
  with `--recording <file>` the ledger part is a real payment from that
  recording (`npm run demo:recovery:testnet`, `npm run trace:recovery:testnet`)
- The integration playground: `examples/integration/` (seven steps from an
  invoice to a fulfilled order, one file each, and `simulation.ts`, which
  runs them against a vault made of fixtures and the service's delivery
  engine), `scripts/integration.ts` (`npm run demo:integration`; with
  `--write`, `npm run trace:integration`), `web/lib/integration.ts` (the
  recording's schema, its strict reader and the replay's model; imports
  nothing, because the browser bundles it), `web/lib/integration-run.json`
  (the recording), `web/components/integration.tsx` (the replay in the
  guide's playground section)
- `scripts/dev.ts` — web app plus reconciler service plus demo shop
- `scripts/rent.ts` — what a vault's storage costs and how long it is paid
  for; with `--send` it extends and tops up from the testnet faucet

## Quick check

```sh
npm install
npm run demo        # full flow on testnet, about two minutes, needs no keys
```

The demo exits non-zero if any step gives an unexpected result.

For the web app: `npm run dev`, then http://localhost:5173/dashboard/, or
http://localhost:5173/shop/ for a whole order from checkout to download (the
shop needs about a minute to set itself up on the first run; its state is in
`.waybill/shop/`). It needs no wallet extension; pick the testnet demo wallet. `npm run build`
writes the static site to `web/out/`. `npm run typecheck` checks the web app
with tsc (`next build` skips type checking: it cannot load TypeScript 7).

## Build and test

From the workspace root:

```sh
npm test            # TypeScript unit tests, no network
npm run typecheck
cargo test          # contract unit tests, no network
cargo fmt --all
cargo clippy --all-targets -- -D warnings
stellar contract build
```

`.github/workflows/ci.yml` runs the same on every push to `main` and every pull request, and
builds the contract and the static site. Keep the two lists in step. The
contract CI builds is not the released file: the release workflow writes
`source_repo` into the Wasm, so CI's bytes do not hash to
`PUBLISHED_WASM_HASH`. CI reports its hash and compares nothing; keep it so.

`npm run verify:deployment` reads testnet and GitHub and sends nothing;
with `--fixture packages/release/test/fixture.json` it reads no network.

TypeScript runs through `tsx`; there is no build step and imports keep their
`.ts` extension.

`stellar contract build` writes `target/wasm32v1-none/release/invoice_vault.wasm`.
Do not replace it with `cargo build --target wasm32v1-none`; the CLI applies the
flags and metadata the network expects. Rust 1.84 or newer is required.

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

- The README is for someone with a few minutes: what Waybill is, how to try it,
  how it works, what is simulated, the limits that matter. What a part does in
  detail goes into its page in `docs/`, a new limit into `docs/limits.md`, and
  the README gets a line only when a reader has to know. A test holds it to 230
  lines and follows every link between the pages.
- Every contract rule has a unit test. Add one with any new rule.
- Keep decisions pure and tested (`decide.ts`, `audit` in `verify.ts`); network
  code only fetches and submits.
- The reconciler stores nothing about payments locally. Its only state for a
  vault is the vault's cursor. The service keeps its key, its vault list, and
  per webhook the address, the signing secret and the last event delivered;
  what a webhook still owes is read from the vault's events, never queued.
  The two exceptions are written beside that checkpoint, in the same save
  that moves it: a paid event that could not be read (`parked`), and a
  stretch of ledgers nothing could show (`gap`). See `delivery.ts`.
- The waits between tries double while an event is not taken and start over
  once one is (`send` in `delivery.ts`): a new event's trouble is a row of
  its own. Do not carry a count of failures past a delivery that got through.
- The checkpoint of a webhook moves only on a 2xx, or in the save that sets
  an unreadable event aside. Never move it past an event that was neither
  delivered nor written down, and never send an event for an invoice the
  vault does not show as paid (`paidEvent` checks).
  Between passes the service holds the transfers it read after each vault's
  cursor in memory (`Carry` in `reconcile.ts`), so a pass reads only new
  ledgers. That is a cache of what the network says: it is never written to
  disk, and a pass without it must settle the same, except that it cannot see
  that the RPC left ledgers out (below).
- The service passes over several vaults at once, but every settlement goes
  through one queue (`inTurn`): they are all signed by the same account.
- A recording is for readers, never for a decision: no pass of the
  reconciler reads one, and nothing is settled because a recording says so.
  Delivery reads the service's own recording for ledgers the RPC has
  dropped, only when the recording covers every one of them, and what it
  finds there is sent only if the vault still says the invoice is paid.
  Whoever reads one believes only the RPC for the ledgers the RPC serves
  (see `snapshot` in `verify.ts` and `History.refresh`), and says so when a
  result rests on recorded events alone. `parseRecording` checks every
  field, because a recording comes from a file or a server.
  The service answers with its recording as the last round left it
  (`servedText`), also when that round found no event: a reader takes the
  ledgers `ranges` leaves out for ones nobody read.
- `fetchEvents` reads a long range several windows at a time. Keep the
  windows from overlapping, or events are found twice.
  It ends at the first answer that stops short, from a node behind the one
  that gave the height, and leaves out every event after that: the vault's
  cursor and a webhook's checkpoint must never pass a ledger nobody read.
  Carry a scan on from its `latestLedger`, never from the RPC's height.
  A page the RPC cut (`wasCut`: full, or ended for its size) is not the end
  of a window. Anyone can put more events into one ledger than fit on a page:
  read such a ledger whole (`restOfLedger`) or fail, and never leave a part out.
- A pass takes "no such invoice" and a refused `settle` for the vault's word
  only from a node that had got to the transfer's ledger (`upToDate`,
  `ContractError.ledger`). One that is behind is asked again and then stops
  the pass, or the cursor would pass a payment it never settled. Do not stop
  at every unknown number or refusal: a stray transfer would block the vault.
- A refused `settle` is not always the vault's word: a covered invoice is paid
  out in the same call, and the token can refuse that. `refusedByVault` tells
  them apart by what the vault holds as of the transfer's ledger, never by the
  error's number: both count from 1, and a token can use any. Only the vault's
  own refusal is final. The token's ends the
  pass there (`stopped`, a `PayoutRefused`): settling a later transfer would
  pass a paid invoice for good.
- A pass that cannot settle a payment returns with `stopped`; it throws only
  when the vault or its transfers cannot be read. Whoever calls `reconcileOnce`
  looks at `stopped`. The service goes on delivering webhooks then, or one
  account without a trustline would keep a shop from hearing about its other
  orders, and says in the vault's status which invoice waits.
- What a pass asks the vault must not grow with the transfers it finds
  (`Reader`): anyone can send any number of them. One question covers all
  numbers not given out, each invoice is read once, and a transfer that can
  never be settled, one of nothing among them, leaves the carry. "Unknown
  invoice" is not one of those: the number can still be given out.
- The service has no round that all vaults share: each worker takes the vault
  that has waited longest. Do not make one vault's pass wait for another's,
  and give anything a pass waits for an end: a webhook gets five seconds in
  all, however slowly the shop's server talks.
- A pass settles nothing when its answer does not join on to the ledgers read
  last. It knows those only from its `Carry`: without one it cannot tell.
  Whoever makes more than one pass over a vault makes them through `follow`,
  which hands the carry on.
- State files (`service.json`, the shop's orders and inbox, recordings) go
  through `store.ts`: written as a whole with the old file kept as `.bak`,
  and a file that does not read stops the start. Do not add a fallback to
  an empty state.
- The shop answers a webhook 2xx only after the change is on disk. Change
  the books through `commit` in `shop.ts` (copy, write, then swap); do not
  mutate them and save afterwards. An order's right to its file is its one
  `fulfilledAt`; do not add a second place that grants one.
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
- The shop's orders file stays a bare list of orders, which the version
  before it also reads. New kinds of record go in a file of their own.
- A test of recovery reads the state back through a new server or engine,
  not through the object that wrote it, and moves a clock instead of
  sleeping. Its requests each get a connection of their own
  (`Connection: close`): a server restarted on the port it had is otherwise
  handed a request on a connection kept open to its old self, which fails
  with ECONNRESET about half the time.
- The lab restarts a shop and a sender as new objects inside its own
  process, so its recordings cannot show state that a module keeps between
  them. `packages/shop/test/restart.test.ts` plays the outage and the lost
  answer with every restart a new operating-system process
  (`restart-process.ts`), ended without warning, and reads the counts from
  the files. Keep it passing when the way state is stored or read back
  changes, and say of a recording that the shop and the sender were
  restarted, never that processes were. A process the test starts is ended
  by the test, and every wait in it has a limit: it must fail, not hang.
- The recovery lab replays a recording and nothing else.
  `web/lib/recovery-trace.json` is written by `npm run trace:recovery` and
  `web/lib/recovery-testnet.json` by `npm run trace:recovery:testnet`,
  never by hand, and a test compares each with a fresh run: after a change
  to the delivery engine or the shop that changes what happens, make both
  again.
  Every number on the page is read from the recording at the step shown. Do
  not add a count, a status or a success that comes from a timer or a
  constant, and do not copy what the engine or the shop decides into the
  page: `web/lib/recovery.ts` moves through steps and nothing more.
- A recording is public. It holds counts, statuses, amounts and times on
  the lab's clock, and `parseTrace` refuses any field it does not know, so
  no key, signature, header, body, order id or file address can ride along.
  A version 2 recording's ledger is `"fixture"` and the page says so; it
  never claims a network.
- A version 3 recording (`web/lib/recovery-testnet.json`, written by `npm
  run trace:recovery:testnet`, never by hand) replays one real payment. Its
  `source` holds only that payment's public facts (transactions, ledgers,
  event ids, amounts, the input recording's SHA-256 and ranges, the proof of
  the same invoice): never the payer, the payout address or any XDR. Only
  `checkRecordedPayment` makes those facts, from a recording it has read
  with the SDK's parsers and held against one paid invoice whole (vault,
  network, opening, every counted transfer by its mux id, asset and amount,
  the settlement that points at it, the paid event in the same transaction,
  one range read in full, no event twice, and the published proof of the
  same invoice). That is a check of a copy against itself, and of its paid
  event against the proof's: it reads no network and cannot tell a true
  copy from a consistent forgery (a changed transfer hash passes, and a
  test says so). Call a recording checked for consistency, never verified.
  The copy in `history/replay/` is named by its SHA-256 in
  `replay.test.ts`; before another recording is replayed, make it from the
  RPC (`npm run record`) or hold it against the RPC, and note when.
  `parseTrace` holds every scenario against them, and offers
  a recorded payment only the scenarios about delivery. The input
  recording stays a file of its own (`history/replay/`), apart from what the
  run made, and the trace never takes the real shop's record: the shop in
  the run is a new one with no order until the lab places one.
- A recorded payment is labelled "Recorded testnet payment · Simulated
  merchant outage" wherever it is shown, in every scenario, with the
  scenario's fault named beside it (the lost answer, for the duplicate), and
  its explorer links are for its own transactions and its vault only. The
  page says where testnet's part ends (the paid event) and that the shop,
  its order, every request and the fault were simulated. A repeat is shown
  as sent by the lab (`lab.try.repeat.lab`): the sender did not send it and
  no network brought it. A trace
  that says its outage happened on testnet (`controlled-testnet`) is refused
  until there is an experiment that recorded the payment, the outage and the
  shop in one run (`deploy/OUTAGE.md`); two runs that happen to sit side by
  side are not one.
- An order has one model, `modelOf` in `web/lib/order.ts`, and both of its
  views take that model and nothing else about the order's state. Do not
  work a status out in a view, and do not give one view a fact the model
  does not hold. What only one caller has (a pay button, explorer links,
  the webhook as it arrived) goes in through a slot.
- The model joins a ledger reading and a shop record only when network,
  vault and invoice all agree; a reading of anything else is dropped and
  reported as `other-invoice`, never shown. Whether the file is released
  comes from the shop's record alone (`access`): no ledger status, however
  paid, may open it. With no ledger reading, only an event on the shop's
  disk says the invoice was paid.
- The order page keeps the shop's answers through `receive`, which ignores
  an answer for another order than the one on screen, and each order is
  rendered under its own `key`. Opening or refreshing an order's page only
  reads; `placeOrder` is called from the buy button's handler and nowhere
  else. A link may choose the currency (`?currency=XLM`, through
  `currencyFrom`) and nothing more.
- In a replay the customer's download is drawn switched off and is not a
  link (`replay` on `CustomerView`). Only a live order the shop has
  released gets one. The customer's view names nothing of the shop's own
  (webhook, deliveries, payout, fee), and the merchant's view of a live
  order reads only the fields listed in `PublicOrder`, which the shop tells
  any holder of the order's link. The hosted pay page shows none of it.
- A published proof is public and is made on purpose. `publish.ts` picks
  every field by name; nothing of an order is copied over as a whole, and
  `parseProofs` refuses a field it does not know. A proof never holds an
  order's id, the address of a file, a signature, a webhook's body or a
  payer's address. Its id is a one-way hash of the order's id; do not add a
  way from a proof back to an order, and do not make the shop's server
  publish by itself.
- `web/lib/proofs.json` is written by `npm run proof:publish`, never by
  hand. A test makes the simulated example again and compares it with the
  file: after a change to the engine or the shop that changes what happens,
  run `npm run proof:publish -- --fixture`.
- A real order's proof is made into a private copy of the list (`--state …
  --out`, run with node and tsx rather than npm, which prints and logs a
  script's arguments, the order's id among them), checked with `--check`
  (the page's own `checkProof`, reading the RPC alone; it exits 1 while `holdsOf` names a reason:
  a difference, an unpaid invoice, a ledger not read whole or live, a
  merchant's record that does not agree), and brought into the site's list
  with `--take --from`, which reads and writes through `parseProofs` and
  `proofsText` (`deploy/PROOF.md`). `publishProblem` refuses an order whose
  stored paid event names another vault, invoice, asset or amount than its
  state: orders do not record their vault. A state file that does not read
  is refused with a message of the command's own, never the parser's,
  which quotes the text around the fault.
- The proof page judges three layers apart (ledger, merchant record,
  deployment) and never merges them into one verdict. One confirmed
  difference is `MISMATCH` whatever else agrees or is missing; a check that
  rests on a recording caps its layer at `PARTIAL`; `VERIFIED` is for
  evidence read from a network, and a fixture that agrees is a "Fixture
  match". A proof of one invoice is not an audit of its vault.
- What the proof page draws, prints and exports is one `PublicReceipt`, made
  field by field in `receiptOf`. Give `ReceiptView` nothing else: a fact
  that is not in the receipt is not on the page, the order's steps included
  (`timeline`, null when the invoice was not read, so the shop's word never
  marks a ledger step done). A simulated proof names no transaction, gets
  no explorer link, and its receipt says `MATCH` where it agrees, never
  `VERIFIED`.
- The merchant's layer is held against the vault's own paid event: its
  transaction, its event id (of a fixture, which keeps none, its ledger
  only), its ledger and its time. When that paid event was read from a
  recording, the checks that rest on it carry the source `recorded`, so the
  layer is `PARTIAL` at most, like the ledger's. Each check's source follows
  its own events: `loadInvoiceEvents` says in `reading` which events and
  transfer ledgers came from the recording, the RPC's window, what came of
  the recording (`ArchiveState`) and the ledgers nobody read (`gaps`). A
  loader that fails, or a recording that does not decode, counts as none,
  and what the RPC served is kept. A read without `reading` (a fixture, an
  older caller) is taken whole. `loadInvoiceEvents` calls an invoice's
  events whole only when what was recorded and what the RPC serves run on
  without a gap from its creation, and counts a ledger as read only when the
  RPC still served it.
- A layer that is not verified says why on its card, from the receipt
  alone (`partialReasons`). The ledger shows as read from testnet and the
  merchant's record as a dated snapshot (`stampOf`). A check resting on the
  recording is labelled the service's recording, never a replay. No page
  line says when the RPC will drop anything; estimates live in
  `deploy/PROOF.md`. The receipt is `waybill-public-receipt/3`.
- The proof page only reads. The id from the link goes through
  `proofIdFrom` and is looked up by exact match in the bundled list; it is
  never shown back and never put into a request.
- The judge page names a proof for what it is (`kindOf`): "Verify an
  order" and "Completed order proof" only for a shipped order of the
  shop's read from a network, "Verify a payment" and "Payment proof" for a
  proof of the ledger alone, and a simulation as one. `featured` takes only
  proofs on the network the site reads, and ranks the demo shop's vault
  (from the manifest) first, then the newest payment (for payments alone
  the later invoice of the same vault), then the id. Its words are
  `WORDS` in `judge.ts`, one set per kind, and a set for no proof at all.
  The known limit about published proofs is part of those words
  (`limitOf`): it is chosen by the same proof as the way in, never written
  as one fixed sentence, so the top of the page and its foot cannot say
  different things.
- The judge page's first screen is the buyer's problem and a still from the
  recovery lab's opening (`openingOf`): read from the recording the lab
  opens with (the same `shelfOf` as the lab, so a recorded testnet payment
  first), under that source's own label, and drawn only when the opening
  step has the invoice paid, no right to the file, the file answering 402
  and the event owed. Its counts are the recording's last step. Then the
  ways in, in this order (`tourOf`): the recovery demo, the proof (named by
  `WORDS`), live checkout, and after them the playground; the first is the
  screen's one primary button; the cards below it use ghost buttons. The
  landing page shows the same opening and the same ways in, in the same
  order, from `homeOf` (its `tour` is `tourOf`), which its page
  (`app/(site)/page.tsx`, a server component) works out when the site is
  built; the landing component imports only the type, never a recording or
  the list. Change the order or the places in `judge.ts` and both pages
  follow; the landing page names the ways in in its own copy
  (`site-strings.ts`), and `web/test/home.test.ts` holds those words to the
  judge page's.
- The judge page adds no feature and states nothing by hand. Which proof it
  shows, the recovery figures and the release status come from
  `web/lib/judge.ts`, which reads them off the published list, the
  recording and the manifest; change those, not the page. It has no state
  called verified: while the manifest lists no release it says so, and with
  one it names the release and the command that checks it. The word appears
  only through `DEPLOYMENT_CHECK`, a record of when
  `npm run verify:deployment -- --strict` last ended VERIFIED and for which
  contracts. `checkOf` drops the record as soon as the manifest's contracts
  on a release are not exactly those, so renew it from the command's own
  output (`--strict --json`) after every change to the manifest, and never
  write one for a run that did not end VERIFIED. A CI run is a
  record of a commit and is never shown as evidence of a deployment.
- Every link on the judge page is a page the build makes or an address made
  from the manifest's repository name, and a test follows them. Do not add a
  placeholder link, a badge fetched from another host, or a button for
  something that does not exist yet: the video button is drawn only when
  `VIDEO` in `judge.ts` is set. The page promises no duration; how long the
  tour takes is measured, not written in.
- The judge page is drawn at build time and reads no address. Its only
  request after loading is the read-only check of the published proof, and
  everything else on it works with no network.
- The guide's samples that are files are listed once, in `EXAMPLE_FILES`
  (`web/lib/docs-content.ts`): the page reads its files by that list and a
  test runs the same ones, so what a reader copies is what was tested. Add
  a sample there, never as text in the page.
- A step of `examples/integration/` is what an integrator would write. It
  imports Node, the Stellar SDK, Waybill's SDK and the steps before it, and
  nothing internal; a test reads its imports, and checks that every name
  from the SDK is one the SDK exports. Only `simulation.ts` plays Waybill's
  part, and it does so with the service's own engine and signature. The
  steps have been run against the fixture vault, not against testnet: say
  so wherever they are shown, until one has been.
- The example's entitlement is also its record of what was handled: one
  write of the whole file grants it, and step 5 reads it. Do not add a
  separate list of handled events beside it, and do not answer a webhook
  2xx before the write has returned.
- `web/lib/integration-run.json` is written by `npm run trace:integration`,
  never by hand, and a test compares it with a fresh run: after a change to
  the example, the delivery engine or the fixture vault that changes what
  happens, make it again. It is public, so `recordingOf` picks every field
  by name and `parseRun` refuses one it does not know: it holds no
  signature, no secret, no payer and no transaction, and its ledger is
  `"fixture"`.
- The payloads the playground shows are sanitized and the guide says so
  next to them: they cannot be used to check a real signature. Keep that
  label, and keep the page free of anything to type a secret into or to
  send a request with. The replay moves through the recording and nothing
  more; what a request did is read off the disk before and after it.
- A copy button in the guide never fails in silence: when the clipboard is
  refused the code is selected and the reader is told (`copyText` in
  `web/lib/ui.ts`).
- A sentence on the lab's page is filled under names that say what they
  count (`arrivals`, `requests`, `inVault`), never under one two figures
  could share: `received` once meant the shop's arrivals and then the
  vault's amount, and a count was shown as money. A test draws the banner
  at every step of every scenario and reads the figures back.
- The lab and the guide speak for their replays ("the replay sends
  nothing"), not for the whole page: a host may add a script of its own to
  what it serves, as the live site's does.
- `CI_RUN` in `web/lib/judge.ts` is a record of one run, always behind the
  page that shows it. Bring it up to date from GitHub (`gh run view`), with
  the counts from the run's log, after the last change to the code has
  passed; never from a local run.
- The lab's page calls no network and keeps nothing in the browser, so it
  cannot touch a shop or another tab. `lab.ts` is Node only and stays out
  of `web/`; a test follows the page's imports to check both.
- The demo shop ships on a verified webhook and on nothing else. It never
  reads the chain to decide that an order is paid, and the shop page never
  tells it so. Its server reads `shop.json` only; the vault owner's key in
  `shop-owner.json` belongs to the set-up.
- What the shop puts into the file it ships comes from a webhook, so
  `readPaidEvent` checks every field's shape. Keep it that way when a field
  is added.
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
  only: it allows webhooks to local addresses.
- A change that loads something new in the browser (a wallet module, a font,
  an image host) must still work under the CSP in `deploy/nginx.conf`.
- `getEvents` scans at most 10,000 ledgers per request and refuses expensive
  ranges; read history through `fetchEvents`, which windows and retries. It
  keeps each event's XDR, so anything read can be recorded.
- Pages that read the query string (`pay`, `dashboard`) render inside
  `<Suspense>` and only in the browser; keep `localStorage` and `location`
  out of anything rendered at build time.
- Polling replaces state, and React keeps the DOM nodes, so a poll never pulls
  a button out from under a click. Keep form state apart from polled data.
  The wallet picker follows the same rule: the demo wallet is first
  (`pickerOptions`), what the kit finds a moment later goes below it, and the
  dialog is held by its top edge (`.picker`), because one that is centred
  slides up as its list grows.
- Every string shown in the app screens lives in `web/lib/strings.ts`, the
  landing page's in `web/lib/site-strings.ts`, both in both languages (a test
  checks the keys match); the guide's prose lives in `web/lib/docs-content.ts`.
- `next`, `react` and `react-dom` are pinned exactly. Raise them only to a
  release that the Next.js/React security advisories name as patched.
- No Next.js server features (Server Actions, route handlers, middleware):
  the site must stay a static export.
- The guide documents only what works. Anything planned goes under "Not
  available yet", and a new example is run on testnet before it is shown.
  The one exception is the integration playground, whose steps run against
  a vault made of fixtures: it is shown as a simulation and says it was not
  run on testnet. Text from the chain or a link goes into JSX as text,
  never through `dangerouslySetInnerHTML`.
- Error codes in `types.rs` are part of the interface; do not renumber them.
- A deployed vault keeps the code it was deployed with. After changing the
  contract, cut a release (`deploy/RELEASE.md`), upload the released file,
  not a local build, and put its hash in `packages/sdk/src/published.ts`
  and in `deployments/testnet.json` together (a test keeps `current` equal
  to `PUBLISHED_WASM_HASH`); older vaults will not have new functions, so
  the SDK must cope with their absence (see `Vault.invoicer`).
- The deployment manifest holds only what was read from a release or the
  ledger. An unknown value is `null`, never a guess, and an entry is never
  removed while its contract is on the network. A build made outside the
  release workflow is `unattested` for good.
- In `verify:deployment` a layer that could not be read is BLOCKED, never
  PASS, and the word VERIFIED is for evidence read from a network: a
  fixture can only match. Who built a release is taken from the
  certificate `gh` checked, not from the statement, which the workflow
  writes itself. Do not call a build reproducible: nobody else has rebuilt
  it.
- gh ends with 1 for every failure, so in `verify:deployment` its exit code
  means a refusal only after `ghCapability` has seen `gh attestation verify
  --help` list every flag in `GH_FLAGS`, and only when `ghVerdict` finds
  nothing in the output saying gh never reached the evidence (a sign-in, a
  usage error, a failure to fetch Sigstore's roots, a bundle it cannot
  read). Those, a missing or unstartable gh, a timeout, an exit with no word
  but what it loaded, and output it cannot read are BLOCKED with a `fix`;
  every other non-zero exit, said in words, stays a FAIL. A new flag in the call goes
  into `GH_FLAGS` with it. Tests give gh's answers through a `Runner`; none
  starts gh or reaches a network.
- `release.yml` pins every action to a commit resolved from the release
  named beside it; do not write one from memory. The job that builds has
  no right to write or sign, and the job that signs runs nothing from the
  repository. Keep its compiler and CLI the same as `ci.yml`'s.
- Never start a scan for token transfers over the RPC's whole history for a
  vault that has no invoices; it takes minutes. `reconcileOnce` returns early
  in that case.
- No secrets, private keys or `.env` files in the repo.
- Every contract call goes through `Chain.submit`, which alone knows what to
  do with a fee past `MAX_PLAIN_FEE` (429 XLM, all a transaction's fee field
  holds): it wraps the transaction in a fee bump from the same account. Never
  on the public network, where that is real money. A `Signer` is then asked
  twice and returns the kind of transaction it was given; the demo wallet
  asks its user about the payment only, since a fee bump moves nothing else.
- The vault carries its own instance and code on below 29 days
  (`TTL_THRESHOLD`), at the cost of whoever calls it next. `rent.ts` does it
  before that, with money from the testnet faucet. It needs no key, and must
  not be given one.
- Compute transaction time bounds from the ledger close time, not the local
  clock.
