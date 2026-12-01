// MA-9a money review: the CD-52 MoMo retry window starts at the later of the
// pickup and the cash -> MoMo switch, in confirmJobPayment and in the sweep.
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
jest.mock('@app/modules/ledger/ledger.service', () => ({ ledgerTransaction: jest.fn() }));
jest.mock('@app/modules/ledger/ledger.postings', () => ({
  moneyPostings: { splitForBooking: jest.fn(), allocateJob: jest.fn() },
}));

import prisma from '@app/shared/prisma';
import { ledgerTransaction } from '@app/modules/ledger/ledger.service';
import {
  confirmJobPayment,
  momoRetryAnchor,
  processMomoRetryExpiry,
} from '@app/modules/bookings/booking.payment';

const db = prisma as any;
const min = (n: number) => new Date(Date.now() - n * 60_000);
const job = (patch: Record<string, unknown> = {}) =>
  ({
    id: '64b7f0c2a1b2c3d4e5f60804',
    userId: '64b7f0c2a1b2c3d4e5f60801',
    riderId: '64b7f0c2a1b2c3d4e5f60802',
    status: 'garbage_collected',
    isPaid: false,
    isPaidByCustomer: false,
    paymentMethod: 'hubtel',
    garbageCollectedAt: min(20),
    paymentMethodChangedAt: null,
    updatedAt: new Date(),
    ...patch,
  }) as any;

beforeEach(() => {
  jest.clearAllMocks();
  db.transaction.findUnique.mockResolvedValue(null);
  (ledgerTransaction as jest.Mock).mockResolvedValue({ status: 'payment_collected' });
});

describe('momoRetryAnchor', () => {
  it('uses the later of pickup and switch', () => {
    const collected = min(20);
    const switched = min(2);
    expect(momoRetryAnchor(job({ garbageCollectedAt: collected }))).toBe(collected);
    expect(momoRetryAnchor(job({ paymentMethodChangedAt: switched }))).toBe(switched);
    // A switch before pickup (customer, at accepted) does not move the window.
    expect(
      momoRetryAnchor(job({ garbageCollectedAt: collected, paymentMethodChangedAt: min(30) })),
    ).toBe(collected);
  });
});

describe('confirmJobPayment retry window', () => {
  it('a late switch gets the full window from the switch: no receivable yet', async () => {
    await expect(
      confirmJobPayment(job({ paymentMethodChangedAt: min(2) }), { type: 'system' }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(ledgerTransaction).not.toHaveBeenCalled();
  });

  it('after the window from the switch, the receivable is posted', async () => {
    await confirmJobPayment(job({ paymentMethodChangedAt: min(11) }), { type: 'system' });
    expect(ledgerTransaction).toHaveBeenCalledTimes(1);
  });

  it('a job with no switch is unchanged (window from pickup)', async () => {
    await confirmJobPayment(job(), { type: 'system' });
    expect(ledgerTransaction).toHaveBeenCalledTimes(1);
    await expect(
      confirmJobPayment(job({ garbageCollectedAt: min(5) }), { type: 'system' }),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('processMomoRetryExpiry query', () => {
  it('skips jobs switched after the cutoff', async () => {
    db.booking.findMany.mockResolvedValue([]);
    await processMomoRetryExpiry();
    const where = db.booking.findMany.mock.calls[0][0].where;
    const cutoff = where.garbageCollectedAt.lte;
    expect(where.OR).toEqual([
      { paymentMethodChangedAt: null },
      { paymentMethodChangedAt: { isSet: false } },
      { paymentMethodChangedAt: { lte: cutoff } },
    ]);
  });
});
