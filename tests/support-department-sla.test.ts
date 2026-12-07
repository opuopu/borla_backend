// AP-15f (CD-124): department SLA. Met / breached maths, the handoff state
// machine, the report roll-up, and the handoff rows written by a direct Support
// handoff and by a team task.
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
    supportCaseHandoff: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    staffAccess: { findMany: jest.fn(), findFirst: jest.fn() },
    olaTarget: { findMany: jest.fn().mockResolvedValue([]) },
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
import { getSetting } from '@app/modules/settings/settings.service';
import { SETTINGS, SETTING_GOVERNANCE } from '@app/modules/settings/settings.constants';
import { DEFAULT_HOURS } from '@app/modules/supportCases/supportCase.sla';
import {
  DEPARTMENTS,
  departmentOfTeam,
  handoffDue,
  handoffPatch,
  handoffSla,
  nextHandoffStatus,
  summariseHandoffs,
} from '@app/modules/supportCases/supportCase.department';
import {
  departmentSlaWhere,
  supportDepartmentServices,
} from '@app/modules/supportCases/supportCase.department.service';
import { supportTaskServices } from '@app/modules/supportCases/supportCase.tasks.service';

const db = prisma as any;
const at = (s: string) => new Date(s);
const H = DEFAULT_HOURS; // 08:00-20:00 UTC
const id = (n: number) => String(n).padStart(24, '0');
const CASE = id(50);
const HANDOFF = id(70);

const access = (perms: string[]): any => ({
  userId: id(7),
  profiles: [],
  permissions: new Set(perms),
  zoneIds: null,
  isFounder: false,
  isFounderDeputy: false,
  legacy: false,
});
const actor = { userId: id(7), role: 'sub_admin' };
const RESULT = { outcome: 'resolved', notes: 'Checked and answered' };

const baseCase = (over: Record<string, unknown> = {}) => ({
  id: CASE,
  caseNumber: 'SC-1',
  status: 'investigating',
  category: 'payment',
  priority: 'normal',
  assigneeId: id(9),
  zoneId: null,
  pausedAt: null,
  pausedMinutes: 0,
  resolutionDueAt: null,
  slaProfile: null,
  ...over,
});

// Handed over at 09:00; accept due 09:30, resolve due 17:00 (30 min / 480 min).
const handed = at('2026-12-07T09:00:00Z');
const row = (over: Record<string, unknown> = {}) => ({
  id: HANDOFF,
  caseId: CASE,
  department: 'support',
  taskId: null,
  status: 'open',
  handedAt: handed,
  acceptMinutes: 30,
  resolveMinutes: 480,
  ...handoffDue(handed, 30, 480, H),
  acceptedAt: null,
  resolvedAt: null,
  acceptMet: null,
  resolveMet: null,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  (getSetting as jest.Mock).mockImplementation(async (k: string) => (SETTINGS as any)[k]?.default ?? '');
  db.supportCase.updateMany.mockResolvedValue({ count: 1 });
  db.supportCaseEvent.create.mockResolvedValue({ id: 'e' });
  db.supportCaseHandoff.create.mockImplementation(async ({ data }: any) => ({ id: HANDOFF, status: 'open', ...data }));
  db.supportCaseHandoff.updateMany.mockResolvedValue({ count: 1 });
  db.supportCaseHandoff.count.mockResolvedValue(0);
  db.supportCaseTask.create.mockImplementation(async ({ data }: any) => ({ id: id(60), ...data }));
  db.supportCaseTask.findFirst.mockResolvedValue(null);
  db.staffAccess.findMany.mockResolvedValue([]);
});

describe('settings', () => {
  it('has 30 min accept and 480 min resolve for every department, classed technical (not money)', () => {
    for (const d of DEPARTMENTS) {
      for (const [k, v] of [['acceptMinutes', 30], ['resolveMinutes', 480]] as const) {
        const key = `sla.department.${d}.${k}`;
        expect((SETTINGS as any)[key].default).toBe(v);
        expect((SETTING_GOVERNANCE as any)[key]).toBe('technical');
      }
    }
  });
});

