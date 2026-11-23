// MA-6a0 (CD-37): controlled payment-method switch (cash -> MoMo) by the customer.
// Ownership, each 409, success writes the event + original method, idempotent
// repeat, and a MoMo -> cash declaration records the original method.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    booking: { findUnique: jest.fn(), updateMany: jest.fn() },
    transaction: { findUnique: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/jobEvents/jobEvent.service', () => ({
  transactionWithRetry: jest.fn(),
  recordJobEvent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@app/modules/ledger/ledger.postings', () => ({
  moneyPostings: { bookingPricePesewas: jest.fn().mockReturnValue(4000) },
}));
jest.mock('@app/modules/pricing/pricing.service', () => ({
  hasPendingQuote: jest.fn().mockResolvedValue(false),
}));
jest.mock('@app/utils/socket', () => ({ emitToUser: jest.fn() }));

import prisma from '@app/shared/prisma';
import { transactionWithRetry, recordJobEvent } from '@app/modules/jobEvents/jobEvent.service';
import { emitToUser } from '@app/utils/socket';
import { bookingValidations } from '@app/modules/bookings/booking.validation';
import { paymentMethodServices } from '@app/modules/bookings/booking.paymentMethod';
import { paymentServices } from '@app/modules/payments/payment.service';

const db = prisma as any;
const id = (n: number) => String(n).padStart(24, '0');
const BOOKING = id(50);
const RIDER = id(1);
const CUSTOMER = id(2);
const switchTo = (userId = CUSTOMER) =>
  paymentMethodServices.switchPaymentMethod(BOOKING, userId, 'hubtel');

const base = {
  id: BOOKING,
  userId: CUSTOMER,
  riderId: RIDER,
  jobNumber: 'BB-261121-0001',
  status: 'accepted',
  paymentMethod: 'cash',
  originalPaymentMethod: null,
  paymentMethodChangedAt: null,
  isPaid: false,
  isPaidByCustomer: false,
  isRefunded: false,
  price: 40,
};
let row: any;
const tx: any = {
  booking: { updateMany: jest.fn(), findUniqueOrThrow: jest.fn() },
  transaction: { create: jest.fn() },
};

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

describe('payment-method switch validation', () => {
  const parse = (body: unknown) =>
    bookingValidations.paymentMethodSwitchZodSchema.safeParseAsync({
      params: { id: BOOKING },
      body,
    });
  it('accepts only hubtel', async () => {
    expect((await parse({ method: 'hubtel' })).success).toBe(true);
    expect((await parse({ method: 'cash' })).success).toBe(false);
    expect((await parse({})).success).toBe(false);
  });
});

describe('switchPaymentMethod', () => {
  it('rejects a customer who does not own the booking', async () => {
    await expect(switchTo(id(99))).rejects.toMatchObject({ statusCode: 403 });
    expect(transactionWithRetry).not.toHaveBeenCalled();
  });

  it.each([
    [{ isPaid: true }, 'PAYMENT_ALREADY_SETTLED'],
    [{ isRefunded: true }, 'PAYMENT_ALREADY_SETTLED'],
    [{ isPaidByCustomer: true }, 'CASH_DECLARED'],
    [{ status: 'pending' }, 'PAYMENT_METHOD_WRONG_STATUS'],
    [{ status: 'payment_collected' }, 'PAYMENT_METHOD_WRONG_STATUS'],
    [{ paymentMethod: 'hubtel' }, 'PAYMENT_METHOD_UNCHANGED'],
  ])('409 %o -> %s', async (patch, code) => {
    Object.assign(row, patch);
    await expect(switchTo()).rejects.toMatchObject({ statusCode: 409, code });
    expect(transactionWithRetry).not.toHaveBeenCalled();
  });

  it('switches cash -> hubtel, keeps the original, records the event and tells the rider', async () => {
    row.status = 'garbage_collected';
    const result = await switchTo();
    expect(result).toMatchObject({ paymentMethod: 'hubtel', originalPaymentMethod: 'cash' });
    expect(result.paymentMethodChangedAt).toBeInstanceOf(Date);
    const guard = tx.booking.updateMany.mock.calls[0][0].where;
    expect(guard).toMatchObject({
      id: BOOKING,
      userId: CUSTOMER,
      paymentMethod: 'cash',
      isPaid: false,
      isPaidByCustomer: false,
      isRefunded: false,
    });
    expect(recordJobEvent).toHaveBeenCalledTimes(1);
    expect((recordJobEvent as jest.Mock).mock.calls[0][1]).toMatchObject({
      type: 'job.payment_method_changed',
      actor: { type: 'customer', id: CUSTOMER },
      data: { from: 'cash', to: 'hubtel' },
    });
    expect(emitToUser).toHaveBeenCalledWith(RIDER, 'booking:payment_method_changed', {
      bookingId: BOOKING,
      jobNumber: 'BB-261121-0001',
      paymentMethod: 'hubtel',
      originalPaymentMethod: 'cash',
    });
  });

  it('a repeat of the same switch returns the booking without a second event', async () => {
    await switchTo();
    jest.clearAllMocks();
    const again = await switchTo();
    expect(again).toMatchObject({ paymentMethod: 'hubtel', originalPaymentMethod: 'cash' });
    expect(transactionWithRetry).not.toHaveBeenCalled();
    expect(recordJobEvent).not.toHaveBeenCalled();
    expect(emitToUser).not.toHaveBeenCalled();
  });

  it('a lost race (guarded update matches nothing) is a 409', async () => {
    tx.booking.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(switchTo()).rejects.toMatchObject({ statusCode: 409, code: 'BOOKING_CHANGED' });
    expect(recordJobEvent).not.toHaveBeenCalled();
  });

  it('never overwrites an existing original method', async () => {
    row.originalPaymentMethod = 'hubtel'; // e.g. MoMo -> cash earlier
    const result = await switchTo();
    expect(result.originalPaymentMethod).toBe('hubtel');
    expect(result.paymentMethodChangedAt).toBeInstanceOf(Date);
  });
});

describe('cash declaration on a MoMo booking (retry window)', () => {
  beforeEach(() => {
    Object.assign(row, { status: 'garbage_collected', paymentMethod: 'hubtel' });
    db.transaction.findUnique.mockResolvedValue(null);
  });

  it('records hubtel as the original method', async () => {
    const result = await paymentServices.initiateBookingPaymentCash(BOOKING, CUSTOMER);
    expect(result).toMatchObject({
      paymentMethod: 'cash',
      isPaidByCustomer: true,
      originalPaymentMethod: 'hubtel',
    });
    expect(tx.transaction.create).toHaveBeenCalledTimes(1);
  });

  it('does not record a switch for a cash booking', async () => {
    row.paymentMethod = 'cash';
    const result = await paymentServices.initiateBookingPaymentCash(BOOKING, CUSTOMER);
    expect(result.originalPaymentMethod).toBeNull();
    expect(result.paymentMethodChangedAt).toBeNull();
  });
});
