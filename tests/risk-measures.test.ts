// P2-RSK-2: restriction expiry unless a different manager confirms, freeze
// maker != checker, appeal decider != original decider, executors idempotent.
// Prisma is a set of jest mocks.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    riskMeasure: { findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
    riskAppeal: { findFirst: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
    riskAlert: { findUnique: jest.fn() },
    riskAlertEvent: { create: jest.fn() },
    approvalRequest: { count: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    user: { findFirst: jest.fn(), update: jest.fn() },
    staffAccess: { findMany: jest.fn() },
    auditLog: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/settings/settings.service', () => ({
  getSetting: jest.fn(async (key: string) =>
    ({
      'risk.restrictionHours': 72,
      'risk.appealWindowDays': 7,
      'risk.appealDecisionWorkingDays': 5,
      'support.email': 'support@borlaborla.com',
      'support.phone': '',
    })[key],
  ),
}));
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUser: jest.fn(), createNotificationForUsers: jest.fn() },
}));
jest.mock('@app/modules/approvals/approval.service', () => {
  const actual = jest.requireActual('@app/modules/approvals/approval.service');
  return { ...actual, approvalServices: { ...actual.approvalServices, createRequest: jest.fn() } };
});

import { unset } from '@app/utils/unset';
import prisma from '@app/shared/prisma';
import { assertCanApprove, approvalServices } from '@app/modules/approvals/approval.service';
import { notificationService } from '@app/modules/notifications/notification.service';
import {
  executeAppealDecision,
  executeFreeze,
  executeRestrictionReview,
  riskMeasureServices,
  runMeasureSweep,
} from '@app/modules/risk/risk.measures.service';
import { addWorkingDays, riskStatusOf } from '@app/modules/risk/risk.measures.rules';
import type { Access } from '@app/modules/access/access.service';

const db = prisma as any;
const oid = (n: number) => `64b7f0c2a1b2c3d4e5f607${String(n).padStart(2, '0')}`;
const SUBJECT = oid(1);
const FRA = oid(10);
const OPM = oid(11);
const FND = oid(12);
const MEASURE = oid(20);
const APPEAL = oid(30);
const REQ = oid(40);

const access = (userId: string, perms: string[], over: Partial<Access> = {}): Access => ({
  userId,
  role: 'admin',
  profiles: [],
  permissions: new Set(perms),
  zoneIds: null,
  isFounder: false,
  isFounderDeputy: false,
  legacy: false,
  ...over,
});
const fra = access(FRA, ['risk.restriction:do', 'risk.freeze:prepare']);

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.riskMeasure.findMany.mockResolvedValue([]);
  db.riskAppeal.findMany.mockResolvedValue([]);
  db.riskAppeal.updateMany.mockResolvedValue({ count: 1 });
  db.riskMeasure.updateMany.mockResolvedValue({ count: 1 });
  db.approvalRequest.updateMany.mockResolvedValue({ count: 0 });
});

describe('pure helpers', () => {
  it('skips weekends when adding working days', () => {
    // Friday 2026-11-13 + 5 working days = Friday 2026-11-20
    expect(addWorkingDays(new Date('2026-11-13T10:00:00Z'), 5).toISOString()).toBe('2026-11-20T10:00:00.000Z');
    // Saturday 2026-11-14 + 1 = Monday
    expect(addWorkingDays(new Date('2026-11-14T10:00:00Z'), 1).getUTCDay()).toBe(1);
  });

  it('derives the cached status: freeze wins over restriction', () => {
    expect(riskStatusOf([])).toBe('none');
    expect(riskStatusOf([{ kind: 'restriction' }])).toBe('restricted');
    expect(riskStatusOf([{ kind: 'restriction' }, { kind: 'freeze' }])).toBe('frozen');
  });
});

