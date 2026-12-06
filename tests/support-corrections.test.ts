// P2-SUP-10 (CD-93, CD-94): reopen count, fresh resolution window, earlier breach
// kept, supervisor review at the threshold; `awaiting` needs a waiting-on reason and
// only a customer wait pauses the resolution clock.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    supportCase: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    supportCaseEvent: { create: jest.fn() },
    staffAccess: { findMany: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn(), createNotificationForUser: jest.fn() },
}));
jest.mock('@app/modules/audit/audit.service', () => ({ audit: { record: jest.fn() } }));
jest.mock('@app/modules/settings/settings.service', () => ({ getSetting: jest.fn() }));
jest.mock('@app/modules/supportCases/supportCase.assign', () => ({ autoAssignSafe: jest.fn() }));
jest.mock('@app/modules/supportCases/supportCase.response', () => ({ acknowledgeOutOfHours: jest.fn() }));
jest.mock('@app/modules/supportCases/supportCase.slaConfig', () => ({
  loadHours: jest.fn().mockResolvedValue({ startMin: 0, endMin: 1440 }),
  dueFor: jest.fn().mockResolvedValue({ resolutionDueAt: new Date('2026-11-20T10:00:00Z') }),
  loadTargets: jest.fn(),
}));

import { unset } from '@app/utils/unset';
import prisma from '@app/shared/prisma';
import { notificationService } from '@app/modules/notifications/notification.service';
import { getSetting } from '@app/modules/settings/settings.service';
import { SETTINGS } from '@app/modules/settings/settings.constants';
import { supportCaseServices } from '@app/modules/supportCases/supportCase.service';
import { supportCaseValidations } from '@app/modules/supportCases/supportCase.validation';
import { clockChange } from '@app/modules/supportCases/supportCase.sla';

const db = prisma as any;
const notifyMany = notificationService.createNotificationForUsers as jest.Mock;
const id = (n: number) => String(n).padStart(24, '0');
const SUP = id(3);
const actor = { userId: id(7), role: 'sub_admin' };
const access: any = {
  userId: id(7),
  role: 'sub_admin',
  profiles: ['CSA'],
  permissions: new Set(['support.cases:do', 'support.cases:view']),
  zoneIds: null,
  isFounder: false,
  isFounderDeputy: false,
  legacy: false,
};
const settings: Record<string, unknown> = {
  'support.reopenReviewThreshold': 2,
  'support.cxSupervisorIds': SUP,
};

const kase = (over: Record<string, unknown> = {}) => ({
  id: id(50),
  caseNumber: 'SC-1',
  status: 'resolved',
  category: 'payment',
  priority: 'high',
  serious: false,
  reviewedAt: null,
  assigneeId: id(9),
  zoneId: null,
  requesterId: id(30),
  pausedAt: null,
  pausedMinutes: 0,
  resolutionDueAt: new Date('2026-11-18T10:00:00Z'),
  resolutionBreachedAt: null,
  pastResolutionBreaches: [],
  reopenCount: 0,
  reopenReviewAt: null,
  waitingOn: null,
  slaProfile: null,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  (getSetting as jest.Mock).mockImplementation(async (k: string) => settings[k]);
  db.supportCase.updateMany.mockResolvedValue({ count: 1 });
  db.supportCaseEvent.create.mockResolvedValue({ id: 'e' });
  db.staffAccess.findMany.mockResolvedValue([]);
});

const statusUpdate = () =>
  db.supportCase.updateMany.mock.calls.find((c: any) => c[0].where.status !== undefined)[0];

