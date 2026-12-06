// P2-SUP-7 (CD-87, CD-81): Emergency & Safety queue. Queue filter, responder alert
// and its CXS/OPM fallback, close blocked without review, evidence not deletable.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    supportCase: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    supportCaseEvent: { create: jest.fn() },
    supportCaseTask: { findMany: jest.fn() },
    emergencySupport: { findMany: jest.fn(), update: jest.fn() },
    staffAccess: { findMany: jest.fn() },
    user: { findMany: jest.fn() },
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
  loadHours: jest.fn().mockResolvedValue({ startMin: 480, endMin: 1200 }),
  dueFor: jest.fn().mockResolvedValue({}),
}));

import { unset } from '@app/utils/unset';
import prisma from '@app/shared/prisma';
import { notificationService } from '@app/modules/notifications/notification.service';
import { getSetting } from '@app/modules/settings/settings.service';
import { OPEN_STATUSES } from '@app/modules/supportCases/supportCase.constants';
import { SETTINGS } from '@app/modules/settings/settings.constants';
import { supportCaseServices } from '@app/modules/supportCases/supportCase.service';
import {
  alertResponders,
  assertEvidenceKept,
  emergencyNoticeText,
  openFromEmergency,
  supportSafetyServices,
} from '@app/modules/supportCases/supportCase.safety';

const db = prisma as any;
const notifyMany = notificationService.createNotificationForUsers as jest.Mock;
const id = (n: number) => String(n).padStart(24, '0');
const R1 = id(1);
const R2 = id(2);
const AGENT = id(9);

const settings: Record<string, unknown> = {
  'support.emergencyResponderIds': '',
  'support.emergencyOnCallEnabled': false,
};

const access = (profiles: string[], perms: string[] = ['support.cases:do', 'support.cases:view']): any => ({
  userId: id(7),
  role: 'sub_admin',
  profiles,
  permissions: new Set(perms),
  zoneIds: null,
  isFounder: false,
  isFounderDeputy: false,
  legacy: false,
});
const actor = { userId: id(7), role: 'sub_admin' };

const safetyCase = (over: Record<string, unknown> = {}) => ({
  id: id(50),
  caseNumber: 'SC-1',
  status: 'investigating',
  category: 'safety',
  priority: 'urgent',
  serious: true,
  reviewedAt: null,
  assigneeId: AGENT,
  zoneId: null,
  requesterId: id(30),
  pausedAt: null,
  pausedMinutes: 0,
  resolutionDueAt: null,
  slaProfile: null,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  (getSetting as jest.Mock).mockImplementation(async (k: string) => settings[k]);
  settings['support.emergencyResponderIds'] = '';
  settings['support.emergencyOnCallEnabled'] = false;
  db.supportCase.updateMany.mockResolvedValue({ count: 1 });
  db.supportCaseEvent.create.mockResolvedValue({ id: 'e' });
  db.staffAccess.findMany.mockResolvedValue([]);
  db.user.findMany.mockResolvedValue([]);
});

const FOUNDER = id(4);
const founderAccess = (): any => ({
  ...access(['FND'], ['support.safety:view', 'ledger.view:view']),
  userId: FOUNDER,
  isFounder: true,
});
/** staffAccess.findMany answers: FND lookup gets the Founder row, everything else `rest`. */
const staffWithFounder = (rest: unknown[] = []) =>
  db.staffAccess.findMany.mockImplementation(async (q: any) =>
    q?.where?.profiles?.has === 'FND' ? [{ userId: FOUNDER }] : rest,
  );

