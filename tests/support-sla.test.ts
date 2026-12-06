// P2-SUP-2: support-hours due times, pause, breach marking, first response, CSAT.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    supportCase: { findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    supportCaseEvent: { create: jest.fn() },
    staffAccess: { findMany: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn() },
}));

import { unset } from '@app/utils/unset';
import prisma from '@app/shared/prisma';
import { notificationService } from '@app/modules/notifications/notification.service';
import {
  DEFAULT_HOURS,
  addBusinessMinutes,
  businessMinutesBetween,
  raisePriority,
  renderTemplate,
  slaOf,
} from '@app/modules/supportCases/supportCase.sla';
import { runSlaSweep } from '@app/modules/supportCases/supportCase.sweep';
import { markFirstResponse } from '@app/modules/supportCases/supportCase.response';
import { supportQualityServices } from '@app/modules/supportCases/supportCase.quality';

const db = prisma as any;
const at = (s: string) => new Date(s);

describe('business hours', () => {
  it('adds minutes inside the window', () => {
    expect(addBusinessMinutes(at('2026-11-14T09:00:00Z'), 15, DEFAULT_HOURS)).toEqual(at('2026-11-14T09:15:00Z'));
  });
  it('rolls over the night to the next opening', () => {
    // 19:50 + 15 min: 10 min today, 5 min from 08:00 next day
    expect(addBusinessMinutes(at('2026-11-14T19:50:00Z'), 15, DEFAULT_HOURS)).toEqual(at('2026-11-15T08:05:00Z'));
  });
  it('starts a case created at night at the next opening', () => {
    expect(addBusinessMinutes(at('2026-11-14T23:00:00Z'), 15, DEFAULT_HOURS)).toEqual(at('2026-11-15T08:15:00Z'));
    expect(addBusinessMinutes(at('2026-11-14T03:00:00Z'), 15, DEFAULT_HOURS)).toEqual(at('2026-11-14T08:15:00Z'));
  });
  it('24 hours of target spans two support days', () => {
    expect(addBusinessMinutes(at('2026-11-14T08:00:00Z'), 24 * 60, DEFAULT_HOURS)).toEqual(at('2026-11-15T20:00:00Z'));
  });
  it('counts only support minutes between two instants', () => {
    expect(businessMinutesBetween(at('2026-11-14T18:00:00Z'), at('2026-11-15T09:00:00Z'), DEFAULT_HOURS)).toBe(120 + 60);
    expect(businessMinutesBetween(at('2026-11-14T21:00:00Z'), at('2026-11-15T05:00:00Z'), DEFAULT_HOURS)).toBe(0);
  });
  it('pause: due time shifts by the paused support minutes on resume', () => {
    const due = at('2026-11-14T09:00:00Z');
    const paused = businessMinutesBetween(at('2026-11-14T19:00:00Z'), at('2026-11-15T09:00:00Z'), DEFAULT_HOURS);
    expect(paused).toBe(120);
    expect(addBusinessMinutes(due, paused, DEFAULT_HOURS)).toEqual(at('2026-11-14T11:00:00Z'));
  });
});

describe('sla state helpers', () => {
  const base = {
    status: 'new', firstResponseAt: null, resolvedAt: null,
    firstResponseDueAt: at('2026-11-14T10:00:00Z'), resolutionDueAt: at('2026-11-15T10:00:00Z'),
    firstResponseBreachedAt: null, resolutionBreachedAt: null, pausedAt: null, pausedMinutes: 0,
  };
  it('reports due_soon, ok and breached', () => {
    expect(slaOf(base, at('2026-11-14T09:30:00Z')).state).toBe('due_soon');
    expect(slaOf(base, at('2026-11-14T08:00:00Z')).state).toBe('ok');
    expect(slaOf({ ...base, firstResponseBreachedAt: at('2026-11-14T10:01:00Z') }, at('2026-11-14T11:00:00Z')).state).toBe('breached');
  });
  it('is never due soon while paused', () => {
    expect(slaOf({ ...base, status: 'awaiting', firstResponseAt: at('2026-11-14T08:30:00Z'), resolutionDueAt: at('2026-11-14T10:00:00Z'), pausedAt: at('2026-11-14T09:00:00Z') }, at('2026-11-14T09:30:00Z')).state).toBe('ok');
  });
  it('raises priority one step, capped at urgent', () => {
    expect(raisePriority('normal')).toBe('high');
    expect(raisePriority('urgent')).toBe('urgent');
  });
  it('renders placeholders and lists the missing ones', () => {
    expect(renderTemplate('Hi {customerName}, job {jobNumber}', { customerName: 'Ama', jobNumber: 'J1' }).text).toBe('Hi Ama, job J1');
    expect(renderTemplate('Hi {customerName}, job {jobNumber}', { customerName: 'Ama' })).toEqual({
      text: 'Hi Ama, job {jobNumber}', missing: ['jobNumber'],
    });
  });
});

