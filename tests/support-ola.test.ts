// BO-1 (CD-129, CD-130): SLA / OLA engine v2. Target lookup, the effective deadline
// (capped by the customer SLA), the four-step ladder, the customer-wait pause and
// the ladder sweep.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    supportCase: { findUnique: jest.fn(), findMany: jest.fn() },
    supportCaseEvent: { create: jest.fn() },
    supportCaseTask: { findMany: jest.fn(), count: jest.fn() },
    supportCaseHandoff: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    olaTarget: { findMany: jest.fn().mockResolvedValue([]) },
    staffAccess: { findMany: jest.fn(), findFirst: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn() },
}));
jest.mock('@app/modules/audit/audit.service', () => ({ audit: { record: jest.fn() } }));
jest.mock('@app/modules/settings/settings.service', () => ({ getSetting: jest.fn() }));
jest.mock('@app/modules/supportCases/supportCase.slaConfig', () => ({
  loadHours: jest.fn().mockResolvedValue({ startMin: 480, endMin: 1200 }),
  dueFor: jest.fn().mockResolvedValue({}),
}));

import prisma from '@app/shared/prisma';
import { getSetting } from '@app/modules/settings/settings.service';
import { notificationService } from '@app/modules/notifications/notification.service';
import { DEFAULT_HOURS } from '@app/modules/supportCases/supportCase.sla';
import { handoffPatch, handoffSla } from '@app/modules/supportCases/supportCase.department';
import {
  ALWAYS_HOURS,
  DEFAULT_LADDER,
  TASK_CATEGORIES,
  effectiveDue,
  endWaitPatch,
  olaFlags,
  olaLadderTimes,
  olaStepDue,
  olaStepsToFire,
  olaTargetFor,
} from '@app/modules/supportCases/supportCase.ola';
import { planHandoff, runDepartmentSweep } from '@app/modules/supportCases/supportCase.department.service';

const db = prisma as any;
const at = (s: string) => new Date(s);
const H = DEFAULT_HOURS; // 08:00-20:00 UTC (Africa/Accra)
const id = (n: number) => String(n).padStart(24, '0');
const send = notificationService.createNotificationForUsers as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  db.olaTarget.findMany.mockResolvedValue([]);
  db.supportCaseEvent.create.mockResolvedValue({});
  db.supportCase.findUnique.mockResolvedValue({ caseNumber: 'SC-1' });
  db.staffAccess.findMany.mockResolvedValue([]);
});

describe('target lookup', () => {
  it('reads the client matrix by department and priority', () => {
    expect(olaTargetFor({ department: 'operations', priority: 'urgent' })).toMatchObject({
      acceptMinutes: 2, resolveMinutes: 30, source: 'matrix_default',
    });
    expect(olaTargetFor({ department: 'finance', priority: 'low' })).toMatchObject({
      acceptMinutes: 30, resolveMinutes: 1440,
    });
    // An unknown priority counts as normal.
    expect(olaTargetFor({ department: 'support', priority: 'whatever' })).toMatchObject({
      acceptMinutes: 10, resolveMinutes: 720,
    });
  });

  it('a task category overrides the matrix, whatever the priority', () => {
    expect(
      olaTargetFor({ department: 'finance', priority: 'low', taskCategory: 'finance_failed_momo_after_pickup' }),
    ).toMatchObject({ acceptMinutes: 5, resolveMinutes: 30, source: 'task_default' });
    // A category of another department is ignored.
    expect(
      olaTargetFor({ department: 'operations', priority: 'high', taskCategory: 'finance_duplicate_payment' }),
    ).toMatchObject({ acceptMinutes: 5, resolveMinutes: 120, source: 'matrix_default' });
  });

  it('a stored override wins over the default; an institutional row only for that tier', () => {
    const overrides = [
      { scope: 'matrix', department: 'risk', priority: 'high', tier: 'standard', acceptMinutes: 8, resolveMinutes: 200 },
      { scope: 'matrix', department: 'risk', priority: 'high', tier: 'institutional', acceptMinutes: 4, resolveMinutes: 100 },
      { scope: 'task', department: 'risk', taskCategory: 'risk_fake_pickup', tier: 'standard', acceptMinutes: 3, resolveMinutes: 45 },
    ];
    expect(olaTargetFor({ department: 'risk', priority: 'high' }, overrides)).toMatchObject({
      acceptMinutes: 8, resolveMinutes: 200, source: 'matrix_override',
    });
    expect(olaTargetFor({ department: 'risk', priority: 'high', tier: 'institutional' }, overrides)).toMatchObject({
      acceptMinutes: 4, resolveMinutes: 100,
    });
    // A standard row applies to an institutional customer when no institutional row exists.
    expect(
      olaTargetFor({ department: 'risk', priority: 'low', taskCategory: 'risk_fake_pickup', tier: 'institutional' }, overrides),
    ).toMatchObject({ acceptMinutes: 3, resolveMinutes: 45, source: 'task_override' });
  });

  it('every task category has a unique key and accept <= resolve', () => {
    expect(new Set(TASK_CATEGORIES.map(c => c.key)).size).toBe(TASK_CATEGORIES.length);
    for (const c of TASK_CATEGORIES) expect(c.acceptMinutes).toBeLessThanOrEqual(c.resolveMinutes);
  });

  it('urgent safety runs 24/7 and bypasses the ladder; active fraud bypasses on staffed hours', () => {
    expect(olaFlags({ category: 'safety', priority: 'urgent' })).toEqual({ calendar: 'always', bypass: true });
    expect(olaFlags({ category: 'payment', priority: 'high' }, 'risk_active_fraud')).toEqual({
      calendar: 'staffed', bypass: true,
    });
    expect(olaFlags({ category: 'payment', priority: 'urgent' }, 'finance_refund_approval')).toEqual({
      calendar: 'staffed', bypass: false,
    });
  });
});

