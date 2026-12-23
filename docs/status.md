# What works, and where it is on testnet

Part of [Waybill](../README.md).

## Status

| Part | State |
|---|---|
| `invoice_vault` contract | Working, 35 unit tests, deployed on testnet |
| Reconciler | Working on testnet, one pass or `--watch`. A payment waits, and is settled later, when its token refuses the payout: [tried on testnet](#a-payment-that-had-to-wait) |
| `verify` | Working on testnet; about ten seconds for a week of history |
| Recordings (`record`, `history/`, the service's own) | Working on testnet: `verify`, the dashboard and receipts fall back on them for events the RPC has dropped, and say so |
| One-command demo | Working on testnet |
| Reconciler service (many vaults, HTTP) | Working on testnet: the live site runs one (see Live site below), set up as `deploy/README.md` describes. Locally through `npm run dev` and `npm run service` |
| Pay page | Working on testnet with the demo wallet, in USDC (trustline, swap, transfer) and XLM. Real wallets go through Stellar Wallets Kit and are not tested yet |
| Merchant dashboard | Working on testnet: deploy vault, create (USDC or XLM), refund, cancel, verify, send back payments no invoice took, share a bill on WhatsApp, export CSV. A "Needs attention" filter gathers invoices paid in part, paid over, or closed with funds still inside |
| Receipt | Working on testnet: a paid invoice's pay link shows who paid, when, and the transactions, and prints |
| Landing page | Working, English and Indonesian. Its first screen says the buyer's problem, shows the recovery replay's opening under its label, and leads the same ways in as the judge page |
| Integration guide and `examples/` | Working; the examples were run on testnet |
| Integration playground | Working: `/docs/#playground` walks seven steps from an invoice to a fulfilled order, each a file in `examples/integration/` that the tests run. `npm run demo:integration` runs them against a vault made of fixtures and the service's real delivery engine, with no wallet or network, and the page replays a sanitized recording of that run. Not run against testnet |
| Checkout key (invoicer role) and `examples/checkout-server.ts` | Working on testnet; set from the dashboard |
| Webhooks | Working on testnet: the reconciler service POSTs a signed `invoice.paid` event to an address the vault's owner sets from the dashboard; `examples/webhook-receiver.ts` receives it |
| Demo shop | Working on testnet, live at [waybill.adrianfirmansyah.com/shop/](https://waybill.adrianfirmansyah.com/shop/): order, payment in USDC or XLM, payout, signed webhook, download. The order's page shows a customer view and a merchant view of the one order, and can take the shop's server offline for it before it is paid |
| Judge page | Working: `/judge/` opens on the problem and a still from the recovery lab's opening, then three ways in, in order (the recovery demo, a published order proof, live checkout in XLM or USDC) and the playground; the proof checked live, and the deployment, CI, quick-start and limits beneath. It names the release and shows, as a record, the last strict check that ended VERIFIED; it checks no signature itself |
| Order proof | Working: `/proof/?id=…` checks one published order without a wallet, in three layers judged apart (ledger, merchant record, deployment), with Verify again, a JSON export and a print view. Ships with a shipped order of the live demo shop (invoice 1 of the release vault, 21 Dec 2026), a ledger-only proof of an invoice of an example vault, and a simulated example |
| Recovery lab | Working: `/recovery/` replays a recording of the delivery engine and the shop's server, in the same two views: around a real testnet payment read from a recording (an outage and a duplicate notification; the outage simulated on one machine), and through seven scenarios with a fixture ledger (an outage, a normal checkout, a duplicate notification, a payment in part, for another amount, too late, and after a cancellation). A static page that calls nothing |
| Verified deployment | Working: release `v0.1.0` is built and attested by the release workflow, and the demo shop's vault runs it. `npm run verify:deployment -- --strict` ends with `VERIFIED on testnet` (21 Dec 2026). The four older vaults run unattested builds and are reported as not covered |
| Pay widget, npm package | Not built |
| Live site | [waybill.adrianfirmansyah.com](https://waybill.adrianfirmansyah.com) on testnet, set up as `deploy/README.md` describes, with its own reconciler service |

## On testnet

Vault: [`CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF`](https://stellar.expert/explorer/testnet/contract/CAT6N25UOQZSIDRUGNPC2YYUIMA5RD6CLZHOSRHMKAECFYJTZABUBNIF)

| Step | Transaction |
|---|---|
| Deploy | [`44c87f82…aa6793`](https://stellar.expert/explorer/testnet/tx/44c87f8297c6a79c07af00c924941dff14da543e0900a54dc8a73511ceaa6793) |
| `create_invoice` → invoice 1, 25 XLM | [`6d5d470c…967807`](https://stellar.expert/explorer/testnet/tx/6d5d470cd1435c3fafcd2138344585365a631235fa95a0833e0c5e0c01967807) |
| Payer transfers 25 XLM to `WAT6N25U…AHRUM` | [`7c643311…1b70b8`](https://stellar.expert/explorer/testnet/tx/7c64331141a4a42c19bf93521f5df6fd622caf5c289323c30bb620f3881b70b8) |
| `settle` → paid: 24.875 XLM to payout, 0.125 XLM fee | [`1fc55ca1…6385b7`](https://stellar.expert/explorer/testnet/tx/1fc55ca151dde4b47e373ab23d532d22b09d08db3fdd9d5f1f3f1435ad6385b7) |
| Payer transfers 3 XLM to invoice 2 | [`1b3b816e…520f95`](https://stellar.expert/explorer/testnet/tx/1b3b816e286c71deaf60de2516de8e00b985b6d7b47f85ad0861be5b43520f95) |
| Reconciler finds it and settles | [`33764d89…068d3d`](https://stellar.expert/explorer/testnet/tx/33764d89c55b5f67ba49991346132fd9e9e8d82f30e8630d1e0be235fa068d3d) |

A full run of `npm run demo` is also on testnet, as vault
[`CAZWVZDLQV5N4TM4EATMSUY4BNBALJE7QWTN6UDSHJF35WOJ2ZKS4DQK`](https://stellar.expert/explorer/testnet/contract/CAZWVZDLQV5N4TM4EATMSUY4BNBALJE7QWTN6UDSHJF35WOJ2ZKS4DQK).

A vault with the invoicer role, billed through `examples/checkout-server.ts`:
[`CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU`](https://stellar.expert/explorer/testnet/contract/CCCJ3XA6AOOBRZY6DAZAFAOF3G4RTD5PKXIDSK7HOJTWQXMWSAGL62NU).
Its two invoices were opened by the checkout key and paid with
[`e2ec34ee…78ce2e`](https://stellar.expert/explorer/testnet/tx/e2ec34ee78d3d5d347c98cfcce49157a694e7d0bb638428f4d54fcaa5278ce2e) and
[`561a2344…667af5`](https://stellar.expert/explorer/testnet/tx/561a23445721f5d1fda2f22d8f8351275fe388a5d3c478b290f5c5e07e667af5).

The live demo shop's vault, created from release `v0.1.0` in
[`c4c09ee7…5d4cb6`](https://stellar.expert/explorer/testnet/tx/c4c09ee71ff84898d51c6d25f582a0fcec3666ceaf59cb3d50d147abbf5d4cb6):
[`CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5`](https://stellar.expert/explorer/testnet/contract/CAI7FC4EGWIZ6HWD3KJOZ5ATE2LQ5IJ4KAHGPP2LXNWZYSKQORODFNM5).

The vault the shop ran on until 21 Dec 2026, now `legacy` in the manifest:
[`CA5VSIYZNF72MA5UP5YGMO3GHGYVXGWZWZPVLYAB4MSJALCFB4NW6YLQ`](https://stellar.expert/explorer/testnet/contract/CA5VSIYZNF72MA5UP5YGMO3GHGYVXGWZWZPVLYAB4MSJALCFB4NW6YLQ).
Its first order: invoice 1 opened by the shop's checkout key in
[`a92397b3…b63f54`](https://stellar.expert/explorer/testnet/tx/a92397b3f2930eb48a61cb3612ca3d7b24865b4804f4d5c2ee6f8e72fcb63f54),
paid with a plain transfer of 25 XLM in
[`cb11e0f5…177ea7`](https://stellar.expert/explorer/testnet/tx/cb11e0f56ecdbed52bd3c72c0057efe9acd462694b8aedfe7c26aa8c43177ea7),
settled and paid out in
[`ae3453d0…5fc767`](https://stellar.expert/explorer/testnet/tx/ae3453d0e983fde55b406b62bbfb59d67e281fdba054c27425eca422c75fc767).
The shop's server was told by webhook and released the file 12.5 seconds
after the payment was confirmed.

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

`npm run verify` finds no mismatch in that vault.
