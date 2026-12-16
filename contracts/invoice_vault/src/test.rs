extern crate std;

use soroban_sdk::{
    testutils::{
        Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke, MuxedAddress as _,
    },
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, Event as _, IntoVal, MuxedAddress, Val, Vec,
};

use crate::{
    Config, Cursor, Error, InvoiceCancelled, InvoiceCreated, InvoicePaid, InvoiceRefunded,
    InvoiceSettled, InvoiceVault, InvoiceVaultClient, InvoicerChanged, PayoutChanged,
    ReconcilerChanged, Status, UnallocatedWithdrawn, MAX_FEE_BPS,
};

const NOW: u64 = 1_800_000_000;
/// Ledger the tests run in. Transfers are reported from ledgers before it.
const LEDGER: u32 = 1_000;
const FEE_BPS: u32 = 50; // 0.5%
const UNIT: i128 = 10_000_000; // 7 decimals, like Stellar assets

struct Setup {
    env: Env,
    vault: InvoiceVaultClient<'static>,
    asset: Address,
    token: TokenClient<'static>,
    owner: Address,
    payout: Address,
    reconciler: Address,
    fee_recipient: Address,
    payer: Address,
}

impl Setup {
    fn new() -> Self {
        Self::with_fee(FEE_BPS)
    }

    fn with_fee(fee_bps: u32) -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(NOW);
        env.ledger().set_sequence_number(LEDGER);

        let owner = Address::generate(&env);
        let payout = Address::generate(&env);
        let reconciler = Address::generate(&env);
        let fee_recipient = Address::generate(&env);
        let payer = Address::generate(&env);

        let asset = new_asset(&env, &payer, 1_000_000 * UNIT);
        let token = TokenClient::new(&env, &asset);

        let vault_id = env.register(
            InvoiceVault,
            (&owner, &payout, &reconciler, &fee_recipient, fee_bps),
        );
        let vault = InvoiceVaultClient::new(&env, &vault_id);

        Setup {
            env,
            vault,
            asset,
            token,
            owner,
            payout,
            reconciler,
            fee_recipient,
            payer,
        }
    }

    fn meta(&self) -> BytesN<32> {
        BytesN::from_array(&self.env, &[7; 32])
    }

    /// Opens an invoice with no expiry.
    fn invoice(&self, amount: i128) -> u64 {
        self.vault
            .create_invoice(&self.asset, &amount, &0, &self.meta())
    }

    /// What a payer does: a plain token transfer to the invoice's `W` address.
    fn pay(&self, invoice_id: u64, amount: i128) {
        let deposit = MuxedAddress::new(self.vault.address.clone(), invoice_id);
        self.token.transfer(&self.payer, &deposit, &amount);
    }

    fn vault_balance(&self) -> i128 {
        self.token.balance(&self.vault.address)
    }

    /// From here on only `who` signs, and only for this one call.
    fn only(&self, who: &Address, fn_name: &'static str, args: Vec<Val>) {
        self.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: &self.vault.address,
                fn_name,
                args,
                sub_invokes: &[],
            },
        }]);
    }
}

fn new_asset(env: &Env, holder: &Address, amount: i128) -> Address {
    let issuer = Address::generate(env);
    let asset = env.register_stellar_asset_contract_v2(issuer).address();
    StellarAssetClient::new(env, &asset).mint(holder, &amount);
    asset
}

/// Cursor for the `event`-th event of the first transaction in `ledger`.
fn at(ledger: u32, event: u32) -> Cursor {
    Cursor {
        toid: u64::from(ledger) << 32,
        event,
    }
}

// --- constructor -----------------------------------------------------------

#[test]
fn constructor_stores_roles_and_fee() {
    let s = Setup::new();
    assert_eq!(
        s.vault.config(),
        Config {
            owner: s.owner.clone(),
            payout: s.payout.clone(),
            reconciler: s.reconciler.clone(),
            fee_recipient: s.fee_recipient.clone(),
            fee_bps: FEE_BPS,
        }
    );
    assert_eq!(s.vault.next_invoice_id(), 1);
    assert_eq!(s.vault.cursor(), None);
}

#[test]
fn constructor_accepts_the_maximum_fee() {
    let s = Setup::with_fee(MAX_FEE_BPS);
    assert_eq!(s.vault.config().fee_bps, MAX_FEE_BPS);
}

#[test]
#[should_panic(expected = "Error(Contract, #1)")]
fn constructor_rejects_a_fee_above_the_maximum() {
    Setup::with_fee(MAX_FEE_BPS + 1);
}

// --- create_invoice --------------------------------------------------------

