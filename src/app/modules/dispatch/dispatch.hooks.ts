import { refundServices } from '../refunds/refund.service';
import { ledgerTransaction } from '../ledger/ledger.service';
import { moneyPostings } from '../ledger/ledger.postings';
// Hook points where dispatch hands over to the money code (P1-MON-6 refund,
// P1-MON-4 disposal hold, CD-62). Each call is made AFTER the
// dispatch state change is committed, must be idempotent (it can be called
// again for the same job), and its failure must never undo the dispatch
// change: dispatch catches and logs it.

export type TUnassignedReason =
  /** 120-minute matching window ended without a rider (CD-12). */
  | 'expired'
  /** Staff cancelled a job that had no rider (review after repeated drops). */
  | 'staff_cancelled_unassigned'
  /** Customer cancelled while no rider was assigned. */
  | 'customer_cancelled_unassigned';

/**
 * A job ended without a rider (EXPIRED_UNASSIGNED or cancelled unassigned).
 * If the customer paid online, an automatic full refund must run (CD-40,
 * P1-MON-6). `reason` says why. Idempotent.
 */
export const onJobExpiredUnassigned = async (
  bookingId: string,
  reason: TUnassignedReason = 'expired',
): Promise<void> => {
  await refundServices.autoRefundIfPaidUnserved(
    bookingId,
    reason === 'expired'
      ? 'No rider was found in the matching window (automatic refund)'
      : 'Job cancelled without a rider (automatic refund)',
  );
};

/**
 * Compliance flagged a disposal trip for this job. Only the disputed amount
 * is held (CD-62), never the rider's whole wallet or unrelated earnings.
 * `disputedAmountPesewas` is null when staff did not set an amount: the
 * ledger code then decides the amount from the job's rider payable.
 * Idempotent per (bookingId, tripId).
 */
export const onDisposalFlagged = async (
  bookingId: string,
  tripId: string,
  reason: string,
  disputedAmountPesewas: number | null = null,
): Promise<void> => {
  await ledgerTransaction(tx =>
    moneyPostings.holdDisputedAmount(
      tx,
      bookingId,
      `Disposal trip ${tripId} flagged: ${reason}`.slice(0, 500),
      { type: 'staff' },
      disputedAmountPesewas,
    ),
  );
};

/**
 * The flag on this job's disposal trip was cleared (verified or approved on
 * review): release the held amount. Idempotent per (bookingId, tripId).
 */
export const onDisposalCleared = async (
  bookingId: string,
  tripId: string,
  reason?: string,
): Promise<void> => {
  await ledgerTransaction(tx =>
    moneyPostings.releaseDisputedAmount(
      tx,
      bookingId,
      `Disposal trip ${tripId} cleared${reason ? `: ${reason}` : ''}`.slice(0, 500),
      { type: 'staff' },
    ),
  );
};

/** Runs a hook and logs (never throws) so dispatch state stays committed. */
export const runHook = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn();
  } catch (error) {
    console.error(`Dispatch hook ${name} failed:`, (error as Error)?.name);
  }
};
