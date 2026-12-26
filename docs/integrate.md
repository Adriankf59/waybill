# Integrating Waybill

Part of [Waybill](../README.md).

The integration guide is part of the web app:
[waybill.adrianfirmansyah.com/docs/](https://waybill.adrianfirmansyah.com/docs/),
or http://localhost:5173/docs/ with `npm run dev` (English and Indonesian). It
covers pay links, deposit addresses for your own checkout, reading and waiting
for an invoice, webhooks, catching up after an outage, and creating invoices
from code.

## What it is for

A buyer pays, the transfer lands, and the shop never hears of it: its server
was down, or its answer was lost. The money is there and the order is not.

With Waybill the merchant owns one contract, and every order gets its own
deposit address in it. When an order is covered, the contract pays the
merchant out in the same call, and Waybill tells the shop's server with a
signed webhook. If the server does not take it, Waybill reads the paid event
from the ledger again and keeps trying until it does. The money never passes
through that server, and there is no queue to lose.

## What a merchant gets

For shops that take stablecoins, and the developers who build them: bill every
order from your own server and be told when to ship, without running a
custodial payment processor. Freelancers and small businesses get the same
from the dashboard, with no code: an invoice, a pay link, a receipt.

- **Paid out by itself**, to the merchant's own address, in the call that
  marks the invoice paid. Nobody withdraws.
- **A checkout key that cannot move money.** The shop's server opens invoices
  with a key that can do that and nothing else.
- **Signed webhooks**, checked with a secret, delivered again until taken.
- **The paid orders, from the ledger itself**, for a shop that was down or has
  no webhook: one call, no key, and no server of Waybill's.
- **The cases around a payment**: part payments, refunds, cancelling, and
  payments that match no invoice, which the dashboard lists with the reason
  and sends back.
- **Books anyone can check**, in the terminal or the dashboard, also after the
  RPC has dropped the events.

## The three calls of a shop's server

**Open an invoice**, with the checkout key:

```ts
const vault = new Vault(new Chain(), VAULT); // Stellar testnet
const { invoiceId } = await vault.issueInvoice(checkoutKey, { // this key opens invoices and can do nothing else
  asset: USDC,
  amount: 25_0000000n, // 25 USDC
  metaHash: createHash("sha256").update("Order 1042").digest(), // the text itself stays with you
});
const payTo = depositAddress(vault.id, invoiceId); // this order's own W… address
```

`asset` is the token's contract; `knownAssets(chain.networkPassphrase)` lists
XLM and test USDC. `expiresAt` is optional: without one the invoice stays
payable until it is paid or cancelled.

A customer can pay in parts, but a part under a tenth of the invoice is not
counted unless it covers all that is left to pay
([limits.md](limits.md#payments-and-tokens)). Waybill's own pages say so under
the address; say it on yours too, or somebody tries the address with a small
amount first.

The vault has to be on the service's list, or nobody settles its payments. The
dashboard puts it there when it deploys or opens it; from code,
`POST /api/vaults` with `{"id": "<vault id>"}` does, and asking again for one
that is there changes nothing. The service takes a vault that runs the
published build on its own terms ([limits.md](limits.md#the-service)). One
with no invoice, no checkout key and no webhook a day after that leaves the
list.

**Check a webhook** with `verifyWebhook`, and **catch up from the ledger**
with `paidSince`: both are in [webhooks.md](webhooks.md#checking-one), with
what each gives back.

The SDK's main file
([`packages/sdk/src/index.ts`](../packages/sdk/src/index.ts)) also runs in a
browser. What needs Node and the webhook's secret is apart from it, in
[`packages/sdk/src/server.ts`](../packages/sdk/src/server.ts).

The SDK is not on the npm registry yet. `npm run sdk:pack` makes a package of
it from a clone, `waybill-sdk`, which installs into a project of your own:
[packages/sdk/README.md](../packages/sdk/README.md) has the steps and the same
three calls.

## The examples

Every code sample in the guide that is a file is in
[`examples/`](../examples/) and runs as it is:

```sh
npx tsx examples/deposit-address.ts <vault id> <invoice number>
npx tsx examples/check-invoice.ts <vault id> <invoice number>
npx tsx examples/wait-for-payment.ts <vault id> <invoice number>
npx tsx examples/recover-from-ledger.ts <vault id>
WAYBILL_OWNER_SECRET=S... npx tsx examples/create-invoice.ts <vault id>
WAYBILL_INVOICER_SECRET=S... npx tsx examples/checkout-server.ts <vault id>
WAYBILL_WEBHOOK_SECRET=... npx tsx examples/webhook-receiver.ts
```

Without arguments the first four read a vault of this project's on testnet.

- [`checkout-server.ts`](../examples/checkout-server.ts) is a shop's checkout
  in one file: it opens an invoice for every order with the checkout key, and
  tells the shop where the order stands. An order names a product and never a
  price: the prices are in the file. It listens on port 8792 unless `PORT`
  says otherwise, so it runs beside `npm run dev`. It has no login, so it
  answers `127.0.0.1` only, unless `WAYBILL_HOST` says otherwise: run it
  behind your shop's own backend.
- [`webhook-receiver.ts`](../examples/webhook-receiver.ts) is told when an
  invoice is paid, and believes it only with a good signature.
- [`recover-from-ledger.ts`](../examples/recover-from-ledger.ts) reads what
  was paid while it was down when it starts, ships each order once, and then
  takes webhooks into the same function. Run it twice: the second run goes on
  from the checkpoint of the first and ships nothing again.

The two that take webhooks listen on `127.0.0.1` too, on port 8791 unless
`PORT` says otherwise, with a proxy that speaks `https` in front. In a
container, set `WAYBILL_HOST=0.0.0.0`.

## The integration playground

The guide's **Integration playground** section
([/docs/#playground](https://waybill.adrianfirmansyah.com/docs/#playground))
is the whole way from an order to a fulfilled one, in seven steps:

1. create an invoice with the checkout key (`Vault.issueInvoice`),
2. generate the checkout link and the invoice's deposit address,
3. receive the payment notification,
4. validate the signed webhook,
5. deduplicate a delivery that comes twice,
6. grant the product entitlement, once and on disk,
7. confirm fulfilment by answering 2xx only for what is on disk.

Each step is one small file in
[`examples/integration/`](../examples/integration/), and the page shows those
files as they are. Step 4 writes the signature check out in full, so that it
can be read or ported; in the SDK it is `verifyWebhook`. One command runs all
seven on your machine, with no wallet, no key and no network:

```sh
npm run demo:integration
```

It is a simulation, and says so. The vault is made of fixtures
(`packages/shop/src/sim.ts`), so nothing in it is a payment. What is real is
the code on both sides: the seven files as the shop, and the service's own
delivery engine and signature as Waybill. One paid invoice becomes four
requests (a first try at a server that is down, the retry that gets through,
the same event again, and a copy signed with another secret) and ends with one
entitlement on disk.

The page replays a recording of that run
([`web/lib/integration-run.json`](../web/lib/integration-run.json), made by
`npm run trace:integration`), one request at a time. The payloads it shows are
sanitized and labelled so: the recording holds no signature, no secret, no
payer and no transaction, so what is shown **cannot be used to check a real
signature**. The replay sends no request and asks for no secret.

Not done here: the seven files were run against the fixture vault and the real
delivery engine, not against testnet. Step 1 makes the same `issueInvoice`
call as `examples/checkout-server.ts` and the demo shop, which were.
