import { unset } from '../../utils/unset';
import httpStatus from 'http-status';
import prisma from '../../shared/prisma';
import AppError from '../../error/AppError';
import { Prisma } from '../../../generated/prisma';
import { getSetting } from '../settings/settings.service';
import { calculateDistance } from '../riders/rider.utils';
import { emitToRooms, emitToUser, REALTIME_MONITOR_ADMINS_ROOM } from '../../utils/socket';
import { notificationService } from '../notifications/notification.service';
import { JOB_EVENT, JobEventActorType } from '../jobEvents/jobEvent.constants';
import { riskHooks } from '../risk/risk.hooks';
import {
  LONG_TX_TIMEOUT_MS,
  recordJobEvent,
  recordNumberedJobEvents,
  transactionWithRetry,
} from '../jobEvents/jobEvent.service';
import { bookingServices } from '../bookings/booking.service';
import { announceVehicleFull, getRiderCapacity } from '../dispatch/dispatch.service';
import {
  onDisposalCleared,
  onDisposalFlagged,
  runHook,
} from '../dispatch/dispatch.hooks';
import { CHECK, TFlagSeverity, TRIP_STATUS } from './disposal.constants';
import { emitTripUpdate, riderTripView } from './disposal.rider';
import { TUpload, uploadEvidenceFile } from './disposal.upload';
import { assertIndependentDecider, closeAppealUpheld, isAppealOpen } from './disposal.appeal';

// P1-DSP-5: disposal trip (disposal-proof.md). One rider takes several
// collected and paid jobs to one approved site. Steps: start (state
// transfer_bound, offers stop) -> arrive (server-side geofence check, server
// time) -> evidence (photo, optional receipt; the system validates) ->
// verified, or flagged for review -> rider selects "Resume pickup" (complete),
// which completes the jobs. Pickup, payment, disposal verification and payout
// eligibility are separate job events (CD-62). A flag holds only the disputed
// amount: that hold is the ledger's job, reached through dispatch.hooks.

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
type TPoint = { coordinates?: unknown };

const coordsOf = (point: unknown): [number, number] | null => {
  const c = (point as TPoint | null)?.coordinates;
  if (!Array.isArray(c) || c.length !== 2) return null;
  const [lng, lat] = c.map(Number);
  return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null;
};

/** Metres between a GPS fix and a GeoJSON point. */
const metresBetween = (lat: number, lng: number, point: [number, number]) =>
  calculateDistance(lat, lng, point[1], point[0]) * 1000;

const OPEN_TRIP_STATUSES = [
  TRIP_STATUS.transferBound,
  TRIP_STATUS.atSite,
  TRIP_STATUS.flagged,
];

const actorOf = (type: JobEventActorType, id?: string) => ({ type, id });

// MA-6d0: the socket payload is the rider view (disposal.rider.ts), never raw rows.
const emitTrip = (
  riderId: string,
  trip: Parameters<typeof emitTripUpdate>[1],
  message: string,
) => emitTripUpdate(riderId, trip, message);

// ---- rider ---------------------------------------------------------------

