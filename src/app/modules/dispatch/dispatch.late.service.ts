import { unset } from '../../utils/unset';
import httpStatus from 'http-status';
import prisma from '../../shared/prisma';
import AppError from '../../error/AppError';
import { getSetting } from '../settings/settings.service';
import { emitToRooms, emitToUser, REALTIME_MONITOR_ADMINS_ROOM } from '../../utils/socket';
import { notificationService } from '../notifications/notification.service';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import {
  recordJobEvent,
  transactionWithRetry,
} from '../jobEvents/jobEvent.service';
import { ADMIN_ROLES } from '../users/user.constants';
import type { Role } from '../../../generated/prisma';
import { onJobExpiredUnassigned, runHook } from './dispatch.hooks';
import { scheduleLateRiderTimer } from './lateRiderTimers';
import { SEARCH_SCHEDULED } from '../bookings/booking.schedule';

// P1-DSP-3: late rider (CD-38), EXPIRED_UNASSIGNED (CD-12) and the pause
// after repeated drops (CD-57). See jobs-and-dispatch.md "Round 2 rules".
//
// EXPIRED_UNASSIGNED maps to riderSearchStatus 'expired' (booking stays
// `pending`, no new enum value, so the Flutter app and the dashboard keep
// working); `expiredUnassignedAt` and the job event mark it. A re-request
// creates a NEW job linked by previousJobId. The pause after repeated drops
// is riderSearchStatus 'paused_review': every dispatch query already
// requires 'active', so nothing re-offers the job until staff resume it.

export const SEARCH_PAUSED = 'paused_review';
/** Claim held while a re-request creates the new job (never matched by sweeps). */
export const SEARCH_REREQUESTING = 'rerequesting';

/** A timer may fire this much early (clock skew between pods). */
const TIMER_SLACK_MS = 1_500;
const MIN = 60_000;

const adminIds = async () =>
  (
    await prisma.user.findMany({
      where: { role: { in: ADMIN_ROLES as Role[] }, isDeleted: false },
      select: { id: true },
      take: 50,
    })
  ).map(u => u.id);

/** Realtime + stored notification to Operations (admin map room and admins). */
const alertOperations = async (
  event: string,
  title: string,
  message: string,
  data: Record<string, unknown>,
) => {
  emitToRooms([REALTIME_MONITOR_ADMINS_ROOM], event, {
    ...data,
    message,
    timestamp: new Date().toISOString(),
  });
  const ids = await adminIds();
  if (ids.length === 0) return;
  await notificationService
    .createNotificationForUsers(ids, {
      type: 'dispatch_alert',
      title,
      message,
      data,
    })
    .catch(error =>
      console.error('Operations alert failed:', (error as Error)?.name),
    );
};

const notifyUser = (
  userId: string,
  type: string,
  title: string,
  message: string,
  data: Record<string, unknown>,
) =>
  notificationService
    .createNotificationForUser({ userId, type, title, message, data })
    .catch(error =>
      console.error('Notification failed:', (error as Error)?.name),
    );

// ---- late rider ----------------------------------------------------------

const lateOffsets = async (zoneId?: string | null) => {
  const [warn, reassign] = await Promise.all([
    getSetting('dispatch.lateWarnAfterMinutes', zoneId ?? undefined),
    getSetting('dispatch.lateReassignAfterMinutes', zoneId ?? undefined),
  ]);
  return { warnMs: Number(warn) * MIN, reassignMs: Number(reassign) * MIN };
};

const scheduleFor = async (
  bookingId: string,
  etaAt: Date,
  zoneId?: string | null,
  now = new Date(),
) => {
  const { warnMs, reassignMs } = await lateOffsets(zoneId);
  const plan: ['eta' | 'warn' | 'reassign', number][] = [
    ['eta', 0],
    ['warn', warnMs],
    ['reassign', reassignMs],
  ];
  for (const [kind, offset] of plan) {
    await scheduleLateRiderTimer(
      kind,
      bookingId,
      etaAt,
      etaAt.getTime() + offset - now.getTime(),
    ).catch(error =>
      // The minute sweep still handles it.
      console.error('Late-rider timer not scheduled:', (error as Error)?.name),
    );
  }
};

/**
 * After a rider accepts: store the ETA (from the distance estimate, else
 * `dispatch.defaultEtaMinutes`) and start the late-rider timers.
 */
