// P2-SUP-7 (CD-87, CD-81): Emergency & Safety queue inside Support. Safety cases
// (category `safety`) are linked to emergency reports (link, never a copy) and to
// Fraud & Risk / Operations through the team tasks of P2-SUP-5. Responders are
// alerted at once at any hour. A serious case is resolved or closed only after a
// CX Supervisor or Operations Manager review. Evidence (messages, attachments,
// location) of a safety case is kept: `assertEvidenceKept` refuses any delete.
import { unset } from '../../utils/unset';
import { maskCase } from './supportCase.masking';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { Access } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { notificationService } from '../notifications/notification.service';
import { getSetting } from '../settings/settings.service';
import { OPEN_STATUSES } from './supportCase.constants';
import { autoAssignSafe } from './supportCase.assign';
import { addEvent, initialDue, loadCase, newCaseNumber, zoneWhere } from './supportCase.service';
import { slaOf } from './supportCase.sla';
import { ACTIVE_TASK_STATUSES, parseIdList } from './supportCase.tasks';

type Actor = { userId: string; role: string; ip?: string | null };

export const SAFETY_CATEGORY = 'safety';
/** Profiles that may review a serious safety case: CX Supervisor, Operations Manager. */
export const REVIEW_PROFILES = ['CXS', 'OPM'];
/** Profiles alerted when no responder is set. */
export const FALLBACK_RESPONDER_PROFILES = ['CXS', 'OPM'];

export const SAFETY_EVENT = {
  alert: 'safety_alert',
  serious: 'safety_serious',
  review: 'safety_review',
  emergencyLinked: 'emergency_linked',
} as const;

/** Escalation instructions shown with the queue (CD-87). */
export const ESCALATION_STEPS = [
  'Call the requester back now; if anyone is in danger, tell them to call the emergency services (112).',
  'Hand an urgent task to Operations (active pickup) and, for fraud or dumping, to Fraud and Risk.',
  'Record every action as a case note; never delete messages, photos or location data.',
  'A serious case is resolved or closed only after a CX Supervisor or Operations Manager review.',
];

// ---- pure rules ----------------------------------------------------------------

export const isSafetyCase = (c: { category: string }) => c.category === SAFETY_CATEGORY;

export const reviewRequired = (c: { category: string; serious: boolean; reviewedAt: Date | null }) =>
  isSafetyCase(c) && c.serious && !c.reviewedAt;

/**
 * CD-91: only the CX Supervisor and the Operations Manager review or lower a
 * serious case. The Founder reads and is alerted, but does not review.
 */
export const canReviewSafety = (access: Pick<Access, 'profiles'>) =>
  access.profiles.some(p => REVIEW_PROFILES.includes(p));

/** Staff who see support cases fully; others (the Founder) see serious safety cases only. */
export const seesAllCases = (access: Pick<Access, 'permissions'>) =>
  access.permissions.has('support.cases:view');

/** CD-91: a reader without support-case access may open only a serious safety case. */
export const assertSafetyReadable = (
  c: { category: string; serious: boolean },
  access: Pick<Access, 'permissions'>,
) => {
  if (seesAllCases(access)) return;
  if (!isSafetyCase(c) || !c.serious) {
    throw new AppError(httpStatus.FORBIDDEN, 'You can read serious safety cases only', '', 'SAFETY_READ_ONLY');
  }
};

/** Resolving or closing a serious safety case without a review is refused with 403. */
export const assertReviewedBeforeClose = (
  c: { category: string; serious: boolean; reviewedAt: Date | null },
  to: string,
) => {
  if ((to === 'resolved' || to === 'closed') && reviewRequired(c)) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'A serious safety case needs a CX Supervisor or Operations Manager review before it is resolved or closed',
      '',
      'SAFETY_REVIEW_REQUIRED',
    );
  }
};