export const startTrip = async (
  riderId: string,
  input: {
    bookingIds: string[];
    stationId: string;
    latitude?: number;
    longitude?: number;
  },
) => {
  const bookingIds = [...new Set(input.bookingIds)];
  // E2E-60: the four checks read together (one round trip instead of four).
  const [rider, open, station, bookings] = await Promise.all([
    prisma.user.findFirst({
      where: { id: riderId, role: 'rider', isDeleted: false },
      select: { id: true },
    }),
    prisma.disposalTrip.findFirst({
      where: { riderId, status: { in: OPEN_TRIP_STATUSES }, AND: [unset('resumedAt')] },
      select: { id: true },
    }),
    prisma.station.findFirst({
      where: { id: input.stationId, isDeleted: false },
    }),
    prisma.booking.findMany({
      where: { id: { in: bookingIds } },
      select: {
        id: true,
        userId: true,
        riderId: true,
        status: true,
        jobNumber: true,
        bagCount: true,
        binQuantity: true,
        disposalTripId: true,
      },
    }),
  ]);
  if (!rider) throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  if (open) {
    throw new AppError(
      httpStatus.CONFLICT,
      'You already have an open disposal trip; finish it first',
    );
  }
  if (!station || !coordsOf(station.location)) {
    throw new AppError(httpStatus.NOT_FOUND, 'Station not found');
  }
  if (bookings.length !== bookingIds.length) {
    throw new AppError(httpStatus.NOT_FOUND, 'A job was not found');
  }
  for (const b of bookings) {
    if (b.riderId !== riderId) {
      throw new AppError(httpStatus.FORBIDDEN, 'You are not assigned to every job');
    }
    if (b.status !== 'payment_collected') {
      throw new AppError(
        httpStatus.CONFLICT,
        `Job ${b.jobNumber ?? b.id} is not collected and paid (status ${b.status})`,
      );
    }
    if (b.disposalTripId) {
      throw new AppError(
        httpStatus.CONFLICT,
        `Job ${b.jobNumber ?? b.id} is already on a disposal trip`,
      );
    }
  }

  const radius =
    station.geofenceRadiusM ??
    Number(await getSetting('disposal.geofenceRadiusMeters'));
  const bagCount = bookings.reduce(
    (sum, b) => sum + Math.max(1, Number(b.bagCount ?? b.binQuantity ?? 1)),
    0,
  );
  // MA-2z, CD-49/CD-74: the trip load must fit the rider's effective limit.
  const capacity = await getRiderCapacity(riderId);
  if (bagCount > capacity.effectiveBags) {
    throw new AppError(
      httpStatus.UNPROCESSABLE_ENTITY,
      `These jobs have ${bagCount} bags; ${capacity.message} (limit ${capacity.effectiveBags})`,
      '',
      capacity.code,
    );
  }
  const now = new Date();

  const trip = await transactionWithRetry(async tx => {
    const created = await tx.disposalTrip.create({
      data: {
        riderId,
        stationId: station.id,
        zoneId: station.zoneId,
        status: TRIP_STATUS.transferBound,
        bookingIds,
        jobNumbers: bookings.map(b => b.jobNumber).filter((n): n is string => !!n),
        bagCount,
        startedAt: now,
        geofenceRadiusM: radius,
        ...(input.latitude !== undefined && input.longitude !== undefined
          ? {
              startLocation: {
                type: 'Point',
                coordinates: [input.longitude, input.latitude],
              },
            }
          : {}),
      },
    });
    // E2E-60: one guarded write for every job (it failed past the time limit
    // with four jobs at ten round trips each), which also numbers the two
    // events of each job; then one read back and one insert of the events.
    // Guarded: each job must still be collected and paid, with this rider.
    const { count } = await tx.booking.updateMany({
      where: {
        id: { in: bookingIds },
        riderId,
        status: 'payment_collected',
        AND: [unset('disposalTripId')],
      },
      data: {
        status: 'heading_to_station',
        headingToStationAt: now,
        stationId: station.id,
        disposalTripId: created.id,
        eventSeq: { increment: 2 },
      },
    });
    if (count !== bookingIds.length) {
      throw new AppError(httpStatus.CONFLICT, 'A job changed; refresh and try again');
    }
    const numbered = await tx.booking.findMany({
      where: { id: { in: bookingIds } },
      select: { id: true, eventSeq: true, jobNumber: true },
    });
    await recordNumberedJobEvents(
      tx,
      numbered,
      bookings.flatMap(b => [
        {
          bookingId: b.id,
          type: JOB_EVENT.headingToStation,
          fromStatus: 'payment_collected',
          toStatus: 'heading_to_station',
          actor: actorOf('rider', riderId),
          data: { stationId: station.id, tripId: created.id },
        },
        {
          bookingId: b.id,
          type: JOB_EVENT.disposalStarted,
          actor: actorOf('rider', riderId),
          data: {
            tripId: created.id,
            stationId: station.id,
            jobsOnTrip: bookingIds.length,
            geofenceRadiusM: radius,
          },
        },
      ]),
    );
    return created;
  }, { timeout: LONG_TX_TIMEOUT_MS });

  for (const b of bookings) {
    emitToUser(b.userId, 'booking:heading_to_station', {
      bookingId: b.id,
      riderId,
      userId: b.userId,
      stationId: station.id,
      status: 'heading_to_station',
      message: 'Your rider is now heading to the station.',
    });
  }
  return trip;
};

