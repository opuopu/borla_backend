import httpStatus from 'http-status';
import prisma from '../../shared/prisma';
import AppError from '../../error/AppError';
import { describeError } from '../../utils/safeLog';
import { getSetting } from '../settings/settings.service';
import { audit } from '../audit/audit.service';
import { notificationService } from '../notifications/notification.service';
import { appealDeadline } from '../risk/risk.measures.rules';
import { Access } from '../access/access.service';
import { CASE_EVENT } from '../supportCases/supportCase.constants';
import {
  addEvent,
  initialDue,
  moveStatus,
  newCaseNumber,
} from '../supportCases/supportCase.service';
import { autoAssignSafe } from '../supportCases/supportCase.assign';
import { supportTaskServices, teamMembers } from '../supportCases/supportCase.tasks.service';
import {
  APPEAL_CATEGORY,
  APPEAL_ERROR,
  APPEAL_OUTCOME_UPHELD,
  MAX_APPEAL_PHOTOS,
  MAX_EXTRA_EVIDENCE,
  TRIP_STATUS,
} from './disposal.constants';
import { appealDecisionDue, emitTripUpdate, hasAppealForCurrentFlag } from './disposal.rider';
import { TUpload, uploadEvidenceFile } from './disposal.upload';
import { unset } from '../../utils/unset';

// MA-6d0 (CD-25, CD-59, disposal-proof.md section 7): the rider's side of a
// disposal review. Extra photos while flagged, and an appeal that becomes a
// support case (category disposal) plus a Compliance task (compliance_minor or
// compliance_serious, P2-SUP-5). Nothing here posts money or clears a flag.

const FLAGGED_STATUSES = [TRIP_STATUS.flagged, TRIP_STATUS.rejected];
const STALE_CLAIM_MS = 2 * 60_000;

const conflict = (message: string, code: string) =>
  new AppError(httpStatus.CONFLICT, message, '', code);

const loadOwnTrip = async (tripId: string, riderId: string) => {
  const trip = await prisma.disposalTrip.findUnique({ where: { id: tripId } });
  if (!trip || trip.riderId !== riderId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Trip not found');
  }
  return trip;
};

/** A system-side actor for the Compliance task (the rider's appeal creates it). */
const SYSTEM_ACCESS = (userId: string): Access => ({
  userId,
  role: 'rider',
  profiles: [],
  permissions: new Set<string>(),
  zoneIds: null,
  isFounder: false,
  isFounderDeputy: false,
  legacy: false,
});

const tellCompliance = async (
  type: string,
  title: string,
  message: string,
  data: Record<string, unknown>,
) => {
  try {
    const ids = await teamMembers('compliance');
    if (!ids.length) return;
    await notificationService.createNotificationForUsers(ids, { type, title, message, data } as never);
  } catch (e) {
    console.error('Disposal notification failed:', describeError(e));
  }
};

// ---- extra evidence (flagged trip) ----------------------------------------------

/**
 * "Add a new photo" on a flagged trip. Provisional rule: the photo is kept as
 * extra evidence for Compliance; it never clears a flag, releases a hold or
 * replaces the original photo, and a system (minor) flag stays for staff review.
 */
export const addExtraEvidence = async (
  tripId: string,
  riderId: string,
  photo: TUpload | undefined,
  fix: { latitude: number; longitude: number; isMockLocation?: boolean; capturedAt?: string },
) => {
  const trip = await loadOwnTrip(tripId, riderId);
  if (trip.status !== TRIP_STATUS.flagged) {
    throw conflict('Extra photos can only be added while the disposal is under review', APPEAL_ERROR.notFlagged);
  }
  if (!photo) throw new AppError(httpStatus.BAD_REQUEST, 'A photo is required');
  const count = await prisma.disposalTripEvidence.count({ where: { tripId, kind: 'extra' } });
  if (count >= MAX_EXTRA_EVIDENCE) {
    throw conflict(`You can add up to ${MAX_EXTRA_EVIDENCE} extra photos`, APPEAL_ERROR.extraEvidenceLimit);
  }
  const url = await uploadEvidenceFile(tripId, 'extra', photo);
  const capturedMs = fix.capturedAt ? Date.parse(fix.capturedAt) : NaN;
  const row = await prisma.disposalTripEvidence.create({
    data: {
      tripId,
      riderId,
      kind: 'extra',
      url,
      location: { type: 'Point', coordinates: [fix.longitude, fix.latitude] },
      isMockLocation: !!fix.isMockLocation,
      capturedAt: Number.isFinite(capturedMs) ? new Date(capturedMs) : null,
    },
  });
  await audit
    .record({
      actorId: riderId,
      actorRole: 'rider',
      action: 'disposal.extra_evidence_added',
      entityType: 'disposal_trip',
      entityId: tripId,
      after: { evidenceId: row.id },
    })
    .catch(e => console.error('Disposal audit failed:', describeError(e)));
  await tellCompliance(
    'disposal_extra_evidence',
    'New photo on a flagged disposal',
    'A rider added a photo to a disposal under review.',
    { tripId, evidenceId: row.id },
  );
  await emitTripUpdate(riderId, trip, 'Your new photo was sent to Compliance. The review continues.');
  return { id: row.id, url, addedAt: row.createdAt };
};

