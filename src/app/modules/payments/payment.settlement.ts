// Online (Hubtel) booking payment settlement.
//
// P0-MONEY-2 rules kept: a payment settles at most once (only the
// pending/failed -> success transition of the payment row, a conditional
// update in the same DB transaction, may post), and a booking is paid once.
//
// P1-MON-3: settling no longer credits the rider. The confirmed amount posts
// to the ledger as customer funds held (or pays an open customer receivable,
// CD-52); the rider's share is credited when the job allocates at payment
// confirmation (ledger.postings.ts allocateJob). Rider-collected cash never
// passes through here.
// P1-MON-6: a payment for a cancelled job is refunded automatically (CD-40);
// a second payment for an already-paid job goes to the Finance refund queue.
import prisma from 'app/shared/prisma';
import { legacyFloatToPesewas, pesewasToGhs } from '../../utils/money';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import { recordJobEvent } from '../jobEvents/jobEvent.service';
import { ledgerTransaction } from '../ledger/ledger.service';
import { moneyPostings } from '../ledger/ledger.postings';
import { refundServices } from '../refunds/refund.service';
import { describeError } from '../../utils/safeLog';
import { notePaymentMethodSwitch } from '../bookings/booking.paymentMethod';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** Creates an empty legacy wallet row if the user has none (no-op otherwise). */
export const ensureWallet = (tx: Tx, userId: string) =>
  tx.wallet.upsert({
    where: { userId },
    create: { userId, balance: 0 },
    update: {},
  });

export interface IProviderRefs {
  hubtelId?: string | null;
  salesInvoiceId?: string | null;
  checkoutId?: string | null;
  /** Hubtel's fee on this collection (booked as a provider fee expense). */
  chargesPesewas?: number;
}

export type SettleResult =
  | { settled: false; reason: 'not_found' | 'not_a_ride_payment' | 'already_processed' }
  | {
      settled: true;
      /** true when the payment was applied to the job (not refunded/queued). */
      credited: boolean;
      reason?: 'duplicate_payment' | 'cancelled_refunded' | 'receivable_paid';
      transaction: { id: string; bookingId: string | null; status: string };
      booking: { id: string; userId: string; riderId: string | null };
      amountPesewas: number;
    };

/**
 * Settles a confirmed online booking payment exactly once. Safe to call from
 * the Hubtel callback, the status sync and any retry: a second call for the
 * same reference returns `already_processed` and changes nothing.
 */
