// P2-SUP-11 (CD-90, BB-12): duplicate-case detection (suggest only, never merge),
// controlled merge (CXS / OPM only, agent proposes), provenance on the primary,
// and the guards (different customers, safety vs non-safety, closed, double merge).
jest.mock('@app/shared/prisma', () => {
  const m = () => ({
    findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(async () => []),
    count: jest.fn(async () => 0), update: jest.fn(), updateMany: jest.fn(async () => ({ count: 1 })),
    create: jest.fn(async () => ({ id: 'row1', status: 'proposed' })),
  });
  const db: any = {
    supportCase: m(), supportCaseEvent: m(), supportCaseDuplicate: m(), emergencySupport: m(),
    staffAccess: m(), user: m(),
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn(), createNotificationForUser: jest.fn() },
}));
jest.mock('@app/modules/audit/audit.service', () => ({ audit: { record: jest.fn() } }));
jest.mock('@app/modules/settings/settings.service', () => ({ getSetting: jest.fn() }));
jest.mock('@app/modules/supportCases/supportCase.response', () => ({ acknowledgeOutOfHours: jest.fn() }));
jest.mock('@app/modules/supportCases/supportCase.slaConfig', () => ({
  loadHours: jest.fn().mockResolvedValue({ startMin: 480, endMin: 1200 }),
  dueFor: jest.fn().mockResolvedValue({}),
}));

import { unset } from '@app/utils/unset';
import prisma from '@app/shared/prisma';
import { audit } from '@app/modules/audit/audit.service';
import { getSetting } from '@app/modules/settings/settings.service';
import {
  detectDuplicates,
  evaluatePair,
  mergeBlock,
  mergedViewOf,
  pairKeyOf,
  sameCustomer,
  supportMergeServices as merge,
} from '@app/modules/supportCases/supportCase.merge';

const db = prisma as any;
const record = audit.record as jest.Mock;
const id = (n: number) => String(n).padStart(24, '0');
const AGENT = id(7);
const SUPERVISOR = id(8);
const CUSTOMER = id(30);
const OTHER_CUSTOMER = id(31);
const JOB1 = id(40);
const JOB2 = id(41);
const JOB3 = id(42);
const A = id(50);
const B = id(51);
const C = id(52);

const access = (profiles: string[], userId = AGENT): any => ({
  userId,
  role: 'sub_admin',
  profiles,
  permissions: new Set(['support.cases:view', ...(profiles.includes('OPM') ? [] : ['support.cases:do'])]),
  zoneIds: null,
  isFounder: false,
  isFounderDeputy: false,
  legacy: false,
});
const agent = access(['CSA']);
const supervisor = access(['CXS'], SUPERVISOR);
const actor = (userId: string) => ({ userId, role: 'sub_admin', ip: '1.1.1.1' });

const now = Date.now();
const hoursAgo = (h: number) => new Date(now - h * 3_600_000);
const theCase = (cid: string, over: Record<string, unknown> = {}): any => ({
  id: cid,
  caseNumber: `SC-${cid.slice(-2)}`,
  status: 'investigating',
  category: 'booking',
  priority: 'normal',
  channel: 'in_app',
  subject: 'x',
  requesterId: CUSTOMER,
  requesterEmail: null,
  requesterPhone: null,
  zoneId: null,
  assigneeId: AGENT,
  chatId: id(90),
  bookingId: null,
  bookingIds: [],
  linkedCaseIds: [],
  mergedIntoId: null,
  mergedFromIds: [],
  serious: false,
  reviewedAt: null,
  emergencyId: null,
  firstResponseDueAt: null,
  resolutionDueAt: null,
  firstResponseBreachedAt: null,
  resolutionBreachedAt: new Date(now - 1000),
  pastResolutionBreaches: [],
  createdAt: hoursAgo(1),
  ...over,
});

const loadBoth = (a: any, b: any) =>
  db.supportCase.findUnique.mockImplementation(async ({ where }: any) =>
    where.id === a.id ? a : where.id === b.id ? b : null,
  );

