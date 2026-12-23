# The judge page

Part of [Waybill](../README.md).

`/judge/` puts the whole project on one screen, for someone with a few
minutes. Its first screen is the problem Waybill is for: **"Paid on Stellar.
Still waiting for the file?"**, and "Waybill retries the payment
notification when your store comes back online." Beside it is a still from
the recovery lab's opening, under the lab's own label (**Recorded testnet
payment · Simulated merchant outage**): the vault has paid the merchant, the
shop's server has not received the notification, and the file is locked
(402). Under it is how the same recording ends: 4 notifications received, 1
download entitlement, with a line saying that one entitlement may serve
several downloads. Every figure is read from the recording the lab opens
with (`openingOf` in `web/lib/judge.ts`); a recording that does not open on
a paid order with a locked file gets no state at all.

Then the ways in, in this order, the first the screen's one primary action:

1. **Try the recovery demo**: the recovery lab, with no wallet: a real
   testnet payment taken from a recording, replayed through a merchant
   outage simulated on one machine, or the same over a simulated ledger.
2. **Verify an order**: a published order proof, one click away, read again
   from testnet as it opens. No wallet and no login. The way in is named for
   the proof it opens: a proof of the ledger alone reads **Verify a
   payment** and is checked as a **Payment proof**, a simulation is called
   one, and "completed order" is said only of a shipped order of the shop's.
3. **Try live checkout**: the demo shop on Stellar testnet, opened on XLM
   (`/shop/?currency=XLM`, no trustline and no swap) or on USDC as anyone
   gets it. The link only chooses the currency. On the order's page the shop's
   server can be taken offline before paying, for a live outage of one's own.

After the three comes the **integration playground** (`/docs/#playground`).
The landing page's first screen says the same problem, shows the same opening
under the same label, and leads the same ways in, in the same order, to the
same places: `homeOf` works that out when the site is built, from the judge
page's own `tourOf`, and only those few fields reach the browser. The landing
page names the ways in in its own copy, which a test holds to the judge
page's words.

The page adds no feature of its own. Under the ways in it checks the
published proof as it loads and shows the three verdicts, then points at the
customer and merchant views, the deployment manifest, the CI runs, a
quick-start that needs no network, and the known limits. The limit about
published proofs is chosen by the same proof as the second way in, so the
top of the page and its foot cannot disagree.

What it says is worked out from what the repository holds
([`web/lib/judge.ts`](../web/lib/judge.ts)), not written in: which proof to
show comes from the published list (a shipped order on the network the site
reads before a payment alone, the demo shop's vault before another, the
newest payment first, or for payments alone the later invoice), the
recovery figures from the lab's
recording, and the release status from the deployment manifest. With no
release in the manifest it says **"Not a verified deployment: no release has
been cut"**; with one it names the release and the command that checks it.
"Verified" appears only as a record of that command's own run, with its
date, and only while the record still matches the manifest: who built a
vault's code is a signature's to say, and no browser checks one: the
deployment panel says apart what the manifest names, what the command
printed once, and what a browser checks (the vault's code hash on the
ledger against the manifest, never the release's signature). A passing CI
run is shown as a record of one commit, and is said not to be evidence of
what is deployed: run
[50737301952](https://github.com/Adriankf59/waybill/actions/runs/50737301952)
for `fc3075b` (21 Dec 2026), 250 TypeScript tests and 35 contract tests as
its log reports them. A page cannot hold the run of its own commit, so the
record is always behind the page, and a local count is never shown as a CI
count. There is no video button, because there is no video.
