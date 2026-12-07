// AP-15f (CD-124): department SLA. A handoff row records when a case went to a
// department, when the department accepted it and when it resolved it, against
// the targets `sla.department.<dept>.acceptMinutes` / `.resolveMinutes`.
// Operations, Finance, Risk and Compliance handoffs follow a team task (the task's
// acknowledge / complete / cancel drive the row); a Support handoff is opened and
// worked directly. The case owner and the customer SLA clocks are not touched.
// BO-1 (CD-129, CD-130): engine v2. Targets come from the matrix and task categories
// (supportCase.ola.ts + `OlaTarget` overrides), any department can be handed a task
// directly, several run in parallel, and the ladder sweep lives here.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { unset } from '../../utils/unset';
import { Access } from '../access/access.service';
import { notificationService } from '../notifications/notification.service';
import { audit } from '../audit/audit.service';
import { getSetting } from '../settings/settings.service';
import { CASE_EVENT } from './supportCase.constants';
import {
  ACTIVE_HANDOFF_STATUSES,
  DEPARTMENTS,
  DEPARTMENT_LABEL,
  Department,
  HANDOFF_FROM,
  HandoffAction,
  departmentOfTeam,
  handoffPatch,
  handoffSla,
  nextHandoffStatus,
  summariseBy,
  summariseHandoffs,
} from './supportCase.department';
import {
  DEFAULT_LADDER,
  DEFAULT_MATRIX,
  OLA_BREACH_STEP,
  OLA_PRIORITIES,
  OLA_TIERS,
  OlaLadderConfig,
  OlaOverride,
  OlaStep,
  TASK_CATEGORIES,
  effectiveDue,
  endWaitPatch,
  hoursOfCalendar,
  olaFlags,
  olaLadderTimes,
  olaPriority,
  olaStepDue,
  olaStepsToFire,
  olaTargetFor,
  olaTier,
  taskCategoryOf,
  waitPausesResolve,
} from './supportCase.ola';
import { TEAM_PERMISSION, Team, parseIdList } from './supportCase.tasks';
import { addEvent, loadCase, zoneWhere } from './supportCase.service';
import { loadHours } from './supportCase.slaConfig';

type Actor = { userId: string; role: string; ip?: string | null };

const MAX_REPORT_ROWS = 20_000;
const MAX_FILTER_CASES = 5_000;
const MAX_RANGE_DAYS = 366;

// ---- targets -------------------------------------------------------------------

/** Stored overrides; a read failure falls back to the defaults (a handover is never stopped by it). */
export const loadOlaOverrides = async (): Promise<OlaOverride[]> => {
  try {
    return (await prisma.olaTarget.findMany({ take: 1000 })) ?? [];
  } catch (e) {
    console.error('SLA targets not read, defaults used:', describeError(e));
    return [];
  }
};

const numberSetting = async (key: string, fallback: number) => {
  try {
    const v = Number(await getSetting(key as never));
    return Number.isFinite(v) && v > 0 ? v : fallback;
  } catch {
    return fallback;
  }
};

export const loadOlaLadder = async (): Promise<OlaLadderConfig> => ({
  reminderPercent: await numberSetting('sla.department.reminderPercent', DEFAULT_LADDER.reminderPercent),
  supervisorPercent: await numberSetting('sla.department.supervisorPercent', DEFAULT_LADDER.supervisorPercent),
  seniorMinutes: await numberSetting('sla.department.seniorEscalationMinutes', DEFAULT_LADDER.seniorMinutes),
});

type PlanCase = {
  priority: string;
  category: string;
  slaProfile?: string | null;
  resolutionDueAt?: Date | null;
  resolvedAt?: Date | null;
  zoneId?: string | null;
};

/**
 * Target, calendar and due times of one handover of a case to a department. The
 * resolve time is never later than the customer's resolution time still ahead.
 */
export const planHandoff = async (c: PlanCase, department: Department, taskCategory: string | null, now: Date) => {
  const [overrides, staffed] = await Promise.all([loadOlaOverrides(), loadHours()]);
  const priority = olaPriority(c.priority);
  const customerTier = olaTier(c.slaProfile);
  const target = olaTargetFor({ department, priority, taskCategory, tier: customerTier }, overrides);
  const flags = olaFlags(c, taskCategory);
  const due = effectiveDue(
    now,
    target.acceptMinutes,
    target.resolveMinutes,
    hoursOfCalendar(flags.calendar, staffed),
    c.resolvedAt ? null : c.resolutionDueAt,
  );
  return {
    priority,
    customerTier,
    taskCategory: taskCategoryOf(taskCategory)?.department === department ? taskCategory : null,
    acceptMinutes: target.acceptMinutes,
    resolveMinutes: target.resolveMinutes,
    targetSource: target.source,
    calendar: flags.calendar,
    bypassLadder: flags.bypass,
    zoneId: c.zoneId ?? null,
    ...due,
  };
};
export type HandoffPlan = Awaited<ReturnType<typeof planHandoff>>;

