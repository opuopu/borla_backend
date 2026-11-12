// P1-MON-2: chart of accounts (payments-and-wallet.md, "Wallet and Ledger").
// normalSide: the side that increases the balance. Assets/expenses are DEBIT,
// liabilities/revenue are CREDIT. Rider balances are Borla's liabilities to the
// rider (CREDIT), except the commission the rider owes Borla (DEBIT).

export type Side = 'DEBIT' | 'CREDIT';
export type OwnerType = 'rider' | 'customer' | 'platform';

export const PLATFORM_OWNER_ID = 'borla';

export const ACCOUNT = {
  // rider
  operatingAvailable: { code: 'OPERATING_AVAILABLE', owner: 'rider', normalSide: 'CREDIT' },
  operatingReserved: { code: 'OPERATING_RESERVED', owner: 'rider', normalSide: 'CREDIT' },
  withdrawable: { code: 'WITHDRAWABLE_EARNINGS', owner: 'rider', normalSide: 'CREDIT' },
  earningsHeld: { code: 'EARNINGS_HELD', owner: 'rider', normalSide: 'CREDIT' },
  commissionReceivable: { code: 'COMMISSION_RECEIVABLE', owner: 'rider', normalSide: 'DEBIT' },
  payoutInTransit: { code: 'PAYOUT_IN_TRANSIT', owner: 'rider', normalSide: 'CREDIT' },
  // customer
  customerFundsHeld: { code: 'CUSTOMER_FUNDS_HELD', owner: 'customer', normalSide: 'CREDIT' },
  customerReceivable: { code: 'CUSTOMER_RECEIVABLE', owner: 'customer', normalSide: 'DEBIT' },
  refundPayable: { code: 'REFUND_PAYABLE', owner: 'customer', normalSide: 'CREDIT' },
  // platform
  providerCollection: { code: 'PROVIDER_COLLECTION', owner: 'platform', normalSide: 'DEBIT' },
  commissionRevenue: { code: 'PLATFORM_COMMISSION_REVENUE', owner: 'platform', normalSide: 'CREDIT' },
  taxPayable: { code: 'TAX_PAYABLE', owner: 'platform', normalSide: 'CREDIT' },
  providerFeesExpense: { code: 'PROVIDER_FEES_EXPENSE', owner: 'platform', normalSide: 'DEBIT' },
  badDebtExpense: { code: 'BAD_DEBT_EXPENSE', owner: 'platform', normalSide: 'DEBIT' },
  openingBalanceEquity: { code: 'OPENING_BALANCE_EQUITY', owner: 'platform', normalSide: 'CREDIT' },
} as const satisfies Record<string, { code: string; owner: OwnerType; normalSide: Side }>;

export type AccountDef = (typeof ACCOUNT)[keyof typeof ACCOUNT];

/** Accounts whose balance may never go below zero (guarded on every debit/credit). */
export const NON_NEGATIVE_CODES = new Set<string>([
  ACCOUNT.operatingAvailable.code,
  ACCOUNT.operatingReserved.code,
  ACCOUNT.withdrawable.code,
  ACCOUNT.earningsHeld.code,
  ACCOUNT.payoutInTransit.code,
  ACCOUNT.customerFundsHeld.code,
  ACCOUNT.refundPayable.code,
  ACCOUNT.commissionReceivable.code,
  ACCOUNT.customerReceivable.code,
]);

export const LEDGER_KIND = {
  openingBalance: 'opening_balance',
  topUp: 'top_up',
  momoReceived: 'momo_received',
  receivableCollected: 'receivable_collected',
  allocationMomo: 'allocation_momo',
  allocationCash: 'allocation_cash',
  allocationReceivable: 'allocation_receivable',
  reservation: 'commission_reservation',
  reservationRelease: 'commission_reservation_release',
  cashSettlement: 'cash_commission_settlement',
  debtRecovery: 'debt_recovery',
  earningsHold: 'earnings_hold',
  earningsHoldRelease: 'earnings_hold_release',
  withdrawalHold: 'withdrawal_hold',
  withdrawalPaid: 'withdrawal_paid',
  withdrawalFailed: 'withdrawal_failed',
  refundApproved: 'refund_approved',
  refundPaid: 'refund_paid',
  refundFailed: 'refund_failed',
  writeOff: 'write_off',
  reversal: 'reversal',
} as const;

export type LedgerKind = (typeof LEDGER_KIND)[keyof typeof LEDGER_KIND];

// Staff roles that may read ledgers until the permission profiles (P1-FND-3)
// are wired in.
export const LEDGER_READER_ROLES = ['admin', 'super_admin'] as const;