export const arriveAtSite = async (
  tripId: string,
  riderId: string,
  fix: { latitude: number; longitude: number; isMockLocation?: boolean },
) => {
  const trip = await prisma.disposalTrip.findUnique({ where: { id: tripId } });
  if (!trip || trip.riderId !== riderId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Trip not found');
  }
  if (trip.status !== TRIP_STATUS.transferBound) {
    throw new AppError(httpStatus.CONFLICT, `The trip is ${trip.status}`);
  }
  const station = await prisma.station.findUnique({ where: { id: trip.stationId } });
  const point = coordsOf(station?.location);
  if (!station || !point) {
    throw new AppError(httpStatus.NOT_FOUND, 'Station not found');
  }
  const distanceM = metresBetween(fix.latitude, fix.longitude, point);
  if (distanceM > trip.geofenceRadiusM) {
    throw new AppError(
      httpStatus.UNPROCESSABLE_ENTITY,
      `You are ${Math.round(distanceM)} m from ${station.name}; you must be within ${trip.geofenceRadiusM} m (OUTSIDE_GEOFENCE)`,
      '',
      'OUTSIDE_GEOFENCE',
    );
  }
  const now = new Date();
  const { count } = await prisma.disposalTrip.updateMany({
    where: { id: tripId, status: TRIP_STATUS.transferBound },
    data: {
      status: TRIP_STATUS.atSite,
      arrivedAt: now,
      arrivalLocation: {
        type: 'Point',
        coordinates: [fix.longitude, fix.latitude],
      },
      arrivalDistanceM: Math.round(distanceM * 10) / 10,
      // Recorded now, judged with the evidence.
      ...(fix.isMockLocation
        ? { validation: { arrivalMockLocation: true } as Prisma.InputJsonValue }
        : {}),
    },
  });
  if (count !== 1) throw new AppError(httpStatus.CONFLICT, 'The trip changed; refresh');
  const updated = await prisma.disposalTrip.findUniqueOrThrow({ where: { id: tripId } });
  await emitTrip(riderId, updated, 'Arrival recorded. Upload the disposal photo.');
  return updated;
};

/**
 * Photo (required) and receipt (optional) from the rider, with the GPS fix at
 * the time. The server stamps the time. The system then validates: complete
 * evidence taken inside the geofence, a plausible stay, a fresh arrival and no
 * mock location -> verified; anything else -> flagged (minor) for Compliance.
 */
