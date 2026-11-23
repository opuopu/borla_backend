// MA-6a0 (CD-37): controlled payment-method switch. The customer may switch a
// cash job to MoMo (Hubtel) before paying; the original method is kept on the
// booking. Provisional rule (owner decision 2026-11-21): the rider is notified,
// there is no rider accept step. No ledger posting happens here; the payment
// itself settles through the normal online or cash path.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { emitToUser } from '../../utils/socket';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import { recordJobEvent, transactionWithRetry } from '../jobEvents/jobEvent.service';
import { notificationService } from '../notifications/notification.service';
import { derivePaymentStatus } from './booking.publicRider';

type Tx = Parameters<Parameters<typeof transactionWithRetry>[0]>[0];
export type PaymentMethodValue = 'hubtel' | 'cash';

export const PAYMENT_METHOD_SWITCH_STATUSES = [
  'accepted',
  'arrived_pickup',
  'garbage_collected',
] as const;

/**
 * Records a payment-method switch on the booking: `originalPaymentMethod` is
 * set only the first time (never overwritten), `paymentMethodChangedAt` each
 * time. Call inside the transaction that changes `paymentMethod` (or after
 * commit with `prisma` when the change is part of a money transaction).
 */
export const notePaymentMethodSwitch = async (
  tx: Pick<Tx, 'booking'>,
  bookingId: string,
  from: PaymentMethodValue,
  now: Date,
) => {
  const first = await tx.booking.updateMany({
    where: {
      id: bookingId,
      OR: [{ originalPaymentMethod: null }, { originalPaymentMethod: { isSet: false } }],
    },
    data: { originalPaymentMethod: from, paymentMethodChangedAt: now },
  });
  if (first.count === 0) {
    await tx.booking.updateMany({
      where: { id: bookingId },
      data: { paymentMethodChangedAt: now },
    });
  }
};

const conflict = (message: string, code: string) =>
  new AppError(httpStatus.CONFLICT, message, '', code);

type SwitchActor =
  | { type: 'customer'; id: string }
  | { type: 'rider'; id: string; note?: string | null };

/** MA-9a (CD-100, provisional): the rider may report "customer can't pay cash" only here. */
export const CASH_UNAVAILABLE_STATUSES = ['arrived_pickup', 'garbage_collected'] as const;
export const CASH_UNAVAILABLE_REASON = 'customer_cannot_pay_cash';

type BookingRow = NonNullable<Awaited<ReturnType<typeof prisma.booking.findUnique>>>;

/**
 * Shared core of the cash -> MoMo switch (customer CD-37, rider CD-100). Same
 * guards, same conditional update, same audit trail. Returns the booking and
 * whether this call made the change (false = idempotent repeat).
 */
const switchCashToMomo = async (
  bookingId: string,
  actor: SwitchActor,
  check: (booking: BookingRow) => void,
  allowedStatuses: readonly string[],
): Promise<{ booking: BookingRow; changed: boolean }> => {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  check(booking);
  if (booking.isPaid || booking.isRefunded) {
    throw conflict('This booking is already paid', 'PAYMENT_ALREADY_SETTLED');
  }
  if (booking.isPaidByCustomer) {
    throw conflict('Cash payment was already declared for this booking', 'CASH_DECLARED');
  }
  if (booking.paymentMethod === 'hubtel') {
    // Idempotent repeat of an earlier cash -> MoMo switch.
    if (booking.originalPaymentMethod === 'cash' && booking.paymentMethodChangedAt) {
      return { booking, changed: false };
    }
    throw conflict('This booking already uses MoMo', 'PAYMENT_METHOD_UNCHANGED');
  }
  if (!allowedStatuses.includes(booking.status)) {
    throw conflict(
      `The payment method cannot be changed for a job in status "${booking.status}"`,
      'PAYMENT_METHOD_WRONG_STATUS',
    );
  }

  const updated = await transactionWithRetry(async tx => {
    const now = new Date();
    const { count } = await tx.booking.updateMany({
      where: {
        id: bookingId,
        ...(actor.type === 'customer' ? { userId: actor.id } : { riderId: actor.id }),
        paymentMethod: 'cash',
        isPaid: false,
        isPaidByCustomer: false,
        isRefunded: false,
        // Exact status read above: the job event's from/to status stays true; a move = BOOKING_CHANGED.
        status: booking.status,
      },
      data: { paymentMethod: 'hubtel' },
    });
    if (count !== 1) {
      throw conflict('Booking changed; the payment method was not switched', 'BOOKING_CHANGED');
    }
    await notePaymentMethodSwitch(tx, bookingId, 'cash', now);
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.paymentMethodChanged,
      fromStatus: booking.status,
      toStatus: booking.status,
      actor: { type: actor.type, id: actor.id },
      data:
        actor.type === 'rider'
          ? {
              from: 'cash',
              to: 'hubtel',
              reason: CASH_UNAVAILABLE_REASON,
              ...(actor.note ? { note: actor.note } : {}),
            }
          : { from: 'cash', to: 'hubtel' },
    });
    return tx.booking.findUniqueOrThrow({ where: { id: bookingId } });
  });
  return { booking: updated, changed: true };
};

