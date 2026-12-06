// P1-MON-3: payment confirmation of a job and its ledger allocation.
// Used by the rider's "payment collected" step and by the MoMo retry-window
// sweep (CD-52). The booking move garbage_collected -> payment_collected and
// the allocation are one DB transaction; the allocation id is the booking id,
// so a retry never posts twice.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { pesewasToGhs } from '../../utils/money';
import { describeError } from '../../utils/safeLog';
import { emitToUser } from '../../utils/socket';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import { JobEventInput, recordNumberedJobEvents } from '../jobEvents/jobEvent.service';
import { ledgerTransaction } from '../ledger/ledger.service';
import { AllocationMethod, moneyPostings } from '../ledger/ledger.postings';
import { hasPendingQuote } from '../pricing/pricing.service';
import { getSetting, settingsServices } from '../settings/settings.service';

type BookingRow = NonNullable<Awaited<ReturnType<typeof prisma.booking.findUnique>>>;
type Actor = { type: 'rider' | 'system'; id?: string };

const retryWindowMs = async () =>
  ((await settingsServices.resolveSetting('payment.momoRetryMinutes')).value as number) * 60_000;

/**
 * CD-52 retry window start: the later of the pickup and the last payment-method
 * switch, so a cash -> MoMo switch after pickup (MA-9a rider report, or the
 * customer) still gets the full window from the switch.
 */
export const momoRetryAnchor = (b: {
  garbageCollectedAt?: Date | null;
  paymentMethodChangedAt?: Date | null;
  updatedAt: Date;
}): Date => {
  const collected = b.garbageCollectedAt ?? b.updatedAt;
  const switched = b.paymentMethodChangedAt;
  return switched && switched.getTime() > collected.getTime() ? switched : collected;
};

