use soroban_sdk::{contracterror, contracttype, Address, BytesN};

/// Roles and fee settings. Written once by the constructor; only `payout` and
/// `reconciler` can be changed afterwards, and only by the owner.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// Merchant. Creates, cancels and refunds invoices.
    pub owner: Address,
    /// Where a fully paid invoice is released to.
    pub payout: Address,
    /// Off-chain service that reports incoming transfers. Can only call `settle`.
    pub reconciler: Address,
    /// Receives the fee taken on release.
    pub fee_recipient: Address,
    /// Fee in basis points, capped at `MAX_FEE_BPS`.
    pub fee_bps: u32,
}

/// Position of a transfer event on the network, as found in the RPC event id
/// `<toid>-<event>`. The total order id (`toid`) packs ledger sequence,
/// transaction order and operation index, so comparing two cursors field by
/// field gives the order the events happened in.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq, PartialOrd, Ord)]
pub struct Cursor {
    pub toid: u64,
    pub event: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    /// Nothing is held for the invoice.
    Open,
    /// Some funds are held, less than the invoice amount.
    Partial,
    /// Fully paid and released to the payout address.
    Paid,
    /// Cancelled by the owner. Held funds, if any, wait for a refund.
    Cancelled,
    /// Cancelled, and every held unit was sent back.
    Refunded,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invoice {
    /// Token contract the invoice is denominated in.
    pub asset: Address,
    /// Amount due, in the asset's smallest unit.
    pub amount: i128,
    /// Everything ever attributed to this invoice by `settle`.
    pub received: i128,
    /// Everything ever sent back by `refund`.
    pub refunded: i128,
    /// Gross amount released on payment (payout plus fee).
    pub paid_out: i128,
    /// Unix time after which `settle` is rejected. 0 means no expiry.
    pub expires_at: u64,
    /// Hash of the off-chain invoice details.
    pub meta_hash: BytesN<32>,
    pub status: Status,
}

impl Invoice {
    /// Funds attributed to this invoice that are still inside the contract.
    pub fn held(&self) -> i128 {
        self.received - self.refunded - self.paid_out
    }
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Config,
    /// Number the next invoice will get. Starts at 1; 0 never names an invoice.
    NextId,
    /// Position of the last settled transfer event.
    Cursor,
    Invoice(u64),
    /// Per asset: sum of `held()` over all invoices in that asset.
    Allocated(Address),
    /// Address allowed to open invoices besides the owner. Absent until set.
    Invoicer,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// `fee_bps` is above `MAX_FEE_BPS`.
    FeeTooHigh = 1,
    /// Amount is zero or negative.
    InvalidAmount = 2,
    /// Expiry is not in the future.
    InvalidExpiry = 3,
    /// No invoice with this number.
    InvoiceNotFound = 4,
    /// Invoice is paid, cancelled or refunded.
    NotPayable = 5,
    /// Invoice expiry has passed.
    Expired = 6,
    /// Cursor is not after the last settled one.
    StaleCursor = 7,
    /// More than the contract holds outside of invoices.
    ExceedsUnallocated = 8,
    /// More than is held for this invoice.
    ExceedsHeld = 9,
    /// Only open or partially paid invoices can be cancelled.
    NotCancellable = 10,
    /// `issue_invoice` was called but the owner has named no invoicer.
    NoInvoicer = 11,
    /// Cursor names a ledger later than the current one.
    FutureCursor = 12,
}
