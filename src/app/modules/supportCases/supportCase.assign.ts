// P2-SUP-6 (CD-83): support case assignment. Automatic by default
// (urgency -> skill -> zone -> availability -> workload, with caps), manual pick
// by authorised agents, reassignment by the CX Supervisor or an Operations
// Manager, and a shared queue for cases nobody can take. Every claim is a
// conditional update (`assigneeId` still null / still the same agent), so two
// assigners can never both win a case. The owner stays until closure or a
// documented (reasoned) reassignment. Every change is a case event and an audit row.
import { unset } from '../../utils/unset';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { PROFILE_PERMISSIONS } from '../access/access.constants';
import { Access, accessServices } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { notificationService } from '../notifications/notification.service';
import { getSetting } from '../settings/settings.service';
import { CASE_EVENT, CaseStatus, OPEN_STATUSES } from './supportCase.constants';
import {
  AssignmentCaps,
  RoutingCandidate,
  atCap,
  pickAgent,
  sortQueue,
} from './supportCase.routing';
import { addEvent, loadCase, zoneWhere } from './supportCase.service';
import { addBusinessMinutes } from './supportCase.sla';
import { loadHours } from './supportCase.slaConfig';
import { cxSupervisors, operationsManagers } from './supportCase.tasks.service';

type Actor = { userId: string; role: string; ip?: string | null };

const QUEUE_STATUSES = ['new', 'triaged'];
const SYSTEM = { actorId: null, actorRole: 'system' } as const;

export const loadCaps = async (): Promise<AssignmentCaps> => ({
  maxActive: Number(await getSetting('support.assignment.maxActiveCases')),
  maxUrgent: Number(await getSetting('support.assignment.maxUrgentCases')),
});

const assignableProfiles = () =>
  Object.entries(PROFILE_PERMISSIONS)
    .filter(([, perms]) => perms.has('support.cases:do'))
    .map(([profile]) => profile);

/** Staff who may work support cases, with their routing data and current load. */
export const loadCandidates = async (): Promise<RoutingCandidate[]> => {
  const staff = await prisma.staffAccess.findMany({
    where: { profiles: { hasSome: assignableProfiles() } },
    select: { userId: true, profiles: true, zoneIds: true, allZones: true, isFounderDeputy: true },
    take: 200,
  });
  if (!staff.length) return [];
  const ids = staff.map(s => s.userId);
  const [users, agents, load] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: ids }, isDeleted: false },
      select: { id: true, role: true, accountType: true },
    }),
    prisma.supportAgent.findMany({ where: { userId: { in: ids } } }),
    prisma.supportCase.findMany({
      where: { assigneeId: { in: ids }, status: { in: OPEN_STATUSES } },
      select: { assigneeId: true, priority: true },
      take: 5000,
    }),
  ]);
  const userOf = new Map(users.map(u => [u.id, u]));
  const agentOf = new Map(agents.map(a => [a.userId, a]));
  const out: RoutingCandidate[] = [];
  for (const row of staff) {
    const user = userOf.get(row.userId);
    if (!user) continue;
    const access = accessServices.buildAccess(user as never, row);
    if (!access.permissions.has('support.cases:do')) continue;
    const mine = load.filter(l => l.assigneeId === row.userId);
    const agent = agentOf.get(row.userId);
    out.push({
      userId: row.userId,
      available: agent?.available ?? false,
      skills: agent?.skills ?? [],
      zoneIds: agent?.zoneIds ?? [],
      scopeZoneIds: access.zoneIds,
      active: mine.length,
      urgent: mine.filter(l => l.priority === 'urgent').length,
    });
  }
  return out;
};

const auditCase = (
  who: { actorId: string | null; actorRole: string; actorProfiles?: string[]; ip?: string | null },
  action: string,
  caseId: string,
  before: unknown,
  after: unknown,
  reason?: string,
) =>
  audit.record({
    actorId: who.actorId,
    actorRole: who.actorRole,
    actorProfiles: who.actorProfiles,
    action,
    entityType: 'support_case',
    entityId: caseId,
    before,
    after,
    reason: reason ?? null,
    ip: who.ip,
  });

const notifyAgent = async (
  userId: string,
  c: { id: string; caseNumber: string },
  title: string,
  message: string,
) => {
  try {
    await notificationService.createNotificationForUser({
      userId,
      type: 'support_case_assigned',
      title,
      message,
      data: { caseId: c.id, caseNumber: c.caseNumber },
    });
  } catch (e) {
    console.error('Support assignment notification failed:', describeError(e));
  }
};

