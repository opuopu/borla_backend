// E2E-67: the rider is told when a withdrawal fails and the held amount is
// back. Called only by `reverseWithdrawal`, and only by the call that moved
// the row pending -> failed (that move is atomic), so the status check, the
// callback, the sweep and a Finance release tell the rider once between them.
// Notices only: no ledger write, no status change.
import { runAfterResponse } from '../../utils/afterResponse';
import { emitToUser } from '../../utils/socket';
import { ghsLabel } from '../bookings/booking.notices';
import { notificationService } from '../notifications/notification.service';

export type WithdrawalFailureReason = 'number_not_registered' | 'payout_failed';

/**
 * Pure: the rider-facing reason code. The stored description is internal
 * (it can name the provider balance), so only the one case the rider can act
 * on (Hubtel 3050) is passed on; everything else is `payout_failed`.
 */
export const withdrawalFailureReason = (internalReason?: string | null): WithdrawalFailureReason =>
  typeof internalReason === 'string' && /\b3050\b/.test(internalReason)
    ? 'number_not_registered'
    : 'payout_failed';

/** Pure: the rider's wording (integer pesewas only). */
export const withdrawalFailedNotice = (amountPesewas: number, reason: WithdrawalFailureReason) => ({
  title: 'Withdrawal Failed',
  message:
    `Your withdrawal of ${ghsLabel(amountPesewas)} failed; the money is back in your wallet.` +
    (reason === 'number_not_registered'
      ? ' The number is not registered for mobile money. Check your payout number and try again.'
      : ''),
});

export type WithdrawalFailed = {
  riderId: string;
  transactionId: string;
  amountPesewas: number;
  /** Internal description of the failure; never sent to the rider. */
  internalReason?: string | null;
};

export const announceWithdrawalFailed = (w: WithdrawalFailed) => {
  const reason = withdrawalFailureReason(w.internalReason);
  const notice = withdrawalFailedNotice(w.amountPesewas, reason);
  const data = {
    transactionId: w.transactionId,
    amountPesewas: w.amountPesewas,
    reason,
    status: 'failed',
  };
  runAfterResponse('Withdrawal failed notice', async () => {
    emitToUser(w.riderId, 'wallet:withdrawal:failed', { ...data, message: notice.message });
    await notificationService.createNotificationForUsers([w.riderId], {
      type: 'wallet_withdrawal_failed',
      title: notice.title,
      message: notice.message,
      data,
    } as never);
  });
};
