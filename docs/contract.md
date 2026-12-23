# The contract, and what has to be trusted

Part of [Waybill](../README.md).

A merchant deploys one `invoice_vault` contract. Each invoice gets a number,
and that number becomes the mux id of a muxed contract address (`W…`, CAP-84)
that points at the vault. So the vault has one balance and as many deposit
addresses as it has invoices.

1. The merchant calls `create_invoice` and gets a number, for example `1`.
2. The payer sends a plain token transfer to the vault's `W` address with mux
   id `1`. The payer never calls the vault.
3. The token contract credits the vault and puts `to_muxed_id: 1` in its
   `transfer` event.
4. The reconciler reads that event and reports it to the vault with `settle`.
5. Once the invoice is covered, the vault releases the funds to the merchant's
   payout address in the same call, minus a capped fee.

## What the reconciler can and cannot do

The reconciler is the only off-chain part, so the vault limits it:

- It can only call `settle`. It cannot withdraw, refund, or change any address.
- A report must fit inside funds the vault actually holds and has not already
  attributed to an invoice. Funds cannot be counted twice.
- Every report carries the position of the event it is about, and positions
  must move forward. An event cannot be reported twice.
- A position cannot be in a ledger that has not closed yet. Because the cursor
  only moves forward, one such report would otherwise shut out every transfer
  that came after it.

The reconciler keeps no database. Its only state is the cursor stored in the
vault, so it can be stopped, restarted or replaced at any time. Between
passes the service remembers the transfers it has read, in memory, so that a
pass reads only the ledgers that closed since the last one. A payment is seen
within a few seconds, and within about half a minute when the service watches
200 vaults, the most it takes unless told otherwise.

Transfers are settled in the order they came, and a payment that cannot be
settled now is not passed over for a later one: the cursor would have left it
behind for good. Mostly that is trouble on the network, over by the next pass.
But `settle` also pays a covered invoice out, and the token can refuse that
when the payout address has no trustline for it. The error does not say whose
it is, because the token numbers its errors from 1 like the vault. So after a
refusal the reconciler looks at the vault: if the invoice is open, not
expired, and the money is there, the refusal was the token's, and the payment
[waits](limits.md) until the account is put right. If the invoice expires or
the owner cancels it first, the payment no longer counts.

What is left: a faulty reconciler could attribute a real payment to the wrong
invoice of the same merchant. Released funds still go only to the merchant's
payout address, and `verify` ([verify.md](verify.md)) detects it.

## A checkout key for shops

The owner can name one more address, the invoicer, that may open invoices and
do nothing else. A shop's server holds that key instead of the owner's, so it
can bill every order without being able to refund, withdraw, or redirect
funds. `examples/checkout-server.ts` is such a server in one file.

## Interface

| Function | Caller | Notes |
|---|---|---|
| `__constructor(owner, payout, reconciler, fee_recipient, fee_bps)` | deployer | `fee_bps` is capped at 300 (3%) |
| `create_invoice(asset, amount, expires_at, meta_hash) -> u64` | owner | Numbers start at 1. `expires_at` 0 means no expiry |
| `settle(cursor, invoice_id, amount) -> Status` | reconciler | `cursor` is `{toid, event}` from the RPC event id; it must be after the last one and not ahead of the ledger |
| `issue_invoice(asset, amount, expires_at, meta_hash) -> u64` | invoicer | Same as `create_invoice`, for a shop's server |
| `set_invoicer(Option<Address>)` | owner | Names or removes the invoicer |
| `cancel(invoice_id)` | owner | Open or partially paid invoices only |
| `refund(invoice_id, to, amount)` | owner | From funds still held for that invoice |
| `withdraw_unallocated(asset, to, amount)` | owner | Funds sent with no or an unknown mux id |
| `set_payout(addr)`, `set_reconciler(addr)` | owner | |
| `get_invoice`, `config`, `invoicer`, `cursor`, `next_invoice_id`, `allocated`, `unallocated` | anyone | Read only |

Statuses: `Open`, `Partial`, `Paid`, `Cancelled`, `Refunded`.