type Handoff = NonNullable<Awaited<ReturnType<typeof prisma.supportCaseHandoff.findUnique>>>;

/** A handoff with its computed clock states (`sla`) for the API. */
export const handoffView = (h: Handoff, now = new Date()) => ({
  ...h,
  taskCategoryLabel: taskCategoryOf(h.taskCategory)?.label ?? null,
  sla: handoffSla(h, now),
});

// ---- who is told ------------------------------------------------------------------

const TEAM_OF_DEPARTMENT: Record<Department, Team | null> = {
  support: null,
  operations: 'operations',
  finance: 'finance',
  risk: 'fraud_risk',
  compliance: 'compliance',
};

/** The permission that makes a user a member of a department. */
export const DEPARTMENT_PERMISSION: Record<Department, string> = {
  support: 'support.cases:do',
  operations: TEAM_PERMISSION.operations,
  finance: TEAM_PERMISSION.finance,
  risk: TEAM_PERMISSION.fraud_risk,
  compliance: TEAM_PERMISSION.compliance,
};

const ids = async (key: string): Promise<string[]> => {
  try {
    return parseIdList(await getSetting(key as never));
  } catch {
    return [];
  }
};

const staffWithProfiles = async (profiles: string[]): Promise<string[]> => {
  try {
    const rows = await prisma.staffAccess.findMany({
      where: { profiles: { hasSome: profiles } },
      select: { userId: true },
      take: 50,
    });
    return (rows ?? []).map(r => r.userId);
  } catch {
    return [];
  }
};

const cxSupervisors = async () => {
  const set = await ids('support.cxSupervisorIds');
  return set.length ? set : staffWithProfiles(['CXS']);
};

/** Department supervisor: the setting, else the team leads (Support: the CX Supervisor). */
const supervisorsOf = async (d: Department) => {
  const set = await ids(`sla.department.${d}.supervisorIds`);
  if (set.length) return set;
  const team = TEAM_OF_DEPARTMENT[d];
  return team ? ids(`support.team.${team}.leadIds`) : cxSupervisors();
};

// CD-129 escalation owners, used when neither the head nor the supervisor is set.
const HEAD_PROFILE: Record<Department, string> = {
  support: 'CXS',
  operations: 'OPM',
  finance: 'FAP',
  risk: 'OPM',
  compliance: 'OPM',
};

/** Department head: the setting, else the supervisor, else staff with the escalation owner's profile. */
const headsOf = async (d: Department) => {
  const set = await ids(`sla.department.${d}.headIds`);
  if (set.length) return set;
  const supervisors = await supervisorsOf(d);
  return supervisors.length ? supervisors : staffWithProfiles([HEAD_PROFILE[d]]);
};

/** Senior management: the setting, else staff with the Operations Manager or Founder profile. */
const seniorManagement = async () => {
  const set = await ids('sla.department.seniorManagementIds');
  return set.length ? set : staffWithProfiles(['OPM', 'FND']);
};

const notify = async (
  to: (string | null | undefined)[],
  type: string,
  title: string,
  message: string,
  data: Record<string, unknown>,
) => {
  const list = Array.from(new Set(to.filter((x): x is string => !!x)));
  if (!list.length) return 0;
  try {
    await notificationService.createNotificationForUsers(list, { type, title, message, data } as never);
  } catch (e) {
    console.error('Department SLA notification failed:', describeError(e));
  }
  return list.length;
};

/** Urgent safety and active fraud: every manager is told at the handover, not step by step. */
const alertManagersNow = async (h: Handoff, caseNumber: string) => {
  const d = h.department as Department;
  const [supervisors, heads, cxs, senior] = await Promise.all([
    supervisorsOf(d),
    headsOf(d),
    cxSupervisors(),
    seniorManagement(),
  ]);
  const sent = await notify(
    [...supervisors, ...heads, ...cxs, ...senior, h.assigneeId],
    'department_sla_urgent',
    'Urgent department task',
    `Case ${caseNumber}: urgent ${DEPARTMENT_LABEL[d]} task. Accept within ${h.acceptMinutes} minutes.`,
    { handoffId: h.id, caseId: h.caseId, department: d, taskCategory: h.taskCategory },
  );
  await addEvent(h.caseId, CASE_EVENT.handoffEscalated, null, undefined, {
    handoffId: h.id,
    department: d,
    step: 'immediate',
    recipients: sent,
  });
};

