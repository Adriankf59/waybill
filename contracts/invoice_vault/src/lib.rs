//! Waybill invoice vault.
//!
//! One vault per merchant. Every invoice gets a number, and that number is the
//! mux id of a muxed contract address (`W…`, CAP-84) pointing at this vault.
//! A payer sends a plain token transfer to that address. The token contract
//! credits the vault and records the mux id in its `transfer` event; the vault
//! itself is not called.
//!
//! An off-chain reconciler reads those events and reports each one through
//! `settle`. The vault does not trust the report blindly:
//!
//! - the amount must fit inside funds the vault holds that are not already
//!   attributed to an invoice, so nothing can be counted twice;
//! - each report carries the event's position, which must move forward, so no
//!   event can be reported twice;
//! - that position cannot lie in a ledger that has not closed yet, so a wrong
//!   report cannot push the cursor past transfers still to come.
//!
//! When an invoice is covered, the vault releases it to the merchant's payout
//! address in the same call. The reconciler can attribute funds; it can never
//! move them anywhere else.
//!
//! Invoices are opened by the owner, or by an invoicer the owner names: a key
//! that can open invoices and do nothing else, for a shop's checkout server.

#![no_std]

mod events;
mod types;

#[cfg(test)]
mod test;

use soroban_sdk::{contract, contractimpl, panic_with_error, token, Address, BytesN, Env};

pub use events::*;
pub use types::*;

/// Hard cap on the fee: 3%.
pub const MAX_FEE_BPS: u32 = 300;
const BPS_DENOMINATOR: i128 = 10_000;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;
const TTL_THRESHOLD: u32 = TTL_EXTEND_TO - DAY_IN_LEDGERS;

#[contract]
pub struct InvoiceVault;

#[contractimpl]
impl InvoiceVault {
    pub fn __constructor(
        env: Env,
        owner: Address,
        payout: Address,
        reconciler: Address,
        fee_recipient: Address,
        fee_bps: u32,
    ) {
        if fee_bps > MAX_FEE_BPS {
            panic_with_error!(&env, Error::FeeTooHigh);
        }
        let config = Config {
            owner,
            payout,
            reconciler,
            fee_recipient,
            fee_bps,
        };
        env.storage().instance().set(&DataKey::Config, &config);
        env.storage().instance().set(&DataKey::NextId, &1u64);
    }

    /// Opens an invoice and returns its number. Use the number as the mux id
    /// of this contract's address to get the invoice's deposit address.
    pub fn create_invoice(
        env: Env,
        asset: Address,
        amount: i128,
        expires_at: u64,
        meta_hash: BytesN<32>,
    ) -> Result<u64, Error> {
        read_config(&env).owner.require_auth();
        open_invoice(&env, asset, amount, expires_at, meta_hash)
    }

    /// Opens an invoice exactly like `create_invoice`, signed by the invoicer
    /// instead of the owner.
    ///
    /// The invoicer is a key a shop's server can hold: it can open invoices
    /// and nothing else. It cannot cancel, refund, withdraw, or change any
    /// address, and every invoice it opens still pays out to the owner's
    /// payout address.
    pub fn issue_invoice(
        env: Env,
        asset: Address,
        amount: i128,
        expires_at: u64,
        meta_hash: BytesN<32>,
    ) -> Result<u64, Error> {
        let invoicer = read_invoicer(&env).ok_or(Error::NoInvoicer)?;
        invoicer.require_auth();
        open_invoice(&env, asset, amount, expires_at, meta_hash)
    }

