// P2-SUP-5 (CD-80): internal team tasks. Deadline maths, escalation steps that
// fire once, urgent safety bypass, and the team permission check.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    supportCase: { findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
    supportCaseEvent: { create: jest.fn() },
    supportCaseTask: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    staffAccess: { findMany: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn(), createNotificationForUser: jest.fn() },
}));
jest.mock('@app/modules/audit/audit.service', () => ({ audit: { record: jest.fn() } }));
jest.mock('@app/modules/settings/settings.service', () => ({ getSetting: jest.fn() }));
jest.mock('@app/modules/supportCases/supportCase.slaConfig', () => ({
  loadHours: jest.fn().mockResolvedValue({ startMin: 480, endMin: 1200 }),
  dueFor: jest.fn().mockResolvedValue({}),
}));

import prisma from '@app/shared/prisma';
import { notificationService } from '@app/modules/notifications/notification.service';
import { getSetting } from '@app/modules/settings/settings.service';
import { SETTINGS } from '@app/modules/settings/settings.constants';
import { DEFAULT_HOURS } from '@app/modules/supportCases/supportCase.sla';
import {
  TASK_TYPES,
  TEAM_OF_TYPE,
  isUrgentSafety,
  ladderTimes,
  stepDue,
  stepsToFire,
  taskDeadlines,
  teamsOf,
} from '@app/modules/supportCases/supportCase.tasks';
import { runTaskSweep, supportTaskServices } from '@app/modules/supportCases/supportCase.tasks.service';

const db = prisma as any;
const notifyMany = notificationService.createNotificationForUsers as jest.Mock;
const at = (s: string) => new Date(s);
const H = DEFAULT_HOURS;
const cfg = { warnPercent: 75, managerMinutes: 30 };
const id = (n: number) => String(n).padStart(24, '0');
const LEAD = id(1);
const CXS = id(2);
const OPM = id(3);
const AGENT = id(9);

const settings: Record<string, unknown> = {
  'support.task.escalationWarnPercent': 75,
  'support.task.managerEscalationMinutes': 30,
  'support.team.finance.leadIds': LEAD,
  'support.team.technical.leadIds': LEAD,
  'support.cxSupervisorIds': CXS,
  'support.operationsManagerIds': OPM,
  'support.task.finance_manual_refund.ackMinutes': 15,
  'support.task.finance_manual_refund.actionMinutes': 240,
};

const access = (perms: string[], zoneIds: string[] | null = null): any => ({
  userId: id(7),
  profiles: [],
  permissions: new Set(perms),
  zoneIds,
  isFounder: false,
  isFounderDeputy: false,
  legacy: false,
});
const actor = { userId: id(7), role: 'sub_admin' };

const baseCase = (over: Record<string, unknown> = {}) => ({
  id: id(50),
  caseNumber: 'SC-1',
  status: 'investigating',
  category: 'payment',
  priority: 'normal',
  assigneeId: AGENT,
  zoneId: null,
  category_: null,
  pausedAt: null,
  pausedMinutes: 0,
  resolutionDueAt: null,
  slaProfile: null,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  (getSetting as jest.Mock).mockImplementation(async (k: string) => settings[k] ?? '');
  db.supportCase.updateMany.mockResolvedValue({ count: 1 });
  db.supportCaseEvent.create.mockResolvedValue({ id: 'e' });
  db.supportCaseTask.create.mockImplementation(async ({ data }: any) => ({ id: id(60), ...data }));
  db.supportCaseTask.findFirst.mockResolvedValue(null);
  db.staffAccess.findMany.mockResolvedValue([]);
});

describe('settings registry', () => {
  it('carries the CD-80 defaults for every task type', () => {
    const d = (k: string) => (SETTINGS as any)[k].default;
    const pairs = TASK_TYPES.map(t => [d(`support.task.${t}.ackMinutes`), d(`support.task.${t}.actionMinutes`)]);
    expect(pairs).toEqual([
      [15, 120], [15, 240], // finance routine, manual refund
      [10, 30], [10, 120], // operations active pickup, other
      [15, 60], [15, 240], // fraud urgent, non-urgent
      [15, 15], [15, 720], // compliance minor, serious (1 support day, provisional)
      [30, 240], // technical diagnosis
    ]);
    expect(d('support.task.escalationWarnPercent')).toBe(75);
    expect(d('support.task.managerEscalationMinutes')).toBe(30);
  });
  it('maps every type to one team', () => {
    expect(new Set(TASK_TYPES.map(t => TEAM_OF_TYPE[t]))).toEqual(
      new Set(['finance', 'operations', 'fraud_risk', 'compliance', 'technical']),
    );
  });
});