const openRow = async (
  input: {
    caseId: string;
    department: Department;
    taskId?: string;
    note?: string | null;
    handedById: string | null;
    assigneeId?: string | null;
  },
  plan: HandoffPlan,
  now: Date,
) => {
  const earlier = await prisma.supportCaseHandoff.count({
    where: { caseId: input.caseId, department: input.department },
  });
  return prisma.supportCaseHandoff.create({
    data: {
      caseId: input.caseId,
      department: input.department,
      taskId: input.taskId ?? null,
      note: input.note ?? null,
      handedAt: now,
      handedById: input.handedById,
      assigneeId: input.assigneeId ?? null,
      acceptMinutes: plan.acceptMinutes,
      resolveMinutes: plan.resolveMinutes,
      acceptDueAt: plan.acceptDueAt,
      resolveDueAt: plan.resolveDueAt,
      priority: plan.priority,
      taskCategory: plan.taskCategory,
      customerTier: plan.customerTier,
      targetSource: plan.targetSource,
      calendar: plan.calendar,
      bypassLadder: plan.bypassLadder,
      cappedByCustomerSla: plan.cappedByCustomerSla,
      zoneId: plan.zoneId,
      repeatEscalation: Number(earlier) > 0,
      acceptEscalationStep: 0,
      resolveEscalationStep: 0,
      pausedMinutes: 0,
      externalWaitMinutes: 0,
      reassignCount: 0,
    },
  });
};

/** Applies one action with a conditional update on the status; false when the row had moved on. */
const applyAction = async (
  h: Handoff,
  action: HandoffAction,
  userId: string | null,
  now: Date,
  result?: { outcome?: string | null; notes?: string | null },
) => {
  if (!nextHandoffStatus(h.status, action)) return false;
  // Whoever ends the handoff also ends a wait that was still open on it.
  const endWait =
    action !== 'accept' && h.waitingOn
      ? endWaitPatch(h, now, hoursOfCalendar(h.calendar, await loadHours()))
      : {};
  const res = await prisma.supportCaseHandoff.updateMany({
    where: { id: h.id, status: { in: HANDOFF_FROM[action] } },
    data: {
      ...endWait,
      ...handoffPatch(h, action, now, userId),
      ...(action === 'accept' && !h.assigneeId && userId ? { assigneeId: userId } : {}),
      ...(action === 'resolve' ? { outcome: result?.outcome ?? 'resolved', resolutionNotes: result?.notes ?? null } : {}),
    },
  });
  return res.count === 1;
};

// ---- team task hooks ----------------------------------------------------------
// A department SLA row must never stop the task itself, so the hooks only log.

