import { unset } from '../../utils/unset';
import { randomBytes } from 'node:crypto';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access, accessHelpers } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { notificationService } from '../notifications/notification.service';
import { getSetting } from '../settings/settings.service';
import { describeError } from '../../utils/safeLog';
import {
  CASE_EVENT,
  CASE_TRANSITIONS,
  CaseStatus,
  OPEN_STATUSES,
} from './supportCase.constants';
import {
  DUE_SOON_MINUTES,
  clockChange,
  isReopen,
  slaOf,
} from './supportCase.sla';
import { dueFor, loadHours } from './supportCase.slaConfig';
import { acknowledgeOutOfHours } from './supportCase.response';
import { autoAssignSafe, canReassign } from './supportCase.assign';
import {
  SAFETY_CATEGORY,
  alertRespondersSafe,
  assertReviewedBeforeClose,
  assertSafetyReadable,
  resetReview,
} from './supportCase.safety';
import { maskCase, maskEvent } from './supportCase.masking';
import { cxSupervisors } from './supportCase.tasks.service';
import {
  caseIdsForDepartmentFilter,
  departmentSlaOfCases,
  resolveSupportHandoffsSafe,
  supportDepartmentServices,
} from './supportCase.department.service';
import { detectDuplicatesSafe, mergedIntoOf, mergedViewOf } from './supportCase.merge';
import { followUpStateOf } from './supportCase.followUp';
import {
  detectRepeatContactSafe,
  followUpPatchForMove,
  recordFollowUpMove,
} from './supportCase.followUp.service';

type Actor = { userId: string; role: string; ip?: string | null };

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === 'P2002';

export const newCaseNumber = () => {
  const d = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  return `SC-${d}-${randomBytes(3).toString('hex').toUpperCase()}`;
};

export const addEvent = (
  caseId: string,
  kind: string,
  actor: { userId: string; role: string } | null,
  text?: string,
  data?: Record<string, unknown>,
  messageId?: string,
) =>
  prisma.supportCaseEvent.create({
    data: {
      caseId,
      kind,
      actorId: actor?.userId ?? null,
      actorRole: actor?.role ?? null,
      text: text ?? null,
      data: (data ?? undefined) as never,
      messageId: messageId ?? null,
    },
  });

// ---- SLA (P2-SUP-2, P2-SUP-4) ----------------------------------------------

/** Due times of a new case (targets by priority); empty when settings cannot be read. */
export const initialDue = (from: Date, priority = 'normal', profile?: string | null) =>
  dueFor(from, priority, { profile });

// Customers see Received, In progress, Waiting for your reply, Resolved, Closed (CD-82).
const customerStatus = (status: string) =>
  status === 'awaiting_internal' || status === 'escalated' ? 'investigating' : status;

const withSla = <
  T extends Parameters<typeof slaOf>[0] & Parameters<typeof followUpStateOf>[0],
>(
  c: T,
  now = new Date(),
) => ({
  ...c,
  sla: slaOf(c, now),
  // P2-SUP-14: follow-up deadline state (late, due_soon, ok, none).
  followUpState: followUpStateOf(c, now),
});

// ---- customer / rider ----------------------------------------------------

/**
 * A customer or rider opens a case from a conversation they take part in.
 * One open case per requester and conversation: opening again returns it.
 */
