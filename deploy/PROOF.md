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
  `shop-orders.json`. On the server that runs the demo shop this is the
  folder in `WAYBILL_SHOP_STATE_DIR`, which only its owner may read: run
  step 1 as that user or as root. The command only reads it.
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
example `install -m 644 -o waybill "$work/proofs.json" /srv/waybill/candidate.json`.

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

The RPC serves events for about seven days. The command reads the RPC
alone; the site also asks the service for its recording of the ledgers the
RPC has dropped. Either way, a week after the payment the proof can no
longer be `VERIFIED`: the command then exits 1, and the site says
`PARTIAL` for the ledger and the shop's record, because both rest on the
recording. Publish close to when the proof will be looked at.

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
