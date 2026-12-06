// AP-15f (CD-124): department SLA. A handoff row records when a case went to a
// department, when the department accepted it and when it resolved it, against
// the targets `sla.department.<dept>.acceptMinutes` / `.resolveMinutes`.
// Operations, Finance, Risk and Compliance handoffs follow a team task (the task's
// acknowledge / complete / cancel drive the row); a Support handoff is opened and
// worked directly. The case owner and the customer SLA clocks are not touched.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { Access } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { getSetting } from '../settings/settings.service';
import { CASE_EVENT } from './supportCase.constants';
import {
  ACTIVE_HANDOFF_STATUSES,
  DEPARTMENTS,
  Department,
  HANDOFF_FROM,
  HandoffAction,
  departmentOfTeam,
  handoffDue,
  handoffPatch,
  handoffSla,
  nextHandoffStatus,
  summariseHandoffs,
} from './supportCase.department';
import { addEvent, loadCase, zoneWhere } from './supportCase.service';
import { loadHours } from './supportCase.slaConfig';

type Actor = { userId: string; role: string; ip?: string | null };

const MAX_REPORT_ROWS = 20_000;
const MAX_FILTER_CASES = 5_000;
const MAX_RANGE_DAYS = 366;

export const loadDepartmentMinutes = async (department: Department) => {
  const [accept, resolve] = await Promise.all([
    getSetting(`sla.department.${department}.acceptMinutes` as never),
    getSetting(`sla.department.${department}.resolveMinutes` as never),
  ]);
  return { acceptMinutes: Number(accept), resolveMinutes: Number(resolve) };
};

type Handoff = NonNullable<Awaited<ReturnType<typeof prisma.supportCaseHandoff.findUnique>>>;

/** A handoff with its computed clock states (`sla`) for the API. */
export const handoffView = (h: Handoff, now = new Date()) => ({ ...h, sla: handoffSla(h, now) });

const openRow = async (
  input: { caseId: string; department: Department; taskId?: string; note?: string | null; handedById: string | null },
  now: Date,
) => {
  const [{ acceptMinutes, resolveMinutes }, hours] = await Promise.all([
    loadDepartmentMinutes(input.department),
    loadHours(),
  ]);
  return prisma.supportCaseHandoff.create({
    data: {
      caseId: input.caseId,
      department: input.department,
      taskId: input.taskId ?? null,
      note: input.note ?? null,
      handedAt: now,
      handedById: input.handedById,
      acceptMinutes,
      resolveMinutes,
      ...handoffDue(now, acceptMinutes, resolveMinutes, hours),
    },
  });
};

/** Applies one action with a conditional update on the status; false when the row had moved on. */
const applyAction = async (h: Handoff, action: HandoffAction, userId: string | null, now: Date) => {
  if (!nextHandoffStatus(h.status, action)) return false;
  const res = await prisma.supportCaseHandoff.updateMany({
    where: { id: h.id, status: { in: HANDOFF_FROM[action] } },
    data: handoffPatch(h, action, now, userId),
  });
  return res.count === 1;
};

// ---- team task hooks ----------------------------------------------------------
// A department SLA row must never stop the task itself, so the hooks only log.

export const openHandoffForTaskSafe = async (
  task: { id: string; caseId: string; team: string; note?: string | null; createdAt?: Date },
  actorId: string,
) => {
  try {
    const department = departmentOfTeam(task.team);
    if (!department) return null;
    return await openRow(
      { caseId: task.caseId, department, taskId: task.id, note: task.note, handedById: actorId },
      task.createdAt ?? new Date(),
    );
  } catch (e) {
    console.error('Department handoff not opened:', describeError(e));
    return null;
  }
};

export const moveHandoffOfTaskSafe = async (
  taskId: string,
  action: HandoffAction,
  actorId: string | null,
  now = new Date(),
) => {
  try {
    const h = await prisma.supportCaseHandoff.findFirst({ where: { taskId } });
    if (!h) return false;
    return await applyAction(h, action, actorId, now);
  } catch (e) {
    console.error('Department handoff not updated:', describeError(e));
    return false;
  }
};

/** A resolved or closed case ends its Support handoffs (task-linked ones end with their task). */
export const resolveSupportHandoffsSafe = async (caseId: string, now = new Date()) => {
  try {
    const rows = await prisma.supportCaseHandoff.findMany({
      where: { caseId, department: 'support', status: { in: ACTIVE_HANDOFF_STATUSES } },
      take: 20,
    });
    for (const h of rows) await applyAction(h, 'resolve', null, now);
    return rows.length;
  } catch (e) {
    console.error('Support handoff not closed with the case:', describeError(e));
    return 0;
  }
};

// ---- direct handoff (Support department) -----------------------------------------

const loadHandoff = async (id: string) => {
  const h = await prisma.supportCaseHandoff.findUnique({ where: { id } });
  if (!h) throw new AppError(httpStatus.NOT_FOUND, 'Handoff not found');
  return h;
};