#[test]
fn invoices_are_numbered_from_one() {
    let s = Setup::new();
    assert_eq!(s.invoice(10 * UNIT), 1);
    assert_eq!(s.invoice(20 * UNIT), 2);
    assert_eq!(s.vault.next_invoice_id(), 3);

    let invoice = s.vault.get_invoice(&2);
    assert_eq!(invoice.asset, s.asset);
    assert_eq!(invoice.amount, 20 * UNIT);
    assert_eq!(invoice.received, 0);
    assert_eq!(invoice.status, Status::Open);
    assert_eq!(invoice.meta_hash, s.meta());
}

#[test]
fn create_invoice_emits_an_event() {
    let s = Setup::new();
    let expires_at = NOW + 3600;
    let id = s
        .vault
        .create_invoice(&s.asset, &(5 * UNIT), &expires_at, &s.meta());
    assert_eq!(
        s.env.events().all().filter_by_contract(&s.vault.address),
        [InvoiceCreated {
            invoice_id: id,
            asset: s.asset.clone(),
            amount: 5 * UNIT,
            expires_at,
            meta_hash: s.meta(),
        }
        .to_xdr(&s.env, &s.vault.address)]
    );
}

#[test]
fn create_invoice_rejects_bad_input() {
    let s = Setup::new();
    assert_eq!(
        s.vault.try_create_invoice(&s.asset, &0, &0, &s.meta()),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        s.vault.try_create_invoice(&s.asset, &-1, &0, &s.meta()),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        s.vault.try_create_invoice(&s.asset, &UNIT, &NOW, &s.meta()),
        Err(Ok(Error::InvalidExpiry))
    );
    // A rejected call does not use up a number.
    assert_eq!(s.vault.next_invoice_id(), 1);
}

#[test]
fn unknown_invoice_is_reported() {
    let s = Setup::new();
    assert_eq!(s.vault.try_get_invoice(&1), Err(Ok(Error::InvoiceNotFound)));
    assert_eq!(s.vault.try_get_invoice(&0), Err(Ok(Error::InvoiceNotFound)));
}

// --- settle and release ----------------------------------------------------

#[test]
fn full_payment_is_released_with_the_fee_taken() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);

    // The transfer alone changes nothing in the vault's books.
    s.pay(id, 100 * UNIT);
    assert_eq!(s.vault_balance(), 100 * UNIT);
    assert_eq!(s.vault.unallocated(&s.asset), 100 * UNIT);
    assert_eq!(s.vault.get_invoice(&id).status, Status::Open);

    assert_eq!(
        s.vault.settle(&at(100, 0), &id, &(100 * UNIT)),
        Status::Paid
    );

    let fee = 100 * UNIT * 50 / 10_000;
    assert_eq!(s.token.balance(&s.fee_recipient), fee);
    assert_eq!(s.token.balance(&s.payout), 100 * UNIT - fee);
    assert_eq!(s.vault_balance(), 0);
    assert_eq!(s.vault.allocated(&s.asset), 0);
    assert_eq!(s.vault.cursor(), Some(at(100, 0)));

    let invoice = s.vault.get_invoice(&id);
    assert_eq!(invoice.status, Status::Paid);
    assert_eq!(invoice.received, 100 * UNIT);
    assert_eq!(invoice.paid_out, 100 * UNIT);
    assert_eq!(invoice.held(), 0);
}

#[test]
fn settle_emits_settled_then_paid() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);
    s.pay(id, 100 * UNIT);
    s.vault.settle(&at(100, 3), &id, &(100 * UNIT));

    let fee = 100 * UNIT * 50 / 10_000;
    assert_eq!(
        s.env.events().all().filter_by_contract(&s.vault.address),
        [
            InvoiceSettled {
                invoice_id: id,
                amount: 100 * UNIT,
                held: 100 * UNIT,
                toid: at(100, 3).toid,
                event: 3,
            }
            .to_xdr(&s.env, &s.vault.address),
            InvoicePaid {
                invoice_id: id,
                payout: s.payout.clone(),
                net: 100 * UNIT - fee,
                fee,
            }
            .to_xdr(&s.env, &s.vault.address),
        ]
    );
}

