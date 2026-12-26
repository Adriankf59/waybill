# waybill-sdk

What a shop's server needs from [Waybill](https://github.com/Adriankf59/waybill),
stablecoin checkout on Stellar: an address for every order, webhooks it can
believe, and the paid orders it missed while it was down. Stellar testnet, not
audited.

## Install

It is not on the npm registry yet. Make the package from the repository, then
install the file:

```sh
git clone https://github.com/Adriankf59/waybill.git
cd waybill
npm install
npm run sdk:pack    # writes packages/sdk/waybill-sdk-0.1.0.tgz

cd ../your-shop
npm install ../waybill/packages/sdk/waybill-sdk-0.1.0.tgz @stellar/stellar-sdk@17
```

JavaScript modules with types, for Node 22.12 or newer. All but
`waybill-sdk/server` also runs in a browser. Keep to version 17 of the Stellar
SDK, the one this package uses, so that npm installs a single copy: a key made
by a second one is not taken for a key.

npm then reports two high severity findings, as of 24 December 2026. They are
in `axios`, which the Stellar SDK pins for a transport that its main entry, the
one used here, does not load.

## Open an invoice for an order

Signed with the checkout key, which can open invoices and do nothing else.

```ts
import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { Chain, depositAddress, Vault } from "waybill-sdk";

/** The address the customer pays to. It belongs to this order alone. */
export async function openInvoice(vaultId: string, checkoutSecret: string, token: string, order: string): Promise<string> {
  const vault = new Vault(new Chain(), vaultId); // Stellar testnet
  const { invoiceId } = await vault.issueInvoice(Keypair.fromSecret(checkoutSecret), {
    asset: token, // the token's contract address; knownAssets() lists USDC and XLM
    amount: 25_0000000n, // 25, with seven decimals
    metaHash: createHash("sha256").update(order).digest(), // the text itself stays with you
  });
  return depositAddress(vaultId, invoiceId);
}
```

A customer can pay in parts, but a part under a tenth of the invoice is not
counted unless it covers all that is left to pay. So say beside the address not
to try it with a small amount first.

## Check a webhook

```ts
import { createServer } from "node:http";
import type { PaidEvent } from "waybill-sdk";
import { verifyWebhook } from "waybill-sdk/server";

export const receiver = (secret: string, onPaid: (event: PaidEvent) => Promise<void>) =>
  createServer(async (request, response) => {
    try {
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 4096) return response.writeHead(413).end(); // an event is a few hundred characters
      }
      const event = verifyWebhook(request.headers["waybill-signature"], body, secret);
      if (event === null) return response.writeHead(401).end();
      await onPaid(event); // on disk before the answer; a repeat has the same event.id
      response.writeHead(204).end(); // anything but 2xx, and Waybill brings it again
    } catch {
      if (!response.headersSent) response.writeHead(503).end(); // not stored, or cut off half-way: uncaught, it would end this server
    }
  });
```

Waybill sends to public `https` addresses only, and this server speaks http: let
it listen on `127.0.0.1`, with a proxy that has a certificate in front.

## Catch up from the ledger

After an outage, or without a webhook at all. It reads an RPC and needs no key
and no server of Waybill's. Use an RPC you trust: it is believed about the
events and about the vault alike. The events are the ones the webhook brings,
with the same `id`. A question to the RPC ends after 20 seconds without an
answer. `paidSince` then throws and nothing has moved: ask again with the same
checkpoint.

```ts
import { Chain, paidSince, type PaidEvent } from "waybill-sdk";

/** Handles what was paid after `last`, and gives the checkpoint to store for the next time. */
export async function catchUp(vaultId: string, last: string | null, onPaid: (event: PaidEvent) => Promise<void>): Promise<string> {
  const { events, checkpoint, gap } = await paidSince(new Chain(), vaultId, last);
  for (const event of events) await onPaid(event); // the function your webhook calls
  if (gap !== null) console.warn("Ledgers nobody could show:", gap); // older than the RPC's seven days
  return checkpoint;
}
```

An event can come more than once, from either side, so `onPaid` has to make a
repeat harmless.

Whole programs are in [`examples/`](https://github.com/Adriankf59/waybill/tree/main/examples),
and the [guide](https://waybill.adrianfirmansyah.com/docs/) goes through them.
MIT licensed.
