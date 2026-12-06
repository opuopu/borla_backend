// MA-6c0: customer C40 "new rider took over" / C41 "pickup delayed".
// Release reason codes on booking:rider-released, the reassignment summary
// used by booking:accepted and the customer job views, and the customer
// cancel of a paid job paused for review (unassigned path, refund once).
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    booking: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    jobOffer: { findMany: jest.fn(), updateMany: jest.fn() },
    jobEvent: { findMany: jest.fn() },
    user: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));
jest.mock('@app/modules/jobEvents/jobEvent.service', () => ({
  updateBookingWithEvent: jest.fn(),
  recordJobEvent: jest.fn(),
  transactionWithRetry: jest.fn((fn: (tx: unknown) => unknown) =>
    fn(jest.requireMock('@app/shared/prisma').default),
  ),
}));
jest.mock('@app/modules/ledger/ledger.postings', () => ({
  moneyPostings: { releaseReservations: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('@app/modules/dispatch/dispatch.hooks', () => ({
  onJobExpiredUnassigned: jest.fn().mockResolvedValue(undefined),
  runHook: async (_name: string, fn: () => Promise<void>) => fn(),
}));
jest.mock('@app/utils/socket', () => ({
  emitToUser: jest.fn(),
  emitToRooms: jest.fn(),
  REALTIME_MONITOR_ADMINS_ROOM: 'admins',
}));
jest.mock('@app/utils/push', () => ({
  sendPushToUser: jest.fn(),
  sendPushToUsers: jest.fn(),
}));
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: {
    createNotificationForUser: jest.fn().mockResolvedValue(undefined),
    createNotificationForUsers: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('@app/modules/settings/settings.service', () => ({
  getSetting: jest.fn().mockResolvedValue(3),
}));
jest.mock('@app/modules/dispatch/lateRiderTimers', () => ({
  scheduleLateRiderTimer: jest.fn(),
}));
jest.mock('@app/modules/dispatch/offerTimers', () => ({
  scheduleOfferTimeout: jest.fn(),
}));

import { unset } from '@app/utils/unset';
import prisma from '@app/shared/prisma';
import { recordJobEvent } from '@app/modules/jobEvents/jobEvent.service';
import { onJobExpiredUnassigned } from '@app/modules/dispatch/dispatch.hooks';
import { emitToUser } from '@app/utils/socket';
import { releaseRider } from '@app/modules/dispatch/dispatch.offers.service';
import { cancelHeldScheduledJob } from '@app/modules/dispatch/dispatch.late.service';
import {
  getReassignmentInfo,
  reassignmentOf,
  releaseReasonFor,
} from '@app/modules/dispatch/dispatch.releaseReason';

const db = prisma as any;
const emit = emitToUser as jest.Mock;
const event = recordJobEvent as jest.Mock;
const refundHook = onJobExpiredUnassigned as jest.Mock;

const assigned = {
  id: 'b1',
  userId: 'cust1',
  jobNumber: 'BB-0001',
  riderId: 'r1',
  status: 'accepted',
  riderSearchExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
  reassignmentReviewedAt: null,
};

const releasedPayload = () =>
  emit.mock.calls.find(c => c[0] === 'cust1' && c[1] === 'booking:rider-released')?.[2];
const releaseEventData = () =>
  event.mock.calls.find(c => c[1].type === 'job.rider_released')?.[1].data;

describe('MA-6c0: booking:rider-released reason codes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.booking.findUnique.mockResolvedValue(assigned);
    db.booking.updateMany.mockResolvedValue({ count: 1 });
    db.jobOffer.updateMany.mockResolvedValue({ count: 1 });
    db.jobOffer.findMany.mockResolvedValue([]);
  });

  it('rider cancel: rider_cancelled, not paused, job number, no rider identity', async () => {
    await releaseRider({ bookingId: 'b1', riderId: 'r1', actor: { type: 'rider', id: 'r1' }, reason: 'flat tyre' });
    const payload = releasedPayload();
    expect(payload).toMatchObject({
      bookingId: 'b1',
      jobNumber: 'BB-0001',
      reason: 'rider_cancelled',
      paused: false,
      searching: true,
    });
    expect(typeof payload.message).toBe('string');
    expect(JSON.stringify(payload)).not.toContain('r1');
    expect(releaseEventData()).toMatchObject({ releaseReason: 'rider_cancelled' });
  });

  it('staff release: staff_released', async () => {
    await releaseRider({ bookingId: 'b1', actor: { type: 'staff', id: 's1' }, reason: 'ops' });
    expect(releasedPayload()).toMatchObject({ reason: 'staff_released', paused: false });
    expect(releaseEventData()).toMatchObject({ releaseReason: 'staff_released' });
  });

  it('late removal: late; third different dropper pauses (paused true, searching false)', async () => {
    db.jobOffer.findMany.mockResolvedValue([{ riderId: 'rA' }, { riderId: 'rB' }]);
    const result = await releaseRider({
      bookingId: 'b1',
      riderId: 'r1',
      actor: { type: 'system' },
      reason: 'LATE_RIDER: no arrival within the allowed time after the ETA',
      releaseCode: 'late',
    });
    expect(result.paused).toBe(true);
    expect(releasedPayload()).toMatchObject({ reason: 'late', paused: true, searching: false });
    expect(releaseEventData()).toMatchObject({ releaseReason: 'late' });
  });
});

describe('MA-6c0: reassignment summary (booking:accepted, GET /bookings/:id, my bookings)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('no release: not reassigned, null reason; no query for an empty list', async () => {
    db.jobEvent.findMany.mockResolvedValue([]);
    expect(reassignmentOf(await getReassignmentInfo(['b1']), 'b1')).toEqual({
      reassigned: false,
      lastReason: null,
    });
    db.jobEvent.findMany.mockClear();
    await getReassignmentInfo([]);
    expect(db.jobEvent.findMany).not.toHaveBeenCalled();
  });

  it('latest release wins per booking; stored code, else derived from older events', async () => {
    db.jobEvent.findMany.mockResolvedValue([
      // newest first (seq desc)
      { bookingId: 'b1', actorType: 'system', reason: 'LATE_RIDER: x', data: { releaseReason: 'late' } },
      { bookingId: 'b1', actorType: 'rider', reason: 'x', data: { releaseReason: 'rider_cancelled' } },
      { bookingId: 'b2', actorType: 'staff', reason: 'ops', data: { riderId: 'r9' } },
      { bookingId: 'b3', actorType: 'system', reason: 'LATE_RIDER: old', data: null },
    ]);
    const map = await getReassignmentInfo(['b1', 'b2', 'b3', 'b4']);
    expect(db.jobEvent.findMany.mock.calls[0][0]).toMatchObject({
      where: { bookingId: { in: ['b1', 'b2', 'b3', 'b4'] }, type: 'job.rider_released' },
      orderBy: { seq: 'desc' },
    });
    expect(reassignmentOf(map, 'b1')).toEqual({ reassigned: true, lastReason: 'late' });
    expect(reassignmentOf(map, 'b2')).toEqual({ reassigned: true, lastReason: 'staff_released' });
    expect(reassignmentOf(map, 'b3')).toEqual({ reassigned: true, lastReason: 'late' });
    expect(reassignmentOf(map, 'b4')).toEqual({ reassigned: false, lastReason: null });
    // The summary never carries the previous rider.
    expect(JSON.stringify([...map.values()])).not.toContain('r9');
  });

  it('releaseReasonFor maps actors', () => {
    expect(releaseReasonFor('rider')).toBe('rider_cancelled');
    expect(releaseReasonFor('staff')).toBe('staff_released');
    expect(releaseReasonFor('system', 'LATE_RIDER: x')).toBe('late');
    expect(releaseReasonFor('system', 'other')).toBeNull();
  });
});