#[test]
fn partial_payments_are_held_until_the_invoice_is_covered() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);

    s.pay(id, 40 * UNIT);
    assert_eq!(
        s.vault.settle(&at(100, 0), &id, &(40 * UNIT)),
        Status::Partial
    );
    assert_eq!(s.vault.allocated(&s.asset), 40 * UNIT);
    assert_eq!(s.vault.unallocated(&s.asset), 0);
    assert_eq!(s.token.balance(&s.payout), 0);
    assert_eq!(s.vault.get_invoice(&id).held(), 40 * UNIT);

    s.pay(id, 60 * UNIT);
    assert_eq!(s.vault.settle(&at(101, 0), &id, &(60 * UNIT)), Status::Paid);
    assert_eq!(s.vault.allocated(&s.asset), 0);
    assert_eq!(s.vault_balance(), 0);
    assert_eq!(
        s.token.balance(&s.payout) + s.token.balance(&s.fee_recipient),
        100 * UNIT
    );
}

#[test]
fn overpayment_is_released_in_full() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);
    s.pay(id, 130 * UNIT);
    assert_eq!(
        s.vault.settle(&at(100, 0), &id, &(130 * UNIT)),
        Status::Paid
    );

    let fee = 130 * UNIT * 50 / 10_000;
    assert_eq!(s.token.balance(&s.payout), 130 * UNIT - fee);
    assert_eq!(s.token.balance(&s.fee_recipient), fee);
    assert_eq!(s.vault.get_invoice(&id).paid_out, 130 * UNIT);
}

#[test]
fn fee_rounds_down_and_can_be_zero() {
    // 0.5% of 199 is 0.995: the fee recipient gets nothing.
    let s = Setup::new();
    let id = s.invoice(199);
    s.pay(id, 199);
    s.vault.settle(&at(100, 0), &id, &199);
    assert_eq!(s.token.balance(&s.fee_recipient), 0);
    assert_eq!(s.token.balance(&s.payout), 199);

    let free = Setup::with_fee(0);
    let id = free.invoice(100 * UNIT);
    free.pay(id, 100 * UNIT);
    free.vault.settle(&at(100, 0), &id, &(100 * UNIT));
    assert_eq!(free.token.balance(&free.fee_recipient), 0);
    assert_eq!(free.token.balance(&free.payout), 100 * UNIT);
}

#[test]
fn invoices_in_different_assets_are_tracked_separately() {
    let s = Setup::new();
    let other = new_asset(&s.env, &s.payer, 1_000 * UNIT);
    let other_token = TokenClient::new(&s.env, &other);

    let first = s.invoice(100 * UNIT);
    let second = s.vault.create_invoice(&other, &(50 * UNIT), &0, &s.meta());

    s.pay(first, 40 * UNIT);
    s.vault.settle(&at(100, 0), &first, &(40 * UNIT));

    // Funds in one asset cannot back an invoice in another.
    assert_eq!(
        s.vault.try_settle(&at(101, 0), &second, &(50 * UNIT)),
        Err(Ok(Error::ExceedsUnallocated))
    );

    other_token.transfer(
        &s.payer,
        MuxedAddress::new(s.vault.address.clone(), second),
        &(50 * UNIT),
    );
    assert_eq!(
        s.vault.settle(&at(101, 0), &second, &(50 * UNIT)),
        Status::Paid
    );
    assert_eq!(s.vault.allocated(&s.asset), 40 * UNIT);
    assert_eq!(s.vault.allocated(&other), 0);
}

// --- settle: the two guards ------------------------------------------------

#[test]
fn settle_cannot_report_more_than_arrived() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);

    assert_eq!(
        s.vault.try_settle(&at(100, 0), &id, &(100 * UNIT)),
        Err(Ok(Error::ExceedsUnallocated))
    );

    s.pay(id, 60 * UNIT);
    assert_eq!(
        s.vault.try_settle(&at(100, 0), &id, &(60 * UNIT + 1)),
        Err(Ok(Error::ExceedsUnallocated))
    );
    // A rejected report leaves the cursor where it was.
    assert_eq!(s.vault.cursor(), None);
}

#[test]
fn the_same_funds_cannot_be_counted_for_two_invoices() {
    let s = Setup::new();
    let first = s.invoice(100 * UNIT);
    let second = s.invoice(100 * UNIT);

    s.pay(first, 60 * UNIT);
    s.vault.settle(&at(100, 0), &first, &(60 * UNIT));

    // The 60 is now held for the first invoice; nothing is left to attribute.
    assert_eq!(
        s.vault.try_settle(&at(101, 0), &second, &(60 * UNIT)),
        Err(Ok(Error::ExceedsUnallocated))
    );
    assert_eq!(s.vault.get_invoice(&second).status, Status::Open);
}