export const openHandoffForTaskSafe = async (
  task: { id: string; caseId: string; team: string; note?: string | null; createdAt?: Date },
  actorId: string,
  planned?: { plan: HandoffPlan; caseNumber: string } | null,
) => {
  try {
    const department = departmentOfTeam(task.team);
    if (!department) return null;
    const now = task.createdAt ?? new Date();
    let plan = planned?.plan;
    if (!plan) {
      const c = await prisma.supportCase.findUnique({ where: { id: task.caseId } });
      if (!c) return null;
      plan = await planHandoff(c, department, null, now);
    }
    const h = await openRow(
      { caseId: task.caseId, department, taskId: task.id, note: task.note, handedById: actorId },
      plan,
      now,
    );
    return h;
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
  result?: { outcome?: string | null; notes?: string | null },
) => {
  try {
    const h = await prisma.supportCaseHandoff.findFirst({ where: { taskId } });
    if (!h) return false;
    return await applyAction(h, action, actorId, now, result);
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
    for (const h of rows) {
      await applyAction(h, 'resolve', null, now, { outcome: 'resolved', notes: 'Closed with the case' });
    }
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

const isMember = (access: Access, department: string) =>
  access.permissions.has(DEPARTMENT_PERMISSION[department as Department] ?? '');

const memberOnly = (access: Access, department: string) => {
  if (!isMember(access, department)) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only members of the department can do this');
  }
};

const assertStaff = async (userId: string) => {
  const staff = await prisma.staffAccess.findFirst({ where: { userId }, select: { userId: true } });
  if (!staff) throw new AppError(httpStatus.BAD_REQUEST, 'The assignee must be a staff member');
};

/**
 * Hands a case to a department. Any department, with an optional task category
 * (its deadline overrides the matrix). Several handoffs run in parallel on one
 * case; only an identical active one (same department and task) is refused.
 */
const handOff = async (
  caseId: string,
  input: { department: Department; taskCategory?: string; assigneeId?: string; note?: string },
  actor: Actor,
  access: Access,
) => {
  const category = taskCategoryOf(input.taskCategory);
  if (input.taskCategory && category?.department !== input.department) {
    throw new AppError(httpStatus.BAD_REQUEST, 'This task does not belong to that department');
  }
  const c = await loadCase(caseId, access);
  if (c.status === 'resolved' || c.status === 'closed') {
    throw new AppError(httpStatus.BAD_REQUEST, 'Reopen the case before handing it to a department');
  }
  if (input.assigneeId) await assertStaff(input.assigneeId);
  const active = await prisma.supportCaseHandoff.count({
    where: {
      caseId,
      department: input.department,
      status: { in: ACTIVE_HANDOFF_STATUSES },
      ...(category ? { taskCategory: category.key } : { AND: [unset('taskCategory')] }),
    },
  });
  if (active > 0) {
    throw new AppError(httpStatus.CONFLICT, 'This case already has the same open task with that department');
  }
  const now = new Date();
  const plan = await planHandoff(c, input.department, category?.key ?? null, now);
  const h = await openRow(
    {
      caseId,
      department: input.department,
      note: input.note,
      handedById: actor.userId,
      assigneeId: input.assigneeId,
    },
    plan,
    now,
  );
  await addEvent(caseId, CASE_EVENT.handoffOpened, actor, input.note, {
    handoffId: h.id,
    department: h.department,
    taskCategory: h.taskCategory,
    acceptDueAt: h.acceptDueAt,
    resolveDueAt: h.resolveDueAt,
    cappedByCustomerSla: plan.cappedByCustomerSla,
  });
  await auditHandoff(actor, access, 'support.handoff_opened', h.id, null, {
    caseId,
    department: h.department,
    taskCategory: h.taskCategory,
  });
  if (plan.bypassLadder) await alertManagersNow(h, c.caseNumber);
  else if (h.assigneeId && h.assigneeId !== actor.userId) {
    await notify(
      [h.assigneeId],
      'department_sla_assigned',
      'Department task assigned',
      `Case ${c.caseNumber}: a ${DEPARTMENT_LABEL[input.department]} task is assigned to you. Accept within ${h.acceptMinutes} minutes.`,
      { handoffId: h.id, caseId, department: h.department },
    );
  }
  return handoffView(h, now);
};

const EVENT_OF: Record<HandoffAction, string> = {
  accept: CASE_EVENT.handoffAccepted,
  resolve: CASE_EVENT.handoffResolved,
  cancel: CASE_EVENT.handoffCancelled,
};

const act = async (
  handoffId: string,
  action: HandoffAction,
  actor: Actor,
  access: Access,
  result?: { outcome: string; notes: string },
) => {
  const h = await loadHandoff(handoffId);
  // Zone scope follows the case.
  await loadCase(h.caseId, access);
  if (h.taskId) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'This handoff follows a team task: acknowledge, complete or cancel the task instead',
    );
  }
  // The department accepts and resolves; the side that handed it over may also cancel.
  if (action !== 'cancel' || !access.permissions.has('support.cases:do')) memberOnly(access, h.department);
  if (action === 'resolve' && !(result?.outcome && result?.notes?.trim())) {
    throw new AppError(httpStatus.BAD_REQUEST, 'An outcome and supporting notes are needed to resolve');
  }
  const now = new Date();
  if (!(await applyAction(h, action, actor.userId, now, result))) {
    throw new AppError(
      httpStatus.CONFLICT,
      action === 'accept' ? 'Handoff is not waiting to be accepted' : 'Handoff is already finished',
    );
  }
  const after = await loadHandoff(handoffId);
  const sla = handoffSla(after, now);
  await addEvent(h.caseId, EVENT_OF[action], actor, action === 'resolve' ? result?.notes : undefined, {
    handoffId,
    department: h.department,
    ...(action === 'accept' ? { late: sla.accept === 'breached' } : {}),
    ...(action === 'resolve' ? { late: sla.resolve === 'breached', outcome: result?.outcome } : {}),
  });
  await auditHandoff(actor, access, `support.handoff_${action}`, handoffId, { status: h.status }, { status: after.status });
  return handoffView(after, now);
};

// ---- wait, resume, reassign (direct and task-linked handoffs) -----------------------

const loadActive = async (handoffId: string, access: Access) => {
  const h = await loadHandoff(handoffId);
  await loadCase(h.caseId, access);
  memberOnly(access, h.department);
  if (!ACTIVE_HANDOFF_STATUSES.includes(h.status as never)) {
    throw new AppError(httpStatus.CONFLICT, 'Handoff is already finished');
  }
  return h;
};