describe('departments', () => {
  it('maps team-task teams to departments; technical has none', () => {
    expect(departmentOfTeam('finance')).toBe('finance');
    expect(departmentOfTeam('operations')).toBe('operations');
    expect(departmentOfTeam('fraud_risk')).toBe('risk');
    expect(departmentOfTeam('compliance')).toBe('compliance');
    expect(departmentOfTeam('technical')).toBeNull();
  });
});

describe('due times', () => {
  it('counts support-hour minutes from the handoff', () => {
    const d = handoffDue(handed, 30, 480, H);
    expect(d.acceptDueAt).toEqual(at('2026-12-07T09:30:00Z'));
    expect(d.resolveDueAt).toEqual(at('2026-12-07T17:00:00Z'));
  });

  it('carries the rest of the resolve time into the next support day', () => {
    const d = handoffDue(at('2026-12-07T19:00:00Z'), 30, 480, H);
    expect(d.acceptDueAt).toEqual(at('2026-12-07T19:30:00Z'));
    // 60 min on the 7th, 420 min from 08:00 on the 8th.
    expect(d.resolveDueAt).toEqual(at('2026-12-08T15:00:00Z'));
  });
});

describe('state machine', () => {
  it('allows open -> accepted -> resolved, resolve straight from open, and cancel while active', () => {
    expect(nextHandoffStatus('open', 'accept')).toBe('accepted');
    expect(nextHandoffStatus('accepted', 'resolve')).toBe('resolved');
    expect(nextHandoffStatus('open', 'resolve')).toBe('resolved');
    expect(nextHandoffStatus('open', 'cancel')).toBe('cancelled');
    expect(nextHandoffStatus('accepted', 'cancel')).toBe('cancelled');
  });

  it('refuses a second accept and anything after the end', () => {
    expect(nextHandoffStatus('accepted', 'accept')).toBeNull();
    for (const s of ['resolved', 'cancelled']) {
      for (const a of ['accept', 'resolve', 'cancel'] as const) expect(nextHandoffStatus(s, a)).toBeNull();
    }
  });

  it('records met exactly at the due time and breached one second later', () => {
    const h = row();
    expect(handoffPatch(h, 'accept', at('2026-12-07T09:30:00Z'), 'u')).toMatchObject({
      status: 'accepted',
      acceptMet: true,
    });
    expect(handoffPatch(h, 'accept', at('2026-12-07T09:30:01Z'), 'u').acceptMet).toBe(false);
  });

  it('a resolve from open also records the accept, each against its own due time', () => {
    const p = handoffPatch(row(), 'resolve', at('2026-12-07T10:00:00Z'), 'u') as any;
    expect(p).toMatchObject({ status: 'resolved', resolveMet: true, acceptMet: false });
    expect(p.acceptedAt).toEqual(at('2026-12-07T10:00:00Z'));
  });

  it('a resolve after an accept leaves the accept figures alone', () => {
    const p = handoffPatch(
      row({ status: 'accepted', acceptedAt: at('2026-12-07T09:10:00Z'), acceptMet: true }),
      'resolve',
      at('2026-12-07T18:00:00Z'),
      'u',
    ) as any;
    expect(p.resolveMet).toBe(false);
    expect(p).not.toHaveProperty('acceptedAt');
    expect(p).not.toHaveProperty('acceptMet');
  });
});

