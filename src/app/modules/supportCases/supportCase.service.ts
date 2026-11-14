import { randomBytes } from 'node:crypto';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access, accessHelpers, accessServices } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { getSetting } from '../settings/settings.service';
import {
  CASE_EVENT,
  CASE_TRANSITIONS,
  CaseStatus,
  OPEN_STATUSES,
} from './supportCase.constants';
import {
  DUE_SOON_MINUTES,
  addBusinessMinutes,
  businessMinutesBetween,
  hoursFromSettings,
  slaOf,
} from './supportCase.sla';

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

// ---- SLA (P2-SUP-2) ---------------------------------------------------------

const loadHours = async () =>
  hoursFromSettings(
    String(await getSetting('support.hoursStart')),
    String(await getSetting('support.hoursEnd')),
  );

/** Due times of a new case; empty when settings cannot be read (the sweep skips such cases). */
export const initialDue = async (from: Date) => {
  try {
    const hours = await loadHours();
    const firstMin = Number(await getSetting('support.firstResponseTargetMinutes'));
    const resolutionH = Number(await getSetting('support.resolutionTargetHours'));
    return {
      firstResponseDueAt: addBusinessMinutes(from, firstMin, hours),
      resolutionDueAt: addBusinessMinutes(from, resolutionH * 60, hours),
    };
  } catch (e) {
    console.error('Support SLA due times not set:', (e as Error)?.message);
    return {};
  }
};

type ClockCase = {
  pausedAt: Date | null;
  pausedMinutes: number;
  firstResponseAt: Date | null;
  firstResponseDueAt: Date | null;
  resolutionDueAt: Date | null;
};

/** Clock changes for a status move: pause on `awaiting`, resume (shift due times) on leaving it. */
const clockChange = async (c: ClockCase, from: CaseStatus, to: CaseStatus, now: Date) => {
  if (to === 'awaiting' && from !== 'awaiting') return { pausedAt: now };
  if (from === 'awaiting' && c.pausedAt) {
    const hours = await loadHours();
    const paused = businessMinutesBetween(c.pausedAt, now, hours);
    const shift = (d: Date | null) => (d && paused > 0 ? addBusinessMinutes(d, paused, hours) : d);
    return {
      pausedAt: null,
      pausedMinutes: c.pausedMinutes + paused,
      ...(c.firstResponseAt ? {} : { firstResponseDueAt: shift(c.firstResponseDueAt) }),
      resolutionDueAt: shift(c.resolutionDueAt),
    };
  }
  return {};
};