describe('placing a restriction', () => {
  beforeEach(() => {
    db.user.findFirst.mockResolvedValue({ id: SUBJECT, role: 'rider', zoneId: null, riskStatus: null });
    db.riskMeasure.findFirst.mockResolvedValue(null);
    db.riskMeasure.create.mockImplementation(async ({ data }: any) => ({ id: MEASURE, createdAt: new Date(), ...data }));
  });

  it('expires in 72 hours, syncs the cached status and takes a rider offline', async () => {
    const before = Date.now();
    const m = await riskMeasureServices.placeRestriction(
      { subjectId: SUBJECT, reasonCode: 'SUSPECTED_DUMPING', evidence: [{ type: 'job', id: 'j1' }] },
      { userId: FRA, role: 'admin' },
      fra,
    );
    expect(m.expiresAt!.getTime() - before).toBeGreaterThanOrEqual(72 * 3_600_000 - 1000);
    expect(m.expiresAt!.getTime() - before).toBeLessThan(72 * 3_600_000 + 5000);
    expect(db.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: { riskStatus: 'none' } }));
    expect(db.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ riderAvailability: 'offline' }) }),
    );
    expect(db.auditLog.create).toHaveBeenCalled();
    expect(notificationService.createNotificationForUser).toHaveBeenCalledWith(
      expect.objectContaining({ userId: SUBJECT, type: 'risk_measure' }),
    );
  });

  it('refuses a second active measure', async () => {
    db.riskMeasure.findFirst.mockResolvedValue({ id: 'x', kind: 'restriction' });
    await expect(
      riskMeasureServices.placeRestriction(
        { subjectId: SUBJECT, reasonCode: 'OTHER', evidence: [{ type: 'job', id: 'j1' }] },
        { userId: FRA, role: 'admin' },
        fra,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('refuses an alert whose decision did not ask for a restriction', async () => {
    db.riskAlert.findUnique.mockResolvedValue({ id: oid(50), subjectId: SUBJECT, decision: 'warning', status: 'decided' });
    await expect(
      riskMeasureServices.placeRestriction(
        { subjectId: SUBJECT, reasonCode: 'OTHER', evidence: [{ type: 'job', id: 'j1' }], alertId: oid(50) },
        { userId: FRA, role: 'admin' },
        fra,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('restriction expiry and confirmation', () => {
  const due = { id: MEASURE, subjectId: SUBJECT, alertId: null, kind: 'restriction' };

  it('the sweep lifts an unconfirmed restriction after its 72 hours', async () => {
    db.riskMeasure.findMany.mockResolvedValueOnce([due]).mockResolvedValue([]);
    const now = new Date();
    const r = await runMeasureSweep(now);
    expect(r.expired).toBe(1);
    const call = db.riskMeasure.updateMany.mock.calls[0][0];
    // The same conditional update that ends it re-checks "unconfirmed".
    expect(call.where).toMatchObject({ id: MEASURE, status: 'active', AND: [unset('confirmedAt')], expiresAt: { lte: now } });
    expect(call.data).toMatchObject({ status: 'expired', liftReason: 'not_confirmed_in_time' });
    expect(db.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: { riskStatus: 'none' } }));
    // Its pending confirmation request is cancelled.
    expect(db.approvalRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELLED' }) }),
    );
  });

  it('the sweep does nothing when the restriction was confirmed first (conditional update loses)', async () => {
    db.riskMeasure.findMany.mockResolvedValueOnce([due]).mockResolvedValue([]);
    db.riskMeasure.updateMany.mockResolvedValue({ count: 0 });
    const r = await runMeasureSweep(new Date());
    expect(r.expired).toBe(0);
    expect(db.user.update).not.toHaveBeenCalled();
    expect(notificationService.createNotificationForUser).not.toHaveBeenCalled();
  });

  it('the sweep flags an overdue appeal once', async () => {
    db.riskAppeal.findMany.mockResolvedValue([{ id: APPEAL, measureId: MEASURE, dueAt: new Date(0) }]);
    db.staffAccess.findMany.mockResolvedValue([]);
    const r = await runMeasureSweep(new Date());
    expect(r.flagged).toBe(1);
    expect(db.riskAppeal.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ AND: [unset('overdueAt')] }) }),
    );
  });

  it('confirming through the approval keeps the restriction without an expiry', async () => {
    db.riskMeasure.findUnique.mockResolvedValue({ id: MEASURE, subjectId: SUBJECT, kind: 'restriction', status: 'active', placedById: FRA, confirmApprovalId: null, alertId: null });
    const out: any = await executeRestrictionReview({
      request: { id: REQ, type: 'risk.restriction_review', payload: { measureId: MEASURE }, makerId: FRA } as any,
      actor: { userId: OPM, role: 'admin' },
    });
    expect(out).toMatchObject({ confirmed: true });
    expect(db.riskMeasure.updateMany.mock.calls[0][0].data).toMatchObject({ confirmedById: OPM, expiresAt: null });
  });

  it('is idempotent on the request id and a different manager is required', async () => {
    db.riskMeasure.findUnique.mockResolvedValue({ id: MEASURE, subjectId: SUBJECT, kind: 'restriction', status: 'active', placedById: FRA, confirmApprovalId: REQ });
    await expect(
      executeRestrictionReview({ request: { id: REQ, payload: { measureId: MEASURE } } as any, actor: { userId: OPM, role: 'admin' } }),
    ).resolves.toMatchObject({ already: true });
    expect(db.riskMeasure.updateMany).not.toHaveBeenCalled();

    db.riskMeasure.findUnique.mockResolvedValue({ id: MEASURE, subjectId: SUBJECT, kind: 'restriction', status: 'active', placedById: FRA, confirmApprovalId: null });
    await expect(
      executeRestrictionReview({ request: { id: oid(41), payload: { measureId: MEASURE } } as any, actor: { userId: FRA, role: 'admin' } }),
    ).rejects.toThrow(/cannot confirm/);
  });

  it('skips a confirmation that arrives after the restriction expired', async () => {
    db.riskMeasure.findUnique.mockResolvedValue({ id: MEASURE, subjectId: SUBJECT, kind: 'restriction', status: 'expired', placedById: FRA, confirmApprovalId: null });
    await expect(
      executeRestrictionReview({ request: { id: REQ, payload: { measureId: MEASURE } } as any, actor: { userId: OPM, role: 'admin' } }),
    ).resolves.toMatchObject({ skipped: 'expired' });
  });

  it('confirm prepares risk.restriction_review (checker is a different manager)', async () => {
    db.riskMeasure.findUnique.mockResolvedValue({ id: MEASURE, subjectId: SUBJECT, kind: 'restriction', status: 'active', confirmedAt: null, expiresAt: new Date(Date.now() + 1e6), zoneId: null, alertId: null });
    db.approvalRequest.findFirst.mockResolvedValue(null);
    db.approvalRequest.count.mockResolvedValue(0);
    (approvalServices.createRequest as jest.Mock).mockResolvedValue({ request: { id: REQ }, created: true });
    await riskMeasureServices.requestConfirmation(MEASURE, 'please review', { userId: FRA, role: 'admin' }, fra);
    expect(approvalServices.createRequest).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'risk.restriction_review', entityId: MEASURE }),
      expect.anything(),
      fra,
    );
  });
});

