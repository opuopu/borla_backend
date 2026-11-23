// MA-9a (CD-100, provisional): the assigned rider reports "customer can't pay
// cash"; the job switches cash -> MoMo through the same core as the customer
// switch (CD-37). No ledger posting, no amount change.
jest.mock('@app/shared/prisma', () => {
  const db: any = { booking: { findUnique: jest.fn(), updateMany: jest.fn() } };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/jobEvents/jobEvent.service', () => ({
  transactionWithRetry: jest.fn(),
  recordJobEvent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn().mockResolvedValue([]) },
}));
jest.mock('@app/utils/socket', () => ({ emitToUser: jest.fn() }));

import prisma from '@app/shared/prisma';
import { transactionWithRetry, recordJobEvent } from '@app/modules/jobEvents/jobEvent.service';
import { notificationService } from '@app/modules/notifications/notification.service';
import { emitToUser } from '@app/utils/socket';
import { bookingValidations } from '@app/modules/bookings/booking.validation';
import { paymentMethodServices } from '@app/modules/bookings/booking.paymentMethod';

const db = prisma as any;
const id = (n: number) => String(n).padStart(24, '0');
const BOOKING = id(50);
const RIDER = id(1);
const CUSTOMER = id(2);
const report = (riderId = RIDER, note?: string) =>
  paymentMethodServices.reportCashUnavailable(BOOKING, riderId, note);

const base = {
  id: BOOKING,
  userId: CUSTOMER,
  riderId: RIDER,
  jobNumber: 'BB-261122-0001',
  status: 'arrived_pickup',
  paymentMethod: 'cash',
  originalPaymentMethod: null,
  paymentMethodChangedAt: null,
  isPaid: false,
  isPaidByCustomer: false,
  isRefunded: false,
  price: 40,
};
let row: any;
const tx: any = { booking: { updateMany: jest.fn(), findUniqueOrThrow: jest.fn() } };

beforeEach(() => {
  jest.clearAllMocks();
  row = { ...base };
  db.booking.findUnique.mockImplementation(() => Promise.resolve({ ...row }));
  tx.booking.updateMany.mockImplementation(({ where, data }: any) => {
    if (where.OR && row.originalPaymentMethod) return Promise.resolve({ count: 0 });
    Object.assign(row, data);
    return Promise.resolve({ count: 1 });
  });
  tx.booking.findUniqueOrThrow.mockImplementation(() => Promise.resolve({ ...row }));
  (transactionWithRetry as jest.Mock).mockImplementation((fn: any) => fn(tx));
});

describe('cash-unavailable validation', () => {
  const parse = (body: unknown) =>
    bookingValidations.cashUnavailableZodSchema.safeParseAsync({ params: { id: BOOKING }, body });
  it('accepts an empty body or a short note, rejects a long note', async () => {
    expect((await parse(undefined)).success).toBe(true);
    expect((await parse({ note: 'Customer has no change' })).success).toBe(true);
    expect((await parse({ note: 'x'.repeat(301) })).success).toBe(false);
  });
});