export const onRiderAccepted = async (
  bookingId: string,
  riderId: string,
  etaMinutes: number | null,
) => {
  const rider = await prisma.user.findUnique({
    where: { id: riderId },
    select: { zoneId: true },
  });
  const fallback = Number(
    await getSetting('dispatch.defaultEtaMinutes', rider?.zoneId ?? undefined),
  );
  const minutes =
    etaMinutes && Number.isFinite(etaMinutes) && etaMinutes > 0
      ? Math.ceil(etaMinutes)
      : fallback;
  const now = new Date();
  const etaAt = new Date(now.getTime() + minutes * MIN);
  const set = await transactionWithRetry(async tx => {
    const { count } = await tx.booking.updateMany({
      where: { id: bookingId, status: 'accepted', riderId },
      data: {
        riderEtaAt: etaAt,
        // P1-DSP-7 (CD-73): the first ETA of this assignment; revisions are
        // capped against it and it is never changed afterwards.
        originalEtaAt: etaAt,
        lateWarnedAt: null,
        etaNotifiedAt: null,
        proposedEtaAt: null,
      },
    });
    if (count !== 1) return false;
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.etaSet,
      actor: { type: 'system' },
      data: { etaAt: etaAt.toISOString(), minutes, riderId },
    });
    return true;
  });
  if (set) await scheduleFor(bookingId, etaAt, rider?.zoneId, now);
  return set ? etaAt : null;
};

export type TLateResult = { rematchBookingId?: string };

/**
 * One late-rider step for an accepted job, decided by the clock: at ETA a
 * reminder to rider and customer, at ETA + 5 min the warning (the rider can
 * give a new ETA, which the customer must accept), at ETA + 10 min the rider
 * is removed and the job is re-matched with the same Job ID. No-op unless the
 * job is still `accepted` (arriving counts as verified progress) and, for a
 * timer, its ETA is the one the timer was set for. Idempotent.
 */
export const processLateRider = async (
  bookingId: string,
  now = new Date(),
  expectedEtaIso?: string,
): Promise<TLateResult> => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      userId: true,
      riderId: true,
      status: true,
      jobNumber: true,
      riderEtaAt: true,
      lateWarnedAt: true,
      etaNotifiedAt: true,
      rider: { select: { zoneId: true, name: true } },
    },
  });
  if (
    !booking ||
    booking.status !== 'accepted' ||
    !booking.riderId ||
    !booking.riderEtaAt
  ) {
    return {};
  }
  if (
    expectedEtaIso &&
    new Date(expectedEtaIso).getTime() !== booking.riderEtaAt.getTime()
  ) {
    return {}; // the ETA changed; newer timers exist
  }
  const eta = booking.riderEtaAt.getTime();
  const t = now.getTime() + TIMER_SLACK_MS;
  const { warnMs, reassignMs } = await lateOffsets(booking.rider?.zoneId);
  const riderId = booking.riderId;
  const base = { bookingId: booking.id, jobNumber: booking.jobNumber };

  if (t >= eta + reassignMs) {
    // Lazy import: dispatch.offers.service imports this file (pause logic).
    const { releaseRider } = await import('./dispatch.offers.service');
    const released = await releaseRider({
      bookingId: booking.id,
      riderId,
      actor: { type: 'system' },
      reason: 'LATE_RIDER: no arrival within the allowed time after the ETA',
      releaseCode: 'late',
    }).catch(error => {
      if (error instanceof AppError && error.statusCode === httpStatus.CONFLICT) {
        return null; // arrived or was released meanwhile
      }
      throw error;
    });
    if (!released) return {};
    await transactionWithRetry(async tx => {
      await recordJobEvent(tx, {
        bookingId: booking.id,
        type: JOB_EVENT.riderLateReassigned,
        actor: { type: 'system' },
        data: { riderId, etaAt: booking.riderEtaAt!.toISOString() },
      });
    });
    emitToUser(riderId, 'booking:late-reassigned', {
      ...base,
      message: 'You were removed from this job because you did not arrive in time.',
    });
    await notifyUser(
      riderId,
      'rider_late_reassigned',
      'Job Reassigned',
      'You were removed from the job because you were late.',
      base,
    );
    return released.searching ? { rematchBookingId: booking.id } : {};
  }

  if (t >= eta + warnMs && !booking.lateWarnedAt) {
    const warned = await transactionWithRetry(async tx => {
      const { count } = await tx.booking.updateMany({
        where: { id: booking.id, status: 'accepted', riderId, AND: [unset('lateWarnedAt')] },
        data: { lateWarnedAt: now },
      });
      if (count !== 1) return false;
      await recordJobEvent(tx, {
        bookingId: booking.id,
        type: JOB_EVENT.riderLateWarned,
        actor: { type: 'system' },
        data: { riderId, reassignAt: new Date(eta + reassignMs).toISOString() },
      });
      return true;
    });
    if (warned) {
      const reassignAt = new Date(eta + reassignMs).toISOString();
      emitToUser(riderId, 'booking:late-warning', {
        ...base,
        reassignAt,
        message:
          'You are late. Confirm progress or give a new ETA, or the job will be reassigned.',
      });
      await notifyUser(
        riderId,
        'rider_late_warning',
        'You Are Late',
        'Give a new ETA now or the job will be reassigned.',
        { ...base, reassignAt },
      );
      emitToUser(booking.userId, 'booking:rider-late', {
        ...base,
        message: 'Your rider is running late. We are checking with them.',
      });
    }
    return {};
  }

  if (t >= eta && !booking.etaNotifiedAt) {
    const { count } = await prisma.booking.updateMany({
      where: { id: booking.id, status: 'accepted', riderId, AND: [unset('etaNotifiedAt')] },
      data: { etaNotifiedAt: now },
    });
    if (count === 1) {
      emitToUser(riderId, 'booking:eta-reached', {
        ...base,
        message: 'Your ETA has passed. Please arrive at the pickup.',
      });
      await notifyUser(
        riderId,
        'rider_eta_reached',
        'ETA Reached',
        'Your ETA for this pickup has passed.',
        base,
      );
    }
  }
  return {};
};

