// MA-2y part 2: the MoMo retry-window sweep tells the rider and the customer
// once the receivable is posted (emission only; ledger logic is unchanged).
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    booking: { findMany: jest.fn() },
    transaction: { findUnique: jest.fn(), findFirst: jest.fn() },
  },
}));
jest.mock('@app/utils/socket', () => ({ emitToUser: jest.fn() }));
jest.mock('@app/modules/jobEvents/jobEvent.service', () => ({
  recordJobEvent: jest.fn(),
  recordNumberedJobEvents: jest.fn(),
}));
jest.mock('@app/modules/pricing/pricing.service', () => ({
  hasPendingQuote: jest.fn().mockResolvedValue(false),
}));
jest.mock('@app/modules/settings/settings.service', () => ({
  getSetting: jest.fn(),
  settingsServices: { resolveSetting: jest.fn().mockResolvedValue({ value: 10 }) },
}));
jest.mock('@app/modules/ledger/ledger.service', () => ({
  ledgerTransaction: jest.fn(),
}));
jest.mock('@app/modules/ledger/ledger.postings', () => ({
  moneyPostings: { splitForBooking: jest.fn(), allocateJob: jest.fn() },
}));

import prisma from '@app/shared/prisma';
import { emitToUser } from '@app/utils/socket';
import { ledgerTransaction } from '@app/modules/ledger/ledger.service';
import { moneyPostings } from '@app/modules/ledger/ledger.postings';
import { processMomoRetryExpiry } from '@app/modules/bookings/booking.payment';

const db = prisma as any;
const CUSTOMER = '64b7f0c2a1b2c3d4e5f60801';
const RIDER = '64b7f0c2a1b2c3d4e5f60802';
const BOOKING = '64b7f0c2a1b2c3d4e5f60804';
const due = {
  id: BOOKING, userId: CUSTOMER, riderId: RIDER, status: 'garbage_collected',
  isPaid: false, isPaidByCustomer: false, paymentMethod: 'hubtel',
  garbageCollectedAt: new Date(Date.now() - 20 * 60_000), updatedAt: new Date(),
};

beforeEach(() => {
  jest.clearAllMocks();
  db.transaction.findUnique.mockResolvedValue(null);
  (moneyPostings.splitForBooking as jest.Mock).mockResolvedValue({});
  (moneyPostings.allocateJob as jest.Mock).mockResolvedValue({
    allocation: { grossPesewas: 4000, commissionPesewas: 1000, riderSharePesewas: 3000, commissionBps: 2500 },
  });
});

describe('processMomoRetryExpiry', () => {
  it('emits payment:retry-window-ended to the customer and the rider after the receivable commits', async () => {
    db.booking.findMany.mockResolvedValue([due]);
    const order: string[] = [];
    (ledgerTransaction as jest.Mock).mockImplementation(async fn => {
      const tx = {
        booking: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findUniqueOrThrow: jest
            .fn()
            .mockResolvedValue({ ...due, status: 'payment_collected', paymentReceivable: true }),
        },
        transaction: { updateMany: jest.fn() },
      };
      const out = await fn(tx);
      order.push('commit');
      return out;
    });
    (emitToUser as jest.Mock).mockImplementation((_to, event) => order.push(event));

    await expect(processMomoRetryExpiry()).resolves.toEqual({ processed: 1 });

    const calls = (emitToUser as jest.Mock).mock.calls.filter(
      c => c[1] === 'payment:retry-window-ended',
    );
    expect(calls).toEqual(
      expect.arrayContaining([
        [CUSTOMER, 'payment:retry-window-ended', { bookingId: BOOKING, outcome: 'receivable' }],
        [RIDER, 'payment:retry-window-ended', { bookingId: BOOKING, outcome: 'receivable' }],
      ]),
    );
    expect(calls).toHaveLength(2);
    expect(order.indexOf('commit')).toBeLessThan(order.indexOf('payment:retry-window-ended'));
  });

  it('emits nothing when the receivable is not posted', async () => {
    db.booking.findMany.mockResolvedValue([due]);
    (ledgerTransaction as jest.Mock).mockRejectedValue(new Error('boom'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(processMomoRetryExpiry()).resolves.toEqual({ processed: 0 });
    expect(emitToUser).not.toHaveBeenCalled();
  });
});