/** Active and urgent open cases of one agent (optionally leaving one case out). */
const loadOf = async (userId: string, exceptCaseId?: string) => {
  const where = {
    assigneeId: userId,
    status: { in: OPEN_STATUSES },
    ...(exceptCaseId ? { id: { not: exceptCaseId } } : {}),
  };
  const [active, urgent] = await Promise.all([
    prisma.supportCase.count({ where }),
    prisma.supportCase.count({ where: { ...where, priority: 'urgent' } }),
  ]);
  return { active, urgent };
};

// ---- automatic assignment -----------------------------------------------------

type QueuedCase = {
  id: string;
  caseNumber: string;
  category: string;
  priority: string;
  zoneId: string | null;
  status: string;
  createdAt: Date;
  returnedFromId: string | null;
};

const claimAuto = async (
  c: QueuedCase,
  agent: RoutingCandidate,
  caps: AssignmentCaps,
  dueAt: Date,
  now: Date,
) => {
  const res = await prisma.supportCase.updateMany({
    where: { id: c.id, AND: [unset('assigneeId')], status: { in: QUEUE_STATUSES } },
    data: {
      assigneeId: agent.userId,
      status: 'assigned',
      assignedAt: now,
      assignMode: 'auto',
      acceptedAt: null,
      acceptDueAt: dueAt,
      returnedFromId: null,
    },
  });
  if (res.count !== 1) return false;

  // Two cases claimed for the same agent at once can both pass the in-memory
  // check; the recount undoes the claim that went over a cap.
  const held = await loadOf(agent.userId);
  if (held.active > caps.maxActive || held.urgent > caps.maxUrgent) {
    await prisma.supportCase.updateMany({
      where: { id: c.id, assigneeId: agent.userId, AND: [unset('acceptedAt')], assignMode: 'auto' },
      data: {
        assigneeId: null,
        status: c.status,
        assignedAt: null,
        assignMode: null,
        acceptDueAt: null,
        returnedFromId: c.returnedFromId,
      },
    });
    return false;
  }

  await addEvent(c.id, CASE_EVENT.assigned, null, undefined, {
    from: null,
    to: agent.userId,
    mode: 'auto',
    acceptDueAt: dueAt.toISOString(),
  });
  await auditCase(SYSTEM, 'support.case_assigned', c.id, { assigneeId: null }, {
    assigneeId: agent.userId,
    mode: 'auto',
  });
  await notifyAgent(
    agent.userId,
    c,
    'Support case assigned',
    `Case ${c.caseNumber} is assigned to you. Please accept it.`,
  );
  return true;
};

// P2-SUP-10 (CD-92): acceptance timeout by priority (Urgent 2, Normal 10; High and Low follow Normal).
const ACCEPT_PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export type AcceptMinutes = Record<(typeof ACCEPT_PRIORITIES)[number], number>;

export const loadAcceptMinutes = async (): Promise<AcceptMinutes> => {
  const values = await Promise.all(
    ACCEPT_PRIORITIES.map(p => getSetting(`support.assignment.acceptMinutes.${p}` as never)),
  );
  return Object.fromEntries(ACCEPT_PRIORITIES.map((p, i) => [p, Number(values[i])])) as AcceptMinutes;
};

/** Minutes for a priority; an unknown priority uses Normal. */
export const acceptMinutesFor = (priority: string, m: AcceptMinutes) =>
  (ACCEPT_PRIORITIES as readonly string[]).includes(priority)
    ? m[priority as keyof AcceptMinutes]
    : m.normal;

/**
 * Tries to assign queued (unassigned, new or triaged) cases, urgent first.
 * Cases nobody can take stay in the shared queue. Returns how many were assigned.
 */
export const assignQueued = async (now = new Date(), onlyIds?: string[]): Promise<number> => {
  if (!(await getSetting('support.assignment.autoEnabled'))) return 0;
  const queued = await prisma.supportCase.findMany({
    where: {
      AND: [unset('assigneeId')],
      status: { in: QUEUE_STATUSES },
      ...(onlyIds ? { id: { in: onlyIds } } : {}),
    },
    select: {
      id: true, caseNumber: true, category: true, priority: true, zoneId: true,
      status: true, createdAt: true, returnedFromId: true,
    },
    orderBy: { createdAt: 'asc' },
    take: 200,
  });
  if (!queued.length) return 0;
  const candidates = await loadCandidates();
  if (!candidates.length) return 0;
  const [caps, minutes, hours] = await Promise.all([loadCaps(), loadAcceptMinutes(), loadHours()]);
  let assigned = 0;
  for (const c of sortQueue(queued)) {
    const pick = pickAgent(candidates, c, caps);
    if (!pick) continue;
    const dueAt = addBusinessMinutes(now, acceptMinutesFor(c.priority, minutes), hours);
    if (await claimAuto(c, pick, caps, dueAt, now)) {
      assigned++;
      pick.active++;
      if (c.priority === 'urgent') pick.urgent++;
    }
  }
  return assigned;
};