/** Minute sweep: accepted jobs whose ETA has passed (lost timers). */
export const dueLateRiderBookingIds = async (now = new Date()) =>
  (
    await prisma.booking.findMany({
      where: { status: 'accepted', riderEtaAt: { lte: now } },
      select: { id: true },
      orderBy: { riderEtaAt: 'asc' },
      take: 100,
    })
  ).map(b => b.id);

// ---- ETA changes ---------------------------------------------------------

/**
 * CD-73: every revised ETA, from the rider or staff, stays within
 * originalEtaAt + dispatch.maxEtaExtensionMinutes (cumulative cap, provisional).
 */
const assertWithinEtaCap = async (
  booking: { originalEtaAt: Date | null; riderEtaAt: Date | null },
  newEta: Date,
  zoneId?: string,
) => {
  const base = booking.originalEtaAt ?? booking.riderEtaAt;
  if (!base) return;
  const max = Number(await getSetting('dispatch.maxEtaExtensionMinutes', zoneId));
  const limit = base.getTime() + max * MIN;
  if (newEta.getTime() > limit) {
    throw new AppError(
      httpStatus.UNPROCESSABLE_ENTITY,
      `The new ETA cannot be later than ${max} minutes after the first ETA (latest ${new Date(limit).toISOString()}). Cancel the job instead if it cannot be done in time.`,
    );
  }
};

