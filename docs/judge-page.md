# The judge page

Part of [Waybill](../README.md).

`/judge/` is for someone with three minutes. It adds no feature of its own.
Its first screen says in one sentence what Waybill is, links the source and
names the one command, `npm run demo`. Then come three things to try, in this
order, each with what to press, what there is to see, about how long it takes
and one label for where it comes from:

1. **Cause an outage** (`/shop/?currency=XLM&run=outage`): the live demo shop,
   with one button that plays a whole outage on an order of the reader's own,
   on testnet, paid from the built-in demo wallet. The link only shows the
   button; it orders and pays nothing.
2. **Verify an order**: a published order proof, checked again as it opens,
   against testnet's RPC and, for what the RPC has dropped, the service's
   recording. The way in is named for the proof it leads to: a proof of the
   ledger alone reads **Verify a payment**, a simulation is called one, and
   "completed order" is said only of a shipped order of the shop's.
3. **Replay an outage** (`/recovery/`): the recovery lab, with no wallet,
   under the lab's own label (**Recorded testnet payment · Simulated merchant
   outage**).

The times were taken on 24 December 2026. They are `SECONDS` in
[`web/lib/judge.ts`](../web/lib/judge.ts), with how each was timed.

## Where every statement comes from

| On the page | Read from |
|---|---|
| Which proof it opens | The published list: a shipped order on the network the site reads before a payment alone, the demo shop's vault before another, the newest payment first |
| What the replay came to | The last step of the recording the lab opens with |
| The checked proof | Testnet's RPC as the page loads, the service's recording for what it has dropped, and Horizon beside them, by the proof page's own check |
| What each key can call | The contract's functions. A test reads the same out of [`lib.rs`](../contracts/invoice_vault/src/lib.rs) |
| The commands | The scripts of `package.json`. A test looks each one up |
| The CI run | That run's page and log on GitHub, copied with its date (`CI_RUN`) |
| The deployed release | [`deployments/testnet.json`](../deployments/testnet.json) |
| The known limits | [limits.md](limits.md), six of them. The one about published proofs is chosen by the proof the page opens, so the top of the page and its foot cannot disagree |

The checked proof is framed by what was checked. One sentence says how many of
the checks agree and what the browser leaves to the command line, which today
is the release's signature. Beside it each layer has its own count and its own
verdict; the deployment stays **Partial**, because no browser checks a
signature. Once testnet's RPC has dropped the order's events the sentence says
how many checks rest on the service's recording. Horizon is named beside them
when it still has the same transactions, and contradicts them when it has not.

"VERIFIED" appears only as a record of when `npm run verify:deployment --
--strict` last ended that way, and only while the record still matches the
manifest. With no release in the manifest the page says **"Not a verified
deployment: no release has been cut"**. The vaults that run older builds are
folded away under the demo shop's, each called what it is.

A page cannot hold the run of its own commit, so the CI record is always
behind the page that shows it: it carries its date and a link to all runs, and
a local count is never shown as a CI count. Beside the repository's link a
button opens the demo video (`VIDEO`); the landing page has no such button.