#[test]
fn an_event_cannot_be_settled_twice() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);
    s.pay(id, 80 * UNIT);
    s.vault.settle(&at(100, 5), &id, &(40 * UNIT));

    // Same position, an earlier event in the same transaction, an earlier
    // ledger: all refused, even though 40 is still unallocated.
    for stale in [at(100, 5), at(100, 4), at(99, 9)] {
        assert_eq!(
            s.vault.try_settle(&stale, &id, &(40 * UNIT)),
            Err(Ok(Error::StaleCursor))
        );
    }
    assert_eq!(s.vault.get_invoice(&id).received, 40 * UNIT);

    // A later event in the same transaction, or any later ledger, is fine.
    s.vault.settle(&at(100, 6), &id, &(10 * UNIT));
    s.vault.settle(&at(101, 0), &id, &(10 * UNIT));
    assert_eq!(s.vault.cursor(), Some(at(101, 0)));
}

#[test]
fn a_cursor_cannot_be_ahead_of_the_ledger() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);
    s.pay(id, 80 * UNIT);

    // One report from far ahead would leave every later one stale.
    let far_ahead = Cursor {
        toid: u64::MAX,
        event: u32::MAX,
    };
    for ahead in [at(LEDGER + 1, 0), far_ahead] {
        assert_eq!(
            s.vault.try_settle(&ahead, &id, &(40 * UNIT)),
            Err(Ok(Error::FutureCursor))
        );
    }
    assert_eq!(s.vault.cursor(), None);
    assert_eq!(s.vault.get_invoice(&id).received, 0);

    // The current ledger is the latest a report can name, anywhere inside it.
    let last_in_ledger = Cursor {
        toid: (u64::from(LEDGER) << 32) | 0xffff_ffff,
        event: u32::MAX,
    };
    s.vault.settle(&at(LEDGER, 0), &id, &(40 * UNIT));
    s.vault.settle(&last_in_ledger, &id, &(40 * UNIT));

    // Once that ledger has closed, the next one can be reported.
    s.env.ledger().set_sequence_number(LEDGER + 1);
    s.pay(id, 20 * UNIT);
    assert_eq!(
        s.vault.settle(&at(LEDGER + 1, 0), &id, &(20 * UNIT)),
        Status::Paid
    );
}

#[test]
fn settle_rejects_what_cannot_be_paid() {
    let s = Setup::new();
    let paid = s.invoice(10 * UNIT);
    let cancelled = s.invoice(10 * UNIT);
    let expiring = s
        .vault
        .create_invoice(&s.asset, &(10 * UNIT), &(NOW + 60), &s.meta());

    s.pay(paid, 50 * UNIT);
    s.vault.settle(&at(100, 0), &paid, &(10 * UNIT));
    s.vault.cancel(&cancelled);

    assert_eq!(
        s.vault.try_settle(&at(101, 0), &paid, &0),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        s.vault.try_settle(&at(101, 0), &99, &UNIT),
        Err(Ok(Error::InvoiceNotFound))
    );
    assert_eq!(
        s.vault.try_settle(&at(101, 0), &0, &UNIT),
        Err(Ok(Error::InvoiceNotFound))
    );
    assert_eq!(
        s.vault.try_settle(&at(101, 0), &paid, &UNIT),
        Err(Ok(Error::NotPayable))
    );
    assert_eq!(
        s.vault.try_settle(&at(101, 0), &cancelled, &UNIT),
        Err(Ok(Error::NotPayable))
    );

    // Payable up to and including the expiry second, not after.
    s.env.ledger().set_timestamp(NOW + 60);
    assert_eq!(
        s.vault.settle(&at(101, 0), &expiring, &UNIT),
        Status::Partial
    );
    s.env.ledger().set_timestamp(NOW + 61);
    assert_eq!(
        s.vault.try_settle(&at(102, 0), &expiring, &UNIT),
        Err(Ok(Error::Expired))
    );
}

// --- cancel and refund -----------------------------------------------------

#[test]
fn cancel_closes_an_unpaid_invoice() {
    let s = Setup::new();
    let open = s.invoice(10 * UNIT);
    let partial = s.invoice(10 * UNIT);
    let paid = s.invoice(10 * UNIT);

    s.pay(partial, 4 * UNIT);
    s.vault.settle(&at(100, 0), &partial, &(4 * UNIT));
    s.pay(paid, 10 * UNIT);
    s.vault.settle(&at(101, 0), &paid, &(10 * UNIT));

    s.vault.cancel(&open);
    assert_eq!(s.vault.get_invoice(&open).status, Status::Cancelled);

    s.vault.cancel(&partial);
    assert_eq!(
        s.env.events().all().filter_by_contract(&s.vault.address),
        [InvoiceCancelled {
            invoice_id: partial,
            held: 4 * UNIT,
        }
        .to_xdr(&s.env, &s.vault.address)]
    );
    // What was held stays attributed, so it cannot be withdrawn as stray funds.
    assert_eq!(s.vault.allocated(&s.asset), 4 * UNIT);
    assert_eq!(s.vault.unallocated(&s.asset), 0);

    assert_eq!(s.vault.try_cancel(&paid), Err(Ok(Error::NotCancellable)));
    assert_eq!(s.vault.try_cancel(&open), Err(Ok(Error::NotCancellable)));
    assert_eq!(s.vault.try_cancel(&99), Err(Ok(Error::InvoiceNotFound)));
}