/** Rider asks for a later arrival; the customer must accept it. */
export const proposeEta = async (
  bookingId: string,
  riderId: string,
  minutes: number,
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      userId: true,
      riderId: true,
      status: true,
      jobNumber: true,
      riderEtaAt: true,
      originalEtaAt: true,
      rider: { select: { zoneId: true } },
    },
  });
  if (!booking || booking.riderId !== riderId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }
  if (booking.status !== 'accepted' || !booking.riderEtaAt) {
    throw new AppError(
      httpStatus.CONFLICT,
      'A new ETA can only be proposed before you arrive at the pickup',
    );
  }
  const zoneId = booking.rider?.zoneId ?? undefined;
  const max = Number(await getSetting('dispatch.maxEtaExtensionMinutes', zoneId));
  if (minutes > max) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `The new ETA cannot be more than ${max} minutes from now`,
    );
  }
  const { reassignMs } = await lateOffsets(zoneId);
  const now = new Date();
  if (now.getTime() >= booking.riderEtaAt.getTime() + reassignMs) {
    throw new AppError(httpStatus.CONFLICT, 'The time to extend this job has passed');
  }
  const proposedAt = new Date(now.getTime() + minutes * MIN);
  await assertWithinEtaCap(booking, proposedAt, zoneId);
  const changed = await transactionWithRetry(async tx => {
    const { count } = await tx.booking.updateMany({
      where: { id: bookingId, status: 'accepted', riderId },
      data: { proposedEtaAt: proposedAt },
    });
    if (count !== 1) return false;
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.etaProposed,
      actor: { type: 'rider', id: riderId },
      data: { proposedEtaAt: proposedAt.toISOString(), minutes },
    });
    return true;
  });
  if (!changed) throw new AppError(httpStatus.CONFLICT, 'The job changed; refresh');
  const payload = {
    bookingId,
    jobNumber: booking.jobNumber,
    proposedEtaAt: proposedAt.toISOString(),
    minutes,
  };
  emitToUser(booking.userId, 'booking:eta-proposed', {
    ...payload,
    message: `Your rider asks for ${minutes} more minutes. Please accept or decline.`,
  });
  await notifyUser(
    booking.userId,
    'booking_eta_proposed',
    'Rider Needs More Time',
    `Your rider asks to arrive in ${minutes} minutes. Please accept or decline.`,
    payload,
  );
  return { bookingId, proposedEtaAt: proposedAt };
};

const applyNewEta = async (
  bookingId: string,
  etaAt: Date,
  actor: { type: 'customer' | 'staff'; id: string },
  type: typeof JOB_EVENT.etaDecided | typeof JOB_EVENT.etaSet,
  data: Record<string, unknown>,
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      riderId: true,
      userId: true,
      jobNumber: true,
      rider: { select: { zoneId: true } },
    },
  });
  const changed = await transactionWithRetry(async tx => {
    const { count } = await tx.booking.updateMany({
      where: { id: bookingId, status: 'accepted', riderId: booking?.riderId ?? '' },
      data: {
        riderEtaAt: etaAt,
        proposedEtaAt: null,
        lateWarnedAt: null,
        etaNotifiedAt: null,
      },
    });
    if (count !== 1) return false;
    await recordJobEvent(tx, {
      bookingId,
      type,
      actor,
      data: { ...data, etaAt: etaAt.toISOString() },
    });
    return true;
  });
  if (!changed) throw new AppError(httpStatus.CONFLICT, 'The job changed; refresh');
  await scheduleFor(bookingId, etaAt, booking?.rider?.zoneId);
  if (booking?.riderId) {
    emitToUser(booking.riderId, 'booking:eta-updated', {
      bookingId,
      etaAt: etaAt.toISOString(),
    });
  }
  // CD-73: the customer is told the revised arrival time.
  if (booking) {
    const message = `Your rider's new arrival time is ${etaAt.toISOString()}.`;
    emitToUser(booking.userId, 'booking:eta-updated', {
      bookingId,
      jobNumber: booking.jobNumber,
      etaAt: etaAt.toISOString(),
      message,
    });
    await notifyUser(booking.userId, 'booking_eta_updated', 'Arrival Time Updated', message, {
      bookingId,
      jobNumber: booking.jobNumber,
      etaAt: etaAt.toISOString(),
    });
  }
};

/** Customer accepts or declines the rider's proposed ETA. */
export const decideEta = async (
  bookingId: string,
  customerId: string,
  accept: boolean,
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      userId: true,
      riderId: true,
      status: true,
      proposedEtaAt: true,
      riderEtaAt: true,
      rider: { select: { zoneId: true } },
    },
  });
  if (!booking || booking.userId !== customerId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }
  if (booking.status !== 'accepted' || !booking.proposedEtaAt) {
    throw new AppError(httpStatus.CONFLICT, 'There is no new ETA waiting for you');
  }
  const { reassignMs } = await lateOffsets(booking.rider?.zoneId);
  const now = Date.now();
  if (
    booking.riderEtaAt &&
    now >= booking.riderEtaAt.getTime() + reassignMs
  ) {
    throw new AppError(httpStatus.CONFLICT, 'The time to extend this job has passed');
  }
  if (accept) {
    // The proposed time is counted from the proposal; never earlier than now.
    const etaAt =
      booking.proposedEtaAt.getTime() > now
        ? booking.proposedEtaAt
        : new Date(now + MIN);
    await applyNewEta(bookingId, etaAt, { type: 'customer', id: customerId }, JOB_EVENT.etaDecided, {
      accepted: true,
    });
  } else {
    await transactionWithRetry(async tx => {
      const { count } = await tx.booking.updateMany({
        where: { id: bookingId, status: 'accepted', proposedEtaAt: { not: null } },
        data: { proposedEtaAt: null },
      });
      if (count !== 1) return;
      await recordJobEvent(tx, {
        bookingId,
        type: JOB_EVENT.etaDecided,
        actor: { type: 'customer', id: customerId },
        data: { accepted: false },
      });
    });
    if (booking.riderId) {
      emitToUser(booking.riderId, 'booking:eta-declined', {
        bookingId,
        message: 'The customer did not accept your new ETA.',
      });
    }
  }
  return prisma.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, riderEtaAt: true, proposedEtaAt: true, status: true },
  });
};