describe('met / breached', () => {
  it('is running while both clocks are inside their time', () => {
    expect(handoffSla(row(), at('2026-12-07T09:20:00Z'))).toEqual({
      accept: 'running',
      resolve: 'running',
      breached: false,
      state: 'running',
    });
  });

  it('breaches as soon as the accept time passes, before anyone acts', () => {
    const s = handoffSla(row(), at('2026-12-07T09:31:00Z'));
    expect(s.accept).toBe('breached');
    expect(s.resolve).toBe('running');
    expect(s.state).toBe('breached');
  });

  it('accepted in time, still open: running; past the resolve time: breached', () => {
    const h = row({ status: 'accepted', acceptedAt: at('2026-12-07T09:10:00Z'), acceptMet: true });
    expect(handoffSla(h, at('2026-12-07T12:00:00Z')).state).toBe('running');
    const late = handoffSla(h, at('2026-12-07T17:00:01Z'));
    expect(late.accept).toBe('met');
    expect(late.resolve).toBe('breached');
    expect(late.state).toBe('breached');
  });

  it('is met only when resolved with both clocks met', () => {
    const done = row({
      status: 'resolved',
      acceptedAt: at('2026-12-07T09:10:00Z'),
      resolvedAt: at('2026-12-07T16:00:00Z'),
    });
    expect(handoffSla(done, at('2026-12-09T00:00:00Z')).state).toBe('met');
    const lateAccept = row({
      status: 'resolved',
      acceptedAt: at('2026-12-07T09:45:00Z'),
      resolvedAt: at('2026-12-07T16:00:00Z'),
    });
    expect(handoffSla(lateAccept, at('2026-12-09T00:00:00Z'))).toMatchObject({
      accept: 'breached',
      resolve: 'met',
      state: 'breached',
    });
  });

  it('a cancelled handoff stops its clocks', () => {
    const s = handoffSla(row({ status: 'cancelled' }), at('2026-12-09T00:00:00Z'));
    expect(s).toEqual({ accept: 'none', resolve: 'none', breached: false, state: 'cancelled' });
  });
});

describe('report roll-up', () => {
  it('gives count, met %, and average accept and resolve minutes per department', () => {
    const now = at('2026-12-08T12:00:00Z');
    const rows = [
      // finance: met (accept 10 min, resolve 120 min)
      row({
        department: 'finance', status: 'resolved',
        acceptedAt: at('2026-12-07T09:10:00Z'), resolvedAt: at('2026-12-07T11:00:00Z'),
      }),
      // finance: accept late (40 min), resolve in time (240 min) -> breached
      row({
        department: 'finance', status: 'resolved',
        acceptedAt: at('2026-12-07T09:40:00Z'), resolvedAt: at('2026-12-07T13:00:00Z'),
      }),
      // finance: never accepted, long past due -> breached
      row({ department: 'finance' }),
      // finance: cancelled -> left out
      row({ department: 'finance', status: 'cancelled' }),
      // risk: handed just now, still running
      row({
        department: 'risk',
        handedAt: now,
        ...handoffDue(now, 30, 480, H),
      }),
    ];
    const out = summariseHandoffs(rows, H, now);
    expect(out.map(d => d.department)).toEqual([...DEPARTMENTS]);
    const finance = out.find(d => d.department === 'finance')!;
    expect(finance).toMatchObject({
      count: 3,
      met: 1,
      breached: 2,
      open: 0,
      cancelled: 1,
      metPercent: 33.3,
      acceptMetPercent: 33.3, // 1 met, 1 late, 1 overdue
      resolveMetPercent: 66.7, // 2 met, 1 overdue
      avgAcceptMinutes: 25,
      avgResolveMinutes: 180,
    });
    const risk = out.find(d => d.department === 'risk')!;
    expect(risk).toMatchObject({ count: 1, open: 1, met: 0, breached: 0, metPercent: null, avgAcceptMinutes: null });
    expect(out.find(d => d.department === 'support')).toMatchObject({ count: 0, metPercent: null });
  });
});

describe('list filter', () => {
  it('breached covers recorded breaches and clocks that ran out', () => {
    const now = at('2026-12-07T12:00:00Z');
    expect(departmentSlaWhere('breached', now)).toEqual({
      status: { not: 'cancelled' },
      OR: [
        { acceptMet: false },
        { resolveMet: false },
        { status: 'open', acceptDueAt: { lt: now } },
        {
          status: { in: ['open', 'accepted'] },
          resolveDueAt: { lt: now },
          AND: [{ OR: [{ pausedAt: null }, { pausedAt: { isSet: false } }] }],
        },
      ],
    });
    expect(departmentSlaWhere('met', now)).toEqual({ status: 'resolved', acceptMet: true, resolveMet: true });
  });
});

