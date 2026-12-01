import { unset } from '../../utils/unset';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { getSetting } from '../settings/settings.service';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import { updateBookingWithEvent } from '../jobEvents/jobEvent.service';
import { describeError } from '../../utils/safeLog';

// MA-5e2: scheduled pickups. The rules are provisional settings
// (`booking.schedule.*`, not client-confirmed). Ghana time (Africa/Accra) is
// UTC all year with no DST, so calendar days and times of day are UTC here.
//
// A scheduled job is held with riderSearchStatus 'scheduled' (no offers, not
// visible to riders, not acceptable) until `scheduledFor - dispatchLeadMinutes`.
// The rider-search cron then flips it to 'active' once (conditional update),
// and the matching window (dispatch.matchingValidityMinutes, then
// EXPIRED_UNASSIGNED and the existing paid-but-unassigned refund) counts from
// that dispatch start, not from creation.

export const SCHEDULE_TIME_ZONE = 'Africa/Accra';
export const SEARCH_SCHEDULED = 'scheduled';

export type ScheduleRules = {
  minLeadMinutes: number;
  maxDaysAhead: number;
  slotMinutes: number;
  windowStart: string; // HH:mm
  windowEnd: string; // HH:mm
  dispatchLeadMinutes: number;
};

export type ScheduleErrorCode =
  | 'SCHEDULE_TIME_REQUIRED'
  | 'SCHEDULE_TOO_SOON'
  | 'SCHEDULE_TOO_FAR'
  | 'SCHEDULE_OUTSIDE_WINDOW'
  | 'SCHEDULE_OFF_SLOT';

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

// E2E-18: the six reads run together (they ran one after another).
export const getScheduleRules = async (): Promise<ScheduleRules> => {
  const [minLead, maxDays, slot, windowStart, windowEnd, dispatchLead] =
    await Promise.all([
      getSetting('booking.schedule.minLeadMinutes'),
      getSetting('booking.schedule.maxDaysAhead'),
      getSetting('booking.schedule.slotMinutes'),
      getSetting('booking.schedule.windowStart'),
      getSetting('booking.schedule.windowEnd'),
      getSetting('booking.schedule.dispatchLeadMinutes'),
    ]);
  return {
    minLeadMinutes: Number(minLead),
    maxDaysAhead: Number(maxDays),
    slotMinutes: Number(slot),
    windowStart: String(windowStart),
    windowEnd: String(windowEnd),
    dispatchLeadMinutes: Number(dispatchLead),
  };
};

const minutesOf = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

const dayIndex = (d: Date) => Math.floor(d.getTime() / DAY);

/** Why `scheduledFor` is not a bookable slot at `now`, or null when it is. */
export const scheduleError = (
  scheduledFor: Date,
  now: Date,
  rules: ScheduleRules,
): ScheduleErrorCode | null => {
  if (scheduledFor.getTime() - now.getTime() < rules.minLeadMinutes * MINUTE) {
    return 'SCHEDULE_TOO_SOON';
  }
  if (dayIndex(scheduledFor) - dayIndex(now) > rules.maxDaysAhead) {
    return 'SCHEDULE_TOO_FAR';
  }
  const start = minutesOf(rules.windowStart);
  const end = minutesOf(rules.windowEnd);
  const msOfDay = scheduledFor.getTime() - dayIndex(scheduledFor) * DAY;
  const minute = Math.floor(msOfDay / MINUTE);
  if (minute < start || minute + rules.slotMinutes > end) {
    return 'SCHEDULE_OUTSIDE_WINDOW';
  }
  if (msOfDay % MINUTE !== 0 || (minute - start) % rules.slotMinutes !== 0) {
    return 'SCHEDULE_OFF_SLOT';
  }
  return null;
};

const ERROR_TEXT: Record<ScheduleErrorCode, (r: ScheduleRules) => string> = {
  SCHEDULE_TIME_REQUIRED: () => 'Choose a pickup time for a scheduled booking',
  SCHEDULE_TOO_SOON: r =>
    `A scheduled pickup must be at least ${r.minLeadMinutes} minutes from now`,
  SCHEDULE_TOO_FAR: r =>
    `A scheduled pickup can be at most ${r.maxDaysAhead} days ahead`,
  SCHEDULE_OUTSIDE_WINDOW: r =>
    `Scheduled pickups run from ${r.windowStart} to ${r.windowEnd} (Ghana time)`,
  SCHEDULE_OFF_SLOT: r =>
    `Choose one of the ${r.slotMinutes}-minute pickup slots`,
};

export const scheduleAppError = (code: ScheduleErrorCode, rules: ScheduleRules) =>
  new AppError(httpStatus.BAD_REQUEST, ERROR_TEXT[code](rules), '', code);

/** Bookable slots, grouped by Ghana calendar day, from today to maxDaysAhead. */
export const availableSlots = (now: Date, rules: ScheduleRules) => {
  const start = minutesOf(rules.windowStart);
  const end = minutesOf(rules.windowEnd);
  const today = dayIndex(now);
  const days: Array<{ date: string; slots: string[] }> = [];
  if (rules.slotMinutes <= 0) return days;
  for (let d = 0; d <= rules.maxDaysAhead; d += 1) {
    const base = (today + d) * DAY;
    const slots: string[] = [];
    for (let m = start; m + rules.slotMinutes <= end; m += rules.slotMinutes) {
      const at = new Date(base + m * MINUTE);
      if (scheduleError(at, now, rules) === null) slots.push(at.toISOString());
    }
    days.push({ date: new Date(base).toISOString().slice(0, 10), slots });
  }
  return days;
};