export const submitEvidence = async (
  tripId: string,
  riderId: string,
  files: { photo?: TUpload; receipt?: TUpload },
  fix: {
    latitude: number;
    longitude: number;
    isMockLocation?: boolean;
    /** Device time the photo was taken (ISO 8601). */
    capturedAt?: string;
    /** Device clock when the upload was sent (ISO 8601). */
    deviceTime?: string;
  },
) => {
  const trip = await prisma.disposalTrip.findUnique({ where: { id: tripId } });
  if (!trip || trip.riderId !== riderId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Trip not found');
  }
  if (trip.status !== TRIP_STATUS.atSite || !trip.arrivedAt) {
    throw new AppError(
      httpStatus.CONFLICT,
      'Arrive at the site first (the trip must be at_site)',
    );
  }
  if (!files.photo) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The disposal photo is required');
  }
  const station = await prisma.station.findUnique({ where: { id: trip.stationId } });
  const point = coordsOf(station?.location);
  if (!station || !point) {
    throw new AppError(httpStatus.NOT_FOUND, 'Station not found');
  }

  const [minDwell, maxAgeMin, maxSkewS] = await Promise.all([
    getSetting('disposal.minDwellSeconds'),
    getSetting('disposal.maxArrivalAgeMinutes'),
    getSetting('disposal.maxClockSkewSeconds'),
  ]);
  const photoUrl = await uploadEvidenceFile(tripId, 'photo', files.photo);
  const receiptUrl = files.receipt
    ? await uploadEvidenceFile(tripId, 'receipt', files.receipt)
    : null;

  const now = new Date();
  const distanceM = metresBetween(fix.latitude, fix.longitude, point);
  const dwellSeconds = Math.round((now.getTime() - trip.arrivedAt.getTime()) / 1000);
  const failed: string[] = [];
  if (distanceM > trip.geofenceRadiusM) failed.push(CHECK.outsideGeofenceAtPhoto);
  const arrivalMock =
    (trip.validation as { arrivalMockLocation?: boolean } | null)
      ?.arrivalMockLocation === true;
  const mock = !!fix.isMockLocation || arrivalMock;

  // CD-75: all timing is measured from the server-recorded arrival. The
  // device clock offset (server now - device time at upload) corrects the
  // device capture time; a device time is only trusted within the skew limit.
  const deviceTimeMs = fix.deviceTime ? Date.parse(fix.deviceTime) : NaN;
  const capturedMs = fix.capturedAt ? Date.parse(fix.capturedAt) : NaN;
  const offsetMs = Number.isFinite(deviceTimeMs) ? now.getTime() - deviceTimeMs : null;
  const deviceClockOffsetS = offsetMs === null ? null : Math.round(offsetMs / 1000);
  const correctedCaptureMs =
    offsetMs !== null && Number.isFinite(capturedMs) ? capturedMs + offsetMs : null;
  const windowStart = trip.arrivedAt.getTime() + Number(minDwell) * 1000;
  const windowEnd = trip.arrivedAt.getTime() + Number(maxAgeMin) * 60_000;

  if (dwellSeconds < Number(minDwell)) failed.push(CHECK.shortDwell);
  if (dwellSeconds > Number(maxAgeMin) * 60) {
    const capturedOnTime =
      correctedCaptureMs !== null &&
      correctedCaptureMs >= windowStart &&
      correctedCaptureMs <= windowEnd &&
      distanceM <= trip.geofenceRadiusM &&
      !mock &&
      deviceClockOffsetS !== null &&
      Math.abs(deviceClockOffsetS) <= Number(maxSkewS);
    failed.push(capturedOnTime ? CHECK.lateUploadCapturedOnTime : CHECK.lateEvidence);
  }
  if (mock) failed.push(CHECK.mockLocation);

  const validation = {
    checkedAt: now.toISOString(),
    distanceAtPhotoM: Math.round(distanceM * 10) / 10,
    dwellSeconds,
    deviceClockOffsetS,
    photoCapturedAt:
      correctedCaptureMs !== null ? new Date(correctedCaptureMs).toISOString() : null,
    receiptProvided: !!receiptUrl,
    failed,
  } as Prisma.InputJsonValue;
  const ok = failed.length === 0;
  const reviewMinutes = Number(await getSetting('disposal.minorFlagReviewMinutes'));

  const outcome = await transactionWithRetry(async tx => {
    const { count } = await tx.disposalTrip.updateMany({
      where: { id: tripId, status: TRIP_STATUS.atSite },
      data: {
        photoUrl,
        photoAt: now,
        photoUploadedAt: now,
        photoCapturedAt: correctedCaptureMs !== null ? new Date(correctedCaptureMs) : null,
        photoLocation: {
          type: 'Point',
          coordinates: [fix.longitude, fix.latitude],
        },
        deviceClockOffsetS,
        ...(receiptUrl ? { receiptUrl, receiptAt: now } : {}),
        validation,
        ...(ok
          ? { status: TRIP_STATUS.verified, verifiedAt: now, verifiedBy: 'system' }
          : {
              status: TRIP_STATUS.flagged,
              flagSeverity: 'minor',
              flagReason: `Flagged for review by automatic checks: ${failed.join(', ')}`,
              flaggedAt: now,
              reviewDueAt: new Date(now.getTime() + reviewMinutes * 60_000),
            }),
      },
    });
    if (count !== 1) return false;
    for (const bookingId of trip.bookingIds) {
      await recordJobEvent(tx, {
        bookingId,
        type: ok ? JOB_EVENT.disposalVerified : JOB_EVENT.disposalFlagged,
        actor: { type: 'system' },
        reason: ok ? null : `Flagged for review by automatic checks: ${failed.join(', ')}`,
        data: { tripId, failed, severity: ok ? null : 'minor', source: 'system' },
      });
      if (ok) await recordPayoutEligibility(tx, bookingId, tripId, 'disposal_verified');
    }
    return true;
  }, { timeout: LONG_TX_TIMEOUT_MS });
  if (!outcome) throw new AppError(httpStatus.CONFLICT, 'The trip changed; refresh');

  // E2E-39: a trip that carried a flag before (cleared without evidence) is
  // released again here; the release is idempotent, so a hold that an earlier
  // failed release left behind cannot outlive the verification.
  if (ok && trip.flaggedAt) {
    for (const bookingId of trip.bookingIds) {
      await runHook('onDisposalCleared', () =>
        onDisposalCleared(bookingId, tripId, 'verified by automatic checks'),
      );
    }
  }

  const updated = await prisma.disposalTrip.findUniqueOrThrow({ where: { id: tripId } });
  await emitTrip(
    riderId,
    updated,
    ok
      ? 'Disposal verified. You can resume pickup.'
      : 'Your disposal was sent for review. You can resume pickup unless Compliance blocks it.',
  );
  if (!ok) {
    // P2-RSK-1: risk alert from the automatic checks (never throws).
    void riskHooks.onDisposalFlagged({ riderId, tripId, bookingIds: trip.bookingIds, failed });
    emitToRooms([REALTIME_MONITOR_ADMINS_ROOM], 'disposal:trip:flagged', {
      tripId,
      riderId,
      severity: 'minor',
      failed,
      reviewDueAt: updated.reviewDueAt?.toISOString() ?? null,
    });
  }
  return updated;
};