describe('direct handoff (Support)', () => {
  it('opens a handoff with the matrix target of the case priority (BO-1)', async () => {
    db.supportCase.findUnique.mockResolvedValue(baseCase());
    const out = await supportDepartmentServices.handOff(
      CASE,
      { department: 'support', note: 'Back to the support desk' },
      actor,
      access(['support.cases:do']),
    );
    const data = db.supportCaseHandoff.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ caseId: CASE, department: 'support', acceptMinutes: 10, resolveMinutes: 720 });
    expect(data.taskId).toBeNull();
    expect(out.sla.state).toBeDefined();
    expect(db.supportCaseEvent.create.mock.calls[0][0].data.kind).toBe('handoff_opened');
  });

  it('refuses a task of another department, a finished case and a second identical open handoff', async () => {
    db.supportCase.findUnique.mockResolvedValue(baseCase());
    await expect(
      supportDepartmentServices.handOff(
        CASE,
        { department: 'finance', taskCategory: 'risk_fake_pickup' },
        actor,
        access(['support.cases:do']),
      ),
    ).rejects.toThrow(/does not belong/);
    db.supportCase.findUnique.mockResolvedValue(baseCase({ status: 'resolved' }));
    await expect(
      supportDepartmentServices.handOff(CASE, { department: 'support' }, actor, access(['support.cases:do'])),
    ).rejects.toThrow(/Reopen/);
    db.supportCase.findUnique.mockResolvedValue(baseCase());
    db.supportCaseHandoff.count.mockResolvedValue(1);
    await expect(
      supportDepartmentServices.handOff(CASE, { department: 'support' }, actor, access(['support.cases:do'])),
    ).rejects.toThrow(/already has the same open task/);
    expect(db.supportCaseHandoff.create).not.toHaveBeenCalled();
  });

  it('accept writes the time and the met flag with a status guard', async () => {
    db.supportCase.findUnique.mockResolvedValue(baseCase());
    db.supportCaseHandoff.findUnique.mockResolvedValue(row({ acceptDueAt: at('2999-01-01T00:00:00Z') }));
    await supportDepartmentServices.accept(HANDOFF, actor, access(['support.cases:do']));
    const call = db.supportCaseHandoff.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: HANDOFF, status: { in: ['open'] } });
    expect(call.data).toMatchObject({ status: 'accepted', acceptedById: actor.userId, acceptMet: true });
  });

  it('a late resolve is recorded as breached', async () => {
    db.supportCase.findUnique.mockResolvedValue(baseCase());
    db.supportCaseHandoff.findUnique.mockResolvedValue(
      row({ status: 'accepted', acceptedAt: at('2026-12-07T09:10:00Z'), acceptMet: true }),
    );
    // The fixed row was due in the past relative to the real clock used by the service.
    jest.useFakeTimers().setSystemTime(at('2026-12-07T18:00:00Z'));
    try {
      await supportDepartmentServices.resolve(HANDOFF, RESULT, actor, access(['support.cases:do']));
    } finally {
      jest.useRealTimers();
    }
    const call = db.supportCaseHandoff.updateMany.mock.calls[0][0];
    expect(call.where.status).toEqual({ in: ['open', 'accepted'] });
    expect(call.data).toMatchObject({ status: 'resolved', resolveMet: false });
    expect(call.data).not.toHaveProperty('acceptMet');
  });

  it('refuses an action on a finished handoff, a lost race, and a task-linked handoff', async () => {
    db.supportCase.findUnique.mockResolvedValue(baseCase());
    db.supportCaseHandoff.findUnique.mockResolvedValue(row({ status: 'resolved' }));
    await expect(
      supportDepartmentServices.accept(HANDOFF, actor, access(['support.cases:do'])),
    ).rejects.toThrow(/not waiting/);
    expect(db.supportCaseHandoff.updateMany).not.toHaveBeenCalled();

    db.supportCaseHandoff.findUnique.mockResolvedValue(row());
    db.supportCaseHandoff.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      supportDepartmentServices.resolve(HANDOFF, RESULT, actor, access(['support.cases:do'])),
    ).rejects.toThrow(/already finished/);

    db.supportCaseHandoff.findUnique.mockResolvedValue(row({ taskId: id(60), department: 'finance' }));
    await expect(
      supportDepartmentServices.cancel(HANDOFF, actor, access(['support.cases:do'])),
    ).rejects.toThrow(/team task/);
  });
});

