// P2-SUP-14 (CD-90, BB-13): follow-up deadlines (due maths, breach once, clear on reply
// and on a status move), repeat-contact detection (window, category or job), the support
// report counts and the KPI breach test against per-priority targets.
jest.mock('@app/shared/prisma', () => {
  const m = () => ({
    findUnique: jest.fn(), findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []),
    count: jest.fn(async () => 0), update: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })),
    create: jest.fn(async () => ({ id: 'row1' })),
  });
  const db: any = { supportCase: m(), supportCaseEvent: m(), staffAccess: m(), user: m() };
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
import { notificationService } from '@app/modules/notifications/notification.service';
import { getSetting } from '@app/modules/settings/settings.service';
import {
  CLEARED_FOLLOW_UP,
  FOLLOW_UP_DEFAULTS,
  chooseFollowUpDue,
  findRepeatContact,
  followUpMoveAction,
  followUpStateOf,
} from '@app/modules/supportCases/supportCase.followUp';
import {
  clearFollowUpOnReply,
  detectRepeatContact,
  followUpPatchForMove,
  runFollowUpSweep,
} from '@app/modules/supportCases/supportCase.followUp.service';
import { caseSlaBreached } from '@app/modules/supportCases/supportCase.sla';
import { aggregateContacts, repeatRate } from '@app/modules/reports/reports.support';

const db = prisma as any;
const setting = getSetting as jest.Mock;
const hours = { startMin: 480, endMin: 1200 }; // 08:00 to 20:00
const at = (iso: string) => new Date(iso);
const NOW = at('2026-11-16T10:00:00Z'); // a Monday

const SETTINGS: Record<string, unknown> = {
  'support.followUp.urgentMinutes': 60,
  'support.followUp.highMinutes': 240,
  'support.followUp.normalMinutes': 1440,
  'support.followUp.lowMinutes': 2880,
  'support.repeatContact.windowDays': 7,
  'support.cxSupervisorIds': '',
};

beforeEach(() => {
  jest.clearAllMocks();
  setting.mockImplementation(async (k: string) => SETTINGS[k]);
  db.supportCase.updateMany.mockResolvedValue({ count: 1 });
  db.supportCase.findMany.mockResolvedValue([]);
  db.supportCaseEvent.findMany.mockResolvedValue([]);
  db.supportCaseEvent.findFirst.mockResolvedValue(null);
  db.staffAccess.findMany.mockResolvedValue([{ userId: 'cxs1' }]);
});