describe('deadline maths (support hours)', () => {
  it('counts acknowledge and action minutes inside the window and rolls over the night', () => {
    const d = taskDeadlines(at('2026-11-14T19:50:00Z'), 15, 120, H);
    expect(d.ackDueAt).toEqual(at('2026-11-15T08:05:00Z'));
    expect(d.actionDueAt).toEqual(at('2026-11-15T09:50:00Z'));
  });
  it('places 75%, 100% and +30 min on the allocated time', () => {
    const [warn, breach, manager] = ladderTimes(at('2026-11-14T09:00:00Z'), 120, H, cfg);
    expect(warn).toEqual(at('2026-11-14T10:30:00Z'));
    expect(breach).toEqual(at('2026-11-14T11:00:00Z'));
    expect(manager).toEqual(at('2026-11-14T11:30:00Z'));
  });
  it('the manager step waits for support hours after a late-day breach', () => {
    const [, breach, manager] = ladderTimes(at('2026-11-14T19:00:00Z'), 60, H, cfg);
    expect(breach).toEqual(at('2026-11-14T20:00:00Z'));
    expect(manager).toEqual(at('2026-11-15T08:30:00Z'));
  });
  it('stepDue and stepsToFire walk the ladder in order', () => {
    const times = ladderTimes(at('2026-11-14T09:00:00Z'), 120, H, cfg);
    expect(stepDue(times, at('2026-11-14T10:29:00Z'))).toBe(0);
    expect(stepDue(times, at('2026-11-14T10:30:00Z'))).toBe(1);
    expect(stepDue(times, at('2026-11-14T11:00:00Z'))).toBe(2);
    expect(stepDue(times, at('2026-11-14T12:00:00Z'))).toBe(3);
    expect(stepsToFire(0, 3)).toEqual([1, 2, 3]);
    expect(stepsToFire(2, 3)).toEqual([3]);
    expect(stepsToFire(3, 3)).toEqual([]);
  });
});

const technicalTask = (over: Record<string, unknown> = {}) => ({
  id: id(60),
  caseId: id(50),
  team: 'technical', // BO-1: department teams are escalated by the department SLA ladder
  status: 'acknowledged', // ack clock done: only the action clock runs
  createdAt: at('2026-11-14T09:00:00Z'),
  ackMinutes: 15,
  actionMinutes: 120,
  ackEscalationStep: 0,
  actionEscalationStep: 0,
  ...over,
});