const openCase = async (
  actor: Actor,
  input: { chatId: string; category: string; subject: string; bookingId?: string },
) => {
  const member = await prisma.participants.findFirst({
    where: { chatId: input.chatId, userId: actor.userId },
    select: { id: true },
  });
  if (!member) {
    throw new AppError(httpStatus.FORBIDDEN, 'You are not part of this conversation');
  }

  let jobNumber: string | null = null;
  if (input.bookingId) {
    const booking = await prisma.booking.findFirst({
      where: {
        id: input.bookingId,
        OR: [{ userId: actor.userId }, { riderId: actor.userId }],
      },
      select: { jobNumber: true },
    });
    if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
    jobNumber = booking.jobNumber ?? null;
  }

  const open = await prisma.supportCase.findFirst({
    where: {
      chatId: input.chatId,
      requesterId: actor.userId,
      status: { in: OPEN_STATUSES },
    },
  });
  if (open) return { supportCase: open, created: false };

  const requester = await prisma.user.findFirst({
    where: { id: actor.userId },
    select: { zoneId: true },
  });

  // P2-SUP-7 (CD-87): a safety case is urgent and serious from the start; responders are alerted below.
  const safety = input.category === SAFETY_CATEGORY;
  for (let attempt = 1; ; attempt++) {
    try {
      const supportCase = await prisma.supportCase.create({
        data: {
          ...(await initialDue(new Date(), safety ? 'urgent' : 'normal')),
          ...(safety ? { priority: 'urgent', serious: true } : {}),
          caseNumber: newCaseNumber(),
          chatId: input.chatId,
          requesterId: actor.userId,
          requesterRole: actor.role,
          zoneId: requester?.zoneId ?? null,
          bookingId: input.bookingId ?? null,
          jobNumber,
          category: input.category,
          subject: input.subject,
        },
      });
      await addEvent(supportCase.id, CASE_EVENT.created, actor, undefined, {
        category: input.category,
      });
      // CD-81: cases open 24/7; outside support hours the requester gets an acknowledgement.
      await acknowledgeOutOfHours(supportCase);
      if (safety) await alertRespondersSafe(supportCase);
      // P2-SUP-6 (CD-83): automatic assignment; a case nobody can take stays in the shared queue.
      await autoAssignSafe(supportCase.id);
      // P2-SUP-11 (CD-90): store duplicate suggestions; never merges.
      await detectDuplicatesSafe(supportCase.id);
      // P2-SUP-14 (CD-90): a new case within the window of an earlier contact is a repeat contact.
      await detectRepeatContactSafe(supportCase.id, 'new');
      return { supportCase, created: true };
    } catch (e) {
      if (isUniqueViolation(e) && attempt < 3) continue;
      throw e;
    }
  }
};

const myCases = async (userId: string, page = 1, limit = 20) => {
  const take = Math.min(limit, 100);
  const where = { requesterId: userId };
  const [total, data] = await Promise.all([
    prisma.supportCase.count({ where }),
    prisma.supportCase.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * take,
      take,
    }),
  ]);
  return {
    data: data.map(c => ({ ...c, status: customerStatus(c.status) })),
    meta: { page, limit: take, total, totalPage: Math.max(Math.ceil(total / take), 1) },
  };
};

/** The requester's own case. Internal notes and staff identities are not shown. */
const myCase = async (userId: string, id: string) => {
  const supportCase = await prisma.supportCase.findFirst({
    where: { id, requesterId: userId },
    select: {
      id: true, caseNumber: true, chatId: true, bookingId: true, jobNumber: true,
      category: true, priority: true, status: true, subject: true,
      createdAt: true, updatedAt: true, resolvedAt: true, closedAt: true,
      csatScore: true, csatAt: true, mergedIntoId: true,
    },
  });
  if (!supportCase) throw new AppError(httpStatus.NOT_FOUND, 'Case not found');
  const { mergedIntoId, ...rest } = supportCase;
  // P2-SUP-11: a merged case number points at the case it was merged into.
  return { ...rest, status: customerStatus(supportCase.status), mergedInto: await mergedIntoOf(mergedIntoId) };
};

// ---- staff ---------------------------------------------------------------

// Zone scope: scoped staff see cases of their zones and cases without a zone
// (customers have no zone; provisional).
export const zoneWhere = (access: Access) => {
  const f = accessHelpers.zoneFilter(access);
  return f ? { OR: [{ zoneId: f }, { zoneId: null }, { zoneId: { isSet: false } }] } : {};
};

export const loadCase = async (id: string, access: Access) => {
  const supportCase = await prisma.supportCase.findUnique({ where: { id } });
  if (!supportCase) throw new AppError(httpStatus.NOT_FOUND, 'Case not found');
  if (supportCase.zoneId) accessHelpers.assertZoneAccess(access, supportCase.zoneId);

  return supportCase;
};