describe('follow-up due time', () => {
  it('counts the target by priority in support hours', () => {
    const due = (p: string) => chooseFollowUpDue(NOW, p, FOLLOW_UP_DEFAULTS, hours) as any;
    expect(due('urgent').dueAt.toISOString()).toBe('2026-11-16T11:00:00.000Z');
    expect(due('high').dueAt.toISOString()).toBe('2026-11-16T14:00:00.000Z');
    // 1440 support minutes = 600 left today + 720 tomorrow + 120 the day after.
    expect(due('normal').dueAt.toISOString()).toBe('2026-11-18T10:00:00.000Z');
    // Outside support hours the clock starts at the next opening.
    const late = chooseFollowUpDue(at('2026-11-16T19:30:00Z'), 'urgent', FOLLOW_UP_DEFAULTS, hours) as any;
    expect(late.dueAt.toISOString()).toBe('2026-11-17T08:30:00.000Z');
    const night = chooseFollowUpDue(at('2026-11-16T22:00:00Z'), 'urgent', FOLLOW_UP_DEFAULTS, hours) as any;
    expect(night.dueAt.toISOString()).toBe('2026-11-17T09:00:00.000Z');
    expect(due('weird').dueAt).toEqual(due('normal').dueAt);
  });

  it('accepts an earlier custom time and refuses a later or past one', () => {
    const ok = chooseFollowUpDue(NOW, 'normal', FOLLOW_UP_DEFAULTS, hours, at('2026-11-16T15:00:00Z')) as any;
    expect(ok).toMatchObject({ ok: true, custom: true });
    const tooLate = chooseFollowUpDue(NOW, 'urgent', FOLLOW_UP_DEFAULTS, hours, at('2026-11-17T10:00:00Z')) as any;
    expect(tooLate).toMatchObject({ ok: false, code: 'FOLLOW_UP_TOO_LATE' });
    const past = chooseFollowUpDue(NOW, 'normal', FOLLOW_UP_DEFAULTS, hours, at('2026-11-16T09:00:00Z')) as any;
    expect(past).toMatchObject({ ok: false, code: 'FOLLOW_UP_IN_PAST' });
  });

  it('shows late and due-soon states; a closed case or no follow-up is none', () => {
    const base = { status: 'awaiting', followUpBreachedAt: null };
    expect(followUpStateOf({ ...base, followUpDueAt: at('2026-11-16T10:30:00Z') }, NOW)).toBe('due_soon');
    expect(followUpStateOf({ ...base, followUpDueAt: at('2026-11-16T14:00:00Z') }, NOW)).toBe('ok');
    expect(followUpStateOf({ ...base, followUpDueAt: at('2026-11-16T09:00:00Z') }, NOW)).toBe('late');
    expect(followUpStateOf({ ...base, followUpDueAt: at('2026-11-16T14:00:00Z'), followUpBreachedAt: NOW }, NOW)).toBe('late');
    expect(followUpStateOf({ status: 'resolved', followUpDueAt: at('2026-11-16T09:00:00Z') }, NOW)).toBe('none');
    expect(followUpStateOf({ status: 'awaiting', followUpDueAt: null }, NOW)).toBe('none');
  });
});

describe('status moves', () => {
  it('a move into awaiting sets the target follow-up; any other move clears it', async () => {
    expect(followUpMoveAction('awaiting', false)).toBe('set');
    expect(followUpMoveAction('investigating', true)).toBe('clear');
    expect(followUpMoveAction('investigating', false)).toBe('none');

    const set = await followUpPatchForMove({ priority: 'high', followUpDueAt: null }, 'awaiting', NOW);
    expect(set.action).toBe('set');
    expect(set.patch).toMatchObject({ followUpSetAt: NOW, followUpBreachedAt: null });
    expect(set.dueAt?.getTime()).toBeGreaterThan(NOW.getTime());

    const cleared = await followUpPatchForMove({ priority: 'high', followUpDueAt: NOW }, 'resolved', NOW);
    expect(cleared).toEqual({ patch: { ...CLEARED_FOLLOW_UP }, action: 'clear' });
    expect(await followUpPatchForMove({ priority: 'high', followUpDueAt: null }, 'resolved', NOW)).toEqual({ patch: {}, action: 'none' });
  });

  it('unreadable targets never block the move: the old follow-up is cleared', async () => {
    setting.mockRejectedValue(new Error('settings down'));
    const r = await followUpPatchForMove({ priority: 'normal', followUpDueAt: NOW }, 'awaiting', NOW);
    expect(r.action).toBe('clear');
    expect((await followUpPatchForMove({ priority: 'normal', followUpDueAt: null }, 'awaiting', NOW)).action).toBe('none');
  });
});

