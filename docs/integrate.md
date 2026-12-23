# Integrating Waybill

Part of [Waybill](../README.md).

The integration guide is part of the web app: http://localhost:5173/docs/
(English and Indonesian). It covers pay links, deposit addresses for your own
checkout, reading and waiting for an invoice, and creating invoices from code.

Every code sample on that page is a file in `examples/` that runs as it is:

```sh
npx tsx examples/deposit-address.ts <vault id> <invoice number>
npx tsx examples/check-invoice.ts <vault id> <invoice number>
npx tsx examples/wait-for-payment.ts <vault id> <invoice number>
WAYBILL_OWNER_SECRET=S... npx tsx examples/create-invoice.ts <vault id>
WAYBILL_INVOICER_SECRET=S... npx tsx examples/checkout-server.ts <vault id>
```

Without arguments the first three read the example vault on testnet.

## The integration playground

The guide's **Integration playground** section
(http://localhost:5173/docs/#playground) is the whole way from an order to a
fulfilled one, in seven steps:

1. create an invoice with the checkout key (`Vault.issueInvoice`),
2. generate the checkout link and the invoice's deposit address,
3. receive the payment notification,
4. validate the signed webhook,
5. deduplicate a delivery that comes twice,
6. grant the product entitlement, once and on disk,
7. confirm fulfilment by answering 2xx only for what is on disk.

Each step is one small file in
[`examples/integration/`](../examples/integration/), and the page shows those
files as they are. One command runs all seven on your machine, with no
wallet, no key and no network:

```sh
npm run demo:integration
```

It is a simulation, and says so. The vault is made of fixtures
(`packages/shop/src/sim.ts`), so nothing in it is a payment. What is real is
the code on both sides: the seven files as the shop, and the service's own
delivery engine and signature as Waybill. One paid invoice becomes four
requests (a first try at a server that is down, the retry that gets
through, the same event again, and a copy signed with another secret) and
ends with one entitlement on disk.

The page replays a recording of that run
([`web/lib/integration-run.json`](../web/lib/integration-run.json), made by
`npm run trace:integration`), one request at a time. The payloads it shows
are sanitized and labelled so: the recording holds no signature, no secret,
no payer and no transaction, so what is shown **cannot be used to check a
real signature**. The replay sends no request and asks for no secret.

Not done here: the seven files were run against the fixture vault and the
real delivery engine, not against testnet. Step 1 makes the same
`issueInvoice` call as `examples/checkout-server.ts` and the demo shop,
which were.
