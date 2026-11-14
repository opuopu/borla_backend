// P1-DSP-4: customer cancellation policy (CD-41, CD-56; jobs-and-dispatch.md).
//
// Stages, judged at the moment the customer cancels:
//   before_assignment  no rider yet                                  free
//   before_travel      rider assigned, within cancellation.travelGraceMinutes
//                      of acceptance (provisional proxy: the app does not
//                      report "started travelling")                 free
//   after_travel       rider assigned and travelling                 free + warning;
//                      repeated late cancels are flagged to Operations
//   after_arrival      rider arrived at the pickup                   GHS 5 fee
// The fee is built but OFF (cancellation.feeEnabled) until the Terms disclose
// it. When on, the customer must acknowledge it before the cancel goes
// through; it is a separate charge, 100% to the rider, no commission, and it
// is never added to a later booking (CD-56). Collection: cash at the door
// (rider confirms) or waived by staff; MoMo collection of the fee waits for
// the Hubtel set-up (X44, CD-70).
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { formatGhs } from '../../utils/money';
import { describeError } from '../../utils/safeLog';
import { settingsServices } from '../settings/settings.service';
import { audit } from '../audit/audit.service';
import { notificationService } from '../notifications/notification.service';
import { ADMIN_ROLES } from '../users/user.constants';
import { getRedis } from '../../utils/redis';
import { readLastLocation } from '../../utils/presence';
import { calculateDistance } from '../riders/rider.utils';
import { riskHooks } from '../risk/risk.hooks';

export type CancelStage = 'before_assignment' | 'before_travel' | 'after_travel' | 'after_arrival';

/** P1-DSP-6 (CD-72): GPS facts next to the policy stage. Evidence only. */
export interface CancelGpsEvidence {
  acceptLocation: unknown;
  lastLocation: unknown;
  movedDistanceM: number | null;
  firstMovedAt: string | null;
  moved: boolean;
}

export interface CancelAssessment {
  stage: CancelStage;
  /** The stage is a time-based policy proxy, not proof of travel (CD-72). */
  travelBasis: 'policy_2min';
  gps: CancelGpsEvidence | null;
  feePesewas: number;
  feeEnabled: boolean;
  warning: string | null;
}

const ARRIVED_STATUSES = ['arrived_pickup', 'garbage_ready'];

const setting = async (key: Parameters<typeof settingsServices.resolveSetting>[0]) =>
  (await settingsServices.resolveSetting(key)).value;

type TGpsBooking = {
  riderAcceptLocation?: unknown;
  riderFirstMovedAt?: Date | null;
  riderMovedDistanceM?: number | null;
};

const gpsEvidence = async (
  booking: { riderId: string | null } & TGpsBooking,
): Promise<CancelGpsEvidence | null> => {
  if (!booking.riderId) return null;
  try {
    let last: { type: string; coordinates: number[] } | null = null;
    const redis = getRedis();
    const cached = redis ? await readLastLocation(redis, booking.riderId) : null;
    if (cached) last = { type: 'Point', coordinates: [cached.lng, cached.lat] };
    else {
      const rider = await prisma.user.findUnique({
        where: { id: booking.riderId },
        select: { location: true },
      });
      const loc = rider?.location as { coordinates?: number[] } | null;
      if (loc?.coordinates?.length === 2) last = { type: 'Point', coordinates: loc.coordinates };
    }
    const accept = booking.riderAcceptLocation as { coordinates?: number[] } | null | undefined;
    let moved = booking.riderMovedDistanceM ?? null;
    // The stored value is the largest seen; the last point may be newer.
    if (accept?.coordinates?.length === 2 && last) {
      const d = Math.round(
        calculateDistance(accept.coordinates[1], accept.coordinates[0], last.coordinates[1], last.coordinates[0]) * 1000,
      );
      if (moved === null || d > moved) moved = d;
    }
    const threshold = (await setting('cancellation.movementThresholdMeters')) as number;
    return {
      acceptLocation: booking.riderAcceptLocation ?? null,
      lastLocation: last,
      movedDistanceM: moved,
      firstMovedAt: booking.riderFirstMovedAt ? booking.riderFirstMovedAt.toISOString() : null,
      moved: moved !== null && moved >= threshold,
    };
  } catch (error) {
    console.error('Cancel GPS evidence failed:', describeError(error));
    return null;
  }
};

/** Decides the stage and fee; throws 409 when the fee must be acknowledged first. */
export const assessCustomerCancel = async (
  booking: { riderId: string | null; status: string; acceptedAt?: Date | null } & TGpsBooking,
  acknowledgeFee: boolean,
): Promise<CancelAssessment> => {
  const [feeEnabled, fee, graceMinutes] = await Promise.all([
    setting('cancellation.feeEnabled'),
    setting('cancellation.feeAfterArrivalPesewas'),
    setting('cancellation.travelGraceMinutes'),
  ]);
  let stage: CancelStage;
  if (!booking.riderId) stage = 'before_assignment';
  else if (ARRIVED_STATUSES.includes(booking.status)) stage = 'after_arrival';
  else {
    const since = booking.acceptedAt?.getTime() ?? Date.now();
    stage = Date.now() - since <= (graceMinutes as number) * 60_000 ? 'before_travel' : 'after_travel';
  }
  const feePesewas = stage === 'after_arrival' && feeEnabled === true ? (fee as number) : 0;
  if (feePesewas > 0 && !acknowledgeFee) {
    throw new AppError(
      httpStatus.CONFLICT,
      `Your rider has arrived. Cancelling now costs ${formatGhs(feePesewas)}, paid to the rider. Send acknowledgeFee: true to confirm.`,
    );
  }
  const warning =
    stage === 'after_travel'
      ? 'Your rider was already on the way. Repeated late cancellations are reviewed by Operations.'
      : null;
  return {
    stage,
    travelBasis: 'policy_2min',
    gps: await gpsEvidence(booking),
    feePesewas,
    feeEnabled: feeEnabled === true,
    warning,
  };
};

