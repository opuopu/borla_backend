import axios from 'axios';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import {
  recordJobEvent,
  transactionWithRetry,
} from '../jobEvents/jobEvent.service';
import { describeError, summariseProviderPayload } from '../../utils/safeLog';
import { paymentSettlement } from './payment.settlement';
import { hasPendingQuote } from '../pricing/pricing.service';
import { moneyPostings } from '../ledger/ledger.postings';
import { legacyFloatToPesewas, pesewasToGhs } from '../../utils/money';
import { walletServices } from '../wallets/wallet.service';
import { hubtelDescription } from '../../utils/hubtel';
import { checkoutFigures, momoCustomerFeeBasisPoints } from './payment.fee';
import prisma from 'app/shared/prisma';
import AppError from 'app/error/AppError';
import httpStatus from 'http-status';
import crypto from 'crypto';
import { riskHooks } from '../risk/risk.hooks';
import config from 'app/config';

interface ICustomerPaymentHistoryQuery {
  page?: number | string;
  limit?: number | string;
  status?: 'pending' | 'success' | 'failed' | 'refunded';
  paymentMethod?: 'hubtel' | 'cash';
}

const getCustomerPaymentHistory = async (
  userId: string,
  query: ICustomerPaymentHistoryQuery,
) => {
  const page = Number(query.page) > 0 ? Number(query.page) : 1;
  const requestedLimit = Number(query.limit) > 0 ? Number(query.limit) : 10;
  const limit = Math.min(requestedLimit, 100);
  const skip = (page - 1) * limit;

  const where = {
    userId,
    type: 'RIDE_PAYMENT' as const,
    bookingId: { not: null },
    ...(query.status ? { status: query.status } : {}),
    ...(query.paymentMethod
      ? { booking: { is: { paymentMethod: query.paymentMethod } } }
      : {}),
  };

  const [transactions, total] = await Promise.all([
    prisma.transaction.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        booking: {
          select: {
            id: true,
            status: true,
            paymentMethod: true,
            pickupLocation: true,
            pickupAddress: true,
            dropoffLocation: true,
            dropoffAddress: true,
            wasteCategory: true,
            wasteSize: true,
            binSize: true,
            binQuantity: true,
            estimatedDistance: true,
            estimatedTime: true,
            isPaid: true,
            paidAt: true,
            isPaidByCustomer: true,
            isPaidByCustomerAt: true,
            rider: {
              select: {
                id: true,
                name: true,
                profilePicture: true,
                phoneNumber: true,
              },
            },
          },
        },
      },
    }),
    prisma.transaction.count({ where }),
  ]);

  return {
    data: transactions.map(transaction => ({
      id: transaction.id,
      bookingId: transaction.bookingId,
      amount: transaction.amount,
      currency: 'GHS',
      status: transaction.status,
      paymentMethod: transaction.booking?.paymentMethod || null,
      description: transaction.description,
      clientReference: transaction.clientReference,
      hubtelId: transaction.hubtelId,
      paidAt:
        transaction.booking?.paidAt ||
        transaction.booking?.isPaidByCustomerAt ||
        null,
      createdAt: transaction.createdAt,
      booking: transaction.booking
        ? {
            id: transaction.booking.id,
            status: transaction.booking.status,
            pickupLocation: transaction.booking.pickupLocation,
            pickupAddress: transaction.booking.pickupAddress,
            dropoffLocation: transaction.booking.dropoffLocation,
            dropoffAddress: transaction.booking.dropoffAddress,
            wasteCategory: transaction.booking.wasteCategory,
            wasteSize: transaction.booking.wasteSize,
            binSize: transaction.booking.binSize,
            binQuantity: transaction.booking.binQuantity,
            estimatedDistance: transaction.booking.estimatedDistance,
            estimatedTime: transaction.booking.estimatedTime,
            isPaid:
              transaction.booking.isPaid ||
              transaction.booking.isPaidByCustomer,
            rider: transaction.booking.rider,
          }
        : null,
    })),
    meta: {
      page,
      limit,
      total,
      totalPage: Math.ceil(total / limit),
    },
  };
};