describe('breach sweep', () => {
  beforeEach(() => {
    db.staffAccess.findMany.mockResolvedValue([{ userId: 'cxs1' }]);
    db.supportCaseEvent.create.mockResolvedValue({});
  });
  it('marks a first-response breach once, raises priority, writes event, notifies CXS', async () => {
    db.supportCase.findMany
      .mockResolvedValueOnce([{ id: 'c1', caseNumber: 'SC-1', priority: 'normal' }])
      .mockResolvedValueOnce([]);
    db.supportCase.updateMany.mockResolvedValueOnce({ count: 1 });
    expect(await runSlaSweep(at('2026-11-14T10:00:00Z'))).toBe(1);
    const call = db.supportCase.updateMany.mock.calls[0][0];
    expect(call.where.AND).toContainEqual(unset('firstResponseBreachedAt'));
    expect(call.where.AND).not.toContainEqual(unset('pausedAt')); // first-reply clock never pauses (CD-82)
    expect(call.data.priority).toBe('high');
    expect(db.supportCaseEvent.create).toHaveBeenCalledTimes(1);
    expect(notificationService.createNotificationForUsers).toHaveBeenCalledWith(
      ['cxs1'], expect.objectContaining({ type: 'sla_breach' }),
    );
  });
  it('does nothing when another pod already marked it', async () => {
    db.supportCase.findMany
      .mockResolvedValueOnce([{ id: 'c1', caseNumber: 'SC-1', priority: 'urgent' }])
      .mockResolvedValueOnce([]);
    db.supportCase.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await runSlaSweep()).toBe(0);
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
    expect(notificationService.createNotificationForUsers).not.toHaveBeenCalled();
  });
  it('selects only unpaused open cases that are due', async () => {
    db.supportCase.findMany.mockResolvedValue([]);
    await runSlaSweep(at('2026-11-14T10:00:00Z'));
    const where = db.supportCase.findMany.mock.calls[0][0].where;
    expect(where.AND).not.toContainEqual(unset('pausedAt'));
    expect(where.AND).toContainEqual(unset('firstResponseAt'));
    expect(where.firstResponseDueAt).toEqual({ lte: at('2026-11-14T10:00:00Z') });
  });
});

describe('first response', () => {
  it('first staff message marks the open case and writes an event; the loser of a race writes nothing', async () => {
    db.supportCase.findMany.mockResolvedValue([{ id: 'c1' }]);
    db.supportCase.updateMany.mockResolvedValueOnce({ count: 1 });
    expect(await markFirstResponse({ chatId: 'chat1' }, 'chat')).toBe(1);
    expect(db.supportCase.findMany.mock.calls[0][0].where).toMatchObject({ chatId: 'chat1', AND: [unset('firstResponseAt')] });
    expect(db.supportCaseEvent.create).toHaveBeenCalledTimes(1);

    db.supportCaseEvent.create.mockClear();
    db.supportCase.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await markFirstResponse({ chatId: 'chat1' }, 'chat')).toBe(0);
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
  });
  it('never throws', async () => {
    db.supportCase.findMany.mockRejectedValue(new Error('db down'));
    expect(await markFirstResponse({ chatId: 'chat1' }, 'chat')).toBe(0);
  });
});

describe('CSAT', () => {
  const now = at('2026-11-14T12:00:00Z');
  const resolved = (extra: object = {}) => ({
    id: 'c1', status: 'resolved', resolvedAt: at('2026-11-12T12:00:00Z'), closedAt: null, csatScore: null, ...extra,
  });
  it('saves once for the requester', async () => {
    db.supportCase.findFirst.mockResolvedValue(resolved());
    db.supportCase.updateMany.mockResolvedValue({ count: 1 });
    const r = await supportQualityServices.submitCsat('u1', 'c1', { score: 5 }, now);
    expect(r.csatScore).toBe(5);
    expect(db.supportCase.findFirst.mock.calls[0][0].where).toEqual({ id: 'c1', requesterId: 'u1' });
    expect(db.supportCase.updateMany.mock.calls[0][0].where).toMatchObject({ requesterId: 'u1', AND: [unset('csatScore')] });
  });
  it('is 404 for someone else, 409 when already rated', async () => {
    db.supportCase.findFirst.mockResolvedValue(null);
    await expect(supportQualityServices.submitCsat('u2', 'c1', { score: 4 }, now)).rejects.toMatchObject({ statusCode: 404 });
    db.supportCase.findFirst.mockResolvedValue(resolved({ csatScore: 3 }));
    await expect(supportQualityServices.submitCsat('u1', 'c1', { score: 4 }, now)).rejects.toMatchObject({ statusCode: 409 });
  });
  it('is refused for an open case and after 7 days', async () => {
    db.supportCase.findFirst.mockResolvedValue(resolved({ status: 'investigating' }));
    await expect(supportQualityServices.submitCsat('u1', 'c1', { score: 4 }, now)).rejects.toMatchObject({ statusCode: 400 });
    db.supportCase.findFirst.mockResolvedValue(resolved({ resolvedAt: at('2026-11-01T12:00:00Z') }));
    await expect(supportQualityServices.submitCsat('u1', 'c1', { score: 4 }, now)).rejects.toMatchObject({ statusCode: 400 });
  });
  it('loses a race with 409', async () => {
    db.supportCase.findFirst.mockResolvedValue(resolved());
    db.supportCase.updateMany.mockResolvedValue({ count: 0 });
    await expect(supportQualityServices.submitCsat('u1', 'c1', { score: 4 }, now)).rejects.toMatchObject({ statusCode: 409 });
  });
});