/** GET /bookings/schedule-options: the rules and the bookable slots. */
export const getScheduleOptions = async (now: Date = new Date()) => {
  const rules = await getScheduleRules();
  return {
    timeZone: SCHEDULE_TIME_ZONE,
    provisional: true,
    ...rules,
    serverTime: now.toISOString(),
    days: availableSlots(now, rules),
  };
};

export type SchedulingPlan = {
  isScheduled: boolean;
  scheduledFor?: Date;
  /** Start the rider search right after creation. */
  dispatchNow: boolean;
  searchFields: {
    riderSearchStatus: string;
    riderSearchStartedAt: Date | null;
    riderSearchExpiresAt: Date | null;
    nextRiderSearchAt: Date;
  };
};

/**
 * Validate the schedule of a new booking and decide its rider-search fields.
 * A re-request of an expired scheduled job (`rerequest`) keeps its original
 * time, so only "still in the future" applies to it.
 */
export const planScheduling = (
  payload: { isScheduled?: boolean; scheduledFor?: string | Date },
  now: Date,
  rules: ScheduleRules,
  matchingValidityMs: number,
  options: { rerequest?: boolean } = {},
): SchedulingPlan => {
  const immediate = (isScheduled: boolean, scheduledFor?: Date): SchedulingPlan => ({
    isScheduled,
    scheduledFor,
    dispatchNow: true,
    searchFields: {
      riderSearchStatus: 'active',
      riderSearchStartedAt: now,
      riderSearchExpiresAt: new Date(now.getTime() + matchingValidityMs),
      nextRiderSearchAt: now,
    },
  });
  if (!payload.isScheduled) return immediate(false);
  if (!payload.scheduledFor) throw scheduleAppError('SCHEDULE_TIME_REQUIRED', rules);

  const scheduledFor = new Date(payload.scheduledFor);
  if (options.rerequest) {
    if (!(scheduledFor > now)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Scheduled time must be in the future');
    }
  } else {
    const code = scheduleError(scheduledFor, now, rules);
    if (code) throw scheduleAppError(code, rules);
  }

  const dispatchAt = new Date(
    scheduledFor.getTime() - rules.dispatchLeadMinutes * MINUTE,
  );
  // Already inside the dispatch lead (short lead setting or a re-request):
  // search now, the matching window counts from now.
  if (dispatchAt <= now) return immediate(true, scheduledFor);
  return {
    isScheduled: true,
    scheduledFor,
    dispatchNow: false,
    searchFields: {
      riderSearchStatus: SEARCH_SCHEDULED,
      riderSearchStartedAt: null,
      riderSearchExpiresAt: null,
      nextRiderSearchAt: dispatchAt,
    },
  };
};

/**
 * MA-5e3: run cron steps in order, each isolated, so one failing step (or one
 * failing job inside it) never stops the steps after it.
 */
export const runIsolatedSteps = async (
  steps: Array<{ name: string; run: () => Promise<unknown> }>,
) => {
  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      console.error(`Rider-search step ${step.name} failed:`, describeError(error));
    }
  }
};

/**
 * Cron step: start the rider search of held scheduled jobs that reached their
 * dispatch time. The flip from 'scheduled' to 'active' is a conditional update,
 * so with several pods or overlapping runs each job starts exactly once.
 * Cancelled jobs never match (status 'pending' is required). A job that
 * already has a refund (open or done, anything but rejected) is not
 * dispatched: it is taken off the due list and left for staff (MA-5e3).
 * One failing job is logged and the others still run.
 * Returns the ids this run started.
 */
export const startDueScheduledSearches = async (
  now: Date,
  matchingValidityMs: number,
) => {
  const due = await prisma.booking.findMany({
    where: {
      status: 'pending',
      AND: [unset('riderId')],
      riderSearchStatus: SEARCH_SCHEDULED,
      nextRiderSearchAt: { lte: now },
    },
    select: { id: true, scheduledFor: true },
    orderBy: { nextRiderSearchAt: 'asc' },
    take: 50,
  });
  if (due.length === 0) return [];
  const refunded = new Set(
    (
      await prisma.refund.findMany({
        where: {
          bookingId: { in: due.map(job => job.id) },
          status: { not: 'rejected' },
        },
        select: { bookingId: true },
      })
    ).map(r => r.bookingId),
  );
  const started: string[] = [];
  for (const job of due) {
    try {
      if (refunded.has(job.id)) {
        await prisma.booking.updateMany({
          where: { id: job.id, status: 'pending', riderSearchStatus: SEARCH_SCHEDULED },
          data: { nextRiderSearchAt: null },
        });
        console.warn(`Scheduled job ${job.id} has a refund; not dispatched.`);
        continue;
      }
      if (await flipToActive(job, now, matchingValidityMs)) started.push(job.id);
    } catch (error) {
      console.error(`Scheduled dispatch start failed for ${job.id}:`, describeError(error));
    }
  }
  return started;
};

const flipToActive = async (
  job: { id: string; scheduledFor: Date | null },
  now: Date,
  matchingValidityMs: number,
) => {
  const count = await updateBookingWithEvent(
    {
      id: job.id,
      status: 'pending',
      AND: [unset('riderId')],
      riderSearchStatus: SEARCH_SCHEDULED,
    },
    {
      riderSearchStatus: 'active',
      riderSearchStartedAt: now,
      riderSearchExpiresAt: new Date(now.getTime() + matchingValidityMs),
      nextRiderSearchAt: now,
      riderSearchLockUntil: null,
    },
    {
      bookingId: job.id,
      type: JOB_EVENT.scheduledDispatchStarted,
      fromStatus: 'pending',
      toStatus: 'pending',
      actor: { type: 'system' },
      data: { scheduledFor: job.scheduledFor?.toISOString() ?? null },
    },
  );
  return count === 1;
};