describe('team task drives the handoff', () => {
  const task = (over: Record<string, unknown> = {}) => ({
    id: id(60),
    caseId: CASE,
    team: 'finance',
    taskType: 'finance_manual_refund',
    status: 'open',
    caseStatusBefore: 'investigating',
    ackDueAt: at('2999-01-01T00:00:00Z'),
    actionDueAt: at('2999-01-01T00:00:00Z'),
    ...over,
  });

  it('a Finance task opens a finance handoff; a Technical task opens none', async () => {
    db.supportCase.findUnique.mockResolvedValue(baseCase());
    await supportTaskServices.createTask(
      CASE,
      { type: 'finance_manual_refund', note: 'Check the refund' },
      actor,
      access(['support.cases:do']),
    );
    expect(db.supportCaseHandoff.create).toHaveBeenCalledTimes(1);
    expect(db.supportCaseHandoff.create.mock.calls[0][0].data).toMatchObject({
      caseId: CASE,
      department: 'finance',
      taskId: id(60),
      // BO-1: finance_manual_refund maps to the "Customer refund approval" task (15 min / 4 h).
      taskCategory: 'finance_refund_approval',
      acceptMinutes: 15,
      resolveMinutes: 240,
    });

    db.supportCaseHandoff.create.mockClear();
    await supportTaskServices.createTask(
      CASE,
      { type: 'technical_diagnosis', note: 'App crash on pay' },
      actor,
      access(['support.cases:do']),
    );
    expect(db.supportCaseHandoff.create).not.toHaveBeenCalled();
  });

  it('acknowledge accepts the handoff and complete resolves it', async () => {
    db.supportCase.findUnique.mockResolvedValue(baseCase({ status: 'awaiting_internal' }));
    db.supportCaseTask.updateMany.mockResolvedValue({ count: 1 });
    db.supportCaseTask.count.mockResolvedValue(1);
    db.supportCaseTask.findUnique.mockResolvedValue(task());
    db.supportCaseHandoff.findFirst.mockResolvedValue(
      row({ department: 'finance', taskId: id(60), acceptDueAt: at('2999-01-01T00:00:00Z') }),
    );
    await supportTaskServices.acknowledgeTask(id(60), actor, access(['finance.reports:do']));
    expect(db.supportCaseHandoff.findFirst).toHaveBeenCalledWith({ where: { taskId: id(60) } });
    expect(db.supportCaseHandoff.updateMany.mock.calls[0][0].data).toMatchObject({
      status: 'accepted',
      acceptMet: true,
    });

    db.supportCaseHandoff.updateMany.mockClear();
    db.supportCaseTask.findUnique.mockResolvedValue(task({ status: 'acknowledged' }));
    db.supportCaseHandoff.findFirst.mockResolvedValue(
      row({
        department: 'finance', taskId: id(60), status: 'accepted',
        acceptedAt: at('2026-12-07T09:10:00Z'), acceptMet: true,
        resolveDueAt: at('2999-01-01T00:00:00Z'),
      }),
    );
    await supportTaskServices.completeTask(id(60), 'Refund approved', actor, access(['finance.reports:do']));
    expect(db.supportCaseHandoff.updateMany.mock.calls[0][0].data).toMatchObject({
      status: 'resolved',
      resolveMet: true,
    });
  });

  it('a failing handoff write never stops the task', async () => {
    db.supportCase.findUnique.mockResolvedValue(baseCase());
    db.supportCaseHandoff.create.mockRejectedValue(new Error('db down'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const out = await supportTaskServices.createTask(
      CASE,
      { type: 'finance_manual_refund', note: 'Check the refund' },
      actor,
      access(['support.cases:do']),
    );
    spy.mockRestore();
    expect(out.id).toBe(id(60));
  });
});