/** Best effort at case creation; the minute sweep retries what stays queued. Never throws. */
export const autoAssignSafe = async (caseId: string) => {
  try {
    await assignQueued(new Date(), [caseId]);
  } catch (e) {
    console.error('Support auto-assignment failed:', describeError(e));
  }
};

// ---- acceptance and return to the queue -------------------------------------------

type PendingCase = {
  id: string;
  assigneeId: string | null;
  status: string;
  caseNumber?: string;
  priority?: string;
};

/** CD-92: an unaccepted case that returns to the queue alerts the CX Supervisor(s). Never throws. */
const alertSupervisorsOfReturn = async (c: PendingCase) => {
  try {
    const to = (await cxSupervisors()).filter(u => u !== c.assigneeId);
    if (!to.length) {
      console.warn('Unaccepted support case returned with no CX Supervisor to alert');
      return 0;
    }
    await notificationService.createNotificationForUsers(to, {
      type: 'support_case_unaccepted',
      title: 'Support case not accepted',
      message: `Case ${c.caseNumber ?? c.id}${c.priority ? ` (${c.priority})` : ''} was not accepted in time and is back in the queue.`,
      data: { caseId: c.id, caseNumber: c.caseNumber ?? null, priority: c.priority ?? null },
    } as never);
    return to.length;
  } catch (e) {
    console.error('Unaccepted case alert failed:', describeError(e));
    return 0;
  }
};

/** An unaccepted assignment goes back to the shared queue; the previous agent is skipped next time. */
const returnToQueue = async (
  c: PendingCase,
  reason: 'accept_timeout' | 'agent_unavailable',
  dueBefore?: Date,
) => {
  if (!c.assigneeId) return false;
  const res = await prisma.supportCase.updateMany({
    where: {
      id: c.id,
      assigneeId: c.assigneeId,
      AND: [unset('acceptedAt')],
      status: c.status,
      ...(dueBefore ? { acceptDueAt: { lte: dueBefore } } : {}),
    },
    data: {
      assigneeId: null,
      status: c.status === 'assigned' ? 'triaged' : c.status,
      assignedAt: null,
      assignMode: null,
      acceptDueAt: null,
      returnedFromId: c.assigneeId,
    },
  });
  if (res.count !== 1) return false;
  await addEvent(c.id, CASE_EVENT.returned, null, undefined, { from: c.assigneeId, reason });
  await auditCase(
    SYSTEM,
    'support.case_assignment_returned',
    c.id,
    { assigneeId: c.assigneeId },
    { assigneeId: null, reason },
    reason,
  );
  if (reason === 'accept_timeout') await alertSupervisorsOfReturn(c);
  return true;
};

/** The assignee takes the case: it stays theirs until closure or a documented reassignment. */
const accept = async (id: string, actor: Actor, access: Access) => {
  const c = await loadCase(id, access);
  if (c.assigneeId !== actor.userId) {
    throw new AppError(httpStatus.FORBIDDEN, 'This case is not assigned to you');
  }
  if (c.acceptedAt) return c;
  const res = await prisma.supportCase.updateMany({
    where: { id, assigneeId: actor.userId, AND: [unset('acceptedAt')], status: { in: OPEN_STATUSES } },
    data: { acceptedAt: new Date(), acceptDueAt: null },
  });
  if (res.count !== 1) {
    throw new AppError(httpStatus.CONFLICT, 'Case changed at the same time; reload');
  }
  await addEvent(id, CASE_EVENT.accepted, actor, undefined, { assigneeId: actor.userId });
  await auditCase(
    { actorId: actor.userId, actorRole: actor.role, actorProfiles: access.profiles, ip: actor.ip },
    'support.case_accepted',
    id,
    { accepted: false },
    { accepted: true },
  );
  return loadCase(id, access);
};