#[test]
fn refund_returns_held_funds_and_keeps_the_invoice_payable() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);
    let refund_to = Address::generate(&s.env);

    s.pay(id, 60 * UNIT);
    s.vault.settle(&at(100, 0), &id, &(60 * UNIT));

    s.vault.refund(&id, &refund_to, &(20 * UNIT));
    assert_eq!(
        s.env.events().all().filter_by_contract(&s.vault.address),
        [InvoiceRefunded {
            invoice_id: id,
            to: refund_to.clone(),
            amount: 20 * UNIT,
            held: 40 * UNIT,
        }
        .to_xdr(&s.env, &s.vault.address)]
    );
    assert_eq!(s.token.balance(&refund_to), 20 * UNIT);
    assert_eq!(s.vault.get_invoice(&id).status, Status::Partial);
    assert_eq!(s.vault.allocated(&s.asset), 40 * UNIT);

    s.vault.refund(&id, &refund_to, &(40 * UNIT));
    assert_eq!(s.token.balance(&refund_to), 60 * UNIT);
    assert_eq!(s.vault.get_invoice(&id).status, Status::Open);
    assert_eq!(s.vault.allocated(&s.asset), 0);
    assert_eq!(s.vault_balance(), 0);

    // Refunded money does not count towards the invoice any more.
    s.pay(id, 100 * UNIT);
    assert_eq!(
        s.vault.settle(&at(101, 0), &id, &(100 * UNIT)),
        Status::Paid
    );
    let invoice = s.vault.get_invoice(&id);
    assert_eq!(invoice.received, 160 * UNIT);
    assert_eq!(invoice.refunded, 60 * UNIT);
    assert_eq!(invoice.paid_out, 100 * UNIT);
}

#[test]
fn a_cancelled_invoice_becomes_refunded_once_emptied() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);
    s.pay(id, 30 * UNIT);
    s.vault.settle(&at(100, 0), &id, &(30 * UNIT));
    s.vault.cancel(&id);

    s.vault.refund(&id, &s.payer, &(10 * UNIT));
    assert_eq!(s.vault.get_invoice(&id).status, Status::Cancelled);
    s.vault.refund(&id, &s.payer, &(20 * UNIT));
    assert_eq!(s.vault.get_invoice(&id).status, Status::Refunded);
    assert_eq!(s.vault.allocated(&s.asset), 0);
}

#[test]
fn refund_is_limited_to_what_is_held() {
    let s = Setup::new();
    let partial = s.invoice(100 * UNIT);
    let open = s.invoice(100 * UNIT);
    let paid = s.invoice(10 * UNIT);

    s.pay(partial, 30 * UNIT);
    s.vault.settle(&at(100, 0), &partial, &(30 * UNIT));
    s.pay(paid, 10 * UNIT);
    s.vault.settle(&at(101, 0), &paid, &(10 * UNIT));
    // Stray funds in the vault must not be reachable through another invoice.
    s.pay(0, 500 * UNIT);

    assert_eq!(
        s.vault.try_refund(&partial, &s.payer, &(30 * UNIT + 1)),
        Err(Ok(Error::ExceedsHeld))
    );
    assert_eq!(
        s.vault.try_refund(&open, &s.payer, &1),
        Err(Ok(Error::ExceedsHeld))
    );
    assert_eq!(
        s.vault.try_refund(&paid, &s.payer, &1),
        Err(Ok(Error::ExceedsHeld))
    );
    assert_eq!(
        s.vault.try_refund(&partial, &s.payer, &0),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        s.vault.try_refund(&99, &s.payer, &1),
        Err(Ok(Error::InvoiceNotFound))
    );
}

// --- funds without an invoice ----------------------------------------------

