// P2-SUP-6 (CD-83): support auto-assignment. Routing order, caps, shared queue,
// acceptance timeout, reassignment permission, no double assignment.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    supportCase: { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn(), updateMany: jest.fn() },
    supportCaseEvent: { create: jest.fn() },
    staffAccess: { findMany: jest.fn(), findUnique: jest.fn() },
    user: { findMany: jest.fn(), findFirst: jest.fn() },
    supportAgent: { findMany: jest.fn(), findUnique: jest.fn(), upsert: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn(), createNotificationForUser: jest.fn() },
}));
jest.mock('@app/modules/audit/audit.service', () => ({ audit: { record: jest.fn() } }));
jest.mock('@app/modules/settings/settings.service', () => ({ getSetting: jest.fn() }));
jest.mock('@app/modules/supportCases/supportCase.slaConfig', () => ({
  loadHours: jest.fn().mockResolvedValue({ startMin: 0, endMin: 1440 }),
  dueFor: jest.fn().mockResolvedValue({}),
}));

import { unset } from '@app/utils/unset';
import prisma from '@app/shared/prisma';
import { audit } from '@app/modules/audit/audit.service';
import { notificationService } from '@app/modules/notifications/notification.service';
import { getSetting } from '@app/modules/settings/settings.service';
import { SETTINGS } from '@app/modules/settings/settings.constants';
import {
  RoutingCandidate,
  isEligible,
  pickAgent,
  sortQueue,
} from '@app/modules/supportCases/supportCase.routing';
import { assignQueued, runAssignmentSweep, supportAssignServices } from '@app/modules/supportCases/supportCase.assign';

const db = prisma as any;
const id = (n: number) => String(n).padStart(24, '0');
const caps = { maxActive: 15, maxUrgent: 2 };
const ZONE_A = id(901);
const ZONE_B = id(902);

const cand = (n: number, over: Partial<RoutingCandidate> = {}): RoutingCandidate => ({
  userId: id(n),
  available: true,
  skills: [],
  zoneIds: [],
  scopeZoneIds: null,
  active: 0,
  urgent: 0,
  ...over,
});
const kase = (over: Record<string, unknown> = {}) => ({
  category: 'payment',
  priority: 'normal',
  zoneId: null as string | null,
  returnedFromId: null as string | null,
  ...over,
});

describe('routing (pure)', () => {
  it('has the CD-83 defaults in the settings registry', () => {
    const d = (k: string) => (SETTINGS as any)[k].default;
    expect(d('support.assignment.autoEnabled')).toBe(true);
    expect(d('support.assignment.maxActiveCases')).toBe(15);
    expect(d('support.assignment.maxUrgentCases')).toBe(2);
    // P2-SUP-10 (CD-92): acceptance by priority.
    expect(d('support.assignment.acceptMinutes.urgent')).toBe(2);
    expect(d('support.assignment.acceptMinutes.normal')).toBe(10);
    expect(d('support.assignment.acceptMinutes.high')).toBe(10);
    expect(d('support.assignment.acceptMinutes.low')).toBe(10);
    expect((SETTINGS as any)['support.assignment.acceptMinutes']).toBeUndefined();
  });

  it('orders the queue by urgency, then oldest first', () => {
    const q = [
      { id: 'a', priority: 'low', createdAt: new Date('2026-11-19T08:00:00Z') },
      { id: 'b', priority: 'urgent', createdAt: new Date('2026-11-19T09:00:00Z') },
      { id: 'c', priority: 'normal', createdAt: new Date('2026-11-19T07:00:00Z') },
      { id: 'd', priority: 'urgent', createdAt: new Date('2026-11-19T08:30:00Z') },
    ];
    expect(sortQueue(q).map(c => c.id)).toEqual(['d', 'b', 'c', 'a']);
  });

  it('skill first, then zone, then workload', () => {
    const generalistIdle = cand(1);
    const skilledBusy = cand(2, { skills: ['payment'], active: 9 });
    expect(pickAgent([generalistIdle, skilledBusy], kase(), caps)?.userId).toBe(id(2));

    const anyZone = cand(3, { active: 0 });
    const inZone = cand(4, { zoneIds: [ZONE_A], active: 5 });
    expect(pickAgent([anyZone, inZone], kase({ zoneId: ZONE_A }), caps)?.userId).toBe(id(4));

    expect(pickAgent([cand(5, { active: 4 }), cand(6, { active: 2 }), cand(7, { active: 3 })], kase(), caps)?.userId).toBe(id(6));
    // equal load: lowest id (stable)
    expect(pickAgent([cand(8), cand(7)], kase(), caps)?.userId).toBe(id(7));
  });

  it('skips unavailable agents, wrong skill, wrong zone, and the agent who just returned the case', () => {
    expect(isEligible(cand(1, { available: false }), kase(), caps)).toBe(false);
    expect(isEligible(cand(1, { skills: ['safety'] }), kase(), caps)).toBe(false);
    expect(isEligible(cand(1, { zoneIds: [ZONE_B] }), kase({ zoneId: ZONE_A }), caps)).toBe(false);
    expect(isEligible(cand(1, { scopeZoneIds: [ZONE_B] }), kase({ zoneId: ZONE_A }), caps)).toBe(false);
    expect(isEligible(cand(1), kase({ returnedFromId: id(1) }), caps)).toBe(false);
    expect(isEligible(cand(1, { scopeZoneIds: [ZONE_B] }), kase({ zoneId: null }), caps)).toBe(true);
  });

  it('enforces 15 active and 2 urgent; no eligible agent returns null (queue)', () => {
    expect(isEligible(cand(1, { active: 14 }), kase(), caps)).toBe(true);
    expect(isEligible(cand(1, { active: 15 }), kase(), caps)).toBe(false);
    expect(isEligible(cand(1, { urgent: 2 }), kase({ priority: 'urgent' }), caps)).toBe(false);
    expect(isEligible(cand(1, { urgent: 2 }), kase({ priority: 'high' }), caps)).toBe(true);
    expect(pickAgent([cand(1, { active: 15 }), cand(2, { available: false })], kase(), caps)).toBeNull();
  });
});