const withSla = <T extends Parameters<typeof slaOf>[0]>(c: T, now = new Date()) => ({
  ...c,
  sla: slaOf(c, now),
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

  for (let attempt = 1; ; attempt++) {
    try {
      const supportCase = await prisma.supportCase.create({
        data: {
          ...(await initialDue(new Date())),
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
  return { data, meta: { page, limit: take, total, totalPage: Math.max(Math.ceil(total / take), 1) } };
};

/** The requester's own case. Internal notes and staff identities are not shown. */
const myCase = async (userId: string, id: string) => {
  const supportCase = await prisma.supportCase.findFirst({
    where: { id, requesterId: userId },
    select: {
      id: true, caseNumber: true, chatId: true, bookingId: true, jobNumber: true,
      category: true, priority: true, status: true, subject: true,
      createdAt: true, updatedAt: true, resolvedAt: true, closedAt: true,
      csatScore: true, csatAt: true,
    },
  });
  if (!supportCase) throw new AppError(httpStatus.NOT_FOUND, 'Case not found');
  return supportCase;
};

// ---- staff ---------------------------------------------------------------

// Zone scope: scoped staff see cases of their zones and cases without a zone
// (customers have no zone; provisional).
export const zoneWhere = (access: Access) => {
  const f = accessHelpers.zoneFilter(access);
  return f ? { OR: [{ zoneId: f }, { zoneId: null }] } : {};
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
    inboxOrder?: boolean; page?: number; limit?: number;
  },
  access: Access,
) => {
  const page = q.page ?? 1;
  const limit = Math.min(q.limit ?? 20, 100);
  const now = new Date();
  const soon = new Date(now.getTime() + DUE_SOON_MINUTES * 60_000);
  const breached = { OR: [{ firstResponseBreachedAt: { not: null } }, { resolutionBreachedAt: { not: null } }] };
  const dueSoon = {
    status: { in: OPEN_STATUSES },
    pausedAt: null,
    OR: [
      { firstResponseAt: null, firstResponseDueAt: { gt: now, lte: soon } },
      { resolvedAt: null, resolutionDueAt: { gt: now, lte: soon } },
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
  const where = {
    ...zoneWhere(access),
    ...slaWhere,
    ...(q.status ? { status: q.status } : {}),
    ...(q.channel ? { channel: q.channel } : {}),
    ...(q.priority ? { priority: q.priority } : {}),
    ...(q.category ? { category: q.category } : {}),
    ...(q.requesterId ? { requesterId: q.requesterId } : {}),
    ...(q.chatId ? { chatId: q.chatId } : {}),
    ...(q.assigneeId === 'me'
      ? { assigneeId: access.userId }
      : q.assigneeId === 'none'
        ? { assigneeId: null }
        : q.assigneeId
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
  return {
    data: data.map(c => withSla(c, now)),
    meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) },
  };
};

const getCase = async (id: string, access: Access) => {
  const supportCase = await loadCase(id, access);
  const events = await prisma.supportCaseEvent.findMany({
    where: { caseId: id },
    orderBy: { createdAt: 'asc' },
  });
  // P2-SUP-3: opening the case marks it read for the inbox unread count.
  await prisma.supportCase.updateMany({ where: { id }, data: { staffReadAt: new Date() } });
  return { ...withSla(supportCase), events };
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
const moveStatus = async (
  id: string,
  from: CaseStatus,
  to: CaseStatus,
  c: ClockCase,
) => {
  const now = new Date();
  const clock = await clockChange(c, from, to, now);
  // Leaving a final-ish state also drops any pause.
  const settle = to === 'resolved' || to === 'closed' ? { pausedAt: null } : {};
  const res = await prisma.supportCase.updateMany({
    where: { id, status: from },
    data: {
      status: to,
      ...(to === 'resolved' ? { resolvedAt: now } : {}),
      ...(to === 'closed' ? { closedAt: now } : {}),
      // Provisional proxy until agent replies are linked: the first move out
      // of `new` marks the first response.
      ...(from === 'new' && !c.firstResponseAt ? { firstResponseAt: now } : {}),
      ...clock,
      ...settle,
    },
  });
  if (res.count === 0) {
    throw new AppError(httpStatus.CONFLICT, 'Case changed at the same time; reload');
  }
};

const changeStatus = async (
  id: string,
  to: CaseStatus,
  note: string | undefined,
  actor: Actor,
  access: Access,
) => {
  const c = await loadCase(id, access);
  const from = c.status as CaseStatus;
  if (!CASE_TRANSITIONS[from]?.includes(to)) {
    throw new AppError(httpStatus.BAD_REQUEST, `Cannot move a case from ${from} to ${to}`);
  }
  if (to === 'assigned' && !c.assigneeId) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Assign the case to someone first');
  }
  await moveStatus(id, from, to, c);
  await addEvent(id, CASE_EVENT.status, actor, note, { from, to });
  await auditCase(actor, access, 'support.case_status', id, { status: from }, { status: to });
  return loadCase(id, access);
};

const assignCase = async (id: string, assigneeId: string | null, actor: Actor, access: Access) => {
  const c = await loadCase(id, access);
  const from = c.status as CaseStatus;
  if (from === 'closed') throw new AppError(httpStatus.BAD_REQUEST, 'Case is closed');

  if (assigneeId) {
    const assignee = await prisma.user.findFirst({
      where: { id: assigneeId, isDeleted: false },
      select: { id: true, role: true, accountType: true },
    });
    if (!assignee) throw new AppError(httpStatus.NOT_FOUND, 'Assignee not found');
    const theirs = await accessServices.resolveAccess(assignee);
    if (!theirs.permissions.has('support.cases:do')) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Assignee cannot work support cases');
    }
  }

  const to: CaseStatus | null =
    assigneeId && (from === 'new' || from === 'triaged')
      ? 'assigned'
      : !assigneeId && from === 'assigned'
        ? 'triaged'
        : null;

  const res = await prisma.supportCase.updateMany({
    where: { id, status: from },
    data: {
      assigneeId,
      ...(to ? { status: to } : {}),
      ...(from === 'new' && !c.firstResponseAt ? { firstResponseAt: new Date() } : {}),
    },
  });
  if (res.count === 0) {
    throw new AppError(httpStatus.CONFLICT, 'Case changed at the same time; reload');
  }
  await addEvent(id, CASE_EVENT.assigned, actor, undefined, { from: c.assigneeId, to: assigneeId });
  await auditCase(actor, access, 'support.case_assigned', id, { assigneeId: c.assigneeId }, { assigneeId });
  return loadCase(id, access);
};

const changePriority = async (id: string, priority: string, actor: Actor, access: Access) => {
  const c = await loadCase(id, access);
  if (c.status === 'closed') throw new AppError(httpStatus.BAD_REQUEST, 'Case is closed');
  await prisma.supportCase.update({ where: { id }, data: { priority } });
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
  assignCase,
  changePriority,
  addNote,
};