const auditHandoff = (actor: Actor, access: Access, action: string, id: string, before: unknown, after: unknown) =>
  audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action,
    entityType: 'support_case_handoff',
    entityId: id,
    before,
    after,
    ip: actor.ip,
  });

const handOff = async (
  caseId: string,
  input: { department: Department; note?: string },
  actor: Actor,
  access: Access,
) => {
  if (input.department !== 'support') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Hand a team task to this department; its department SLA starts with the task',
    );
  }
  const c = await loadCase(caseId, access);
  if (c.status === 'resolved' || c.status === 'closed') {
    throw new AppError(httpStatus.BAD_REQUEST, 'Reopen the case before handing it to a department');
  }
  const active = await prisma.supportCaseHandoff.count({
    where: { caseId, department: input.department, status: { in: ACTIVE_HANDOFF_STATUSES } },
  });
  if (active > 0) {
    throw new AppError(httpStatus.CONFLICT, 'This case already has an open handoff to that department');
  }
  const h = await openRow(
    { caseId, department: input.department, note: input.note, handedById: actor.userId },
    new Date(),
  );
  await addEvent(caseId, CASE_EVENT.handoffOpened, actor, input.note, {
    handoffId: h.id,
    department: h.department,
    acceptDueAt: h.acceptDueAt,
    resolveDueAt: h.resolveDueAt,
  });
  await auditHandoff(actor, access, 'support.handoff_opened', h.id, null, { caseId, department: h.department });
  return handoffView(h);
};

const EVENT_OF: Record<HandoffAction, string> = {
  accept: CASE_EVENT.handoffAccepted,
  resolve: CASE_EVENT.handoffResolved,
  cancel: CASE_EVENT.handoffCancelled,
};

const act = async (handoffId: string, action: HandoffAction, actor: Actor, access: Access) => {
  const h = await loadHandoff(handoffId);
  // Zone scope follows the case.
  await loadCase(h.caseId, access);
  if (h.taskId) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This handoff follows a team task: acknowledge, complete or cancel the task instead',
    );
  }
  const now = new Date();
  if (!(await applyAction(h, action, actor.userId, now))) {
    throw new AppError(
      httpStatus.CONFLICT,
      action === 'accept' ? 'Handoff is not waiting to be accepted' : 'Handoff is already finished',
    );
  }
  const after = await loadHandoff(handoffId);
  const sla = handoffSla(after, now);
  await addEvent(h.caseId, EVENT_OF[action], actor, undefined, {
    handoffId,
    department: h.department,
    ...(action === 'accept' ? { late: sla.accept === 'breached' } : {}),
    ...(action === 'resolve' ? { late: sla.resolve === 'breached' } : {}),
  });
  await auditHandoff(actor, access, `support.handoff_${action}`, handoffId, { status: h.status }, { status: after.status });
  return handoffView(after, now);
};

// ---- reads -------------------------------------------------------------------------

const listForCase = async (caseId: string, now = new Date()) => {
  const rows = await prisma.supportCaseHandoff.findMany({
    where: { caseId },
    orderBy: { handedAt: 'desc' },
    take: 100,
  });
  return rows.map(h => handoffView(h, now));
};

/** The handoff a list row shows: the active one that is due first, else the latest. */
export const departmentSlaOfCases = async (caseIds: string[], now = new Date()) => {
  const out = new Map<string, ReturnType<typeof handoffView>>();
  if (!caseIds.length) return out;
  const rows = await prisma.supportCaseHandoff.findMany({
    where: { caseId: { in: caseIds } },
    orderBy: { handedAt: 'desc' },
    take: 1000,
  });
  const isActive = (h: { status: string }) => ACTIVE_HANDOFF_STATUSES.includes(h.status as never);
  for (const h of rows) {
    const cur = out.get(h.caseId);
    if (!cur) {
      out.set(h.caseId, handoffView(h, now));
    } else if (isActive(h) && (!isActive(cur) || h.resolveDueAt.getTime() < cur.resolveDueAt.getTime())) {
      out.set(h.caseId, handoffView(h, now));
    }
  }
  return out;
};

/** Stored-field form of `handoffSla(...).state`, for filtering. */
export const departmentSlaWhere = (state: string | undefined, now: Date) => {
  const breached = {
    status: { not: 'cancelled' },
    OR: [
      { acceptMet: false },
      { resolveMet: false },
      { status: 'open', acceptDueAt: { lt: now } },
      { status: { in: ACTIVE_HANDOFF_STATUSES }, resolveDueAt: { lt: now } },
    ],
  };
  if (state === 'breached') return breached;
  if (state === 'met') return { status: 'resolved', acceptMet: true, resolveMet: true };
  if (state === 'running') {
    return {
      OR: [
        { status: 'open', acceptDueAt: { gte: now }, resolveDueAt: { gte: now } },
        { status: 'accepted', acceptMet: true, resolveDueAt: { gte: now } },
      ],
    };
  }
  return { status: { not: 'cancelled' } };
};

