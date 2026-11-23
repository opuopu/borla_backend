import prisma from '../../shared/prisma';
import { emitToUser } from '../../utils/socket';
import { describeError } from '../../utils/safeLog';
import { getSetting } from '../settings/settings.service';
import { addWorkingDays, appealDeadline } from '../risk/risk.measures.rules';
import { REVIEW_STATE, TReviewState, TRIP_STATUS } from './disposal.constants';

// MA-6d0: the one rider-facing shape of a disposal trip (GET /me/active,
// GET /me/:id and the `disposal:trip:updated` socket event). It never carries
// staff ids, staff notes or raw GPS; money is integer pesewas read from the
// payment allocations (the ledger's per-job record). Read-only: no postings.

type TripRow = {
  id: string;
  riderId: string;
  stationId: string;
  status: string;
  bookingIds: string[];
  bagCount: number;
  startedAt: Date;
  arrivedAt?: Date | null;
  geofenceRadiusM: number;
  photoUrl?: string | null;
  receiptUrl?: string | null;
  validation?: unknown;
  flagSeverity?: string | null;
  flaggedById?: string | null;
  flaggedAt?: Date | null;
  reviewDueAt?: Date | null;
  verifiedAt?: Date | null;
  resumedAt?: Date | null;
  appealCaseId?: string | null;
  appealedAt?: Date | null;
  appealDueAt?: Date | null;
  appealOutcome?: string | null;
};

export type TRiderTripContext = {
  stationName: string | null;
  bookings: { id: string; jobNumber?: string | null }[];
  allocations: {
    id: string;
    status: string;
    riderSharePesewas: number;
    disputed?: boolean;
    heldPesewas?: number;
  }[];
  extraEvidence: { id: string; url: string; createdAt: Date }[];
  appealCase: { id: string; caseNumber?: string | null; status: string } | null;
  appealWindowDays: number;
  payout: { minimumPesewas: number; runTime: string | null };
  now?: Date;
};

const CASE_FINISHED = ['resolved', 'closed'];

export const reviewStateOf = (t: {
  status: string;
  flagSeverity?: string | null;
  flaggedById?: string | null;
}): TReviewState | null => {
  if (t.status === TRIP_STATUS.rejected) return REVIEW_STATE.blocked;
  if (t.status === TRIP_STATUS.verified) return REVIEW_STATE.verified;
  if (t.status !== TRIP_STATUS.flagged) return null; // not reviewed yet
  if (t.flagSeverity === 'serious') return REVIEW_STATE.blocked;
  // A system flag has no staff id: Compliance is only checking, nothing is held.
  return t.flaggedById ? REVIEW_STATE.flagged : REVIEW_STATE.checking;
};

/** Same rule as "Resume pickup": verified, or a soft (minor) flag. */
export const canResumeOf = (t: {
  status: string;
  flagSeverity?: string | null;
  resumedAt?: Date | null;
}) =>
  !t.resumedAt &&
  (t.status === TRIP_STATUS.verified ||
    (t.status === TRIP_STATUS.flagged && t.flagSeverity === 'minor'));

/** An appeal made after the current flag was raised (a later re-flag allows a new one). */
export const hasAppealForCurrentFlag = (t: {
  appealedAt?: Date | null;
  flaggedAt?: Date | null;
}) => !!t.appealedAt && (!t.flaggedAt || t.appealedAt.getTime() >= t.flaggedAt.getTime());

const failedChecks = (validation: unknown): string[] => {
  const failed = (validation as { failed?: unknown } | null)?.failed;
  return Array.isArray(failed) ? failed.filter((c): c is string => typeof c === 'string') : [];
};

