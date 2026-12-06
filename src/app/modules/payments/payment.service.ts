import axios from 'axios';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import {
  recordJobEvent,
  transactionWithRetry,
} from '../jobEvents/jobEvent.service';
import { describeError, summariseProviderPayload } from '../../utils/safeLog';
import { announceBookingPaymentSettled, announceTopUpSettled } from './payment.notify';
import { paymentSettlement } from './payment.settlement';
import { notePaymentMethodSwitch } from '../bookings/booking.paymentMethod';
import { bookingPriceBreakdown, hasPendingQuote, quoteTaxRatesOf } from '../pricing/pricing.service';
import { moneyPostings } from '../ledger/ledger.postings';
import { legacyFloatToPesewas, pesewasToGhs } from '../../utils/money';
import { walletServices } from '../wallets/wallet.service';
import { hubtelDescription, hubtelReference, hubtelUrl } from '../../utils/hubtel';
import { checkoutFigures } from './payment.fee';
import { collectionActuals } from './payment.collectionFee';
import { checkoutReturnUrls } from './payment.pages';
import { alertPayoutException } from './hubtel.sendMoney';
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

// MA-8d2: one live online attempt per booking. The reference of attempt n is
// derived from the booking id and n with a server secret (unguessable, and
// never equal to the cash reference `BK-<bookingId>`), so two concurrent
// initiates race on the unique reference and only one row is created (same
// pattern as the rider top-up Idempotency-Key).
const IN_FLIGHT_WAIT_MS = 60_000;
// PROVISIONAL until Hubtel confirms how long a checkout link stays payable:
// a pending checkout is handed out again for at most 15 minutes; after that
// it is checked with Hubtel and superseded by a new attempt.
const REUSE_MAX_AGE_MS = 15 * 60_000;
const attemptReference = (bookingId: string, attemptNo: number) => {
  // Fail closed: without the server secret the reference would be guessable.
  if (!config.jwt_access_secret) {
    throw new AppError(httpStatus.INTERNAL_SERVER_ERROR, 'Payment reference key is not configured');
  }
  // P1-MON-HUB: letters and digits only (Hubtel), 26 of at most 32. The cash
  // row keeps `BK-<bookingId>` (never sent to Hubtel), so the two never meet.
  return hubtelReference(
    'BK',
    crypto
      .createHmac('sha256', `booking-pay:${config.jwt_access_secret}`)
      .update(`booking-pay:${bookingId}:${attemptNo}`)
      .digest('hex')
      .slice(0, 24),
    'checkout',
  );
};

type LiveAttempt =
  | { kind: 'reuse'; checkoutUrl: string; clientReference: string }
  | { kind: 'starting' }
  | { kind: 'none' };

/**
 * The newest pending online attempt of a booking for this amount. With a
 * stored checkout URL it is returned again (no second provider charge);
 * without one it is still being created (Hubtel call in flight) for up to
 * 60 s; older ones never reached the customer, so a new attempt is allowed.
 */
const findLiveAttempt = async (bookingId: string, pricePesewas: number): Promise<LiveAttempt> => {
  const row = await prisma.transaction.findFirst({
    where: {
      bookingId,
      type: 'RIDE_PAYMENT',
      status: 'pending',
      reference: { not: `BK-${bookingId}` },
    },
    orderBy: { createdAt: 'desc' },
    select: { clientReference: true, checkoutUrl: true, amountPesewas: true, createdAt: true },
  });
  // A different amount (a revised quote or receivable) is a new attempt.
  if (!row || row.amountPesewas !== pricePesewas) return { kind: 'none' };
  const ageMs = Date.now() - row.createdAt.getTime();
  if (row.checkoutUrl && ageMs < REUSE_MAX_AGE_MS) {
    return { kind: 'reuse', checkoutUrl: row.checkoutUrl, clientReference: row.clientReference };
  }
  if (!row.checkoutUrl && ageMs < IN_FLIGHT_WAIT_MS) return { kind: 'starting' };
  return { kind: 'none' };
};