/** Moves the job to payment_collected and allocates it on the ledger. */
export const confirmJobPayment = async (booking: BookingRow, actor: Actor) => {
  if (!booking.riderId) throw new AppError(httpStatus.CONFLICT, 'No rider on this job');
  const riderId = booking.riderId;
  const cashReference = `BK-${booking.id}`;
  const paidOnline = booking.isPaid;
  const cashTxn = paidOnline
    ? null
    : await prisma.transaction.findUnique({ where: { reference: cashReference } });
  const cashDeclared = !paidOnline && booking.isPaidByCustomer && cashTxn?.status === 'pending';

  let method: AllocationMethod;
  if (paidOnline) method = 'momo';
  else if (cashDeclared) method = 'cash';
  else {
    const since = momoRetryAnchor(booking);
    const waitMs = since.getTime() + (await retryWindowMs()) - Date.now();
    if (booking.paymentMethod !== 'hubtel' || waitMs > 0) {
      throw new AppError(
        httpStatus.CONFLICT,
        booking.paymentMethod === 'hubtel'
          ? `Payment is not confirmed yet; the customer can retry MoMo or pay cash for ${Math.ceil(waitMs / 60_000)} more minute(s)`
          : 'Payment is not confirmed yet: the customer has not paid online or chosen cash',
      );
    }
    method = 'receivable';
  }
  if (method === 'receivable' && (await hasPendingQuote(booking.id))) {
    throw new AppError(httpStatus.CONFLICT, 'A revised quote is still waiting for the customer');
  }

  const onlineTxn = paidOnline
    ? await prisma.transaction.findFirst({
        where: {
          bookingId: booking.id,
          type: 'RIDE_PAYMENT',
          status: 'success',
          reference: { not: cashReference },
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      })
    : null;
  const now = new Date();

  return ledgerTransaction(async tx => {
    const split = await moneyPostings.splitForBooking(tx, booking);
    if (method === 'momo') {
      await tx.transaction.updateMany({
        where: { reference: cashReference, status: 'pending' },
        data: { status: 'failed', description: 'Voided: booking was paid online' },
      });
    } else if (method === 'cash') {
      const moved = await tx.transaction.updateMany({
        where: { id: cashTxn!.id, status: 'pending' },
        data: {
          status: 'success',
          amountPesewas: split.grossPesewas,
          commissionPesewas: split.commissionPesewas,
          // P1-TAX-1: tax the rider collected and owes with the commission.
          taxPesewas: split.taxPesewas,
          riderSharePesewas: split.riderSharePesewas,
          currency: 'GHS',
          // legacy mirrors (display only)
          amount: pesewasToGhs(split.grossPesewas),
          commission: pesewasToGhs(split.commissionPesewas),
          comissionPercentage: split.commissionBps / 100,
          riderEarnings: pesewasToGhs(split.riderSharePesewas),
          description: 'Cash collected by the rider; commission and tax owed to Borla (not platform cash)',
        },
      });
      if (moved.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Payment already confirmed');
    }

    const { count } = await tx.booking.updateMany({
      // isPaidByCustomer too: a cash declaration landing after the read must
      // not end as a receivable (and the reverse).
      where: {
        id: booking.id,
        riderId,
        status: 'garbage_collected',
        isPaid: paidOnline,
        isPaidByCustomer: method === 'cash',
      },
      data: {
        status: 'payment_collected',
        isPaid: method !== 'receivable',
        ...(method === 'cash' ? { paidAt: now } : {}),
        ...(method === 'receivable' ? { paymentReceivable: true } : {}),
        paymentCollectedAt: now,
        // E2E-54: this write also numbers the two events below (one
        // createMany at the end instead of two writes per event).
        eventSeq: { increment: 2 },
      },
    });
    if (count !== 1) throw new AppError(httpStatus.CONFLICT, 'Booking changed; payment was not confirmed');
    const confirmed: JobEventInput = {
      bookingId: booking.id,
      type: JOB_EVENT.paymentConfirmed,
      fromStatus: 'garbage_collected',
      toStatus: 'payment_collected',
      actor: actor.type === 'rider' ? { type: 'rider', id: actor.id } : { type: 'system' },
      data: { method: method === 'momo' ? 'online' : method },
    };
    const { allocation } = await moneyPostings.allocateJob(tx, {
      booking,
      method,
      transactionId: onlineTxn?.id ?? (method === 'cash' ? cashTxn!.id : null),
      actor: actor.type === 'rider' ? { type: 'rider', id: actor.id } : { type: 'system' },
    });
    const allocated: JobEventInput = {
      bookingId: booking.id,
      type: method === 'receivable' ? JOB_EVENT.customerReceivableOpened : JOB_EVENT.paymentAllocated,
      actor: { type: 'system' },
      data: {
        method,
        grossPesewas: allocation.grossPesewas,
        commissionPesewas: allocation.commissionPesewas,
        taxPesewas: allocation.taxPesewas,
        riderSharePesewas: allocation.riderSharePesewas,
        commissionBps: allocation.commissionBps,
      },
    };
    const row = await tx.booking.findUniqueOrThrow({ where: { id: booking.id } });
    await recordNumberedJobEvents(tx, [row], [confirmed, allocated]);
    return row;
  });
};

let sweeping = false;

/**
 * CD-52 sweep (each minute): MoMo jobs still unpaid after the retry window
 * continue with a customer receivable, so the rider is never stuck.
 */
export const processMomoRetryExpiry = async () => {
  if (sweeping) return { processed: 0 };
  sweeping = true;
  let processed = 0;
  try {
    const cutoff = new Date(Date.now() - (await retryWindowMs()));
    const due = await prisma.booking.findMany({
      where: {
        status: 'garbage_collected',
        isPaid: false,
        isPaidByCustomer: false,
        paymentMethod: 'hubtel',
        garbageCollectedAt: { lte: cutoff },
        riderId: { not: null },
        // A switch to MoMo after pickup restarts the window (momoRetryAnchor).
        OR: [
          { paymentMethodChangedAt: null },
          { paymentMethodChangedAt: { isSet: false } },
          { paymentMethodChangedAt: { lte: cutoff } },
        ],
      },
      take: 50,
    });
    for (const b of due) {
      try {
        const updated = await confirmJobPayment(b, { type: 'system' });
        processed++;
        emitToUser(updated.userId, 'booking:payment_receivable', {
          bookingId: updated.id,
          status: updated.status,
          message: 'Payment was not received. Please pay for this pickup before booking again.',
        });
        // MA-2y: the retry window is over and the receivable is posted.
        for (const to of [updated.userId, updated.riderId]) {
          if (to) {
            emitToUser(to, 'payment:retry-window-ended', {
              bookingId: updated.id,
              outcome: 'receivable',
            });
          }
        }
        if (updated.riderId) {
          emitToUser(updated.riderId, 'booking:payment_collected', {
            bookingId: updated.id,
            status: updated.status,
            message: 'You can continue; your share is paid in the next payout.',
          });
        }
      } catch (error) {
        console.error('MoMo retry sweep failed for a job:', describeError(error));
      }
    }
  } finally {
    sweeping = false;
  }
  return { processed };
};

// Kept for callers that only need the setting.
export const momoRetryMinutes = () => getSetting('payment.momoRetryMinutes');