/** Customer-facing wording: 24/7 only while the on-call rota is switched on (CD-81, CD-89). */
export const emergencyNoticeText = (onCallEnabled: boolean) =>
  onCallEnabled
    ? 'Our emergency team is on call 24/7. Your report reaches them immediately, day or night. If anyone is in danger, call the emergency services (112).'
    : 'Your report is sent to our team immediately. A person replies during support hours. If anyone is in danger, call the emergency services (112).';

const unique = (ids: (string | null | undefined)[]) =>
  Array.from(new Set(ids.filter((x): x is string => !!x)));

// ---- responders and alert ------------------------------------------------------------

/** Setting ids; empty = staff with the CXS and OPM profiles (logged). */
export const emergencyResponders = async (): Promise<{ ids: string[]; fallback: boolean }> => {
  let configured: string[] = [];
  try {
    configured = parseIdList(await getSetting('support.emergencyResponderIds' as never));
  } catch (e) {
    console.error('Emergency responder setting not read:', describeError(e));
  }
  if (configured.length) return { ids: configured, fallback: false };
  const rows = await prisma.staffAccess.findMany({
    where: { profiles: { hasSome: FALLBACK_RESPONDER_PROFILES } },
    select: { userId: true },
    take: 50,
  });
  console.warn('support.emergencyResponderIds is empty; alerting CXS and OPM staff instead');
  return { ids: unique(rows.map(r => r.userId)), fallback: true };
};

/** CD-91: Founders (FND profile or the legacy super_admin) get critical safety alerts. */
export const founderIds = async (): Promise<string[]> => {
  const [staff, legacy] = await Promise.all([
    prisma.staffAccess.findMany({ where: { profiles: { has: 'FND' } }, select: { userId: true }, take: 20 }),
    prisma.user.findMany({
      where: { role: 'super_admin', isDeleted: false },
      select: { id: true },
      take: 20,
    }),
  ]);
  return unique([...staff.map(r => r.userId), ...legacy.map(u => u.id)]);
};

/** Immediate Founder notice of a critical (serious) safety incident; read-only, never throws. */
export const alertFounders = async (c: { id: string; caseNumber: string }) => {
  try {
    const to = await founderIds();
    if (!to.length) return 0;
    await notificationService.createNotificationForUsers(to, {
      type: 'support_safety_critical',
      title: 'Critical safety incident',
      message: `Serious safety case ${c.caseNumber} was opened. The CX Supervisor and Operations Manager are handling it.`,
      data: { caseId: c.id, caseNumber: c.caseNumber },
    } as never);
    return to.length;
  } catch (e) {
    console.error('Founder safety alert failed:', describeError(e));
    return 0;
  }
};

/**
 * Alert the responders once per case, at any hour. The claim is a conditional
 * update (`alertedAt` still empty), so a retry never alerts twice.
 */
export const alertResponders = async (c: {
  id: string;
  caseNumber: string;
  assigneeId?: string | null;
  serious?: boolean;
}) => {
  const claim = await prisma.supportCase.updateMany({
    where: { id: c.id, AND: [unset('alertedAt')] },
    data: { alertedAt: new Date() },
  });
  if (claim.count === 0) return 0;
  // CD-91: a serious (critical) case also reaches the Founder at once.
  const founders = c.serious === false ? 0 : await alertFounders(c);
  const { ids, fallback } = await emergencyResponders();
  const to = unique([...ids, c.assigneeId]);
  let failed = false;
  if (to.length) {
    try {
      await notificationService.createNotificationForUsers(to, {
        type: 'support_safety_alert',
        title: 'Safety alert',
        message: `Safety case ${c.caseNumber} needs attention now.`,
        data: { caseId: c.id, caseNumber: c.caseNumber },
      } as never);
    } catch (e) {
      failed = true;
      console.error('Safety alert failed:', describeError(e));
    }
  } else {
    console.error('Safety alert had no recipient: set support.emergencyResponderIds');
  }
  await addEvent(c.id, SAFETY_EVENT.alert, null, undefined, {
    recipients: failed ? 0 : to.length,
    founders,
    fallback,
    failed,
  });
  return failed ? 0 : to.length;
};