describe('reportCashUnavailable', () => {
  it('switches cash -> hubtel for the assigned rider and tells the customer', async () => {
    const result: any = await report(RIDER, ' no cash ');
    expect(result).toMatchObject({
      id: BOOKING,
      paymentMethod: 'hubtel',
      originalPaymentMethod: 'cash',
      paymentStatus: 'momo_pending',
    });
    expect(result.paymentMethodChangedAt).toBeInstanceOf(Date);
    // Rider-safe projection: no raw booking fields.
    expect(result.userId).toBeUndefined();
    expect(result.price).toBeUndefined();
    expect(row.price).toBe(40);
    const guard = tx.booking.updateMany.mock.calls[0][0];
    expect(guard.where).toMatchObject({
      id: BOOKING,
      riderId: RIDER,
      paymentMethod: 'cash',
      isPaid: false,
      isPaidByCustomer: false,
      isRefunded: false,
      status: 'arrived_pickup',
    });
    expect(guard.where.userId).toBeUndefined();
    expect(guard.data).toEqual({ paymentMethod: 'hubtel' });
    expect((recordJobEvent as jest.Mock).mock.calls[0][1]).toMatchObject({
      type: 'job.payment_method_changed',
      actor: { type: 'rider', id: RIDER },
      data: { from: 'cash', to: 'hubtel', reason: 'customer_cannot_pay_cash', note: 'no cash' },
    });
    const payload = {
      bookingId: BOOKING,
      jobNumber: 'BB-261122-0001',
      paymentMethod: 'hubtel',
      originalPaymentMethod: 'cash',
      by: 'rider',
      reason: 'customer_cannot_pay_cash',
    };
    expect(emitToUser).toHaveBeenCalledWith(CUSTOMER, 'booking:payment_method_changed', payload);
    expect(emitToUser).toHaveBeenCalledTimes(1);
    expect(notificationService.createNotificationForUsers).toHaveBeenCalledWith(
      [CUSTOMER],
      expect.objectContaining({ data: payload }),
    );
  });

  it('a failed notice does not undo the switch', async () => {
    (notificationService.createNotificationForUsers as jest.Mock).mockRejectedValueOnce(
      new Error('down'),
    );
    await expect(report()).resolves.toMatchObject({ paymentMethod: 'hubtel' });
  });

  it('404 when the booking does not exist', async () => {
    db.booking.findUnique.mockResolvedValueOnce(null);
    await expect(report()).rejects.toMatchObject({ statusCode: 404 });
  });

  it('403 for a rider who is not assigned', async () => {
    await expect(report(id(99))).rejects.toMatchObject({ statusCode: 403 });
    row.riderId = null;
    await expect(report()).rejects.toMatchObject({ statusCode: 403 });
    expect(transactionWithRetry).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: 'accepted' }, 'PAYMENT_METHOD_WRONG_STATUS'],
    [{ status: 'payment_collected' }, 'PAYMENT_METHOD_WRONG_STATUS'],
    [{ isPaid: true }, 'PAYMENT_ALREADY_SETTLED'],
    [{ isRefunded: true }, 'PAYMENT_ALREADY_SETTLED'],
    [{ isPaidByCustomer: true }, 'CASH_DECLARED'],
    [{ paymentMethod: 'hubtel' }, 'PAYMENT_METHOD_UNCHANGED'],
  ])('409 %o -> %s', async (patch, code) => {
    Object.assign(row, patch);
    await expect(report()).rejects.toMatchObject({ statusCode: 409, code });
    expect(transactionWithRetry).not.toHaveBeenCalled();
  });

  it('a repeat returns the booking unchanged with no second event or notice', async () => {
    await report();
    jest.clearAllMocks();
    const again = await report();
    expect(again).toMatchObject({ paymentMethod: 'hubtel', originalPaymentMethod: 'cash' });
    expect(transactionWithRetry).not.toHaveBeenCalled();
    expect(recordJobEvent).not.toHaveBeenCalled();
    expect(emitToUser).not.toHaveBeenCalled();
    expect(notificationService.createNotificationForUsers).not.toHaveBeenCalled();
  });

  it('a lost race is a 409 BOOKING_CHANGED', async () => {
    tx.booking.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(report()).rejects.toMatchObject({ statusCode: 409, code: 'BOOKING_CHANGED' });
  });
});

describe('customer switch still works through the shared core', () => {
  it('switches, guards on userId, tells the rider only', async () => {
    row.status = 'accepted';
    const result = await paymentMethodServices.switchPaymentMethod(BOOKING, CUSTOMER, 'hubtel');
    expect(result).toMatchObject({ paymentMethod: 'hubtel', originalPaymentMethod: 'cash' });
    const where = tx.booking.updateMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ userId: CUSTOMER });
    expect(where.riderId).toBeUndefined();
    expect((recordJobEvent as jest.Mock).mock.calls[0][1]).toMatchObject({
      actor: { type: 'customer', id: CUSTOMER },
      data: { from: 'cash', to: 'hubtel' },
    });
    expect((recordJobEvent as jest.Mock).mock.calls[0][1].data.reason).toBeUndefined();
    expect(emitToUser).toHaveBeenCalledWith(RIDER, 'booking:payment_method_changed', {
      bookingId: BOOKING,
      jobNumber: 'BB-261122-0001',
      paymentMethod: 'hubtel',
      originalPaymentMethod: 'cash',
    });
    expect(notificationService.createNotificationForUsers).not.toHaveBeenCalled();
  });

  it('a non-owner customer still gets 403', async () => {
    await expect(
      paymentMethodServices.switchPaymentMethod(BOOKING, id(99), 'hubtel'),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});
