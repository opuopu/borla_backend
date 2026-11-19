import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access, hasAnyPermission } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { isPointInsideBoundary } from '../bookings/booking.utils';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import { bookingIdsInZones } from '../kpi/kpi.zone';
import { canSeeMoney, maskedPhone } from '../person360/person360.masking';
import { revealPhone } from '../person360/person360.reveal';
import { CASE_EVENT } from './supportCase.constants';
import { linkedJobIdsOf } from './supportCase.masking';
import { addEvent, loadCase } from './supportCase.service';

// P2-SUP-8 (CD-84, CD-85): multi-job cases, cross-linked cases, the pickup panel
// per linked job, and the reason-logged phone reveal from a case.

type Actor = { userId: string; role: string; ip?: string | null };

export const MAX_LINKED_JOBS = 20;
export const MAX_LINKED_CASES = 20;

const ASSIGNMENT_EVENTS: string[] = [
  JOB_EVENT.accepted,
  JOB_EVENT.riderReleased,
  JOB_EVENT.riderLateReassigned,
  JOB_EVENT.reassignmentPaused,
  JOB_EVENT.reassignmentResumed,
  JOB_EVENT.expiredUnassigned,
  JOB_EVENT.rerequested,
];
const TIMELINE_LIMIT = 500;

/**
 * Payment amounts on a case (CD-85): the case's assignee (the agent working it),
 * the CX Supervisor (escalations) and ledger viewers. Only jobs linked to the
 * case are ever shown, so an agent never sees amounts of other jobs here.
 */
export const canSeeCaseAmounts = (access: Access, c: { assigneeId: string | null }) =>
  canSeeMoney(access) ||
  hasAnyPermission(access, ['support.escalations:do']) ||
  (!!c.assigneeId && c.assigneeId === access.userId);

const auditCase = (actor: Actor, access: Access, action: string, caseId: string, after: unknown) =>
  audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action,
    entityType: 'support_case',
    entityId: caseId,
    after,
    ip: actor.ip ?? null,
  });

const assertOpen = (c: { status: string }) => {
  if (c.status === 'closed') throw new AppError(httpStatus.BAD_REQUEST, 'Case is closed');
};

// ---- job links ---------------------------------------------------------------

const linkJob = async (
  caseId: string,
  input: { bookingId?: string; jobNumber?: string; note?: string },
  actor: Actor,
  access: Access,
) => {
  const c = await loadCase(caseId, access);
  assertOpen(c);
  if (!input.bookingId && !input.jobNumber) {
    throw new AppError(httpStatus.BAD_REQUEST, 'bookingId or jobNumber is required');
  }
  const booking = await prisma.booking.findFirst({
    where: input.bookingId ? { id: input.bookingId } : { jobNumber: input.jobNumber },
    select: { id: true, jobNumber: true },
  });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Job not found');
  if (access.zoneIds !== null) {
    const inZone = await bookingIdsInZones(access.zoneIds, { id: booking.id });
    if (!inZone.includes(booking.id)) {
      throw new AppError(httpStatus.FORBIDDEN, 'Job is outside your assigned zones');
    }
  }
  const linked = linkedJobIdsOf(c);
  if (linked.includes(booking.id)) return { caseId, linkedJobIds: linked, created: false };
  if (linked.length >= MAX_LINKED_JOBS) {
    throw new AppError(httpStatus.BAD_REQUEST, `A case links at most ${MAX_LINKED_JOBS} jobs`);
  }
  // Conditional push: a concurrent link of the same job adds it once.
  await prisma.supportCase.updateMany({
    where: { id: caseId, NOT: { bookingIds: { has: booking.id } } },
    data: { bookingIds: { push: booking.id } },
  });
  await addEvent(caseId, CASE_EVENT.jobLinked, actor, input.note, {
    bookingId: booking.id,
    jobNumber: booking.jobNumber ?? null,
  });
  await auditCase(actor, access, 'support.case_job_link', caseId, { bookingId: booking.id });
  return { caseId, linkedJobIds: [...linked, booking.id], created: true };
};

