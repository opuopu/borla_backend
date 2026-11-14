// P2-RSK-1: score and band, merge into an open alert, decider is not the
// investigator, and a hook failure never reaches its caller.

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    riskAlert: { findUnique: jest.fn(), updateMany: jest.fn(), create: jest.fn(), findUniqueOrThrow: jest.fn() },
    riskAlertEvent: { create: jest.fn() },
    staffAccess: { findMany: jest.fn().mockResolvedValue([]) },
    user: { findUnique: jest.fn() },
    auditLog: { create: jest.fn() },
  },
}));
jest.mock('@app/modules/settings/settings.service', () => ({ getSetting: jest.fn() }));
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn() },
}));

import prisma from '@app/shared/prisma';
import { accessServices } from '@app/modules/access/access.service';
import { getSetting } from '@app/modules/settings/settings.service';
import { riskHooks } from '@app/modules/risk/risk.hooks';
import { bandOf, mergeSignal, scoreOf } from '@app/modules/risk/risk.rules';
import { raiseSignal, riskServices } from '@app/modules/risk/risk.service';

const db = prisma as unknown as {
  riskAlert: Record<'findUnique' | 'updateMany' | 'create' | 'findUniqueOrThrow', jest.Mock>;
  riskAlertEvent: { create: jest.Mock };
  user: { findUnique: jest.Mock };
};

const ev = (id: string) => ({ type: 'job', id });

describe('score and band', () => {
  it('uses the CD-66 bands', () => {
    expect([0, 30, 31, 60, 61, 80, 81, 100].map(bandOf)).toEqual([
      'low', 'low', 'medium', 'medium', 'high', 'high', 'critical', 'critical',
    ]);
  });

  it('sums weights, counts a repeated code up to 3 times and caps at 100', () => {
    expect(scoreOf({ A: { weight: 30, count: 1 }, B: { weight: 20, count: 1 } })).toBe(50);
    expect(scoreOf({ A: { weight: 30, count: 9 } })).toBe(90);
    expect(scoreOf({ A: { weight: 60, count: 2 }, B: { weight: 50, count: 1 } })).toBe(100);
  });
});

describe('mergeSignal', () => {
  it('adds evidence and raises the score for a new event', () => {
    const first = mergeSignal(null, { code: 'A', weight: 30, evidence: [ev('1')] });
    expect(first.score).toBe(30);
    const second = mergeSignal(first, { code: 'A', weight: 30, evidence: [ev('2')] });
    expect(second.score).toBe(60);
    expect(second.evidence).toHaveLength(2);
    const other = mergeSignal(second, { code: 'B', weight: 25, evidence: [ev('3')] });
    expect(other.score).toBe(85);
    expect(other.band).toBe('critical');
    expect(other.reasonCodes).toEqual(['A', 'B']);
  });

  it('ignores evidence already on the alert (same event raised twice)', () => {
    const first = mergeSignal(null, { code: 'A', weight: 30, evidence: [ev('1')] });
    const again = mergeSignal(first, { code: 'A', weight: 30, evidence: [ev('1')] });
    expect(again.added).toBe(0);
    expect(again.score).toBe(30);
  });
});

describe('raiseSignal', () => {
  const signal = {
    kind: 'cancellation_pattern' as const,
    subjectType: 'customer' as const,
    subjectId: '64b7f0c2a1b2c3d4e5f60009',
    code: 'LATE_CANCEL_PATTERN',
    weight: 30,
    evidence: [ev('b2')],
  };

  it('merges into the open alert of the same subject and queue', async () => {
    db.riskAlert.findUnique.mockResolvedValue({
      id: 'a1', kind: signal.kind, band: 'medium', score: 30, version: 4,
      features: { signals: { LATE_CANCEL_PATTERN: { weight: 30, count: 1 } } },
      evidence: [{ type: 'job', id: 'b1', at: 'x' }],
    });
    db.riskAlert.updateMany.mockResolvedValue({ count: 1 });
    db.riskAlert.findUniqueOrThrow.mockResolvedValue({ id: 'a1', score: 60 });
    await raiseSignal(signal);
    expect(db.riskAlert.create).not.toHaveBeenCalled();
    const call = db.riskAlert.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'a1', version: 4 });
    expect(call.data.score).toBe(60);
    expect(call.data.evidence).toHaveLength(2);
  });

  it('opens one alert when none is open', async () => {
    db.riskAlert.findUnique.mockResolvedValue(null);
    db.riskAlert.create.mockResolvedValue({ id: 'new', kind: signal.kind, band: 'low', score: 30 });
    await raiseSignal(signal);
    const data = db.riskAlert.create.mock.calls[0][0].data;
    expect(data.openKey).toBe(`cancellation_pattern:customer:${signal.subjectId}`);
    expect(data.ruleVersion).toBe('v1');
    expect(data.score).toBe(30);
  });
});

describe('decision', () => {
  const INVESTIGATOR = '64b7f0c2a1b2c3d4e5f60001';
  const DECIDER = '64b7f0c2a1b2c3d4e5f60002';
  const access = (id: string) =>
    accessServices.buildAccess(
      { id, role: 'sub_admin' },
      { profiles: ['FRA'], zoneIds: [], allZones: true, isFounderDeputy: false },
    );
  const alert = { id: 'a1', zoneId: null, status: 'investigating', assigneeId: INVESTIGATOR };

  it('refuses the investigator as decider', async () => {
    db.riskAlert.findUnique.mockResolvedValue(alert);
    await expect(
      riskServices.decide('a1', { outcome: 'warning', note: 'checked' }, { userId: INVESTIGATOR, role: 'sub_admin' }, access(INVESTIGATOR)),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(db.riskAlert.updateMany).not.toHaveBeenCalled();
  });

  it('lets a different person decide', async () => {
    db.riskAlert.findUnique.mockResolvedValue(alert);
    db.riskAlert.updateMany.mockResolvedValue({ count: 1 });
    await riskServices.decide('a1', { outcome: 'no_action', note: 'checked' }, { userId: DECIDER, role: 'sub_admin' }, access(DECIDER));
    expect(db.riskAlert.updateMany.mock.calls[0][0].data).toMatchObject({
      status: 'decided',
      decision: 'no_action',
      decidedById: DECIDER,
    });
  });
});

describe('hooks never break the caller', () => {
  it('swallows a settings or database failure', async () => {
    (getSetting as jest.Mock).mockRejectedValue(new Error('db down'));
    db.user.findUnique.mockRejectedValue(new Error('db down'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(
      riskHooks.onLateCancelPattern({ customerId: 'c', bookingId: 'b', count: 3, windowDays: 30 }),
    ).resolves.toBeNull();
    await expect(
      riskHooks.onDisposalFlagged({ riderId: 'r', tripId: 't', bookingIds: ['b'], failed: ['SHORT_DWELL'] }),
    ).resolves.toBeNull();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
