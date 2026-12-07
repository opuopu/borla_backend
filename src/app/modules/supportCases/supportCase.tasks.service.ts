// P2-SUP-5 (CD-80): internal team tasks on a support case. The support agent
// stays the case owner (assigneeId is never touched); every task event is a
// case event. While a task is active the case is `awaiting_internal`; both
// customer clocks keep running (clockChange only pauses on `awaiting`).
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { PROFILE_PERMISSIONS } from '../access/access.constants';
import { Access } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { notificationService } from '../notifications/notification.service';
import { getSetting } from '../settings/settings.service';
import { CASE_EVENT, SLA_PROFILE } from './supportCase.constants';
import { departmentOfTeam } from './supportCase.department';
import {
  HandoffPlan,
  moveHandoffOfTaskSafe,
  openHandoffForTaskSafe,
  planHandoff,
} from './supportCase.department.service';
import { CATEGORY_OF_TASK_TYPE, taskCategoryOf } from './supportCase.ola';
import { addEvent, loadCase, moveStatus, zoneWhere } from './supportCase.service';
import { loadHours } from './supportCase.slaConfig';
import {
  ACTIVE_TASK_STATUSES,
  EscalationStep,
  LadderConfig,
  TASK_EVENT,
  TASK_TYPES,
  TEAMS,
  TEAM_OF_TYPE,
  TEAM_PERMISSION,
  Team,
  TaskType,
  isTeamMember,
  isUrgentSafety,
  ladderTimes,
  parseIdList,
  stepDue,
  stepsToFire,
  taskDeadlines,
  teamsOf,
} from './supportCase.tasks';

type Actor = { userId: string; role: string; ip?: string | null };

const OPM_PROFILE = 'OPM';

// ---- who is told ----------------------------------------------------------------

const idsSetting = async (key: string): Promise<string[]> => {
  try {
    return parseIdList(await getSetting(key as never));
  } catch (e) {
    console.error('Support team setting not read:', describeError(e));
    return [];
  }
};

const staffWithProfile = async (profile: string): Promise<string[]> => {
  const rows = await prisma.staffAccess.findMany({
    where: { profiles: { has: profile } },
    select: { userId: true },
    take: 50,
  });
  return rows.map(r => r.userId);
};

/** Team lead ids from settings; empty list = nobody (the step is skipped, never an error). */
export const teamLeads = (team: Team) => idsSetting(`support.team.${team}.leadIds`);

/** CX Supervisor: the setting, else staff with the CXS profile (as the SLA breach alert does). */
export const cxSupervisors = async () => {
  const ids = await idsSetting('support.cxSupervisorIds');
  return ids.length ? ids : staffWithProfile(SLA_PROFILE);
};

/** Operations Manager or designated manager: the setting, else staff with the OPM profile. */
export const operationsManagers = async () => {
  const ids = await idsSetting('support.operationsManagerIds');
  return ids.length ? ids : staffWithProfile(OPM_PROFILE);
};

export const teamMembers = async (team: Team): Promise<string[]> => {
  const profiles = Object.entries(PROFILE_PERMISSIONS)
    .filter(([, perms]) => perms.has(TEAM_PERMISSION[team]))
    .map(([p]) => p);
  if (!profiles.length) return [];
  const rows = await prisma.staffAccess.findMany({
    where: { profiles: { hasSome: profiles } },
    select: { userId: true },
    take: 100,
  });
  return rows.map(r => r.userId);
};

const unique = (ids: (string | null | undefined)[]) =>
  Array.from(new Set(ids.filter((x): x is string => !!x)));

const notify = async (
  ids: (string | null | undefined)[],
  type: string,
  title: string,
  message: string,
  data: Record<string, unknown>,
) => {
  const to = unique(ids);
  if (!to.length) return 0;
  try {
    await notificationService.createNotificationForUsers(to, { type, title, message, data } as never);
  } catch (e) {
    console.error('Support task notification failed:', describeError(e));
  }
  return to.length;
};

// ---- settings --------------------------------------------------------------------