// ---- appeal ---------------------------------------------------------------------

/**
 * The rider appeals a flag (or a rejection) within `risk.appealWindowDays` of
 * the flag, once per flag. Creates the support case and the Compliance task.
 */
export const submitAppeal = async (
  tripId: string,
  riderId: string,
  input: { statement: string; bookingId?: string },
  photos: TUpload[],
) => {
  const trip = await loadOwnTrip(tripId, riderId);
  if (!FLAGGED_STATUSES.includes(trip.status as never)) {
    throw conflict('Only a flagged or rejected disposal can be appealed', APPEAL_ERROR.notFlagged);
  }
  // E2E-38: a claim that never got its case (a failed attempt whose give-back
  // did not run) is stale after 2 minutes and may be taken again.
  const staleClaim =
    !!trip.appealedAt &&
    !trip.appealCaseId &&
    Date.now() - trip.appealedAt.getTime() > STALE_CLAIM_MS;
  if (hasAppealForCurrentFlag(trip) && !staleClaim) {
    throw conflict('You already have an appeal for this disposal', APPEAL_ERROR.alreadyOpen);
  }
  if (input.bookingId && !trip.bookingIds.includes(input.bookingId)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'That job is not on this trip');
  }
  if (photos.length > MAX_APPEAL_PHOTOS) {
    throw new AppError(httpStatus.BAD_REQUEST, `Attach up to ${MAX_APPEAL_PHOTOS} photos`);
  }
  const windowDays = Number(await getSetting('risk.appealWindowDays'));
  const flaggedAt = trip.flaggedAt ?? trip.updatedAt;
  const now = new Date();
  if (now.getTime() >= appealDeadline(flaggedAt, windowDays).getTime()) {
    throw conflict(`The ${windowDays}-day appeal window has passed; contact support`, APPEAL_ERROR.windowClosed);
  }

  // E2E-38: store the photos first, so a failed upload never uses up the one
  // appeal of this flag.
  const urls: string[] = [];
  for (const photo of photos) urls.push(await uploadEvidenceFile(tripId, 'appeal', photo));

  // Claim the one appeal of this flag with a conditional update.
  const dueAt = await appealDecisionDue(now);
  const { count } = await prisma.disposalTrip.updateMany({
    where: {
      id: tripId,
      status: { in: [...FLAGGED_STATUSES] },
      OR: [
        { appealedAt: null },
        { appealedAt: { isSet: false } },
        ...(trip.flaggedAt ? [{ appealedAt: { lt: trip.flaggedAt } }] : []),
        ...(staleClaim ? [{ appealedAt: trip.appealedAt, AND: [unset('appealCaseId')] }] : []),
      ],
    },
    // A new claim starts clean: the outcome and case of an earlier flag's
    // appeal must not count for this one (independent decider, CD-25).
    data: {
      appealedAt: now,
      appealDueAt: dueAt,
      appealOutcome: null,
      appealDecidedAt: null,
      appealCaseId: null,
    },
  });
  if (count !== 1) {
    throw conflict('You already have an appeal for this disposal', APPEAL_ERROR.alreadyOpen);
  }

  try {
    const jobIds = input.bookingId ? [input.bookingId] : trip.bookingIds;
    const linked = await prisma.booking.findMany({
      where: { id: { in: jobIds } },
      select: { id: true, jobNumber: true },
    });
    const first = linked.find(b => b.id === jobIds[0]) ?? linked[0];
    const serious = trip.flagSeverity === 'serious' || trip.status === TRIP_STATUS.rejected;
    const priority = serious ? 'high' : 'normal';

    let supportCase: Awaited<ReturnType<typeof prisma.supportCase.create>> | null = null;
    for (let attempt = 1; !supportCase; attempt++) {
      try {
        supportCase = await prisma.supportCase.create({
          data: {
            ...(await initialDue(now, priority)),
            caseNumber: newCaseNumber(),
            requesterId: riderId,
            requesterRole: 'rider',
            zoneId: trip.zoneId ?? null,
            channel: 'in_app',
            category: APPEAL_CATEGORY,
            priority,
            bookingId: first?.id ?? null,
            jobNumber: first?.jobNumber ?? null,
            bookingIds: jobIds.filter(id => id !== first?.id),
            subject: `Disposal appeal${first?.jobNumber ? ` (job ${first.jobNumber})` : ''}`,
          },
        });
      } catch (e) {
        if ((e as { code?: string })?.code === 'P2002' && attempt < 3) continue;
        throw e;
      }
    }
    await addEvent(
      supportCase.id,
      CASE_EVENT.created,
      { userId: riderId, role: 'rider' },
      input.statement,
      { source: 'disposal_appeal', tripId, severity: serious ? 'serious' : 'minor', photos: urls },
    );
    // Link the case only while this claim still stands.
    await prisma.disposalTrip.updateMany({
      where: { id: tripId, appealedAt: now },
      data: { appealCaseId: supportCase.id },
    });
    if (urls.length) {
      await prisma.disposalTripEvidence.createMany({
        data: urls.map(url => ({ tripId, riderId, kind: 'appeal', url, caseId: supportCase.id })),
      });
    }
    await audit
      .record({
        actorId: riderId,
        actorRole: 'rider',
        action: 'disposal.appeal_submitted',
        entityType: 'disposal_trip',
        entityId: tripId,
        after: { caseId: supportCase.id, dueAt },
      })
      .catch(e => console.error('Disposal audit failed:', describeError(e)));

    // Agent assignment and the Compliance task never undo the appeal.
    await autoAssignSafe(supportCase.id);
    try {
      await supportTaskServices.createTask(
        supportCase.id,
        {
          type: serious ? 'compliance_serious' : 'compliance_minor',
          note: `Review the rider's appeal of disposal trip ${tripId}. Clearing the flag closes the appeal for the rider.`,
        },
        { userId: riderId, role: 'rider' },
        SYSTEM_ACCESS(riderId),
      );
    } catch (e) {
      console.error('Disposal appeal task failed:', describeError(e));
    }

    const updated = await prisma.disposalTrip.findUniqueOrThrow({ where: { id: tripId } });
    await emitTripUpdate(riderId, updated, 'Your appeal was received. We will decide within the time shown.');
    return {
      caseId: supportCase.id,
      caseNumber: supportCase.caseNumber,
      status: 'under_review',
      submittedAt: now,
      decisionDueAt: dueAt,
    };
  } catch (e) {
    // Give the rider their one appeal back; nothing else was committed.
    await prisma.disposalTrip
      .updateMany({
        // A never-written appealCaseId is "missing", not null (E2E-38).
        where: {
          id: tripId,
          appealedAt: now,
          AND: [unset('appealCaseId')],
        },
        data: {
          appealedAt: trip.appealedAt ?? null,
          appealDueAt: trip.appealDueAt ?? null,
          appealOutcome: trip.appealOutcome ?? null,
          appealDecidedAt: trip.appealDecidedAt ?? null,
          appealCaseId: trip.appealCaseId ?? null,
        },
      })
      .catch(() => undefined);
    throw e;
  }
};

