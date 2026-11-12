// P0-SEC-3 (K8): PATCH /bookings/:id/decline ownership, status and paid checks.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn() },
    booking: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(async () => ({ eventSeq: 1, jobNumber: null })),
    },
    jobEvent: { create: jest.fn(async ({ data }: any) => data), findMany: jest.fn(async () => []) },
    jobOffer: { findFirst: jest.fn(), updateMany: jest.fn(), findMany: jest.fn(async () => []) },
    systemSetting: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn(),
  },
}));

import prisma from '@app/shared/prisma';
import app from '../src/app';
import { settingsServices } from '../src/app/modules/settings/settings.service';
import { moneyPostings } from '../src/app/modules/ledger/ledger.postings';

// Cancellation policy settings and the reservation release (ledger) are
// covered elsewhere; here they are stubbed so the route logic is isolated.
const CANCEL_SETTINGS: Record<string, unknown> = {
  'cancellation.feeEnabled': false,
  'cancellation.feeAfterArrivalPesewas': 500,
  'cancellation.travelGraceMinutes': 5,
  'cancellation.repeatLateThreshold': 3,
  'cancellation.repeatLateWindowDays': 30,
};
const releaseReservations = jest.spyOn(moneyPostings, 'releaseReservations');

const OWNER = '64b7f0c2a1b2c3d4e5f60701';
const OTHER = '64b7f0c2a1b2c3d4e5f60702';
const RIDER = '64b7f0c2a1b2c3d4e5f60703';
const BOOKING = '64b7f0c2a1b2c3d4e5f60710';
const PATH = `/api/v1/bookings/${BOOKING}/decline`;

const findBooking = prisma.booking.findUnique as unknown as jest.Mock;
const jobEventCreate = (prisma as any).jobEvent.create as jest.Mock;
beforeEach(() => {
  jest.spyOn(settingsServices, 'resolveSetting').mockImplementation((async (key: string) => ({
    value: CANCEL_SETTINGS[key], version: 1,
  })) as any);
  releaseReservations.mockResolvedValue(undefined as never);
  (prisma as any).$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
  jobEventCreate.mockClear();
});
const updateMany = prisma.booking.updateMany as unknown as jest.Mock;

function as(userId: string, role: string) {
  (prisma.user.findFirst as unknown as jest.Mock).mockResolvedValue({
    id: userId,
    role,
    status: 'active',
    isDeleted: false,
    verification: { status: true },
  });
  return `Bearer ${jwt.sign({ userId, role }, process.env.JWT_ACCESS_SECRET!)}`;
}

function booking(over: Record<string, unknown> = {}) {
  return {
    id: BOOKING,
    userId: OWNER,
    riderId: null,
    status: 'pending',
    isPaid: false,
    isPaidByCustomer: false,
    ...over,
  };
}