describe('reopen (CD-93)', () => {
  it('has the threshold setting, default 2', () => {
    expect((SETTINGS as any)['support.reopenReviewThreshold'].default).toBe(2);
  });

  it('keeps the case, counts the reopen, gives a fresh resolution deadline and keeps the earlier breach', async () => {
    const breached = new Date('2026-11-18T10:05:00Z');
    db.supportCase.findUnique.mockResolvedValue(kase({ resolutionBreachedAt: breached }));
    await supportCaseServices.changeStatus(id(50), 'investigating', 'customer came back', actor, access);
    const upd = statusUpdate();
    expect(upd.where).toEqual({ id: id(50), status: 'resolved' });
    expect(upd.data).toMatchObject({
      status: 'investigating',
      resolvedAt: null,
      resolutionBreachedAt: null,
      reopenCount: { increment: 1 },
      pastResolutionBreaches: { set: [breached] },
    });
    expect(upd.data.resolutionDueAt).toBeInstanceOf(Date);
    const reopened = db.supportCaseEvent.create.mock.calls.find((c: any) => c[0].data.kind === 'reopened');
    expect(reopened[0].data.data).toMatchObject({ reopenCount: 1 });
    // First reopen is under the threshold: no review flag, no alert.
    expect(db.supportCase.updateMany.mock.calls.some((c: any) => 'reopenReviewAt' in c[0].data)).toBe(false);
    expect(notifyMany.mock.calls.some((c: any) => c[1].type === 'support_reopen_review')).toBe(false);
  });

  it('the second reopen flags the case for supervisor review once and alerts the CX Supervisor', async () => {
    db.supportCase.findUnique.mockResolvedValue(kase({ reopenCount: 1 }));
    await supportCaseServices.changeStatus(id(50), 'investigating', undefined, actor, access);
    const flag = db.supportCase.updateMany.mock.calls.find((c: any) => 'reopenReviewAt' in c[0].data)[0];
    expect(flag.where).toEqual({ id: id(50), AND: [unset('reopenReviewAt')] });
    expect(db.supportCaseEvent.create.mock.calls.map((c: any) => c[0].data.kind)).toContain('reopen_review');
    const alert = notifyMany.mock.calls.find((c: any) => c[1].type === 'support_reopen_review');
    expect(alert[0]).toEqual([SUP]);
    expect(alert[1].data).toMatchObject({ reopenCount: 2 });

    // Already flagged (conditional update loses): no second alert.
    jest.clearAllMocks();
    db.supportCase.updateMany.mockImplementation(async (q: any) => ({ count: 'reopenReviewAt' in q.data ? 0 : 1 }));
    db.supportCaseEvent.create.mockResolvedValue({ id: 'e' });
    db.supportCase.findUnique.mockResolvedValue(kase({ reopenCount: 2 }));
    await supportCaseServices.changeStatus(id(50), 'investigating', undefined, actor, access);
    expect(notifyMany.mock.calls.some((c: any) => c[1].type === 'support_reopen_review')).toBe(false);
  });
});

describe('awaiting reason (CD-94)', () => {
  const body = (b: Record<string, unknown>) =>
    supportCaseValidations.statusZodSchema.safeParse({ params: { id: id(50) }, body: b });

  it('waitingOn is required with awaiting and refused with any other status', () => {
    expect(body({ status: 'awaiting' }).success).toBe(false);
    expect(body({ status: 'awaiting', waitingOn: 'landlord' }).success).toBe(false);
    expect(body({ status: 'awaiting', waitingOn: 'rider' }).success).toBe(true);
    expect(body({ status: 'investigating', waitingOn: 'customer' }).success).toBe(false);
    expect(body({ status: 'investigating' }).success).toBe(true);
  });

  it('the service refuses awaiting without a reason', async () => {
    db.supportCase.findUnique.mockResolvedValue(kase({ status: 'investigating' }));
    await expect(
      supportCaseServices.changeStatus(id(50), 'awaiting', undefined, actor, access),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
  });

  it('a customer wait pauses and is recorded; a rider or provider wait does not pause', async () => {
    db.supportCase.findUnique.mockResolvedValue(kase({ status: 'investigating' }));
    await supportCaseServices.changeStatus(id(50), 'awaiting', undefined, actor, access, 'customer');
    let upd = statusUpdate();
    expect(upd.data).toMatchObject({ status: 'awaiting', waitingOn: 'customer' });
    expect(upd.data.pausedAt).toBeInstanceOf(Date);
    let ev = db.supportCaseEvent.create.mock.calls.find((c: any) => c[0].data.kind === 'status')[0].data.data;
    expect(ev).toMatchObject({ waitingOn: 'customer', clockPaused: true, pauseReason: 'waiting_on_customer' });

    jest.clearAllMocks();
    db.supportCase.updateMany.mockResolvedValue({ count: 1 });
    db.supportCaseEvent.create.mockResolvedValue({ id: 'e' });
    db.supportCase.findUnique.mockResolvedValue(kase({ status: 'investigating' }));
    await supportCaseServices.changeStatus(id(50), 'awaiting', undefined, actor, access, 'provider');
    upd = statusUpdate();
    expect(upd.data).toMatchObject({ status: 'awaiting', waitingOn: 'provider' });
    expect(upd.data.pausedAt).toBeUndefined();
    ev = db.supportCaseEvent.create.mock.calls.find((c: any) => c[0].data.kind === 'status')[0].data.data;
    expect(ev).toMatchObject({ waitingOn: 'provider', clockPaused: false, pauseReason: null });
  });

  it('clock rule: only a customer (or legacy unset) wait pauses', () => {
    const base = { category: 'payment', pausedAt: null, pausedMinutes: 0, resolutionDueAt: null };
    const now = new Date('2026-11-19T10:00:00Z');
    const H = { startMin: 0, endMin: 1440 } as never;
    expect(clockChange(base, 'investigating', 'awaiting', now, H, 'customer')).toEqual({ pausedAt: now });
    expect(clockChange(base, 'investigating', 'awaiting', now, H, null)).toEqual({ pausedAt: now });
    expect(clockChange(base, 'investigating', 'awaiting', now, H, 'rider')).toEqual({});
    expect(clockChange({ ...base, waitingOn: 'provider' }, 'awaiting_internal', 'awaiting', now, H)).toEqual({});
  });
});