describe('Emergency & Safety queue', () => {
  it('lists only safety cases, open by default, serious first, with links and guide', async () => {
    const row = safetyCase({ emergencyId: id(70), createdAt: new Date() });
    db.supportCase.count.mockResolvedValue(1);
    db.supportCase.findMany.mockResolvedValue([row]);
    db.emergencySupport.findMany.mockResolvedValue([{ id: id(70), status: 'pending', locationAddress: 'Adenta' }]);
    db.supportCaseTask.findMany.mockResolvedValue([{ caseId: row.id, team: 'fraud_risk', taskType: 'fraud_urgent', status: 'open' }]);

    const r = await supportSafetyServices.queue({ serious: true }, access(['CSA']));

    const args = db.supportCase.findMany.mock.calls[0][0];
    expect(args.where).toMatchObject({ category: 'safety', serious: true, status: { in: OPEN_STATUSES } });
    expect(args.orderBy[0]).toEqual({ serious: 'desc' });
    expect(r.data[0]).toMatchObject({ reviewRequired: true, emergency: { id: id(70) } });
    expect(r.data[0].tasks).toHaveLength(1);
    expect(r.guide.escalationSteps.length).toBeGreaterThan(0);
    expect(r.guide.onCallEnabled).toBe(false);
  });

  it('can list the awaiting-review cases and the closed ones', async () => {
    db.supportCase.count.mockResolvedValue(0);
    db.supportCase.findMany.mockResolvedValue([]);
    await supportSafetyServices.queue({ awaitingReview: true, state: 'closed' }, access(['CSA']));
    expect(db.supportCase.findMany.mock.calls[0][0].where).toMatchObject({
      serious: true,
      AND: [unset('reviewedAt')],
      status: { in: ['resolved', 'closed'] },
    });
  });
});

describe('responder alert', () => {
  it('alerts the configured responders and the case owner once', async () => {
    settings['support.emergencyResponderIds'] = `${R1}, ${R2}`;
    const n = await alertResponders({ id: id(50), caseNumber: 'SC-1', assigneeId: AGENT });
    expect(n).toBe(3);
    expect(notifyMany.mock.calls[0][0].sort()).toEqual([R1, R2, AGENT].sort());
    expect(notifyMany.mock.calls[0][1].message).not.toMatch(/24\/7/);
    // Only the Founder lookup (none found); responders come from the setting.
    expect(db.staffAccess.findMany.mock.calls.every((c: any) => c[0].where.profiles.has === 'FND')).toBe(true);
    expect(db.supportCaseEvent.create.mock.calls[0][0].data).toMatchObject({
      kind: 'safety_alert',
      data: { recipients: 3, fallback: false },
    });
  });

  it('falls back to CXS and OPM staff when no responder is set', async () => {
    db.staffAccess.findMany.mockResolvedValue([{ userId: R1 }, { userId: R2 }]);
    const n = await alertResponders({ id: id(50), caseNumber: 'SC-1' });
    expect(n).toBe(2);
    expect(db.staffAccess.findMany.mock.calls.map((c: any) => c[0].where)).toContainEqual({
      profiles: { hasSome: ['CXS', 'OPM'] },
    });
    expect(db.supportCaseEvent.create.mock.calls[0][0].data.data).toMatchObject({ fallback: true });
  });

  it('never alerts twice for the same case', async () => {
    db.supportCase.updateMany.mockResolvedValue({ count: 0 });
    expect(await alertResponders({ id: id(50), caseNumber: 'SC-1' })).toBe(0);
    expect(notifyMany).not.toHaveBeenCalled();
  });

  it('an emergency report opens an urgent serious case, links it and alerts', async () => {
    settings['support.emergencyResponderIds'] = R1;
    db.supportCase.findFirst.mockResolvedValue(null);
    db.supportCase.create.mockImplementation(async ({ data }: any) => ({ id: id(55), ...data }));
    const c = await openFromEmergency({ id: id(70), userId: id(30) }, { role: 'user', zoneId: null });
    expect(db.supportCase.create.mock.calls[0][0].data).toMatchObject({
      category: 'safety',
      priority: 'urgent',
      serious: true,
      emergencyId: id(70),
    });
    expect(db.emergencySupport.update).toHaveBeenCalledWith({ where: { id: id(70) }, data: { caseId: c.id } });
    expect(notifyMany).toHaveBeenCalledTimes(1);
  });

  it('shows no 24/7 wording unless the on-call rota is on (on by default, CD-89)', async () => {
    expect(emergencyNoticeText(false)).not.toMatch(/24\/7|24 hours/i);
    expect(emergencyNoticeText(true)).toMatch(/24\/7/);
    expect((SETTINGS as any)['support.emergencyOnCallEnabled'].default).toBe(true);
    expect((await supportSafetyServices.notice()).onCallEnabled).toBe(false);
    settings['support.emergencyOnCallEnabled'] = true;
    expect((await supportSafetyServices.notice()).onCallEnabled).toBe(true);
  });
});

