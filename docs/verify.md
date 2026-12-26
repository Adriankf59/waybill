# Checking it yourself

Part of [Waybill](../README.md).

| Question | Command | Needs |
|---|---|---|
| Is what the README cites there? | `npm run verify:evidence` | Nothing |
| Do a vault's books add up? | `npm run verify -- --vault <contract id>` | Nothing |
| Which orders were paid in a vault? | `npm run recover -- --vault <contract id>` | Nothing |
| Which build does the live contract run, and who made it? | `npm run verify:deployment -- --strict` | The GitHub CLI, signed in |

All four only read, and none asks for a key.

## What the README cites

```sh
npm run verify:evidence                # every contract, transaction and page the README links to
npm run verify:evidence -- --strict    # the same, ending with an error unless everything could be checked
npm run verify:evidence -- --offline   # the list of what would be looked up; asks nobody
```

It takes the explorer links out of [`README.md`](../README.md) and
[`docs/status.md`](status.md) and looks each one up, and prints a line for
each with who answered and what was found there:

- **Contracts** are read from testnet's RPC. One that
  [`deployments/testnet.json`](../deployments/testnet.json) lists has to run
  the build it says there. One it does not list passes only when it runs a
  build the file knows, which its line names; on any other code the line is
  NOT CHECKED, because nothing here says what it should run.
- **Transactions** come from the RPC, and from Horizon once the RPC has
  dropped them. The answer has to hash to the transaction that is cited, and
  the transaction has to have succeeded. When it names a contract, each page
  that cites it has to link to that contract, if it links to any. What it did
  is printed ("10 XLM to WAI7F…ANHLQ, invoice 3 of CAI7F…DFNM5"). Whether that
  fits the words beside the link is not checked: hold it against the line that
  cites it.
- **The live site**: each page the README sends a reader to, the service's
  `/api/info` and the shop's catalogue. A redirect is not followed: it fails,
  and the line says where it leads. Each order proof the pages link to has to
  be on the site, and the payment it names has to be what settled its invoice,
  at the time the proof gives.
- **The demo shop's vault**, against the same file and what GitHub says of the
  release, short of the signature.
- **Three controls**: a transaction, a contract and a page nobody made, which
  the same lookups have to miss. A lookup that finds those would find
  anything.