const listCases = async (
  q: {
    status?: string; priority?: string; category?: string; assigneeId?: string;
    requesterId?: string; chatId?: string; slaState?: string; channel?: string;
    followUpState?: string; repeat?: boolean | string;
    department?: string; departmentSla?: string;
    inboxOrder?: boolean; page?: number; limit?: number;
  },
  access: Access,
) => {
  const page = q.page ?? 1;
  const limit = Math.min(q.limit ?? 20, 100);
  const now = new Date();
  const soon = new Date(now.getTime() + DUE_SOON_MINUTES * 60_000);
  const breached = { OR: [{ firstResponseBreachedAt: { not: null } }, { resolutionBreachedAt: { not: null } }] };
  // The pause stops the resolution clock only (CD-82).
  const dueSoon = {
    status: { in: OPEN_STATUSES },
    OR: [
      { AND: [unset('firstResponseAt')], firstResponseDueAt: { gt: now, lte: soon } },
      { AND: [unset('resolvedAt'), unset('pausedAt')], resolutionDueAt: { gt: now, lte: soon } },
    ],
  };
  const slaWhere =
    q.slaState === 'breached'
      ? breached
      : q.slaState === 'due_soon'
        ? { AND: [{ NOT: breached }, dueSoon] }
        : q.slaState === 'ok'
          ? { AND: [{ NOT: breached }, { NOT: dueSoon }] }
          : {};
  // P2-SUP-14: follow-up lists. Late = overdue (marked or about to be); due soon = within the hour.
  const followUpOpen = { status: { in: OPEN_STATUSES }, followUpDueAt: { not: null } };
  const followUpWhere =
    q.followUpState === 'late'
      ? { ...followUpOpen, OR: [{ followUpBreachedAt: { not: null } }, { followUpDueAt: { lte: now } }] }
      : q.followUpState === 'due_soon'
        ? { status: { in: OPEN_STATUSES }, AND: [unset('followUpBreachedAt')], followUpDueAt: { gt: now, lte: soon } }
        : {};
  // Zone, SLA and follow-up filters each may use OR/AND keys, so they are combined with AND;
  // spreading them would let one overwrite another (the zone scope was lost on `breached`).
  // AP-15f (CD-124): cases with a handoff to the department and / or in the department SLA state.
  const handoffCaseIds = await caseIdsForDepartmentFilter(q, now);
  const where = {
    AND: [
      zoneWhere(access),
      slaWhere,
      followUpWhere,
      q.assigneeId === 'none' ? unset('assigneeId') : {},
      handoffCaseIds ? { id: { in: handoffCaseIds } } : {},
    ].filter(
      (w) => Object.keys(w).length,
    ) as object[],
    ...(q.repeat === true || q.repeat === 'true' ? { repeatAt: { not: null } } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.channel ? { channel: q.channel } : {}),
    ...(q.priority ? { priority: q.priority } : {}),
    ...(q.category ? { category: q.category } : {}),
    ...(q.requesterId ? { requesterId: q.requesterId } : {}),
    ...(q.chatId ? { chatId: q.chatId } : {}),
    ...(q.assigneeId === 'me'
      ? { assigneeId: access.userId }
      : q.assigneeId && q.assigneeId !== 'none'
        ? { assigneeId: q.assigneeId }
        : {}),
  };
  const [total, data] = await Promise.all([
    prisma.supportCase.count({ where }),
    prisma.supportCase.findMany({
      where,
      orderBy: q.inboxOrder ? [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }] : [{ createdAt: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  // A list never fails on the department SLA lookup; rows then show no department SLA.
  const departmentSla = await departmentSlaOfCases(data.map(c => c.id), now).catch(
    () => new Map() as Awaited<ReturnType<typeof departmentSlaOfCases>>,
  );
  return {
    data: data.map(c => ({ ...maskCase(withSla(c, now)), departmentSla: departmentSla.get(c.id) ?? null })),
    meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) },
  };
};

const getCase = async (id: string, access: Access) => {
  const supportCase = await loadCase(id, access);
  // CD-91: the Founder reads serious safety cases only.
  assertSafetyReadable(supportCase, access);
  const events = await prisma.supportCaseEvent.findMany({
    where: { caseId: id },
    orderBy: { createdAt: 'asc' },
  });
  // P2-SUP-3: opening the case marks it read for the inbox unread count.
  // A read-only reader (the Founder) does not clear the agents' unread mark.
  if (access.permissions.has('support.cases:view')) {
    await prisma.supportCase.updateMany({ where: { id }, data: { staffReadAt: new Date() } });
  }
  // P2-SUP-8: cross-linked cases (number, status, subject only; each opens with its own access check).
  const linkedCases = supportCase.linkedCaseIds?.length
    ? await prisma.supportCase.findMany({
        where: { id: { in: supportCase.linkedCaseIds } },
        select: { id: true, caseNumber: true, status: true, category: true, priority: true, subject: true },
      })
    : [];
  // P2-SUP-11: merged cases (provenance, their events tagged with the source case) or where this case went.
  const merged = await mergedViewOf(supportCase);
  const allEvents = [...events, ...merged.originEvents].sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  );
  return {
    ...maskCase(withSla(supportCase)),
    linkedCases,
    mergedInto: merged.mergedInto,
    mergedCases: merged.mergedCases,
    // AP-15f (CD-124): every department handoff with its accept and resolve clocks.
    handoffs: await supportDepartmentServices.listForCase(id).catch(() => []),
    events: allEvents.map(maskEvent),
  };
};

const auditCase = (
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

/** Status change with a conditional update: a concurrent change makes it fail with 409. */
export const moveStatus = async (
  id: string,
  from: CaseStatus,
  to: CaseStatus,
  c: Awaited<ReturnType<typeof loadCase>>,
  opts: { waitingOn?: string } = {},
) => {
  const now = new Date();
  // P2-SUP-10 (CD-94): a new wait reason replaces the stored one; only a customer wait pauses.
  const waitingOn = to === 'awaiting' ? (opts.waitingOn ?? c.waitingOn) : c.waitingOn;
  const clock = clockChange(c, from, to, now, await loadHours(), waitingOn);
  // Leaving a final-ish state also drops any pause.
  const settle = to === 'resolved' || to === 'closed' ? { pausedAt: null } : {};
  // Reopen (CD-93): same case, a fresh resolution window by priority from now; the
  // earlier resolution breach is kept in `pastResolutionBreaches` and the count goes up.
  const reopen = isReopen(from, to)
    ? {
        resolvedAt: null,
        resolutionBreachedAt: null,
        resolutionDueAt: (await initialDue(now, c.priority, c.slaProfile)).resolutionDueAt,
        reopenCount: { increment: 1 },
        ...(c.resolutionBreachedAt
          ? { pastResolutionBreaches: { set: [...(c.pastResolutionBreaches ?? []), c.resolutionBreachedAt] } }
          : {}),
      }
    : {};
  // P2-SUP-14 (CD-90): a move into awaiting sets the follow-up, any other move clears it.
  const followUp = await followUpPatchForMove(c, to, now);
  const res = await prisma.supportCase.updateMany({
    where: { id, status: from },
    data: {
      status: to,
      ...(to === 'resolved' ? { resolvedAt: now } : {}),
      ...(to === 'closed' ? { closedAt: now } : {}),
      ...(to === 'awaiting' && opts.waitingOn ? { waitingOn: opts.waitingOn } : {}),
      // A status move never counts as the first reply (CD-78): only a human reply does.
      ...clock,
      ...reopen,
      ...settle,
      ...followUp.patch,
    },
  });
  if (res.count === 0) {
    throw new AppError(httpStatus.CONFLICT, 'Case changed at the same time; reload');
  }
  await recordFollowUpMove(id, followUp, to);
  // AP-15f (CD-124): a finished case ends its open Support handoffs.
  if (to === 'resolved' || to === 'closed') await resolveSupportHandoffsSafe(id, now);
  return { paused: !!clock.pausedAt, waitingOn };
};

/**
 * CD-93: a case reopened `support.reopenReviewThreshold` times or more is flagged
 * for CX Supervisor review once (conditional update), with a case event and an alert.
 */
export const flagReopenReview = async (c: { id: string; caseNumber: string }, reopenCount: number) => {
  let threshold = 2;
  try {
    threshold = Number(await getSetting('support.reopenReviewThreshold')) || 2;
  } catch (e) {
    console.error('Reopen review threshold not read:', describeError(e));
  }
  if (reopenCount < threshold) return false;
  const res = await prisma.supportCase.updateMany({
    where: { id: c.id, AND: [unset('reopenReviewAt')] },
    data: { reopenReviewAt: new Date() },
  });
  if (res.count !== 1) return false;
  await addEvent(c.id, CASE_EVENT.reopenReview, null, undefined, { reopenCount, threshold });
  try {
    const to = await cxSupervisors();
    if (to.length) {
      await notificationService.createNotificationForUsers(to, {
        type: 'support_reopen_review',
        title: 'Reopened case needs review',
        message: `Case ${c.caseNumber} has been reopened ${reopenCount} times and needs supervisor review.`,
        data: { caseId: c.id, caseNumber: c.caseNumber, reopenCount },
      } as never);
    }
  } catch (e) {
    console.error('Reopen review notification failed:', describeError(e));
  }
  return true;
};

/**
 * CD-93: the CX Supervisor or an Operations Manager (same rule as reassignment)
 * acknowledges the reopen review. The flag is cleared and who, when and the note are
 * kept on the case; the history stays in the case events. A later reopen at or above
 * the threshold flags the case again.
 */
const acknowledgeReopenReview = async (id: string, note: string | undefined, actor: Actor, access: Access) => {
  if (!(await canReassign(access))) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Only the CX Supervisor or an Operations Manager can acknowledge a reopen review',
      '',
      'REOPEN_REVIEW_FORBIDDEN',
    );
  }
  const c = await loadCase(id, access);
  if (!c.reopenReviewAt) {
    throw new AppError(httpStatus.BAD_REQUEST, 'This case is not flagged for reopen review', '', 'REOPEN_REVIEW_NOT_FLAGGED');
  }
  const now = new Date();
  const text = note?.trim() || null;
  // Conditional on the same flag time, so two supervisors cannot both acknowledge it.
  const res = await prisma.supportCase.updateMany({
    where: { id, reopenReviewAt: c.reopenReviewAt },
    data: { reopenReviewAt: null, reopenReviewAckAt: now, reopenReviewAckById: actor.userId, reopenReviewAckNote: text },
  });
  if (res.count !== 1) return loadCase(id, access);
  await addEvent(id, CASE_EVENT.reopenReviewAck, actor, text ?? undefined, {
    reopenCount: c.reopenCount,
    flaggedAt: c.reopenReviewAt.toISOString(),
  });
  await auditCase(
    actor,
    access,
    'support.reopen_review_ack',
    id,
    { reopenReviewAt: c.reopenReviewAt },
    { reopenReviewAt: null, reopenReviewAckAt: now },
  );
  return loadCase(id, access);
};

const STATUS_TEXT: Record<string, string> = {
  new: 'received',
  triaged: 'being reviewed',
  assigned: 'with a support agent',
  investigating: 'being investigated',
  awaiting: 'waiting for your reply',
  awaiting_internal: 'being investigated',
  escalated: 'being investigated',
  resolved: 'resolved',
  closed: 'closed',
};

/**
 * MA-3s: tell the requester their case moved (after the status write). The
 * text never carries the staff note. Best effort: a failed notification does
 * not undo the status change.
 */
const notifyRequester = async (
  c: { id: string; caseNumber: string; requesterId: string | null },
  status: CaseStatus,
) => {
  if (!c.requesterId) return;
  try {
    await notificationService.createNotificationForUser({
      userId: c.requesterId,
      type: 'support_case_update',
      title: 'Support case update',
      message: `Your support case ${c.caseNumber} is ${STATUS_TEXT[status] ?? status}.`,
      data: { caseId: c.id, caseNumber: c.caseNumber, status },
    });
  } catch (error) {
    console.error('Support notification failed:', (error as Error)?.name);
  }
};

const changeStatus = async (
  id: string,
  to: CaseStatus,
  note: string | undefined,
  actor: Actor,
  access: Access,
  waitingOn?: string,
) => {
  const c = await loadCase(id, access);
  const from = c.status as CaseStatus;
  if (to === 'awaiting' && !waitingOn) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Say what the case is waiting on: customer, rider or provider');
  }
  if (!CASE_TRANSITIONS[from]?.includes(to)) {
    throw new AppError(httpStatus.BAD_REQUEST, `Cannot move a case from ${from} to ${to}`);
  }
  if (to === 'assigned' && !c.assigneeId) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Assign the case to someone first');
  }
  // P2-SUP-7 (CD-87): a serious safety case is resolved or closed only after a review.
  assertReviewedBeforeClose(c, to);
  const moved = await moveStatus(id, from, to, c, { waitingOn });
  // CD-94: the pause reason is recorded on the event.
  await addEvent(id, CASE_EVENT.status, actor, note, {
    from,
    to,
    ...(to === 'awaiting'
      ? { waitingOn, clockPaused: moved.paused, pauseReason: moved.paused ? `waiting_on_${waitingOn}` : null }
      : {}),
  });
  if (isReopen(from, to)) {
    const reopenCount = (c.reopenCount ?? 0) + 1;
    await addEvent(id, CASE_EVENT.reopened, actor, note, { from, to, reopenCount });
    if (c.category === SAFETY_CATEGORY) await resetReview(id);
    await flagReopenReview(c, reopenCount);
    // P2-SUP-14 (CD-90): a reopen is a contact; within the window of an earlier contact it is a repeat.
    await detectRepeatContactSafe(id, 'reopen');
  }
  await auditCase(actor, access, 'support.case_status', id, { status: from }, { status: to });
  await notifyRequester(c, to);
  return loadCase(id, access);
};

