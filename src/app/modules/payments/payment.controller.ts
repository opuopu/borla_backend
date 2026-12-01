import { Request, Response } from 'express';
import { summariseProviderPayload } from '../../utils/safeLog';
import prisma from 'app/shared/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import httpStatus from 'http-status';
import { paymentServices } from './payment.service';
import { callbackRecentlyChecked, hubtelCallbackRefs } from './payment.callback';
import { refundServices } from '../refunds/refund.service';
import { emitToUser } from '../../utils/socket';
import { notificationService } from '../notifications/notification.service';
import { jobNotice, noticeRecipients } from '../bookings/booking.notices';
import AppError from '../../error/AppError';
import { ADMIN_ROLES } from '../users/user.constants';
import { accessServices, hasAnyPermission } from '../access/access.service';

const getMyPaymentHistory = catchAsync(async (req: Request, res: Response) => {
  const result = await paymentServices.getCustomerPaymentHistory(
    req.user.userId,
    req.query,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Payment history retrieved successfully',
    data: result.data,
    meta: result.meta,
  });
});

const initiatePayment = catchAsync(async (req: Request, res: Response) => {
  const { bookingId } = req.body;
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      userId: true,
      riderId: true,
    },
  });

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }

  const result = await paymentServices.initiateBookingPayment(
    bookingId,
    req.user.userId,
  );
  console.log('Payment initiated:', { bookingId: booking.id, reused: result.reused });
  // MA-8d2: a repeat initiate returned the pending attempt; nothing new to announce.
  if (result.reused) {
    return sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Payment session already started.',
      data: result,
    });
  }
  if (booking.riderId) {
    console.log(`Emitting payment:initiated event to Rider ${booking.riderId}`);
    emitToUser(booking.riderId, 'payment:initiated', {
      bookingId: booking.id,
      userId: booking.userId,
      riderId: booking.riderId,
      status: 'pending',
      message: 'Customer initiated online payment for this booking.',
    });
    console.log(`Emitted payment:initiated event to Rider ${booking.riderId}`);
  }

  await notificationService.createNotificationForUsers(
    [booking.userId, booking.riderId].filter(Boolean) as string[],
    {
      type: 'booking_payment_initiated',
      title: 'Payment Initiated',
      message: 'Online payment has been initiated for this booking.',
      data: {
        bookingId: booking.id,
        userId: booking.userId,
        riderId: booking.riderId,
        status: 'pending',
      },
    },
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Payment session initiated successfully.',
    data: result,
  });
});