describe('PATCH /bookings/:id/decline', () => {
  it('lets the owner cancel an unpaid pending booking', async () => {
    findBooking.mockResolvedValue(booking());
    updateMany.mockResolvedValue({ count: 1 });
    const res = await request(app).patch(PATH).set('Authorization', as(OWNER, 'user'));
    expect(res.status).toBe(200);
    expect(updateMany.mock.calls[0][0].where).toMatchObject({
      userId: OWNER,
      isPaid: false,
      isPaidByCustomer: false,
    });
    // P1-FND-2: the cancel and its job_event are written together.
    expect(jobEventCreate).toHaveBeenCalledTimes(1);
    expect(jobEventCreate.mock.calls[0][0].data).toMatchObject({
      bookingId: BOOKING,
      type: 'job.cancelled',
      fromStatus: 'pending',
      toStatus: 'cancelled',
      actorType: 'customer',
      actorId: OWNER,
      seq: 1,
    });
    expect(res.headers['x-correlation-id']).toBe(jobEventCreate.mock.calls[0][0].data.correlationId);
  });

  it("returns 404 for another customer's booking and changes nothing", async () => {
    findBooking.mockResolvedValue(booking());
    const res = await request(app).patch(PATH).set('Authorization', as(OTHER, 'user'));
    expect(res.status).toBe(404);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([{ isPaid: true }, { isPaidByCustomer: true }])(
    'refuses to cancel a paid booking (%j)',
    async paid => {
      findBooking.mockResolvedValue(booking({ status: 'accepted', ...paid }));
      const res = await request(app).patch(PATH).set('Authorization', as(OWNER, 'user'));
      expect(res.status).toBe(409);
      expect(updateMany).not.toHaveBeenCalled();
    },
  );

  it('refuses to cancel after collection', async () => {
    findBooking.mockResolvedValue(booking({ status: 'garbage_collected', riderId: RIDER }));
    const res = await request(app).patch(PATH).set('Authorization', as(OWNER, 'user'));
    expect(res.status).toBe(409);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('returns 409 when the booking was paid between read and write', async () => {
    findBooking.mockResolvedValue(booking());
    updateMany.mockResolvedValue({ count: 0 });
    const res = await request(app).patch(PATH).set('Authorization', as(OWNER, 'user'));
    expect(res.status).toBe(409);
    expect(jobEventCreate).not.toHaveBeenCalled();
  });

  // P1-DSP-2: a decline ends the rider's live offer only.
  it('a rider decline ends only the offer, never the booking', async () => {
    findBooking.mockResolvedValue(booking());
    const db = prisma as any;
    db.jobOffer.findFirst.mockResolvedValueOnce({ id: 'offer-1' });
    db.jobOffer.updateMany.mockResolvedValueOnce({ count: 1 });
    updateMany.mockResolvedValue({ count: 0 }); // dispatch lock: nothing to do
    const res = await request(app).patch(PATH).set('Authorization', as(RIDER, 'rider'));
    expect(res.status).toBe(200);
    expect(db.jobOffer.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 'offer-1', status: 'pending' },
      data: { status: 'declined' },
    });
    expect(updateMany.mock.calls.every((c: any[]) => c[0].data?.status !== 'cancelled')).toBe(true);
    expect(jobEventCreate.mock.calls[0][0].data).toMatchObject({
      type: 'job.offer_declined',
      actorType: 'rider',
      actorId: RIDER,
      data: { offerId: 'offer-1' },
    });
  });

  it('a rider without a live offer gets 409', async () => {
    findBooking.mockResolvedValue(booking());
    (prisma as any).jobOffer.findFirst.mockResolvedValueOnce(null);
    const res = await request(app).patch(PATH).set('Authorization', as(RIDER, 'rider'));
    expect(res.status).toBe(409);
    expect(jobEventCreate).not.toHaveBeenCalled();
  });

  it('an assigned rider can cancel before arrival: released, job reopened with the same Job ID', async () => {
    findBooking.mockResolvedValue(
      booking({ status: 'accepted', riderId: RIDER, riderSearchExpiresAt: new Date(Date.now() + 3_600_000) }),
    );
    updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
    (prisma as any).jobOffer.updateMany.mockResolvedValueOnce({ count: 1 });
    const res = await request(app)
      .patch(PATH)
      .set('Authorization', as(RIDER, 'rider'))
      .send({ reason: 'Tricycle broke down' });
    expect(res.status).toBe(200);
    expect(updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: BOOKING, status: 'accepted', riderId: RIDER },
      data: { riderId: null, status: 'pending', riderSearchStatus: 'active' },
    });
    expect(jobEventCreate.mock.calls[0][0].data).toMatchObject({
      type: 'job.rider_released',
      fromStatus: 'accepted',
      toStatus: 'pending',
      actorType: 'rider',
      reason: 'Tricycle broke down',
    });
  });

  it('an assigned rider cannot drop the job after arrival', async () => {
    findBooking.mockResolvedValue(booking({ status: 'arrived_pickup', riderId: RIDER }));
    const res = await request(app).patch(PATH).set('Authorization', as(RIDER, 'rider'));
    expect(res.status).toBe(409);
    expect(updateMany).not.toHaveBeenCalled();
  });
});