const changePriority = async (id: string, priority: string, actor: Actor, access: Access) => {
  const c = await loadCase(id, access);
  if (c.status === 'closed') throw new AppError(httpStatus.BAD_REQUEST, 'Case is closed');
  // Targets follow the priority: due times of clocks not yet met are recounted
  // from the open time (paused resolution minutes added back). A breach stays marked.
  const firstDue = await initialDue(c.createdAt, priority, c.slaProfile);
  const resolutionDue = await dueFor(c.createdAt, priority, {
    profile: c.slaProfile,
    pausedMinutes: c.pausedMinutes,
  });
  await prisma.supportCase.update({
    where: { id },
    data: {
      priority,
      ...(!c.firstResponseAt && !c.firstResponseBreachedAt && firstDue.firstResponseDueAt
        ? { firstResponseDueAt: firstDue.firstResponseDueAt }
        : {}),
      ...(!c.resolvedAt && !c.resolutionBreachedAt && resolutionDue.resolutionDueAt
        ? { resolutionDueAt: resolutionDue.resolutionDueAt }
        : {}),
    },
  });
  await addEvent(id, CASE_EVENT.priority, actor, undefined, { from: c.priority, to: priority });
  await auditCase(actor, access, 'support.case_priority', id, { priority: c.priority }, { priority });
  return loadCase(id, access);
};

const addNote = async (id: string, text: string, actor: Actor, access: Access) => {
  await loadCase(id, access);
  const event = await addEvent(id, CASE_EVENT.note, actor, text);
  // The audit row carries no note text.
  await auditCase(actor, access, 'support.case_note', id, null, { eventId: event.id });
  return event;
};

export const supportCaseServices = {
  openCase,
  myCases,
  myCase,
  listCases,
  getCase,
  changeStatus,
  changePriority,
  addNote,
  acknowledgeReopenReview,
};