describe('breach sweep', () => {
  const overdue = {
    id: 'c1', caseNumber: 'SC-1', assigneeId: 'agent1', priority: 'normal', followUpDueAt: at('2026-11-16T09:00:00Z'),
  };

  it('marks a follow-up once, then notifies the owner and then the CX Supervisors', async () => {
    db.supportCase.findMany.mockResolvedValueOnce([overdue]);
    expect(await runFollowUpSweep(NOW)).toBe(1);
    const where = db.supportCase.updateMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ id: 'c1', AND: [unset('followUpBreachedAt')], followUpDueAt: overdue.followUpDueAt });
    expect(db.supportCaseEvent.create.mock.calls[0][0].data.kind).toBe('follow_up_breach');
    const calls = (notificationService.createNotificationForUsers as jest.Mock).mock.calls;
    expect(calls.map(c => c[0])).toEqual([['agent1'], ['cxs1']]);
  });

  it('does not mark twice: a lost conditional update marks and notifies nothing', async () => {
    db.supportCase.findMany.mockResolvedValueOnce([overdue]);
    db.supportCase.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await runFollowUpSweep(NOW)).toBe(0);
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
    expect(notificationService.createNotificationForUsers).not.toHaveBeenCalled();
  });

  it('only reads open cases whose follow-up is due and not yet marked', async () => {
    await runFollowUpSweep(NOW);
    const where = db.supportCase.findMany.mock.calls[0][0].where;
    expect(where.followUpDueAt).toEqual({ lte: NOW });
    expect(where.AND).toContainEqual(unset('followUpBreachedAt'));
    expect(where.status.in).not.toContain('resolved');
  });

  it('a case with no owner notifies only the supervisors', async () => {
    db.supportCase.findMany.mockResolvedValueOnce([{ ...overdue, assigneeId: null }]);
    await runFollowUpSweep(NOW);
    const calls = (notificationService.createNotificationForUsers as jest.Mock).mock.calls;
    expect(calls.map(c => c[0])).toEqual([['cxs1']]);
  });
});

describe('clear on a staff reply', () => {
  it('clears the follow-up of the open case and records why', async () => {
    db.supportCase.findMany.mockResolvedValueOnce([{ id: 'c1' }]);
    expect(await clearFollowUpOnReply({ chatId: 'chat1' }, 'chat')).toBe(1);
    expect(db.supportCase.updateMany.mock.calls[0][0].data).toEqual({ ...CLEARED_FOLLOW_UP });
    const ev = db.supportCaseEvent.create.mock.calls[0][0].data;
    expect(ev).toMatchObject({ caseId: 'c1', kind: 'follow_up_cleared', data: { reason: 'staff_reply', source: 'chat' } });
  });

  it('never throws and does nothing without a match', async () => {
    expect(await clearFollowUpOnReply({}, 'chat')).toBe(0);
    db.supportCase.findMany.mockRejectedValueOnce(new Error('db down'));
    expect(await clearFollowUpOnReply({ caseId: 'c1' }, 'email')).toBe(0);
  });
});