/** PATCH /bookings/:id/payment-method (customer). Only cash -> hubtel. */
const switchPaymentMethod = async (
  bookingId: string,
  userId: string,
  method: PaymentMethodValue,
) => {
  const { booking: updated, changed } = await switchCashToMomo(
    bookingId,
    { type: 'customer', id: userId },
    booking => {
      if (booking.userId !== userId) {
        throw new AppError(httpStatus.FORBIDDEN, 'This booking does not belong to you');
      }
      if (method !== 'hubtel') {
        throw new AppError(httpStatus.BAD_REQUEST, 'Only a switch from cash to MoMo is allowed');
      }
    },
    PAYMENT_METHOD_SWITCH_STATUSES,
  );
  if (!changed) return updated;

  if (updated.riderId) {
    try {
      emitToUser(updated.riderId, 'booking:payment_method_changed', {
        bookingId: updated.id,
        jobNumber: updated.jobNumber,
        paymentMethod: 'hubtel',
        originalPaymentMethod: updated.originalPaymentMethod,
      });
    } catch (error) {
      console.error('Payment method switch notice failed:', describeError(error));
    }
  }
  return updated;
};

/** What the rider gets back: payment fields only, never the raw booking row. */
export const toRiderSwitchView = (b: BookingRow) => ({
  id: b.id,
  jobNumber: b.jobNumber,
  status: b.status,
  paymentMethod: b.paymentMethod,
  originalPaymentMethod: b.originalPaymentMethod ?? null,
  paymentMethodChangedAt: b.paymentMethodChangedAt ?? null,
  paymentStatus: derivePaymentStatus(b),
});

/**
 * PATCH /bookings/:id/cash-unavailable (assigned rider, MA-9a / CD-100,
 * provisional). The rider reports the customer cannot pay cash; the job moves
 * to MoMo and the customer is told to pay. No ledger posting, no amount change;
 * a later MoMo failure follows the CD-52 path.
 */
const reportCashUnavailable = async (
  bookingId: string,
  riderId: string,
  note?: string | null,
) => {
  const { booking: updated, changed } = await switchCashToMomo(
    bookingId,
    { type: 'rider', id: riderId, note: note?.trim() || null },
    booking => {
      if (!booking.riderId || booking.riderId !== riderId) {
        throw new AppError(httpStatus.FORBIDDEN, 'You are not assigned to this job');
      }
    },
    CASH_UNAVAILABLE_STATUSES,
  );
  if (!changed) return toRiderSwitchView(updated);

  const data = {
    bookingId: updated.id,
    jobNumber: updated.jobNumber,
    paymentMethod: 'hubtel' as const,
    originalPaymentMethod: updated.originalPaymentMethod,
    by: 'rider' as const,
    reason: CASH_UNAVAILABLE_REASON,
  };
  try {
    emitToUser(updated.userId, 'booking:payment_method_changed', data);
  } catch (error) {
    console.error(
      `Cash-unavailable socket notice failed for booking ${updated.id}:`,
      describeError(error),
    );
  }
  try {
    await notificationService.createNotificationForUsers([updated.userId], {
      type: 'booking_payment_method_changed',
      title: 'Please pay with MoMo',
      message: "Your rider says cash isn't possible. Please pay with MoMo.",
      data,
    });
  } catch (error) {
    console.error(
      `Cash-unavailable notification failed for booking ${updated.id}:`,
      describeError(error),
    );
  }
  return toRiderSwitchView(updated);
};

export const paymentMethodServices = { switchPaymentMethod, reportCashUnavailable };