#[test]
fn stray_funds_can_be_withdrawn_but_held_funds_cannot() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);
    let to = Address::generate(&s.env);

    s.pay(id, 40 * UNIT);
    s.vault.settle(&at(100, 0), &id, &(40 * UNIT));
    // No mux id, mux id 0, and a number that names no invoice.
    s.token.transfer(&s.payer, &s.vault.address, &(5 * UNIT));
    s.pay(0, 3 * UNIT);
    s.pay(777, 2 * UNIT);

    assert_eq!(s.vault.unallocated(&s.asset), 10 * UNIT);
    assert_eq!(
        s.vault
            .try_withdraw_unallocated(&s.asset, &to, &(10 * UNIT + 1)),
        Err(Ok(Error::ExceedsUnallocated))
    );
    assert_eq!(
        s.vault.try_withdraw_unallocated(&s.asset, &to, &0),
        Err(Ok(Error::InvalidAmount))
    );

    s.vault.withdraw_unallocated(&s.asset, &to, &(10 * UNIT));
    assert_eq!(
        s.env.events().all().filter_by_contract(&s.vault.address),
        [UnallocatedWithdrawn {
            asset: s.asset.clone(),
            to: to.clone(),
            amount: 10 * UNIT,
        }
        .to_xdr(&s.env, &s.vault.address)]
    );
    assert_eq!(s.token.balance(&to), 10 * UNIT);
    assert_eq!(s.vault_balance(), 40 * UNIT);
    assert_eq!(s.vault.unallocated(&s.asset), 0);
}

// --- roles -----------------------------------------------------------------

#[test]
fn owner_can_change_payout_and_reconciler() {
    let s = Setup::new();
    let new_payout = Address::generate(&s.env);
    let new_reconciler = Address::generate(&s.env);

    s.vault.set_payout(&new_payout);
    assert_eq!(
        s.env.events().all().filter_by_contract(&s.vault.address),
        [PayoutChanged {
            payout: new_payout.clone(),
        }
        .to_xdr(&s.env, &s.vault.address)]
    );
    s.vault.set_reconciler(&new_reconciler);
    assert_eq!(
        s.env.events().all().filter_by_contract(&s.vault.address),
        [ReconcilerChanged {
            reconciler: new_reconciler.clone(),
        }
        .to_xdr(&s.env, &s.vault.address)]
    );
    assert_eq!(s.vault.config().payout, new_payout);
    assert_eq!(s.vault.config().reconciler, new_reconciler);

    // The next release goes to the new payout address.
    let id = s.invoice(100 * UNIT);
    s.pay(id, 100 * UNIT);
    s.vault.settle(&at(100, 0), &id, &(100 * UNIT));
    assert_eq!(s.token.balance(&s.payout), 0);
    assert!(s.token.balance(&new_payout) > 0);
}

#[test]
fn only_the_reconciler_can_settle() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);
    s.pay(id, 100 * UNIT);
    let args = || (at(100, 0), id, 10 * UNIT).into_val(&s.env);

    for intruder in [&s.owner, &s.payer, &s.fee_recipient] {
        s.only(intruder, "settle", args());
        assert!(s.vault.try_settle(&at(100, 0), &id, &(10 * UNIT)).is_err());
    }

    s.only(&s.reconciler, "settle", args());
    assert_eq!(
        s.vault.settle(&at(100, 0), &id, &(10 * UNIT)),
        Status::Partial
    );
}

#[test]
fn a_replaced_reconciler_loses_access() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);
    s.pay(id, 100 * UNIT);
    let replacement = Address::generate(&s.env);
    s.vault.set_reconciler(&replacement);

    s.only(
        &s.reconciler,
        "settle",
        (at(100, 0), id, 10 * UNIT).into_val(&s.env),
    );
    assert!(s.vault.try_settle(&at(100, 0), &id, &(10 * UNIT)).is_err());
}

#[test]
fn the_reconciler_can_do_nothing_but_settle() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);
    s.pay(id, 40 * UNIT);
    s.vault.settle(&at(100, 0), &id, &(40 * UNIT));
    s.pay(0, 5 * UNIT);
    let thief = s.reconciler.clone();

    s.only(
        &thief,
        "create_invoice",
        (&s.asset, UNIT, 0u64, s.meta()).into_val(&s.env),
    );
    assert!(s
        .vault
        .try_create_invoice(&s.asset, &UNIT, &0, &s.meta())
        .is_err());

    s.only(&thief, "cancel", (id,).into_val(&s.env));
    assert!(s.vault.try_cancel(&id).is_err());

    s.only(&thief, "refund", (id, &thief, UNIT).into_val(&s.env));
    assert!(s.vault.try_refund(&id, &thief, &UNIT).is_err());

    s.only(
        &thief,
        "withdraw_unallocated",
        (&s.asset, &thief, UNIT).into_val(&s.env),
    );
    assert!(s
        .vault
        .try_withdraw_unallocated(&s.asset, &thief, &UNIT)
        .is_err());

    s.only(&thief, "set_payout", (&thief,).into_val(&s.env));
    assert!(s.vault.try_set_payout(&thief).is_err());

    s.only(&thief, "set_reconciler", (&thief,).into_val(&s.env));
    assert!(s.vault.try_set_reconciler(&thief).is_err());

    assert_eq!(s.token.balance(&thief), 0);
    assert_eq!(s.vault.config().payout, s.payout);
}