export const loadMinutes = async (type: TaskType) => {
  const [ack, action] = await Promise.all([
    getSetting(`support.task.${type}.ackMinutes` as never),
    getSetting(`support.task.${type}.actionMinutes` as never),
  ]);
  return { ackMinutes: Number(ack), actionMinutes: Number(action) };
};

export const loadLadderConfig = async (): Promise<LadderConfig> => ({
  warnPercent: Number(await getSetting('support.task.escalationWarnPercent')),
  managerMinutes: Number(await getSetting('support.task.managerEscalationMinutes')),
});

// ---- helpers ---------------------------------------------------------------------

const loadTask = async (taskId: string) => {
  const task = await prisma.supportCaseTask.findUnique({ where: { id: taskId } });
  if (!task) throw new AppError(httpStatus.NOT_FOUND, 'Task not found');
  return task;
};

const auditTask = (actor: Actor, access: Access, action: string, taskId: string, before: unknown, after: unknown) =>
  audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action,
    entityType: 'support_case_task',
    entityId: taskId,
    before,
    after,
    ip: actor.ip,
  });

const RESTORE_TO = ['assigned', 'investigating', 'awaiting', 'escalated'];

/** When no task is active any more, the case leaves awaiting_internal for its earlier status. */
const restoreCaseStatus = async (caseId: string, access: Access, statusBefore: string) => {
  const open = await prisma.supportCaseTask.count({
    where: { caseId, status: { in: ACTIVE_TASK_STATUSES } },
  });
  if (open > 0) return;
  const c = await loadCase(caseId, access);
  if (c.status !== 'awaiting_internal') return;
  const to = RESTORE_TO.includes(statusBefore) ? statusBefore : 'investigating';
  await moveStatus(caseId, 'awaiting_internal', to as never, c);
  await addEvent(caseId, CASE_EVENT.status, null, 'All team tasks are finished', {
    from: 'awaiting_internal',
    to,
  });
};

// ---- create ----------------------------------------------------------------------