/**
 * "Resume pickup": allowed once the disposal is verified, or flagged only
 * minor (soft); a serious (hard) flag blocks until Compliance clears it.
 * Completes every job of the trip.
 */
export const resumePickup = async (tripId: string, riderId: string) => {
  const trip = await prisma.disposalTrip.findUnique({ where: { id: tripId } });
  if (!trip || trip.riderId !== riderId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Trip not found');
  }
  const soft =
    trip.status === TRIP_STATUS.flagged && trip.flagSeverity === 'minor';
  if (trip.status !== TRIP_STATUS.verified && !soft) {
    throw new AppError(
      httpStatus.CONFLICT,
      trip.status === TRIP_STATUS.flagged || trip.status === TRIP_STATUS.rejected
        ? 'This disposal is blocked until Compliance reviews it'
        : 'Finish the disposal first (arrive and upload the photo)',
    );
  }
  const completed: string[] = [];
  for (const bookingId of trip.bookingIds) {
    const job = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: { status: true },
    });
    if (job?.status === 'completed') continue; // retry after a partial run
    await bookingServices.markCompleted(bookingId, riderId, tripId);
    completed.push(bookingId);
  }
  await prisma.disposalTrip.updateMany({
    where: { id: tripId, AND: [unset('resumedAt')] },
    data: { resumedAt: new Date() },
  });
  // CD-74: emptying the vehicle at the site clears "vehicle full".
  const cleared = await prisma.user.updateMany({
    where: { id: riderId, vehicleFullAt: { not: null } },
    data: { vehicleFullAt: null, riderStateChangedAt: new Date() },
  });
  if (cleared.count > 0) await announceVehicleFull(riderId, false);
  const updated = await prisma.disposalTrip.findUniqueOrThrow({ where: { id: tripId } });
  return { trip: updated, completedBookingIds: completed };
};

// MA-2z: a verified trip stays "active" until the rider resumes pickup
// (resumedAt is set), so the app can still show "Resume pickup". MA-6d0: the
// answer is the rider view (review state, jobs with held amounts, appeal).
export const getMyActiveTrip = async (riderId: string) => {
  const trip = await prisma.disposalTrip.findFirst({
    where: {
      riderId,
      status: { in: [...OPEN_TRIP_STATUSES, TRIP_STATUS.verified] },
      AND: [unset('resumedAt')],
    },
    orderBy: { startedAt: 'desc' },
  });
  return trip ? riderTripView(trip) : null;
};

/** MA-2z: one of the rider's own trips (same shape as the active view). */
export const getMyTrip = async (tripId: string, riderId: string) => {
  const trip = await prisma.disposalTrip.findUnique({ where: { id: tripId } });
  if (!trip || trip.riderId !== riderId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Trip not found');
  }
  return riderTripView(trip);
};

// ---- staff ---------------------------------------------------------------

export type TTripQuery = {
  status?: string;
  riderId?: string;
  stationId?: string;
  severity?: string;
  overdue?: string | boolean;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
};