It ends with `Result: CONFIRMED` when nothing failed and everything could be
checked. That line says what is established: every id cited exists, every
transaction succeeded, and every contract runs a build the manifest knows. It
does not say that a transaction fits the sentence that cites it, nor that a
page of the site shows what it should: a page passes when it answers with a
Waybill page. A source that does not answer leaves its lines NOT CHECKED,
never passed and never failed, and the result is then INCOMPLETE. Only
Horizon's own "not found" says that there is no such transaction: the RPC
gives the same answer for one it has dropped. The signature of the release is
left to `verify:deployment`, [below](#what-is-deployed), which needs the
GitHub CLI.

## The books of any vault

```sh
# one pass; add --watch to keep running
WAYBILL_RECONCILER_SECRET=S... npm run reconcile -- --vault <contract id>

# read-only audit, no key needed; exits 1 on a mismatch
npm run verify -- --vault <contract id>
```

`verify` replays the token transfers into the vault and the vault's own
events, then checks that every settlement points at a real transfer addressed
to that invoice, in that invoice's asset, for that amount, and that the totals
add up. Anyone can run it against anyone's vault. It reads every ledger the
RPC keeps, about a week of them, which takes one to two minutes, and
[a recording](#recordings-history-older-than-the-rpc-serves) for what is older.

It also takes the transfers that no settlement counts, because a report that
was never made is not a false one. Of each to an invoice of the vault's it
says why it was not counted, by the rules the reconciler goes by, and whether
a return of its money to the sender is in view
([limits.md](limits.md#payments-and-tokens)). One that had to be counted and
was passed over is a mismatch. So is one that waits although its money has left
the vault, one that was counted after its money had gone back, and one that was
counted although it was sent before its invoice was opened. When the vault
settles payments while it is being read, the totals and the transfers not
counted are left out, and the result says to ask again.

Ledgers that nobody read are named in a note. When the settlements in view
come to what the vault says each invoice received, none is missing, and the
last line still says that the totals add up. It does not in two cases. When a
settlement is missing, the note says which invoice does not add up and that the
totals were not checked. When a transfer to an invoice was not counted, and too
little is in view to say why, a note says that. The last line is then
`No mismatches in the settlements that could be checked.`, and the exit code is
0 all the same: no mismatch was found, and one is not ruled out. A recording
that goes on to the ledgers the RPC still serves, such as the live service's
own, lets `verify` judge both.

`npm run reconcile` is one pass of the service from a terminal, with the
service's guard on what it signs and a limit on what a settlement may cost, for
one and for a day (`WAYBILL_MAX_SETTLE_FEE`, `WAYBILL_MAX_DAILY_FEES`: 50 and
200 XLM unless set). With `--watch` it leaves a settlement that fails on the
ledger alone for as long as the service does.

`WAYBILL_RPC_URL` and `WAYBILL_NETWORK_PASSPHRASE` select another network; the
default is testnet.

## The paid orders of any vault

```sh
npm run recover -- --vault <contract id>
```

lists every paid order of a vault with its amounts, its event's id and its
transaction, read from the RPC, and from `history/<contract id>.json` for what
the RPC no longer serves, and confirmed with the vault. It is what a shop's
webhook would have brought
([webhooks.md](webhooks.md#catching-up-from-the-ledger)).

## Recordings: history older than the RPC serves

The RPC keeps about seven days of events. After that a vault still says which
invoices are paid, but the events that show how are gone from the RPC. A
recording made while they were served keeps them: every event with its
transaction hash, its topics and value as XDR, and the ledger ranges that were
read in full. An event far larger than any payment's is left out and named
instead, and a recording has a size it does not grow past
([limits.md](limits.md#what-the-rpc-no-longer-serves)).

```sh
npm run record -- --vault <contract id>                  # writes history/<contract id>.json, or carries it on
npm run verify -- --vault <contract id>                  # uses that file for what the RPC no longer serves
npm run verify -- --vault <contract id> --no-recording   # what the RPC alone shows

# with the live service's recording: of a vault it watches, that is added to every minute
npm run verify -- --vault <contract id> --recording https://waybill.adrianfirmansyah.com/api/vaults/<contract id>/history
```

`recover` takes `--recording` and `--no-recording` too.

[`history/`](../history/) holds recordings of five vaults in
[status.md](status.md#on-testnet), each begun while the RPC still served all of
the vault's events:

| Vault | Last added to | Ledgers |
|---|---|---|
| The first vault, `CAT6…BNIF` | 24 December 2026, 04:15 UTC | 6250278 to 6412419 |
| The demo's of that day, `CAZW…4DQK` | 24 December 2026, 04:15 UTC | 6250470 to 6412421 |
| The one with a checkout key, `CCCJ…62NU` | 24 December 2026, 04:15 UTC | 6251151 to 6412422 |
| The live demo shop's, `CAI7…FNM5` | 24 December 2026, 04:15 UTC | 6360047 to 6412423 |
| The one whose payment had to wait, `CC6V…LR5J` | 24 December 2026, 04:15 UTC | 6399742 to 6412424 |

`verify` and `recover` pick them up by themselves and say what rests on one.
Seven days after a recording was last added to, the RPC has dropped its last
ledger too. From then on there are ledgers that neither has, and `verify` names
them, as above. Four of these vaults are quiet. In the live shop's there can be
an order in those ledgers: `verify` then says that the totals were not checked,
and the live service's recording, with the last command above, fills them in.

The reconciler service records every vault it watches and serves the recording
at `/api/vaults/<id>/history`; the dashboard, its **Run verify** and the
receipts use it for what the RPC no longer serves.

What a recording is worth. For ledgers the RPC still serves, only the RPC is
believed: a recorded event it does not show there is ignored. For older
ledgers the recording is all there is, and whoever made it could have left
events out or made some up. So a result that rests on a recording says so
(`verify` ends with "as far as the recording is true", a receipt says where
its record comes from), and every recorded event names its transaction, which
an explorer or an archive node can confirm.

## What is deployed

```sh
# which contract runs which build, read from testnet and GitHub; no key
npm run verify:deployment
# the same, ending with an error unless every layer of evidence passes
npm run verify:deployment -- --strict
# the checker itself, on made-up evidence and with no network
npm run verify:deployment -- --fixture packages/release/test/fixture.json --strict
```

[`deployments/testnet.json`](../deployments/testnet.json) lists the vaults
this project keeps on testnet and the build each runs. The command reads the
code each contract's instance runs from the ledger and, for a build made by
the [release workflow](../.github/workflows/release.yml), walks back from the
hash to the commit: the code on the network hashes to what the manifest names,
that Wasm names this repository, GitHub holds a build attestation for it,
`gh attestation verify` accepts its signature as the release workflow's, and
the certificate names the manifest's commit and tag. Each layer is PASS, FAIL
or BLOCKED; one that could not be read is BLOCKED, never passed.

**The signature layer needs the [GitHub CLI](https://cli.github.com), signed
in** (`gh auth login`), with `gh attestation verify` and every flag the
command passes; 2.87.0 is the version it has ended VERIFIED with. Without it
the command cannot end VERIFIED, and with `--strict` it exits with 1. On a
machine that has no `gh` the other layers pass and the last lines are:

```
Result: NOT VERIFIED. 1 layer could not be checked.
How to check the signature layer: Install the GitHub CLI from https://cli.github.com (2.87.0 is known to work) and run this again.
```

gh ends with 1 for every failure, so the command first asks gh what it can do
(`gh attestation verify --help`) and gives its exit code a meaning only after
that: a gh that is missing, too old, asks to be signed in, cannot reach
Sigstore or prints what the checker cannot read leaves that layer BLOCKED,
with a line on how to fix it, never a MISMATCH; a refusal of the evidence is a
FAIL and a MISMATCH. `--strict` exits non-zero for both
([deploy/RELEASE.md](../deploy/RELEASE.md#the-github-cli)).

With `gh` in place it ends with `VERIFIED on testnet`, last on 24 December
2026: the demo shop's vault runs release `v0.1.0`, which the release workflow
built and attested and which was uploaded as released. The four older vaults
run builds no workflow made, and the command says so: it lists them as not
covered (see [limits.md](limits.md)).
[`deploy/RELEASE.md`](../deploy/RELEASE.md) has the steps from a tag to a
verified deployment, and what an attestation does and does not prove.