const unlinkJob = async (caseId: string, bookingId: string, note: string | undefined, actor: Actor, access: Access) => {
  const c = await loadCase(caseId, access);
  assertOpen(c);
  if (c.bookingId === bookingId) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'The job the case was opened for stays linked',
      '',
      'PRIMARY_JOB_LINK',
    );
  }
  if (!(c.bookingIds ?? []).includes(bookingId)) throw new AppError(httpStatus.NOT_FOUND, 'Job is not linked to this case');
  await prisma.supportCase.update({
    where: { id: caseId },
    data: { bookingIds: { set: (c.bookingIds ?? []).filter(x => x !== bookingId) } },
  });
  await addEvent(caseId, CASE_EVENT.jobUnlinked, actor, note, { bookingId });
  await auditCase(actor, access, 'support.case_job_unlink', caseId, { bookingId });
  return { caseId, linkedJobIds: linkedJobIdsOf(c).filter(x => x !== bookingId) };
};

// ---- case cross-links (separate incidents, CD-84) ------------------------------

const linkCase = async (caseId: string, otherId: string, note: string | undefined, actor: Actor, access: Access) => {
  if (caseId === otherId) throw new AppError(httpStatus.BAD_REQUEST, 'A case cannot link to itself');
  const [a, b] = [await loadCase(caseId, access), await loadCase(otherId, access)];
  if ((a.linkedCaseIds ?? []).includes(otherId)) return { caseId, linkedCaseIds: a.linkedCaseIds, created: false };
  if ((a.linkedCaseIds ?? []).length >= MAX_LINKED_CASES || (b.linkedCaseIds ?? []).length >= MAX_LINKED_CASES) {
    throw new AppError(httpStatus.BAD_REQUEST, `A case links at most ${MAX_LINKED_CASES} cases`);
  }
  // Both directions, each a conditional push (idempotent).
  await prisma.supportCase.updateMany({
    where: { id: a.id, NOT: { linkedCaseIds: { has: b.id } } },
    data: { linkedCaseIds: { push: b.id } },
  });
  await prisma.supportCase.updateMany({
    where: { id: b.id, NOT: { linkedCaseIds: { has: a.id } } },
    data: { linkedCaseIds: { push: a.id } },
  });
  await addEvent(a.id, CASE_EVENT.caseLinked, actor, note, { caseId: b.id, caseNumber: b.caseNumber });
  await addEvent(b.id, CASE_EVENT.caseLinked, actor, note, { caseId: a.id, caseNumber: a.caseNumber });
  await auditCase(actor, access, 'support.case_link', a.id, { linkedCaseId: b.id });
  return { caseId, linkedCaseIds: [...(a.linkedCaseIds ?? []), b.id], created: true };
};

const unlinkCase = async (caseId: string, otherId: string, note: string | undefined, actor: Actor, access: Access) => {
  const a = await loadCase(caseId, access);
  if (!(a.linkedCaseIds ?? []).includes(otherId)) throw new AppError(httpStatus.NOT_FOUND, 'Case is not linked');
  const b = await prisma.supportCase.findUnique({ where: { id: otherId }, select: { id: true, linkedCaseIds: true } });
  await prisma.supportCase.update({
    where: { id: a.id },
    data: { linkedCaseIds: { set: a.linkedCaseIds.filter(x => x !== otherId) } },
  });
  if (b) {
    await prisma.supportCase.update({
      where: { id: b.id },
      data: { linkedCaseIds: { set: (b.linkedCaseIds ?? []).filter(x => x !== a.id) } },
    });
    await addEvent(b.id, CASE_EVENT.caseUnlinked, actor, note, { caseId: a.id });
  }
  await addEvent(a.id, CASE_EVENT.caseUnlinked, actor, note, { caseId: otherId });
  await auditCase(actor, access, 'support.case_unlink', a.id, { linkedCaseId: otherId });
  return { caseId, linkedCaseIds: a.linkedCaseIds.filter(x => x !== otherId) };
};

// ---- pickup panel (CD-84) --------------------------------------------------------

const coordinatesOf = (point: unknown): [number, number] | null => {
  const c = (point as { coordinates?: unknown } | null)?.coordinates;
  if (!Array.isArray(c) || c.length !== 2) return null;
  const [lng, lat] = c.map(Number);
  return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null;
};