/** After the cancel is committed: fee record and repeat-abuse flag. Never throws. */
export const afterCustomerCancel = async (
  booking: { id: string; userId: string; riderId: string | null; jobNumber?: string | null },
  a: CancelAssessment,
) => {
  try {
    if (a.feePesewas > 0 && booking.riderId) {
      await prisma.cancellationCharge.upsert({
        where: { id: `cfee:${booking.id}` },
        create: {
          id: `cfee:${booking.id}`,
          bookingId: booking.id,
          jobNumber: booking.jobNumber ?? undefined,
          customerId: booking.userId,
          riderId: booking.riderId,
          amountPesewas: a.feePesewas,
          status: 'due',
          acknowledgedAt: new Date(),
        },
        update: {},
      });
    }
    if (a.stage === 'after_travel' || a.stage === 'after_arrival') {
      const [threshold, windowDays] = await Promise.all([
        setting('cancellation.repeatLateThreshold'),
        setting('cancellation.repeatLateWindowDays'),
      ]);
      const since = new Date(Date.now() - (windowDays as number) * 86_400_000);
      const events = await prisma.jobEvent.findMany({
        where: { type: 'job.cancelled', actorId: booking.userId, createdAt: { gte: since } },
        select: { data: true },
        take: 500,
      });
      const late = events.filter(e => {
        const stage = (e.data as { stage?: string } | null)?.stage;
        return stage === 'after_travel' || stage === 'after_arrival';
      }).length;
      if (late >= (threshold as number)) {
        // P2-RSK-1: the same threshold raises a risk alert (never throws).
        void riskHooks.onLateCancelPattern({
          customerId: booking.userId,
          bookingId: booking.id,
          count: late,
          windowDays: windowDays as number,
        });
        const admins = await prisma.user.findMany({
          where: { role: { in: ADMIN_ROLES as never }, isDeleted: false },
          select: { id: true },
          take: 50,
        });
        await notificationService.createNotificationForUsers(
          admins.map(u => u.id),
          {
            type: 'dispatch_alert',
            title: 'Repeated late cancellations',
            message: `A customer cancelled ${late} jobs after the rider set off in the last ${windowDays} days.`,
            data: { customerId: booking.userId, bookingId: booking.id, count: late, windowDays },
          },
        );
      }
    }
  } catch (error) {
    console.error('Cancellation follow-up failed:', describeError(error));
  }
};

/** The rider confirms the fee was paid in cash at the door (rider keeps it). */
const confirmCashFee = async (bookingId: string, riderId: string) => {
  const { count } = await prisma.cancellationCharge.updateMany({
    where: { id: `cfee:${bookingId}`, riderId, status: 'due' },
    data: { status: 'paid_cash', settledAt: new Date(), settledById: riderId },
  });
  if (count !== 1) throw new AppError(httpStatus.CONFLICT, 'No cancellation fee is due for this job');
  return prisma.cancellationCharge.findUniqueOrThrow({ where: { id: `cfee:${bookingId}` } });
};

const waiveFee = async (bookingId: string, reason: string, staff: { userId: string; role: string }) => {
  const { count } = await prisma.cancellationCharge.updateMany({
    where: { id: `cfee:${bookingId}`, status: 'due' },
    data: { status: 'waived', settledAt: new Date(), settledById: staff.userId, waiveReason: reason },
  });
  if (count !== 1) throw new AppError(httpStatus.CONFLICT, 'No cancellation fee is due for this job');
  await audit.record({
    actorId: staff.userId,
    actorRole: staff.role,
    action: 'cancellation_fee.waived',
    entityType: 'booking',
    entityId: bookingId,
    reason,
  });
  return prisma.cancellationCharge.findUniqueOrThrow({ where: { id: `cfee:${bookingId}` } });
};

const listFees = async (q: { status?: string; customerId?: string; riderId?: string; page: number; limit: number }) => {
  const where = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.customerId ? { customerId: q.customerId } : {}),
    ...(q.riderId ? { riderId: q.riderId } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.cancellationCharge.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.limit, take: q.limit }),
    prisma.cancellationCharge.count({ where }),
  ]);
  return { items, meta: { page: q.page, limit: q.limit, total, totalPage: Math.ceil(total / q.limit) } };
};

/** What the customer sees before cancelling (the app shows it, CD-56). */
const preview = async (bookingId: string, customerId: string) => {
  const b = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      userId: true,
      riderId: true,
      status: true,
      acceptedAt: true,
      riderAcceptLocation: true,
      riderFirstMovedAt: true,
      riderMovedDistanceM: true,
    },
  });
  if (!b || b.userId !== customerId) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  const a = await assessCustomerCancel(b, true);
  return { ...a, feeText: a.feePesewas ? formatGhs(a.feePesewas) : null };
};

export const cancellationServices = {
  assessCustomerCancel,
  afterCustomerCancel,
  confirmCashFee,
  waiveFee,
  listFees,
  preview,
};