// ---- decision (staff clear the flag) ---------------------------------------------

/**
 * CD-25/CD-59 independence, provisional: the decider of an appealed flag must
 * not be the staff member who raised that flag. (The full rule, the Operations
 * Manager decides and an independent manager when the OPM made the original
 * decision, is not enforced on this path: documented gap.)
 */
export const assertIndependentDecider = (
  trip: {
    appealCaseId?: string | null;
    appealedAt?: Date | null;
    appealOutcome?: string | null;
    flaggedAt?: Date | null;
    flaggedById?: string | null;
  },
  staffId: string,
) => {
  // E2E-38: a claim that never got its case is not an appeal.
  if (!trip.appealCaseId || !hasAppealForCurrentFlag(trip) || trip.appealOutcome) return;
  if (trip.flaggedById && trip.flaggedById === staffId) {
    throw conflict(
      'This flag is under appeal; a different person must decide it',
      APPEAL_ERROR.independentDecider,
    );
  }
};

export const isAppealOpen = (trip: {
  appealCaseId?: string | null;
  appealedAt?: Date | null;
  appealOutcome?: string | null;
  flaggedAt?: Date | null;
}) => !!trip.appealCaseId && hasAppealForCurrentFlag(trip) && !trip.appealOutcome;

/**
 * Compliance cleared the flag of an appealed trip: the appeal is upheld for the
 * rider. Finishes the Compliance task(s), resolves the case and tells the rider.
 * Best effort: the trip is already verified (the outcome was stored with it).
 */
export const closeAppealUpheld = async (
  trip: { id: string; riderId: string; appealCaseId?: string | null },
  staffId: string,
  note: string,
) => {
  if (!trip.appealCaseId) return;
  try {
    const now = new Date();
    await prisma.supportCaseTask.updateMany({
      where: { caseId: trip.appealCaseId, status: { in: ['open', 'acknowledged'] } },
      data: { status: 'completed', completedAt: now, completedById: staffId, resultNote: note },
    });
    const c = await prisma.supportCase.findUnique({ where: { id: trip.appealCaseId } });
    if (c && c.status !== 'resolved' && c.status !== 'closed') {
      await moveStatus(c.id, c.status as never, 'resolved', c);
      await addEvent(c.id, CASE_EVENT.status, { userId: staffId, role: 'staff' }, note, {
        from: c.status,
        to: 'resolved',
        outcome: APPEAL_OUTCOME_UPHELD,
        source: 'disposal_appeal',
      });
    }
  } catch (e) {
    console.error('Disposal appeal case close failed:', describeError(e));
  }
  await notificationService
    .createNotificationForUser({
      userId: trip.riderId,
      type: 'disposal_appeal_decided',
      title: 'Appeal Upheld',
      message: 'Your disposal appeal was upheld. The review is cleared and any held amount is released.',
      data: { tripId: trip.id, caseId: trip.appealCaseId, outcome: APPEAL_OUTCOME_UPHELD },
    })
    .catch(e => console.error('Disposal notification failed:', describeError(e)));
};