const settings: Record<string, unknown> = {
  'support.assignment.autoEnabled': true,
  'support.assignment.maxActiveCases': 15,
  'support.assignment.maxUrgentCases': 2,
  'support.assignment.acceptMinutes.urgent': 2,
  'support.assignment.acceptMinutes.high': 10,
  'support.assignment.acceptMinutes.normal': 10,
  'support.assignment.acceptMinutes.low': 10,
  'support.cxSupervisorIds': '',
  'support.operationsManagerIds': '',
};

const AGENT = id(11);
const OTHER = id(12);
const queuedCase = (over: Record<string, unknown> = {}) => ({
  id: id(50),
  caseNumber: 'SC-1',
  category: 'payment',
  priority: 'normal',
  zoneId: null,
  status: 'new',
  createdAt: new Date('2026-11-19T08:00:00Z'),
  returnedFromId: null,
  ...over,
});

const staffOf = (ids: string[]) =>
  ids.map(userId => ({ userId, profiles: ['CSA'], zoneIds: [], allZones: false, isFounderDeputy: false }));

const setupAgents = (ids: string[], available = true) => {
  db.staffAccess.findMany.mockResolvedValue(staffOf(ids));
  db.user.findMany.mockResolvedValue(ids.map(i => ({ id: i, role: 'sub_admin', accountType: 'support_team' })));
  db.supportAgent.findMany.mockResolvedValue(ids.map(userId => ({ userId, available, skills: [], zoneIds: [] })));
};

beforeEach(() => {
  jest.resetAllMocks();
  (getSetting as jest.Mock).mockImplementation(async (k: string) => settings[k]);
  db.supportCase.updateMany.mockResolvedValue({ count: 1 });
  db.supportCase.count.mockResolvedValue(1);
  db.supportCase.findMany.mockResolvedValue([]);
  db.supportCaseEvent.create.mockResolvedValue({ id: 'e' });
  db.staffAccess.findMany.mockResolvedValue([]);
  db.supportAgent.findMany.mockResolvedValue([]);
  db.user.findMany.mockResolvedValue([]);
  const { loadHours } = jest.requireMock('@app/modules/supportCases/supportCase.slaConfig');
  loadHours.mockResolvedValue({ startMin: 0, endMin: 1440 });
});