export const alertRespondersSafe = async (c: Parameters<typeof alertResponders>[0]) => {
  try {
    return await alertResponders(c);
  } catch (e) {
    console.error('Safety alert failed:', describeError(e));
    return 0;
  }
};

// ---- emergency report -> safety case ------------------------------------------------------

/**
 * An emergency report opens (or finds) its safety case: urgent, serious, linked
 * both ways. The report keeps its own data; the case holds only the link.
 */
export const openFromEmergency = async (
  report: { id: string; userId: string; bookingId?: string | null },
  requester: { role: string; zoneId?: string | null },
) => {
  const existing = await prisma.supportCase.findFirst({ where: { emergencyId: report.id } });
  if (existing) return existing;

  let created: Awaited<ReturnType<typeof prisma.supportCase.create>> | null = null;
  for (let attempt = 1; !created; attempt++) {
    try {
      created = await prisma.supportCase.create({
        data: {
          ...(await initialDue(new Date(), 'urgent')),
          caseNumber: newCaseNumber(),
          requesterId: report.userId,
          requesterRole: requester.role,
          zoneId: requester.zoneId ?? null,
          channel: 'in_app',
          category: SAFETY_CATEGORY,
          priority: 'urgent',
          serious: true,
          emergencyId: report.id,
          ...(report.bookingId ? { bookingId: report.bookingId } : {}),
          subject: 'Emergency report',
        },
      });
    } catch (e) {
      if ((e as { code?: string })?.code === 'P2002' && attempt < 3) continue;
      throw e;
    }
  }
  await addEvent(created.id, 'created', null, undefined, {
    category: SAFETY_CATEGORY,
    source: 'emergency_report',
    emergencyId: report.id,
  });
  await prisma.emergencySupport.update({ where: { id: report.id }, data: { caseId: created.id } });
  await alertRespondersSafe(created);
  await autoAssignSafe(created.id);
  return created;
};

/**
 * MA-6b0 (CD-32): a rider's hazardous-waste report opens a high-priority safety
 * case on the job (not "serious": no Founder alert or review gate). Idempotent on
 * the report's own `caseId`; the report keeps its data, the case holds the job link.
 */
export const openFromHazardReport = async (
  report: { id: string; riderId: string; bookingId: string; jobNumber?: string | null; type: string },
  requester: { role: string; zoneId?: string | null },
) => {
  const stored = await prisma.hazardousReport.findUnique({
    where: { id: report.id },
    select: { caseId: true },
  });
  if (stored?.caseId) {
    const existing = await prisma.supportCase.findUnique({ where: { id: stored.caseId } });
    if (existing) return existing;
  }

  let created: Awaited<ReturnType<typeof prisma.supportCase.create>> | null = null;
  for (let attempt = 1; !created; attempt++) {
    try {
      created = await prisma.supportCase.create({
        data: {
          ...(await initialDue(new Date(), 'high')),
          caseNumber: newCaseNumber(),
          requesterId: report.riderId,
          requesterRole: requester.role,
          zoneId: requester.zoneId ?? null,
          channel: 'in_app',
          category: SAFETY_CATEGORY,
          priority: 'high',
          serious: false,
          bookingId: report.bookingId,
          ...(report.jobNumber ? { jobNumber: report.jobNumber } : {}),
          subject: 'Hazardous waste reported',
        },
      });
    } catch (e) {
      if ((e as { code?: string })?.code === 'P2002' && attempt < 3) continue;
      throw e;
    }
  }
  await addEvent(created.id, 'created', null, undefined, {
    category: SAFETY_CATEGORY,
    source: 'hazard_report',
    hazardousReportId: report.id,
    hazardType: report.type,
  });
  await prisma.hazardousReport.update({ where: { id: report.id }, data: { caseId: created.id } });
  await alertRespondersSafe(created);
  await autoAssignSafe(created.id);
  return created;
};