/** Case ids for the case list filter (department and / or department SLA state); null = no filter. */
export const caseIdsForDepartmentFilter = async (
  q: { department?: string; departmentSla?: string },
  now = new Date(),
): Promise<string[] | null> => {
  if (!q.department && !q.departmentSla) return null;
  const rows = await prisma.supportCaseHandoff.findMany({
    where: { ...(q.department ? { department: q.department } : {}), ...departmentSlaWhere(q.departmentSla, now) },
    select: { caseId: true },
    orderBy: { handedAt: 'desc' },
    take: MAX_FILTER_CASES,
  });
  return Array.from(new Set(rows.map(r => r.caseId)));
};

/**
 * Handoffs across cases (the Case Assignment screen): active ones by default, soonest
 * resolve time first. Zone scope follows the case.
 */
const queue = async (
  q: { department?: string; departmentSla?: string; page?: number; limit?: number },
  access: Access,
) => {
  const page = q.page ?? 1;
  const limit = Math.min(q.limit ?? 20, 100);
  const now = new Date();
  const scope = zoneWhere(access);
  const visible = Object.keys(scope).length
    ? await prisma.supportCase.findMany({ where: scope, select: { id: true }, take: MAX_FILTER_CASES })
    : null;
  const where = {
    AND: [
      q.departmentSla ? departmentSlaWhere(q.departmentSla, now) : { status: { in: ACTIVE_HANDOFF_STATUSES } },
      q.department ? { department: q.department } : {},
      visible ? { caseId: { in: visible.map(v => v.id) } } : {},
    ],
  };
  const [total, rows] = await Promise.all([
    prisma.supportCaseHandoff.count({ where }),
    prisma.supportCaseHandoff.findMany({
      where,
      orderBy: [{ resolveDueAt: 'asc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  const cases = await prisma.supportCase.findMany({
    where: { id: { in: rows.map(r => r.caseId) } },
    select: { id: true, caseNumber: true, subject: true, category: true, priority: true, status: true, assigneeId: true },
  });
  const byId = new Map(cases.map(c => [c.id, c]));
  return {
    data: rows.map(r => ({ ...handoffView(r, now), case: byId.get(r.caseId) ?? null })),
    meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) },
  };
};

const dayStart = (s: string) => new Date(`${s}T00:00:00.000Z`);

/** Per-department count, met %, average accept and resolve minutes for handoffs made in the range. */
const report = async (q: { from?: string; to?: string; department?: string }, access: Access) => {
  const now = new Date();
  const to = q.to ? new Date(dayStart(q.to).getTime() + 86_400_000) : now;
  const from = q.from ? dayStart(q.from) : new Date(to.getTime() - 30 * 86_400_000);
  if (!(from.getTime() < to.getTime())) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The start date must be before the end date');
  }
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86_400_000) {
    throw new AppError(httpStatus.BAD_REQUEST, `The range may cover at most ${MAX_RANGE_DAYS} days`);
  }
  // Zone-scoped staff count handoffs of cases they can see only.
  const scope = zoneWhere(access);
  const visible = Object.keys(scope).length
    ? await prisma.supportCase.findMany({ where: scope, select: { id: true }, take: MAX_FILTER_CASES })
    : null;
  const rows = await prisma.supportCaseHandoff.findMany({
    where: {
      handedAt: { gte: from, lt: to },
      ...(q.department ? { department: q.department } : {}),
      ...(visible ? { caseId: { in: visible.map(v => v.id) } } : {}),
    },
    select: {
      department: true,
      status: true,
      handedAt: true,
      acceptDueAt: true,
      resolveDueAt: true,
      acceptedAt: true,
      resolvedAt: true,
      acceptMet: true,
      resolveMet: true,
    },
    orderBy: { handedAt: 'desc' },
    take: MAX_REPORT_ROWS,
  });
  const all = summariseHandoffs(rows, await loadHours(), now);
  const departments = q.department ? all.filter(d => d.department === q.department) : all;
  const targets = await Promise.all(
    departments.map(async d => ({ department: d.department, ...(await loadDepartmentMinutes(d.department)) })),
  );
  const targetOf = new Map(targets.map(t => [t.department, t]));
  return {
    from,
    to,
    generatedAt: now,
    truncated: rows.length >= MAX_REPORT_ROWS,
    departments: departments.map(d => ({
      ...d,
      acceptTargetMinutes: targetOf.get(d.department)?.acceptMinutes ?? null,
      resolveTargetMinutes: targetOf.get(d.department)?.resolveMinutes ?? null,
    })),
  };
};

export const supportDepartmentServices = {
  handOff,
  accept: (id: string, actor: Actor, access: Access) => act(id, 'accept', actor, access),
  resolve: (id: string, actor: Actor, access: Access) => act(id, 'resolve', actor, access),
  cancel: (id: string, actor: Actor, access: Access) => act(id, 'cancel', actor, access),
  listForCase,
  queue,
  report,
};

export { DEPARTMENTS };