describe('repeat contact', () => {
  const point = (over: Record<string, unknown> = {}): any => ({
    eventId: 'e0', caseId: 'a', at: at('2026-11-10T10:00:00Z'), category: 'booking', jobIds: [], ...over,
  });
  const current = point({ eventId: 'e9', caseId: 'b', at: at('2026-11-16T10:00:00Z') });

  it('counts a contact on the same category within the window', () => {
    expect(findRepeatContact(current, [point()], 7)).toMatchObject({ reason: 'category' });
    expect(findRepeatContact(current, [point({ category: 'payment' })], 7)).toBeNull();
  });

  it('the window is inclusive of N days and excludes older or later contacts', () => {
    expect(findRepeatContact(current, [point({ at: at('2026-11-09T10:00:00Z') })], 7)).not.toBeNull();
    expect(findRepeatContact(current, [point({ at: at('2026-11-09T09:59:00Z') })], 7)).toBeNull();
    expect(findRepeatContact(current, [point({ at: at('2026-11-17T10:00:00Z') })], 7)).toBeNull();
    expect(findRepeatContact(current, [point({ eventId: 'e9' })], 7)).toBeNull();
  });

  it('a shared job counts across categories and wins over a category match', () => {
    const j = { ...current, jobIds: ['job1'] };
    const byCategory = point({ eventId: 'e1', caseId: 'x', at: at('2026-11-15T10:00:00Z') });
    const byJob = point({ eventId: 'e2', caseId: 'y', category: 'payment', jobIds: ['job1'], at: at('2026-11-12T10:00:00Z') });
    expect(findRepeatContact(j, [byCategory, byJob], 7)).toMatchObject({ reason: 'job', of: { caseId: 'y' } });
  });

  it('stores repeatOf on the case and one event per contact (idempotent)', async () => {
    const c = { id: 'b', requesterId: 'u1', category: 'booking', bookingId: null, bookingIds: [], repeatOfId: null, repeatReason: null };
    db.supportCase.findUnique.mockResolvedValue(c);
    db.supportCaseEvent.findFirst.mockResolvedValueOnce({ id: 'e9', createdAt: at('2026-11-16T10:00:00Z') });
    db.supportCase.findMany.mockResolvedValueOnce([
      { id: 'a', caseNumber: 'SC-A', category: 'booking', bookingId: null, bookingIds: [] },
      { id: 'b', caseNumber: 'SC-B', category: 'booking', bookingId: null, bookingIds: [] },
    ]);
    db.supportCaseEvent.findMany.mockResolvedValueOnce([{ id: 'e0', caseId: 'a', createdAt: at('2026-11-12T10:00:00Z') }]);
    const m = await detectRepeatContact('b', 'new');
    expect(m).toMatchObject({ reason: 'category', of: { caseId: 'a' } });
    expect(db.supportCase.update.mock.calls[0][0].data).toMatchObject({ repeatOfId: 'a', repeatReason: 'category' });
    const ev = db.supportCaseEvent.create.mock.calls[0][0].data;
    expect(ev).toMatchObject({ kind: 'repeat_contact', messageId: 'repeat:e9', data: { via: 'new', repeatOf: 'a' } });

    // The same contact event is never counted twice.
    jest.clearAllMocks();
    db.supportCase.findUnique.mockResolvedValue(c);
    db.supportCaseEvent.findFirst
      .mockResolvedValueOnce({ id: 'e9', createdAt: at('2026-11-16T10:00:00Z') })
      .mockResolvedValueOnce({ id: 'already' });
    expect(await detectRepeatContact('b', 'new')).toBeNull();
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
  });

  it('a customer without an account is not matched', async () => {
    db.supportCase.findUnique.mockResolvedValue({ id: 'b', requesterId: null });
    expect(await detectRepeatContact('b', 'new')).toBeNull();
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
  });

  it('a reopen within the window of the case own opening is a repeat on the same case', async () => {
    const c = { id: 'a', requesterId: 'u1', category: 'booking', bookingId: null, bookingIds: [], repeatOfId: null, repeatReason: null };
    db.supportCase.findUnique.mockResolvedValue(c);
    db.supportCaseEvent.findFirst.mockResolvedValueOnce({ id: 'e5', createdAt: at('2026-11-16T10:00:00Z') });
    db.supportCase.findMany.mockResolvedValueOnce([{ id: 'a', caseNumber: 'SC-A', category: 'booking', bookingId: null, bookingIds: [] }]);
    db.supportCaseEvent.findMany.mockResolvedValueOnce([{ id: 'e0', caseId: 'a', createdAt: at('2026-11-14T10:00:00Z') }]);
    await detectRepeatContact('a', 'reopen');
    const data = db.supportCase.update.mock.calls[0][0].data;
    expect(data.repeatOfId).toBeUndefined(); // no self link
    expect(data.repeatAt).toEqual(at('2026-11-16T10:00:00Z'));
    expect(db.supportCaseEvent.create.mock.calls[0][0].data.data).toMatchObject({ via: 'reopen' });
  });
});