describe('automatic assignment', () => {
  it('claims with a conditional update, sets an acceptance deadline, records event and audit', async () => {
    setupAgents([AGENT]);
    db.supportCase.findMany
      .mockResolvedValueOnce([queuedCase()]) // queue
      .mockResolvedValueOnce([]); // load of agents
    const now = new Date('2026-11-19T10:00:00Z');
    expect(await assignQueued(now)).toBe(1);

    const claim = db.supportCase.updateMany.mock.calls[0][0];
    expect(claim.where).toMatchObject({ id: id(50), AND: [unset('assigneeId')] });
    expect(claim.data).toMatchObject({ assigneeId: AGENT, status: 'assigned', assignMode: 'auto', acceptedAt: null });
    expect(claim.data.acceptDueAt.getTime()).toBe(now.getTime() + 10 * 60_000);
    expect(db.supportCaseEvent.create.mock.calls[0][0].data).toMatchObject({ kind: 'assigned', data: { mode: 'auto', to: AGENT } });
    expect((audit.record as jest.Mock).mock.calls[0][0]).toMatchObject({ action: 'support.case_assigned', entityId: id(50) });
  });

  it('does nothing when auto assignment is switched off, and leaves the case queued when nobody is eligible', async () => {
    settings['support.assignment.autoEnabled'] = false;
    expect(await assignQueued()).toBe(0);
    expect(db.supportCase.findMany).not.toHaveBeenCalled();
    settings['support.assignment.autoEnabled'] = true;

    setupAgents([AGENT], false); // nobody available
    db.supportCase.findMany.mockResolvedValueOnce([queuedCase()]).mockResolvedValueOnce([]);
    expect(await assignQueued()).toBe(0);
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
  });

  it('skips an agent at the cap and uses the next one', async () => {
    setupAgents([AGENT, OTHER]);
    const fifteen = Array.from({ length: 15 }, () => ({ assigneeId: AGENT, priority: 'normal' }));
    db.supportCase.findMany.mockResolvedValueOnce([queuedCase()]).mockResolvedValueOnce(fifteen);
    expect(await assignQueued()).toBe(1);
    expect(db.supportCase.updateMany.mock.calls[0][0].data.assigneeId).toBe(OTHER);
  });

  it('assigns urgent cases first and holds at 2 urgent per agent (third stays queued)', async () => {
    setupAgents([AGENT]);
    const urgent = (n: number) => queuedCase({ id: id(60 + n), priority: 'urgent', createdAt: new Date(2026, 10, 19, 8, n) });
    db.supportCase.findMany.mockResolvedValueOnce([queuedCase(), urgent(1), urgent(2), urgent(3)]).mockResolvedValueOnce([]);
    expect(await assignQueued()).toBe(3); // 2 urgent + the normal one
    const claimed = db.supportCase.updateMany.mock.calls.map((c: any) => c[0].where.id);
    expect(claimed).toEqual([id(61), id(62), id(50)]);
    expect(claimed).not.toContain(id(63));
  });

  it('does not double assign: a lost conditional update records nothing', async () => {
    setupAgents([AGENT]);
    db.supportCase.findMany.mockResolvedValueOnce([queuedCase()]).mockResolvedValueOnce([]);
    db.supportCase.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await assignQueued()).toBe(0);
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('undoes a claim that put the agent over the cap (concurrent assigners)', async () => {
    setupAgents([AGENT]);
    db.supportCase.findMany.mockResolvedValueOnce([queuedCase()]).mockResolvedValueOnce([]);
    db.supportCase.count.mockResolvedValue(16); // recount after the claim
    expect(await assignQueued()).toBe(0);
    expect(db.supportCase.updateMany).toHaveBeenCalledTimes(2);
    expect(db.supportCase.updateMany.mock.calls[1][0].data).toMatchObject({ assigneeId: null, status: 'new', assignMode: null });
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
  });
});

describe('acceptance timeout', () => {
  it('returns an unaccepted case to the queue, records it, and skips that agent next time', async () => {
    db.supportCase.findMany.mockResolvedValueOnce([
      { id: id(50), assigneeId: AGENT, status: 'assigned', assignedAt: new Date('2026-11-19T08:00:00Z'), firstResponseAt: null },
    ]);
    const now = new Date('2026-11-19T08:11:00Z');
    const r = await runAssignmentSweep(now);
    expect(r.returned).toBe(1);

    const upd = db.supportCase.updateMany.mock.calls[0][0];
    expect(upd.where).toMatchObject({ id: id(50), assigneeId: AGENT, AND: [unset('acceptedAt')], acceptDueAt: { lte: now } });
    expect(upd.data).toMatchObject({ assigneeId: null, status: 'triaged', returnedFromId: AGENT, acceptDueAt: null });
    expect(db.supportCaseEvent.create.mock.calls[0][0].data).toMatchObject({
      kind: 'assignment_returned',
      data: { from: AGENT, reason: 'accept_timeout' },
    });
    expect((audit.record as jest.Mock).mock.calls[0][0]).toMatchObject({ action: 'support.case_assignment_returned' });
  });

  it('P2-SUP-10: an urgent case gets 2 minutes to accept; a timed-out urgent case returns and alerts the CX Supervisor', async () => {
    setupAgents([AGENT]);
    db.supportCase.findMany
      .mockResolvedValueOnce([queuedCase({ priority: 'urgent' })])
      .mockResolvedValueOnce([]);
    const now = new Date('2026-11-19T10:00:00Z');
    expect(await assignQueued(now)).toBe(1);
    expect(db.supportCase.updateMany.mock.calls[0][0].data.acceptDueAt.getTime()).toBe(now.getTime() + 2 * 60_000);

    jest.clearAllMocks();
    db.supportCase.updateMany.mockResolvedValue({ count: 1 });
    db.supportCaseEvent.create.mockResolvedValue({ id: 'e' });
    const SUP = id(3);
    settings['support.cxSupervisorIds'] = SUP;
    db.supportCase.findMany.mockResolvedValueOnce([
      {
        id: id(50), caseNumber: 'SC-1', priority: 'urgent', assigneeId: AGENT, status: 'assigned',
        assignedAt: now, firstResponseAt: null,
      },
    ]).mockResolvedValue([]);
    const r = await runAssignmentSweep(new Date(now.getTime() + 2 * 60_000));
    settings['support.cxSupervisorIds'] = '';
    expect(r.returned).toBe(1);
    const notify = notificationService.createNotificationForUsers as jest.Mock;
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toEqual([SUP]);
    expect(notify.mock.calls[0][1]).toMatchObject({ type: 'support_case_unaccepted', data: { caseId: id(50), priority: 'urgent' } });
  });

  it('a human reply since the assignment counts as accepting; the case is not returned', async () => {
    db.supportCase.findMany.mockResolvedValueOnce([
      {
        id: id(50), assigneeId: AGENT, status: 'investigating',
        assignedAt: new Date('2026-11-19T08:00:00Z'), firstResponseAt: new Date('2026-11-19T08:05:00Z'),
      },
    ]);
    const r = await runAssignmentSweep(new Date('2026-11-19T08:11:00Z'));
    expect(r.returned).toBe(0);
    expect(db.supportCase.updateMany.mock.calls[0][0].data).toMatchObject({ acceptDueAt: null });
    expect(db.supportCaseEvent.create.mock.calls[0][0].data).toMatchObject({ kind: 'assignment_accepted' });
  });

  it('only the assignee can accept', async () => {
    db.supportCase.findUnique.mockResolvedValue({ id: id(50), assigneeId: AGENT, zoneId: null, acceptedAt: null, status: 'assigned' });
    await expect(
      supportAssignServices.accept(id(50), { userId: OTHER, role: 'sub_admin' }, access(OTHER, ['CSA'])),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});

const access = (userId: string, profiles: string[], perms: string[] = ['support.cases:do', 'support.cases:view']): any => ({
  userId,
  role: 'sub_admin',
  profiles,
  permissions: new Set(perms),
  zoneIds: null,
  isFounder: false,
  isFounderDeputy: false,
  legacy: false,
});
const actorOf = (userId: string) => ({ userId, role: 'sub_admin' });
const openCase = (over: Record<string, unknown> = {}) => ({
  id: id(50), caseNumber: 'SC-1', status: 'triaged', priority: 'normal', zoneId: null, assigneeId: null, ...over,
});
const assignee = (userId: string) => {
  db.user.findFirst.mockResolvedValue({ id: userId, role: 'sub_admin', accountType: 'support_team' });
  db.staffAccess.findUnique.mockResolvedValue({ userId, profiles: ['CSA'], zoneIds: [], allZones: false, isFounderDeputy: false });
};

describe('manual assignment and reassignment', () => {
  it('an agent can pick an unassigned case for themselves, not assign it to someone else', async () => {
    db.supportCase.findUnique.mockResolvedValue(openCase());
    assignee(AGENT);
    db.supportCase.count.mockResolvedValue(3);
    await supportAssignServices.manualAssign(id(50), AGENT, undefined, actorOf(AGENT), access(AGENT, ['CSA']));
    const upd = db.supportCase.updateMany.mock.calls[0][0];
    expect(upd.where).toMatchObject({ id: id(50), status: 'triaged', assigneeId: null });
    expect(upd.data).toMatchObject({ assigneeId: AGENT, status: 'assigned', assignMode: 'manual' });
    expect(db.supportCaseEvent.create.mock.calls[0][0].data).toMatchObject({ kind: 'assigned', data: { mode: 'manual', to: AGENT } });
    expect(audit.record).toHaveBeenCalled();

    jest.clearAllMocks();
    db.supportCase.findUnique.mockResolvedValue(openCase());
    await expect(
      supportAssignServices.manualAssign(id(50), OTHER, undefined, actorOf(AGENT), access(AGENT, ['CSA'])),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
  });

  it('reassigning needs the CX Supervisor or an Operations Manager, with a reason', async () => {
    db.supportCase.findUnique.mockResolvedValue(openCase({ status: 'assigned', assigneeId: AGENT }));
    // a plain agent cannot take it over
    await expect(
      supportAssignServices.manualAssign(id(50), OTHER, 'cover', actorOf(OTHER), access(OTHER, ['CSA'])),
    ).rejects.toMatchObject({ statusCode: 403 });
    // the supervisor needs a reason
    await expect(
      supportAssignServices.manualAssign(id(50), OTHER, undefined, actorOf(id(1)), access(id(1), ['CXS'])),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();

    assignee(OTHER);
    db.supportCase.count.mockResolvedValue(0);
    await supportAssignServices.manualAssign(id(50), OTHER, 'Agent on leave', actorOf(id(1)), access(id(1), ['CXS']));
    expect(db.supportCase.updateMany.mock.calls[0][0].where).toMatchObject({ assigneeId: AGENT });
    expect(db.supportCaseEvent.create.mock.calls[0][0].data).toMatchObject({
      text: 'Agent on leave',
      data: { from: AGENT, to: OTHER, reason: 'Agent on leave' },
    });
    expect((audit.record as jest.Mock).mock.calls[0][0]).toMatchObject({ reason: 'Agent on leave' });

    // an Operations Manager (view right only) may reassign too
    jest.clearAllMocks();
    db.supportCase.findUnique.mockResolvedValue(openCase({ status: 'assigned', assigneeId: AGENT }));
    assignee(OTHER);
    db.supportCase.count.mockResolvedValue(0);
    db.supportCase.updateMany.mockResolvedValue({ count: 1 });
    await supportAssignServices.manualAssign(
      id(50), OTHER, 'Exception', actorOf(id(2)), access(id(2), ['OPM'], ['support.cases:view']),
    );
    expect(db.supportCase.updateMany).toHaveBeenCalled();
  });

  it('P2-SUP-10 (CD-91): the Founder cannot reassign or set agent skills', async () => {
    db.supportCase.findUnique.mockResolvedValue(openCase({ status: 'assigned', assigneeId: AGENT }));
    const founder = { ...access(id(4), ['FND']), role: 'super_admin', isFounder: true };
    await expect(
      supportAssignServices.manualAssign(id(50), OTHER, 'Founder wants it moved', actorOf(id(4)), founder),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
    await expect(
      supportAssignServices.updateAgent(AGENT, { skills: ['payment'] } as never, actorOf(id(4)), founder),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('a manual pick respects the caps', async () => {
    db.supportCase.findUnique.mockResolvedValue(openCase());
    assignee(AGENT);
    db.supportCase.count.mockResolvedValue(15);
    await expect(
      supportAssignServices.manualAssign(id(50), AGENT, undefined, actorOf(AGENT), access(AGENT, ['CSA'])),
    ).rejects.toMatchObject({ statusCode: 409, code: 'ASSIGNEE_AT_CAP' });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
  });

  it('two assigners cannot both win: the lost conditional update is a 409', async () => {
    db.supportCase.findUnique.mockResolvedValue(openCase());
    assignee(AGENT);
    db.supportCase.count.mockResolvedValue(0);
    db.supportCase.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      supportAssignServices.manualAssign(id(50), AGENT, undefined, actorOf(AGENT), access(AGENT, ['CSA'])),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
  });
});

describe('agent availability', () => {
  it('skills and zones are set by the supervisor; going unavailable returns unaccepted cases', async () => {
    db.user.findFirst.mockResolvedValue({ id: AGENT, role: 'sub_admin', accountType: 'support_team' });
    db.staffAccess.findUnique.mockResolvedValue({ userId: AGENT, profiles: ['CSA'], zoneIds: [], allZones: false, isFounderDeputy: false });
    db.supportAgent.findUnique.mockResolvedValue(null);
    db.supportAgent.upsert.mockResolvedValue({ userId: AGENT, available: false, skills: [], zoneIds: [] });
    await expect(
      supportAssignServices.updateAgent(AGENT, { skills: ['payment'] }, actorOf(AGENT), access(AGENT, ['CSA'])),
    ).rejects.toMatchObject({ statusCode: 403 });

    db.supportCase.findMany.mockResolvedValueOnce([{ id: id(50), assigneeId: AGENT, status: 'assigned' }]);
    const r = await supportAssignServices.updateAgent(AGENT, { available: false }, actorOf(AGENT), access(AGENT, ['CSA']));
    expect(r.returned).toBe(1);
    expect(db.supportCaseEvent.create.mock.calls[0][0].data).toMatchObject({
      kind: 'assignment_returned',
      data: { reason: 'agent_unavailable' },
    });
  });
});