const createTask = async (
  caseId: string,
  input: { type: TaskType; note: string; taskCategory?: string },
  actor: Actor,
  access: Access,
) => {
  if (!(TASK_TYPES as readonly string[]).includes(input.type)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Unknown task type');
  }
  const department = departmentOfTeam(TEAM_OF_TYPE[input.type]);
  const taskCategory = input.taskCategory ?? CATEGORY_OF_TASK_TYPE[input.type] ?? null;
  if (input.taskCategory && (!department || taskCategoryOf(input.taskCategory)?.department !== department)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'This task category does not belong to that team');
  }
  const c = await loadCase(caseId, access);
  if (c.status === 'resolved' || c.status === 'closed') {
    throw new AppError(httpStatus.BAD_REQUEST, 'Reopen the case before handing it to a team');
  }
  const team = TEAM_OF_TYPE[input.type];
  const now = new Date();
  // BO-1 (CD-129): a department team takes its deadlines from the SLA engine (matrix
  // or task category, capped by the customer SLA). Technical keeps the CD-80 settings.
  let plan: HandoffPlan | null = null;
  if (department) {
    try {
      plan = await planHandoff(c, department, taskCategory, now);
    } catch (e) {
      console.error('SLA engine target not read, CD-80 settings used:', describeError(e));
    }
  }
  let ackMinutes: number;
  let actionMinutes: number;
  let due: { ackDueAt: Date; actionDueAt: Date };
  if (plan) {
    ackMinutes = plan.acceptMinutes;
    actionMinutes = plan.resolveMinutes;
    due = { ackDueAt: plan.acceptDueAt, actionDueAt: plan.resolveDueAt };
  } else {
    const [m, hours] = await Promise.all([loadMinutes(input.type), loadHours()]);
    ackMinutes = m.ackMinutes;
    actionMinutes = m.actionMinutes;
    due = taskDeadlines(now, ackMinutes, actionMinutes, hours);
  }
  // Urgent safety, and (BO-1) a task category that bypasses the ladder such as active fraud.
  const urgentSafety = isUrgentSafety(c) || !!plan?.bypassLadder;

  let statusBefore = c.status;
  let moved = false;
  if (c.status === 'awaiting_internal') {
    const other = await prisma.supportCaseTask.findFirst({
      where: { caseId, status: { in: ACTIVE_TASK_STATUSES } },
      orderBy: { createdAt: 'asc' },
      select: { caseStatusBefore: true },
    });
    statusBefore = other?.caseStatusBefore ?? 'investigating';
  } else {
    // Customer clocks keep running; only a move from `awaiting` ends the customer pause.
    await moveStatus(caseId, c.status as never, 'awaiting_internal', c);
    moved = true;
  }

  const task = await prisma.supportCaseTask.create({
    data: {
      caseId,
      team,
      taskType: input.type,
      note: input.note,
      createdById: actor.userId,
      caseStatusBefore: statusBefore,
      ackMinutes,
      actionMinutes,
      ...due,
      bypassLadder: urgentSafety,
      taskCategory: plan?.taskCategory ?? null,
    },
  });
  await addEvent(caseId, TASK_EVENT.created, actor, input.note, {
    taskId: task.id,
    team,
    type: input.type,
    ackDueAt: due.ackDueAt,
    actionDueAt: due.actionDueAt,
    urgentSafety,
  });
  if (moved) {
    await addEvent(caseId, CASE_EVENT.status, actor, undefined, { from: c.status, to: 'awaiting_internal' });
  }
  await auditTask(actor, access, 'support.task_created', task.id, null, { caseId, team, type: input.type });
  // AP-15f (CD-124): the department SLA clocks start with the task.
  await openHandoffForTaskSafe(
    { id: task.id, caseId, team, note: input.note, createdAt: now },
    actor.userId,
    plan ? { plan, caseNumber: c.caseNumber } : null,
  );

  const [members, leads] = await Promise.all([teamMembers(team), teamLeads(team)]);
  const data = { taskId: task.id, caseId, caseNumber: c.caseNumber, team, type: input.type };
  if (urgentSafety) {
    // CD-80: urgent safety bypasses the ladder; everyone is alerted now.
    const [cxs, om] = await Promise.all([cxSupervisors(), operationsManagers()]);
    const sent = await notify(
      [...members, ...leads, ...cxs, ...om, c.assigneeId],
      'support_task_safety',
      'Urgent safety task',
      `Urgent safety case ${c.caseNumber} needs ${team.replace('_', ' ')} now.`,
      data,
    );
    await addEvent(caseId, TASK_EVENT.safetyAlert, null, undefined, { taskId: task.id, recipients: sent });
  } else {
    await notify(
      [...members, ...leads],
      'support_task_new',
      'New support team task',
      `Case ${c.caseNumber}: new ${team.replace('_', ' ')} task. Acknowledge within ${ackMinutes} support minutes.`,
      data,
    );
  }
  return task;
};

// ---- acknowledge / complete / cancel ---------------------------------------------------

const memberOnly = (task: { team: string }, access: Access) => {
  if (!isTeamMember(access.permissions, task.team as Team)) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only members of the assigned team can do this');
  }
};

const acknowledgeTask = async (taskId: string, actor: Actor, access: Access) => {
  const task = await loadTask(taskId);
  memberOnly(task, access);
  const c = await loadCase(task.caseId, access);
  const now = new Date();
  const res = await prisma.supportCaseTask.updateMany({
    where: { id: taskId, status: 'open' },
    data: { status: 'acknowledged', acknowledgedAt: now, acknowledgedById: actor.userId },
  });
  if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Task is not open');
  await addEvent(c.id, TASK_EVENT.acknowledged, actor, undefined, {
    taskId,
    team: task.team,
    late: now.getTime() > task.ackDueAt.getTime(),
  });
  await auditTask(actor, access, 'support.task_acknowledged', taskId, { status: 'open' }, { status: 'acknowledged' });
  await moveHandoffOfTaskSafe(taskId, 'accept', actor.userId, now);
  return loadTask(taskId);
};