// ---- evidence ---------------------------------------------------------------------

/**
 * Evidence of a safety case (messages and attachments of its chat or booking,
 * the linked emergency report with its photos and location, case events) is
 * never deleted, whatever the case status. Call this before any delete of
 * messages, images, chats or emergency reports.
 */
export const assertEvidenceKept = async (scope: {
  caseId?: string;
  chatId?: string;
  bookingId?: string;
  emergencyId?: string;
}) => {
  const or = [
    scope.caseId ? { id: scope.caseId } : null,
    scope.chatId ? { chatId: scope.chatId } : null,
    scope.bookingId ? { bookingId: scope.bookingId } : null,
    scope.bookingId ? { bookingIds: { has: scope.bookingId } } : null,
    scope.emergencyId ? { emergencyId: scope.emergencyId } : null,
  ].filter((x): x is NonNullable<typeof x> => x !== null);
  if (!or.length) return;
  const held = await prisma.supportCase.findFirst({
    where: { category: SAFETY_CATEGORY, OR: or },
    select: { id: true },
  });
  if (held) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Evidence of a safety case cannot be deleted',
      '',
      'SAFETY_EVIDENCE_LOCKED',
    );
  }
};

// ---- review and severity ----------------------------------------------------------------

/** A reopen ends the previous review: the next resolution needs a new one. */
export const resetReview = (caseId: string) =>
  prisma.supportCase.updateMany({
    where: { id: caseId, reviewedAt: { not: null } },
    data: { reviewedAt: null, reviewedById: null, reviewNote: null },
  });

const auditSafety = (
  actor: Actor,
  access: Access,
  action: string,
  caseId: string,
  before: unknown,
  after: unknown,
) =>
  audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action,
    entityType: 'support_case',
    entityId: caseId,
    before,
    after,
    ip: actor.ip,
  });

const forbidReviewer = () =>
  new AppError(
    httpStatus.FORBIDDEN,
    'Only a CX Supervisor or Operations Manager can do this',
    '',
    'SAFETY_REVIEWER_ONLY',
  );

const review = async (id: string, note: string, actor: Actor, access: Access) => {
  // CD-91: the Founder has read access only.
  if (!canReviewSafety(access)) throw forbidReviewer();
  const c = await loadCase(id, access);
  if (!isSafetyCase(c) || !c.serious) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Only a serious safety case is reviewed');
  }
  if (c.reviewedAt) return c;
  const res = await prisma.supportCase.updateMany({
    where: { id, AND: [unset('reviewedAt')] },
    data: { reviewedAt: new Date(), reviewedById: actor.userId, reviewNote: note },
  });
  if (res.count === 0) return loadCase(id, access);
  await addEvent(id, SAFETY_EVENT.review, actor, note, { reviewerId: actor.userId });
  // The audit row carries no note text.
  await auditSafety(actor, access, 'support.safety_review', id, { reviewed: false }, { reviewed: true });
  return loadCase(id, access);
};

/** Mark or unmark a safety case as serious. Only a reviewer may lower it (an agent cannot dodge the review). */
const setSerious = async (id: string, serious: boolean, note: string, actor: Actor, access: Access) => {
  const c = await loadCase(id, access);
  if (!isSafetyCase(c)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Only a safety case can be marked serious');
  }
  if (!serious && !canReviewSafety(access)) throw forbidReviewer();
  if (serious && !canReviewSafety(access) && !access.permissions.has('support.cases:do')) {
    throw new AppError(httpStatus.FORBIDDEN, 'You do not have permission for this');
  }
  if (c.serious === serious) return c;
  await prisma.supportCase.update({
    where: { id },
    data: {
      serious,
      // A case raised to serious again needs a fresh review.
      ...(serious ? { reviewedAt: null, reviewedById: null, reviewNote: null } : {}),
    },
  });
  await addEvent(id, SAFETY_EVENT.serious, actor, note, { from: c.serious, to: serious });
  await auditSafety(actor, access, 'support.safety_serious', id, { serious: c.serious }, { serious });
  // CD-91: a case raised to serious is a critical incident for the Founder.
  if (serious) await alertFounders(c);
  return loadCase(id, access);
};