/**
 * Marks what the department waits on. A wait on the customer pauses the resolve
 * clock (never the accept clock); a wait on an external provider is only timed.
 * The customer's own SLA follows the case status, not this.
 */
const wait = async (
  handoffId: string,
  input: { waitingOn: string; note?: string },
  actor: Actor,
  access: Access,
) => {
  const h = await loadActive(handoffId, access);
  if (h.waitingOn) throw new AppError(httpStatus.CONFLICT, 'This task is already waiting; resume it first');
  const now = new Date();
  const res = await prisma.supportCaseHandoff.updateMany({
    where: { id: h.id, status: { in: ACTIVE_HANDOFF_STATUSES }, AND: [unset('waitingOn')] },
    data: {
      waitingOn: input.waitingOn,
      waitingSince: now,
      ...(waitPausesResolve(input.waitingOn) ? { pausedAt: now } : {}),
    },
  });
  if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, 'This task has changed; reload it');
  await addEvent(h.caseId, CASE_EVENT.handoffWaiting, actor, input.note, {
    handoffId,
    department: h.department,
    waitingOn: input.waitingOn,
  });
  await auditHandoff(actor, access, 'support.handoff_waiting', handoffId, { waitingOn: null }, { waitingOn: input.waitingOn });
  return handoffView(await loadHandoff(handoffId), now);
};

const resume = async (handoffId: string, actor: Actor, access: Access) => {
  const h = await loadActive(handoffId, access);
  if (!h.waitingOn || !h.waitingSince) throw new AppError(httpStatus.CONFLICT, 'This task is not waiting');
  const now = new Date();
  const res = await prisma.supportCaseHandoff.updateMany({
    where: { id: h.id, status: { in: ACTIVE_HANDOFF_STATUSES }, waitingSince: h.waitingSince },
    data: endWaitPatch(h, now, hoursOfCalendar(h.calendar, await loadHours())),
  });
  if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, 'This task has changed; reload it');
  await addEvent(h.caseId, CASE_EVENT.handoffResumed, actor, undefined, {
    handoffId,
    department: h.department,
    waitedOn: h.waitingOn,
  });
  await auditHandoff(actor, access, 'support.handoff_resumed', handoffId, { waitingOn: h.waitingOn }, { waitingOn: null });
  return handoffView(await loadHandoff(handoffId), now);
};

/** Moves the task to another officer. Clocks, steps and recorded breaches are not touched. */
const reassign = async (
  handoffId: string,
  input: { assigneeId: string; note?: string },
  actor: Actor,
  access: Access,
) => {
  const h = await loadActive(handoffId, access);
  await assertStaff(input.assigneeId);
  if (h.assigneeId === input.assigneeId) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The task is already assigned to this officer');
  }
  const res = await prisma.supportCaseHandoff.updateMany({
    where: { id: h.id, status: { in: ACTIVE_HANDOFF_STATUSES } },
    data: { assigneeId: input.assigneeId, reassignCount: (h.reassignCount ?? 0) + 1 },
  });
  if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Handoff is already finished');
  await addEvent(h.caseId, CASE_EVENT.handoffReassigned, actor, input.note, {
    handoffId,
    department: h.department,
    from: h.assigneeId ?? null,
    to: input.assigneeId,
  });
  await auditHandoff(
    actor,
    access,
    'support.handoff_reassigned',
    handoffId,
    { assigneeId: h.assigneeId ?? null },
    { assigneeId: input.assigneeId },
  );
  const c = await prisma.supportCase.findUnique({ where: { id: h.caseId }, select: { caseNumber: true } });
  await notify(
    [input.assigneeId],
    'department_sla_assigned',
    'Department task assigned',
    `Case ${c?.caseNumber ?? ''}: a ${DEPARTMENT_LABEL[h.department as Department]} task is assigned to you.`,
    { handoffId, caseId: h.caseId, department: h.department },
  );
  return handoffView(await loadHandoff(handoffId));
};

// ---- ladder sweep --------------------------------------------------------------------

const STEP_TEXT: Record<OlaStep, string> = {
  1: 'has used half of its time',
  2: 'has used three quarters of its time',
  3: 'has missed its deadline',
  4: 'is still open after the breach',
};

const stepRecipients = async (h: Handoff, step: OlaStep) => {
  const d = h.department as Department;
  if (step === 1) return h.assigneeId ? [h.assigneeId] : supervisorsOf(d); // nobody assigned: the supervisor hears first
  if (step === 2) return supervisorsOf(d);
  if (step === 3) return [...(await headsOf(d)), ...(await cxSupervisors())];
  return seniorManagement();
};