describe('support report counts', () => {
  it('counts contacts, repeats and follow-up breaches per day, category and agent', () => {
    const cases = new Map([
      ['a', { category: 'booking', assigneeId: 'agent1' }],
      ['b', { category: 'payment', assigneeId: null }],
    ]);
    const ev = (caseId: string, kind: string, iso: string) => ({ caseId, kind, createdAt: at(iso) });
    const r = aggregateContacts(
      [
        ev('a', 'created', '2026-11-15T09:00:00Z'),
        ev('a', 'reopened', '2026-11-16T09:00:00Z'),
        ev('a', 'repeat_contact', '2026-11-16T09:00:01Z'),
        ev('b', 'created', '2026-11-16T10:00:00Z'),
        ev('b', 'follow_up_breach', '2026-11-16T12:00:00Z'),
        ev('zzz', 'created', '2026-11-16T10:00:00Z'), // another zone: not counted
        ev('a', 'created', '2026-11-30T10:00:00Z'), // outside the range
        ev('a', 'status', '2026-11-16T10:00:00Z'), // not a contact event
      ],
      cases,
      ['2026-11-15', '2026-11-16'],
    );
    expect(r.byDay['2026-11-15']).toEqual({ contacts: 1, repeatContacts: 0, followUpBreaches: 0 });
    expect(r.byDay['2026-11-16']).toEqual({ contacts: 2, repeatContacts: 1, followUpBreaches: 1 });
    expect(r.byCategory.get('booking')).toEqual({ contacts: 2, repeatContacts: 1, followUpBreaches: 0 });
    expect(r.byAgent.get('agent1')?.contacts).toBe(2);
    expect(r.byAgent.get('unassigned')).toEqual({ contacts: 1, repeatContacts: 0, followUpBreaches: 1 });
    expect(repeatRate({ contacts: 3, repeatContacts: 1, followUpBreaches: 0 })).toBe(33.3);
    expect(repeatRate({ contacts: 0, repeatContacts: 0, followUpBreaches: 0 })).toBeNull();
  });
});

describe('KPI breach test uses the per-priority targets', () => {
  const targets = {
    urgent: { firstReplyMinutes: 5, resolutionMinutes: 120 },
    high: { firstReplyMinutes: 10, resolutionMinutes: 480 },
    normal: { firstReplyMinutes: 15, resolutionMinutes: 1440 },
    low: { firstReplyMinutes: 60, resolutionMinutes: 2880 },
  };
  const base = {
    createdAt: at('2026-11-16T08:00:00Z'), priority: 'normal', firstResponseAt: null, resolvedAt: null,
    firstResponseDueAt: null, resolutionDueAt: null,
  };

  it('uses the stored due times when present', () => {
    const c = { ...base, firstResponseAt: at('2026-11-16T08:20:00Z'), firstResponseDueAt: at('2026-11-16T08:15:00Z'), resolvedAt: at('2026-11-16T09:00:00Z'), resolutionDueAt: at('2026-11-17T08:00:00Z') };
    expect(caseSlaBreached(c, NOW, targets)).toBe(true);
    expect(caseSlaBreached({ ...c, firstResponseAt: at('2026-11-16T08:10:00Z') }, NOW, targets)).toBe(false);
  });

  it('falls back to the priority target, not one single target, for older cases', () => {
    // 30 minutes to the first reply: late for urgent (5) and normal (15), fine for low (60).
    const replied = { ...base, firstResponseAt: at('2026-11-16T08:30:00Z'), resolvedAt: at('2026-11-16T08:40:00Z') };
    expect(caseSlaBreached({ ...replied, priority: 'urgent' }, NOW, targets)).toBe(true);
    expect(caseSlaBreached({ ...replied, priority: 'low' }, NOW, targets)).toBe(false);
  });

  it('an open case counts once past a target; a paused resolution is not late', () => {
    const opened = (iso: string, over: Record<string, unknown> = {}) => ({
      ...base, createdAt: at(iso), firstResponseAt: new Date(at(iso).getTime() + 5 * 60_000), ...over,
    });
    expect(caseSlaBreached(opened('2026-11-14T08:00:00Z'), NOW, targets)).toBe(true);
    expect(caseSlaBreached(opened('2026-11-14T08:00:00Z', { pausedAt: at('2026-11-14T09:00:00Z') }), NOW, targets)).toBe(false);
    expect(caseSlaBreached(opened('2026-11-16T09:50:00Z'), NOW, targets)).toBe(false);
    expect(caseSlaBreached(opened('2026-11-16T09:50:00Z', { firstResponseBreachedAt: NOW }), NOW, targets)).toBe(true);
  });
});
