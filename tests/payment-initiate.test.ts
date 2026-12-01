// P0-MONEY-3 (K9): the online charge is the full booking price, no GHS 10 cap.
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    $runCommandRaw: jest.fn(),
    booking: { findUnique: jest.fn() },
    transaction: { create: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
  },
}));

// MA-1y: the provisional MoMo fee setting (display only) is read before the row.
jest.mock('../src/app/modules/payments/payment.fee', () => ({
  ...jest.requireActual('../src/app/modules/payments/payment.fee'),
  momoCustomerFeeBasisPoints: jest.fn().mockResolvedValue(0),
}));

import axios from 'axios';
import prisma from '@app/shared/prisma';
import { paymentServices } from '../src/app/modules/payments/payment.service';

const db = prisma as unknown as {
  booking: { findUnique: jest.Mock };
  transaction: { create: jest.Mock; updateMany: jest.Mock };
};
const post = axios.post as jest.Mock;

const USER = '64b7f0c2a1b2c3d4e5f60741';
const booking = (price: number) => ({
  id: '64b7f0c2a1b2c3d4e5f60742',
  userId: USER,
  riderId: '64b7f0c2a1b2c3d4e5f60740',
  status: 'garbage_collected',
  isPaid: false,
  isPaidByCustomer: false,
  price,
  wasteCategory: 'general',
});

beforeEach(() => {
  jest.clearAllMocks();
  post.mockResolvedValue({ data: { data: { checkoutUrl: 'https://pay.example/x' } } });
  db.transaction.create.mockResolvedValue({ id: 'row1' });
});

describe('initiateBookingPayment amount', () => {
  it('charges and records the full price above GHS 10', async () => {
    db.booking.findUnique.mockResolvedValue(booking(40));
    await paymentServices.initiateBookingPayment(booking(40).id, USER);
    expect(post.mock.calls[0][1].totalAmount).toBe(40);
    expect(db.transaction.create.mock.calls[0][0].data.amount).toBe(40);
  });

  it('accepts a large revised quotation and rounds to the pesewa', async () => {
    db.booking.findUnique.mockResolvedValue(booking(1234.567));
    await paymentServices.initiateBookingPayment(booking(0).id, USER);
    expect(post.mock.calls[0][1].totalAmount).toBe(1234.57);
    expect(db.transaction.create.mock.calls[0][0].data.amount).toBe(1234.57);
  });

  it('refuses a booking with no payable price without calling Hubtel', async () => {
    db.booking.findUnique.mockResolvedValue(booking(0));
    await expect(
      paymentServices.initiateBookingPayment(booking(0).id, USER),
    ).rejects.toThrow(/no payable price/);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('initiateBookingPayment row and reference', () => {
  beforeEach(() => db.booking.findUnique.mockResolvedValue(booking(40)));

  it('writes the pending row before calling Hubtel, with a random reference', async () => {
    await paymentServices.initiateBookingPayment(booking(40).id, USER);
    expect(db.transaction.create.mock.invocationCallOrder[0]).toBeLessThan(
      post.mock.invocationCallOrder[0],
    );
    const ref = post.mock.calls[0][1].clientReference;
    expect(ref).toMatch(/^BK[0-9a-f]{24}$/); // P1-MON-HUB: letters and digits only
    expect(ref).not.toBe(`BK-${booking(40).id}`);
    expect(db.transaction.create.mock.calls[0][0].data.reference).toBe(ref);
  });

  it('marks the row failed when Hubtel rejects the checkout (4xx)', async () => {
    post.mockRejectedValue({ response: { status: 400, data: { title: 'bad' } } });
    await expect(
      paymentServices.initiateBookingPayment(booking(40).id, USER),
    ).rejects.toThrow();
    expect(db.transaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'row1', status: 'pending' },
        data: expect.objectContaining({ status: 'failed' }),
      }),
    );
  });

  it('keeps the row pending on a timeout (a checkout may exist)', async () => {
    post.mockRejectedValue(new Error('timeout'));
    await expect(
      paymentServices.initiateBookingPayment(booking(40).id, USER),
    ).rejects.toThrow();
    expect(db.transaction.updateMany).not.toHaveBeenCalled();
  });
});

describe('P1-PRC-1 pending revised quote', () => {
  it('refuses to charge while a revised quote is undecided, without calling Hubtel', async () => {
    // The booking carries a live revised-quote lock.
    db.booking.findUnique.mockResolvedValue({
      ...booking(40),
      pendingQuoteUntil: new Date(Date.now() + 600_000),
    });
    await expect(
      paymentServices.initiateBookingPayment(booking(40).id, USER),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(post).not.toHaveBeenCalled();
    expect(db.transaction.create).not.toHaveBeenCalled();
  });
});
