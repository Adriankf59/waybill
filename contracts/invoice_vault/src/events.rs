//! One event per state change, so anyone can rebuild the contract's history
//! from the ledger alone.

use soroban_sdk::{contractevent, Address, BytesN};

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceCreated {
    #[topic]
    pub invoice_id: u64,
    pub asset: Address,
    pub amount: i128,
    pub expires_at: u64,
    pub meta_hash: BytesN<32>,
}

/// A transfer was attributed to an invoice.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceSettled {
    #[topic]
    pub invoice_id: u64,
    pub amount: i128,
    /// Held for the invoice after this transfer.
    pub held: i128,
    pub toid: u64,
    pub event: u32,
}

/// The invoice was paid in full and released.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoicePaid {
    #[topic]
    pub invoice_id: u64,
    pub payout: Address,
    /// Sent to `payout`.
    pub net: i128,
    /// Sent to the fee recipient.
    pub fee: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceCancelled {
    #[topic]
    pub invoice_id: u64,
    /// Still held and refundable.
    pub held: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceRefunded {
    #[topic]
    pub invoice_id: u64,
    pub to: Address,
    pub amount: i128,
    /// Held for the invoice after this refund.
    pub held: i128,
}

/// Funds that belong to no invoice were withdrawn by the owner.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UnallocatedWithdrawn {
    #[topic]
    pub asset: Address,
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutChanged {
    pub payout: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReconcilerChanged {
    pub reconciler: Address,
}

/// The owner named a new invoicer, or removed it (`None`).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoicerChanged {
    pub invoicer: Option<Address>,
}