export const listTrips = async (query: TTripQuery) => {
  const page = Math.max(1, Number(query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(query.limit ?? 20)));
  const where: Prisma.DisposalTripWhereInput = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.riderId ? { riderId: query.riderId } : {}),
    ...(query.stationId ? { stationId: query.stationId } : {}),
    ...(query.severity ? { flagSeverity: query.severity } : {}),
    ...(String(query.overdue) === 'true'
      ? { status: TRIP_STATUS.flagged, reviewDueAt: { lt: new Date() } }
      : {}),
    ...(query.from || query.to
      ? {
          createdAt: {
            ...(query.from ? { gte: new Date(query.from) } : {}),
            ...(query.to ? { lte: new Date(query.to) } : {}),
          },
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.disposalTrip.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.disposalTrip.count({ where }),
  ]);
  const [riders, stations] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map(r => r.riderId))] } },
      select: { id: true, name: true, phoneNumber: true },
    }),
    prisma.station.findMany({
      where: { id: { in: [...new Set(rows.map(r => r.stationId))] } },
      select: { id: true, name: true },
    }),
  ]);
  const riderById = new Map(riders.map(r => [r.id, r]));
  const stationById = new Map(stations.map(s => [s.id, s]));
  return {
    data: rows.map(r => ({
      ...r,
      rider: riderById.get(r.riderId) ?? null,
      station: stationById.get(r.stationId) ?? null,
    })),
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
  };
};

export const getTrip = async (tripId: string) => {
  const trip = await prisma.disposalTrip.findUnique({ where: { id: tripId } });
  if (!trip) throw new AppError(httpStatus.NOT_FOUND, 'Trip not found');
  const [rider, station, bookings, extraEvidence] = await Promise.all([
    prisma.user.findUnique({
      where: { id: trip.riderId },
      select: { id: true, name: true, phoneNumber: true },
    }),
    prisma.station.findUnique({ where: { id: trip.stationId } }),
    prisma.booking.findMany({
      where: { id: { in: trip.bookingIds } },
      select: {
        id: true,
        jobNumber: true,
        status: true,
        bagCount: true,
        binQuantity: true,
        price: true,
        paymentMethod: true,
      },
    }),
    prisma.disposalTripEvidence.findMany({
      where: { tripId: trip.id },
      orderBy: { createdAt: 'asc' },
      take: 50,
    }),
  ]);
  return { ...trip, rider, station, bookings, extraEvidence };
};

/** job.payout_eligible: no compliance hold remains on this job (CD-62). */
const recordPayoutEligibility = (
  tx: Tx,
  bookingId: string,
  tripId: string,
  basis: string,
) =>
  recordJobEvent(tx, {
    bookingId,
    type: JOB_EVENT.payoutEligible,
    actor: { type: 'system' },
    data: { tripId, basis },
  });

/**
 * E2E-39: clears a flag raised before any evidence. The trip is NOT verified
 * (no photo, no disposal.verified event, no payout-eligible event): it goes
 * back to `at_site` and the rider uploads the evidence, which is then checked
 * as usual. Holds made by the flag are released through the same hook as any
 * cleared flag.
 */
const clearFlagWithoutEvidence = async (
  trip: NonNullable<Awaited<ReturnType<typeof prisma.disposalTrip.findUnique>>>,
  staffId: string,
  note: string,
) => {
  assertIndependentDecider(trip, staffId);
  const appealOpen = isAppealOpen(trip);
  const now = new Date();
  const done = await transactionWithRetry(async tx => {
    const { count } = await tx.disposalTrip.updateMany({
      where: { id: trip.id, status: TRIP_STATUS.flagged, AND: [unset('photoUrl')] },
      data: {
        status: TRIP_STATUS.atSite,
        flagSeverity: null,
        flaggedById: null,
        disputedAmountPesewas: null,
        reviewDueAt: null,
        ...(appealOpen ? { appealOutcome: 'upheld', appealDecidedAt: now } : {}),
      },
    });
    if (count !== 1) return false;
    for (const bookingId of trip.bookingIds) {
      await recordJobEvent(tx, {
        bookingId,
        type: JOB_EVENT.disposalCleared,
        actor: actorOf('staff', staffId),
        reason: note,
        data: { tripId: trip.id, basis: 'flag_before_evidence' },
      });
    }
    return true;
  }, { timeout: LONG_TX_TIMEOUT_MS });
  if (!done) throw new AppError(httpStatus.CONFLICT, 'The trip changed; refresh');
  for (const bookingId of trip.bookingIds) {
    await runHook('onDisposalCleared', () => onDisposalCleared(bookingId, trip.id, note));
  }
  if (appealOpen) await closeAppealUpheld(trip, staffId, note);
  const updated = await prisma.disposalTrip.findUniqueOrThrow({ where: { id: trip.id } });
  await emitTrip(
    trip.riderId,
    updated,
    'The review was cleared. Take the disposal photo to finish this trip.',
  );
  return updated;
};