    /// Attributes one incoming transfer to an invoice. Reconciler only.
    ///
    /// `cursor` is the position of the transfer event being reported. It must
    /// be after the last one settled and not in a ledger later than the
    /// current one. `amount` must fit inside the vault's
    /// balance that is not attributed to any invoice yet. If the invoice is
    /// now covered, everything held for it is released: the fee to the fee
    /// recipient, the rest to the payout address.
    pub fn settle(
        env: Env,
        cursor: Cursor,
        invoice_id: u64,
        amount: i128,
    ) -> Result<Status, Error> {
        let config = read_config(&env);
        config.reconciler.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if let Some(last) = read_cursor(&env) {
            if cursor <= last {
                return Err(Error::StaleCursor);
            }
        }
        // The cursor only moves forward, so one report from a ledger that has
        // not closed yet would shut out every real transfer after it, for
        // good. The top half of a total order id is the ledger sequence.
        if cursor.toid >> 32 > u64::from(env.ledger().sequence()) {
            return Err(Error::FutureCursor);
        }

        let mut invoice = read_invoice(&env, invoice_id)?;
        if !matches!(invoice.status, Status::Open | Status::Partial) {
            return Err(Error::NotPayable);
        }
        if invoice.expires_at != 0 && env.ledger().timestamp() > invoice.expires_at {
            return Err(Error::Expired);
        }

        let vault = env.current_contract_address();
        let token = token::TokenClient::new(&env, &invoice.asset);
        let allocated = read_allocated(&env, &invoice.asset);
        if amount > token.balance(&vault) - allocated {
            return Err(Error::ExceedsUnallocated);
        }

        invoice.received += amount;
        let held = invoice.held();
        env.storage().instance().set(&DataKey::Cursor, &cursor);
        InvoiceSettled {
            invoice_id,
            amount,
            held,
            toid: cursor.toid,
            event: cursor.event,
        }
        .publish(&env);

        if held >= invoice.amount {
            let fee = held * i128::from(config.fee_bps) / BPS_DENOMINATOR;
            let net = held - fee;
            invoice.paid_out = held;
            invoice.status = Status::Paid;
            // What was held before this transfer leaves the vault with it.
            write_allocated(&env, &invoice.asset, allocated + amount - held);
            write_invoice(&env, invoice_id, &invoice);

            if fee > 0 {
                token.transfer(&vault, &config.fee_recipient, &fee);
            }
            token.transfer(&vault, &config.payout, &net);
            InvoicePaid {
                invoice_id,
                payout: config.payout,
                net,
                fee,
            }
            .publish(&env);
        } else {
            invoice.status = Status::Partial;
            write_allocated(&env, &invoice.asset, allocated + amount);
            write_invoice(&env, invoice_id, &invoice);
        }

        bump_instance(&env);
        Ok(invoice.status)
    }

    /// Closes an unpaid invoice. Funds already held stay attributed to it
    /// until the owner refunds them.
    pub fn cancel(env: Env, invoice_id: u64) -> Result<(), Error> {
        read_config(&env).owner.require_auth();
        let mut invoice = read_invoice(&env, invoice_id)?;
        if !matches!(invoice.status, Status::Open | Status::Partial) {
            return Err(Error::NotCancellable);
        }
        invoice.status = Status::Cancelled;
        write_invoice(&env, invoice_id, &invoice);
        bump_instance(&env);

        InvoiceCancelled {
            invoice_id,
            held: invoice.held(),
        }
        .publish(&env);
        Ok(())
    }

    /// Sends funds held for an invoice to `to`. Owner only.
    ///
    /// A partially paid invoice stays payable. A cancelled one becomes
    /// `Refunded` once nothing is held for it.
    pub fn refund(env: Env, invoice_id: u64, to: Address, amount: i128) -> Result<(), Error> {
        read_config(&env).owner.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let mut invoice = read_invoice(&env, invoice_id)?;
        if amount > invoice.held() {
            return Err(Error::ExceedsHeld);
        }

        invoice.refunded += amount;
        let held = invoice.held();
        if held == 0 {
            invoice.status = match invoice.status {
                Status::Partial => Status::Open,
                Status::Cancelled => Status::Refunded,
                other => other,
            };
        }
        let allocated = read_allocated(&env, &invoice.asset);
        write_allocated(&env, &invoice.asset, allocated - amount);
        write_invoice(&env, invoice_id, &invoice);
        bump_instance(&env);

        token::TokenClient::new(&env, &invoice.asset).transfer(
            &env.current_contract_address(),
            &to,
            &amount,
        );
        InvoiceRefunded {
            invoice_id,
            to,
            amount,
            held,
        }
        .publish(&env);
        Ok(())
    }

    /// Withdraws funds that belong to no invoice: transfers sent without a
    /// mux id, to an unknown number, or to an invoice that was already closed.
    pub fn withdraw_unallocated(
        env: Env,
        asset: Address,
        to: Address,
        amount: i128,
    ) -> Result<(), Error> {
        read_config(&env).owner.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if amount > Self::unallocated(env.clone(), asset.clone()) {
            return Err(Error::ExceedsUnallocated);
        }
        bump_instance(&env);

        token::TokenClient::new(&env, &asset).transfer(
            &env.current_contract_address(),
            &to,
            &amount,
        );
        UnallocatedWithdrawn { asset, to, amount }.publish(&env);
        Ok(())
    }