const completeTask = async (
  taskId: string,
  resultNote: string,
  actor: Actor,
  access: Access,
  outcome?: string,
) => {
  const task = await loadTask(taskId);
  memberOnly(task, access);
  const c = await loadCase(task.caseId, access);
  const now = new Date();
  const res = await prisma.supportCaseTask.updateMany({
    where: { id: taskId, status: { in: ACTIVE_TASK_STATUSES } },
    data: {
      status: 'completed',
      completedAt: now,
      completedById: actor.userId,
      resultNote,
      ...(task.status === 'open' ? { acknowledgedAt: now, acknowledgedById: actor.userId } : {}),
    },
  });
  if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Task is already finished');
  await addEvent(c.id, TASK_EVENT.completed, actor, resultNote, {
    taskId,
    team: task.team,
    late: now.getTime() > task.actionDueAt.getTime(),
  });
  await auditTask(actor, access, 'support.task_completed', taskId, { status: task.status }, { status: 'completed' });
  // BO-1: the department handoff is resolved with an outcome and the result note.
  await moveHandoffOfTaskSafe(taskId, 'resolve', actor.userId, now, { outcome: outcome ?? 'resolved', notes: resultNote });
  await restoreCaseStatus(c.id, access, task.caseStatusBefore);
  // The agent owns the case: tell them the team answered.
  await notify([c.assigneeId], 'support_task_done', 'Team task completed', `Case ${c.caseNumber}: the ${task.team.replace('_', ' ')} team finished its task.`, {
    taskId,
    caseId: c.id,
    caseNumber: c.caseNumber,
  });
  return loadTask(taskId);
};