/** Compliance accepts the evidence (or clears a flag). */
export const verifyTrip = async (tripId: string, staffId: string, note: string) => {
  const trip = await prisma.disposalTrip.findUnique({ where: { id: tripId } });
  if (!trip) throw new AppError(httpStatus.NOT_FOUND, 'Trip not found');
  if (trip.status === TRIP_STATUS.verified) return trip; // idempotent
  if (trip.status !== TRIP_STATUS.flagged && trip.status !== TRIP_STATUS.atSite) {
    throw new AppError(httpStatus.CONFLICT, `The trip is ${trip.status}`);
  }
  // E2E-39: a trip flagged before its photo (possible before the flag rule
  // above) is cleared back to at_site, so the rider can upload the evidence.
  if (!trip.photoUrl && trip.status === TRIP_STATUS.flagged) {
    return clearFlagWithoutEvidence(trip, staffId, note);
  }
  if (!trip.photoUrl) {
    throw new AppError(httpStatus.CONFLICT, 'The trip has no disposal photo yet');
  }
  const wasFlagged = trip.status === TRIP_STATUS.flagged;
  // MA-6d0: clearing a flag under appeal upholds the appeal for the rider; the
  // decider must not be the person who raised the flag (CD-25, provisional).
  assertIndependentDecider(trip, staffId);
  const appealOpen = wasFlagged && isAppealOpen(trip);
  const now = new Date();
  const done = await transactionWithRetry(async tx => {
    const { count } = await tx.disposalTrip.updateMany({
      where: { id: tripId, status: trip.status },
      data: {
        status: TRIP_STATUS.verified,
        verifiedAt: now,
        verifiedBy: staffId,
        flagSeverity: null,
        disputedAmountPesewas: null,
        reviewDueAt: null,
        ...(appealOpen ? { appealOutcome: 'upheld', appealDecidedAt: now } : {}),
      },
    });
    if (count !== 1) return false;
    for (const bookingId of trip.bookingIds) {
      if (wasFlagged) {
        await recordJobEvent(tx, {
          bookingId,
          type: JOB_EVENT.disposalCleared,
          actor: actorOf('staff', staffId),
          reason: note,
          data: { tripId },
        });
      }
      await recordJobEvent(tx, {
        bookingId,
        type: JOB_EVENT.disposalVerified,
        actor: actorOf('staff', staffId),
        reason: note,
        data: { tripId, source: 'staff' },
      });
      await recordPayoutEligibility(tx, bookingId, tripId, 'disposal_verified');
    }
    return true;
  }, { timeout: LONG_TX_TIMEOUT_MS });
  if (!done) throw new AppError(httpStatus.CONFLICT, 'The trip changed; refresh');
  // Also for a trip flagged earlier and cleared without evidence (E2E-39): the
  // release is idempotent and does nothing when no amount is held.
  if (wasFlagged || trip.flaggedAt) {
    for (const bookingId of trip.bookingIds) {
      await runHook('onDisposalCleared', () => onDisposalCleared(bookingId, tripId, note));
    }
  }
  if (appealOpen) await closeAppealUpheld(trip, staffId, note);
  const updated = await prisma.disposalTrip.findUniqueOrThrow({ where: { id: tripId } });
  await emitTrip(trip.riderId, updated, 'Disposal verified. You can resume pickup.');
  return updated;
};

/**
 * Compliance flags a trip. `minor` (soft): the rider may resume, reviewed in
 * parallel (15 min target). `serious` (hard): the rider is blocked from
 * resuming (one business day target). Only the disputed amount is held
 * (CD-62): `disputes` names the jobs and the amount to hold; the hold itself
 * is made by the ledger through onDisposalFlagged.
 */