describe('effective deadline', () => {
  const from = at('2026-12-07T10:00:00Z');

  it('counts both clocks from the handover in staffed hours', () => {
    expect(effectiveDue(from, 15, 240, H)).toEqual({
      acceptDueAt: at('2026-12-07T10:15:00Z'),
      resolveDueAt: at('2026-12-07T14:00:00Z'),
      cappedByCustomerSla: false,
    });
    // Handed over at night: the clocks start at 08:00.
    expect(effectiveDue(at('2026-12-07T22:00:00Z'), 10, 60, H).acceptDueAt).toEqual(at('2026-12-08T08:10:00Z'));
    // Urgent safety: every minute counts.
    expect(effectiveDue(at('2026-12-07T22:00:00Z'), 2, 30, ALWAYS_HOURS).resolveDueAt).toEqual(
      at('2026-12-07T22:30:00Z'),
    );
  });

  it('is shortened to the customer resolution time that is still ahead', () => {
    const r = effectiveDue(from, 15, 240, H, at('2026-12-07T12:00:00Z'));
    expect(r).toEqual({
      acceptDueAt: at('2026-12-07T10:15:00Z'),
      resolveDueAt: at('2026-12-07T12:00:00Z'),
      cappedByCustomerSla: true,
    });
    // The accept time never passes the resolve time.
    expect(effectiveDue(from, 15, 240, H, at('2026-12-07T10:05:00Z')).acceptDueAt).toEqual(at('2026-12-07T10:05:00Z'));
  });

  it('a later customer time, or one that already ran out, changes nothing', () => {
    expect(effectiveDue(from, 15, 240, H, at('2026-12-08T12:00:00Z')).cappedByCustomerSla).toBe(false);
    expect(effectiveDue(from, 15, 240, H, at('2026-12-07T09:00:00Z'))).toMatchObject({
      resolveDueAt: at('2026-12-07T14:00:00Z'), cappedByCustomerSla: false,
    });
  });
});

