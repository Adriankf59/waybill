# Checking it yourself

Part of [Waybill](../README.md).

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
add up. Anyone can run it against anyone's vault.

`WAYBILL_RPC_URL` and `WAYBILL_NETWORK_PASSPHRASE` select another network; the
default is testnet.

## Recordings: history older than the RPC serves

The RPC keeps about seven days of events. After that a vault still says which
invoices are paid, but the events that show how are gone from the RPC. A
recording made while they were served keeps them: every event with its
transaction hash, its topics and value as XDR, and the ledger ranges that
were read in full.

```sh
npm run record -- --vault <contract id>                  # writes history/<contract id>.json, or carries it on
npm run verify -- --vault <contract id>                  # uses that file for what the RPC no longer serves
npm run verify -- --vault <contract id> --no-recording   # what the RPC alone shows
```

[`history/`](../history/) holds recordings of the first three vaults in
[status.md](status.md#on-testnet), made on 20 December 2026 while the RPC still
served all of their events. The reconciler service records every vault it
watches and serves the recording at `/api/vaults/<id>/history`; the dashboard,
its **Run verify** and the receipts use it for what the RPC no longer serves.

What a recording is worth. For ledgers the RPC still serves, only the RPC is
believed: a recorded event it does not show there is ignored. For older
ledgers the recording is all there is, and whoever made it could have left
events out or made some up. So a result that rests on a recording says so
(`verify` ends with "as far as the recording is true", a receipt says where
its record comes from), and every recorded event names its transaction,
which an explorer or an archive node can confirm.

## What is deployed

```sh
# which contract runs which build, read from testnet and GitHub; no key
npm run verify:deployment
# the same, ending with an error unless every layer of evidence passes
npm run verify:deployment -- --strict
# the checker itself, on made-up evidence and with no network
npm run verify:deployment -- --fixture packages/release/test/fixture.json --strict
```

[`deployments/testnet.json`](../deployments/testnet.json) lists every vault
this project deployed and the build each runs. The command reads the code
each contract's instance runs from the ledger and, for a build made by the
[release workflow](../.github/workflows/release.yml), walks back from the hash
to the commit: the code on the network hashes to what the manifest names,
that Wasm names this repository, GitHub holds a build attestation for it,
`gh attestation verify` accepts its signature as the release workflow's, and
the certificate names the manifest's commit and tag. Each layer is PASS,
FAIL or BLOCKED; one that could not be read is BLOCKED, never passed.

The signature layer needs the GitHub CLI with `gh attestation verify` and
every flag the command passes (2.87.0 is the version it has ended VERIFIED
with). gh ends with 1 for every failure, so the command first asks gh what
it can do (`gh attestation verify --help`) and gives its exit code a meaning
only after that: a gh that is missing, too old, asks to be signed in, cannot
reach Sigstore or prints what the checker cannot read leaves that layer
BLOCKED, with a line on how to fix it, never a MISMATCH; a refusal of the
evidence is a FAIL and a MISMATCH. `--strict` exits non-zero for both
([deploy/RELEASE.md](../deploy/RELEASE.md#the-github-cli)).

Today it ends with `VERIFIED on testnet`: the demo shop's vault runs
release `v0.1.0`, which the release workflow built and attested and which
was uploaded as released. The four older vaults run builds no workflow
made, and the command says so: it lists them as not covered (see
[limits.md](limits.md)).
[`deploy/RELEASE.md`](../deploy/RELEASE.md) has the steps from a tag to a
verified deployment, and what an attestation does and does not prove.
