# Webhooks

Part of [Waybill](../README.md).

A shop's server can be told when an invoice is paid. The vault's owner opens
**Webhook** at the bottom of the dashboard and enters an address; the
dashboard then shows a signing secret, once. From then on the reconciler
service sends one POST per paid invoice:

```json
{
  "id": "26984476361957376-1",
  "type": "invoice.paid",
  "vault": "C…",
  "invoice": "2",
  "asset": "C… (token contract)",
  "amount": "20000000",
  "net": "19900000",
  "fee": "100000",
  "payout": "G…",
  "ledger": 6282851,
  "tx": "b65bb6b0…",
  "paidAt": "2026-12-16T16:20:11Z"
}
```

- `Waybill-Signature: t=<unix seconds>,v1=<hex>` is an HMAC-SHA256 of
  `<t>.<body>` under the secret. [Checking one](#checking-one) is one call.
- `amount` is what the invoice asked for, not what was received. What was
  really released is `net` + `fee`, which is more than `amount` when the payer
  sent too much: the vault releases all of it.
- The service looks for the paid event right after it has settled a payment.
  When the RPC does not show it yet, because the server that answered is a
  ledger behind, it looks once more about 5 seconds later, and from then on
  once a minute.
- A delivery is repeated until the server answers 2xx, waiting from 5 seconds
  up to 5 minutes between tries, and nothing after it is sent before it is
  taken. Each try has 5 seconds for an answer, from start to end. Once one is
  taken, the waits start over at 5 seconds. A shop that is slow or away holds
  up its own events only: settlements and other shops go on. What is owed is
  read from the vault's own events, so a payment settled while the service or
  the shop was down is still delivered. The same event can arrive more than
  once, also after the shop took it (a timeout on the way back is enough); its
  `id` does not change. Delivery is at least once, never exactly once: the
  shop has to make a repeat harmless.
- Three things are written down instead of being skipped. An event whose
  invoice cannot be read is held back and tried again; if it stays unreadable
  it is set aside, so the ones after it go on, and it is tried on every later
  round. An event for an invoice the vault does not show as paid is never
  sent. And when the RPC no longer serves the ledgers after the checkpoint, the
  service's recording fills in if it covers all of them; otherwise that stretch
  is kept as a gap. The checkpoint is the last delivery, or for a shop that
  sells nothing for a while the ledger up to which nothing is owed, so a quiet
  week leaves no gap. `GET /api/vaults/<id>/webhook` reports all of it:
  `failing`, `attempts`, `nextAttemptAt` (and the same as milliseconds from
  the answer, `nextAttemptIn`, for a reader whose clock is another), `parked`,
  `gap`. A gap means paid invoices in those ledgers may never have been
  reported; the vault still says which ones are paid (`get_invoice`, the
  dashboard, its CSV), and that is what to check the shop's orders against.
  With a recording of its own a shop can read them back itself, as
  [below](#catching-up-from-the-ledger).
- Setting a webhook needs no account with the service. The owner's wallet
  signs a transaction that names the vault, the address and a one-time value
  from the service, and that cannot be submitted (its sequence number is 0).
  The service checks it against the owner in the vault's on-chain config, and
  asks the ledger whether that key still signs for the owner's account by
  itself. A request that is sent twice counts once.
- An address that was replaced or removed hears nothing more. The new one goes
  on from the same checkpoint, so it can hear an event again that was on its
  way to the old one.
- The service sends only to public `https` addresses. It checks what a name
  resolves to at the moment it connects, and does not follow redirects. It asks
  the name server itself, so a name that stands only in the machine's own hosts
  file is not found. `npm run dev` also allows local addresses, as does
  `WAYBILL_WEBHOOK_ALLOW_LOCAL=1` for the service on its own; neither belongs
  on a public host.
- An IPv6 address counts as public only inside global unicast (`2000::/3`),
  less the blocks for documentation, 6to4 and protocol assignments such as
  Teredo. So the forms that carry an IPv4 address at a fixed place (mapped,
  SIIT, compatible, 6to4, and NAT64 at the well-known or a local-use prefix)
  are refused, never unwrapped. A NAT64 prefix that a network picks inside
  global unicast, or an ISATAP address, cannot be told from a public one: a
  host behind such a network adds its prefix to `NOT_PUBLIC_IPV6` in
  `packages/reconciler/src/webhook.ts`.

## Checking one

`verifyWebhook` is in the SDK's Node-only half
([`packages/sdk/src/server.ts`](../packages/sdk/src/server.ts)), apart from
the part a browser loads:

```ts
const event = verifyWebhook(request.headers["waybill-signature"], body, secret);
if (event === null) return response.writeHead(401).end();
await onPaid(event); // on disk before the answer; a repeat has the same event.id
response.writeHead(204).end(); // anything but 2xx, and Waybill brings it again
```

`body` is the text exactly as it arrived, not JSON that was parsed and written
again. The answer is null when the signature is missing or not Waybill's, when
it is more than five minutes from the server's clock, and when the body is not
a whole `invoice.paid` event, each field checked. An empty secret signs
nothing.

Keep the whole handler in one `try` and answer 503 from its `catch`. A sender
that hangs up half-way makes the reading of the body throw, and Node ends a
process whose handler lets that through. Cut the body off as well: an event is
a few hundred characters.
[`examples/webhook-receiver.ts`](../examples/webhook-receiver.ts) is a whole
server around it. It listens on this machine only, since Waybill sends to
`https` addresses and a proxy stands in front of it; `WAYBILL_HOST` sets
another address, `0.0.0.0` in a container.

`invoice.paid` is the only event there is today. A receiver that wants to tell
an unsigned request from a signed event of a kind it does not know uses the
two halves apart, as the demo shop does: `signedByWaybill` for the signature
and `readPaidEvent` for the body.

## Catching up from the ledger

The webhook is the ledger's own event, brought over. So a shop that was down
can also read what it missed by itself: a public RPC serves a vault's events
for about seven days, with no key and no server of Waybill's. Use one you
trust: it is believed about the events and about the vault alike.

```ts
const { events, checkpoint, gap } = await paidSince(new Chain(), VAULT, lastCheckpoint);
for (const event of events) await onPaid(event); // the function your webhook calls
if (gap !== null) console.warn("Ledgers nobody could show:", gap); // older than the RPC's seven days
await store(checkpoint);
```

The events are the ones the webhook carries, with the same `id`, and only
those of invoices the vault itself shows as paid. This was held against a
webhook on testnet on 23 December 2026: a shop was taken offline for a new
order, `paidSince` had the payment while the shop still answered 402 for the
file, and the body of the webhook that got through later was the same text,
character for character.

- The first time, pass `null` for the checkpoint: it reads back as far as
  there is something to read. After that pass the `checkpoint` of the last
  call, stored once its events were handled.
- `gap` names ledgers that neither the RPC nor a recording could show. It is
  said once and the checkpoint goes past it, so write it down, and ask the
  vault (`Vault.invoice`) about the orders still open from then.
- `unconfirmed` is an event whose invoice the vault does not call paid. The
  list ends before it, and the next call starts there again.
- `unreadable` counts events that were left out because no paid invoice can be
  read from them: an amount is missing, or a hash, a time or an address does not
  have its form. A Waybill vault makes none, so more than zero says that the
  contract, the RPC or the recording is not what it should be. The checkpoint
  goes past such an event, so ask the vault about the orders still open.
- A recording of the vault, passed as `{ recording }`, fills in what the RPC
  has dropped
  ([verify.md](verify.md#recordings-history-older-than-the-rpc-serves)).

[`examples/recover-from-ledger.ts`](../examples/recover-from-ledger.ts) is a
shop that does this when it starts and then takes webhooks, both into one
function. The same list in the terminal, for any vault:

```sh
npm run recover -- --vault <contract id>                       # every paid order it can find, and a checkpoint
npm run recover -- --vault <contract id> --after <checkpoint>  # only what was paid since
npm run -s recover -- --vault <contract id> --json             # the events as a webhook carries them
```

It needs no key and only reads. It exits with 1 when an order may be missing
after `--after`, when an event was left out because it could not be read as a
paid order (`unreadable`), or when an invoice does not show as paid yet, and
with 2 when nothing could be read. When `history/<contract id>.json` exists it
uses that recording for what the RPC has dropped, and says so.