describe('ladder', () => {
  const from = at('2026-12-07T10:00:00Z');
  const due = at('2026-12-07T14:00:00Z'); // 240 minutes

  it('places 50%, 75%, the breach and breach + 30 min', () => {
    expect(olaLadderTimes(from, due, H, DEFAULT_LADDER)).toEqual([
      at('2026-12-07T12:00:00Z'),
      at('2026-12-07T13:00:00Z'),
      due,
      at('2026-12-07T14:30:00Z'),
    ]);
  });

  it('takes the percentages on the shortened window and across the night', () => {
    // Handed at 19:00, due 09:00 next day = 120 staffed minutes; half falls on closing time.
    const times = olaLadderTimes(at('2026-12-07T19:00:00Z'), at('2026-12-08T09:00:00Z'), H, DEFAULT_LADDER);
    expect(times[0]).toEqual(at('2026-12-07T20:00:00Z'));
    expect(times[1]).toEqual(at('2026-12-08T08:30:00Z'));
  });

  it('fires each step once and in order; a bypassed handoff only records the breach and after', () => {
    const times = olaLadderTimes(from, due, H, DEFAULT_LADDER);
    expect(olaStepDue(times, at('2026-12-07T11:59:00Z'))).toBe(0);
    expect(olaStepDue(times, at('2026-12-07T13:10:00Z'))).toBe(2);
    expect(olaStepDue(times, at('2026-12-07T15:00:00Z'))).toBe(4);
    expect(olaStepsToFire(0, 2)).toEqual([1, 2]);
    expect(olaStepsToFire(2, 4)).toEqual([3, 4]);
    expect(olaStepsToFire(4, 4)).toEqual([]);
    expect(olaStepsToFire(0, 2, true)).toEqual([]);
    expect(olaStepsToFire(0, 4, true)).toEqual([3, 4]);
  });
});

describe('waiting and breaches', () => {
  const row = {
    status: 'accepted',
    handedAt: at('2026-12-07T10:00:00Z'),
    acceptDueAt: at('2026-12-07T10:15:00Z'),
    resolveDueAt: at('2026-12-07T14:00:00Z'),
    acceptedAt: at('2026-12-07T10:05:00Z'),
    acceptMet: true,
  };

  it('a customer wait pauses the resolve clock and moves the due time on by the wait', () => {
    const paused = { ...row, waitingOn: 'customer', waitingSince: at('2026-12-07T11:00:00Z'), pausedAt: at('2026-12-07T11:00:00Z') };
    expect(handoffSla(paused, at('2026-12-07T16:00:00Z')).resolve).toBe('paused');
    expect(endWaitPatch(paused, at('2026-12-07T12:30:00Z'), H)).toEqual({
      waitingOn: null,
      waitingSince: null,
      pausedAt: null,
      pausedMinutes: 90,
      resolveDueAt: at('2026-12-07T15:30:00Z'),
    });
  });

  it('an external-provider wait is only timed: the clock keeps running', () => {
    const waiting = { ...row, waitingOn: 'external_provider', waitingSince: at('2026-12-07T11:00:00Z') };
    expect(handoffSla(waiting, at('2026-12-07T15:00:00Z')).resolve).toBe('breached');
    expect(endWaitPatch(waiting, at('2026-12-07T12:00:00Z'), H)).toEqual({
      waitingOn: null, waitingSince: null, pausedAt: null, externalWaitMinutes: 60,
    });
  });

  it('a recorded breach survives a later wait, a reassignment and an on-time-looking finish', () => {
    const breached = { ...row, resolveBreachedAt: at('2026-12-07T14:00:00Z'), assigneeId: id(9) };
    // Paused after the breach: the due time is not moved.
    const patch = endWaitPatch(
      { ...breached, waitingOn: 'customer', waitingSince: at('2026-12-07T15:00:00Z'), pausedAt: at('2026-12-07T15:00:00Z') },
      at('2026-12-07T16:00:00Z'),
      H,
    );
    expect(patch).not.toHaveProperty('resolveDueAt');
    expect(handoffSla({ ...breached, resolveDueAt: at('2026-12-07T18:00:00Z') }, at('2026-12-07T15:00:00Z'))).toMatchObject({
      resolve: 'breached', breached: true,
    });
    expect(
      handoffPatch({ ...breached, resolveDueAt: at('2026-12-07T18:00:00Z') }, 'resolve', at('2026-12-07T15:00:00Z'), id(1)),
    ).toMatchObject({ resolveMet: false });
  });

  it('accepting does not move the resolve time', () => {
    const open = { ...row, status: 'open', acceptedAt: null, acceptMet: null };
    expect(handoffPatch(open, 'accept', at('2026-12-07T10:10:00Z'), id(1))).toEqual({
      status: 'accepted', acceptedAt: at('2026-12-07T10:10:00Z'), acceptedById: id(1), acceptMet: true,
    });
  });
});

