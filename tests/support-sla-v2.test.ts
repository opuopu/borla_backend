// P2-SUP-4: per-priority targets, resolution-only pause, first-reply rule,
// out-of-hours acknowledgement (CD-78, CD-79, CD-81, CD-82).
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    supportCase: { findMany: jest.fn(), updateMany: jest.fn() },
    supportCaseEvent: { create: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUser: jest.fn() },
}));
jest.mock('@app/modules/supportCases/supportCase.slaConfig', () => ({
  loadHours: jest.fn().mockResolvedValue({ startMin: 480, endMin: 1200 }),
}));

import { unset } from '@app/utils/unset';
import prisma from '@app/shared/prisma';
import { notificationService } from '@app/modules/notifications/notification.service';
import { SETTINGS } from '@app/modules/settings/settings.constants';
import { CASE_TRANSITIONS, OPEN_STATUSES } from '@app/modules/supportCases/supportCase.constants';
import {
  DEFAULT_HOURS,
  SlaTargets,
  autoAckText,
  clockChange,
  dueTimesFor,
  isMeaningfulReply,
  isReopen,
  isStaffedAt,
  nextStaffedAt,
  slaOf,
  slaTargetFor,
} from '@app/modules/supportCases/supportCase.sla';
import { acknowledgeOutOfHours, markFirstResponse } from '@app/modules/supportCases/supportCase.response';

const db = prisma as any;
const at = (s: string) => new Date(s);
const H = DEFAULT_HOURS;

const targets: SlaTargets = {
  urgent: { firstReplyMinutes: 5, resolutionMinutes: 120 },
  high: { firstReplyMinutes: 10, resolutionMinutes: 480 },
  normal: { firstReplyMinutes: 15, resolutionMinutes: 1440 },
  low: { firstReplyMinutes: 60, resolutionMinutes: 2880 },
};

describe('settings registry defaults', () => {
  it('carry the CD-78 targets and an institutional profile that is off', () => {
    const d = (k: keyof typeof SETTINGS) => SETTINGS[k].default;
    expect([
      d('support.sla.urgent.firstReplyMinutes'), d('support.sla.urgent.resolutionMinutes'),
      d('support.sla.high.firstReplyMinutes'), d('support.sla.high.resolutionMinutes'),
      d('support.sla.normal.firstReplyMinutes'), d('support.sla.normal.resolutionMinutes'),
      d('support.sla.low.firstReplyMinutes'), d('support.sla.low.resolutionMinutes'),
    ]).toEqual([5, 120, 10, 480, 15, 1440, 60, 2880]);
    expect(d('support.sla.institutional.enabled')).toBe(false);
  });
});

describe('per-priority targets', () => {
  it('picks the target by priority and falls back to normal', () => {
    expect(slaTargetFor('urgent', targets).firstReplyMinutes).toBe(5);
    expect(slaTargetFor('low', targets).resolutionMinutes).toBe(2880);
    expect(slaTargetFor('weird', targets)).toEqual(targets.normal);
  });
  it('institutional replaces Normal only, and only when provided and the case carries it', () => {
    const inst = { firstReplyMinutes: 10, resolutionMinutes: 480 };
    expect(slaTargetFor('normal', targets, { profile: 'institutional', institutional: inst })).toEqual(inst);
    expect(slaTargetFor('normal', targets, { profile: 'institutional', institutional: null })).toEqual(targets.normal);
    expect(slaTargetFor('normal', targets, { profile: null, institutional: inst })).toEqual(targets.normal);
    expect(slaTargetFor('high', targets, { profile: 'institutional', institutional: inst })).toEqual(targets.high);
  });
  it('counts due times in support hours', () => {
    const d = dueTimesFor(at('2026-11-14T19:58:00Z'), 'urgent', targets, H);
    expect(d.firstResponseDueAt).toEqual(at('2026-11-15T08:03:00Z'));
    expect(d.resolutionDueAt).toEqual(at('2026-11-15T09:58:00Z'));
  });
});