const settleOnlineBookingPayment = async (
  reference: string,
  refs: IProviderRefs = {},
): Promise<SettleResult> => {
  const txn = await prisma.transaction.findUnique({
    where: { reference },
    include: {
      booking: {
        select: { id: true, userId: true, riderId: true, jobNumber: true, paymentMethod: true },
      },
    },
  });
  if (!txn) return { settled: false, reason: 'not_found' };
  // `BK-<bookingId>` is the cash row; it is never settled as an online payment.
  if (txn.type !== 'RIDE_PAYMENT' || !txn.booking || txn.reference === `BK-${txn.booking.id}`) {
    return { settled: false, reason: 'not_a_ride_payment' };
  }
  // A failure report may arrive before the success (out of order); a
  // confirmed payment still settles a `failed` row. Never `success`/`refunded`.
  if (txn.status !== 'pending' && txn.status !== 'failed') {
    return { settled: false, reason: 'already_processed' };
  }

  const amountPesewas = txn.amountPesewas ?? legacyFloatToPesewas(txn.amount);
  const booking = txn.booking;
  const now = new Date();

  let firstPayment = false;
  const result = await ledgerTransaction(async tx => {
    const moved = await tx.transaction.updateMany({
      where: { id: txn.id, status: txn.status },
      data: {
        status: 'success',
        amountPesewas,
        currency: 'GHS',
        ...(refs.hubtelId ? { hubtelId: refs.hubtelId } : {}),
        ...(refs.salesInvoiceId ? { salesInvoiceId: refs.salesInvoiceId } : {}),
        ...(refs.checkoutId ? { checkoutId: refs.checkoutId } : {}),
      },
    });
    if (moved.count !== 1) {
      return { settled: false, reason: 'already_processed' } as const;
    }

    const current = await tx.booking.findUniqueOrThrow({
      where: { id: booking.id },
      select: { status: true, isPaid: true, paymentReceivable: true },
    });
    const base = {
      settled: true as const,
      transaction: { id: txn.id, bookingId: txn.bookingId, status: 'success' },
      booking,
      amountPesewas,
    };

    // The money is Borla's custody either way: post the receipt first.
    const received = await moneyPostings.postMomoReceived(tx, {
      bookingId: booking.id,
      customerId: booking.userId,
      transactionId: txn.id,
      amountPesewas,
      feePesewas: refs.chargesPesewas ?? 0,
    });

    // CD-52: the customer pays a job that completed with a receivable.
    if (current.paymentReceivable) {
      await tx.booking.updateMany({
        where: { id: booking.id },
        data: { isPaid: true, paidAt: now, paymentMethod: 'hubtel' },
      });
      await recordJobEvent(tx, {
        bookingId: booking.id,
        type: JOB_EVENT.paidOnline,
        actor: { type: 'system' },
        data: { transactionId: txn.id, receivablePesewas: received.toReceivable ?? 0 },
      });
      if ((received.toHeld ?? 0) > 0) {
        await refundServices.requestRefundInTx(tx, {
          bookingId: booking.id,
          jobNumber: booking.jobNumber,
          customerId: booking.userId,
          transactionId: txn.id,
          amountPesewas: received.toHeld!,
          kind: 'duplicate_payment',
          reason: 'Paid more than the outstanding amount',
          actor: { type: 'system' },
        });
      }
      return { ...base, credited: true, reason: 'receivable_paid' as const };
    }

    if (current.status === 'cancelled') {
      await refundServices.requestRefundInTx(tx, {
        bookingId: booking.id,
        jobNumber: booking.jobNumber,
        customerId: booking.userId,
        transactionId: txn.id,
        amountPesewas,
        kind: 'auto_unassigned',
        reason: 'Payment arrived for a cancelled job',
        actor: { type: 'system' },
      });
      return { ...base, credited: false, reason: 'cancelled_refunded' as const };
    }

    // Only the first successful payment of a booking pays for the job.
    const paid = await tx.booking.updateMany({
      // A customer who declared cash meanwhile has chosen cash: this payment
      // is then a duplicate for Finance to refund.
      where: { id: booking.id, isPaid: false, isPaidByCustomer: false, status: { not: 'cancelled' } },
      data: { paymentMethod: 'hubtel', isPaid: true, paidAt: now },
    });
    if (paid.count !== 1) {
      await tx.transaction.update({
        where: { id: txn.id },
        data: { description: 'Duplicate payment: booking was already paid; refund queued for Finance.' },
      });
      console.error(`ALERT DUPLICATE_BOOKING_PAYMENT booking=${booking.id} transaction=${txn.id}`);
      await recordJobEvent(tx, {
        bookingId: booking.id,
        type: JOB_EVENT.duplicatePayment,
        actor: { type: 'system' },
        reason: 'Paid again after the booking was paid; refund queued',
        data: { transactionId: txn.id, amountPesewas, amount: pesewasToGhs(amountPesewas) },
      });
      await refundServices.requestRefundInTx(tx, {
        bookingId: booking.id,
        jobNumber: booking.jobNumber,
        customerId: booking.userId,
        transactionId: txn.id,
        amountPesewas,
        kind: 'duplicate_payment',
        reason: 'Second payment for an already paid job',
        actor: { type: 'system' },
      });
      return { ...base, credited: false, reason: 'duplicate_payment' as const };
    }
    await recordJobEvent(tx, {
      bookingId: booking.id,
      type: JOB_EVENT.paidOnline,
      actor: { type: 'system' },
      data: { transactionId: txn.id, amountPesewas },
    });
    firstPayment = true;
    return { ...base, credited: true };
  });
  // MA-6a0 (CD-37): a cash job paid online keeps its original method. Written
  // after the money commit, best effort: audit metadata must never roll back
  // a settled payment.
  if (firstPayment && booking.paymentMethod === 'cash') {
    try {
      await notePaymentMethodSwitch(prisma, booking.id, 'cash', now);
    } catch (error) {
      console.error('Original payment method not recorded:', describeError(error));
    }
  }
  return result;
};

export const paymentSettlement = { settleOnlineBookingPayment };