describe('maker-checker and appeal decider rules (CD-59)', () => {
  const freezeReq = { type: 'risk.freeze', makerId: FRA, amountPesewas: null, payload: {} };
  const approverPerms = ['risk.freeze:approve'];

  it('the maker cannot approve their own freeze; a different approver can', () => {
    expect(() => assertCanApprove(freezeReq, access(FRA, approverPerms), 50000)).toThrow(/own request/);
    expect(() => assertCanApprove(freezeReq, access(OPM, approverPerms), 50000)).not.toThrow();
    expect(() => assertCanApprove(freezeReq, access(oid(13), []), 50000)).toThrow(/cannot approve/);
  });

  it('the original decider cannot decide the appeal; an independent manager can', () => {
    const appealReq = { type: 'risk.appeal', makerId: oid(14), amountPesewas: null, payload: { originalDeciderId: OPM } };
    const perms = ['risk.appeal:approve'];
    expect(() => assertCanApprove(appealReq, access(OPM, perms), 50000)).toThrow(/original decider/);
    expect(() => assertCanApprove(appealReq, access(FND, perms, { isFounder: true }), 50000)).not.toThrow();
  });

  it('the appeal decision request names the original decider (freeze approver, else confirmer, else placer)', async () => {
    db.riskAppeal.findUnique.mockResolvedValue({ id: APPEAL, measureId: MEASURE, status: 'open' });
    db.riskMeasure.findUnique.mockResolvedValue({ id: MEASURE, zoneId: null, alertId: null, freezeDeciderId: null, confirmedById: OPM, placedById: FRA });
    db.approvalRequest.findFirst.mockResolvedValue(null);
    db.approvalRequest.count.mockResolvedValue(0);
    (approvalServices.createRequest as jest.Mock).mockResolvedValue({ request: { id: REQ } });
    await riskMeasureServices.requestAppealDecision(
      APPEAL,
      { outcome: 'overturned', note: 'evidence was wrong' },
      { userId: oid(15), role: 'admin' },
      access(oid(15), ['risk.appeal:prepare']),
    );
    expect((approvalServices.createRequest as jest.Mock).mock.calls[0][0]).toMatchObject({
      type: 'risk.appeal',
      payload: { originalDeciderId: OPM, outcome: 'overturned' },
    });
  });
});

