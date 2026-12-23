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
  `<t>.<body>` under the secret. `examples/webhook-receiver.ts` checks it.
- `amount` is what the invoice asked for, not what was received. What was
  really released is `net` + `fee`, which is more than `amount` when the
  payer sent too much: the vault releases all of it.
- A delivery is repeated until the server answers 2xx, waiting from 5 seconds
  up to 5 minutes between tries, and nothing after it is sent before it is
  taken. Once one is taken, the waits start over at 5 seconds. What is owed
  is read from the vault's own events, so a payment settled while the service
  or the shop was down is still delivered. The same event can arrive more
  than once, also after the shop took it (a timeout on the way back is
  enough); its `id` does not change. Delivery is at least once, never exactly
  once: the shop has to make a repeat harmless.
- Three things are written down instead of being skipped. An event whose
  invoice cannot be read is held back and tried again; if it stays
  unreadable it is set aside, so the ones after it go on, and it is tried on
  every later round. An event for an invoice the vault does not show as paid
  is never sent. And when the RPC no longer serves the ledgers after the
  last delivery, the service's recording fills in if it covers all of them;
  otherwise that stretch is kept as a gap. `GET /api/vaults/<id>/webhook`
  reports all of it: `failing`, `attempts`, `nextAttemptAt` (and the same as
  milliseconds from the answer, `nextAttemptIn`, for a reader whose clock is
  another), `parked`, `gap`.
  A gap means paid invoices in those ledgers may never have been reported;
  the vault still says which ones are paid (`get_invoice`, the dashboard,
  its CSV), and that is what to check the shop's orders against.
- Setting a webhook needs no account with the service. The owner's wallet
  signs a transaction that names the vault, the address and a one-time value
  from the service, and that cannot be submitted (its sequence number is 0).
  The service checks it against the owner in the vault's on-chain config.
- The service sends only to public `https` addresses. It checks what a name
  resolves to at the moment it connects, and does not follow redirects. An
  IPv6 address counts as public only inside global unicast (`2000::/3`),
  less the blocks for documentation, 6to4 and protocol assignments such as
  Teredo. So the forms that carry an IPv4 address at a fixed place (mapped,
  SIIT, compatible, 6to4, and NAT64 at the well-known or a local-use prefix)
  are refused, never unwrapped. A NAT64 prefix that a network picks inside
  global unicast, or an ISATAP address, cannot be told from a public one: a
  host behind such a network adds its prefix to `NOT_PUBLIC_IPV6` in
  `packages/reconciler/src/webhook.ts`.
  `npm run dev` also allows local addresses, as does
  `WAYBILL_WEBHOOK_ALLOW_LOCAL=1` for the service on its own; neither belongs
  on a public host.
