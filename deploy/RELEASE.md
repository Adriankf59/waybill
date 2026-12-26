# Releasing the contract

A release is one build of `invoice_vault`, made by
[`.github/workflows/release.yml`](../.github/workflows/release.yml) from a
version tag, with a GitHub build attestation over the exact file. Vaults
created from that file can be traced by anyone: from the hash on the ledger
to the workflow run, and from the run to the commit.

Two things this is not:

- **Not a check of the source.** The attestation says which workflow run
  made these bytes from which commit. Whether the code at that commit is
  right is for whoever reads it.
- **Not a reproducible build.** Nobody else has rebuilt the bytes. The same
  source built on a Windows machine has another hash than the build on
  GitHub's Linux runner, so "built from this commit" rests on GitHub's
  runner and Sigstore's log, not on a second build that agrees.

Nothing in the workflow deploys, and it holds no Stellar key. Every step
below that changes something outside this repository is marked **(you)**:
it needs your account, and nothing in the repository does it for you.

## What is where

| File | What it is |
|---|---|
| `.github/workflows/release.yml` | Builds once, attests, publishes the release |
| `invoice_vault.wasm` (release asset) | The contract. Its SHA-256 is its hash on the ledger |
| `SHA256SUMS` (release asset) | That hash, as `sha256sum --check` reads it |
| `invoice_vault.build.json` (release asset) | The build manifest: commit, ref, workflow run, and the Rust, SDK and CLI versions the Wasm itself records |
| [`deployments/testnet.json`](../deployments/testnet.json) | The deployment manifest: which contracts on testnet run which build. Whole only after a deployment |
| `packages/sdk/src/published.ts` | The build new vaults are created from. A test keeps it equal to the manifest's `current` |

The build manifest is written by the workflow and never edited. The
deployment manifest is edited by hand after a deployment and checked by
`npm run verify:deployment`.

## 1. Before the tag

The commit to release is on `main` with CI green. Locally:

```sh
npm test && npm run typecheck && cargo test --locked
```

To try the build without publishing, open **Actions → Release → Run
workflow** on GitHub and run it on `main`. That run builds, hashes and keeps
the three files as a workflow artifact. Its `publish` job is skipped: only a
pushed tag publishes.

## 2. Tag and publish (you)

```sh
git tag -a v0.1.0 -m "Contract v0.1.0" <commit>
git push origin v0.1.0
```

The `build` job compiles with the pinned compiler and CLI, `--locked`, and
`--meta source_repo=github:Adriankf59/waybill`. The `publish` job takes those
files, checks them against `SHA256SUMS`, attests the Wasm and creates the
release. It runs no code from the repository.

The attestation is entered in Sigstore's public log and cannot be taken
back. A tag that built the wrong thing is answered with a new tag, not by
moving the old one.

## 3. Check the release

```sh
gh release download v0.1.0 --repo Adriankf59/waybill --dir release-v0.1.0
cd release-v0.1.0
sha256sum --check --strict SHA256SUMS
gh attestation verify invoice_vault.wasm --repo Adriankf59/waybill \
  --signer-workflow Adriankf59/waybill/.github/workflows/release.yml \
  --source-ref refs/tags/v0.1.0 --deny-self-hosted-runners
stellar contract info meta --wasm invoice_vault.wasm   # shows source_repo
```