beforeEach(() => {
  jest.clearAllMocks();
  (getSetting as jest.Mock).mockImplementation(async (k: string) => (k === 'support.duplicate.windowHours' ? 72 : ''));
  db.supportCase.updateMany.mockResolvedValue({ count: 1 });
  db.supportCaseEvent.create.mockResolvedValue({ id: 'ev1' });
  db.staffAccess.findMany.mockResolvedValue([]);
  db.supportCaseDuplicate.findUnique.mockResolvedValue(null);
});

describe('detection rules (pure)', () => {
  it('same customer, same category inside the window is a duplicate', () => {
    expect(evaluatePair(theCase(A), theCase(B, { createdAt: hoursAgo(40) }), 72)).toEqual(['same_category']);
  });
  it('the same category outside the window is not, but a shared job still is', () => {
    const old = theCase(B, { createdAt: hoursAgo(100) });
    expect(evaluatePair(theCase(A), old, 72)).toBeNull();
    expect(evaluatePair(theCase(A, { bookingId: JOB1 }), { ...old, bookingIds: [JOB1] }, 72)).toEqual(['same_job']);
  });
  it('a different category without a shared job is not a duplicate', () => {
    expect(evaluatePair(theCase(A), theCase(B, { category: 'payment' }), 72)).toBeNull();
  });
  it('a different customer, a closed case or a merged case never matches', () => {
    expect(evaluatePair(theCase(A), theCase(B, { requesterId: OTHER_CUSTOMER }))).toBeNull();
    expect(evaluatePair(theCase(A), theCase(B, { status: 'closed' }))).toBeNull();
    expect(evaluatePair(theCase(A), theCase(B, { mergedIntoId: C }))).toBeNull();
  });
  it('safety never pairs with non-safety', () => {
    expect(evaluatePair(theCase(A, { category: 'safety' }), theCase(B, { category: 'booking' }))).toBeNull();
    expect(evaluatePair(theCase(A, { category: 'safety' }), theCase(B, { category: 'safety' }))).toEqual(['same_category']);
  });
  it('guest cases match on the same email or phone only; a guest never matches an account', () => {
    const g1 = theCase(A, { requesterId: null, requesterEmail: 'Ama@x.com' });
    expect(sameCustomer(g1, theCase(B, { requesterId: null, requesterEmail: ' ama@X.com ' }))).toBe(true);
    expect(sameCustomer(g1, theCase(B, { requesterId: null, requesterEmail: 'kofi@x.com' }))).toBe(false);
    expect(sameCustomer(g1, theCase(B))).toBe(false);
  });
});

describe('detection stores suggestions and never merges', () => {
  it('stores one suggestion per new pair, with an event, and does not touch either case', async () => {
    db.supportCase.findUnique.mockResolvedValue(theCase(A));
    db.supportCase.findMany.mockResolvedValue([theCase(B, { createdAt: hoursAgo(5) }), theCase(C, { category: 'account' })]);
    const found = await detectDuplicates(A);
    expect(found).toHaveLength(1);
    expect(db.supportCaseDuplicate.create).toHaveBeenCalledTimes(1);
    expect(db.supportCaseDuplicate.create.mock.calls[0][0].data).toMatchObject({
      pairKey: pairKeyOf(A, B), caseId: A, otherCaseId: B, reasons: ['same_category'],
    });
    expect(db.supportCaseEvent.create).toHaveBeenCalledTimes(1);
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
    expect(db.supportCase.update).not.toHaveBeenCalled();
  });
  it('a pair that already has a suggestion is not stored twice', async () => {
    db.supportCase.findUnique.mockResolvedValue(theCase(A));
    db.supportCase.findMany.mockResolvedValue([theCase(B)]);
    db.supportCaseDuplicate.findUnique.mockResolvedValue({ id: 'd1', status: 'dismissed' });
    await detectDuplicates(A);
    expect(db.supportCaseDuplicate.create).not.toHaveBeenCalled();
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
  });
  it('a closed case is not checked', async () => {
    db.supportCase.findUnique.mockResolvedValue(theCase(A, { status: 'closed' }));
    expect(await detectDuplicates(A)).toEqual([]);
    expect(db.supportCase.findMany).not.toHaveBeenCalled();
  });
});