const fireStep = async (h: Handoff, clock: 'accept' | 'resolve', step: OlaStep, dueAt: Date) => {
  const field = clock === 'accept' ? 'acceptEscalationStep' : 'resolveEscalationStep';
  const breachField = clock === 'accept' ? 'acceptBreachedAt' : 'resolveBreachedAt';
  const recorded = (clock === 'accept' ? h.acceptEscalationStep : h.resolveEscalationStep) ?? 0;
  // Claim: only one worker moves the counter on from the value it read. Rows from
  // before BO-1 have no counter yet.
  const res = await prisma.supportCaseHandoff.updateMany({
    where: {
      id: h.id,
      status: clock === 'accept' ? 'open' : { in: ACTIVE_HANDOFF_STATUSES },
      ...(recorded === 0 ? { AND: [{ OR: [...unset(field).OR, { [field]: 0 }] }] } : { [field]: recorded }),
    },
    // The breach time is the due time, not the minute the sweep ran.
    data: { [field]: step, ...(step === OLA_BREACH_STEP ? { [breachField]: dueAt } : {}) },
  });
  if (res.count !== 1) return false;
  const c = await prisma.supportCase.findUnique({ where: { id: h.caseId }, select: { caseNumber: true } });
  const d = h.department as Department;
  const sent = await notify(
    await stepRecipients(h, step),
    step === OLA_BREACH_STEP ? 'department_sla_breach' : 'department_sla_escalation',
    step === OLA_BREACH_STEP ? 'Department SLA breached' : 'Department SLA alert',
    `Case ${c?.caseNumber ?? ''}: ${DEPARTMENT_LABEL[d]} task ${clock === 'accept' ? 'acceptance' : 'resolution'} ${STEP_TEXT[step]}.`,
    { handoffId: h.id, caseId: h.caseId, department: d, clock, step },
  );
  await addEvent(h.caseId, CASE_EVENT.handoffEscalated, null, undefined, {
    handoffId: h.id,
    department: d,
    clock,
    step,
    recipients: sent,
  });
  return true;
};

/**
 * Fires the 50% / 75% / breach / breach + 30 min steps that are due, each once per
 * clock. The accept clock runs while the handoff is open; the resolve clock stops
 * during a customer wait. Returns the number of steps fired.
 */
export const runDepartmentSweep = async (now = new Date()) => {
  const [staffed, cfg] = await Promise.all([loadHours(), loadOlaLadder()]);
  const rows = await prisma.supportCaseHandoff.findMany({
    where: { status: { in: ACTIVE_HANDOFF_STATUSES } },
    orderBy: { resolveDueAt: 'asc' },
    take: 500,
  });
  let fired = 0;
  for (const h of rows) {
    const hours = hoursOfCalendar(h.calendar, staffed);
    const clocks: ['accept' | 'resolve', Date, number][] = [];
    if (h.status === 'open') clocks.push(['accept', h.acceptDueAt, h.acceptEscalationStep ?? 0]);
    if (!h.pausedAt) clocks.push(['resolve', h.resolveDueAt, h.resolveEscalationStep ?? 0]);
    for (const [clock, dueAt, recorded] of clocks) {
      const due = olaStepDue(olaLadderTimes(h.handedAt, dueAt, hours, cfg), now);
      let current = { ...h };
      for (const step of olaStepsToFire(recorded, due, !!h.bypassLadder)) {
        try {
          if (!(await fireStep(current, clock, step, dueAt))) break;
          fired++;
          current = {
            ...current,
            ...(clock === 'accept' ? { acceptEscalationStep: step } : { resolveEscalationStep: step }),
          };
        } catch (e) {
          console.error('Department SLA step failed:', describeError(e));
          break;
        }
      }
    }
  }
  return fired;
};

// ---- configuration --------------------------------------------------------------------

const targetKey = (scope: string, department: string, what: string, tier: string) =>
  `${scope}:${department}:${what}:${tier}`;