/** Minute sweep: return timed-out assignments, then try to place queued cases. */
export const runAssignmentSweep = async (now = new Date()) => {
  const due = await prisma.supportCase.findMany({
    where: {
      AND: [unset('acceptedAt')],
      acceptDueAt: { lte: now },
      assigneeId: { not: null },
      status: { in: OPEN_STATUSES },
    },
    select: {
      id: true, assigneeId: true, status: true, assignedAt: true, firstResponseAt: true,
      caseNumber: true, priority: true,
    },
    take: 100,
  });
  let returned = 0;
  for (const c of due) {
    // A human reply since the assignment counts as taking the case.
    if (c.firstResponseAt && c.assignedAt && c.firstResponseAt >= c.assignedAt) {
      const res = await prisma.supportCase.updateMany({
        where: { id: c.id, assigneeId: c.assigneeId, AND: [unset('acceptedAt')] },
        data: { acceptedAt: now, acceptDueAt: null },
      });
      if (res.count === 1) {
        await addEvent(c.id, CASE_EVENT.accepted, null, undefined, {
          assigneeId: c.assigneeId,
          implicit: true,
        });
      }
      continue;
    }
    if (await returnToQueue(c, 'accept_timeout', now)) returned++;
  }
  const assigned = await assignQueued(now);
  return { returned, assigned };
};

/** An agent who goes unavailable gives back what they have not accepted. */
const returnPendingOf = async (userId: string) => {
  const pending = await prisma.supportCase.findMany({
    where: { assigneeId: userId, AND: [unset('acceptedAt')], status: { in: OPEN_STATUSES } },
    select: { id: true, assigneeId: true, status: true },
    take: 100,
  });
  let n = 0;
  for (const c of pending) if (await returnToQueue(c, 'agent_unavailable')) n++;
  return n;
};

// ---- manual assignment ---------------------------------------------------------------

/** CX Supervisor or an authorised Operations Manager (exceptions); never the Founder (CD-91). */
export const canReassign = async (access: Access) =>
  access.profiles.includes('CXS') ||
  access.profiles.includes('OPM') ||
  (await cxSupervisors()).includes(access.userId) ||
  (await operationsManagers()).includes(access.userId);

const manualAssign = async (
  id: string,
  assigneeId: string | null,
  reason: string | undefined,
  actor: Actor,
  access: Access,
) => {
  const c = await loadCase(id, access);
  const from = c.status as CaseStatus;
  if (from === 'closed') throw new AppError(httpStatus.BAD_REQUEST, 'Case is closed');
  if (assigneeId === c.assigneeId) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The case already has this owner');
  }

  const supervisor = await canReassign(access);
  const pickForSelf = !c.assigneeId && assigneeId === actor.userId;
  if (!supervisor && !(access.permissions.has('support.cases:do') && pickForSelf)) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You can pick an unassigned case for yourself; only the CX Supervisor or an Operations Manager can assign or reassign',
    );
  }
  // The owner stays until closure or a documented reassignment.
  const reasonText = reason?.trim();
  if (c.assigneeId && !reasonText) {
    throw new AppError(httpStatus.BAD_REQUEST, 'A reason is required to reassign a case');
  }

  if (assigneeId) {
    const assignee = await prisma.user.findFirst({
      where: { id: assigneeId, isDeleted: false },
      select: { id: true, role: true, accountType: true },
    });
    if (!assignee) throw new AppError(httpStatus.NOT_FOUND, 'Assignee not found');
    const row = await prisma.staffAccess.findUnique({ where: { userId: assigneeId } });
    const theirs = accessServices.buildAccess(assignee as never, row);
    if (!theirs.permissions.has('support.cases:do')) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Assignee cannot work support cases');
    }
    if (c.zoneId && theirs.zoneIds && !theirs.zoneIds.includes(c.zoneId)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Assignee does not cover this zone');
    }
    // Caps hold for a manual pick too.
    const load = await loadOf(assigneeId, id);
    if (atCap(load, c.priority, await loadCaps())) {
      throw new AppError(httpStatus.CONFLICT, 'Assignee is at the case limit', '', 'ASSIGNEE_AT_CAP');
    }
  }

  const now = new Date();
  const to: CaseStatus | null =
    assigneeId && (from === 'new' || from === 'triaged')
      ? 'assigned'
      : !assigneeId && from === 'assigned'
        ? 'triaged'
        : null;
  // Conditional on the owner we read: a concurrent assigner makes this fail with 409.
  const res = await prisma.supportCase.updateMany({
    where: { id, status: from, assigneeId: c.assigneeId },
    data: {
      assigneeId,
      ...(to ? { status: to } : {}),
      assignedAt: assigneeId ? now : null,
      assignMode: assigneeId ? 'manual' : null,
      acceptedAt: assigneeId ? now : null,
      acceptDueAt: null,
      returnedFromId: null,
    },
  });
  if (res.count !== 1) {
    throw new AppError(httpStatus.CONFLICT, 'Case changed at the same time; reload');
  }
  await addEvent(id, CASE_EVENT.assigned, actor, reasonText, {
    from: c.assigneeId,
    to: assigneeId,
    mode: 'manual',
    ...(reasonText ? { reason: reasonText } : {}),
  });
  await auditCase(
    { actorId: actor.userId, actorRole: actor.role, actorProfiles: access.profiles, ip: actor.ip },
    'support.case_assigned',
    id,
    { assigneeId: c.assigneeId },
    { assigneeId, mode: 'manual' },
    reasonText,
  );
  if (assigneeId && assigneeId !== actor.userId) {
    await notifyAgent(assigneeId, c, 'Support case assigned', `Case ${c.caseNumber} was assigned to you.`);
  }
  return loadCase(id, access);
};