describe('serious case closure needs a review', () => {
  it('refuses resolve and close for a normal agent (403) and moves nothing', async () => {
    db.supportCase.findUnique.mockResolvedValue(safetyCase());
    await expect(
      supportCaseServices.changeStatus(id(50), 'resolved', 'done', actor, access(['CSA'])),
    ).rejects.toMatchObject({ statusCode: 403, code: 'SAFETY_REVIEW_REQUIRED' });

    db.supportCase.findUnique.mockResolvedValue(safetyCase({ status: 'resolved' }));
    await expect(
      supportCaseServices.changeStatus(id(50), 'closed', 'done', actor, access(['CSA'])),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
  });

  it('a normal agent cannot review or lower the severity (403)', async () => {
    db.supportCase.findUnique.mockResolvedValue(safetyCase());
    await expect(supportSafetyServices.review(id(50), 'looked fine', actor, access(['CSA']))).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(
      supportSafetyServices.setSerious(id(50), false, 'not serious', actor, access(['CSA'])),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
    expect(db.supportCase.update).not.toHaveBeenCalled();
  });

  it('after a CXS or OPM review the case can be resolved', async () => {
    db.supportCase.findUnique.mockResolvedValue(safetyCase());
    await supportSafetyServices.review(id(50), 'handled correctly', actor, access(['OPM'], ['support.cases:view']));
    const claim = db.supportCase.updateMany.mock.calls[0][0];
    expect(claim.where).toEqual({ id: id(50), AND: [unset('reviewedAt')] });
    expect(claim.data).toMatchObject({ reviewedById: id(7) });
    expect(db.supportCaseEvent.create.mock.calls[0][0].data.kind).toBe('safety_review');

    db.supportCase.updateMany.mockClear();
    db.supportCase.findUnique.mockResolvedValue(safetyCase({ reviewedAt: new Date() }));
    await supportCaseServices.changeStatus(id(50), 'resolved', 'done', actor, access(['CSA']));
    expect(db.supportCase.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'resolved' });
  });

  it('a non-serious or non-safety case is not blocked', async () => {
    db.supportCase.findUnique.mockResolvedValue(safetyCase({ serious: false }));
    await supportCaseServices.changeStatus(id(50), 'resolved', 'ok', actor, access(['CSA']));
    db.supportCase.findUnique.mockResolvedValue(safetyCase({ category: 'payment', serious: true }));
    await supportCaseServices.changeStatus(id(50), 'resolved', 'ok', actor, access(['CSA']));
    expect(db.supportCase.updateMany).toHaveBeenCalledTimes(2);
  });
});

describe('P2-SUP-10 (CD-91): Founder reads and is alerted, never reviews', () => {
  it('the Founder gets an immediate critical alert for a serious safety case', async () => {
    settings['support.emergencyResponderIds'] = R1;
    staffWithFounder();
    await alertResponders({ id: id(50), caseNumber: 'SC-1', serious: true });
    const founderCall = notifyMany.mock.calls.find((c: any) => c[1].type === 'support_safety_critical');
    expect(founderCall?.[0]).toEqual([FOUNDER]);
    expect(db.supportCaseEvent.create.mock.calls[0][0].data.data).toMatchObject({ founders: 1 });
    // The responders' alert is separate and does not include the Founder.
    const responderCall = notifyMany.mock.calls.find((c: any) => c[1].type === 'support_safety_alert');
    expect(responderCall?.[0]).toEqual([R1]);
  });

  it('a case raised to serious alerts the Founder; a non-serious alert does not', async () => {
    staffWithFounder();
    await alertResponders({ id: id(50), caseNumber: 'SC-1', serious: false });
    expect(notifyMany.mock.calls.some((c: any) => c[1].type === 'support_safety_critical')).toBe(false);

    notifyMany.mockClear();
    db.supportCase.findUnique.mockResolvedValue(safetyCase({ serious: false }));
    await supportSafetyServices.setSerious(id(50), true, 'threat reported', actor, access(['CSA']));
    expect(notifyMany.mock.calls.find((c: any) => c[1].type === 'support_safety_critical')?.[0]).toEqual([FOUNDER]);
  });

  it('the Founder cannot review or lower a serious case', async () => {
    db.supportCase.findUnique.mockResolvedValue(safetyCase());
    await expect(supportSafetyServices.review(id(50), 'ok', actor, founderAccess())).rejects.toMatchObject({
      statusCode: 403,
      code: 'SAFETY_REVIEWER_ONLY',
    });
    await expect(
      supportSafetyServices.setSerious(id(50), false, 'not serious', actor, founderAccess()),
    ).rejects.toMatchObject({ statusCode: 403 });
    // Legacy super_admin (all permissions, FND profile) cannot review either.
    const legacy = { ...founderAccess(), role: 'super_admin', permissions: new Set(['support.cases:do', 'support.cases:view']) };
    await expect(supportSafetyServices.review(id(50), 'ok', actor, legacy)).rejects.toMatchObject({ statusCode: 403 });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
    expect(db.supportCase.update).not.toHaveBeenCalled();
  });

  it('the Founder reads all serious safety cases (queue forced to serious) and opens one', async () => {
    db.supportCase.count.mockResolvedValue(0);
    db.supportCase.findMany.mockResolvedValue([]);
    await supportSafetyServices.queue({ serious: false, state: 'all' }, founderAccess());
    const where = db.supportCase.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ category: 'safety', serious: true });

    db.supportCase.findUnique.mockResolvedValue({ ...safetyCase(), linkedCaseIds: [] });
    (db as any).supportCaseEvent.findMany = jest.fn().mockResolvedValue([]);
    const got = await supportCaseServices.getCase(id(50), founderAccess());
    expect(got.id).toBe(id(50));
    // Reading does not clear the agents' unread mark.
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
  });

  it('the Founder cannot open a non-serious or non-safety case', async () => {
    (db as any).supportCaseEvent.findMany = jest.fn().mockResolvedValue([]);
    db.supportCase.findUnique.mockResolvedValue({ ...safetyCase({ category: 'payment' }), linkedCaseIds: [] });
    await expect(supportCaseServices.getCase(id(50), founderAccess())).rejects.toMatchObject({
      statusCode: 403,
      code: 'SAFETY_READ_ONLY',
    });
    db.supportCase.findUnique.mockResolvedValue({ ...safetyCase({ serious: false }), linkedCaseIds: [] });
    await expect(supportCaseServices.getCase(id(50), founderAccess())).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('evidence is kept', () => {
  it('refuses a delete scoped to a safety case, its chat, booking or emergency report', async () => {
    db.supportCase.findFirst.mockResolvedValue({ id: id(50) });
    await expect(assertEvidenceKept({ chatId: id(40) })).rejects.toMatchObject({
      statusCode: 403,
      code: 'SAFETY_EVIDENCE_LOCKED',
    });
    const where = db.supportCase.findFirst.mock.calls[0][0].where;
    expect(where.category).toBe('safety');
    expect(where.OR).toEqual([{ chatId: id(40) }]);
    await expect(assertEvidenceKept({ emergencyId: id(70), bookingId: id(41) })).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('allows a delete outside any safety case', async () => {
    db.supportCase.findFirst.mockResolvedValue(null);
    await expect(assertEvidenceKept({ chatId: id(40) })).resolves.toBeUndefined();
    db.supportCase.findFirst.mockClear();
    await expect(assertEvidenceKept({})).resolves.toBeUndefined();
    expect(db.supportCase.findFirst).not.toHaveBeenCalled();
  });
});
