# What works, and where it is on testnet

Part of [Waybill](../README.md).

`npm run verify:evidence` looks up every contract and transaction linked on
this page and in the README on public sources, and says what each one did
([verify.md](verify.md#what-the-readme-cites)).

## Status

| Part | State |
|---|---|
| `invoice_vault` contract | Working, 35 unit tests, deployed on testnet |
| Reconciler | Working on testnet, one pass or `--watch`. A payment waits, and is settled later, when its token refuses the payout: [tried on testnet](#a-payment-that-had-to-wait) |
| `verify` | Working on testnet; a minute or two for a week of history. It also says of each payment to an invoice that was not counted why, or that too little is in view to tell, and names the ledgers nobody could read |
| `recover`, and `paidSince` in the SDK | Working on testnet: a vault's paid orders read back with no Waybill server, from the RPC for about seven days and from a recording before that, as the events a webhook carries. [Held against a webhook](webhooks.md#catching-up-from-the-ledger) of the same order: the same text |
| Recordings (`record`, `history/`, the service's own) | Working on testnet: `verify`, `recover`, the dashboard and receipts fall back on them for events the RPC has dropped, and say so |
| One-command demo | Working on testnet: `npm run demo` plays the vault by itself and then an order paid while the shop's server is closed, and ends with a count of checks. [One run of it](#a-paid-order-through-an-outage-from-the-demo) is below. A [workflow](../.github/workflows/testnet-demo.yml) is set to play the outage every six hours |
| Reconciler service (many vaults, HTTP) | Working on testnet: the live site runs one (see Live site below), set up with `deploy/README.md`. Locally through `npm run dev` and `npm run service`. What it signs, pays and takes on [has limits](limits.md#the-service) |
| Pay page | Working on testnet with the demo wallet, in USDC (trustline, swap, transfer) and XLM. It asks the ledger what was sent already before it asks for a payment, and says how small a part is not counted. When nothing was heard of a payment since it was signed and sent, it says so. Real wallets go through Stellar Wallets Kit and are not tested yet |
| Merchant dashboard | Working on testnet: deploy vault, create (USDC or XLM), refund, cancel, verify, send back payments no invoice took, share a bill on WhatsApp, export CSV. A "Needs attention" filter gathers invoices paid in part, paid over, or closed with funds still inside, and a line above the invoices says when a payment waits and why. The example it offers a newcomer is the demo shop's own vault |
| Receipt | Working on testnet: a paid invoice's pay link shows who paid, when, the address it was paid out to, and the transactions, and prints |
| Landing page | Working, English and Indonesian. It follows one real order of the live shop from the payment to the file, and leads to the live outage, a published proof and the recovery lab. What only the shop's own log shows of that order is marked as that. It reads no network, and stands still for a reader who asked for less motion |
| Integration guide and `examples/` | Working; the examples were run on testnet. `checkout-server.ts` got its own price list on 24 December 2026; the invoices it opened on testnet are from before that, by the same SDK call |
| Integration playground | Working: `/docs/#playground` walks seven steps from an invoice to a fulfilled order, each a file in `examples/integration/` that the tests run. `npm run demo:integration` runs them against a vault made of fixtures and the service's real delivery engine, with no wallet or network, and the page replays a sanitized recording of that run. Not run against testnet |
| Checkout key (invoicer role) and `examples/checkout-server.ts` | Working on testnet; set from the dashboard |
| Webhooks | Working on testnet: the reconciler service POSTs a signed `invoice.paid` event to an address the vault's owner sets from the dashboard; `examples/webhook-receiver.ts` receives it, and checks it with the SDK's `verifyWebhook` |
| SDK | Working from a clone. `npm run sdk:pack` makes a package of it that installs into another project ([packages/sdk/README.md](../packages/sdk/README.md)). Not published on the npm registry |
| Demo shop | Working on testnet, live at [waybill.adrianfirmansyah.com/shop/](https://waybill.adrianfirmansyah.com/shop/): order, payment in XLM or USDC, payout, signed webhook, download. The order's page shows a customer view and a merchant view of the one order, and can take the shop's server offline for it before it is paid. **Run the outage for me** does all of it on one press |
| Judge page | Working: `/judge/` says what Waybill is, where its source is and how to run it, then leads to three things to try, each with what to press and about how long it takes: a live outage in the demo shop, a published order proof, and the recorded replay. Under them the proof checked live, the organisers' four questions, what each key can call, one CI run, the deployed release and the limits. It shows, as a record, when the last strict check ended VERIFIED; it checks no signature itself |
| Order proof | Working: `/proof/?id=…` checks one published order without a wallet, in three layers judged apart (ledger, merchant record, deployment), with Verify again, a JSON export and a print view. It asks Horizon about the same transactions, and a control changes one digit to show the check fail. Ships with a shipped order of the live demo shop ([below](#the-live-demo-shop)), a ledger-only proof of an invoice of an example vault, and a simulated example |
| Recovery lab | Working: `/recovery/` replays a recording of the delivery engine and the shop's server, in the same two views: around a real testnet payment read from a recording (an outage and a duplicate notification; the outage simulated on one machine), and through seven scenarios with a fixture ledger (an outage, a normal checkout, a duplicate notification, a payment in part, for another amount, too late, and after a cancellation). A static page that calls nothing |
| Verified deployment | Working: release `v0.1.0` is built and attested by the release workflow, and the demo shop's vault runs it. `npm run verify:deployment -- --strict` ends with `VERIFIED on testnet` (24 Dec 2026) on a machine with the GitHub CLI signed in. The four older vaults run unattested builds and are reported as not covered |
| Pay widget | Not built |
| Live site | [waybill.adrianfirmansyah.com](https://waybill.adrianfirmansyah.com) on testnet, set up with `deploy/README.md`, with its own reconciler service |

## When it was made

Work began on 14 December 2026: the first transactions
[below](#the-first-vault) are from 19:03 UTC that day. The first commit, of 17
December (00:09 at UTC+7), holds the first three days at once; most of its
lines are lock files and the snapshots that the contract's tests write.
[CHANGELOG.md](../CHANGELOG.md) goes day by day from there.

## On testnet

### The live demo shop

Its vault, created from release `v0.1.0` in
[`c4c09ee7…5d4cb6`](https://stellar.expert/explorer/testnet/tx/c4c09ee71ff84898d51c6d25f582a0fcec3666ceaf59cb3d50d147abbf5d4cb6):
[`CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5`](https://stellar.expert/explorer/testnet/contract/CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5).

Its first order, invoice 1, is the published
[order proof](https://waybill.adrianfirmansyah.com/proof/?id=occ6d7d8d9a61b9d7333b169c)
([proofs.md](proofs.md)):

| Step, 21 December 2026 | Transaction |
|---|---|
| The checkout key opens invoice 1, 2 USDC | [`68828bc4…46f6b4`](https://stellar.expert/explorer/testnet/tx/68828bc4ffa3c2a0a0e662b0b212316a67c0231ab725ff8b2ac76662a946f6b4) |
| The buyer pays 2 USDC with a plain transfer | [`7be4cff2…5edf61`](https://stellar.expert/explorer/testnet/tx/7be4cff2630aea450ec0462f8aba945956b294990e93da013bf11687c45edf61) |
| `settle` → paid: 1.99 USDC to the shop, 0.01 USDC fee | [`2142fdc2…c294ee`](https://stellar.expert/explorer/testnet/tx/2142fdc2c621fb007a1c1c1a03d3e9c84a9545885df2f0c2b96c44a756c294ee) |

The order in the README's picture, invoice 3, was paid while the shop's server
was offline for it:

| Step, 23 December 2026 | Transaction |
|---|---|
| The buyer pays 10 XLM with a plain transfer | [`44bb10d5…f8205a`](https://stellar.expert/explorer/testnet/tx/44bb10d5f27237fe421c6cdc76f51506680d3a4ee52652609184e2b7fef8205a) |
| `settle` → paid: 9.95 XLM to the shop, 0.05 XLM fee | [`36b668de…649ac3`](https://stellar.expert/explorer/testnet/tx/36b668deaf872d857bd1e1dcb6561a4039a0bd8081952f4b6c169fe5ee649ac3) |
| Two webhooks turned away with 503, the third taken, 34 seconds after the payment | none: by the shop's own log. The ledger does not show a refused webhook |

### A paid order through an outage, from the demo

One run of `npm run demo` on 24 December 2026, paid at 02:54 UTC, which ended
with 16 of 16 checks held. The vault of its second act, made for that run from
release `v0.1.0`:
[`CD35XEGYELF7BIRV6TAWYTWJEIB62XOOOPABYJ4NLL5GOIDNAYLBYJCK`](https://stellar.expert/explorer/testnet/contract/CD35XEGYELF7BIRV6TAWYTWJEIB62XOOOPABYJ4NLL5GOIDNAYLBYJCK).

| Step | Transaction |
|---|---|
| The shop's checkout key opens invoice 1, 10 XLM | [`545bcc43…047445`](https://stellar.expert/explorer/testnet/tx/545bcc43bbcbb15fc66ec1cea61e00ad34cd4ef5554f1b8ff689d0be1a047445) |
| The control: invoice 2, opened before the outage and never paid. Its file stays locked | [`14d4a2df…9a2d8d`](https://stellar.expert/explorer/testnet/tx/14d4a2df432af17c1da8e7fcbf33165467a84c864d5497a4f8acd6518d9a2d8d) |
| The buyer pays invoice 1 while the shop's server is closed | [`4a8735ac…6a0834`](https://stellar.expert/explorer/testnet/tx/4a8735ac5a919a8b713bc8cb7e591417865a157f7716292ee19207f87c6a0834) |
| `settle` → paid: 9.95 XLM to the merchant, 0.05 XLM fee | [`bc3bacbc…a531ea`](https://stellar.expert/explorer/testnet/tx/bc3bacbcf9d06ff0d52b5b1d9bb2b08fc938b42d75f3def2fb878811cea531ea) |
| Two tries find nobody (`connect ECONNREFUSED`). The shop's server is started again after 24 seconds, and a new service on the old one's folder. Its first try is answered 204, 22 seconds after the payment | none: read from the service's own count and log, and from the shop server's answers, on the machine that ran the demo |

### The first vault

[`CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF`](https://stellar.expert/explorer/testnet/contract/CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF),
on 14 December 2026:

| Step | Transaction |
|---|---|
| Deploy | [`44c87f82…aa6793`](https://stellar.expert/explorer/testnet/tx/44c87f8297c6a79c07af00c924941dff14da543e0900a54dc8a73511ceaa6793) |
| `create_invoice` → invoice 1, 25 XLM | [`6d5d470c…967807`](https://stellar.expert/explorer/testnet/tx/6d5d470cd1435c3fafcd2138344585365a631235fa95a0833e0c5e0c01967807) |
| Payer transfers 25 XLM to `WAT6N25U…AHRUM` | [`7c643311…1b70b8`](https://stellar.expert/explorer/testnet/tx/7c64331141a4a42c19bf93521f5df6fd622caf5c289323c30bb620f3881b70b8) |
| `settle` → paid: 24.875 XLM to payout, 0.125 XLM fee | [`1fc55ca1…6385b7`](https://stellar.expert/explorer/testnet/tx/1fc55ca151dde4b47e373ab23d532d22b09d08db3fdd9d5f1f3f1435ad6385b7) |
| Payer transfers 3 XLM to invoice 2 | [`1b3b816e…520f95`](https://stellar.expert/explorer/testnet/tx/1b3b816e286c71deaf60de2516de8e00b985b6d7b47f85ad0861be5b43520f95) |
| Reconciler finds it and settles | [`33764d89…068d3d`](https://stellar.expert/explorer/testnet/tx/33764d89c55b5f67ba49991346132fd9e9e8d82f30e8630d1e0be235fa068d3d) |

A full run of `npm run demo` as it was that day, today's first act, is also on
testnet, as vault
[`CAZWVZDLQV5N4TM4EATMSUY4BNBALJE7QWTN6UDSHJF35WOJ2ZKS4DQK`](https://stellar.expert/explorer/testnet/contract/CAZWVZDLQV5N4TM4EATMSUY4BNBALJE7QWTN6UDSHJF35WOJ2ZKS4DQK).

A vault with the invoicer role, billed through `examples/checkout-server.ts`:
[`CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU`](https://stellar.expert/explorer/testnet/contract/CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU).
Its two invoices were opened by the checkout key and paid with
[`e2ec34ee…78ce2e`](https://stellar.expert/explorer/testnet/tx/e2ec34ee78d3d5d347c98cfcce49157a694e7d0bb638428f4d54fcaa5278ce2e)
and
[`561a2344…667af5`](https://stellar.expert/explorer/testnet/tx/561a23445721f5d1fda2f22d8f8351275fe388a5d3c478b290f5c5e07e667af5).

### The shop's vault before 21 December

The vault the shop ran on until 21 Dec 2026, now `legacy` in the manifest:
[`CA5VSIYZNF72MA5UP5YGMO3GHGYVXGWZWZPVLYAB4MSJALCFB4NW6YLQ`](https://stellar.expert/explorer/testnet/contract/CA5VSIYZNF72MA5UP5YGMO3GHGYVXGWZWZPVLYAB4MSJALCFB4NW6YLQ).
Its first order: invoice 1 opened by the shop's checkout key in
[`a92397b3…b63f54`](https://stellar.expert/explorer/testnet/tx/a92397b3f2930eb48a61cb3612ca3d7b24865b4804f4d5c2ee6f8e72fcb63f54),
paid with a plain transfer of 25 XLM in
[`cb11e0f5…177ea7`](https://stellar.expert/explorer/testnet/tx/cb11e0f56ecdbed52bd3c72c0057efe9acd462694b8aedfe7c26aa8c43177ea7),
settled and paid out in
[`ae3453d0…5fc767`](https://stellar.expert/explorer/testnet/tx/ae3453d0e983fde55b406b62bbfb59d67e281fdba054c27425eca422c75fc767).
The shop's server was told by webhook and, by its own log, released the file
12.5 seconds after the payment was confirmed.

### A payment that had to wait

On 23 Dec 2026, in a vault made for it from release `v0.1.0`,
[`CC6V55IVTW4T7PRDOPL5OFSSIK6XOBDSCVG2JQ2JCZHXQS65SRQZLR5J`](https://stellar.expert/explorer/testnet/contract/CC6V55IVTW4T7PRDOPL5OFSSIK6XOBDSCVG2JQ2JCZHXQS65SRQZLR5J),
whose payout account had no USDC trustline:

| Step | Transaction |
|---|---|
| Invoice 1 is paid, 1 USDC | [`f4959fb9…0cbfb6`](https://stellar.expert/explorer/testnet/tx/f4959fb937b1205082ecdd0fc9e45b21c90070ecba40be7cab80adb28b0cbfb6) |
| Invoice 2 is paid after it, 1 XLM | [`8ae48a34…583af3`](https://stellar.expert/explorer/testnet/tx/8ae48a34b403af89b4ac3f6b37f17a8dfdceaa2eea35f0c8cb3c76d583583af3) |
| Two passes: the token refuses the payout of invoice 1 (its error #13), and neither is settled | none: a refusal is an answer to a simulation, and leaves nothing on the ledger |
| The payout account opens its trustline | [`e6b44af8…8a8993`](https://stellar.expert/explorer/testnet/tx/e6b44af85a0a708af93c7bbeec85d9391be5ea10c42a568ac4d432a5fd8a8993) |
| The next pass settles invoice 1 | [`8f34a995…3c4911`](https://stellar.expert/explorer/testnet/tx/8f34a995b31399013fad32d75f1ea75a4af63e634c52e3afb4577461213c4911) |
| and then invoice 2 | [`31f7765b…c28c36`](https://stellar.expert/explorer/testnet/tx/31f7765bd280227237c3ea37f2acd5e1a7a5c11faf0ed9ee8e5261f9f1c28c36) |

The order of the five transactions shows it: both payments were there before
the trustline was, and both settlements came after it, invoice 1 first.
`npm run verify` finds no mismatch in that vault. Its events are recorded in
[`history/`](../history/), for when the RPC has dropped them.