describe('MA-6c0: customer cancels a paid job paused for review', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.booking.findUnique.mockResolvedValue({ userId: 'cust1', jobNumber: 'BB-0001' });
  });

  it('cancels once through the unassigned path, closes the pause entry, refund hook once; repeat is a conflict', async () => {
    db.booking.findFirst
      .mockResolvedValueOnce({
        pauseHistory: [{ pausedAt: '2026-11-21T08:00:00.000Z', reason: '3 riders', droppedRiderIds: [] }],
        riderSearchStatus: 'paused_review',
      })
      .mockResolvedValue(null);
    db.booking.updateMany.mockResolvedValue({ count: 1 });

    await cancelHeldScheduledJob('b1', 'cust1', 'waited too long');
    await expect(cancelHeldScheduledJob('b1', 'cust1', 'again')).rejects.toMatchObject({
      statusCode: 409,
    });

    expect(db.booking.findFirst.mock.calls[0][0].where).toMatchObject({
      id: 'b1',
      status: 'pending',
      AND: [unset('riderId')],
      userId: 'cust1',
      riderSearchStatus: { in: ['scheduled', 'paused_review'] },
    });
    const write = db.booking.updateMany.mock.calls[0][0];
    expect(write.where).toMatchObject({ riderSearchStatus: 'paused_review', AND: [unset('riderId')] });
    expect(write.data).toMatchObject({ status: 'cancelled', riderSearchStatus: 'cancelled' });
    expect(write.data.pauseHistory.set[0]).toMatchObject({ cancelledById: 'cust1' });
    expect(write.data.cancellationFee).toBeUndefined();
    expect(refundHook).toHaveBeenCalledTimes(1);
    expect(refundHook).toHaveBeenCalledWith('b1', 'customer_cancelled_unassigned');
  });

  it('lost race (conditional update matches nothing): no refund hook', async () => {
    db.booking.findFirst.mockResolvedValueOnce({ pauseHistory: [], riderSearchStatus: 'paused_review' });
    db.booking.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(cancelHeldScheduledJob('b1', 'cust1', 'x')).rejects.toMatchObject({ statusCode: 409 });
    expect(refundHook).not.toHaveBeenCalled();
  });
});