const normalizeLegacyBookingPaymentMethods = async () => {
  await prisma.$runCommandRaw({
    update: 'bookings',
    updates: [
      {
        q: { paymentMethod: 'momo' },
        u: { $set: { paymentMethod: 'hubtel' } },
        multi: true,
      },
    ],
  });
};

// Initiate payment when Rider arrives at pickup
const initiateBookingPayment = async (bookingId: string, userId: string) => {
  console.log('Initiating payment for bookingId:', bookingId);

  // Backward compatibility: old bookings may still store paymentMethod as "momo".
  // Prisma now expects "hubtel", so normalize legacy records before reading.
  await normalizeLegacyBookingPaymentMethods();

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { user: true, rider: true },
  });

  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  if (booking.userId !== userId)
    throw new AppError(
      httpStatus.FORBIDDEN,
      'This booking does not belong to you',
    );

  // Ensure only the assigned rider can trigger the payment
  // if (booking.userId !== userId) {
  //   throw new AppError(
  //     httpStatus.FORBIDDEN,
  //     'You are not assigned to this booking',
  //   );
  // }

  // Ensure payment is only requested after collection. P1-MON-3 (CD-52): a
  // job that went on with a customer receivable can be paid later.
  const payingReceivable = booking.paymentReceivable === true && !booking.isPaid;
  if (booking.status !== 'garbage_collected' && !payingReceivable) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Rider must confirm garbage collection before payment',
    );
  }

  // One collection per booking (P0-MONEY-2, CD-37): no online payment once the
  // booking is paid or the customer has declared cash.
  if (booking.isPaid || booking.isPaidByCustomer) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This booking is already paid or marked for cash payment',
    );
  }
  // P1-PRC-1: never charge while a revised quote is undecided.
  if (await hasPendingQuote(booking.id)) {
    throw new AppError(
      httpStatus.CONFLICT,
      'Please accept or reject the revised quote before paying',
    );
  }

  // PayProxy Authentication (Basic Auth)
  // const auth = Buffer.from(
  //   `${config.HUBTEL_CLIENT_ID}:${config.HUBTEL_CLIENT_SECRET}`,
  // ).toString('base64');
  const auth = Buffer.from(
    `${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`,
  ).toString('base64');

  // P0-MONEY-3 (K9): charge the full booking price (no cap). P1-MON-1: the
  // amount is pesewas; for a receivable, what is still outstanding.
  let pricePesewas = moneyPostings.bookingPricePesewas(booking);
  if (payingReceivable) {
    const alloc = await prisma.paymentAllocation.findUnique({ where: { id: booking.id } });
    pricePesewas = alloc?.receivableOutstandingPesewas ?? 0;
  }
  if (!Number.isFinite(pricePesewas) || pricePesewas <= 0) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This booking has no payable price',
    );
  }

  // MA-1y item 2 (CD-50, provisional): display estimate of the MoMo fee the
  // customer pays on top. Read before any row is written; not sent to Hubtel.
  const figures = checkoutFigures(pricePesewas, await momoCustomerFeeBasisPoints());

  // Payload structure based on Page 4 of your PDF
  const payload = {
    totalAmount: pesewasToGhs(pricePesewas),
    description: hubtelDescription(`Borla Borla waste pickup ${booking.jobNumber ?? ''}`),
    callbackUrl: `${config.server_url}/api/v1/payments/booking-callback`,
    // returnUrl: `${config.CLIENT_URL}/booking/success`,
    returnUrl: `${config.server_url}/booking/success`,
    // cancellationUrl: `${config.CLIENT_URL}/booking/failed`,
    cancellationUrl: `${config.server_url}/booking/failed`,
    merchantAccountNumber: config.HUBTEL_POS_ID,
    // Random, unguessable and never equal to the cash reference `BK-<bookingId>`
    // (27 chars, within Hubtel's client reference limit).
    clientReference: `BK-${crypto.randomBytes(12).toString('hex')}`,
  };
  console.log('Initiating payment:', { clientReference: payload.clientReference });

  // The row is written before Hubtel is called, so a payment on this checkout
  // always finds its row. It stores the amount actually charged, because the
  // settlement splits and credits from this amount.
  const row = await prisma.transaction.create({
    data: {
      userId: booking.userId,
      riderId: booking.riderId,
      amount: payload.totalAmount,
      amountPesewas: pricePesewas,
      currency: 'GHS',
      type: 'RIDE_PAYMENT',
      clientReference: payload.clientReference,
      bookingId: booking.id,
      reference: payload.clientReference,
      status: 'pending',
    },
  });

  try {
    const response = await axios.post(
      'https://payproxyapi.hubtel.com/items/initiate',
      payload,
      { headers: { Authorization: `Basic ${auth}` } },
    );
    // The PayProxy API returns checkoutUrl and checkoutId. The CheckoutId is
    // the refund order id (Hubtel 2026-11-14); this response is the trusted
    // source for it (a callback is not signed).
    const checkoutId = response.data?.data?.checkoutId;
    if (typeof checkoutId === 'string' && checkoutId) {
      await prisma.transaction.update({ where: { id: row.id }, data: { checkoutId } });
    }
    return {
      checkoutUrl: response.data.data.checkoutUrl as string,
      clientReference: payload.clientReference,
      ...figures,
    };
  } catch (error: any) {
    // Only a Hubtel 4xx means no checkout was created; on a timeout or 5xx a
    // checkout may exist, so the row stays pending for the callback/sync.
    const status = error.response?.status;
    if (status && status >= 400 && status < 500) {
      await prisma.transaction.updateMany({
        where: { id: row.id, status: 'pending' },
        data: { status: 'failed', description: 'Hubtel rejected the checkout' },
      });
    }
    console.error('Error initiating payment:');
    console.error('Hubtel payment error:', describeError(error));
    console.error(
      'error.response?.data || error.message:',
      error.response?.data || error.message,
    );
    if (error.response && error.response.data) {
      // This looks for the specific validation messages Hubtel sends
      const hubtelErrors = error.response.data.errors;
      const detailMessage = hubtelErrors
        ? Object.entries(hubtelErrors)
            .map(([key, val]) => `${key}: ${val}`)
            .join(', ')
        : error.response.data.title || 'Hubtel Validation Error';

      console.error(
        'Hubtel Validation Error:',
        JSON.stringify(hubtelErrors, null, 2),
      );

      // This will now send the "Client reference exceeds maximum length" to Postman
      throw new AppError(httpStatus.BAD_REQUEST, detailMessage);
    }

    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      'External Service Error',
    );
  }
};