#[test]
fn the_owner_signs_every_owner_action() {
    let s = Setup::new();
    let id = s.invoice(100 * UNIT);
    s.pay(id, 40 * UNIT);
    s.vault.settle(&at(100, 0), &id, &(40 * UNIT));
    s.pay(0, 5 * UNIT);
    let to = Address::generate(&s.env);

    s.only(
        &s.owner,
        "create_invoice",
        (&s.asset, UNIT, 0u64, s.meta()).into_val(&s.env),
    );
    assert_eq!(s.vault.create_invoice(&s.asset, &UNIT, &0, &s.meta()), 2);

    s.only(&s.owner, "refund", (id, &to, UNIT).into_val(&s.env));
    s.vault.refund(&id, &to, &UNIT);

    s.only(
        &s.owner,
        "withdraw_unallocated",
        (&s.asset, &to, UNIT).into_val(&s.env),
    );
    s.vault.withdraw_unallocated(&s.asset, &to, &UNIT);

    s.only(&s.owner, "cancel", (id,).into_val(&s.env));
    s.vault.cancel(&id);

    assert_eq!(s.token.balance(&to), 2 * UNIT);
}

// --- invoicer --------------------------------------------------------------

#[test]
fn no_one_can_issue_until_the_owner_names_an_invoicer() {
    let s = Setup::new();
    assert_eq!(s.vault.invoicer(), None);
    assert_eq!(
        s.vault.try_issue_invoice(&s.asset, &UNIT, &0, &s.meta()),
        Err(Ok(Error::NoInvoicer))
    );
    assert_eq!(s.vault.next_invoice_id(), 1);
}

#[test]
fn the_invoicer_opens_invoices_that_pay_the_owner() {
    let s = Setup::new();
    let invoicer = Address::generate(&s.env);

    s.vault.set_invoicer(&Some(invoicer.clone()));
    assert_eq!(
        s.env.events().all().filter_by_contract(&s.vault.address),
        [InvoicerChanged {
            invoicer: Some(invoicer.clone()),
        }
        .to_xdr(&s.env, &s.vault.address)]
    );
    assert_eq!(s.vault.invoicer(), Some(invoicer.clone()));

    // Owner and invoicer draw from the same run of numbers.
    assert_eq!(s.invoice(10 * UNIT), 1);
    let id = s
        .vault
        .issue_invoice(&s.asset, &(100 * UNIT), &0, &s.meta());
    assert_eq!(id, 2);
    assert_eq!(
        s.env.events().all().filter_by_contract(&s.vault.address),
        [InvoiceCreated {
            invoice_id: 2,
            asset: s.asset.clone(),
            amount: 100 * UNIT,
            expires_at: 0,
            meta_hash: s.meta(),
        }
        .to_xdr(&s.env, &s.vault.address)]
    );

    // It is an ordinary invoice: paid the same way, released to the same place.
    s.pay(id, 100 * UNIT);
    assert_eq!(
        s.vault.settle(&at(100, 0), &id, &(100 * UNIT)),
        Status::Paid
    );
    assert!(s.token.balance(&s.payout) > 0);
    assert_eq!(s.token.balance(&invoicer), 0);
}

#[test]
fn issue_invoice_checks_input_like_create_invoice() {
    let s = Setup::new();
    s.vault.set_invoicer(&Some(Address::generate(&s.env)));
    assert_eq!(
        s.vault.try_issue_invoice(&s.asset, &0, &0, &s.meta()),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        s.vault.try_issue_invoice(&s.asset, &UNIT, &NOW, &s.meta()),
        Err(Ok(Error::InvalidExpiry))
    );
    assert_eq!(s.vault.next_invoice_id(), 1);
}