/** Staff set a new ETA for the assigned rider (for example after a call). */
export const extendEtaByStaff = async (
  bookingId: string,
  staffId: string,
  minutes: number,
  reason: string,
) => {
  const etaAt = new Date(Date.now() + minutes * MIN);
  const current = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { originalEtaAt: true, riderEtaAt: true, rider: { select: { zoneId: true } } },
  });
  if (!current) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  await assertWithinEtaCap(current, etaAt, current.rider?.zoneId ?? undefined);
  await applyNewEta(bookingId, etaAt, { type: 'staff', id: staffId }, JOB_EVENT.etaSet, {
    minutes,
    reason,
    by: 'staff',
  });
  return prisma.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, riderEtaAt: true, status: true },
  });
};

// ---- expiry (EXPIRED_UNASSIGNED) ------------------------------------------

/**
 * A job's matching window ended with no rider (CD-12): mark it, alert
 * Operations and call the refund hook (a paid job is refunded automatically,
 * CD-40). Idempotent: only the first call does anything.
 */
export const afterJobExpiredUnassigned = async (bookingId: string) => {
  const now = new Date();
  const first = await transactionWithRetry(async tx => {
    const { count } = await tx.booking.updateMany({
      where: {
        id: bookingId,
        status: 'pending',
        riderSearchStatus: 'expired',
        // MongoDB: an unset field is not `null` for Prisma, match both.
        OR: [{ expiredUnassignedAt: null }, { expiredUnassignedAt: { isSet: false } }],
      },
      data: { expiredUnassignedAt: now },
    });
    if (count !== 1) return false;
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.expiredUnassigned,
      fromStatus: 'pending',
      toStatus: 'pending',
      actor: { type: 'system' },
      data: { riderSearchStatus: 'expired' },
    });
    return true;
  });
  if (!first) return false;
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { jobNumber: true, isPaid: true },
  });
  await alertOperations(
    'dispatch:job-expired-unassigned',
    'Job Expired Unassigned',
    `Job ${booking?.jobNumber ?? bookingId} found no rider within the matching window.`,
    { bookingId, jobNumber: booking?.jobNumber, paid: !!booking?.isPaid },
  );
  await runHook('onJobExpiredUnassigned', () =>
    onJobExpiredUnassigned(bookingId, 'expired'),
  );
  return true;
};

/**
 * MA-5e3 cron retry: a job whose search was marked 'expired' but whose
 * follow-up never ran (crash or error between the two writes) gets it now,
 * through the same idempotent path, so a paid job is still refunded.
 * Bounded batch; one failing job never stops the others.
 */
export const retryUnfinishedExpiries = async (limit = 50) => {
  const stuck = await prisma.booking.findMany({
    where: {
      status: 'pending',
      riderSearchStatus: 'expired',
      OR: [{ expiredUnassignedAt: null }, { expiredUnassignedAt: { isSet: false } }],
    },
    select: { id: true },
    orderBy: { updatedAt: 'asc' },
    take: limit,
  });
  const finished: string[] = [];
  for (const { id } of stuck) {
    try {
      if (await afterJobExpiredUnassigned(id)) finished.push(id);
    } catch (error) {
      console.error(`Expiry retry failed for ${id}:`, (error as Error)?.name);
    }
  }
  return finished;
};

// ---- re-request creates a new job -------------------------------------------

