import { randomBytes } from 'node:crypto';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access, accessHelpers, accessServices } from '../access/access.service';
import { audit } from '../audit/audit.service';
import {
  CASE_EVENT,
  CASE_TRANSITIONS,
  CaseStatus,
  OPEN_STATUSES,
} from './supportCase.constants';

type Actor = { userId: string; role: string; ip?: string | null };

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === 'P2002';

const newCaseNumber = () => {
  const d = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  return `SC-${d}-${randomBytes(3).toString('hex').toUpperCase()}`;
};

const addEvent = (
  caseId: string,
  kind: string,
  actor: { userId: string; role: string } | null,
  text?: string,
  data?: Record<string, unknown>,
) =>
  prisma.supportCaseEvent.create({
    data: {
      caseId,
      kind,
      actorId: actor?.userId ?? null,
      actorRole: actor?.role ?? null,
      text: text ?? null,
      data: (data ?? undefined) as never,
    },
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
    },
  });
  if (!supportCase) throw new AppError(httpStatus.NOT_FOUND, 'Case not found');
  return supportCase;
};

// ---- staff ---------------------------------------------------------------

// Zone scope: scoped staff see cases of their zones and cases without a zone
// (customers have no zone; provisional).
const zoneWhere = (access: Access) => {
  const f = accessHelpers.zoneFilter(access);
  return f ? { OR: [{ zoneId: f }, { zoneId: null }] } : {};
};

const loadCase = async (id: string, access: Access) => {
  const supportCase = await prisma.supportCase.findUnique({ where: { id } });
  if (!supportCase) throw new AppError(httpStatus.NOT_FOUND, 'Case not found');
  if (supportCase.zoneId) accessHelpers.assertZoneAccess(access, supportCase.zoneId);

  return supportCase;
};

const listCases = async (
  q: {
    status?: string; priority?: string; category?: string; assigneeId?: string;
    requesterId?: string; chatId?: string; page?: number; limit?: number;
  },
  access: Access,
) => {
  const page = q.page ?? 1;
  const limit = Math.min(q.limit ?? 20, 100);
  const where = {
    ...zoneWhere(access),
    ...(q.status ? { status: q.status } : {}),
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
      orderBy: [{ createdAt: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  return { data, meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) } };
};

const getCase = async (id: string, access: Access) => {
  const supportCase = await loadCase(id, access);
  const events = await prisma.supportCaseEvent.findMany({
    where: { caseId: id },
    orderBy: { createdAt: 'asc' },
  });
  return { ...supportCase, events };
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
  firstResponseAt: Date | null,
) => {
  const now = new Date();
  const res = await prisma.supportCase.updateMany({
    where: { id, status: from },
    data: {
      status: to,
      ...(to === 'resolved' ? { resolvedAt: now } : {}),
      ...(to === 'closed' ? { closedAt: now } : {}),
      // Provisional proxy until agent replies are linked: the first move out
      // of `new` marks the first response.
      ...(from === 'new' && !firstResponseAt ? { firstResponseAt: now } : {}),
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
  await moveStatus(id, from, to, c.firstResponseAt);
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