describe('pause: resolution clock only', () => {
  const base = {
    category: 'booking', pausedAt: null as Date | null, pausedMinutes: 0,
    resolutionDueAt: at('2026-11-14T12:00:00Z'),
  };
  it('awaiting (customer) starts the pause; awaiting_internal does not', () => {
    const now = at('2026-11-14T09:00:00Z');
    expect(clockChange(base, 'investigating', 'awaiting', now, H)).toEqual({ pausedAt: now });
    expect(clockChange(base, 'investigating', 'awaiting_internal', now, H)).toEqual({});
    expect(clockChange(base, 'investigating', 'escalated', now, H)).toEqual({});
  });
  it('a safety case never pauses', () => {
    expect(clockChange({ ...base, category: 'safety' }, 'investigating', 'awaiting', at('2026-11-14T09:00:00Z'), H)).toEqual({});
  });
  it('resume shifts only the resolution due time and adds to the paused total', () => {
    const r = clockChange(
      { ...base, pausedAt: at('2026-11-14T09:00:00Z'), pausedMinutes: 30 },
      'awaiting', 'investigating', at('2026-11-14T10:00:00Z'), H,
    );
    expect(r).toEqual({ pausedAt: null, pausedMinutes: 90, resolutionDueAt: at('2026-11-14T13:00:00Z') });
    expect(r).not.toHaveProperty('firstResponseDueAt');
  });
  it('moving from awaiting to awaiting_internal resumes the clock', () => {
    const r = clockChange(
      { ...base, pausedAt: at('2026-11-14T09:00:00Z') }, 'awaiting', 'awaiting_internal', at('2026-11-14T09:20:00Z'), H,
    );
    expect(r.pausedAt).toBeNull();
    expect(r.pausedMinutes).toBe(20);
  });
  it('first-reply clock still reads as due soon while the case is paused', () => {
    const c = {
      status: 'awaiting', firstResponseAt: null, resolvedAt: null,
      firstResponseDueAt: at('2026-11-14T10:00:00Z'), resolutionDueAt: at('2026-11-15T10:00:00Z'),
      firstResponseBreachedAt: null, resolutionBreachedAt: null, pausedAt: at('2026-11-14T09:00:00Z'), pausedMinutes: 0,
    };
    expect(slaOf(c, at('2026-11-14T09:30:00Z')).state).toBe('due_soon');
  });
});

describe('statuses', () => {
  it('has the two new open statuses and a reopen path that keeps the case', () => {
    expect(OPEN_STATUSES).toEqual(expect.arrayContaining(['awaiting_internal', 'escalated']));
    expect(CASE_TRANSITIONS.resolved).toEqual(expect.arrayContaining(['assigned', 'investigating']));
    expect(CASE_TRANSITIONS.closed).toEqual([]);
    expect(isReopen('resolved', 'investigating')).toBe(true);
    expect(isReopen('resolved', 'closed')).toBe(false);
    expect(isReopen('investigating', 'resolved')).toBe(false);
  });
});

describe('first reply rule', () => {
  beforeEach(() => jest.clearAllMocks());
  it('only a human reply with content is meaningful', () => {
    expect(isMeaningfulReply({ text: 'Hello, we are checking.' })).toBe(true);
    expect(isMeaningfulReply({ text: '  ', hasImages: true })).toBe(true);
    expect(isMeaningfulReply({ text: '   ' })).toBe(false);
    expect(isMeaningfulReply({})).toBe(false);
    expect(isMeaningfulReply({ text: 'We received your case', automated: true })).toBe(false);
  });
  it('an empty or automated reply does not touch the case', async () => {
    expect(await markFirstResponse({ chatId: 'c' }, 'chat', new Date(), { text: '' })).toBe(0);
    expect(await markFirstResponse({ chatId: 'c' }, 'chat', new Date(), { text: 'auto', automated: true })).toBe(0);
    expect(db.supportCase.findMany).not.toHaveBeenCalled();
  });
  it('a meaningful reply marks the open case once', async () => {
    db.supportCase.findMany.mockResolvedValue([{ id: 'c1' }]);
    db.supportCase.updateMany.mockResolvedValue({ count: 1 });
    expect(await markFirstResponse({ chatId: 'c' }, 'chat', new Date(), { text: 'Hi' })).toBe(1);
    const where = db.supportCase.findMany.mock.calls[0][0].where;
    expect(where.AND).toContainEqual(unset('firstResponseAt'));
    expect(where.status.in).toEqual(expect.arrayContaining(['awaiting_internal', 'escalated']));
  });
});

describe('out-of-hours acknowledgement', () => {
  beforeEach(() => jest.clearAllMocks());
  it('computes the next staffed time', () => {
    expect(nextStaffedAt(at('2026-11-14T22:00:00Z'), H)).toEqual(at('2026-11-15T08:00:00Z'));
    expect(nextStaffedAt(at('2026-11-14T03:00:00Z'), H)).toEqual(at('2026-11-14T08:00:00Z'));
    expect(isStaffedAt(at('2026-11-14T12:00:00Z'), H)).toBe(true);
    expect(isStaffedAt(at('2026-11-14T20:00:00Z'), H)).toBe(false);
  });
  it('text names the case and the return time', () => {
    const t = autoAckText('SC-1', at('2026-11-15T08:00:00Z'), H);
    expect(t).toContain('SC-1');
    expect(t).toContain('08:00 Ghana time on 2026-11-15');
  });
  it('sends an event and a notification at night and never touches first response', async () => {
    db.supportCaseEvent.create.mockResolvedValue({});
    const sent = await acknowledgeOutOfHours({ id: 'c1', caseNumber: 'SC-1', requesterId: 'u1' }, at('2026-11-14T22:00:00Z'));
    expect(sent).toBe(true);
    expect(db.supportCaseEvent.create.mock.calls[0][0].data.kind).toBe('auto_ack');
    expect(notificationService.createNotificationForUser).toHaveBeenCalledTimes(1);
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
  });
  it('sends nothing during support hours', async () => {
    expect(await acknowledgeOutOfHours({ id: 'c1', caseNumber: 'SC-1', requesterId: 'u1' }, at('2026-11-14T12:00:00Z'))).toBe(false);
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
  });
});