// Admin Refund Logic (Full or Partial)
// payment.service.ts

/**
 * processRefund
 * Strictly follows the Hubtel Refund API
 * URL: https://refund-api.hubtel.com/refund/{Hubtel_POS_Sales_ID}/order/{orderId}
 */
const processRefund = async (
  orderId: string, // This is the CheckoutId from your callback Data
  reason: string, // Description for the refund
) => {
  console.log(
    `Processing refund for Order ID: ${orderId} with reason: ${reason}`,
  );
  const auth = Buffer.from(
    `${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`,
  ).toString('base64');

  // Your Hubtel POS ID from config (e.g., 2038240)
  const posId = config.HUBTEL_POS_ID;

  // The endpoint path variable structure from your sample request
  const url = `https://refund-api.hubtel.com/refund/${posId}/order/${orderId}`;

  // Constructing payload based on your Sample Request snippets
  const payload = {
    callbackUrl: `${config.server_url}/api/v1/payments/refund-callback`, // Optional as per sample
    description: hubtelDescription(reason), // Explanation for the refund
  };

  try {
    const response = await axios.post(url, payload, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${auth}`,
      },
    });
    console.log('Refund API response:', summariseProviderPayload(response.data));
    // Handle Hubtel Success Response Codes
    // 0000 = Success, 0001 = Pending
    return response.data;
  } catch (error: any) {
    let errorMessage = 'An unknown error occurred';
    let errorData = null;

    if (error.response) {
      // describeError logs status and code only; never the full provider payload.
      console.error('Hubtel Refund API error:', describeError(error));

      errorData = error.response.data;

      // Check if Hubtel sent an HTML error (like the 403 Forbidden AWS block)
      if (typeof errorData === 'string' && errorData.includes('<html>')) {
        errorMessage = `Infrastructure Block (403 Forbidden): Your Server IP is likely not whitelisted on Hubtel's Firewall.`;
      }
      // Check if Hubtel sent a JSON validation error
      else if (errorData && typeof errorData === 'object') {
        errorMessage =
          errorData.message ||
          JSON.stringify(errorData.errors) ||
          'Hubtel API rejected the request';
      }

      // Hubtel Refund API specific error handling
      // Error 3000 = Order not found, 4000 = Amount < 1 cedi, etc.
      // const errorMessage = hubtelData.errors
      //   ? JSON.stringify(hubtelData.errors)
      //   : hubtelData.message || 'Refund API rejected the request';

      console.error(
        `Hubtel Refund API Error [${error.response.status}]:`,
        errorMessage,
      );

      throw new AppError(
        error.response.status,
        `Refund Failed: ${errorMessage}`,
      );
    } else {
      errorMessage = error.message;
    }

    // --- CONSOLE LOG FOR HUBTEL DEVELOPERS ---
    console.log('\n--- DEBUG INFO FOR HUBTEL SUPPORT ---');
    console.log(`URL: ${url}`);
    console.log(`Status: ${error.response?.status}`);
    console.log(
      `Response Data: ${typeof errorData === 'object' ? JSON.stringify(errorData) : errorData}`,
    );
    console.log('-------------------------------------\n');

    // --- RESPONSE FOR POSTMAN ---
    throw new AppError(httpStatus.INTERNAL_SERVER_ERROR, errorMessage);
  }
};