`gh attestation verify` checks the signature and who signed. Run this way it
needs `gh auth login`. `npm run verify:deployment` hands `gh` the bundle it
read from GitHub's public API, so gh does not fetch it; if gh asks to be
signed in all the same, the signature layer is BLOCKED and the report says
so (see [the GitHub CLI](#the-github-cli) below).

## 4. Upload it to testnet (you)

Upload the downloaded file. Do not rebuild: a local build has other bytes,
and no attestation.

```sh
stellar contract upload --wasm invoice_vault.wasm \
  --source-account <identity> --network testnet
```

It prints the hash, which is the one in `SHA256SUMS`.

## 5. Create a vault from it (you)

```sh
stellar contract deploy --wasm-hash <hash> \
  --source-account <owner identity> --network testnet \
  -- --owner <owner> --payout <payout> \
     --reconciler <reconciler> --fee_recipient <fee recipient> --fee_bps 50
```

Keep the contract id it prints and the transaction's hash. The reconciler
and fee recipient of the live service are in its `/api/info`.

Vaults that exist keep the code they were created with. Nothing here
touches them, their invoices, their history or their webhooks, and the SDK
reads all of them.

## 6. Record it

1. `packages/sdk/src/published.ts`: set `PUBLISHED_WASM_HASH` to the new
   hash. The dashboard, the demo and the shop's set-up create vaults from it,
   whatever the service names, so an operator with a contract of their own
   changes this file too.
   The service takes on only vaults that run this build. Vaults of the build
   before it that are on its list stay there; others can no longer be
   registered.
2. `deployments/testnet.json`: add the build, set `current`, add the
   contract. Remove nothing: the older builds and contracts are still on the
   network.

   ```json
   {
     "kind": "release",
     "sha256": "<hash from SHA256SUMS>",
     "tag": "v0.1.0",
     "commit": "<git rev-parse v0.1.0^{commit}>",
     "workflow": ".github/workflows/release.yml",
     "artifact": { "name": "invoice_vault.wasm", "bytes": <size in bytes> },
     "release": "https://github.com/Adriankf59/waybill/releases/tag/v0.1.0",
     "attestation": "<the link in the release notes>"
   }
   ```

   Every value comes from the release or the ledger. A value you do not have
   stays out: an unknown transaction is `null`.
3. Check, then commit:

   ```sh
   npm test
   npm run verify:deployment -- --strict
   ```

   The second must end with `Result: VERIFIED on testnet`. Until it does,
   nothing may call the deployment verified.
4. Bring the site and the service up to date as `deploy/README.md`
   describes, and restart the service so `/api/info` names the new hash.

## 7. The demo shop (you, optional)

The shop's server works with one vault, and an order does not say which
vault it was made in. So the shop is moved to a new vault with a new state
folder, never by changing the vault under the orders it has:

1. Wait until no order is waiting for payment. An unpaid invoice expires an
   hour after it was opened.
2. Stop `waybill-shop`. Leave its state folder as it is.
3. Run the set-up (step 4 of `deploy/README.md`) with a new
   `WAYBILL_SHOP_STATE_DIR`. It deploys a vault from `PUBLISHED_WASM_HASH`.
4. Point the unit at the new folder, in `WAYBILL_SHOP_STATE_DIR` and in
   `StateDirectory=` both, and start it.
5. In the manifest, add the new vault as `demo-shop` and change the old
   one's role to `legacy`.

Links to orders made before the move stop being served, because their
records are in the old folder. What was paid stays on the ledger and in the
old vault's receipts and dashboard. To go back, point the unit at the old
folder again; orders made in the new vault are then the ones not served.

`packages/shop/test/migration.test.ts` rehearses the move and the way back
with two state folders and two vaults made of fixtures. It shows the reason
for step 1: an invoice of the old vault that is paid after the move is
reported to the shop's address under the old vault's signing secret, which
the new shop does not have. The new shop answers 401 and keeps nothing, the
service keeps the event as owed, and the order is shipped only once the old
shop is served again.

## Checking as anyone

From a clean clone, with Node.js 22.12 or newer:

```sh
git clone https://github.com/Adriankf59/waybill.git && cd waybill
npm ci
npm run verify:deployment               # reads testnet and GitHub
npm run verify:deployment -- --strict   # ends with an error unless every layer passes
```

No key. The signature layer needs the
[GitHub CLI](https://cli.github.com); [below](#the-github-cli) is what it
must be able to do. Another RPC is named with `--rpc <url>`, another
manifest with `--manifest <file>`, and `--json` prints the result for a
program.

With no network at all, the same checker can be tried on made-up evidence:

```sh
npm run verify:deployment -- --fixture packages/release/test/fixture.json --strict
```

That prints `FIXTURE MATCH`. It tests the checker and says nothing about any
network; the word VERIFIED is printed only for evidence read from one.

Stellar's own tools read the same attestation, without checking its
signature: `stellar contract info build --id <contract> --network testnet`,
and the Build Info section of Lab's contract explorer.

### The layers

| Layer | PASS means |
|---|---|
| `network` | The RPC serves the network the manifest names |
| `artifact` | The network holds code under the release's hash, and those bytes hash to it |
| `meta` | That Wasm names this repository in its `source_repo` entry |
| `attestation` | GitHub holds build provenance for that hash, from this repository's release workflow |
| `signature` | `gh attestation verify` accepted its signature: signed by that workflow on a runner GitHub hosts |
| `source` | The certificate names the manifest's commit and tag |
| `ledger` | The contract's instance runs the build the manifest names for it |

FAIL: the evidence was read and differs, or is not where the manifest says.
BLOCKED: it could not be read. A layer is never passed because it could not
be checked.

A contract on a build marked `unattested` gets its `ledger` line and
nothing more. The report counts it as not covered.

### The GitHub CLI

The signature layer runs `gh attestation verify` with `--repo`, `--bundle`,
`--signer-workflow`, `--deny-self-hosted-runners` and `--format json`.
gh ends with 1 for a command or flag it does not know, a network it cannot
reach and a signature it rejects alike, so before it hands gh any evidence
the command runs `gh --version` and `gh attestation verify --help`, and
goes on only if the help lists all five flags. gh 2.87.0 is the version
this has ended `VERIFIED on testnet` with (21 Dec 2026); no minimum version
has been worked out, and an older gh such as 2.46.0, which has no
`attestation` command, is reported as such.

| What gh did | `signature` | Result | Exit, plain / `--strict` |
|---|---|---|---|
| Not installed, could not be started, has no `attestation verify`, or does not list one of the five flags | BLOCKED | NOT VERIFIED | 0 / 1 |
| Asked to be signed in, could not read the bundle it was handed, could not reach GitHub or Sigstore, was stopped after 120 seconds, ended with an error code and printed no reason, or printed a result the checker cannot read | BLOCKED | NOT VERIFIED | 0 / 1 |
| Refused the evidence and said why, in whatever words | FAIL | MISMATCH | 1 / 1 |
| Accepted a signature by another repository, workflow or runner | FAIL | MISMATCH | 1 / 1 |
| Accepted the release workflow's signature, made on a GitHub-hosted runner | PASS | VERIFIED when every other layer passes | 0 / 0 |

A BLOCKED signature layer is followed in the report by a line that starts
`How to check the signature layer:` and says what to install, upgrade or
fix; with `--json` the same text is the layer's `fix`. Any FAIL makes the
result MISMATCH, whatever other layers could not be read.

## Going back

- **A release that should not be used.** Leave the tag, the release and the
  attestation where they are, and keep its entry in the manifest. Set
  `PUBLISHED_WASM_HASH` and `current` back to the build before it, which is
  still on the network, so new vaults are created from that again. Vaults
  already created from the release keep running it; a vault's code cannot be
  changed.
- **The shop.** Point its unit back at the old state folder.
- **After a testnet reset.** The code and every contract are gone. Upload
  the same released file again (same hash), create new vaults, and replace
  the contract ids in the manifest. The release and its attestation still
  stand.

Never delete a contract's entry, a release, or a record of a payment to
make a check pass.