// ---- queue ------------------------------------------------------------------------

type QueueQuery = {
  state?: 'open' | 'closed' | 'all';
  serious?: boolean;
  awaitingReview?: boolean;
  page?: number;
  limit?: number;
};

const queue = async (q: QueueQuery, access: Access) => {
  const page = q.page ?? 1;
  const limit = Math.min(q.limit ?? 20, 100);
  const state = q.state ?? 'open';
  // CD-91: the Founder (no support-case access) reads serious safety cases only.
  const base = {
    ...zoneWhere(access),
    category: SAFETY_CATEGORY,
    ...(seesAllCases(access) ? {} : { serious: true }),
  };
  const where = {
    ...base,
    ...(state === 'open'
      ? { status: { in: OPEN_STATUSES } }
      : state === 'closed'
        ? { status: { in: ['resolved', 'closed'] } }
        : {}),
    ...(q.serious !== undefined && seesAllCases(access) ? { serious: q.serious } : {}),
    ...(q.awaitingReview ? { serious: true, AND: [unset('reviewedAt')] } : {}),
  };
  const [total, rows, open, awaitingReview, enabled] = await Promise.all([
    prisma.supportCase.count({ where }),
    prisma.supportCase.findMany({
      where,
      orderBy: [{ serious: 'desc' }, { createdAt: 'asc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.supportCase.count({ where: { ...base, status: { in: OPEN_STATUSES } } }),
    prisma.supportCase.count({
      where: { ...base, status: { in: OPEN_STATUSES }, serious: true, AND: [unset('reviewedAt')] },
    }),
    getSetting('support.emergencyOnCallEnabled' as never).catch(() => false),
  ]);

  // Links: the emergency report (no contact details) and the open team tasks (Fraud & Risk, Operations).
  const emergencyIds = rows.map(r => r.emergencyId).filter((x): x is string => !!x);
  const [reports, tasks] = await Promise.all([
    emergencyIds.length
      ? prisma.emergencySupport.findMany({
          where: { id: { in: emergencyIds } },
          select: { id: true, status: true, locationAddress: true, createdAt: true },
        })
      : [],
    rows.length
      ? prisma.supportCaseTask.findMany({
          where: { caseId: { in: rows.map(r => r.id) }, status: { in: ACTIVE_TASK_STATUSES } },
          select: { id: true, caseId: true, team: true, taskType: true, status: true },
        })
      : [],
  ]);
  const now = new Date();
  const data = rows.map(c => ({
    ...maskCase(c),
    sla: slaOf(c, now),
    reviewRequired: reviewRequired(c),
    emergency: reports.find(r => r.id === c.emergencyId) ?? null,
    tasks: tasks.filter(t => t.caseId === c.id),
  }));
  return {
    data,
    meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) },
    summary: { open, awaitingReview },
    guide: { escalationSteps: ESCALATION_STEPS, onCallEnabled: enabled === true },
  };
};

/** Text for the app's emergency screen; no 24/7 wording unless the on-call rota is on. */
const notice = async () => {
  let enabled = false;
  try {
    enabled = (await getSetting('support.emergencyOnCallEnabled' as never)) === true;
  } catch (e) {
    console.error('Emergency on-call setting not read:', describeError(e));
  }
  return { onCallEnabled: enabled, text: emergencyNoticeText(enabled) };
};

export const supportSafetyServices = { queue, review, setSerious, notice };
