// MA-8d2: a failed callback only touches its own attempt, POST /payments/initiate
// is idempotent per booking, and the customer's booking carries the MoMo retry window.
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    $runCommandRaw: jest.fn(),
    booking: { findUnique: jest.fn() },
    rating: { count: jest.fn().mockResolvedValue(0) },
    transaction: {
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      count: jest.fn(),
    },
  },
}));
jest.mock('../src/app/modules/payments/payment.fee', () => ({
  ...jest.requireActual('../src/app/modules/payments/payment.fee'),
  momoCustomerFeeBasisPoints: jest.fn().mockResolvedValue(0),
}));
jest.mock('@app/utils/socket', () => ({
  emitToUser: jest.fn(),
  emitToRooms: jest.fn(),
  REALTIME_MONITOR_ADMINS_ROOM: 'admins',
  ADMIN_SUPPORT_ROOM: 'admin',
}));
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: {
    createNotificationForUser: jest.fn().mockResolvedValue(undefined),
    createNotificationForUsers: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('@app/modules/settings/settings.service', () => ({
  ...jest.requireActual('@app/modules/settings/settings.service'),
  getSetting: jest.fn(),
}));
jest.mock('@app/modules/dispatch/dispatch.releaseReason', () => ({
  ...jest.requireActual('@app/modules/dispatch/dispatch.releaseReason'),
  getReassignmentInfo: jest.fn().mockResolvedValue(new Map()),
  reassignmentOf: jest.fn().mockReturnValue(null),
}));

import config from 'app/config';
import axios from 'axios';
import prisma from '@app/shared/prisma';
import { emitToUser } from '@app/utils/socket';
import { getSetting } from '@app/modules/settings/settings.service';
import { paymentServices } from '../src/app/modules/payments/payment.service';
import { paymentControllers } from '../src/app/modules/payments/payment.controller';
import { bookingServices } from '@app/modules/bookings/booking.service';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const post = axios.post as jest.Mock;
const emit = emitToUser as jest.Mock;

const USER = '64b7f0c2a1b2c3d4e5f60741';
const RIDER = '64b7f0c2a1b2c3d4e5f60740';
const BOOKING = '64b7f0c2a1b2c3d4e5f60742';
const booking = {
  id: BOOKING,
  userId: USER,
  riderId: RIDER,
  status: 'garbage_collected',
  isPaid: false,
  isPaidByCustomer: false,
  price: 40,
  wasteCategory: 'general',
};

// The stale-attempt check talks to Hubtel only when collections are configured.
Object.assign(config, { HUBTEL_API_ID: 'id', HUBTEL_API_KEY: 'key', HUBTEL_POS_ID: 'pos' });

beforeEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
  db.booking.findUnique.mockResolvedValue(booking);
  db.transaction.create.mockResolvedValue({ id: 'row1' });
  db.transaction.findFirst.mockResolvedValue(null);
  db.transaction.findMany.mockResolvedValue([]);
  db.transaction.updateMany.mockResolvedValue({ count: 1 });
  db.transaction.count.mockResolvedValue(0);
  post.mockResolvedValue({ data: { data: { checkoutUrl: 'https://pay.example/1', checkoutId: 'c1' } } });
});

