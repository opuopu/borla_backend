import httpStatus from 'http-status';
import prisma from '../../shared/prisma';
import AppError from '../../error/AppError';
import { getBalances } from '../ledger/ledger.service';
import { ACCOUNT } from '../ledger/ledger.constants';
import { legacyFloatToPesewas } from '../../utils/money';

/**
 * MA-3u: self-delete guard (`DELETE /users/delete-my-account`). Read-only: it
 * never writes the ledger. Balances are integer pesewas from the ledger
 * accounts; any non-zero balance (either sign) blocks.
 *
 * - Customer: refused while a booking is not final, or a receivable, held
 *   funds or a refund is still pending.
 * - Rider (PROVISIONAL, owner rule CD-71; docs silent): only with no active
 *   job and every wallet balance at zero (operating available/reserved,
 *   withdrawable, held, payout in transit, commission owed).
 */
export const ACCOUNT_HAS_OPEN_ITEMS = 'ACCOUNT_HAS_OPEN_ITEMS';

const FINAL_BOOKING_STATUSES = ['completed', 'cancelled'];

/** Refund states that still owe the customer an outcome. */
const PENDING_REFUND_STATUSES: string[] = [
  'approved',
  'pending_approval',
  'pending_provider',
  'processing',
  'failed',
];

const CUSTOMER_BALANCE_REASONS = [
  { def: ACCOUNT.customerReceivable, reason: 'CUSTOMER_RECEIVABLE' },
  { def: ACCOUNT.customerFundsHeld, reason: 'CUSTOMER_FUNDS_HELD' },
  { def: ACCOUNT.refundPayable, reason: 'REFUND_PAYABLE' },
] as const;

const RIDER_BALANCE_REASONS = [
  { def: ACCOUNT.operatingAvailable, reason: 'OPERATING_AVAILABLE' },
  { def: ACCOUNT.operatingReserved, reason: 'OPERATING_RESERVED' },
  { def: ACCOUNT.withdrawable, reason: 'WITHDRAWABLE_EARNINGS' },
  { def: ACCOUNT.earningsHeld, reason: 'EARNINGS_HELD' },
  { def: ACCOUNT.payoutInTransit, reason: 'PAYOUT_IN_TRANSIT' },
  { def: ACCOUNT.commissionReceivable, reason: 'COMMISSION_OWED' },
] as const;

const nonZero = (b: Record<string, number>, code: string) => (b[code] ?? 0) !== 0;

/**
 * Money still in the legacy float wallet that Finance has not yet moved into
 * the ledger (no posted legacy balance review). Compared in integer pesewas.
 */
const hasUnmigratedLegacyBalance = async (userId: string) => {
  const wallet = await prisma.wallet.findFirst({
    where: { userId },
    select: { balance: true },
  });
  if (!wallet || legacyFloatToPesewas(wallet.balance) === 0) return false;
  const posted = await prisma.legacyBalanceReview.findFirst({
    where: { riderId: userId, status: 'posted' },
    select: { id: true },
  });
  return !posted;
};

/** A provider call in flight (pending Transaction row of this type). */
const pendingTransaction = (userId: string, type: 'RIDE_PAYMENT' | 'WITHDRAWAL') =>
  prisma.transaction.findFirst({
    where: { userId, type, status: 'pending' },
    select: { id: true },
  });

/** Why this account may not delete itself now (empty = allowed). */
export const selfDeletionBlockers = async (
  userId: string,
  role: string,
): Promise<string[]> => {
  const reasons: string[] = [];
  if (role === 'rider') {
    const [activeJob, balances, withdrawal, legacy] = await Promise.all([
      prisma.booking.findFirst({
        where: { riderId: userId, status: { notIn: FINAL_BOOKING_STATUSES as never } },
        select: { id: true },
      }),
      getBalances('rider', userId),
      pendingTransaction(userId, 'WITHDRAWAL'),
      hasUnmigratedLegacyBalance(userId),
    ]);
    if (activeJob) reasons.push('ACTIVE_JOB');
    for (const r of RIDER_BALANCE_REASONS) {
      if (nonZero(balances, r.def.code)) reasons.push(r.reason);
    }
    if (withdrawal) reasons.push('WITHDRAWAL_PENDING');
    if (legacy) reasons.push('LEGACY_BALANCE');
    return reasons;
  }
  // Staff accounts have no customer money; customers (user, institute) do.
  if (role !== 'user' && role !== 'institute') return reasons;
  const [openBooking, refund, balances, payment, legacy] = await Promise.all([
    prisma.booking.findFirst({
      where: { userId, status: { notIn: FINAL_BOOKING_STATUSES as never } },
      select: { id: true },
    }),
    prisma.refund.findFirst({
      where: { customerId: userId, status: { in: PENDING_REFUND_STATUSES } },
      select: { id: true },
    }),
    getBalances('customer', userId),
    pendingTransaction(userId, 'RIDE_PAYMENT'),
    hasUnmigratedLegacyBalance(userId),
  ]);
  if (openBooking) reasons.push('OPEN_BOOKING');
  if (refund) reasons.push('REFUND_PENDING');
  for (const r of CUSTOMER_BALANCE_REASONS) {
    if (nonZero(balances, r.def.code)) reasons.push(r.reason);
  }
  if (payment) reasons.push('PAYMENT_PENDING');
  if (legacy) reasons.push('LEGACY_BALANCE');
  return reasons;
};

const openItemsError = (reasons: string[]) => {
  const err = new AppError(
    httpStatus.CONFLICT,
    'Your account has open items. Settle them or contact support before deleting it.',
    '',
    ACCOUNT_HAS_OPEN_ITEMS,
  );
  err.reasons = reasons;
  return err;
};

/**
 * Soft-deletes the account when nothing is open. MongoDB has no row locks, so
 * the flag is flipped first with a guarded update and the checks run again
 * afterwards: a job accepted or money posted in between (before every other
 * path sees `isDeleted`) undoes the delete and answers 409.
 */
export const softDeleteIfClear = async (userId: string, role: string) => {
  const before = await selfDeletionBlockers(userId, role);
  if (before.length) throw openItemsError(before);
  const flipped = await prisma.user.updateMany({
    where: { id: userId, isDeleted: false },
    data: { isDeleted: true },
  });
  if (flipped.count !== 1) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  }
  const after = await selfDeletionBlockers(userId, role);
  if (after.length) {
    await prisma.user.updateMany({
      where: { id: userId, isDeleted: true },
      data: { isDeleted: false },
    });
    throw openItemsError(after);
  }
};

/** 409 ACCOUNT_HAS_OPEN_ITEMS with the `reasons` list when blocked. */
export const assertCanSelfDelete = async (userId: string, role: string) => {
  const reasons = await selfDeletionBlockers(userId, role);
  if (reasons.length) throw openItemsError(reasons);
};