describe('merge permission', () => {
  it('an agent cannot merge but can propose', async () => {
    loadBoth(theCase(A), theCase(B));
    await expect(
      merge.mergeCases({ primaryCaseId: A, secondaryCaseId: B, reason: 'same issue' }, actor(AGENT), agent),
    ).rejects.toMatchObject({ statusCode: 403, code: 'MERGE_NOT_ALLOWED' });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();

    const r = await merge.proposeMerge({ primaryCaseId: A, secondaryCaseId: B, reason: 'same issue' }, actor(AGENT), agent);
    expect(r.status).toBe('proposed');
    expect(db.supportCaseDuplicate.create.mock.calls[0][0].data).toMatchObject({
      status: 'proposed', proposedById: AGENT, proposedPrimaryId: A,
    });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled(); // a proposal changes no case
  });
  it('CX Supervisor and Operations Manager can merge', async () => {
    for (const [profiles, uid] of [[['CXS'], SUPERVISOR], [['OPM'], id(9)]] as const) {
      loadBoth(theCase(A), theCase(B));
      const r = await merge.mergeCases(
        { primaryCaseId: A, secondaryCaseId: B, reason: 'same issue' }, actor(uid), access([...profiles], uid),
      );
      expect(r.secondaryCaseId).toBe(B);
    }
  });
});

describe('merge result and provenance', () => {
  it('closes the secondary into the primary, adds its jobs, records provenance and an audit row', async () => {
    const primary = theCase(A, { bookingId: JOB1 });
    const secondary = theCase(B, { bookingId: JOB2, bookingIds: [JOB1, JOB3] });
    loadBoth(primary, secondary);
    const r = await merge.mergeCases(
      { primaryCaseId: A, secondaryCaseId: B, reason: 'Same pickup complaint' }, actor(SUPERVISOR), supervisor,
    );
    expect(r.jobsAdded.sort()).toEqual([JOB2, JOB3].sort());

    const [claim, primaryUpdate] = db.supportCase.updateMany.mock.calls.map((c: any) => c[0]);
    expect(claim.where).toMatchObject({ id: B, AND: [unset('mergedIntoId')] });
    expect(claim.data).toMatchObject({
      status: 'closed', mergedIntoId: A, mergedById: SUPERVISOR, mergeReason: 'Same pickup complaint',
    });
    expect(claim.data.resolutionDueAt).toBeUndefined(); // nothing of the secondary is erased
    expect(primaryUpdate.where.id).toBe(A);
    expect(primaryUpdate.data.bookingIds).toEqual({ push: expect.arrayContaining([JOB2, JOB3]) });
    expect(primaryUpdate.data.mergedFromIds).toEqual({ push: B });
    // the primary keeps its own deadlines and status
    expect(primaryUpdate.data.status).toBeUndefined();
    expect(primaryUpdate.data.resolutionDueAt).toBeUndefined();

    const events = db.supportCaseEvent.create.mock.calls.map((c: any) => c[0].data);
    const onPrimary = events.find((e: any) => e.caseId === A && e.kind === 'case_merged');
    expect(onPrimary).toMatchObject({ actorId: SUPERVISOR, text: 'Same pickup complaint' });
    expect(onPrimary.data).toMatchObject({ fromCaseId: B, fromCaseNumber: 'SC-51', mergedById: SUPERVISOR });
    expect(onPrimary.data.secondarySla.resolutionBreachedAt).toEqual(secondary.resolutionBreachedAt);
    expect(events.find((e: any) => e.caseId === B && e.kind === 'merged_into').data).toMatchObject({
      intoCaseId: A, intoCaseNumber: 'SC-50',
    });
    expect(record.mock.calls[0][0]).toMatchObject({ action: 'support.case_merge', entityId: A });
    expect(db.supportCaseDuplicate.updateMany.mock.calls[0][0].data.status).toBe('merged');
  });

  it('a merged secondary number resolves to the primary', async () => {
    const secondary = theCase(B, { status: 'closed', mergedIntoId: A });
    db.supportCase.findUnique.mockImplementation(async ({ where }: any) =>
      where.caseNumber === 'SC-51' ? secondary : where.id === B ? secondary : where.id === A ? theCase(A) : null,
    );
    expect(await merge.resolveCaseNumber('SC-51', supervisor)).toMatchObject({
      caseId: A, caseNumber: 'SC-50', merged: true,
    });
  });

  it('the primary shows the secondary events tagged with the source case', async () => {
    db.supportCase.findMany.mockResolvedValue([
      theCase(B, { status: 'closed', mergedIntoId: A, mergedAt: new Date(), mergedById: SUPERVISOR, mergeReason: 'dup', bookingId: JOB2 }),
    ]);
    db.supportCaseEvent.findMany.mockResolvedValue([{ id: 'e1', caseId: B, kind: 'note', text: 'hello' }]);
    const view = await mergedViewOf({ mergedFromIds: [B] });
    expect(view.mergedCases[0]).toMatchObject({ caseNumber: 'SC-51', reason: 'dup', mergedById: SUPERVISOR, linkedJobIds: [JOB2] });
    expect(view.originEvents[0].origin).toEqual({ caseId: B, caseNumber: 'SC-51' });
  });
});

