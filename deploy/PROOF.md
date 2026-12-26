# Publishing an order proof

An order proof is what the page at `/proof/?id=<proof id>` shows about one
order of the demo shop: the invoice on the ledger, the shop's own record of
the order, and the code the vault runs. The page reads the ledger again on
every visit. The shop's record is a copy made once, on the day you publish
it, and it does not change afterwards.

Publishing is a decision. Nothing in the shop's server or in the site does
it by itself: you run the steps below, and every step that puts something
in public is marked **(you)**.

A proof carries only fields its reader knows (`packages/shop/src/proof.ts`).
It never holds the order's id, the order's link, the address of the file, a
webhook's body or signature, or the payer's address. Its id is a one-way
hash of the order's id: it opens the proof and nothing else.

## What you need

- The shop's state folder, as the server keeps it: `shop.json` and
  `shop-orders.json`, which holds the newest 1,000 shipped orders. On the
  server that runs the demo shop this is the folder in
  `WAYBILL_SHOP_STATE_DIR`, which only the shop's user may read
  (`waybill-shop` in [`README.md`](README.md#1-users-and-folders)): run step 1
  as that user or as root. The command only reads it.
- The id of a shipped order: the 32 hex digits in the order's link. It is
  private. Anyone who has it can open the order and download its file.
- A checkout of this repository at the commit the site runs, with
  `npm install` done.

## 1. Prepare the proof in a private folder

On the machine that holds the state, from the repository's root. Fill in
the two values at prompts that keep nothing: the order's id is not echoed,
and neither ends up in the shell's history. Typing `export
WAYBILL_ORDER_ID=…` would put the id there.

```sh
IFS= read -r -p "State folder: " WAYBILL_STATE_DIR
IFS= read -rs -p "Order id: " WAYBILL_ORDER_ID; echo
(
  set -eu
  set +x
  umask 077
  : "${WAYBILL_STATE_DIR:?the state folder}"
  : "${WAYBILL_ORDER_ID:?the order id}"
  work="$(mktemp -d)"
  cp web/lib/proofs.json "$work/proofs.json"
  node node_modules/tsx/dist/cli.mjs scripts/proof.ts --state "$WAYBILL_STATE_DIR" \
    --order "$WAYBILL_ORDER_ID" --out "$work/proofs.json"
  echo "Candidate list: $work/proofs.json"
)
```

This step runs the command without npm, on purpose: npm prints a script's
arguments before running it and writes them into its debug log under
`~/.npm/_logs`, the order's id with them, even with `--silent`. The other
steps name no private value, so npm is fine there.

The command runs on this machine, asks no network and sends nothing. It
refuses, and writes nothing, for an order the folder does not have, an
order that is not shipped, an order whose stored paid event names another
vault, invoice, asset or amount than the state (a `shop.json` of one
set-up beside the orders of another), a state file that does not read, and
a list it cannot read. When a state file does not read, not a line of it
is printed: such files hold keys and the orders' ids. A process's
arguments can be seen by other users of the same machine while it runs, so
run it where you are the only one, with shell tracing off.

`--out` is what keeps it private: the site shows `web/lib/proofs.json`, and
nothing else, and the command says "Not published" when it writes anywhere
else. It prints the proof's public id. Write down that id, never the
order's. The candidate list holds public fields only, but nothing in it is
public yet: keep it where you keep the folder until you decide. To hand it
to the user who builds the site, copy it readable for that user, for
example `install -m 644 -o waybill-build "$work/proofs.json" /srv/waybill/candidate.json`.

## 2. Check it against the ledger

Anywhere, with the candidate list:

```sh
npm run proof:publish -- --check <proof id> --out <candidate list>
```

This is the check the proof page makes (`checkProof`), run from the
command line: it reads the invoice, its events, the fee rate and the
vault's code from Stellar testnet, read-only, and prints the three
verdicts and every check. It exits 0 only when nothing differs in any
layer, the ledger was read whole and agrees, and the shop's record agrees
with the vault's own paid event (`holdsOf` in `web/lib/proof.ts`). Anything
else exits 1 with the reason: do not publish that proof. It writes
nothing.

The deployment's verdict stays `PARTIAL` here and in the browser: the
release's signature is not checked by this command. `npm run
verify:deployment -- --strict` checks it.

Besides the verdicts and the checks, it prints where each side was read
from: the ledgers testnet's RPC was read over, whether the service's
recording was needed, the ledgers nobody read, and when the shop's record
was copied (a snapshot, never read again). The command reads the RPC
alone: it clears `NEXT_PUBLIC_WAYBILL_API` before it loads the page's
reads, so it never asks the service for its recording, and says so. The
exit codes are as above.

### When the RPC no longer serves the payment

Testnet's RPC keeps a window of recent ledgers and drops the oldest as new
ones close. The page and the command learn where it begins from the RPC's
`getHealth` answer, `oldestLedger`, each time they read, and read events
from ten ledgers after it, clear of the edge. On 21 Dec 2026 `getHealth`
gave `ledgerRetentionWindow` 120960, about seven days at five seconds a
ledger. That number is a record of one day, not a promise: the operator of
the RPC can change it, and ledgers do not close at an exact pace. The code
goes by `oldestLedger` alone.

Once the invoice's opening is older than that, the site takes what the RPC
no longer serves from the service's recording of the vault, and only that.
What the page shows, layer by layer:

| What is still served | Ledger | Merchant record | What the page says |
|---|---|---|---|
| Everything, from the opening on | `VERIFIED` | `VERIFIED` | Read from testnet, with the time; the shop's record is a dated snapshot |
| The payment and the settlement, not the opening | `PARTIAL` | `VERIFIED` | The total rests on the recording; the ledger's card names the first ledger read and when the recording was last added to |
| The settlement, not the opening or the payment | `PARTIAL` | `VERIFIED` | As above, and the payment's transfer rests on the recording too; the settlement, the payout, the fee and the shop's event were read from the RPC |
| Nothing, and the recording reaches the RPC's first ledger | `PARTIAL` | `PARTIAL` | Every check that rests on an event from the recording says so; nothing differs |
| Nothing, and the recording stops before the RPC begins | `PARTIAL` | `PARTIAL` | As above, and the ledgers nobody read are named; the total is not checked |
| Nothing, and the recording cannot be had | `PARTIAL` | `PARTIAL` | The checks on the dropped events are not made, and the card says the recording could not be read or used: read again |
| Nothing at all (the RPC does not answer) | `UNAVAILABLE` | `UNAVAILABLE` | The read failed: read again |

In every row the page also asks Horizon about the same transactions. What
Horizon confirms raises none of these verdicts, and a difference it shows is a
`MISMATCH` ([docs/proofs.md](../docs/proofs.md)). The command does not ask it.

The deployment stays `PARTIAL` throughout, for the release's signature,
except when the RPC does not answer: then it is `UNAVAILABLE` too. When
the recording was used but lacks an event a check needs (it starts after
the opening, or holds no transfer for a payment), that check is not made
and the card says the recording does not hold every event it needs; it
never also says that no recording reaches back. A check that finds a
difference is `MISMATCH` in every row: what is missing never hides what
differs. The JSON receipt (`waybill-public-receipt/4`) carries the same in
`reading` and in each check's reason. The command exits 1 from the second
row on, because it reads the RPC alone.

For the demo shop's first order (`/proof/?id=occ6d7d8d9a61b9d7333b169c`),
which opened at ledger 6360047, was paid at 6360051 and settled at
6360053, the window seen on 21 Dec gives these **estimates**, from a
`getHealth` read at 09:28 UTC that day (latest ledger 6364345): the opening
leaves the RPC about 2026-12-28 03:31 UTC (10:31 WIB), the payment and the
settlement 20 and 30 seconds later, and the page stops reading each about 50
seconds before that, for the ten-ledger margin. They are estimates, not
times the network keeps. The proof's address does not change, and nothing
in the published list needs to: before then the page shows the first row,
afterwards a later one, depending on the service's recording.

To see each row without waiting, `web/test/proof.test.ts` (R01–R08) checks
that proof against the recording in `history/replay/` through an RPC that
serves it from a chosen first ledger, with no network. To read where the
real boundary is now, ask `getHealth` of the RPC (`TESTNET_RPC_URL` in
`packages/sdk/src/chain.ts`) and note the time in UTC, `oldestLedger`,
`latestLedger` and the window. Publish close to when the proof will be looked at.

## 3. Read what would be public

```sh
git diff --no-index web/lib/proofs.json <candidate list>
```

The difference is one proof added, or one replaced with the same id, and
nothing else. Every proof that was there is unchanged. The proof's fields
are the network, the vault, the invoice number, the asset, and the shop's
record: product, currency, amount asked, state, rights to the file,
deliveries, when the event was taken and the file released, the event's
ledger id, transaction, ledger, time, amount, net and fee, and when the
copy was made.

## 4. Put it into the site's list (you)

Only with the decision to show it. On the machine you build the site from,
with the candidate list copied there:

```sh
npm run proof:publish -- --take <proof id> --from <candidate list>
```

It reads the candidate list with the same strict reader the page uses and
writes the one proof into `web/lib/proofs.json` with the same writer; every
proof that was there stays as it was. Taken again, it replaces the one with
the same id. Do not edit or copy the file by hand. Then check it once more
where the site will read it:

```sh
npm run proof:publish -- --check <proof id>
```

## 5. Check the site

```sh
npm test
npm run typecheck
npm run build
grep -rl -- "${WAYBILL_ORDER_ID:?fill in the order id first}" web/out   # must print nothing
```

The search must run where the order's id is at hand, and print nothing.
Serve `web/out` and open `/proof/?id=<proof id>` and `/judge/`. The judge
page features a shipped order on testnet before a payment alone, the demo
shop's vault before another, and calls it a completed order proof; with a
proof of the ledger alone it says payment.

## 6. Ship it (you)

Committing, pushing and putting the site on the server are each a decision
of their own (`deploy/README.md`, "Updating"). The proof changes nothing
but the static site.

## Taking it down

```sh
npm run proof:publish -- --remove <proof id>
```

Then build and update the site. What was on the ledger stays there, and
copies of the page that others kept are out of reach.
