# A controlled outage on testnet

Not recorded. `npm run demo:outage` does the experiment itself, live and in
one run on Stellar testnet, with a vault, a shop and a service made for the
run: an order is paid while the shop's server is closed, the service's tries
find nobody, the shop's server and a new service are started again, and the
order gets its one right to the file. It keeps no record: its files are
deleted at the end, and what stays is the transactions and what it printed.
This page is the operator's way to a run that **is recorded**, so that the
ledger's, the sender's and the shop's side can be traced together by someone
who was not there.

Until such a recording exists and has been reviewed, the recovery lab shows
only what it has: a real testnet payment read from a recording, replayed through
an outage simulated on one machine ("Recorded testnet payment · Simulated
merchant outage", `npm run trace:recovery:testnet`). The lab's reader
refuses a recording that claims a controlled outage on testnet
(`controlled-testnet` in `packages/shop/src/trace.ts`). Two runs that happen
to sit side by side, such as a normal purchase and a local replay, are not
this experiment.

Neither is the switch on the demo shop's order page, which takes the live
shop's server offline for one order on testnet (`POST
/shop-api/orders/<id>/outage`). It makes a real outage of a real order, and
anyone can: but it covers that order only, ends after three refusals, restarts
nothing, and leaves no record that a reader could check. A visitor who tries it
has seen it for themselves. Nothing of it may be shown to another as a recorded
run.

## What it needs, each asked for separately

- Permission to send testnet transactions: deploying a test vault from the
  release, opening an invoice, paying it from a test wallet, and the
  reconciler's settlement.
- Permission to run a second reconciler service and a second shop, on a
  machine of their own or on one machine's loopback. **Never** the public
  `waybill-service` or `waybill-shop`, their state (`/var/lib/waybill*`),
  their keys or their vaults, and never the live site.
- Permission to keep, and later to publish, what the run records.

Nothing here touches a real customer, and nothing needs mainnet.

## Before the run

1. Write down, in UTC: the permission's words and scope, the operator, the
   machine, and the commit of this repository that is run.
2. Make a vault for the experiment from release v0.1.0
   ([`RELEASE.md`](RELEASE.md)), with its own owner, reconciler and
   checkout keys, all testnet only. It is not the demo shop's vault. Note
   its id and the release hash it runs (`npm run verify:deployment` reads
   it).
3. Make empty state folders for the service and the shop (mode 0700), on
   the experiment's machine only. They will hold keys and the webhook's
   secret.
4. The outage is made by a door in front of the test shop, as the lab's is
   (`packages/shop/src/lab.ts`): a local proxy that can answer 503 without
   passing the request on. The shop itself is not switched off. No command
   in this repository runs the door against testnet yet; writing that
   harness is part of the experiment and is reviewed before it is run.
5. Check the clock against the network: time bounds come from a ledger's
   close time, never from the machine's clock.

## The run

Give the run a random id and write every record under it.

1. Start the test service and the test shop on their own state, with the
   door answering 503.
2. Place one order at the test shop and pay its invoice from the test
   wallet. Record the order's public facts only (invoice number, amount,
   asset), never its id.
3. Let the service settle the payment. Record the opening, payment and
   settlement transactions, their ledgers, and the paid event's id.
4. Let the sender try. The door answers 503 twice; record each request's
   UTC time and the status the sender saw.
5. Stop and start both the service and the shop on the same state.
6. Open the door. The next try gets through with 204; record it.
7. Bring the same signed request through the door three more times, within
   the signature's five minutes. Record each answer.
8. Start the shop once more and read its orders file: one shipped order,
   one right to the file. Record the counts only.
9. Record the vault's events (`npm run record -- --vault <id> --out
   <private file>`) and the file's SHA-256.

Stop at once, and record why, if: a request is answered 2xx while the door
is closed; the order has a second right to its file; anything is sent to an
address that is not the experiment's own; the public service or shop shows
the experiment's vault or order; or the run takes longer than 30 minutes.

## After a stop

1. Stop the experiment's service, shop and door; nothing else is touched.
2. Write down, in UTC, the step it stopped at, why, and what each side last
   held (counts only).
3. Do not try again on the same state. If the stop was for time alone, or
   for a 2xx through a closed door, and its cause is written down, the paid
   order may be finished for the record: start the shop on its state with
   the door open, let the service deliver, and record that as part of the
   stopped run, never as a new one. After any other stop (a second right,
   anything sent elsewhere, the public service or shop showing the
   experiment) nothing is started again: the state is kept for review.
4. A new attempt is a new run: a new run id, new state folders, a new order,
   and the permission read again for it.

## After the run

- Stop the experiment's processes. Keep the private records, mode 0700,
  until they are reviewed.
- Delete the state folders once the counts and the recording are exported:
  they hold keys and the webhook's secret. Never commit a state file, a key,
  a signature, a webhook's body, an order's id or a file's address.
- The test vault stays on testnet; a contract cannot be removed. Whether it
  is listed in `deployments/testnet.json` is decided with the publication
  below, not here: that file feeds the public judge page.

## Before anything is published

A run like this can be shown only once a reviewed format joins its three
records (the ledger's, the sender's and the shop's) under its one run id,
and its reader checks that they agree: the same vault, invoice, paid event
and transactions, the requests in order, and one right at the end. That
format does not exist yet. Publishing it is a separate decision, with its
own permission, and the lab's label for it would be "Stellar Testnet ·
Controlled outage · Recorded replay". Listing the test vault in
`deployments/testnet.json`, if it is wanted, belongs to that decision, with
values read from the ledger and the release as
[`RELEASE.md`](RELEASE.md) describes for a deployment. Until then nothing on
the site shows a recorded outage as one that happened on testnet.