/**
 * MA-8d2 (money review): before a new attempt is opened, every older pending
 * online attempt of the booking that can no longer be handed out (another
 * amount, too old, or its Hubtel call never answered) is checked with Hubtel.
 * Paid: it is settled through the normal verified path and no new checkout is
 * opened. Not paid / unknown to Hubtel: it is marked failed (superseded); a
 * late payment on it still settles once and a second payment goes to the
 * refund queue as before. Hubtel unreachable: no new checkout (502), so a
 * live checkout whose reply was lost is never doubled.
 */
const retireStaleAttempts = async (bookingId: string, pricePesewas: number) => {
  const rows = await prisma.transaction.findMany({
    where: {
      bookingId,
      type: 'RIDE_PAYMENT',
      status: 'pending',
      reference: { not: `BK-${bookingId}` },
    },
    select: { id: true, reference: true, checkoutUrl: true, amountPesewas: true, createdAt: true },
  });
  for (const row of rows) {
    const ageMs = Date.now() - row.createdAt.getTime();
    const sameAmount = row.amountPesewas === pricePesewas;
    // Still reusable or still being created: a concurrent initiate owns it.
    if (sameAmount && (row.checkoutUrl ? ageMs < REUSE_MAX_AGE_MS : ageMs < IN_FLIGHT_WAIT_MS)) {
      throw paymentStarting();
    }
    let status: string;
    try {
      const data = await fetchCollectionStatus(row.reference);
      status = String(data?.status ?? 'Unknown');
    } catch (error) {
      if ((error as { response?: { status?: number } })?.response?.status === 404) {
        status = 'NotFound';
      } else {
        throw new AppError(
          httpStatus.BAD_GATEWAY,
          'We could not confirm your earlier payment attempt. Please try again shortly.',
          '',
          'PAYMENT_CHECK_UNAVAILABLE',
        );
      }
    }
    if (status === 'Paid') {
      // Settles once through the verified path; the reconcile job retries.
      await syncTransactionStatus(row.reference).catch(error =>
        console.error('Settling an earlier attempt failed:', describeError(error)),
      );
      throw new AppError(
        httpStatus.CONFLICT,
        'An earlier payment for this booking went through.',
        '',
        'PAYMENT_ALREADY_SETTLED',
      );
    }
    await prisma.transaction.updateMany({
      where: { id: row.id, status: 'pending' },
      data: { status: 'failed', description: 'Superseded by a new payment attempt' },
    });
  }
};