const handleBookingCallback = catchAsync(
  async (req: Request, res: Response) => {
    console.log('Payment callback:', summariseProviderPayload(req.body));
    // 1. Extract data from Hubtel's payload (wrapped in Data or flat, see
    // payment.callback.ts). Only the reference is used; Hubtel decides.
    const cb = hubtelCallbackRefs(req.body);
    const clientReference = cb.clientReference;
    const Message = cb.message;
    // 0000 = Success
    if (cb.responseCode === '0000' || /^(success|paid)$/i.test(cb.status ?? '')) {
      if (!clientReference) {
        console.error(
          'Callback received success but no ClientReference found in Data',
        );
        return res.sendStatus(200);
      }
      // P0-MONEY-4 (K2): the callback is not signed, so its body is never
      // trusted. It only triggers a Transaction Status Check with Hubtel;
      // the payment settles (once) only if Hubtel confirms Paid for the
      // amount we charged.
      const verified = await paymentServices.syncTransactionStatus(clientReference, {
        fromCallback: true,
      });
      const result = verified.settlement ?? { settled: false as const, reason: verified.status };
      if (!result.settled) {
        console.log(
          `Booking callback for ${clientReference} ignored: ${result.reason}`,
        );
      } else {
        const updatedTransaction = result.transaction;
        const updatedBooking = result.booking;
        console.log(
          `Booking ${updatedBooking.id} paid online (transaction ${updatedTransaction.id}, rider credited: ${result.credited}).`,
        );

        // E2E-48: plain wording, one text per recipient.
        const jobNumber = (updatedBooking as { jobNumber?: string | null }).jobNumber;
        for (const r of noticeRecipients(updatedBooking.userId, updatedBooking.riderId)) {
          const notice = jobNotice('payment_success', r.role, { jobNumber });
          await notificationService.createNotificationForUsers([r.userId], {
            type: 'booking_payment_callback_success',
            ...notice,
            data: {
              bookingId: updatedBooking.id,
              transactionId: updatedTransaction.id,
              status: 'success',
            },
          });
          emitToUser(r.userId, 'payment:callback', {
            bookingId: updatedBooking.id,
            transactionId: updatedTransaction.id,
            // MA-8d2: the attempt this event belongs to.
            clientReference,
            status: 'success',
            message: notice.message,
          });
        }
      }
    } else {
      // 4. Handle Failed Payments (e.g., Wrong PIN, Insufficient Funds)
      console.warn(`Payment failed for ${clientReference}: ${Message}`);
      // P0-MONEY-4: the body is not trusted for a state change either. The
      // payment is marked failed only when Hubtel's status check says it was
      // not paid; a failure never overwrites a success.
      const verified = clientReference
        ? await paymentServices.syncTransactionStatus(clientReference, { fromCallback: true })
        : null;
      // `failed` here marks this ATTEMPT only and is not final: nothing is
      // decided on `Unpaid` or on age. The reconcile job keeps checking
      // failed rows and a later `Paid` still settles (failed -> success).
      const notPaid = verified?.status === 'Unpaid' || verified?.status === 'Failed';
      const moved = clientReference && notPaid
        ? await prisma.transaction.updateMany({
            where: {
              reference: clientReference,
              type: 'RIDE_PAYMENT',
              status: 'pending',
            },
            data: { status: 'failed' },
          })
        : { count: 0 };
      if (moved.count === 1) {
        const failedTransaction = await prisma.transaction.findUniqueOrThrow({
          where: { reference: clientReference },
          include: {
            booking: {
              select: {
                id: true,
                userId: true,
                riderId: true,
                isPaid: true,
              },
            },
          },
        });

        // MA-8d2: only this attempt is marked failed. Once the booking is
        // paid (another attempt succeeded) a stale failure is not announced.
        const targetUsers = failedTransaction.booking?.isPaid ? [] : [
          failedTransaction.booking?.userId,
          failedTransaction.booking?.riderId,
        ].filter(Boolean) as string[];

        if (targetUsers.length) {
          await notificationService.createNotificationForUsers(targetUsers, {
            type: 'booking_payment_callback_failed',
            title: 'Payment Failed',
            message:
              Message ||
              'Booking payment callback reported a failed payment attempt.',
            data: {
              bookingId: failedTransaction.booking?.id || null,
              transactionId: failedTransaction.id,
              status: 'failed',
            },
          });

          targetUsers.forEach(targetUserId => {
            emitToUser(targetUserId, 'payment:callback', {
              bookingId: failedTransaction.booking?.id || null,
              transactionId: failedTransaction.id,
              // MA-8d2: the attempt this event belongs to.
              clientReference: failedTransaction.clientReference,
              status: 'failed',
              message:
                Message ||
                'Booking payment callback reported a failed payment attempt.',
            });
          });
        }
      }
    }

    // 5. Mandatory: Always return 200 OK to Hubtel
    res.sendStatus(200);
  },
);

// P1-MON-6: refunds go through the refund queue and maker-checker
// (POST /api/v1/refunds); a direct provider refund from here bypassed the
// ledger and the approval rules, so it is closed.
const initiateRefund = catchAsync(async (_req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: httpStatus.GONE,
    success: false,
    message:
      'Direct refunds are closed. Use POST /api/v1/refunds (approval required).',
    data: null,
  });
});

// One refund-payout status check per reference every 10 s (public route):
// `callbackRecentlyChecked` in payment.callback.ts (shared with the wallet
// payout callbacks).