describe('plan of a handover', () => {
  it('uses the task category, the tier and the customer SLA cap', async () => {
    const now = at('2026-12-07T10:00:00Z');
    const plan = await planHandoff(
      { priority: 'low', category: 'payment', resolutionDueAt: at('2026-12-07T10:20:00Z') },
      'finance',
      'finance_failed_momo_after_pickup',
      now,
    );
    expect(plan).toMatchObject({
      acceptMinutes: 5,
      resolveMinutes: 30,
      targetSource: 'task_default',
      customerTier: 'standard',
      calendar: 'staffed',
      bypassLadder: false,
      acceptDueAt: at('2026-12-07T10:05:00Z'),
      resolveDueAt: at('2026-12-07T10:20:00Z'),
      cappedByCustomerSla: true,
    });
  });
});

describe('ladder sweep', () => {
  const base = {
    id: id(1),
    caseId: id(2),
    department: 'finance',
    status: 'accepted',
    handedAt: at('2026-12-07T10:00:00Z'),
    acceptDueAt: at('2026-12-07T10:15:00Z'),
    resolveDueAt: at('2026-12-07T14:00:00Z'),
    acceptMinutes: 15,
    resolveMinutes: 240,
    assigneeId: id(5),
    acceptEscalationStep: 0,
    resolveEscalationStep: 0,
  };
  const settings: Record<string, string> = {
    'support.team.finance.leadIds': id(6),
    'sla.department.finance.headIds': id(7),
    'support.cxSupervisorIds': id(8),
    'sla.department.seniorManagementIds': id(9),
  };
  beforeEach(() => {
    (getSetting as jest.Mock).mockImplementation(async (k: string) => settings[k] ?? '');
    db.supportCaseHandoff.updateMany.mockResolvedValue({ count: 1 });
  });

  it('reminds the officer at 50%, the supervisor at 75%, head + CX Supervisor at the breach, senior management 30 min later', async () => {
    db.supportCaseHandoff.findMany.mockResolvedValue([base]);
    expect(await runDepartmentSweep(at('2026-12-07T12:01:00Z'))).toBe(1);
    expect(send.mock.calls[0][0]).toEqual([id(5)]);

    send.mockClear();
    db.supportCaseHandoff.findMany.mockResolvedValue([{ ...base, resolveEscalationStep: 1 }]);
    expect(await runDepartmentSweep(at('2026-12-07T14:31:00Z'))).toBe(3);
    expect(send.mock.calls.map(c => c[0])).toEqual([[id(6)], [id(7), id(8)], [id(9)]]);
    // The breach is written with the due time.
    const breachWrite = db.supportCaseHandoff.updateMany.mock.calls.find((c: any) => c[0].data.resolveEscalationStep === 3);
    expect(breachWrite[0].data.resolveBreachedAt).toEqual(base.resolveDueAt);
  });

  it('a lost claim sends nothing; a paused resolve clock is skipped; a bypassed row skips the reminders', async () => {
    db.supportCaseHandoff.findMany.mockResolvedValue([base]);
    db.supportCaseHandoff.updateMany.mockResolvedValue({ count: 0 });
    expect(await runDepartmentSweep(at('2026-12-07T13:30:00Z'))).toBe(0);
    expect(send).not.toHaveBeenCalled();

    db.supportCaseHandoff.updateMany.mockResolvedValue({ count: 1 });
    db.supportCaseHandoff.findMany.mockResolvedValue([{ ...base, pausedAt: at('2026-12-07T11:00:00Z') }]);
    expect(await runDepartmentSweep(at('2026-12-07T15:00:00Z'))).toBe(0);

    db.supportCaseHandoff.findMany.mockResolvedValue([{ ...base, bypassLadder: true }]);
    expect(await runDepartmentSweep(at('2026-12-07T13:30:00Z'))).toBe(0);
    expect(await runDepartmentSweep(at('2026-12-07T14:01:00Z'))).toBe(1);
  });
});