const paymentStarting = () =>
  new AppError(
    httpStatus.CONFLICT,
    'Your payment is being started. Please try again in a moment.',
    '',
    'PAYMENT_STARTING',
  );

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

  // MA-1y item 2 (CD-50): display estimate of the MoMo fee the customer pays
  // on top; not sent to Hubtel. P1-MON-HUB5: from Hubtel's published
  // consumer-pays table. The channel is chosen on Hubtel's page, so it is
  // not known here and the MTN table is used.
  const returnUrls = checkoutReturnUrls('booking');
  const figures = {
    ...checkoutFigures(pricePesewas),
    // E2E-7: the app closes its WebView when it reaches one of these.
    returnUrls,
    // P1-TAX-1 (CD-115): receipt lines before the fee (pricePesewas = their
    // total). Null when paying an outstanding receivable.
    priceBreakdown: payingReceivable
      ? null
      : bookingPriceBreakdown({ ...booking, pricePesewas }, await quoteTaxRatesOf(booking.quoteId)),
  };

  // MA-8d2: a repeat (double tap, retry) while an attempt is pending gets the
  // same attempt back; no second checkout is opened.
  const live = await findLiveAttempt(booking.id, pricePesewas);
  if (live.kind === 'reuse') {
    return {
      checkoutUrl: live.checkoutUrl,
      clientReference: live.clientReference,
      ...figures,
      reused: true,
    };
  }
  if (live.kind === 'starting') throw paymentStarting();
  await retireStaleAttempts(booking.id, pricePesewas);
  const attemptNo = await prisma.transaction.count({
    where: { bookingId: booking.id, type: 'RIDE_PAYMENT' },
  });

  // Payload structure based on Page 4 of your PDF
  const payload = {
    totalAmount: pesewasToGhs(pricePesewas),
    description: hubtelDescription(`Borla Borla waste pickup ${booking.jobNumber ?? ''}`),
    callbackUrl: `${config.server_url}/api/v1/payments/booking-callback`,
    returnUrl: returnUrls.success,
    cancellationUrl: returnUrls.failed,
    merchantAccountNumber: config.HUBTEL_POS_ID,
    // Unguessable and never equal to the cash reference `BK-<bookingId>`
    // (26 letters and digits, within Hubtel's limit of 32). MA-8d2: derived
    // from the attempt number so concurrent initiates collide on it.
    clientReference: attemptReference(booking.id, attemptNo),
  };
  console.log('Initiating payment:', { clientReference: payload.clientReference });

  // The row is written before Hubtel is called, so a payment on this checkout
  // always finds its row. It stores the amount actually charged, because the
  // settlement splits and credits from this amount.
  let row: { id: string };
  try {
    row = await prisma.transaction.create({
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
      select: { id: true },
    });
  } catch (error) {
    // A concurrent initiate claimed this attempt first: answer with it.
    if ((error as { code?: string })?.code !== 'P2002') throw error;
    const again = await findLiveAttempt(booking.id, pricePesewas);
    if (again.kind === 'reuse') {
      return {
        checkoutUrl: again.checkoutUrl,
        clientReference: again.clientReference,
        ...figures,
        reused: true,
      };
    }
    throw paymentStarting();
  }

  try {
    const response = await axios.post(
      hubtelUrl('payproxyapi', 'items/initiate'),
      payload,
      { headers: { Authorization: `Basic ${auth}` }, timeout: 30_000 },
    );
    // The PayProxy API returns checkoutUrl and checkoutId. The CheckoutId is
    // the refund order id (Hubtel 2026-11-14); this response is the trusted
    // source for it (a callback is not signed).
    const checkoutId = response.data?.data?.checkoutId;
    const checkoutUrl = response.data.data.checkoutUrl as string;
    // MA-8d2: the checkout URL is kept so a repeat initiate returns it.
    await prisma.transaction.update({
      where: { id: row.id },
      data: {
        ...(typeof checkoutId === 'string' && checkoutId ? { checkoutId } : {}),
        ...(typeof checkoutUrl === 'string' && checkoutUrl ? { checkoutUrl } : {}),
      },
    });
    return {
      checkoutUrl,
      clientReference: payload.clientReference,
      ...figures,
      reused: false,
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
 * Legacy Hubtel Refund API call. P1-MON-HUB2 (CD-117): no longer used by the
 * refund queue; the queue calls `requestHubtelRefund`
 * (payments/hubtel.refundApi.ts), which maps every documented answer.
 * URL: hubtelUrl('refund-api', 'refund/{Hubtel_POS_Sales_ID}/order/{orderId}')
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
  const url = hubtelUrl('refund-api', `refund/${posId}/order/${orderId}`);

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
      where: {
        id: bookingId,
        userId,
        status: 'garbage_collected',
        isPaid: false,
        // MA-6a0: a method switch landing after the read must not go unrecorded.
        paymentMethod: booking.paymentMethod,
      },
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
    // MA-6a0 (CD-37): MoMo -> cash in the retry window keeps the original method.
    if (booking.paymentMethod === 'hubtel') {
      await notePaymentMethodSwitch(tx, booking.id, 'hubtel', new Date());
    }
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
  const url = hubtelUrl(
    'api-txnstatus',
    `transactions/${config.HUBTEL_POS_ID}/status?clientReference=${encodeURIComponent(clientReference)}`,
  );
  const response = await axios.get(url, { headers: { Authorization: `Basic ${auth}` }, timeout: 20_000 });
  return (response.data?.data ?? null) as Record<string, unknown> | null;
};

// A GHS field of the status `data`, in pesewas; null = absent or unreadable.
const ghsField = (data: Record<string, unknown> | undefined, ...keys: string[]) => {
  const raw = keys.map(k => data?.[k]).find(v => v !== undefined && v !== null && v !== '');
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? legacyFloatToPesewas(n) : null;
};

/** Amount Hubtel reports (GHS), in pesewas; null when the field is absent. */
const reportedPesewas = (data: Record<string, unknown> | undefined) => ghsField(data, 'amount', 'Amount');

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

// Last callback-triggered check per reference (SEC-FIX-7: kept apart from the
// verify endpoint's DB claim so one never starves the other).
const lastCallbackCheck = new Map<string, number>();
const callbackRecentlyChecked = (reference: string) => {
  const now = Date.now();
  if (lastCallbackCheck.size > 2000) {
    for (const [ref, at] of lastCallbackCheck) {
      if (now - at >= CALLBACK_CHECK_COOLDOWN_MS) lastCallbackCheck.delete(ref);
    }
  }
  const last = lastCallbackCheck.get(reference);
  if (last !== undefined && now - last < CALLBACK_CHECK_COOLDOWN_MS) return true;
  lastCallbackCheck.set(reference, now);
  return false;
};

const syncTransactionStatus = async (
  clientReference: string,
  // A public callback may trigger at most one status check per reference
  // every 10 s (money-reviewer 2026-11-14: unauthenticated amplification).
  // The reconcile cron is not throttled. SEC-FIX-7: the verify endpoint is
  // (`throttle`) and, when `requester` is given, only the owner (customer or
  // assigned rider) or a staff member who may view payments reaches Hubtel;
  // anyone else gets `not_found`, the same as a missing reference.
  opts: {
    fromCallback?: boolean;
    throttle?: boolean;
    requester?: { userId: string; canViewAll: boolean };
  } = {},
) => {
  const txn = await prisma.transaction.findUnique({ where: { reference: clientReference } });
  if (!txn || (txn.type !== 'RIDE_PAYMENT' && txn.type !== 'TOPUP')) {
    return { success: false, status: 'not_found' as const, settlement: null };
  }
  if (
    opts.requester &&
    !opts.requester.canViewAll &&
    txn.userId !== opts.requester.userId &&
    txn.riderId !== opts.requester.userId
  ) {
    return { success: false, status: 'not_found' as const, settlement: null };
  }
  if (!hubtelCollectionConfigured()) {
    return { success: false, status: 'hubtel_not_configured' as const, settlement: null };
  }
  if (opts.throttle) {
    // Verify endpoint: atomic claim. Only the request that moves
    // lastCheckedAt past the cutoff reaches Hubtel (parallel calls lose).
    const now = Date.now();
    const claimed = await prisma.transaction.updateMany({
      where: {
        id: txn.id,
        OR: [
          { lastCheckedAt: null },
          { lastCheckedAt: { isSet: false } },
          { lastCheckedAt: { lt: new Date(now - CALLBACK_CHECK_COOLDOWN_MS) } },
        ],
      },
      data: { lastCheckedAt: new Date(now) },
    });
    if (claimed.count !== 1) {
      return { success: false, status: 'throttled' as const, settlement: null };
    }
  } else {
    // A callback is throttled only against earlier callbacks for the same
    // reference (per instance), never by a user's verify, so a real callback
    // is not dropped just after one.
    if (opts.fromCallback && callbackRecentlyChecked(clientReference)) {
      return { success: false, status: 'throttled' as const, settlement: null };
    }
    // P0-MONEY-5: stamp every check so the reconcile cron rotates through all rows.
    await prisma.transaction.update({ where: { id: txn.id }, data: { lastCheckedAt: new Date() } });
  }
  const auth = Buffer.from(`${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`).toString('base64');
  const url = hubtelUrl(
    'api-txnstatus',
    `transactions/${config.HUBTEL_POS_ID}/status?clientReference=${encodeURIComponent(clientReference)}`,
  );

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
    // P1-MON-HUB6: who bore Hubtel's fee. Business pays = `amount` is what we
    // charged and Borla nets `amountAfterCharges` (the shortfall is Borla's
    // fee expense). Consumer pays (CD-48) = the customer paid the fee on top
    // and Borla nets exactly what we charged (no fee expense).
    const reportedCharges = ghsField(hubtelData, 'charges', 'Charges');
    const actuals = collectionActuals({
      expectedPesewas: expected,
      amountPesewas: reported,
      chargesPesewas: reportedCharges,
      afterChargesPesewas: ghsField(hubtelData, 'amountAfterCharges', 'AmountAfterCharges'),
    });
    // Fail closed: no confirmed amount, or a different one, is never credited;
    // the row is flagged for Finance.
    if (!actuals.ok) {
      const reason = actuals.reason;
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
    // P1-MON-HUB2: the payment method named by the status check (mobilemoney
    // / card) decides later whether the Refund API can refund this payment.
    // Stored from this trusted answer only; a failed write changes nothing.
    const paymentMethod = hubtelData?.paymentMethod ?? hubtelData?.PaymentMethod;
    if (typeof paymentMethod === 'string' && paymentMethod.trim()) {
      await prisma.transaction
        .updateMany({
          where: { id: txn.id },
          data: { providerPaymentMethod: paymentMethod.trim().toLowerCase().slice(0, 40) },
        })
        .catch(error => console.error('Payment method was not stored:', describeError(error)));
    }
    // E2E-9: the fee Hubtel reports the customer paid on top (0 when Hubtel
    // kept its fee out of what Borla received). Display only: it is never
    // posted, never part of the job price, and a failed write changes nothing.
    // A fee on top is stored only when the reported amount shows it (amount =
    // price + fee); otherwise the receipt shows no fee rather than a guess.
    const customerFee = actuals.customerPaidFeePesewas;
    const feeShown = customerFee === 0 || reported === expected + customerFee;
    await prisma.transaction
      .updateMany({
        where: { id: txn.id },
        data: {
          ...(feeShown ? { customerFeePesewas: customerFee } : {}),
          ...(reportedCharges !== null && reportedCharges >= 0
            ? { providerChargesPesewas: reportedCharges }
            : {}),
        },
      })
      .catch(error => console.error('Customer fee was not stored:', describeError(error)));
    // The fee Borla bore (0 when the customer paid it on top). It is booked
    // as a provider fee expense; the amount credited stays the amount charged.
    const chargesPesewas = actuals.feePesewas;
    if (actuals.feeUnclear) {
      // The record's `amountAfterCharges` and `charges` do not agree: the
      // reported charges are posted and Finance checks the statement.
      await alertPayoutException('COLLECTION_FEE_UNCLEAR', `collection-fee:${txn.id}`, {
        title: 'Hubtel collection fee is unclear',
        message:
          'Hubtel reports a paid collection whose amount after charges does not match its charges. The payment was credited in full and the reported charges were posted as the fee. Check the Hubtel statement.',
        data: { transactionId: txn.id, clientReference, expectedPesewas: expected, postedFeePesewas: chargesPesewas },
      });
    }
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
      // E2E-63: the rider is told once, by the call that credited it.
      if (credited) announceTopUpSettled(credited, clientReference);
      return { success: !!credited, status: 'Paid', settlement: null };
    }
    const settlement = await paymentSettlement.settleOnlineBookingPayment(clientReference, refs);
    // E2E-58: told here, so every path that settles (callback, verify,
    // reconcile cron) sends the same notices and rider event, once.
    announceBookingPaymentSettled(settlement, clientReference);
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