const pickupPanel = async (caseId: string, actor: Actor, access: Access) => {
  const c = await loadCase(caseId, access);
  const ids = linkedJobIdsOf(c);
  const amounts = canSeeCaseAmounts(access, c);
  const money = (v: number | null | undefined) => (amounts ? (v ?? null) : null);
  if (!ids.length) return { caseId, amountsVisible: amounts, jobs: [] };

  const bookings = await prisma.booking.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, jobNumber: true, status: true, userId: true, riderId: true,
      pickupAddress: true, pickupLocation: true, wasteImages: true, bagCount: true,
      quoteId: true, pricePesewas: true, currency: true, paymentMethod: true,
      isPaid: true, paidAt: true, isRefunded: true, paymentReceivable: true,
      cancellationReason: true, cancelledAt: true,
      riderEtaAt: true, originalEtaAt: true, proposedEtaAt: true,
      requestedAt: true, acceptedAt: true, completedAt: true, disposalTripId: true,
    },
  });
  const tripIds = bookings.map(b => b.disposalTripId).filter((x): x is string => !!x);
  const userIds = [...new Set(bookings.flatMap(b => [b.userId, b.riderId]).filter((x): x is string => !!x))];
  const [zones, quotes, events, txns, trips, alerts, people] = await Promise.all([
    prisma.zone.findMany({ where: { isDeleted: false }, select: { id: true, name: true, boundary: true } }),
    prisma.jobQuote.findMany({ where: { bookingId: { in: ids } }, orderBy: { createdAt: 'asc' } }),
    prisma.jobEvent.findMany({
      where: { bookingId: { in: ids } },
      orderBy: [{ bookingId: 'asc' }, { seq: 'asc' }],
      take: TIMELINE_LIMIT,
      select: {
        bookingId: true, seq: true, type: true, fromStatus: true, toStatus: true,
        actorType: true, actorId: true, reason: true, data: true, createdAt: true,
      },
    }),
    // References and status only: never checkout ids, invoices or credentials.
    prisma.transaction.findMany({
      where: { bookingId: { in: ids } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, bookingId: true, type: true, status: true, clientReference: true,
        hubtelId: true, amountPesewas: true, currency: true, createdAt: true,
      },
    }),
    tripIds.length
      ? prisma.disposalTrip.findMany({
          where: { id: { in: tripIds } },
          select: {
            id: true, status: true, stationId: true, arrivedAt: true, verifiedAt: true,
            flagSeverity: true, flagReason: true, flaggedAt: true, disputedAmountPesewas: true,
          },
        })
      : Promise.resolve([]),
    prisma.riskAlert.findMany({
      where: { bookingId: { in: ids } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, bookingId: true, kind: true, band: true, status: true, reasonCodes: true, createdAt: true },
    }),
    userIds.length
      ? prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, phoneNumber: true } })
      : Promise.resolve([]),
  ]);

  const person = (id: string | null) => {
    if (!id) return null;
    const p = people.find(x => x.id === id);
    return { id, name: p?.name ?? null, phone: maskedPhone(p?.phoneNumber), phoneMasked: true };
  };

  const jobs = bookings.map(b => {
    const point = coordinatesOf(b.pickupLocation);
    const zone = point ? zones.find(z => isPointInsideBoundary(point, z.boundary)) : undefined;
    const q = quotes.filter(x => x.bookingId === b.id);
    const initial = q.find(x => x.kind === 'initial');
    const accepted = q.find(x => x.id === b.quoteId) ?? q.find(x => x.status === 'accepted');
    const revised = q.filter(x => x.kind === 'revised');
    const latestRevised = revised[revised.length - 1];
    const ev = events.filter(e => e.bookingId === b.id);
    const trip = trips.find(t => t.id === b.disposalTripId);
    const flags = alerts.filter(a => a.bookingId === b.id);
    return {
      bookingId: b.id,
      jobNumber: b.jobNumber,
      status: b.status,
      zone: zone ? { id: zone.id, name: zone.name } : null,
      address: b.pickupAddress,
      photos: b.wasteImages,
      customer: person(b.userId),
      rider: person(b.riderId),
      bags: {
        requested: initial?.bagCount ?? b.bagCount ?? null,
        accepted: accepted?.bagCount ?? null,
      },
      price: {
        currency: b.currency ?? 'GHS',
        originalPesewas: money(initial?.totalPesewas ?? null),
        revisedPesewas: money(latestRevised?.totalPesewas ?? null),
        currentPesewas: money(b.pricePesewas),
      },
      // Customer approval history: each revised quote and the customer's decision.
      approvals: revised.map(r => ({
        quoteId: r.id,
        status: r.status,
        bagCount: r.bagCount,
        totalPesewas: money(r.totalPesewas),
        proposedByRole: r.proposedByRole,
        proposedAt: r.createdAt,
        decidedAt: r.decidedAt,
        decidedBy: r.decidedById ? (r.decidedById === b.userId ? 'customer' : 'staff_or_system') : null,
        reason: r.reason,
        photos: r.photos,
      })),
      eta: { riderEtaAt: b.riderEtaAt, originalEtaAt: b.originalEtaAt, proposedEtaAt: b.proposedEtaAt },
      assignmentHistory: ev
        .filter(e => ASSIGNMENT_EVENTS.includes(e.type))
        .map(e => ({
          type: e.type,
          at: e.createdAt,
          riderId: ((e.data as Record<string, unknown> | null)?.riderId as string | undefined) ??
            (e.actorType === 'rider' ? e.actorId : null),
          actorType: e.actorType,
          reason: e.reason,
        })),
      cancellation: b.cancelledAt || b.cancellationReason
        ? { reason: b.cancellationReason, at: b.cancelledAt }
        : null,
      payment: {
        method: b.paymentMethod,
        isPaid: b.isPaid,
        paidAt: b.paidAt,
        isRefunded: b.isRefunded,
        receivable: !!b.paymentReceivable,
        transactions: txns
          .filter(t => t.bookingId === b.id)
          .map(t => ({
            id: t.id,
            type: t.type,
            status: t.status,
            reference: t.clientReference,
            providerReference: t.hubtelId ?? null,
            amountPesewas: money(t.amountPesewas),
            currency: t.currency ?? 'GHS',
            at: t.createdAt,
          })),
      },
      disposalTrip: trip
        ? {
            id: trip.id,
            status: trip.status,
            stationId: trip.stationId,
            arrivedAt: trip.arrivedAt,
            verifiedAt: trip.verifiedAt,
            flag: trip.flagSeverity
              ? {
                  severity: trip.flagSeverity,
                  reason: trip.flagReason,
                  at: trip.flaggedAt,
                  disputedAmountPesewas: money(trip.disputedAmountPesewas),
                }
              : null,
          }
        : null,
      fraudFlags: flags.map(a => ({
        alertId: a.id, kind: a.kind, band: a.band, status: a.status, reasonCodes: a.reasonCodes, at: a.createdAt,
      })),
      // Timeline without event payloads (they may carry amounts).
      timeline: ev.map(e => ({
        seq: e.seq, type: e.type, fromStatus: e.fromStatus, toStatus: e.toStatus,
        actorType: e.actorType, reason: e.reason, at: e.createdAt,
      })),
      requestedAt: b.requestedAt,
      acceptedAt: b.acceptedAt,
      completedAt: b.completedAt,
    };
  });

  await auditCase(actor, access, 'support.case_pickup_view', caseId, {
    jobCount: jobs.length,
    amountsVisible: amounts,
  });
  return { caseId, amountsVisible: amounts, jobs };
};

