// MA-2w: rider-bookings status keys, per-job money on the rider booking view,
// and the activity-report pesewas split (cash vs MoMo) from posted allocations.
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    booking: { findMany: jest.fn(), findUnique: jest.fn(), count: jest.fn() },
    rating: { aggregate: jest.fn(), count: jest.fn() },
    notification: { findMany: jest.fn() },
    transaction: { findMany: jest.fn() },
    paymentAllocation: { findUnique: jest.fn(), findMany: jest.fn() },
    jobEvent: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));

import prisma from '@app/shared/prisma';
import { bookingServices } from '@app/modules/bookings/booking.service';
import { riderBookingsStatusWhere } from '@app/modules/bookings/booking.publicRider';
import { STATUS_MAP } from '@app/modules/bookings/booking.constants';
import { riderServices } from '@app/modules/riders/rider.service';
import { bookingValidations } from '@app/modules/bookings/booking.validation';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const CUSTOMER = '64b7f0c2a1b2c3d4e5f60901';
const RIDER = '64b7f0c2a1b2c3d4e5f60902';
const OTHER_RIDER = '64b7f0c2a1b2c3d4e5f60903';
const BOOKING = '64b7f0c2a1b2c3d4e5f60904';

const alloc = (over: Record<string, unknown> = {}) => ({
  riderId: RIDER,
  method: 'momo',
  status: 'allocated',
  grossPesewas: 4000,
  taxPesewas: 0,
  commissionPesewas: 1000,
  riderSharePesewas: 3000,
  commissionOutstandingPesewas: 0,
  heldPesewas: 0,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.booking.count.mockResolvedValue(0);
  db.booking.findMany.mockResolvedValue([]);
  db.rating.aggregate.mockResolvedValue({ _avg: { rating: null }, _count: { rating: 0 } });
  db.rating.count.mockResolvedValue(0);
  db.notification.findMany.mockResolvedValue([]);
  db.transaction.findMany.mockResolvedValue([]);
  db.paymentAllocation.findMany.mockResolvedValue([]);
  db.paymentAllocation.findUnique.mockResolvedValue(null);
});

describe('GET /bookings/rider-bookings status keys', () => {
  it('open = every non-final status', () => {
    const w = riderBookingsStatusWhere('open', STATUS_MAP) as any;
    expect(w.status.in).toContain('accepted');
    expect(w.status.in).toContain('heading_to_station');
    expect(w.status.in).not.toContain('completed');
    expect(w.status.in).not.toContain('cancelled');
  });

  it('scheduled = isScheduled, pending/accepted, time still ahead', () => {
    const now = new Date('2026-11-18T10:00:00Z');
    expect(riderBookingsStatusWhere('scheduled', STATUS_MAP, now)).toEqual({
      isScheduled: true,
      status: { in: ['pending', 'accepted'] },
      scheduledFor: { gt: now },
    });
  });

  it('old keys keep working', () => {
    expect(riderBookingsStatusWhere('history', STATUS_MAP)).toEqual({
      status: { in: ['completed', 'cancelled'] },
    });
    expect(riderBookingsStatusWhere('accepted', STATUS_MAP)).toEqual({ status: 'accepted' });
  });

  it('service scopes to the rider and returns bookings + meta', async () => {
    db.booking.findMany.mockResolvedValueOnce([
      {
        id: BOOKING,
        status: 'completed',
        user: { id: CUSTOMER, name: 'Ama', email: 'a@x.test', phoneNumber: '+233201' },
        rider: null,
      },
    ]);
    const res = await bookingServices.getRiderBookings(RIDER, {
      status: 'open',
      page: 1,
      limit: 10,
    });
    const where = db.booking.findMany.mock.calls[0][0].where;
    expect(where.riderId).toBe(RIDER);
    expect(where.status.in).toContain('garbage_collected');
    expect(res.bookings[0].user).not.toHaveProperty('email');
    expect(res.bookings[0].user).not.toHaveProperty('phoneNumber');
    expect(res.meta).toMatchObject({ page: 1, limit: 10, total: 0 });
  });

  it('validation accepts open and scheduled', () => {
    for (const status of ['open', 'scheduled']) {
      expect(
        bookingValidations.getBookingsQueryZodSchema.safeParse({ query: { status } }).success,
      ).toBe(true);
    }
  });
});