describe('executors', () => {
  it('freeze: supersedes a restriction, sets the freeze and the cached status', async () => {
    db.riskMeasure.findFirst
      .mockResolvedValueOnce(null) // no earlier execution
      .mockResolvedValueOnce({ id: oid(21), subjectId: SUBJECT }); // active restriction
    db.user.findFirst.mockResolvedValue({ id: SUBJECT, role: 'user', zoneId: null });
    db.riskMeasure.create.mockImplementation(async ({ data }: any) => ({ id: MEASURE, ...data }));
    const out: any = await executeFreeze({
      request: { id: REQ, makerId: FRA, checkerId: OPM, payload: { action: 'freeze', subjectId: SUBJECT, reasonCode: 'PAYMENT_FRAUD', reason: 'x', evidence: [] } } as any,
      actor: { userId: OPM, role: 'admin' },
    });
    expect(out).toEqual({ measureId: MEASURE });
    expect(db.riskMeasure.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'superseded' });
    expect(db.riskMeasure.create.mock.calls[0][0].data).toMatchObject({
      kind: 'freeze',
      freezeApprovalId: REQ,
      placedById: FRA,
      freezeDeciderId: OPM,
    });
  });

  it('freeze: a re-run for the same request creates nothing', async () => {
    db.riskMeasure.findFirst.mockResolvedValue({ id: MEASURE });
    const out: any = await executeFreeze({
      request: { id: REQ, makerId: FRA, payload: { action: 'freeze', subjectId: SUBJECT } } as any,
      actor: { userId: OPM, role: 'admin' },
    });
    expect(out).toMatchObject({ already: true });
    expect(db.riskMeasure.create).not.toHaveBeenCalled();
  });

  it('appeal overturned lifts the measure; upheld keeps it; a decided appeal is a no-op', async () => {
    const appeal = { id: APPEAL, measureId: MEASURE, subjectId: SUBJECT, status: 'open' };
    db.riskMeasure.findUnique.mockResolvedValue({ id: MEASURE, subjectId: SUBJECT, alertId: null });
    db.riskAppeal.findUnique.mockResolvedValue(appeal);
    const req = (outcome: string) => ({ request: { id: REQ, checkerId: FND, payload: { appealId: APPEAL, measureId: MEASURE, outcome } } as any, actor: { userId: FND, role: 'admin' } });

    await expect(executeAppealDecision(req('overturned'))).resolves.toMatchObject({ decided: true });
    expect(db.riskMeasure.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'lifted' });

    db.riskMeasure.updateMany.mockClear();
    await expect(executeAppealDecision(req('upheld'))).resolves.toMatchObject({ decided: true });
    expect(db.riskMeasure.updateMany).not.toHaveBeenCalled();

    db.riskAppeal.findUnique.mockResolvedValue({ ...appeal, status: 'decided', decisionRequestId: REQ });
    await expect(executeAppealDecision(req('overturned'))).resolves.toMatchObject({ skipped: 'decided', already: true });
  });
});

describe('appeals by the person', () => {
  const measure = { id: MEASURE, kind: 'restriction', alertId: null, createdAt: new Date() };

  it('creates one appeal due in 5 working days', async () => {
    db.riskMeasure.findFirst.mockResolvedValue(measure);
    db.riskAppeal.create.mockImplementation(async ({ data }: any) => ({ id: APPEAL, ...data }));
    db.staffAccess.findMany.mockResolvedValue([]);
    const a = await riskMeasureServices.submitAppeal(SUBJECT, { statement: 'This was a mistake, please review.' });
    expect(a.measureId).toBe(MEASURE);
    const days = (a.dueAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(4.9);
    expect(days).toBeLessThan(7.1);
    expect([0, 6]).not.toContain(a.dueAt.getUTCDay());
  });

  it('refuses a second open appeal (unique open key) and a late one', async () => {
    db.riskMeasure.findFirst.mockResolvedValue(measure);
    db.riskAppeal.create.mockRejectedValue({ code: 'P2002' });
    await expect(riskMeasureServices.submitAppeal(SUBJECT, { statement: 'Please review again.' })).rejects.toMatchObject({ statusCode: 409 });

    db.riskMeasure.findFirst.mockResolvedValue({ ...measure, createdAt: new Date(Date.now() - 8 * 86_400_000) });
    await expect(riskMeasureServices.submitAppeal(SUBJECT, { statement: 'Please review again.' })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('GET /risk/me explains the status and how to appeal, without internal notes', async () => {
    db.riskMeasure.findFirst.mockResolvedValue({ ...measure, reasonCode: 'SUSPECTED_DUMPING', reason: 'internal', confirmedAt: null, expiresAt: new Date() });
    db.riskAppeal.findFirst.mockResolvedValue(null);
    const s: any = await riskMeasureServices.myStatus(SUBJECT);
    expect(s).toMatchObject({ riskStatus: 'restricted', canAppeal: true });
    expect(s.howToAppeal).toMatch(/support@borlaborla.com/);
    expect(JSON.stringify(s)).not.toMatch(/internal/);
  });
});
