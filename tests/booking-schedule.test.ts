// MA-5e2: scheduled pickup windows, held dispatch and the matching window
// counted from dispatch start.
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    booking: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      findFirst: jest.fn(),
    },
    refund: { findMany: jest.fn() },
    user: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));
jest.mock('@app/modules/jobEvents/jobEvent.service', () => ({
  updateBookingWithEvent: jest.fn(),
  recordJobEvent: jest.fn(),
  // The transaction client is the mocked prisma itself.
  transactionWithRetry: jest.fn((fn: (tx: unknown) => unknown) =>
    fn(jest.requireMock('@app/shared/prisma').default),
  ),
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
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: {
    createNotificationForUser: jest.fn().mockResolvedValue(undefined),
    createNotificationForUsers: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('@app/modules/settings/settings.service', () => ({ getSetting: jest.fn() }));
jest.mock('@app/modules/dispatch/lateRiderTimers', () => ({
  scheduleLateRiderTimer: jest.fn(),
}));

import { unset } from '@app/utils/unset';
import prisma from '@app/shared/prisma';
import { updateBookingWithEvent } from '@app/modules/jobEvents/jobEvent.service';
import { onJobExpiredUnassigned } from '@app/modules/dispatch/dispatch.hooks';
import {
  ScheduleRules,
  availableSlots,
  planScheduling,
  runIsolatedSteps,
  scheduleError,
  startDueScheduledSearches,
} from '@app/modules/bookings/booking.schedule';
import {
  cancelHeldScheduledJob,
  cancelPausedJob,
  retryUnfinishedExpiries,
} from '@app/modules/dispatch/dispatch.late.service';

const db = prisma as any;
const update = updateBookingWithEvent as jest.Mock;
const refundHook = onJobExpiredUnassigned as jest.Mock;
const rules: ScheduleRules = {
  minLeadMinutes: 60,
  maxDaysAhead: 7,
  slotMinutes: 60,
  windowStart: '06:00',
  windowEnd: '18:00',
  dispatchLeadMinutes: 30,
};
const VALIDITY = 120 * 60 * 1000;
// 2026-11-21 08:10 Ghana time (UTC).
const now = new Date('2026-11-21T08:10:00.000Z');
const at = (iso: string) => new Date(iso);

describe('scheduleError', () => {
  it('accepts a slot on the grid inside the window and lead time', () => {
    expect(scheduleError(at('2026-11-21T10:00:00.000Z'), now, rules)).toBeNull();
    expect(scheduleError(at('2026-11-28T17:00:00.000Z'), now, rules)).toBeNull();
  });
  it('lead time: under 60 minutes (or in the past) is too soon', () => {
    expect(scheduleError(at('2026-11-21T09:00:00.000Z'), now, rules)).toBe('SCHEDULE_TOO_SOON');
    expect(scheduleError(at('2026-11-21T07:00:00.000Z'), now, rules)).toBe('SCHEDULE_TOO_SOON');
  });
  it('max days ahead counts calendar days', () => {
    expect(scheduleError(at('2026-11-29T06:00:00.000Z'), now, rules)).toBe('SCHEDULE_TOO_FAR');
  });
  it('outside the 06:00-18:00 window (the last slot must end by 18:00)', () => {
    expect(scheduleError(at('2026-11-22T05:00:00.000Z'), now, rules)).toBe('SCHEDULE_OUTSIDE_WINDOW');
    expect(scheduleError(at('2026-11-22T18:00:00.000Z'), now, rules)).toBe('SCHEDULE_OUTSIDE_WINDOW');
  });
  it('off the slot grid', () => {
    expect(scheduleError(at('2026-11-22T10:30:00.000Z'), now, rules)).toBe('SCHEDULE_OFF_SLOT');
    expect(scheduleError(at('2026-11-22T10:00:05.000Z'), now, rules)).toBe('SCHEDULE_OFF_SLOT');
  });
});

describe('availableSlots', () => {
  it('lists today from the lead time, then full days up to maxDaysAhead', () => {
    const days = availableSlots(now, rules);
    expect(days).toHaveLength(8);
    expect(days[0].date).toBe('2026-11-21');
    expect(days[0].slots[0]).toBe('2026-11-21T10:00:00.000Z');
    expect(days[0].slots.at(-1)).toBe('2026-11-21T17:00:00.000Z');
    expect(days[1].slots).toHaveLength(12);
  });
});

describe('planScheduling', () => {
  it('an immediate job dispatches now; the window counts from creation', () => {
    const plan = planScheduling({ isScheduled: false }, now, rules, VALIDITY);
    expect(plan.dispatchNow).toBe(true);
    expect(plan.searchFields.riderSearchStatus).toBe('active');
    expect(plan.searchFields.riderSearchExpiresAt).toEqual(new Date(now.getTime() + VALIDITY));
  });
  it('a scheduled job is held: no dispatch at creation, no expiry yet', () => {
    const plan = planScheduling(
      { isScheduled: true, scheduledFor: '2026-11-22T10:00:00.000Z' },
      now,
      rules,
      VALIDITY,
    );
    expect(plan.dispatchNow).toBe(false);
    expect(plan.searchFields).toEqual({
      riderSearchStatus: 'scheduled',
      riderSearchStartedAt: null,
      riderSearchExpiresAt: null,
      nextRiderSearchAt: at('2026-11-22T09:30:00.000Z'),
    });
  });
  it('rejects with a clear code, and requires a time when scheduled', () => {
    expect(() =>
      planScheduling({ isScheduled: true, scheduledFor: '2026-11-22T10:30:00.000Z' }, now, rules, VALIDITY),
    ).toThrow(expect.objectContaining({ code: 'SCHEDULE_OFF_SLOT', statusCode: 400 }));
    expect(() => planScheduling({ isScheduled: true }, now, rules, VALIDITY)).toThrow(
      expect.objectContaining({ code: 'SCHEDULE_TIME_REQUIRED' }),
    );
  });
  it('a re-request keeps its original time (only future is required)', () => {
    const plan = planScheduling(
      { isScheduled: true, scheduledFor: '2026-11-21T08:25:00.000Z' },
      now,
      rules,
      VALIDITY,
      { rerequest: true },
    );
    expect(plan.dispatchNow).toBe(true);
    expect(plan.isScheduled).toBe(true);
  });
});

describe('startDueScheduledSearches', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.refund.findMany.mockResolvedValue([]);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('one failing job is logged and the other due jobs still start', async () => {
    db.booking.findMany.mockResolvedValue([
      { id: 'a', scheduledFor: null },
      { id: 'b', scheduledFor: null },
    ]);
    update.mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(1);
    expect(await startDueScheduledSearches(now, VALIDITY)).toEqual(['b']);
  });

  it('skips (and takes off the due list) a job that already has a refund', async () => {
    db.booking.findMany.mockResolvedValue([
      { id: 'a', scheduledFor: null },
      { id: 'b', scheduledFor: null },
    ]);
    db.refund.findMany.mockResolvedValue([{ bookingId: 'a' }]);
    update.mockResolvedValue(1);

    expect(await startDueScheduledSearches(now, VALIDITY)).toEqual(['b']);
    expect(db.refund.findMany.mock.calls[0][0].where).toEqual({
      bookingId: { in: ['a', 'b'] },
      status: { not: 'rejected' },
    });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].id).toBe('b');
    expect(db.booking.updateMany).toHaveBeenCalledWith({
      where: { id: 'a', status: 'pending', riderSearchStatus: 'scheduled' },
      data: { nextRiderSearchAt: null },
    });
    // Cancelled jobs never reach the flip: the due query requires 'pending'.
    expect(db.booking.findMany.mock.calls[0][0].where.status).toBe('pending');
  });

  it('starts each due job once and counts the matching window from dispatch start', async () => {
    const dispatchStart = at('2026-11-22T09:30:00.000Z');
    db.booking.findMany.mockResolvedValue([
      { id: 'a', scheduledFor: at('2026-11-22T10:00:00.000Z') },
      { id: 'b', scheduledFor: at('2026-11-22T10:00:00.000Z') },
    ]);
    // 'b' was already started by another pod: the conditional update matches nothing.
    update.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    const started = await startDueScheduledSearches(dispatchStart, VALIDITY);

    expect(started).toEqual(['a']);
    expect(db.booking.findMany.mock.calls[0][0].where).toMatchObject({
      riderSearchStatus: 'scheduled',
      nextRiderSearchAt: { lte: dispatchStart },
    });
    const [where, data, event] = update.mock.calls[0];
    expect(where).toEqual({ id: 'a', status: 'pending', AND: [unset('riderId')], riderSearchStatus: 'scheduled' });
    expect(data.riderSearchStatus).toBe('active');
    expect(data.riderSearchStartedAt).toEqual(dispatchStart);
    expect(data.riderSearchExpiresAt).toEqual(new Date(dispatchStart.getTime() + VALIDITY));
    expect(event.type).toBe('job.scheduled_dispatch_started');
  });
});

describe('MA-5e3: rider-search cron isolation', () => {
  it('a throwing scheduled-dispatch step does not stop the other sweeps', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const ran: string[] = [];
    await runIsolatedSteps([
      { name: 'scheduled-dispatch', run: async () => { throw new Error('boom'); } },
      { name: 'offer-expiry', run: async () => { ran.push('offer-expiry'); } },
      { name: 'late-rider', run: async () => { ran.push('late-rider'); } },
      { name: 'active-search', run: async () => { ran.push('active-search'); } },
      { name: 'expiry-retry', run: async () => { ran.push('expiry-retry'); } },
    ]);
    expect(ran).toEqual(['offer-expiry', 'late-rider', 'active-search', 'expiry-retry']);
  });
});