describe('escalation sweep', () => {
  const task = technicalTask;
  beforeEach(() => {
    db.supportCase.findUnique.mockResolvedValue({ id: id(50), caseNumber: 'SC-1' });
  });

  it('notifies the team lead at 75%, lead + CX Supervisor at 100%, the manager at +30 min', async () => {
    db.supportCaseTask.findMany.mockResolvedValue([task()]);
    db.supportCaseTask.updateMany.mockResolvedValue({ count: 1 });

    expect(await runTaskSweep(at('2026-11-14T10:30:00Z'))).toBe(1);
    expect(notifyMany.mock.calls[0][0]).toEqual([LEAD]);

    notifyMany.mockClear();
    db.supportCaseTask.findMany.mockResolvedValue([task({ actionEscalationStep: 1 })]);
    expect(await runTaskSweep(at('2026-11-14T11:00:00Z'))).toBe(1);
    expect(notifyMany.mock.calls[0][0].sort()).toEqual([LEAD, CXS].sort());

    notifyMany.mockClear();
    db.supportCaseTask.findMany.mockResolvedValue([task({ actionEscalationStep: 2 })]);
    expect(await runTaskSweep(at('2026-11-14T11:30:00Z'))).toBe(1);
    expect(notifyMany.mock.calls[0][0]).toEqual([OPM]);
    // each fire is a case event
    expect(db.supportCaseEvent.create.mock.calls.map((c: any) => c[0].data.kind)).toEqual([
      'task_escalated', 'task_escalated', 'task_escalated',
    ]);
  });

  it('fires a step once: a lost claim sends nothing and a recorded step is not repeated', async () => {
    db.supportCaseTask.findMany.mockResolvedValue([task()]);
    db.supportCaseTask.updateMany.mockResolvedValue({ count: 0 }); // another pod claimed it
    expect(await runTaskSweep(at('2026-11-14T10:31:00Z'))).toBe(0);
    expect(notifyMany).not.toHaveBeenCalled();
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();

    db.supportCaseTask.updateMany.mockResolvedValue({ count: 1 });
    db.supportCaseTask.findMany.mockResolvedValue([task({ actionEscalationStep: 1 })]);
    expect(await runTaskSweep(at('2026-11-14T10:45:00Z'))).toBe(0); // 75% already recorded
    // the claim itself is conditional on the previous step
    db.supportCaseTask.findMany.mockResolvedValue([task()]);
    await runTaskSweep(at('2026-11-14T10:31:00Z'));
    expect(db.supportCaseTask.updateMany.mock.calls.at(-1)[0].where).toMatchObject({
      id: id(60),
      actionEscalationStep: 0,
    });
    expect(db.supportCaseTask.updateMany.mock.calls.at(-1)[0].data).toEqual({ actionEscalationStep: 1 });
  });

  it('runs the acknowledge clock only while the task is open', async () => {
    db.supportCaseTask.updateMany.mockResolvedValue({ count: 1 });
    db.supportCaseTask.findMany.mockResolvedValue([task({ status: 'open' })]);
    // 09:15 = ack deadline (15 min): ack steps 1 and 2; action (120 min) not yet due
    expect(await runTaskSweep(at('2026-11-14T09:15:00Z'))).toBe(2);
    const fields = db.supportCaseTask.updateMany.mock.calls.map((c: any) => Object.keys(c[0].data)[0]);
    expect(fields).toEqual(['ackEscalationStep', 'ackEscalationStep']);
  });

  it('skips a step with no one to notify, without a crash', async () => {
    (getSetting as jest.Mock).mockImplementation(async (k: string) =>
      k.includes('Minutes') || k.includes('Percent') ? settings[k] : '',
    );
    db.staffAccess.findMany.mockResolvedValue([]); // no profile fallback either
    db.supportCaseTask.findMany.mockResolvedValue([task()]);
    db.supportCaseTask.updateMany.mockResolvedValue({ count: 1 });
    await expect(runTaskSweep(at('2026-11-14T10:30:00Z'))).resolves.toBe(1);
    expect(notifyMany).not.toHaveBeenCalled();
    expect(db.supportCaseEvent.create.mock.calls[0][0].data.data).toMatchObject({ recipients: 0, step: 1 });
  });

  it('leaves a department team to the department SLA ladder (BO-1)', async () => {
    db.supportCaseTask.findMany.mockResolvedValue([task({ team: 'finance' })]);
    db.supportCaseTask.updateMany.mockResolvedValue({ count: 1 });
    expect(await runTaskSweep(at('2026-11-14T12:00:00Z'))).toBe(0);
    expect(notifyMany).not.toHaveBeenCalled();
  });

  it('never loads bypassed (urgent safety) tasks', async () => {
    db.supportCaseTask.findMany.mockResolvedValue([]);
    await runTaskSweep(at('2026-11-14T12:00:00Z'));
    expect(db.supportCaseTask.findMany.mock.calls[0][0].where).toMatchObject({ bypassLadder: false });
  });
});