/**
 * Re-request of an expired job (CD-12): validates and claims the old job so
 * two taps create one new job, and returns the data for the new booking.
 */
export const claimReRequest = async (bookingId: string, userId: string) => {
  const old = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!old || old.userId !== userId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }
  if (old.status !== 'pending' || old.riderId) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Only an unaccepted pending booking can search again',
    );
  }
  if (old.riderSearchStatus !== 'expired') {
    throw new AppError(
      httpStatus.CONFLICT,
      'The current rider search is still active',
    );
  }
  if (old.isPaid) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This job was paid and is being refunded automatically. Request again once the refund is done.',
    );
  }
  const { count } = await prisma.booking.updateMany({
    where: { id: old.id, status: 'pending', riderSearchStatus: 'expired', isPaid: false },
    data: { riderSearchStatus: SEARCH_REREQUESTING },
  });
  if (count !== 1) {
    throw new AppError(
      httpStatus.CONFLICT,
      'The booking search state changed. Please refresh and try again.',
    );
  }
  const point = old.pickupLocation as { coordinates?: [number, number] };
  const drop = old.dropoffLocation as { coordinates?: [number, number] } | null;
  const stillFuture =
    old.isScheduled && old.scheduledFor && old.scheduledFor > new Date();
  return {
    old: { id: old.id, jobNumber: old.jobNumber },
    payload: {
      wasteCategory: old.wasteCategory,
      wasteImages: old.wasteImages,
      binSize: old.binSize,
      binQuantity: old.binQuantity,
      bagCount: old.bagCount ?? undefined,
      wasteSize: old.wasteSize,
      pickupLongitude: point.coordinates?.[0] ?? 0,
      pickupLatitude: point.coordinates?.[1] ?? 0,
      pickupAddress: old.pickupAddress,
      // MA-8b2: the re-request keeps the customer's directions (still private).
      gateNote: old.gateNote ?? null,
      dropoffLongitude: drop?.coordinates?.[0],
      dropoffLatitude: drop?.coordinates?.[1],
      dropoffAddress: old.dropoffAddress ?? undefined,
      vehicleType: old.vehicleType ?? undefined,
      estimatedDistance: old.estimatedDistance ?? undefined,
      estimatedTime: old.estimatedTime ?? undefined,
      paymentMethod: old.paymentMethod,
      neighbours: [],
      isScheduled: !!stillFuture,
      scheduledFor: stillFuture ? old.scheduledFor! : undefined,
      scheduledDate: stillFuture ? (old.scheduledDate ?? undefined) : undefined,
    },
  };
};

/** The new job could not be created: give the old one back. */
export const releaseReRequestClaim = (bookingId: string) =>
  prisma.booking
    .updateMany({
      where: { id: bookingId, riderSearchStatus: SEARCH_REREQUESTING },
      data: { riderSearchStatus: 'expired' },
    })
    .catch(() => undefined);

/** The new job exists: close the old one and link both ways. */
export const completeReRequest = async (
  old: { id: string; jobNumber: string | null },
  created: { id: string; jobNumber: string | null },
  userId: string,
) => {
  await transactionWithRetry(async tx => {
    const { count } = await tx.booking.updateMany({
      where: { id: old.id, riderSearchStatus: SEARCH_REREQUESTING },
      data: {
        status: 'cancelled',
        cancelledAt: new Date(),
        cancellationReason: 'Expired unassigned; the customer requested again',
        rerequestedAsId: created.id,
        rerequestedAsNumber: created.jobNumber,
      },
    });
    if (count !== 1) return;
    await recordJobEvent(tx, {
      bookingId: old.id,
      type: JOB_EVENT.rerequested,
      fromStatus: 'pending',
      toStatus: 'cancelled',
      actor: { type: 'customer', id: userId },
      data: { newJobId: created.id, newJobNumber: created.jobNumber },
    });
  });
};

// ---- repeated drops (CD-57) -------------------------------------------------

/** Different riders who dropped this job since the last staff review. */
export const countDroppedRiders = async (
  bookingId: string,
  since: Date | null,
) => {
  const rows = await prisma.jobOffer.findMany({
    where: {
      bookingId,
      status: 'released',
      ...(since ? { respondedAt: { gte: since } } : {}),
    },
    select: { riderId: true },
  });
  return new Set(rows.map(r => r.riderId));
};