    pub fn set_payout(env: Env, payout: Address) {
        let mut config = read_config(&env);
        config.owner.require_auth();
        config.payout = payout.clone();
        env.storage().instance().set(&DataKey::Config, &config);
        bump_instance(&env);
        PayoutChanged { payout }.publish(&env);
    }

    pub fn set_reconciler(env: Env, reconciler: Address) {
        let mut config = read_config(&env);
        config.owner.require_auth();
        config.reconciler = reconciler.clone();
        env.storage().instance().set(&DataKey::Config, &config);
        bump_instance(&env);
        ReconcilerChanged { reconciler }.publish(&env);
    }

    /// Names the address that may call `issue_invoice`, or removes it with
    /// `None`. Owner only.
    pub fn set_invoicer(env: Env, invoicer: Option<Address>) {
        read_config(&env).owner.require_auth();
        match &invoicer {
            Some(address) => env.storage().instance().set(&DataKey::Invoicer, address),
            None => env.storage().instance().remove(&DataKey::Invoicer),
        }
        bump_instance(&env);
        InvoicerChanged { invoicer }.publish(&env);
    }

    pub fn get_invoice(env: Env, invoice_id: u64) -> Result<Invoice, Error> {
        read_invoice(&env, invoice_id)
    }

    pub fn config(env: Env) -> Config {
        read_config(&env)
    }

    /// The address that may call `issue_invoice`, if the owner named one.
    pub fn invoicer(env: Env) -> Option<Address> {
        read_invoicer(&env)
    }

    /// Position of the last settled transfer event, if any.
    pub fn cursor(env: Env) -> Option<Cursor> {
        read_cursor(&env)
    }

    /// Number the next invoice will get.
    pub fn next_invoice_id(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::NextId).unwrap()
    }

    /// Funds in `asset` held for invoices.
    pub fn allocated(env: Env, asset: Address) -> i128 {
        read_allocated(&env, &asset)
    }

    /// Funds in `asset` the vault holds outside of invoices.
    pub fn unallocated(env: Env, asset: Address) -> i128 {
        let balance =
            token::TokenClient::new(&env, &asset).balance(&env.current_contract_address());
        balance - read_allocated(&env, &asset)
    }
}

fn read_config(env: &Env) -> Config {
    env.storage().instance().get(&DataKey::Config).unwrap()
}

fn read_invoicer(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::Invoicer)
}

/// Stores a new invoice under the next number. The caller has already been
/// authorized as the owner or the invoicer.
fn open_invoice(
    env: &Env,
    asset: Address,
    amount: i128,
    expires_at: u64,
    meta_hash: BytesN<32>,
) -> Result<u64, Error> {
    if amount <= 0 {
        return Err(Error::InvalidAmount);
    }
    if expires_at != 0 && expires_at <= env.ledger().timestamp() {
        return Err(Error::InvalidExpiry);
    }

    let invoice_id: u64 = env.storage().instance().get(&DataKey::NextId).unwrap();
    env.storage()
        .instance()
        .set(&DataKey::NextId, &(invoice_id + 1));

    let invoice = Invoice {
        asset: asset.clone(),
        amount,
        received: 0,
        refunded: 0,
        paid_out: 0,
        expires_at,
        meta_hash: meta_hash.clone(),
        status: Status::Open,
    };
    write_invoice(env, invoice_id, &invoice);
    bump_instance(env);

    InvoiceCreated {
        invoice_id,
        asset,
        amount,
        expires_at,
        meta_hash,
    }
    .publish(env);
    Ok(invoice_id)
}

fn read_cursor(env: &Env) -> Option<Cursor> {
    env.storage().instance().get(&DataKey::Cursor)
}

fn read_invoice(env: &Env, invoice_id: u64) -> Result<Invoice, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Invoice(invoice_id))
        .ok_or(Error::InvoiceNotFound)
}

fn write_invoice(env: &Env, invoice_id: u64, invoice: &Invoice) {
    let key = DataKey::Invoice(invoice_id);
    env.storage().persistent().set(&key, invoice);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn read_allocated(env: &Env, asset: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Allocated(asset.clone()))
        .unwrap_or(0)
}

fn write_allocated(env: &Env, asset: &Address, amount: i128) {
    let key = DataKey::Allocated(asset.clone());
    env.storage().persistent().set(&key, &amount);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}
