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

- It can only call `settle`. It cannot withdraw, refund, or change any
  address.
- A report must fit inside funds the vault actually holds and has not already
  attributed to an invoice. Funds cannot be counted twice.
- Every report carries the position of the event it is about, and positions
  must move forward, so none can be used twice. The vault does not see the
  transfer itself: whether one lies at that position is what `verify` checks.
- A position cannot be in a ledger that has not closed yet. Because the cursor
  only moves forward, one such report would otherwise shut out every transfer
  that came after it.

The reconciler keeps no database. Its only state is the cursor stored in the
vault, so it can be stopped, restarted or replaced at any time. Between passes
the service remembers the transfers and invoices it has read, in memory, so
that a pass reads only the ledgers that closed since the last one, and asks
about an invoice again only when something about it can have changed. A payment
is seen within a few seconds, and within about half a minute when the service
watches 200 vaults, the most it takes unless told otherwise.

Which transfers it reports is a rule of the reconciler's, not of the vault's.
It passes over one that names no invoice, is in another asset, or came when
the invoice was closed or expired; a part payment under a tenth of the invoice
that does not cover the rest; and one that was sent before its invoice was
opened. That is decided once: the owner can send the money back, and it is not
counted afterwards ([limits.md](limits.md#payments-and-tokens)).

Transfers are settled in the order they came, and a payment that cannot be
settled now is not passed over for a later one: the cursor would have left it
behind for good. Mostly that is trouble on the network, over by the next pass.
But `settle` also pays a covered invoice out, and the token can refuse that
when the payout address has no trustline for it. The error does not say whose
it is, because the token numbers its errors from 1 like the vault. So after a
refusal the reconciler looks at the vault: if the invoice is open, not
expired, and the money is there, the refusal was the token's, and the payment
[waits](limits.md) until the account is put right. If the invoice expires or
the owner cancels it first, the payment no longer counts. A payment whose
settlement would cost more in network fees than the service pays waits in the
same way ([limits.md](limits.md#the-service)).

What is left: a faulty reconciler could attribute a real payment to the wrong
invoice of the same merchant, or pass over one that had to be counted.
Released funds still go only to the merchant's payout address, and `verify`
detects both ([verify.md](verify.md#the-books-of-any-vault)).

The same holds for whoever gets hold of the reconciler's key. They can mark an
order paid with another customer's payment, in every vault that names that
key, and can leave the payments that are on their way behind the cursor. They
cannot take the money. An owner ends it with `set_reconciler`; payments left
behind are then sent out by hand.

## What the vault refuses

A call that breaks a rule fails as a whole, with an error of the vault's own.
Each error has a test in [`test.rs`](../contracts/invoice_vault/src/test.rs),
and `npm run demo` has testnet's RPC simulate three of the attempts against a
vault made for the run. The vault's code refuses each, and nothing is sent.

| Attempt | Error | In `npm run demo` |
|---|---|---|
| Report more than the vault holds outside invoices, or the same money for a second invoice | `ExceedsUnallocated` (#8) | Simulated |
| Report from the position of the last report, or from before it | `StaleCursor` (#7) | Simulated |
| Report from a ledger that has not closed yet | `FutureCursor` (#12) | Simulated |
| Settle an invoice that is paid, cancelled or refunded | `NotPayable` (#5) | |
| Settle after the invoice's expiry | `Expired` (#6) | |
| Settle, cancel or refund a number that names no invoice | `InvoiceNotFound` (#4) | |
| An amount of zero or less, in any call | `InvalidAmount` (#2) | |
| Open an invoice that has expired already | `InvalidExpiry` (#3) | |
| Refund more than is held for the invoice | `ExceedsHeld` (#9) | |
| Cancel an invoice that is paid or closed | `NotCancellable` (#10) | |
| Open an invoice with a checkout key when the owner has named none | `NoInvoicer` (#11) | |
| Deploy a vault with a fee above 3% | `FeeTooHigh` (#1) | |

A call without the right key's signature never gets that far: the network
refuses it. The numbers are `VAULT_ERRORS` in
[`packages/sdk/src/vault.ts`](../packages/sdk/src/vault.ts). A token counts
its own errors from 1 as well, so a number alone does not say whose it is.

## A checkout key for shops

The owner can name one more address, the invoicer, that may open invoices and
do nothing else. A shop's server holds that key instead of the owner's, so it
can bill every order without being able to refund, withdraw, or redirect
funds. `examples/checkout-server.ts` is such a server in one file. It can
still open invoices nobody asked for, and in a token of its holder's own
making: the owner cancels those and names another key
([limits.md](limits.md)).

## Who can call what

| Key | Can call | Cannot |
|---|---|---|
| The owner's | `create_invoice`, `cancel`, `refund`, `withdraw_unallocated`, `set_payout`, `set_reconciler`, `set_invoicer` | Change the fee, the fee account, the owner or the code |
| The shop's checkout key | `issue_invoice` | Cancel, refund, withdraw or change an address |
| The reconciler's | `settle` | Withdraw, refund or change an address |
| Nobody's | The read-only functions below | |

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
| `withdraw_unallocated(asset, to, amount)` | owner | Funds no invoice took, such as those sent with no or an unknown mux id |
| `set_payout(addr)`, `set_reconciler(addr)` | owner | |
| `get_invoice`, `config`, `invoicer`, `cursor`, `next_invoice_id`, `allocated`, `unallocated` | anyone | Read only |

Statuses: `Open`, `Partial`, `Paid`, `Cancelled`, `Refunded`.