// ---- agents and the queue -------------------------------------------------------------

const updateAgent = async (
  userId: string,
  patch: { available?: boolean; skills?: string[]; zoneIds?: string[] },
  actor: Actor,
  access: Access,
) => {
  const own = userId === actor.userId;
  const routingChange = patch.skills !== undefined || patch.zoneIds !== undefined;
  if (!(await canReassign(access)) && !(own && !routingChange)) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You can change your own availability; skills and zones are set by the CX Supervisor',
    );
  }
  const user = await prisma.user.findFirst({
    where: { id: userId, isDeleted: false },
    select: { id: true, role: true, accountType: true },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  const row = await prisma.staffAccess.findUnique({ where: { userId } });
  if (!accessServices.buildAccess(user as never, row).permissions.has('support.cases:do')) {
    throw new AppError(httpStatus.BAD_REQUEST, 'This user cannot work support cases');
  }
  const before = await prisma.supportAgent.findUnique({ where: { userId } });
  const data = {
    ...(patch.available !== undefined ? { available: patch.available } : {}),
    ...(patch.skills !== undefined ? { skills: patch.skills } : {}),
    ...(patch.zoneIds !== undefined ? { zoneIds: patch.zoneIds } : {}),
    updatedById: actor.userId,
  };
  const agent = await prisma.supportAgent.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
  });
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action: 'support.agent_updated',
    entityType: 'support_agent',
    entityId: userId,
    before: before && { available: before.available, skills: before.skills, zoneIds: before.zoneIds },
    after: { available: agent.available, skills: agent.skills, zoneIds: agent.zoneIds },
    ip: actor.ip,
  });
  const returned = patch.available === false ? await returnPendingOf(userId) : 0;
  return { agent, returned };
};

/** Queue, caps and agent load for the assignment screen (the queue is zone scoped). */
const overview = async (access: Access) => {
  const where = { ...zoneWhere(access), AND: [unset('assigneeId')], status: { in: QUEUE_STATUSES } };
  const pendingWhere = {
    ...zoneWhere(access),
    AND: [unset('acceptedAt')],
    assigneeId: { not: null },
    status: { in: OPEN_STATUSES },
  };
  const [autoEnabled, caps, queueTotal, items, pending, candidates] = await Promise.all([
    getSetting('support.assignment.autoEnabled'),
    loadCaps(),
    prisma.supportCase.count({ where }),
    prisma.supportCase.findMany({
      where,
      select: {
        id: true, caseNumber: true, category: true, priority: true,
        zoneId: true, createdAt: true, returnedFromId: true,
      },
      orderBy: { createdAt: 'asc' },
      take: 100,
    }),
    prisma.supportCase.count({ where: pendingWhere }),
    loadCandidates(),
  ]);
  const names = candidates.length
    ? await prisma.user.findMany({
        where: { id: { in: candidates.map(a => a.userId) } },
        select: { id: true, name: true },
      })
    : [];
  const nameOf = new Map(names.map(n => [n.id, n.name]));
  return {
    autoEnabled,
    caps,
    queue: {
      total: queueTotal,
      oldestAt: items[0]?.createdAt ?? null,
      items: sortQueue(items),
    },
    pendingAcceptance: pending,
    agents: candidates.map(a => ({
      ...a,
      name: nameOf.get(a.userId) ?? null,
      atCap: a.active >= caps.maxActive,
    })),
  };
};

export const supportAssignServices = {
  manualAssign,
  accept,
  updateAgent,
  overview,
  runAssignmentSweep,
  assignQueued,
  autoAssignSafe,
};
