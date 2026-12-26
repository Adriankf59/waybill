# Replaying an outage: the terminal and the recovery lab

Part of [Waybill](../README.md).

A replay needs no network and plays the same way every time. For an outage
that happens on testnet while you watch, press **Run the outage for me** in
the [demo shop](shop.md), or run `npm run demo:outage`
([running.md](running.md#the-demo-one-command-node-only)).

## In the terminal

`npm run demo:recovery` replays an outage on one machine, with a vault made of
fixtures and a clock moved by hand: the receiver answers 503 twice, shop and
sender are both restarted in between, the third try gets through, the same
request arrives three times more, and the order ends with one right to its
file. It is labelled a simulation, because its ledger is one; the delivery
engine and the shop's server in it are the real ones.

`npm run demo:recovery:testnet` tells the same outage around a real payment:
the demo shop's first order on release v0.1.0 (invoice 1 of vault
`CAI7…ODFNM5`, 2 USDC on Stellar testnet), read from a copy of the service's
recording of that vault in [`history/replay/`](../history/replay/). The
recording is checked before it is used
([`packages/shop/src/recorded.ts`](../packages/shop/src/recorded.ts)): the
transfer to the invoice's address (ledger 6360051), the settlement that points
at it and the paid event in the same transaction (ledger 6360053), all in one
stretch of ledgers the recording read in full, and the same paid event as the
published proof of that order. That is a check of the copy against itself and
against the proof's paid event. It reads no network, so it cannot tell a true
copy from a consistent forgery: nothing offline says where the transfer's or
the opening's transaction hash came from. The copy replayed here is named by
its SHA-256, which a test pins; what proves it is testnet itself, through the
explorer links on the page, the published proof's page, or the RPC for as long
as it serves those ledgers. Testnet's part is the invoice's opening, the
payment, its settlement and the paid event. Everything else is this machine's:
a new shop with no order until the replay places one for that invoice, the
sender, the 503s, the restarts, the repeats and the clock. After the repeats
the shop's server starts once more and reads its files, and the recording
keeps what it found (6 requests, 4 arrivals, 1 right). It is labelled
**Recorded testnet payment · Simulated merchant outage**. The real shop had no
part in the outage, and its own record of the order is the published proof.

In both replays a restart is a new server and a new engine started inside the
lab's one process, on the same files, and the repeats are sent by the lab.
[`packages/shop/test/restart.test.ts`](../packages/shop/test/restart.test.ts)
plays the outage and the lost answer once more with every restart a new
operating-system process, ended without warning: three shops and three senders
over one state folder for the outage, with the counts read from the files (6
requests, 4 arrivals, 1 right; 2, 2 and 1 for the lost answer).

## The recovery lab

The same run can be stepped through in a browser at `/recovery/`, with no
wallet and no ledger: a customer has paid, the shop has not been told, and the
buttons take it from there. At every step the page shows the order in the same
customer view and merchant view as the demo shop's order page, fed from the
recording instead of a live order. In a replay the download is drawn switched
off: there is no file to serve. The page opens on the story and the buttons
that move it, under one label for what is real and what is simulated, with
both views right below them; the other scenarios, the switch between the two
sources and all there is to say about the recording come after.

- **Resume delivery** plays the sender's retries, the restart and the delivery
  that gets through, then starts the shop's server once more to show that the
  one right to the file is on disk.
- **Replay notification 3 times** plays every recorded repeat, one per beat,
  so two presses take the order from Locked to the end of the recording.
- **Replay notification** brings the same request again, one recorded repeat
  at a time. The shop counts it, answers 204, and still holds one right.
- **Reset** goes back to the opening step. Arrow keys step back and forward.

The lab opens on the recorded testnet payment; **Simulated ledger** switches
to the fixtures, and back. The recorded payment has two scenarios, the shop
offline and the duplicate notification. A panel names what testnet's part is
(the invoice, the payment, the settlement, the paid event, the recording's
digest and the ledgers it holds), with an explorer link for each transaction
and a link to the published proof of the same payment. When its recording
cannot be read, the page says so and shows the fixtures alone.

Seven scenarios were recorded, each on its own. Three are about delivery: the
shop offline (two 503s, then recovery after a restart), a normal checkout, and
a duplicate notification (the shop takes the event, its answer is lost, and
the sender has to send again). Four are about the payment: paid in two parts
(the first releases nothing and sends nothing), paid for another amount than
the shop asked (the shop takes the event, holds the order for a person and
releases nothing), paid after the invoice expired, and paid after it was
cancelled (neither payment is counted, and no event is ever owed).

The page replays a recording,
[`web/lib/recovery-trace.json`](../web/lib/recovery-trace.json), and shows
nothing it does not hold. The recording is made by running the delivery engine
and the shop's server and asking each side, after every step, what it has: the
shop over its API, its orders file read back from disk, the sender's engine
and state file. No key, signature, body, order id or file address is in it.

```sh
npm run trace:recovery            # record the seven scenarios again
npm run demo:recovery -- --scenario mismatch    # tell one in the terminal
npm run trace:recovery:testnet    # record the recorded payment's two scenarios again
npm run demo:recovery:testnet -- --scenario duplicate
```

The recorded payment's replay is a file of its own,
[`web/lib/recovery-testnet.json`](../web/lib/recovery-testnet.json)
(`waybill-recovery-trace/3`). It carries the payment's public facts (the
transactions, ledgers and event ids, the amounts, the recording's SHA-256 and
the ledgers it holds) and nothing of the payer or the shop. Its reader holds
every scenario against those facts: an order for another invoice, amount or
currency, a payment that is not the recorded one, or a step that does
something to the invoice the recording does not show is refused, and so is a
trace that claims a controlled outage on testnet, which needs one experiment's
own record of the payment, the outage and the shop together (see
[`deploy/OUTAGE.md`](../deploy/OUTAGE.md)).

A test records them afresh and compares the result with the file, so a change
to the engine or the shop that changes what happens fails until the recording
is made again. What is simulated is said on the page: for the fixtures'
scenarios the ledger (a vault made of fixtures, not Stellar testnet), and for
both sources the shop's side (a new shop on one machine), the faults (a door
the lab puts in front of the shop) and the clock (moved by hand, so the times
show the sender's waits and measure nothing). To make a payment on testnet
yourself, use the demo shop ([shop.md](shop.md)).