describe('creating a task', () => {
  const agent = access(['support.cases:do', 'support.cases:view']);

  it('moves the case to awaiting_internal, keeps the owner and records the events', async () => {
    db.supportCase.findUnique.mockResolvedValue(baseCase());
    db.staffAccess.findMany.mockResolvedValue([{ userId: id(20) }]);
    const t = await supportTaskServices.createTask(id(50), { type: 'finance_manual_refund', note: 'Refund check' }, actor, agent);
    expect(t.team).toBe('finance');
    expect(t.bypassLadder).toBe(false);
    expect(t.ackMinutes).toBe(15);
    expect(t.actionMinutes).toBe(240);
    expect(t.caseStatusBefore).toBe('investigating');
    const upd = db.supportCase.updateMany.mock.calls[0][0];
    expect(upd.data.status).toBe('awaiting_internal');
    expect(upd.data).not.toHaveProperty('assigneeId'); // the agent stays the owner
    expect(upd.data).not.toHaveProperty('pausedAt'); // customer clock keeps running
    const kinds = db.supportCaseEvent.create.mock.calls.map((c: any) => c[0].data.kind);
    expect(kinds).toEqual(expect.arrayContaining(['task_created', 'status']));
    expect(notifyMany.mock.calls[0][1].type).toBe('support_task_new');
    expect(notifyMany.mock.calls[0][0]).toEqual(expect.arrayContaining([id(20), LEAD]));
  });

  it('urgent safety: no ladder, immediate alert to team, lead, CXS, manager and the agent', async () => {
    expect(isUrgentSafety({ category: 'safety', priority: 'urgent' })).toBe(true);
    expect(isUrgentSafety({ category: 'safety', priority: 'high' })).toBe(false);
    db.supportCase.findUnique.mockResolvedValue(baseCase({ category: 'safety', priority: 'urgent' }));
    db.staffAccess.findMany.mockResolvedValue([{ userId: id(20) }]);
    const t = await supportTaskServices.createTask(id(50), { type: 'finance_manual_refund', note: 'Safety refund' }, actor, agent);
    expect(t.bypassLadder).toBe(true);
    expect(notifyMany).toHaveBeenCalledTimes(1);
    const [ids, payload] = notifyMany.mock.calls[0];
    expect(payload.type).toBe('support_task_safety');
    expect(ids).toEqual(expect.arrayContaining([id(20), LEAD, CXS, OPM, AGENT]));
    const kinds = db.supportCaseEvent.create.mock.calls.map((c: any) => c[0].data.kind);
    expect(kinds).toContain('task_safety_alert');
  });

  it('refuses a resolved or closed case', async () => {
    db.supportCase.findUnique.mockResolvedValue(baseCase({ status: 'resolved' }));
    await expect(
      supportTaskServices.createTask(id(50), { type: 'finance_routine', note: 'x y z' }, actor, agent),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('who may work a task', () => {
  const task = (over: Record<string, unknown> = {}) => technicalTask({ team: 'finance', ...over });
  const finance = access(['finance.reports:do', 'finance.reports:view']);
  const fraud = access(['risk.alerts:do']);

  it('maps permissions to teams', () => {
    expect(teamsOf(finance.permissions)).toEqual(['finance']);
    expect(teamsOf(access(['support.cases:do']).permissions)).toEqual([]);
  });

  it('a member of another team cannot acknowledge or complete', async () => {
    db.supportCaseTask.findUnique.mockResolvedValue({ ...task({ status: 'open' }), ackDueAt: new Date() });
    await expect(supportTaskServices.acknowledgeTask(id(60), actor, fraud)).rejects.toMatchObject({ statusCode: 403 });
    await expect(supportTaskServices.completeTask(id(60), 'done now', actor, fraud)).rejects.toMatchObject({ statusCode: 403 });
    expect(db.supportCaseTask.updateMany).not.toHaveBeenCalled();
  });

  it('a team member acknowledges once; a second attempt is a conflict', async () => {
    db.supportCaseTask.findUnique.mockResolvedValue({ ...task({ status: 'open' }), ackDueAt: at('2099-01-01T00:00:00Z') });
    db.supportCase.findUnique.mockResolvedValue(baseCase());
    db.supportCaseTask.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await supportTaskServices.acknowledgeTask(id(60), actor, finance);
    expect(db.supportCaseEvent.create.mock.calls[0][0].data.kind).toBe('task_acknowledged');
    await expect(supportTaskServices.acknowledgeTask(id(60), actor, finance)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('completing the last task restores the earlier case status', async () => {
    db.supportCaseTask.findUnique.mockResolvedValue({ ...task({ status: 'acknowledged' }), caseStatusBefore: 'assigned', actionDueAt: at('2099-01-01T00:00:00Z') });
    db.supportCase.findUnique.mockResolvedValue(baseCase({ status: 'awaiting_internal' }));
    db.supportCaseTask.updateMany.mockResolvedValue({ count: 1 });
    db.supportCaseTask.count.mockResolvedValue(0);
    await supportTaskServices.completeTask(id(60), 'Verified and fixed', actor, finance);
    expect(db.supportCase.updateMany.mock.calls[0][0].data.status).toBe('assigned');
    const kinds = db.supportCaseEvent.create.mock.calls.map((c: any) => c[0].data.kind);
    expect(kinds).toEqual(expect.arrayContaining(['task_completed', 'status']));
  });

  it('keeps awaiting_internal while another task is still active', async () => {
    db.supportCaseTask.findUnique.mockResolvedValue({ ...task(), caseStatusBefore: 'assigned', actionDueAt: new Date() });
    db.supportCase.findUnique.mockResolvedValue(baseCase({ status: 'awaiting_internal' }));
    db.supportCaseTask.updateMany.mockResolvedValue({ count: 1 });
    db.supportCaseTask.count.mockResolvedValue(1);
    await supportTaskServices.completeTask(id(60), 'Verified and fixed', actor, finance);
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
  });
});
