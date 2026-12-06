// E2E-58: the one announcement of a settled online booking payment. It is
// called where the payment settles (the status check), so the callback, the
// app's verify call and the reconcile cron all send the same notices and the
// same `payment:callback` event. Settling happens once per payment
// (`settled: true` is returned only by the call that moved the payment row),
// so each party is told once.
import { runAfterResponse } from '../../utils/afterResponse';
import { emitToUser } from '../../utils/socket';
import { sendJobNotices } from '../bookings/booking.notify';
import { ghsLabel } from '../bookings/booking.notices';
import { notificationService } from '../notifications/notification.service';
import type { SettleResult } from './payment.settlement';

export const announceBookingPaymentSettled = (
  settlement: SettleResult,
  clientReference: string,
) => {
  // Only a payment that paid for the job is announced as received. One that
  // was settled but not applied (a second payment, or a payment for a
  // cancelled job) goes to the refund flow and is not called a success.
  if (!settlement.settled || !settlement.credited) return;
  const { booking, transaction } = settlement;
  runAfterResponse('Payment settled notices', () =>
    sendJobNotices('payment_success', booking, {
      type: 'booking_payment_callback_success',
      data: { transactionId: transaction.id, status: 'success' },
      socketEvent: 'payment:callback',
      socketData: {
        transactionId: transaction.id,
        // MA-8d2: the attempt this event belongs to.
        clientReference,
        status: 'success',
      },
    }),
  );
};

export type TopUpSettled = {
  riderId: string;
  transactionId: string;
  amountPesewas: number;
  /** Part of this top-up that went straight to commission owed (CD-54). */
  commissionSettledPesewas: number;
};

/** Pure: the rider's wording for a credited top-up (integer pesewas only). */
export const topUpNotice = (t: Pick<TopUpSettled, 'amountPesewas' | 'commissionSettledPesewas'>) => {
  const settled = Math.max(0, Math.min(t.commissionSettledPesewas, t.amountPesewas));
  const added = t.amountPesewas - settled;
  return {
    title: 'Top-up Received',
    message:
      settled > 0
        ? `We received your top-up of ${ghsLabel(t.amountPesewas)}. ${ghsLabel(settled)} paid commission you owed and ${ghsLabel(added)} was added to your operating wallet.`
        : `We received your top-up of ${ghsLabel(t.amountPesewas)}. It was added to your operating wallet.`,
    walletAddedPesewas: added,
    commissionSettledPesewas: settled,
  };
};

/**
 * E2E-63: a wallet top-up was credited (there was no event and no notice, so
 * the app could not confirm it). Sent once, by the status check that credited
 * it: socket `wallet:topup:settled` and a stored notification.
 */
export const announceTopUpSettled = (topUp: TopUpSettled, clientReference: string) => {
  const notice = topUpNotice(topUp);
  const data = {
    transactionId: topUp.transactionId,
    clientReference,
    status: 'success',
    amountPesewas: topUp.amountPesewas,
    commissionSettledPesewas: notice.commissionSettledPesewas,
    walletAddedPesewas: notice.walletAddedPesewas,
  };
  runAfterResponse('Top-up notice', async () => {
    emitToUser(topUp.riderId, 'wallet:topup:settled', { ...data, message: notice.message });
    await notificationService.createNotificationForUsers([topUp.riderId], {
      type: 'wallet_topup_success',
      title: notice.title,
      message: notice.message,
      data,
    } as never);
  });
};