/** The whole target table: every matrix cell and task category per tier, with its default and whether it was edited. */
const getConfig = async () => {
  const [overrides, hours, ladder] = await Promise.all([loadOlaOverrides(), loadHours(), loadOlaLadder()]);
  const edited = (scope: string, department: string, what: string, tier: string) =>
    overrides.some(
      o =>
        o.scope === scope &&
        o.department === department &&
        (scope === 'matrix' ? o.priority : o.taskCategory) === what &&
        o.tier === tier,
    );
  const matrix = DEPARTMENTS.flatMap(department =>
    OLA_PRIORITIES.flatMap(priority =>
      OLA_TIERS.map(tier => {
        const [acceptMinutes, resolveMinutes] = DEFAULT_MATRIX[department][priority];
        const effective = olaTargetFor({ department, priority, tier }, overrides);
        return {
          department,
          priority,
          tier,
          acceptMinutes: effective.acceptMinutes,
          resolveMinutes: effective.resolveMinutes,
          defaultAcceptMinutes: acceptMinutes,
          defaultResolveMinutes: resolveMinutes,
          edited: edited('matrix', department, priority, tier),
        };
      }),
    ),
  );
  const tasks = TASK_CATEGORIES.flatMap(c =>
    OLA_TIERS.map(tier => {
      const effective = olaTargetFor({ department: c.department, taskCategory: c.key, tier }, overrides);
      return {
        key: c.key,
        department: c.department,
        label: c.label,
        tier,
        acceptMinutes: effective.acceptMinutes,
        resolveMinutes: effective.resolveMinutes,
        defaultAcceptMinutes: c.acceptMinutes,
        defaultResolveMinutes: c.resolveMinutes,
        containment: !!c.containment,
        always: !!c.always,
        bypass: !!c.bypass,
        edited: edited('task', c.department, c.key, tier),
      };
    }),
  );
  return {
    departments: DEPARTMENTS.map(d => ({ key: d, label: DEPARTMENT_LABEL[d] })),
    priorities: OLA_PRIORITIES,
    tiers: OLA_TIERS,
    matrix,
    tasks,
    ladder,
    calendar: {
      startMinute: hours.startMin,
      endMinute: hours.endMin,
      timezone: 'Africa/Accra',
      days: 'every day, public holidays included',
      urgentSafety: '24/7',
    },
    // The CD-80 Technical team has no department; its deadlines stay in settings.
    technical: {
      settings: ['support.task.technical_diagnosis.ackMinutes', 'support.task.technical_diagnosis.actionMinutes'],
    },
  };
};

type TargetInput = {
  scope: 'matrix' | 'task';
  department?: Department;
  priority?: string;
  taskCategory?: string;
  tier: string;
  acceptMinutes?: number;
  resolveMinutes?: number;
  reset?: boolean;
  reason: string;
};

/**
 * Sets (or resets to the default) one target. Audited with the old and new values.
 * It applies to handoffs made afterwards; running clocks keep their targets.
 */
const setTarget = async (input: TargetInput, actor: Actor, access: Access) => {
  let department: Department;
  let what: string;
  if (input.scope === 'task') {
    const c = taskCategoryOf(input.taskCategory);
    if (!c) throw new AppError(httpStatus.BAD_REQUEST, 'Unknown task category');
    department = c.department;
    what = c.key;
  } else {
    if (!input.department || !input.priority) {
      throw new AppError(httpStatus.BAD_REQUEST, 'A matrix target needs a department and a priority');
    }
    department = input.department;
    what = input.priority;
  }
  const key = targetKey(input.scope, department, what, input.tier);
  const before = await prisma.olaTarget.findUnique({ where: { key } });
  const beforeView = before ? { acceptMinutes: before.acceptMinutes, resolveMinutes: before.resolveMinutes } : null;

  if (input.reset) {
    if (before) await prisma.olaTarget.delete({ where: { key } });
  } else {
    const { acceptMinutes, resolveMinutes } = input;
    if (!acceptMinutes || !resolveMinutes) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Accept and resolve minutes are needed');
    }
    // The resolve time counts from the handover and includes the accept time.
    if (acceptMinutes > resolveMinutes) {
      throw new AppError(httpStatus.BAD_REQUEST, 'The accept time cannot be longer than the resolve time');
    }
    const data = {
      scope: input.scope,
      department,
      priority: input.scope === 'matrix' ? what : null,
      taskCategory: input.scope === 'task' ? what : null,
      tier: input.tier,
      acceptMinutes,
      resolveMinutes,
      updatedById: actor.userId,
    };
    await prisma.olaTarget.upsert({ where: { key }, create: { key, ...data }, update: data });
  }
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action: input.reset ? 'sla.target_reset' : 'sla.target_set',
    entityType: 'ola_target',
    entityId: key,
    before: beforeView,
    after: input.reset
      ? { reset: true, reason: input.reason }
      : { acceptMinutes: input.acceptMinutes, resolveMinutes: input.resolveMinutes, reason: input.reason },
    ip: actor.ip,
  });
  return getConfig();
};

// ---- reads -------------------------------------------------------------------------

