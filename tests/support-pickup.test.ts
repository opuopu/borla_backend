// P2-SUP-8 (CD-84, CD-85): phone masking for every staff role, reason-logged and
// rate-limited phone reveal limited to the case/person, amounts only on linked
// jobs for the case's agent, multi-job links and cross-linked cases.
jest.mock('@app/shared/prisma', () => {
  const m = () => ({
    findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(async () => []),
    count: jest.fn(async () => 0), update: jest.fn(), updateMany: jest.fn(async () => ({ count: 1 })),
    create: jest.fn(async () => ({ id: 'ev1' })),
  });
  const db: any = {
    supportCase: m(), supportCaseEvent: m(), booking: m(), zone: m(), jobQuote: m(),
    jobEvent: m(), transaction: m(), disposalTrip: m(), riskAlert: m(), user: m(), auditLog: m(),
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
jest.mock('@app/modules/kpi/kpi.zone', () => ({ bookingIdsInZones: jest.fn(async () => []) }));

import prisma from '@app/shared/prisma';
import { audit } from '@app/modules/audit/audit.service';
import { getSetting } from '@app/modules/settings/settings.service';
import { bookingIdsInZones } from '@app/modules/kpi/kpi.zone';
import { contactOf } from '@app/modules/person360/person360.masking';
import { person360Services } from '@app/modules/person360/person360.service';
import { supportCaseServices } from '@app/modules/supportCases/supportCase.service';
import { supportPickupServices as pickup } from '@app/modules/supportCases/supportCase.pickup';

const db = prisma as any;
const record = audit.record as jest.Mock;
const id = (n: number) => String(n).padStart(24, '0');
const AGENT = id(7);
const OTHER_AGENT = id(8);
const CUSTOMER = id(30);
const RIDER = id(31);
const STRANGER = id(32);
const JOB1 = id(40);
const JOB2 = id(41);
const UNLINKED = id(42);
const CASE = id(50);
const CASE2 = id(51);
const Z1 = id(60);

const access = (perms: string[], zoneIds: string[] | null = null, userId = AGENT): any => ({
  userId,
  role: 'sub_admin',
  profiles: ['CSA'],
  permissions: new Set(perms),
  zoneIds,
});
const AGENT_PERMS = ['support.cases:view', 'support.cases:do'];
const actor = { userId: AGENT, role: 'sub_admin', ip: '1.2.3.4' };

const theCase = (over: Record<string, unknown> = {}) => ({
  id: CASE,
  caseNumber: 'SC-1',
  status: 'investigating',
  category: 'billing',
  priority: 'normal',
  channel: 'phone',
  subject: 'Call from 0241234567',
  requesterId: CUSTOMER,
  requesterPhone: '0241234567',
  assigneeId: AGENT,
  zoneId: null,
  bookingId: JOB1,
  bookingIds: [JOB2],
  linkedCaseIds: [],
  pausedAt: null,
  pausedMinutes: 0,
  resolutionDueAt: null,
  slaProfile: null,
  createdAt: new Date(),
  ...over,
});

const square = {
  type: 'Polygon',
  coordinates: [[[0, 0], [0, 10], [10, 10], [10, 0], [0, 0]]],
};
const booking = (bid: string, over: Record<string, unknown> = {}) => ({
  id: bid,
  jobNumber: `BB-${bid.slice(-2)}`,
  status: 'completed',
  userId: CUSTOMER,
  riderId: RIDER,
  pickupAddress: 'Adenta',
  pickupLocation: { type: 'Point', coordinates: [5, 5] },
  wasteImages: ['a.jpg'],
  bagCount: 2,
  quoteId: `q${bid}a`,
  pricePesewas: 12000,
  currency: 'GHS',
  paymentMethod: 'online',
  isPaid: true,
  paidAt: new Date(),
  isRefunded: false,
  paymentReceivable: false,
  cancellationReason: null,
  cancelledAt: null,
  riderEtaAt: new Date(),
  originalEtaAt: null,
  proposedEtaAt: null,
  requestedAt: new Date(),
  acceptedAt: new Date(),
  completedAt: new Date(),
  disposalTripId: 'trip1',
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  (getSetting as jest.Mock).mockImplementation(async (k: string) =>
    k === 'support.phoneReveal.maxPerHour' ? 20 : undefined,
  );
  db.auditLog.count.mockResolvedValue(0);
  db.supportCase.count.mockResolvedValue(0);
  db.riskAlert.count.mockResolvedValue(0);
  db.supportCase.findUnique.mockResolvedValue(theCase());
  db.supportCase.findMany.mockResolvedValue([]);
  db.supportCaseEvent.findMany.mockResolvedValue([]);
  db.user.findFirst.mockResolvedValue({ id: CUSTOMER, zoneId: null, phoneNumber: '0241234567' });
});

describe('phone masking for every staff role', () => {
  it.each([
    [['support.cases:do']],
    [['riders.view:view']],
    [['risk.alerts:view', 'ledger.view:view']],
    [['jobs.view:view']],
  ])('360 contact masks the phone for %j', perms => {
    const c = contactOf(access(perms), { email: 'ama@example.com', phoneNumber: '0241234567' });
    expect(c.phone).toBe('******4567');
    expect(c.phoneMasked).toBe(true);
  });

  it('case list and case detail mask the requester phone, the subject and logged call numbers', async () => {
    db.supportCase.count.mockResolvedValue(1);
    db.supportCase.findMany.mockResolvedValueOnce([theCase()]);
    const list: any = await supportCaseServices.listCases({}, access(AGENT_PERMS));
    expect(list.data[0].requesterPhone).toBe('******4567');
    expect(list.data[0].subject).toBe('Call from ******4567');
    expect(JSON.stringify(list.data)).not.toContain('0241234567');

    db.supportCase.findUnique.mockResolvedValue(theCase({ linkedCaseIds: [CASE2] }));
    db.supportCaseEvent.findMany.mockResolvedValue([{ id: 'e1', kind: 'call_in', data: { phone: '0241234567' } }]);
    db.supportCase.findMany.mockResolvedValueOnce([{ id: CASE2, caseNumber: 'SC-2', status: 'new' }]);
    const one: any = await supportCaseServices.getCase(CASE, access(['support.cases:view', 'ledger.view:view']));
    expect(JSON.stringify(one)).not.toContain('0241234567');
    expect(one.linkedJobIds).toEqual([JOB1, JOB2]);
    expect(one.linkedCases).toEqual([{ id: CASE2, caseNumber: 'SC-2', status: 'new' }]);
  });
});

describe('phone reveal from a case', () => {
  it('requires a reason: no audit, no number', async () => {
    await expect(
      pickup.revealCasePhone(CASE, { reason: '  ' }, actor, access(AGENT_PERMS)),
    ).rejects.toMatchObject({ statusCode: 400, code: 'REVEAL_REASON_REQUIRED' });
    expect(record).not.toHaveBeenCalled();
  });

  it('refuses staff without a reveal permission', async () => {
    await expect(
      pickup.revealCasePhone(CASE, { reason: 'verify caller' }, actor, access(['support.cases:view', 'jobs.view:view'])),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(record).not.toHaveBeenCalled();
  });

  it('refuses staff outside the case zone', async () => {
    db.supportCase.findUnique.mockResolvedValue(theCase({ zoneId: id(99) }));
    await expect(
      pickup.revealCasePhone(CASE, { reason: 'verify caller' }, actor, access(AGENT_PERMS, [Z1])),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(record).not.toHaveBeenCalled();
  });

  it('returns one number and writes the audit row (who, whose, reason, time)', async () => {
    const r = await pickup.revealCasePhone(CASE, { reason: 'customer verification call' }, actor, access(AGENT_PERMS));
    expect(r).toMatchObject({ userId: CUSTOMER, phone: '0241234567' });
    expect(r.revealedAt).toBeInstanceOf(Date);
    const row = record.mock.calls[0][0];
    expect(row).toMatchObject({
      action: 'contact.phone_reveal',
      actorId: AGENT,
      entityType: 'user',
      entityId: CUSTOMER,
      reason: 'customer verification call',
      after: { via: 'case', caseId: CASE },
    });
    expect(JSON.stringify(row)).not.toContain('0241234567');
    const ev = db.supportCaseEvent.create.mock.calls[0][0].data;
    expect(ev.kind).toBe('phone_revealed');
    expect(JSON.stringify(ev)).not.toContain('0241234567');
  });

  it('reveals the rider of a linked job, never a person off the case', async () => {
    db.booking.count.mockResolvedValueOnce(1);
    db.user.findFirst.mockResolvedValue({ phoneNumber: '0551112222' });
    const r = await pickup.revealCasePhone(CASE, { reason: 'call the rider', userId: RIDER }, actor, access(AGENT_PERMS));
    expect(r.phone).toBe('0551112222');
    expect(db.booking.count.mock.calls[0][0].where.id).toEqual({ in: [JOB1, JOB2] });

    record.mockClear();
    db.booking.count.mockResolvedValueOnce(0);
    await expect(
      pickup.revealCasePhone(CASE, { reason: 'curious', userId: STRANGER }, actor, access(AGENT_PERMS)),
    ).rejects.toMatchObject({ statusCode: 403, code: 'REVEAL_NOT_ON_CASE' });
    expect(record).not.toHaveBeenCalled();
  });

  it('is rate limited per staff user (setting)', async () => {
    db.auditLog.count.mockResolvedValue(20);
    await expect(
      pickup.revealCasePhone(CASE, { reason: 'verify caller' }, actor, access(AGENT_PERMS)),
    ).rejects.toMatchObject({ statusCode: 429, code: 'REVEAL_LIMIT' });
    expect(db.auditLog.count.mock.calls[0][0].where).toMatchObject({ actorId: AGENT, action: 'contact.phone_reveal' });
    expect(record).not.toHaveBeenCalled();
  });
});

describe('phone reveal from a 360 view', () => {
  it('needs access to the person (zone) and logs the reveal', async () => {
    db.user.findFirst.mockResolvedValue({ id: CUSTOMER, zoneId: id(99), phoneNumber: '0241234567' });
    await expect(
      person360Services.revealPersonPhone(CUSTOMER, false, 'verify', { access: access(AGENT_PERMS, [Z1]) }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(record).not.toHaveBeenCalled();

    const r = await person360Services.revealPersonPhone(CUSTOMER, false, 'verify customer', { access: access(AGENT_PERMS) });
    expect(r.phone).toBe('0241234567');
    expect(record.mock.calls[0][0]).toMatchObject({ entityId: CUSTOMER, after: { via: 'customer360' } });
  });
});

describe('pickup panel', () => {
  const setupPanel = () => {
    db.booking.findMany.mockResolvedValue([booking(JOB1), booking(JOB2, { disposalTripId: null, cancellationReason: 'customer_absent', cancelledAt: new Date() })]);
    db.zone.findMany.mockResolvedValue([{ id: Z1, name: 'Adenta', boundary: square }]);
    db.jobQuote.findMany.mockResolvedValue([
      { id: `q${JOB1}i`, bookingId: JOB1, kind: 'initial', status: 'superseded', bagCount: 2, totalPesewas: 8000, createdAt: new Date() },
      { id: `q${JOB1}a`, bookingId: JOB1, kind: 'revised', status: 'accepted', bagCount: 3, totalPesewas: 12000, proposedByRole: 'rider', decidedById: CUSTOMER, decidedAt: new Date(), reason: 'heavy', photos: [], createdAt: new Date() },
    ]);
    db.jobEvent.findMany.mockResolvedValue([
      { bookingId: JOB1, seq: 1, type: 'job.accepted', actorType: 'rider', actorId: RIDER, data: { amountPesewas: 1 }, createdAt: new Date() },
      { bookingId: JOB1, seq: 2, type: 'job.rider_released', actorType: 'staff', actorId: id(5), data: { riderId: RIDER }, reason: 'late', createdAt: new Date() },
    ]);
    db.transaction.findMany.mockResolvedValue([
      { id: 't1', bookingId: JOB1, type: 'ride_payment', status: 'success', clientReference: 'BB-REF-1', hubtelId: 'H1', amountPesewas: 12000, currency: 'GHS', createdAt: new Date() },
    ]);
    db.disposalTrip.findMany.mockResolvedValue([
      { id: 'trip1', status: 'flagged', stationId: 's1', flagSeverity: 'medium', flagReason: 'outside geofence', disputedAmountPesewas: 3000 },
    ]);
    db.riskAlert.findMany.mockResolvedValue([{ id: 'a1', bookingId: JOB1, kind: 'fast_completion', band: 'high', status: 'detected', reasonCodes: ['R1'] }]);
    db.user.findMany.mockResolvedValue([
      { id: CUSTOMER, name: 'Ama', phoneNumber: '0241234567' },
      { id: RIDER, name: 'Kofi', phoneNumber: '0551112222' },
    ]);
  };

  it('shows all linked jobs (single + multi link) with the CD-84 fields and amounts for the case agent', async () => {
    setupPanel();
    const r: any = await pickup.pickupPanel(CASE, actor, access(AGENT_PERMS));
    expect(db.booking.findMany.mock.calls[0][0].where.id).toEqual({ in: [JOB1, JOB2] });
    expect(r.amountsVisible).toBe(true);
    const j = r.jobs[0];
    expect(j.zone).toEqual({ id: Z1, name: 'Adenta' });
    expect(j.bags).toEqual({ requested: 2, accepted: 3 });
    expect(j.price).toMatchObject({ originalPesewas: 8000, revisedPesewas: 12000, currentPesewas: 12000 });
    expect(j.approvals[0]).toMatchObject({ status: 'accepted', decidedBy: 'customer' });
    expect(j.assignmentHistory.map((h: any) => h.type)).toEqual(['job.accepted', 'job.rider_released']);
    expect(j.payment.transactions[0]).toMatchObject({ reference: 'BB-REF-1', amountPesewas: 12000 });
    expect(j.payment.transactions[0].checkoutId).toBeUndefined();
    expect(j.disposalTrip).toMatchObject({ id: 'trip1', flag: { disputedAmountPesewas: 3000 } });
    expect(j.fraudFlags[0]).toMatchObject({ kind: 'fast_completion', band: 'high' });
    expect(j.eta.riderEtaAt).toBeInstanceOf(Date);
    expect(r.jobs[1].cancellation).toMatchObject({ reason: 'customer_absent' });
    expect(JSON.stringify(r)).not.toContain('0241234567');
    expect(JSON.stringify(r)).not.toContain('0551112222');
    expect(j.timeline[0].data).toBeUndefined();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ action: 'support.case_pickup_view' }));
  });

  it('hides amounts from an agent who is not on the case', async () => {
    setupPanel();
    const r: any = await pickup.pickupPanel(CASE, actor, access(AGENT_PERMS, null, OTHER_AGENT));
    expect(r.amountsVisible).toBe(false);
    const j = r.jobs[0];
    expect(j.price).toMatchObject({ originalPesewas: null, revisedPesewas: null, currentPesewas: null });
    expect(j.payment.transactions[0].amountPesewas).toBeNull();
    expect(j.payment.transactions[0].reference).toBe('BB-REF-1');
    expect(j.disposalTrip.flag.disputedAmountPesewas).toBeNull();
  });

  it('never reads jobs that are not linked to the case', async () => {
    setupPanel();
    await pickup.pickupPanel(CASE, actor, access(AGENT_PERMS));
    for (const model of ['booking', 'jobQuote', 'jobEvent', 'transaction', 'riskAlert']) {
      const where = db[model].findMany.mock.calls[0][0].where;
      expect(JSON.stringify(where)).not.toContain(UNLINKED);
    }
  });
});

describe('job and case links', () => {
  it('links another job once (conditional push), with event and audit', async () => {
    db.supportCase.findUnique.mockResolvedValue(theCase({ bookingIds: [] }));
    db.booking.findFirst.mockResolvedValue({ id: JOB2, jobNumber: 'BB-41' });
    const r = await pickup.linkJob(CASE, { jobNumber: 'BB-41' }, actor, access(AGENT_PERMS));
    expect(r).toMatchObject({ created: true, linkedJobIds: [JOB1, JOB2] });
    expect(db.supportCase.updateMany.mock.calls[0][0]).toEqual({
      where: { id: CASE, NOT: { bookingIds: { has: JOB2 } } },
      data: { bookingIds: { push: JOB2 } },
    });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ action: 'support.case_job_link' }));

    db.supportCase.findUnique.mockResolvedValue(theCase());
    const again = await pickup.linkJob(CASE, { bookingId: JOB2 }, actor, access(AGENT_PERMS));
    expect(again.created).toBe(false);
  });

  it('refuses a job outside the staff zones', async () => {
    db.booking.findFirst.mockResolvedValue({ id: UNLINKED, jobNumber: 'BB-42' });
    (bookingIdsInZones as jest.Mock).mockResolvedValueOnce([]);
    await expect(
      pickup.linkJob(CASE, { bookingId: UNLINKED }, actor, access(AGENT_PERMS, [Z1])),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('keeps the original single job link', async () => {
    await expect(pickup.unlinkJob(CASE, JOB1, undefined, actor, access(AGENT_PERMS))).rejects.toMatchObject({
      statusCode: 400,
      code: 'PRIMARY_JOB_LINK',
    });
    const r = await pickup.unlinkJob(CASE, JOB2, undefined, actor, access(AGENT_PERMS));
    expect(r.linkedJobIds).toEqual([JOB1]);
  });

  it('cross-links two cases in both directions and refuses a self link', async () => {
    db.supportCase.findUnique
      .mockResolvedValueOnce(theCase())
      .mockResolvedValueOnce(theCase({ id: CASE2, caseNumber: 'SC-2' }));
    const r = await pickup.linkCase(CASE, CASE2, 'same rider', actor, access(AGENT_PERMS));
    expect(r.created).toBe(true);
    const calls = db.supportCase.updateMany.mock.calls.map((c: any) => c[0]);
    expect(calls).toEqual([
      { where: { id: CASE, NOT: { linkedCaseIds: { has: CASE2 } } }, data: { linkedCaseIds: { push: CASE2 } } },
      { where: { id: CASE2, NOT: { linkedCaseIds: { has: CASE } } }, data: { linkedCaseIds: { push: CASE } } },
    ]);
    await expect(pickup.linkCase(CASE, CASE, undefined, actor, access(AGENT_PERMS))).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});

describe('case list keeps the zone scope with SLA and follow-up filters', () => {
  const zoneAgent = access(AGENT_PERMS, [Z1]);
  const zoneScope = { OR: [{ zoneId: expect.anything() }, { zoneId: null }, { zoneId: { isSet: false } }] };
  it.each([
    [{ slaState: 'breached' }, { OR: [{ firstResponseBreachedAt: { not: null } }, { resolutionBreachedAt: { not: null } }] }],
    [{ slaState: 'due_soon' }, expect.objectContaining({ AND: expect.any(Array) })],
    [{ followUpState: 'late' }, expect.objectContaining({ followUpDueAt: { not: null } })],
  ])('zone scope and %j filter are both in where.AND, not overwritten', async (q, slaFilter) => {
    db.supportCase.count.mockResolvedValue(0);
    db.supportCase.findMany.mockResolvedValue([]);
    await supportCaseServices.listCases(q as any, zoneAgent);
    const countWhere = db.supportCase.count.mock.calls[0][0].where;
    const findWhere = db.supportCase.findMany.mock.calls[0][0].where;
    expect(countWhere.AND).toContainEqual(zoneScope);
    expect(countWhere.AND).toContainEqual(slaFilter);
    expect(countWhere.OR).toBeUndefined();
    expect(findWhere).toEqual(countWhere);
  });
});