export const buildRiderTrip = (trip: TripRow, ctx: TRiderTripContext) => {
  const now = ctx.now ?? new Date();
  const jobNumberOf = new Map(ctx.bookings.map(b => [b.id, b.jobNumber ?? null]));
  const allocationOf = new Map(ctx.allocations.map(a => [a.id, a]));
  const jobs = trip.bookingIds.map(bookingId => {
    const a = allocationOf.get(bookingId);
    const allocated = !!a && a.status === 'allocated';
    return {
      bookingId,
      jobNumber: jobNumberOf.get(bookingId) ?? null,
      // null until the payment is allocated (or after it is reversed).
      riderPayablePesewas: allocated ? a.riderSharePesewas : null,
      // Held = what the ledger actually moved to held earnings for this job.
      heldPesewas: allocated && a.disputed ? Math.max(0, a.heldPesewas ?? 0) : 0,
    };
  });

  const flaggedLike = trip.status === TRIP_STATUS.flagged || trip.status === TRIP_STATUS.rejected;
  const appealed = hasAppealForCurrentFlag(trip);
  const deadline =
    flaggedLike && trip.flaggedAt ? appealDeadline(trip.flaggedAt, ctx.appealWindowDays) : null;

  const appeal =
    trip.appealCaseId && trip.appealedAt
      ? {
          caseId: trip.appealCaseId,
          caseNumber: ctx.appealCase?.caseNumber ?? null,
          // under_review | upheld (decided for the rider) | closed (case closed, flag stands)
          status: trip.appealOutcome
            ? trip.appealOutcome
            : ctx.appealCase && CASE_FINISHED.includes(ctx.appealCase.status)
              ? 'closed'
              : 'under_review',
          submittedAt: trip.appealedAt,
          decisionDueAt: trip.appealDueAt ?? null,
        }
      : null;

  return {
    id: trip.id,
    status: trip.status,
    reviewState: reviewStateOf(trip),
    canResume: canResumeOf(trip),
    flagSeverity: trip.flagSeverity ?? null,
    // System check codes only (e.g. SHORT_DWELL); never a staff note.
    checks: failedChecks(trip.validation),
    stationId: trip.stationId,
    stationName: ctx.stationName,
    bagCount: trip.bagCount,
    geofenceRadiusM: trip.geofenceRadiusM,
    startedAt: trip.startedAt,
    arrivedAt: trip.arrivedAt ?? null,
    verifiedAt: trip.verifiedAt ?? null,
    flaggedAt: trip.flaggedAt ?? null,
    reviewDueAt: trip.reviewDueAt ?? null,
    resumedAt: trip.resumedAt ?? null,
    photoUrl: trip.photoUrl ?? null,
    receiptUrl: trip.receiptUrl ?? null,
    extraEvidence: ctx.extraEvidence.map(e => ({ id: e.id, url: e.url, addedAt: e.createdAt })),
    canAddEvidence: trip.status === TRIP_STATUS.flagged,
    jobs,
    riderPayableTotalPesewas: jobs.reduce((s, j) => s + (j.riderPayablePesewas ?? 0), 0),
    heldTotalPesewas: jobs.reduce((s, j) => s + j.heldPesewas, 0),
    canAppeal: flaggedLike && !appealed && !!deadline && now.getTime() < deadline.getTime(),
    appealDeadlineAt: deadline,
    appeal,
    payout: ctx.payout,
  };
};

export type TRiderTrip = ReturnType<typeof buildRiderTrip>;

/** Loads what the view needs (station, jobs, allocations, evidence, appeal case) and builds it. */
export const riderTripView = async (trip: TripRow): Promise<TRiderTrip> => {
  const [station, bookings, allocations, extra, appealCase, window, minimum, runTime, enabled] =
    await Promise.all([
      prisma.station.findUnique({ where: { id: trip.stationId }, select: { name: true } }),
      prisma.booking.findMany({
        where: { id: { in: trip.bookingIds } },
        select: { id: true, jobNumber: true },
      }),
      prisma.paymentAllocation.findMany({
        where: { id: { in: trip.bookingIds } },
        select: {
          id: true,
          status: true,
          riderSharePesewas: true,
          disputed: true,
          heldPesewas: true,
        },
      }),
      prisma.disposalTripEvidence.findMany({
        where: { tripId: trip.id, kind: 'extra' },
        orderBy: { createdAt: 'asc' },
        select: { id: true, url: true, createdAt: true },
        take: 50,
      }),
      trip.appealCaseId
        ? prisma.supportCase.findUnique({
            where: { id: trip.appealCaseId },
            select: { id: true, caseNumber: true, status: true },
          })
        : Promise.resolve(null),
      getSetting('risk.appealWindowDays'),
      getSetting('payout.minimumAmount'),
      getSetting('payout.scheduledTime'),
      getSetting('payout.scheduledEnabled'),
    ]);
  return buildRiderTrip(trip, {
    stationName: station?.name ?? null,
    bookings,
    allocations,
    extraEvidence: extra,
    appealCase,
    appealWindowDays: Number(window),
    payout: {
      minimumPesewas: Number(minimum),
      runTime: Boolean(enabled) ? String(runTime) : null,
    },
  });
};

/** Appeal decision date: submission + N working days (risk helper, Mon-Fri UTC). */
export const appealDecisionDue = async (from: Date) =>
  addWorkingDays(from, Number(await getSetting('risk.appealDecisionWorkingDays')));

/**
 * `disposal:trip:updated` carries the rider view plus the message. It never
 * throws: if the view cannot be built the short legacy payload is sent.
 */
export const emitTripUpdate = async (riderId: string, trip: TripRow, message: string) => {
  try {
    const view = await riderTripView(trip);
    emitToUser(riderId, 'disposal:trip:updated', { ...view, tripId: trip.id, message });
  } catch (e) {
    console.error('Disposal trip view failed:', describeError(e));
    emitToUser(riderId, 'disposal:trip:updated', {
      tripId: trip.id,
      status: trip.status,
      flagSeverity: trip.flagSeverity ?? null,
      message,
    });
  }
};