/** After the pausing release commits: alert Operations, tell the customer. */
export const announceReassignmentPaused = async (
  bookingId: string,
  droppedRiders: number,
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { userId: true, jobNumber: true },
  });
  if (!booking) return;
  await alertOperations(
    'dispatch:reassignment-paused',
    'Job Needs Review',
    `Job ${booking.jobNumber ?? bookingId} was dropped by ${droppedRiders} different riders. Automatic reassignment is paused until you review it.`,
    { bookingId, jobNumber: booking.jobNumber, droppedRiders },
  );
  const message =
    'Your pickup is delayed. Our team is looking into it and will arrange a rider shortly.';
  emitToUser(booking.userId, 'booking:delay-notice', { bookingId, message });
  await notifyUser(booking.userId, 'booking_delay_notice', 'Pickup Delayed', message, {
    bookingId,
    jobNumber: booking.jobNumber,
  });
};

/** Staff reviewed a paused job: matching restarts (same Job ID). */
export const resumeReassignment = async (
  bookingId: string,
  staffId: string,
  note: string,
  extendValidity: boolean,
) => {
  const validityMs =
    Number(await getSetting('dispatch.matchingValidityMinutes')) * MIN;
  const maxResumes = Number(await getSetting('dispatch.maxResumesPerJob'));
  const now = new Date();
  let newExpiresAt: Date | null = null;
  const resumed = await transactionWithRetry(async tx => {
    const current = await tx.booking.findFirst({
      where: { id: bookingId, status: 'pending', AND: [unset('riderId')], riderSearchStatus: SEARCH_PAUSED },
      select: { resumeCount: true, pauseHistory: true, riderSearchExpiresAt: true },
    });
    if (!current) return false;
    // CD-73: no indefinite postponement; after the limit staff can only cancel.
    if (current.resumeCount >= maxResumes) {
      throw new AppError(
        httpStatus.CONFLICT,
        `This job was already resumed ${current.resumeCount} time(s), the limit. Cancel it instead; any payment is refunded automatically.`,
        '',
        'RESUME_LIMIT',
      );
    }
    newExpiresAt = extendValidity
      ? new Date(now.getTime() + validityMs)
      : current.riderSearchExpiresAt;
    // Append-only log: the last open entry is completed, never removed.
    const history = [...(current.pauseHistory as Record<string, unknown>[])];
    const last = history.length - 1;
    const entry = {
      resumedAt: now.toISOString(),
      resumedById: staffId,
      note,
      newExpiresAt: newExpiresAt ? (newExpiresAt as Date).toISOString() : null,
    };
    if (last >= 0 && !history[last].resumedAt && !history[last].cancelledAt) {
      history[last] = { ...history[last], ...entry };
    } else {
      history.push({ pausedAt: null, reason: null, droppedRiderIds: [], ...entry });
    }
    const { count } = await tx.booking.updateMany({
      where: {
        id: bookingId,
        status: 'pending',
        AND: [unset('riderId')],
        riderSearchStatus: SEARCH_PAUSED,
      },
      data: {
        resumeCount: { increment: 1 },
        pauseHistory: { set: history as never },
        riderSearchStatus: 'active',
        nextRiderSearchAt: now,
        riderSearchLockUntil: null,
        reassignmentPausedAt: null,
        reassignmentPauseReason: null,
        reassignmentReviewedAt: now,
        ...(extendValidity ? { riderSearchExpiresAt: new Date(now.getTime() + validityMs) } : {}),
      },
    });
    if (count !== 1) return false;
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.reassignmentResumed,
      fromStatus: 'pending',
      toStatus: 'pending',
      actor: { type: 'staff', id: staffId },
      reason: note,
      data: { extendValidity },
    });
    return true;
  });
  if (!resumed) {
    throw new AppError(httpStatus.CONFLICT, 'This job is not waiting for review');
  }
  // CD-73: tell the customer the revised waiting period.
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { userId: true, jobNumber: true, riderSearchExpiresAt: true },
  });
  if (booking) {
    const expires = (newExpiresAt as Date | null) ?? booking.riderSearchExpiresAt;
    const message = expires
      ? `We are looking for a rider again. We will keep searching until ${expires.toISOString()}.`
      : 'We are looking for a rider again.';
    const payload = {
      bookingId,
      jobNumber: booking.jobNumber,
      riderSearchExpiresAt: expires ? expires.toISOString() : null,
    };
    emitToUser(booking.userId, 'booking:search-resumed', { ...payload, message });
    await notifyUser(booking.userId, 'booking_search_resumed', 'Searching Again', message, payload);
  }
  return { bookingId };
};