const listForCase = async (caseId: string, now = new Date()) => {
  const rows = await prisma.supportCaseHandoff.findMany({
    where: { caseId },
    orderBy: { handedAt: 'desc' },
    take: 100,
  });
  // BO-1: the officer's name beside each task timer.
  const officerIds = Array.from(new Set(rows.map(h => h.assigneeId).filter((x): x is string => !!x)));
  const officers = officerIds.length
    ? await prisma.user
        .findMany({ where: { id: { in: officerIds } }, select: { id: true, name: true } })
        .catch(() => [])
    : [];
  const nameOf = new Map((officers ?? []).map(u => [u.id, u.name]));
  return rows.map(h => ({
    ...handoffView(h, now),
    assigneeName: h.assigneeId ? (nameOf.get(h.assigneeId) ?? null) : null,
  }));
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
      // BO-1: a resolve clock paused for the customer does not run out.
      { status: { in: ACTIVE_HANDOFF_STATUSES }, resolveDueAt: { lt: now }, AND: [unset('pausedAt')] },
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
      caseId: true,
      department: true,
      status: true,
      handedAt: true,
      acceptDueAt: true,
      resolveDueAt: true,
      acceptedAt: true,
      resolvedAt: true,
      acceptMet: true,
      resolveMet: true,
      acceptBreachedAt: true,
      resolveBreachedAt: true,
      pausedAt: true,
      calendar: true,
      repeatEscalation: true,
      assigneeId: true,
      acceptedById: true,
      resolvedById: true,
      zoneId: true,
    },
    orderBy: { handedAt: 'desc' },
    take: MAX_REPORT_ROWS,
  });
  // BO-1: reopened = handoffs of cases that were reopened at least once.
  const caseIds = Array.from(new Set((rows ?? []).map(r => r.caseId))).slice(0, MAX_FILTER_CASES);
  const reopenedCases = caseIds.length
    ? await prisma.supportCase.findMany({
        where: { id: { in: caseIds }, reopenCount: { gt: 0 } },
        select: { id: true },
        take: MAX_FILTER_CASES,
      })
    : [];
  const reopened = new Set((reopenedCases ?? []).map(c => c.id));
  const marked = (rows ?? []).map(r => ({ ...r, caseReopened: reopened.has(r.caseId) }));

  const [hours, overrides] = await Promise.all([loadHours(), loadOlaOverrides()]);
  const all = summariseHandoffs(marked, hours, now);
  const departments = q.department ? all.filter(d => d.department === q.department) : all;

  // The employee of a handoff is whoever resolved it, else accepted it, else holds it.
  const byEmployee = summariseBy(marked, r => r.resolvedById ?? r.acceptedById ?? r.assigneeId, hours, now);
  const byZone = summariseBy(marked, r => r.zoneId, hours, now);
  const userIds = byEmployee
    .map(e => e.key)
    .filter((x): x is string => !!x)
    .slice(0, 500);
  const zoneIds = byZone
    .map(z => z.key)
    .filter((x): x is string => !!x)
    .slice(0, 500);
  const [users, zones] = await Promise.all([
    userIds.length ? prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [],
    zoneIds.length ? prisma.zone.findMany({ where: { id: { in: zoneIds } }, select: { id: true, name: true } }) : [],
  ]);
  const userName = new Map((users ?? []).map(u => [u.id, u.name]));
  const zoneName = new Map((zones ?? []).map(z => [z.id, z.name]));
  return {
    from,
    to,
    generatedAt: now,
    truncated: (rows ?? []).length >= MAX_REPORT_ROWS,
    departments: departments.map(d => {
      // Shown beside the figures: the Normal-priority, standard-tier matrix target.
      const t = olaTargetFor({ department: d.department, priority: 'normal' }, overrides);
      return { ...d, acceptTargetMinutes: t.acceptMinutes, resolveTargetMinutes: t.resolveMinutes };
    }),
    // BO-1: the same figures by employee (null userId = nobody assigned yet) and by zone.
    employees: byEmployee.map(({ key, ...m }) => ({
      userId: key,
      name: key ? (userName.get(key) ?? null) : null,
      ...m,
    })),
    zones: byZone.map(({ key, ...m }) => ({ zoneId: key, name: key ? (zoneName.get(key) ?? null) : null, ...m })),
  };
};

export const supportDepartmentServices = {
  handOff,
  accept: (id: string, actor: Actor, access: Access) => act(id, 'accept', actor, access),
  resolve: (id: string, result: { outcome: string; notes: string }, actor: Actor, access: Access) =>
    act(id, 'resolve', actor, access, result),
  cancel: (id: string, actor: Actor, access: Access) => act(id, 'cancel', actor, access),
  wait,
  resume,
  reassign,
  getConfig,
  setTarget,
  listForCase,
  queue,
  report,
};

export { DEPARTMENTS };