describe('failed payment:callback (a)', () => {
  const callback = async (ref: string) => {
    // catchAsync does not return its promise: wait for the 200 (or an error).
    const next = jest.fn();
    const res = { sendStatus: jest.fn() };
    await new Promise<void>((resolve) => {
      res.sendStatus.mockImplementation(() => resolve());
      next.mockImplementation((err: unknown) => {
        throw err;
      });
      paymentControllers.handleBookingCallback(
        { body: { ResponseCode: '2001', Status: 'Failed', ClientReference: ref, Message: 'Declined' } } as never,
        res as never,
        next,
      );
    });
    return res;
  };

  it('marks only the stale attempt failed and names it in the event', async () => {
    jest
      .spyOn(paymentServices, 'syncTransactionStatus')
      .mockResolvedValue({ success: false, status: 'Unpaid', settlement: null } as never);
    db.transaction.updateMany.mockResolvedValue({ count: 1 });
    db.transaction.findUniqueOrThrow.mockResolvedValue({
      id: 't-old',
      clientReference: 'BK-old',
      booking: { id: BOOKING, userId: USER, riderId: RIDER, isPaid: false },
    });
    const res = await callback('BK-old');
    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(db.transaction.updateMany).toHaveBeenCalledTimes(1);
    expect(db.transaction.updateMany.mock.calls[0][0].where).toMatchObject({
      reference: 'BK-old',
      status: 'pending',
    });
    const payloads = emit.mock.calls.filter((c) => c[1] === 'payment:callback').map((c) => c[2]);
    expect(payloads.length).toBeGreaterThan(0);
    for (const p of payloads) {
      expect(p).toMatchObject({ bookingId: BOOKING, clientReference: 'BK-old', status: 'failed' });
    }
  });

  it('announces nothing once the booking is paid by another attempt', async () => {
    jest
      .spyOn(paymentServices, 'syncTransactionStatus')
      .mockResolvedValue({ success: false, status: 'Unpaid', settlement: null } as never);
    db.transaction.updateMany.mockResolvedValue({ count: 1 });
    db.transaction.findUniqueOrThrow.mockResolvedValue({
      id: 't-old',
      clientReference: 'BK-old',
      booking: { id: BOOKING, userId: USER, riderId: RIDER, isPaid: true },
    });
    await callback('BK-old');
    expect(emit.mock.calls.filter((c) => c[1] === 'payment:callback')).toHaveLength(0);
  });
});

describe('POST /payments/initiate idempotency (b)', () => {
  it('a second initiate while pending returns the same attempt, one charge', async () => {
    const first = await paymentServices.initiateBookingPayment(BOOKING, USER);
    expect(first.reused).toBe(false);
    expect(db.transaction.update.mock.calls[0][0].data).toMatchObject({
      checkoutUrl: 'https://pay.example/1',
    });
    // The pending row now exists with its checkout URL.
    db.transaction.findFirst.mockResolvedValue({
      clientReference: first.clientReference,
      checkoutUrl: 'https://pay.example/1',
      amountPesewas: 4_000,
      createdAt: new Date(),
    });
    const second = await paymentServices.initiateBookingPayment(BOOKING, USER);
    expect(second).toMatchObject({
      reused: true,
      clientReference: first.clientReference,
      checkoutUrl: 'https://pay.example/1',
      pricePesewas: 4_000,
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(db.transaction.create).toHaveBeenCalledTimes(1);
  });

  it('concurrent initiates derive the same reference; the loser gets the winner', async () => {
    db.transaction.create.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    db.transaction.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        clientReference: 'BK-winner',
        checkoutUrl: 'https://pay.example/1',
        amountPesewas: 4_000,
        createdAt: new Date(),
      });
    const res = await paymentServices.initiateBookingPayment(BOOKING, USER);
    expect(res).toMatchObject({ reused: true, clientReference: 'BK-winner' });
    expect(post).not.toHaveBeenCalled();
  });

  it('answers 409 PAYMENT_STARTING while the first checkout is being created', async () => {
    db.transaction.findFirst.mockResolvedValue({
      clientReference: 'BK-x',
      checkoutUrl: null,
      amountPesewas: 4_000,
      createdAt: new Date(),
    });
    await expect(paymentServices.initiateBookingPayment(BOOKING, USER)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAYMENT_STARTING',
    });
    expect(post).not.toHaveBeenCalled();
  });

  it('another amount: the old attempt is checked with Hubtel, superseded, and a new one opened', async () => {
    const a = await paymentServices.initiateBookingPayment(BOOKING, USER);
    db.transaction.count.mockResolvedValue(1);
    // Pending row for an old amount is not reused.
    const old = {
      id: 'row-old',
      clientReference: a.clientReference,
      reference: a.clientReference,
      checkoutUrl: 'https://pay.example/1',
      amountPesewas: 3_000,
      createdAt: new Date(),
    };
    db.transaction.findFirst.mockResolvedValue(old);
    db.transaction.findMany.mockResolvedValue([old]);
    (axios.get as jest.Mock).mockResolvedValue({ data: { data: { status: 'Unpaid' } } });
    const b = await paymentServices.initiateBookingPayment(BOOKING, USER);
    expect(db.transaction.updateMany).toHaveBeenCalledWith({
      where: { id: 'row-old', status: 'pending' },
      data: { status: 'failed', description: 'Superseded by a new payment attempt' },
    });
    expect(b.reused).toBe(false);
    expect(b.clientReference).not.toBe(a.clientReference);
    expect(b.clientReference).not.toBe(`BK-${BOOKING}`);
    expect(b.clientReference.length).toBeLessThanOrEqual(32);
    expect(post).toHaveBeenCalledTimes(2);
  });
});