const initiateBookingPaymentCash = async (
  bookingId: string,
  userId: string,
) => {
  console.log(`Initiating cash payment for bookingId: ${bookingId}`);

  // Do not run the legacy MoMo-to-Hubtel collection migration here. Cash
  // payments do not use that value, and running a collection-wide update on
  // every tap delayed the rider's real-time cash confirmation event.
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  if (booking.userId !== userId)
    throw new AppError(
      httpStatus.FORBIDDEN,
      'This booking does not belong to you',
    );
  if (booking.status !== 'garbage_collected')
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Rider must confirm garbage collection before payment',
    );
  if (booking.isPaid)
    throw new AppError(httpStatus.CONFLICT, 'This booking is already paid');
  // P1-PRC-1: the cash amount is fixed only after any revised quote is decided.
  if (await hasPendingQuote(booking.id))
    throw new AppError(
      httpStatus.CONFLICT,
      'Please accept or reject the revised quote before paying',
    );

  // P0-MONEY-2: the booking flag and the cash transaction row are written
  // together. A retry (row already there) returns the booking unchanged
  // instead of failing on the fixed `BK-<id>` reference after the flag is set.
  // The row stays pending until the rider confirms the cash; it never credits
  // the rider wallet (the rider holds the cash).
  const cashReference = `BK-${bookingId}`;
  const existing = await prisma.transaction.findUnique({
    where: { reference: cashReference },
  });
  if (existing) {
    if (existing.bookingId !== booking.id || existing.type !== 'RIDE_PAYMENT')
      throw new AppError(httpStatus.CONFLICT, 'Payment reference conflict');
    return booking;
  }

  return transactionWithRetry(async tx => {
    const { count } = await tx.booking.updateMany({
      where: { id: bookingId, userId, status: 'garbage_collected', isPaid: false },
      data: {
        paymentMethod: 'cash',
        isPaidByCustomer: true,
        isPaidByCustomerAt: new Date(),
      },
    });
    if (count !== 1)
      throw new AppError(
        httpStatus.CONFLICT,
        'Booking changed; payment was not recorded',
      );
    await recordJobEvent(tx, {
      bookingId: booking.id,
      type: JOB_EVENT.cashDeclared,
      fromStatus: 'garbage_collected',
      toStatus: 'garbage_collected',
      actor: { type: 'customer', id: userId },
    });
    await tx.transaction.create({
      data: {
        userId: booking.userId,
        riderId: booking.riderId,
        amount: booking.price!,
        amountPesewas: moneyPostings.bookingPricePesewas(booking),
        currency: 'GHS',
        type: 'RIDE_PAYMENT',
        clientReference: cashReference,
        bookingId: booking.id,
        reference: cashReference,
        status: 'pending',
        description: 'Cash payment declared by the customer',
      },
    });
    return tx.booking.findUniqueOrThrow({ where: { id: bookingId } });
  });
};