describe('GET /bookings/:id money for the assigned rider', () => {
  const row = (status = 'completed', paymentMethod = 'hubtel') => ({
    id: BOOKING,
    userId: CUSTOMER,
    riderId: RIDER,
    status,
    paymentMethod,
    user: { id: CUSTOMER, name: 'Ama', email: 'a@x.test', phoneNumber: '+233201' },
    rider: { id: RIDER, name: 'Kofi' },
  });

  it('MoMo job: commission and rider payable as posted', async () => {
    db.booking.findUnique.mockResolvedValue(row());
    db.paymentAllocation.findUnique.mockResolvedValue(alloc());
    const r: any = await bookingServices.getBookingById(BOOKING, RIDER);
    expect(r).toMatchObject({
      commissionPesewas: 1000,
      riderPayablePesewas: 3000,
      cashCollectedPesewas: 0,
    });
  });

  it('cash job: nothing payable, cash kept and commission shown', async () => {
    db.booking.findUnique.mockResolvedValue(row('completed', 'cash'));
    db.paymentAllocation.findUnique.mockResolvedValue(
      alloc({ method: 'cash', commissionOutstandingPesewas: 1000 }),
    );
    const r: any = await bookingServices.getBookingById(BOOKING, RIDER);
    expect(r).toMatchObject({
      commissionPesewas: 1000,
      riderPayablePesewas: 0,
      cashCollectedPesewas: 4000,
    });
  });

  it('null when not posted, reversed, or allocated to another rider', async () => {
    db.booking.findUnique.mockResolvedValue(row('accepted'));
    for (const a of [null, alloc({ status: 'reversed' }), alloc({ riderId: OTHER_RIDER })]) {
      db.paymentAllocation.findUnique.mockResolvedValueOnce(a);
      const r: any = await bookingServices.getBookingById(BOOKING, RIDER);
      expect(r.commissionPesewas).toBeNull();
      expect(r.riderPayablePesewas).toBeNull();
      expect(r.cashCollectedPesewas).toBeNull();
    }
  });

  it('the customer view carries no rider money fields', async () => {
    db.booking.findUnique.mockResolvedValue(row());
    const r: any = await bookingServices.getBookingById(BOOKING, CUSTOMER);
    expect(r).not.toHaveProperty('riderPayablePesewas');
    expect(db.paymentAllocation.findUnique).not.toHaveBeenCalled();
  });
});

describe('GET /riders/activity-report pesewas split', () => {
  it('splits a MoMo job and a cash job; cash is never rider payable', async () => {
    db.paymentAllocation.findMany.mockResolvedValue([
      alloc({ heldPesewas: 500 }),
      alloc({ method: 'cash', commissionOutstandingPesewas: 400 }),
      alloc({ method: 'receivable', grossPesewas: 8000, commissionPesewas: 2000, riderSharePesewas: 6000 }),
    ]);
    db.transaction.findMany.mockResolvedValue([
      { amount: 40, riderEarnings: null },
      { amount: 40, riderEarnings: 30 },
    ]);
    const r: any = await riderServices.getActivityReport(RIDER, 'weekly');
    expect(r).toMatchObject({
      currency: 'GHS',
      riderPayablePesewas: 9000,
      cashCollectedPesewas: 4000,
      commissionOwedPesewas: 1000,
      commissionOutstandingPesewas: 400,
      heldPesewas: 500,
      cashJobs: 1,
      momoJobs: 1,
      receivableJobs: 1,
      totalEarnings: 70,
    });
    const where = db.paymentAllocation.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ riderId: RIDER, status: 'allocated' });
    expect(where.method.in).not.toContain('legacy');
    for (const k of ['riderPayablePesewas', 'cashCollectedPesewas', 'commissionOwedPesewas']) {
      expect(Number.isInteger(r[k])).toBe(true);
    }
  });

  it('zeros when nothing was posted', async () => {
    const r: any = await riderServices.getActivityReport(RIDER, 'today');
    expect(r).toMatchObject({
      riderPayablePesewas: 0,
      cashCollectedPesewas: 0,
      commissionOwedPesewas: 0,
    });
  });
});