describe('stale attempts (money review)', () => {
  const stale = {
    id: 'row-old',
    clientReference: 'BK-old',
    reference: 'BK-old',
    checkoutUrl: 'https://pay.example/0',
    amountPesewas: 4_000,
    createdAt: new Date(Date.now() - 20 * 60_000),
  };

  it('a checkout older than the reuse window is not handed out again', async () => {
    db.transaction.findFirst.mockResolvedValue(stale);
    db.transaction.findMany.mockResolvedValue([stale]);
    (axios.get as jest.Mock).mockResolvedValue({ data: { data: { status: 'Unpaid' } } });
    const res = await paymentServices.initiateBookingPayment(BOOKING, USER);
    expect(res.reused).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('no new checkout while Hubtel cannot confirm the earlier attempt', async () => {
    db.transaction.findFirst.mockResolvedValue({ ...stale, checkoutUrl: null });
    db.transaction.findMany.mockResolvedValue([{ ...stale, checkoutUrl: null }]);
    (axios.get as jest.Mock).mockRejectedValue(Object.assign(new Error('x'), { response: { status: 503 } }));
    await expect(paymentServices.initiateBookingPayment(BOOKING, USER)).rejects.toMatchObject({
      statusCode: 502,
      code: 'PAYMENT_CHECK_UNAVAILABLE',
    });
    expect(post).not.toHaveBeenCalled();
    expect(db.transaction.create).not.toHaveBeenCalled();
  });

  it('an earlier attempt Hubtel reports Paid is settled, not doubled', async () => {
    db.transaction.findFirst.mockResolvedValue(stale);
    db.transaction.findMany.mockResolvedValue([stale]);
    (axios.get as jest.Mock).mockResolvedValue({ data: { data: { status: 'Paid' } } });
    await expect(paymentServices.initiateBookingPayment(BOOKING, USER)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAYMENT_ALREADY_SETTLED',
    });
    expect(post).not.toHaveBeenCalled();
  });
});

describe('GET /bookings/:id momoRetryMinutes (c)', () => {
  const row = { ...booking, riderId: null, rider: null, user: { id: USER, name: 'Ama' } };

  it('gives the customer the server retry window', async () => {
    (getSetting as jest.Mock).mockResolvedValue(15);
    db.booking.findUnique.mockResolvedValue(row);
    const detail = await bookingServices.getBookingById(BOOKING, USER);
    expect(detail).toMatchObject({ momoRetryMinutes: 15 });
    expect(getSetting).toHaveBeenCalledWith('payment.momoRetryMinutes');
  });

  it('is null (app falls back) when the setting cannot be read', async () => {
    (getSetting as jest.Mock).mockRejectedValue(new Error('down'));
    db.booking.findUnique.mockResolvedValue(row);
    const detail = await bookingServices.getBookingById(BOOKING, USER);
    expect(detail).toMatchObject({ momoRetryMinutes: null });
  });
});