/** True when the Hubtel credentials and the collection account are set. */
export const hubtelCollectionConfigured = () =>
  Boolean(config.HUBTEL_API_ID && config.HUBTEL_API_KEY && config.HUBTEL_POS_ID);

/** Raw Transaction Status Check `data` for a collection reference (no state change). */
export const fetchCollectionStatus = async (clientReference: string) => {
  if (!hubtelCollectionConfigured()) return null;
  const auth = Buffer.from(`${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`).toString('base64');
  const url = `https://api-txnstatus.hubtel.com/transactions/${config.HUBTEL_POS_ID}/status?clientReference=${encodeURIComponent(clientReference)}`;
  const response = await axios.get(url, { headers: { Authorization: `Basic ${auth}` }, timeout: 20_000 });
  return (response.data?.data ?? null) as Record<string, unknown> | null;
};

/** Amount Hubtel reports (GHS), in pesewas; null when the field is absent. */
const reportedPesewas = (data: Record<string, unknown> | undefined) => {
  const raw = data?.amount ?? data?.Amount;
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? legacyFloatToPesewas(n) : null;
};

/**
 * P0-MONEY-4 (K2): Transaction Status Check for a collection (booking payment
 * or rider top-up) and the only path that settles it. Hubtel callbacks are
 * not signed, so a callback, the reconcile cron and the verify endpoint all
 * call this. It settles only when Hubtel says `Paid` and the paid amount is
 * the amount we charged (a reported amount that differs is never credited;
 * Finance checks it). Settlement itself is idempotent (pending/failed ->
 * success once).
 */
const CALLBACK_CHECK_COOLDOWN_MS = 10_000;