describe('MA-5e3: expiry retry sweep', () => {
  beforeEach(() => jest.clearAllMocks());

  it('finishes an expiry whose follow-up never ran, and refunds once', async () => {
    db.booking.findMany.mockResolvedValue([{ id: 'x' }]);
    db.booking.findUnique.mockResolvedValue({ jobNumber: 'J-1', isPaid: true });
    // First run claims the marker; afterwards the conditional update matches nothing.
    db.booking.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });

    expect(await retryUnfinishedExpiries()).toEqual(['x']);
    expect(await retryUnfinishedExpiries()).toEqual([]);

    const where = db.booking.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ status: 'pending', riderSearchStatus: 'expired' });
    expect(where.OR).toEqual([
      { expiredUnassignedAt: null },
      { expiredUnassignedAt: { isSet: false } },
    ]);
    expect(db.booking.findMany.mock.calls[0][0].take).toBe(50);
    expect(refundHook).toHaveBeenCalledTimes(1);
    expect(refundHook).toHaveBeenCalledWith('x', 'expired');
  });
});

describe('MA-5e3: cancelling a held (scheduled) paid job', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.booking.findUnique.mockResolvedValue({ userId: 'u1', jobNumber: 'J-2' });
  });

  it('customer cancel refunds once through the unassigned hook; a repeat is a conflict', async () => {
    db.booking.findFirst
      .mockResolvedValueOnce({ pauseHistory: [], riderSearchStatus: 'scheduled' })
      .mockResolvedValue(null);
    db.booking.updateMany.mockResolvedValue({ count: 1 });

    await cancelHeldScheduledJob('j2', 'u1', 'changed plans');
    await expect(cancelHeldScheduledJob('j2', 'u1', 'again')).rejects.toMatchObject({
      statusCode: 409,
    });

    expect(db.booking.findFirst.mock.calls[0][0].where).toMatchObject({
      id: 'j2',
      status: 'pending',
      AND: [unset('riderId')],
      riderSearchStatus: { in: ['scheduled', 'paused_review'] },
      userId: 'u1',
    });
    const write = db.booking.updateMany.mock.calls[0][0];
    expect(write.where).toMatchObject({ riderSearchStatus: 'scheduled', AND: [unset('riderId')] });
    expect(write.data).toMatchObject({ status: 'cancelled', riderSearchStatus: 'cancelled' });
    expect(write.data.pauseHistory).toBeUndefined();
    expect(refundHook).toHaveBeenCalledTimes(1);
    expect(refundHook).toHaveBeenCalledWith('j2', 'customer_cancelled_unassigned');
  });

  it('staff can cancel a held job; the refund hook runs once', async () => {
    db.booking.findFirst.mockResolvedValueOnce({ pauseHistory: [], riderSearchStatus: 'scheduled' });
    db.booking.updateMany.mockResolvedValueOnce({ count: 1 });

    await cancelPausedJob('j3', 's1', 'customer asked by phone');
    expect(db.booking.findFirst.mock.calls[0][0].where.riderSearchStatus).toEqual({
      in: ['paused_review', 'scheduled'],
    });
    expect(refundHook).toHaveBeenCalledTimes(1);
    expect(refundHook).toHaveBeenCalledWith('j3', 'staff_cancelled_unassigned');
  });

  it('no refund hook when the conditional cancel matches nothing', async () => {
    db.booking.findFirst.mockResolvedValueOnce({ pauseHistory: [], riderSearchStatus: 'scheduled' });
    db.booking.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(cancelPausedJob('j4', 's1', 'x')).rejects.toMatchObject({ statusCode: 409 });
    expect(refundHook).not.toHaveBeenCalled();
  });
});