/**
 * Cancel a job that has no rider and no live search (paused for review, or
 * MA-5e3: still held for its scheduled time), then run the idempotent
 * refund hook. The conditional update makes the cancel happen once.
 */
const cancelUnassignedJob = async (
  bookingId: string,
  actor: { type: 'staff' | 'customer'; id: string },
  reason: string,
  searchStatuses: string[],
) => {
  const now = new Date();
  const cancelled = await transactionWithRetry(async tx => {
    const current = await tx.booking.findFirst({
      where: {
        id: bookingId,
        status: 'pending',
        AND: [unset('riderId')],
        riderSearchStatus: { in: searchStatuses },
        ...(actor.type === 'customer' ? { userId: actor.id } : {}),
      },
      select: { pauseHistory: true, riderSearchStatus: true },
    });
    if (!current) return false;
    const wasPaused = current.riderSearchStatus === SEARCH_PAUSED;
    const history = [...((current.pauseHistory ?? []) as Record<string, unknown>[])];
    const last = history.length - 1;
    if (wasPaused && last >= 0 && !history[last].resumedAt && !history[last].cancelledAt) {
      history[last] = {
        ...history[last],
        cancelledAt: now.toISOString(),
        cancelledById: actor.id,
        note: reason,
      };
    }
    const { count } = await tx.booking.updateMany({
      where: {
        id: bookingId,
        status: 'pending',
        AND: [unset('riderId')],
        riderSearchStatus: current.riderSearchStatus,
      },
      data: {
        status: 'cancelled',
        cancelledAt: now,
        cancellationReason: reason,
        riderSearchStatus: 'cancelled',
        nextRiderSearchAt: null,
        riderSearchLockUntil: null,
        ...(wasPaused ? { pauseHistory: { set: history as never } } : {}),
      },
    });
    if (count !== 1) return false;
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.cancelled,
      fromStatus: 'pending',
      toStatus: 'cancelled',
      actor,
      reason,
      data: { unassigned: true, searchStatus: current.riderSearchStatus },
    });
    return true;
  });
  if (!cancelled) return false;
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { userId: true, jobNumber: true },
  });
  if (booking) {
    const message =
      actor.type === 'customer'
        ? 'Your booking was cancelled. Any payment will be refunded automatically.'
        : 'We could not arrange a rider for this pickup and it was cancelled. Any payment will be refunded.';
    emitToUser(booking.userId, 'booking:cancelled', { bookingId, message });
    await notifyUser(booking.userId, 'booking_cancelled', 'Booking Cancelled', message, {
      bookingId,
    });
  }
  await runHook('onJobExpiredUnassigned', () =>
    onJobExpiredUnassigned(
      bookingId,
      actor.type === 'customer' ? 'customer_cancelled_unassigned' : 'staff_cancelled_unassigned',
    ),
  );
  return true;
};

/** Staff cancel a job with no rider: paused for review or held (scheduled). */
export const cancelPausedJob = async (
  bookingId: string,
  staffId: string,
  reason: string,
) => {
  const done = await cancelUnassignedJob(bookingId, { type: 'staff', id: staffId }, reason, [
    SEARCH_PAUSED,
    SEARCH_SCHEDULED,
  ]);
  if (!done) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This job is not waiting for review or held for its scheduled time',
    );
  }
  return { bookingId };
};

/** MA-5e3: the customer cancels their own job still held for its scheduled time. */
// MA-6c0: also a paid job paused for review (no rider, no live search);
// same idempotent refund hook, no fee (paid-but-unassigned refunds automatically).
export const cancelHeldScheduledJob = async (
  bookingId: string,
  customerId: string,
  reason: string,
) => {
  const done = await cancelUnassignedJob(
    bookingId,
    { type: 'customer', id: customerId },
    reason,
    [SEARCH_SCHEDULED, SEARCH_PAUSED],
  );
  if (!done) {
    throw new AppError(
      httpStatus.CONFLICT,
      'The booking changed while cancelling; please refresh and try again',
    );
  }
  return { bookingId };
};