const syncTransactionStatus = async (
  clientReference: string,
  // A public callback may trigger at most one status check per reference
  // every 10 s (money-reviewer 2026-11-14: unauthenticated amplification).
  // The reconcile cron and the verify endpoint are not throttled.
  opts: { fromCallback?: boolean } = {},
) => {
  const txn = await prisma.transaction.findUnique({ where: { reference: clientReference } });
  if (!txn || (txn.type !== 'RIDE_PAYMENT' && txn.type !== 'TOPUP')) {
    return { success: false, status: 'not_found' as const, settlement: null };
  }
  if (!hubtelCollectionConfigured()) {
    return { success: false, status: 'hubtel_not_configured' as const, settlement: null };
  }
  if (
    opts.fromCallback &&
    txn.lastCheckedAt &&
    Date.now() - txn.lastCheckedAt.getTime() < CALLBACK_CHECK_COOLDOWN_MS
  ) {
    return { success: false, status: 'throttled' as const, settlement: null };
  }
  // P0-MONEY-5: stamp every check so the reconcile cron rotates through all rows.
  await prisma.transaction.update({ where: { id: txn.id }, data: { lastCheckedAt: new Date() } });
  const auth = Buffer.from(`${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`).toString('base64');
  const url = `https://api-txnstatus.hubtel.com/transactions/${config.HUBTEL_POS_ID}/status?clientReference=${encodeURIComponent(clientReference)}`;

  try {
    const response = await axios.get(url, {
      headers: { Authorization: `Basic ${auth}` },
      timeout: 20_000,
    });
    const hubtelData = response.data?.data as Record<string, unknown> | undefined;
    console.log('Transaction status:', summariseProviderPayload(hubtelData));
    const status = String(hubtelData?.status ?? 'Unknown');
    if (status !== 'Paid') {
      return { success: false, status, settlement: null };
    }
    const expected = txn.amountPesewas ?? legacyFloatToPesewas(txn.amount);
    const reported = reportedPesewas(hubtelData);
    // Fail closed: no confirmed amount, or a different one, is never credited;
    // the row is flagged for Finance.
    if (reported === null || reported !== expected) {
      const reason = reported === null ? 'AMOUNT_NOT_CONFIRMED' : 'AMOUNT_MISMATCH';
      console.error(`ALERT COLLECTION_${reason}`, { transactionId: txn.id, expected, reported });
      // P2-RSK-1: also a risk alert in the payment_anomaly queue (never throws).
      void riskHooks.onCollectionMismatch({
        transactionId: txn.id,
        userId: txn.userId,
        isTopup: txn.type === 'TOPUP',
        bookingId: txn.bookingId,
        reason,
        expected,
        reported,
      });
      await prisma.transaction.updateMany({
        where: { id: txn.id, status: { in: ['pending', 'failed'] } },
        data: { description: `${reason}: Hubtel reported ${reported ?? 'no amount'} pesewas, expected ${expected}. Finance to check.` },
      });
      return { success: false, status: reason === 'AMOUNT_MISMATCH' ? 'amount_mismatch' : 'amount_not_confirmed', settlement: null };
    }
    // `amount` is what the customer paid; Hubtel's fee is `charges` (we net
    // `amountAfterCharges`). The fee is booked as a provider fee expense.
    const chargesRaw = Number(hubtelData?.charges ?? hubtelData?.Charges);
    const chargesPesewas =
      Number.isFinite(chargesRaw) && chargesRaw > 0 ? Math.min(legacyFloatToPesewas(chargesRaw), expected) : 0;
    const refs = {
      hubtelId: (hubtelData?.transactionId as string) ?? null,
      salesInvoiceId: (hubtelData?.externalTransactionId as string) ?? null,
      // The CheckoutId is the refund order id (Hubtel 2026-11-14), so it is
      // never taken from an unsigned callback (a forged one could plant
      // another customer's order). It is stored from our checkout-initiation
      // response, or from the status reply if Hubtel includes it there.
      checkoutId: (typeof hubtelData?.checkoutId === 'string' && hubtelData.checkoutId) || null,
      chargesPesewas,
    };
    if (txn.type === 'TOPUP') {
      const credited = await walletServices.settleVerifiedTopUp(txn.id, refs);
      return { success: credited, status: 'Paid', settlement: null };
    }
    const settlement = await paymentSettlement.settleOnlineBookingPayment(clientReference, refs);
    return { success: settlement.settled, status: 'Paid', settlement };
  } catch (error) {
    console.error('Error syncing transaction status:', describeError(error));
    const e = error as { response?: { status?: number; data?: { message?: string } } };
    return {
      success: false,
      status: 'Error' as const,
      message: e?.response?.data?.message || `Hubtel status check failed (${e?.response?.status ?? 'network'})`,
      settlement: null,
    };
  }
};

export const paymentServices = {
  getCustomerPaymentHistory,
  initiateBookingPayment,
  initiateBookingPaymentCash,
  processRefund,
  syncTransactionStatus,
};