describe('merge guards', () => {
  const attempt = (a: any, b: any) => {
    loadBoth(a, b);
    return merge.mergeCases({ primaryCaseId: a.id, secondaryCaseId: b.id, reason: 'same issue' }, actor(SUPERVISOR), supervisor);
  };

  it('refuses cases of different customers', async () => {
    await expect(attempt(theCase(A), theCase(B, { requesterId: OTHER_CUSTOMER }))).rejects.toMatchObject({
      statusCode: 400, code: 'MERGE_DIFFERENT_CUSTOMER',
    });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
  });
  it('refuses a safety case with a non-safety case, either way round', async () => {
    await expect(attempt(theCase(A, { category: 'safety' }), theCase(B))).rejects.toMatchObject({ code: 'MERGE_SAFETY_MISMATCH' });
    await expect(attempt(theCase(A), theCase(B, { category: 'safety' }))).rejects.toMatchObject({ code: 'MERGE_SAFETY_MISMATCH' });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
  });
  it('refuses a closed or already merged case and a self merge', async () => {
    await expect(attempt(theCase(A), theCase(B, { status: 'closed' }))).rejects.toMatchObject({ code: 'CASE_NOT_OPEN' });
    await expect(attempt(theCase(A), theCase(B, { mergedIntoId: C }))).rejects.toMatchObject({
      statusCode: 409, code: 'CASE_ALREADY_MERGED',
    });
    await expect(
      merge.mergeCases({ primaryCaseId: A, secondaryCaseId: A, reason: 'same issue' }, actor(SUPERVISOR), supervisor),
    ).rejects.toMatchObject({ code: 'MERGE_SAME_CASE' });
  });
  it('a concurrent merge loses with 409', async () => {
    db.supportCase.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(attempt(theCase(A), theCase(B))).rejects.toMatchObject({ statusCode: 409 });
  });
  it('mergeBlock allows two safety cases of one customer', () => {
    expect(mergeBlock(theCase(A, { category: 'safety' }), theCase(B, { category: 'safety' }))).toBeNull();
  });
  it('a merged serious safety case keeps the review rule on the primary', async () => {
    const primary = theCase(A, { category: 'safety', serious: true, reviewedAt: new Date() });
    const secondary = theCase(B, { category: 'safety', serious: true, reviewedAt: null, emergencyId: id(70) });
    loadBoth(primary, secondary);
    await merge.mergeCases({ primaryCaseId: A, secondaryCaseId: B, reason: 'same emergency' }, actor(SUPERVISOR), supervisor);
    const data = db.supportCase.updateMany.mock.calls[1][0].data;
    expect(data).toMatchObject({ serious: true, reviewedAt: null, emergencyId: id(70) });
    expect(db.emergencySupport.updateMany).toHaveBeenCalledWith({ where: { caseId: B }, data: { caseId: A } });
  });
});