export const flagTrip = async (
  tripId: string,
  staffId: string,
  input: {
    severity: TFlagSeverity;
    reason: string;
    disputes?: { bookingId: string; amountPesewas: number }[];
  },
) => {
  const trip = await prisma.disposalTrip.findUnique({ where: { id: tripId } });
  if (!trip) throw new AppError(httpStatus.NOT_FOUND, 'Trip not found');
  if (trip.status === TRIP_STATUS.transferBound) {
    throw new AppError(httpStatus.CONFLICT, 'The rider has not arrived at the site yet');
  }
  // E2E-39 (disposal-proof.md section 2: evidence, then validation, then the
  // flag): a trip without its disposal photo cannot be flagged, or the review
  // could never be cleared.
  if (!trip.photoUrl) {
    throw new AppError(
      httpStatus.CONFLICT,
      'The rider has not uploaded the disposal photo yet; a trip can be flagged after the evidence arrives',
      '',
      'EVIDENCE_REQUIRED',
    );
  }
  const disputes = input.disputes ?? [];
  for (const d of disputes) {
    if (!trip.bookingIds.includes(d.bookingId)) {
      throw new AppError(httpStatus.BAD_REQUEST, `Job ${d.bookingId} is not on this trip`);
    }
  }
  const targets = disputes.length ? disputes.map(d => d.bookingId) : trip.bookingIds;
  const amountOf = (bookingId: string) =>
    disputes.find(d => d.bookingId === bookingId)?.amountPesewas ?? null;
  const now = new Date();
  const reviewMinutes = Number(
    await getSetting(
      input.severity === 'serious'
        ? 'disposal.seriousFlagReviewMinutes'
        : 'disposal.minorFlagReviewMinutes',
    ),
  );
  const totalDisputed = disputes.reduce((sum, d) => sum + d.amountPesewas, 0);

  const done = await transactionWithRetry(async tx => {
    const { count } = await tx.disposalTrip.updateMany({
      where: { id: tripId, status: { in: [TRIP_STATUS.atSite, TRIP_STATUS.verified, TRIP_STATUS.flagged] } },
      data: {
        status: TRIP_STATUS.flagged,
        flagSeverity: input.severity,
        flagReason: input.reason,
        flaggedById: staffId,
        flaggedAt: now,
        disputedAmountPesewas: disputes.length ? totalDisputed : null,
        reviewDueAt: new Date(now.getTime() + reviewMinutes * 60_000),
        verifiedAt: null,
        verifiedBy: null,
      },
    });
    if (count !== 1) return false;
    for (const bookingId of targets) {
      await recordJobEvent(tx, {
        bookingId,
        type: JOB_EVENT.disposalFlagged,
        actor: actorOf('staff', staffId),
        reason: input.reason,
        data: {
          tripId,
          severity: input.severity,
          disputedAmountPesewas: amountOf(bookingId),
          source: 'staff',
        },
      });
    }
    return true;
  }, { timeout: LONG_TX_TIMEOUT_MS });
  if (!done) throw new AppError(httpStatus.CONFLICT, 'The trip changed; refresh');
  for (const bookingId of targets) {
    await runHook('onDisposalFlagged', () =>
      onDisposalFlagged(bookingId, tripId, input.reason, amountOf(bookingId)),
    );
  }
  const updated = await prisma.disposalTrip.findUniqueOrThrow({ where: { id: tripId } });
  const blocked = input.severity === 'serious';
  await emitTrip(
    trip.riderId,
    updated,
    blocked
      ? 'Your disposal is under review. You cannot resume pickup until it is cleared.'
      : 'Your disposal is being reviewed.',
  );
  await notificationService
    .createNotificationForUser({
      userId: trip.riderId,
      type: 'disposal_flagged',
      title: 'Disposal Under Review',
      message: blocked
        ? 'Compliance is reviewing your disposal. You cannot resume pickup until it is cleared.'
        : 'Compliance is reviewing your disposal.',
      data: { tripId, severity: input.severity },
    })
    .catch(error => console.error('Notification failed:', (error as Error)?.name));
  return updated;
};

export const disposalServices = {
  startTrip,
  arriveAtSite,
  submitEvidence,
  resumePickup,
  getMyActiveTrip,
  getMyTrip,
  listTrips,
  getTrip,
  verifyTrip,
  flagTrip,
};
