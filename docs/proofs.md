# Order proofs

Part of [Waybill](../README.md).

`/proof/?id=<public id>` shows what anyone can check about one order, without
a wallet. It is for a judge or a customer who wants to see that an order was
paid and settled, not take the shop's word for it.

A proof names one invoice (network, vault, number, asset) and carries the
shop's own record of the order. The page reads the ledger's side again on
every visit and on every press of **Verify again**: the invoice as the vault
stores it, the events about it, the fee rate, and the code the vault runs. All
of it is read-only from Stellar testnet; nothing is sent or signed, and the id
in the link is never put into a request.

The published record is on the screen at once, under a line that calls it that
and says nothing in it has been checked yet; no verdict stands beside it. When
the read ends, a few seconds later, its result takes the record's place, with
one sentence over it ("14 of 15 checks verified in your browser. The one left,
the release's signature, needs the command line"). A reader without scripts
finds the records and the command that checks each one.

What it shows, each with where it was read from:

- **Invoice evidence**, **customer payment** (every counted transfer, with its
  transaction), **merchant payout**, **protocol fee** and the **settlement
  transaction**, from the ledger. Amounts are the ledger's own whole numbers,
  never rounded through a floating-point number.
- **Webhook acknowledgement** and **product entitlement**, from the merchant's
  record. A right to the file is shown as granted only when the event the shop
  acknowledged is the vault's own paid event for that invoice. When the paid
  event the record is held against was read from the service's recording, the
  merchant's layer is `PARTIAL` too, like the ledger's; the invoice's opening
  or a payment taken from the recording does not touch it, because each check
  takes its source from its own events. The event is held to the vault's own
  by transaction, event id, ledger and time.
- **Deployment provenance**: the code the vault runs against
  [`deployments/testnet.json`](../deployments/testnet.json), through the same
  `judge` that `npm run verify:deployment` uses.
- **Verification coverage**: every check, whether it agrees, differs or could
  not be made, and why.
- **The same transactions on Horizon**, Stellar's other public server for
  testnet, which nothing of Waybill's runs: that each succeeded, in which
  ledger and when, and what it moved. The RPC drops an invoice's events after
  about a week and Horizon keeps its transactions, so this is what still
  speaks for an older payment beside the service's recording. Horizon does not
  keep the vault's own events, so it cannot make the checks above, and what it
  confirms raises no verdict. A difference it shows is a `MISMATCH` like any
  other, and so is its own word that there is no such transaction, when its
  history covers the ledger the receipt puts it in; it is asked twice before
  the page says so. A "not found" that is not Horizon's own, or of a ledger
  outside its history, is no answer. An event that the RPC gives without its
  transaction counts as not checked, because Horizon could not be asked about
  it.

**Change one digit and check again** is a control: does this page notice when
something is wrong? It changes one digit of the amount in the merchant's
record, runs the same check over the same reading, and says what came of it,
which is `MISMATCH`. It is labelled a control as long as it is on the screen.
What Horizon said weighs beside the control what it weighs beside the proof,
and **Download JSON** and **Print** are dimmed: a control can be neither
exported nor printed.

Three layers are judged apart, and none stands in for another: the ledger, the
merchant's record, the deployment. Each gets one of four words. `MISMATCH`
when something that was read differs from what is claimed, and that outweighs
everything that agrees or is missing. `PARTIAL` when nothing differs but not
everything could be checked, or part of it rests on a recording of events the
RPC no longer serves. `UNAVAILABLE` when nothing could be checked. `VERIFIED`
only when everything was read and agrees. A layer that is not `VERIFIED` says
why on its card: which ledgers came from the service's recording, which nobody
read (a gap), that the recording could not be had, or that the release's
signature is the command's to check. The ledger is shown as read from testnet,
with the time, and the shop's record as a snapshot, with the time it was
copied. A check of one invoice is not an audit of the vault, and is not
presented as one: the reconciler's `audit` is run over that invoice's own
settlements and the transfers they point at. It goes by the same rules, so a
payment that was counted although it was sent before the invoice was opened is
a `MISMATCH` here too.

Three proofs ship with the site:

- **An order of the live demo shop**: the Shipping icon set, bought for 2.00
  test USDC in the shop's vault on release v0.1.0 (invoice 1 of `CAI7…FNM5`,
  paid and shipped on 21 Dec 2026; its three transactions are in
  [status.md](status.md#the-live-demo-shop)). Its merchant record was copied
  from the shop's state that day, the way
  [`deploy/PROOF.md`](../deploy/PROOF.md) describes, and checked against the
  ledger before it was published: the paid event the shop stored is the
  vault's own, and the order has one right to its file. The judge page
  features it. Its ledger side reads `VERIFIED` while testnet's RPC still
  serves the invoice's events from its opening (estimated from the window the
  RPC reported on 21 Dec 2026, 120,960 ledgers: until about 28 Dec 03:31 UTC;
  an estimate, not a promise of the network). After that the page takes what
  the RPC dropped from the service's recording and says `PARTIAL`, naming on
  each layer which ledgers came from the recording and which nobody read; the
  merchant's layer stays `VERIFIED` only while the paid event itself is still
  served. The transactions stay on Horizon, and the page says that they agree.
  The address of the proof does not change.
  [`deploy/PROOF.md`](../deploy/PROOF.md) has the table.
- A **simulated example**: a payment in two parts, made by running the
  delivery engine and the shop's server over a vault of fixtures. It is
  labelled a simulation, names no network and no transaction, and its verdict
  reads "Fixture match", never "Verified".
- **Invoice #1 of the example vault on testnet**, a proof of the ledger alone.
  No shop order stands behind it, so the page says nothing about a webhook or
  a right to a file, and the merchant's card says that no record was
  published, with no verdict on it.

Publishing is a decision, so it is a command the shop's operator runs, never
something the server does by itself. [`deploy/PROOF.md`](../deploy/PROOF.md)
is the way from a shipped order to a proof on the site: made in a private copy
of the list, checked against the ledger, read, and only then brought into the
site's list.

```sh
npm run proof:publish -- --fixture                         # the simulated example, made again
npm run proof:publish -- --ledger --vault <C…> --invoice 1 # an invoice with no shop order; reads testnet
node node_modules/tsx/dist/cli.mjs scripts/proof.ts --state <folder> --order <id> --out <private list>
                                                           # a shipped order, from the shop's own files;
                                                           # without npm, which prints and logs the order's id
npm run proof:publish -- --check <proof id> --out <list>   # the page's own check, on the RPC alone; exits 1 if it
                                                           # should not go out: a difference, an unpaid invoice, a
                                                           # ledger not read whole
npm run proof:publish -- --take <proof id> --from <list>   # one proof into the site's list, through the reader
npm run proof:publish -- --remove <proof id>
```

`--state` refuses an order that is not shipped, and one whose stored paid
event names another vault, invoice, asset or amount than the state: a
`shop.json` of one set-up beside the orders of another. A state file that does
not read is refused without a line of it being printed.

A proof's id is a one-way hash of the order's id. It opens the proof and
nothing else: no order, no file and no pay link can be reached with it. A
proof carries no order id, no address of a file, no signature, no webhook body
and no payer's address, and the reader refuses any field it does not know.
**Download JSON** and **Print** give the same facts as the screen, the order's
five steps included: all three are drawn from one object,
[`PublicReceipt`](../web/lib/proof.ts) (`waybill-public-receipt/4`). Its
`reading` holds the ledgers the RPC was read over, what came of the service's
recording, the ledgers nobody read, and when the shop's record was copied.
Version 4 added `horizon`, what Horizon said, `coverage.horizonDiffers`, on
how many of the transactions it contradicts the receipt, and the settlement's
ledger. A line of `horizon` that differs names the fact in `differs`
(`result`, `ledger`, `time`, `amount`, `fee` or `missing`), with both sides
in `expected` and `found`. Of a simulation the file says `MATCH`, as the page
does, never `VERIFIED`, and the steps are drawn only when the invoice was
read: the shop's word does not mark the ledger's steps done.