#[test]
fn only_the_invoicer_signs_issue_invoice() {
    let s = Setup::new();
    let invoicer = Address::generate(&s.env);
    s.vault.set_invoicer(&Some(invoicer.clone()));
    let args = || (&s.asset, UNIT, 0u64, s.meta()).into_val(&s.env);

    for intruder in [&s.owner, &s.reconciler, &s.payer] {
        s.only(intruder, "issue_invoice", args());
        assert!(s
            .vault
            .try_issue_invoice(&s.asset, &UNIT, &0, &s.meta())
            .is_err());
    }

    s.only(&invoicer, "issue_invoice", args());
    assert_eq!(s.vault.issue_invoice(&s.asset, &UNIT, &0, &s.meta()), 1);
}

#[test]
fn the_invoicer_can_do_nothing_but_issue() {
    let s = Setup::new();
    let thief = Address::generate(&s.env);
    s.vault.set_invoicer(&Some(thief.clone()));
    let id = s.invoice(100 * UNIT);
    s.pay(id, 40 * UNIT);
    s.vault.settle(&at(100, 0), &id, &(40 * UNIT));
    s.pay(0, 5 * UNIT);

    s.only(
        &thief,
        "create_invoice",
        (&s.asset, UNIT, 0u64, s.meta()).into_val(&s.env),
    );
    assert!(s
        .vault
        .try_create_invoice(&s.asset, &UNIT, &0, &s.meta())
        .is_err());

    s.only(
        &thief,
        "settle",
        (at(101, 0), id, 5 * UNIT).into_val(&s.env),
    );
    assert!(s.vault.try_settle(&at(101, 0), &id, &(5 * UNIT)).is_err());

    s.only(&thief, "cancel", (id,).into_val(&s.env));
    assert!(s.vault.try_cancel(&id).is_err());

    s.only(&thief, "refund", (id, &thief, UNIT).into_val(&s.env));
    assert!(s.vault.try_refund(&id, &thief, &UNIT).is_err());

    s.only(
        &thief,
        "withdraw_unallocated",
        (&s.asset, &thief, UNIT).into_val(&s.env),
    );
    assert!(s
        .vault
        .try_withdraw_unallocated(&s.asset, &thief, &UNIT)
        .is_err());

    s.only(&thief, "set_payout", (&thief,).into_val(&s.env));
    assert!(s.vault.try_set_payout(&thief).is_err());

    s.only(&thief, "set_reconciler", (&thief,).into_val(&s.env));
    assert!(s.vault.try_set_reconciler(&thief).is_err());

    let other = Some(Address::generate(&s.env));
    s.only(&thief, "set_invoicer", (other.clone(),).into_val(&s.env));
    assert!(s.vault.try_set_invoicer(&other).is_err());

    assert_eq!(s.token.balance(&thief), 0);
    assert_eq!(s.vault.config().payout, s.payout);
    assert_eq!(s.vault.invoicer(), Some(thief));
}

#[test]
fn a_replaced_or_removed_invoicer_loses_access() {
    let s = Setup::new();
    let first = Address::generate(&s.env);
    let second = Address::generate(&s.env);
    s.vault.set_invoicer(&Some(first.clone()));
    s.vault.set_invoicer(&Some(second.clone()));
    let args = || (&s.asset, UNIT, 0u64, s.meta()).into_val(&s.env);

    s.only(&first, "issue_invoice", args());
    assert!(s
        .vault
        .try_issue_invoice(&s.asset, &UNIT, &0, &s.meta())
        .is_err());
    s.only(&second, "issue_invoice", args());
    assert_eq!(s.vault.issue_invoice(&s.asset, &UNIT, &0, &s.meta()), 1);

    let nobody: Option<Address> = None;
    s.only(&s.owner, "set_invoicer", (nobody.clone(),).into_val(&s.env));
    s.vault.set_invoicer(&nobody);
    assert_eq!(s.vault.invoicer(), None);

    s.only(&second, "issue_invoice", args());
    assert_eq!(
        s.vault.try_issue_invoice(&s.asset, &UNIT, &0, &s.meta()),
        Err(Ok(Error::NoInvoicer))
    );
    assert_eq!(s.vault.next_invoice_id(), 2);
}

#[test]
fn only_the_owner_names_the_invoicer() {
    let s = Setup::new();
    let candidate = Some(Address::generate(&s.env));
    let args = || (candidate.clone(),).into_val(&s.env);

    for intruder in [&s.reconciler, &s.payer, &s.fee_recipient] {
        s.only(intruder, "set_invoicer", args());
        assert!(s.vault.try_set_invoicer(&candidate).is_err());
    }
    assert_eq!(s.vault.invoicer(), None);

    s.only(&s.owner, "set_invoicer", args());
    s.vault.set_invoicer(&candidate);
    assert_eq!(s.vault.invoicer(), candidate);
}