const handleRefundCallback = catchAsync(async (req: Request, res: Response) => {
  console.log('Refund callback:', summariseProviderPayload(req.body));

  // Hubtel has not yet shared a refund failure callback (2026-11-14), so any
  // callback that names an order only triggers the status check below; the
  // refund completes only when the payment's status check reads `Refunded`.
  const cb = hubtelCallbackRefs(req.body);
  const responseCode = cb.responseCode;
  const message = cb.message;
  const orderId = cb.orderId ?? cb.checkoutId;

  // P1-MON-HUB (CD-116): a refund paid by Send Money calls back with our
  // `RFD...` reference. The body is not trusted: it only names the refund
  // whose payout status is re-read from Hubtel (at most once per 10 s).
  const payoutRef = cb.clientReference;
  if (payoutRef && /^RFD[0-9a-f]{32}$/.test(payoutRef)) {
    // The refund is looked up first: a reference that is not ours must not
    // start the cooldown (and never reaches Hubtel).
    const refund = await prisma.refund.findFirst({
      // `failed` too: a payout reported failed can still be paid late; the
      // status check moves it to succeeded only on a confirmed success.
      // `succeeded` + handPaidRecheck: paid by hand after a Send Money
      // attempt; a late Hubtel payment opens a Finance case.
      where: {
        providerReference: payoutRef,
        OR: [{ status: { in: ['processing', 'failed'] } }, { status: 'succeeded', handPaidRecheck: true }],
      },
      select: { id: true },
    });
    if (refund && !callbackRecentlyChecked(payoutRef)) {
      // 4075 / 3050 can arrive here after an accepted 0001: the code is
      // only a hint, used once the status check reads `failed`.
      await refundServices
        .confirmProviderRefunds(undefined, refund.id, { callbackResponseCode: responseCode })
        .catch(error => console.error('Refund payout confirmation failed:', (error as Error)?.name));
    }
    return res.sendStatus(200);
  }
  if (orderId) {

    // Find the original transaction using the SalesInvoiceId (orderId)
    // P1-MON-HUB2: the refund order id is the CheckoutId or the status
    // check's transactionId (setting `refund.api.orderIdSource`).
    const transaction = await prisma.transaction.findFirst({
      where: { OR: [{ checkoutId: orderId }, { hubtelId: orderId }] },
    });

    if (!transaction) {
      console.error(`No transaction found for Order ID: ${orderId}`);
      return res.sendStatus(200); // Still return 200 to prevent retries
    }

    // P1-MON-6: this callback is public and unauthenticated (P0-MONEY-4), so
    // it changes nothing: it never marks the payment refunded and never posts
    // to the ledger. Finance confirms the refund (mark-paid) after checking
    // the provider statement; re-verification will drive it automatically.
    const refund = await prisma.refund.findFirst({
      where: { transactionId: transaction.id, status: { in: ['processing', 'pending_provider'] } },
      select: { id: true },
    });
    console.log('Refund callback received; confirming with Hubtel', {
      refundId: refund?.id ?? null,
    });
    // Completed only when the payment's status check reads `Refunded`
    // (at most one check per order every 10 s from this public route).
    if (refund && !callbackRecentlyChecked(`refund-order:${orderId}`)) {
      await refundServices
        .confirmProviderRefunds(transaction.id)
        .catch(error => console.error('Refund confirmation failed:', (error as Error)?.name));
    }
  } else {
    console.warn(
      `Refund callback without an order id: ${responseCode} - ${message}`,
    );
  }

  // Mandatory: Always return 200 OK to Hubtel
  res.sendStatus(200);
});

const initiateBookingPaymentCash = catchAsync(
  async (req: Request, res: Response) => {

    const { bookingId } = req.body;
    const result = await paymentServices.initiateBookingPaymentCash(
      bookingId,
      req.user.userId,
    );

    if (result.riderId) {
      const emittedAt = new Date().toISOString();
      const connectedSocketCount = emitToUser(
        result.riderId,
        'payment:cash_completed',
        {
          bookingId: result.id,
          userId: result.userId,
          riderId: result.riderId,
          status: 'success',
          message: 'Customer completed payment by cash.',
          emittedAt,
        },
      );
      console.log(
        `Cash-payment event for booking ${result.id} emitted at ${emittedAt}; rider sockets: ${connectedSocketCount}.`,
      );
    }

    await notificationService.createNotificationForUsers(
      [result.userId, result.riderId].filter(Boolean) as string[],
      {
        type: 'booking_payment_cash_completed',
        title: 'Cash Payment Completed',
        message: 'Customer completed payment by cash for this booking.',
        data: {
          bookingId: result.id,
          userId: result.userId,
          riderId: result.riderId,
          status: 'success',
        },
      },
    );

    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Cash payment initiated successfully.',
      data: result,
    });
  },
);

// payment.controller.ts
const verifyPaymentStatus = catchAsync(async (req: Request, res: Response) => {
  const { clientReference } = req.params;
  const { userId, role } = req.user as { userId: string; role: string };

  // SEC-FIX-7: owner or finance staff only; others get the same 404 as an
  // unknown reference, and the per-reference cooldown applies.
  let canViewAll = false;
  if ((ADMIN_ROLES as string[]).includes(role)) {
    const staff = await prisma.user.findFirst({
      where: { id: userId, isDeleted: false },
      select: { id: true, role: true, accountType: true },
    });
    if (staff) {
      const access = await accessServices.resolveAccess(staff);
      canViewAll = hasAnyPermission(access, ['ledger.view:view']);
    }
  }
  const result = await paymentServices.syncTransactionStatus(
    clientReference as string,
    { throttle: true, requester: { userId, canViewAll } },
  );

  if (result.status === 'not_found') {
    throw new AppError(httpStatus.NOT_FOUND, 'Transaction not found');
  }
  if (result.status === 'throttled') {
    return sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Status was checked a moment ago. Try again shortly.',
      data: { success: false, status: 'throttled' },
    });
  }

  // If there was an error communicating with Hubtel, show it clearly
  if (result.status === 'Error') {
    return sendResponse(res, {
      statusCode: httpStatus.BAD_GATEWAY,
      success: false,
      message: result.message,
      data: null,
    });
  }

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: result.success
      ? 'Payment verified and updated.'
      : `Current status: ${result.status}`,
    data: { success: result.success, status: result.status },
  });
});

export const paymentControllers = {
  getMyPaymentHistory,
  initiatePayment,
  handleBookingCallback,
  initiateRefund,
  handleRefundCallback,
  initiateBookingPaymentCash,
  verifyPaymentStatus,
};