const cancelTask = async (taskId: string, reason: string | undefined, actor: Actor, access: Access) => {
  const task = await loadTask(taskId);
  const c = await loadCase(task.caseId, access);
  const res = await prisma.supportCaseTask.updateMany({
    where: { id: taskId, status: { in: ACTIVE_TASK_STATUSES } },
    data: { status: 'cancelled', cancelledAt: new Date(), cancelledById: actor.userId },
  });
  if (res.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Task is already finished');
  await addEvent(c.id, TASK_EVENT.cancelled, actor, reason, { taskId, team: task.team });
  await auditTask(actor, access, 'support.task_cancelled', taskId, { status: task.status }, { status: 'cancelled' });
  await moveHandoffOfTaskSafe(taskId, 'cancel', actor.userId);
  await restoreCaseStatus(c.id, access, task.caseStatusBefore);
  return loadTask(taskId);
};

// ---- reads ---------------------------------------------------------------------------

const withClocks = <T extends { status: string; ackDueAt: Date; actionDueAt: Date }>(t: T, now: Date) => ({
  ...t,
  ackBreached: t.status === 'open' && t.ackDueAt.getTime() < now.getTime(),
  actionBreached: ACTIVE_TASK_STATUSES.includes(t.status as never) && t.actionDueAt.getTime() < now.getTime(),
});

const listForCase = async (caseId: string, access: Access) => {
  await loadCase(caseId, access);
  const now = new Date();
  const rows = await prisma.supportCaseTask.findMany({
    where: { caseId },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  return rows.map(t => withClocks(t, now));
};

/**
 * Team queue. Support staff (cases:view) see every team; team members see their
 * own team(s). Zone scope follows the case.
 */
const queue = async (
  q: { team?: Team; status?: string; page?: number; limit?: number },
  access: Access,
) => {
  const mine = teamsOf(access.permissions);
  const all = access.permissions.has('support.cases:view');
  const allowed: Team[] = all ? [...TEAMS] : mine;
  const teams = q.team ? allowed.filter(t => t === q.team) : allowed;
  const page = q.page ?? 1;
  const limit = Math.min(q.limit ?? 20, 100);
  if (!teams.length) return { data: [], meta: { page, limit, total: 0, totalPage: 1 } };

  // Zone-scoped staff see tasks of cases in their zones only.
  const scope = zoneWhere(access);
  const visible = Object.keys(scope).length
    ? await prisma.supportCase.findMany({ where: scope, select: { id: true }, take: 5000 })
    : null;
  const where = {
    team: { in: teams },
    ...(visible ? { caseId: { in: visible.map(v => v.id) } } : {}),
    status: q.status ? q.status : { in: ACTIVE_TASK_STATUSES },
  };
  const [total, rows] = await Promise.all([
    prisma.supportCaseTask.count({ where }),
    prisma.supportCaseTask.findMany({
      where,
      orderBy: [{ actionDueAt: 'asc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  const cases = await prisma.supportCase.findMany({
    where: { id: { in: rows.map(r => r.caseId) } },
    select: { id: true, caseNumber: true, subject: true, category: true, priority: true, jobNumber: true },
  });
  const byId = new Map(cases.map(c => [c.id, c]));
  const now = new Date();
  return {
    data: rows.map(r => ({ ...withClocks(r, now), case: byId.get(r.caseId) ?? null })),
    meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) },
  };
};

export const supportTaskServices = {
  createTask,
  acknowledgeTask,
  completeTask,
  cancelTask,
  listForCase,
  queue,
};

// ---- sweep (escalation ladder) --------------------------------------------------------

const STEP_TEXT: Record<EscalationStep, string> = {
  1: 'is at its warning point',
  2: 'has missed its deadline',
  3: 'is still unresolved 30 minutes after its deadline',
};

type SweepTask = {
  id: string;
  caseId: string;
  team: string;
  status: string;
  createdAt: Date;
  ackMinutes: number;
  actionMinutes: number;
  ackEscalationStep: number;
  actionEscalationStep: number;
};

const recipientsFor = async (team: Team, step: EscalationStep) => {
  if (step === 1) return teamLeads(team);
  if (step === 2) return [...(await teamLeads(team)), ...(await cxSupervisors())];
  return operationsManagers();
};

const fireStep = async (t: SweepTask, clock: 'ack' | 'action', step: EscalationStep) => {
  const field = clock === 'ack' ? 'ackEscalationStep' : 'actionEscalationStep';
  // Claim the step: only one pod (and only one run) moves the counter from step-1 to step.
  const res = await prisma.supportCaseTask.updateMany({
    where: {
      id: t.id,
      [field]: step - 1,
      status: clock === 'ack' ? 'open' : { in: ACTIVE_TASK_STATUSES },
    },
    data: { [field]: step },
  });
  if (res.count !== 1) return false;
  const c = await prisma.supportCase.findUnique({
    where: { id: t.caseId },
    select: { id: true, caseNumber: true },
  });
  const team = t.team as Team;
  const ids = await recipientsFor(team, step);
  const sent = await notify(
    ids,
    'support_task_escalation',
    'Support team task escalation',
    `Case ${c?.caseNumber ?? ''}: ${team.replace('_', ' ')} task ${clock === 'ack' ? 'acknowledgement' : 'action'} ${STEP_TEXT[step]}.`,
    { taskId: t.id, caseId: t.caseId, team, clock, step },
  );
  await addEvent(t.caseId, TASK_EVENT.escalated, null, undefined, {
    taskId: t.id,
    team,
    clock,
    step,
    recipients: sent,
  });
  return true;
};

/** Fires the 75% / 100% / +30 min steps that are due; each step fires once per clock. Returns the number fired. */
export const runTaskSweep = async (now = new Date()) => {
  const [hours, cfg] = await Promise.all([loadHours(), loadLadderConfig()]);
  const tasks = (await prisma.supportCaseTask.findMany({
    where: { status: { in: ACTIVE_TASK_STATUSES }, bypassLadder: false },
    take: 200,
  })) as SweepTask[];
  let fired = 0;
  for (const t of tasks) {
    // BO-1: a department team's task is escalated by the department SLA ladder
    // (runDepartmentSweep) on its handoff; only Technical keeps this CD-80 ladder.
    if (departmentOfTeam(t.team)) continue;
    const clocks: ['ack' | 'action', number, number][] = [];
    if (t.status === 'open') clocks.push(['ack', t.ackMinutes, t.ackEscalationStep]);
    clocks.push(['action', t.actionMinutes, t.actionEscalationStep]);
    for (const [clock, minutes, recorded] of clocks) {
      const due = stepDue(ladderTimes(t.createdAt, minutes, hours, cfg), now);
      for (const step of stepsToFire(recorded, due)) {
        if (await fireStep(t, clock, step)) fired++;
      }
    }
  }
  return fired;
};