// ---- phone reveal from a case (CD-85) ------------------------------------------

/**
 * One number: the requester (default), or the customer or rider of a job linked
 * to the case. The case access check (zone) is the "access to that case" rule.
 */
const revealCasePhone = async (
  caseId: string,
  input: { reason: string; userId?: string },
  actor: Actor,
  access: Access,
) => {
  const c = await loadCase(caseId, access);
  const target = input.userId ?? c.requesterId ?? null;
  let phone: string | null = null;
  if (target) {
    let allowed = target === c.requesterId;
    if (!allowed) {
      const ids = linkedJobIdsOf(c);
      allowed =
        ids.length > 0 &&
        (await prisma.booking.count({
          where: { id: { in: ids }, OR: [{ userId: target }, { riderId: target }] },
        })) > 0;
    }
    if (!allowed) {
      throw new AppError(
        httpStatus.FORBIDDEN,
        'That person is not the requester or on a job linked to this case',
        '',
        'REVEAL_NOT_ON_CASE',
      );
    }
    const user = await prisma.user.findFirst({ where: { id: target }, select: { phoneNumber: true } });
    phone = user?.phoneNumber ?? (target === c.requesterId ? c.requesterPhone : null);
  } else {
    phone = c.requesterPhone ?? null; // caller without an account (phone or email case)
  }
  const r = await revealPhone({
    access,
    ip: actor.ip,
    reason: input.reason,
    via: 'case',
    subjectUserId: target,
    phone,
    caseId,
  });
  await addEvent(caseId, CASE_EVENT.phoneRevealed, actor, undefined, { userId: target });
  return r;
};

export const supportPickupServices = {
  linkJob,
  unlinkJob,
  linkCase,
  unlinkCase,
  pickupPanel,
  revealCasePhone,
};
