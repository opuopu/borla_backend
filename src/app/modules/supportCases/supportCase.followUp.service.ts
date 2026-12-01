// P2-SUP-14 (CD-90, BB-13): follow-up deadlines (set, clear, breach sweep) and
// repeat-contact detection. Rules are pure and live in supportCase.followUp.ts.
import { unset } from '../../utils/unset';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { Access } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { notificationService } from '../notifications/notification.service';
import { getSetting } from '../settings/settings.service';
import { CASE_EVENT, OPEN_STATUSES } from './supportCase.constants';
import {
  CLEARED_FOLLOW_UP,
  FOLLOW_UP_DEFAULTS,
  FollowUpTargets,
  REPEAT_WINDOW_DEFAULT_DAYS,
  chooseFollowUpDue,
  contactPointOf,
  findRepeatContact,
  followUpMoveAction,
  followUpSettingKey,
  repeatEventKey,
} from './supportCase.followUp';
import { loadHours } from './supportCase.slaConfig';
import { SLA_PRIORITIES } from './supportCase.sla';
import { loadCase } from './supportCase.service';
import { cxSupervisors } from './supportCase.tasks.service';

type Actor = { userId: string; role: string; ip?: string | null };

const event = (caseId: string, kind: string, text: string | null, data: Record<string, unknown>, actor?: Actor | null) =>
  prisma.supportCaseEvent.create({
    data: {
      caseId,
      kind,
      actorId: actor?.userId ?? null,
      actorRole: actor?.role ?? null,
      text,
      data: data as never,
    },
  });

/** Targets by priority from settings; throws when one cannot be read (callers decide the fallback). */
export const loadFollowUpTargets = async (): Promise<FollowUpTargets> => {
  const values = await Promise.all(SLA_PRIORITIES.map(p => getSetting(followUpSettingKey(p))));
  const out = { ...FOLLOW_UP_DEFAULTS };
  SLA_PRIORITIES.forEach((p, i) => {
    const n = Number(values[i]);
    if (!Number.isFinite(n) || n < 1) throw new Error(`Follow-up target ${p} is not set`);
    out[p] = Math.round(n);
  });
  return out;
};

// ---- status moves ------------------------------------------------------------------

/**
 * Follow-up fields for a status move (merged into the move's single conditional update):
 * a move into `awaiting` (customer, rider or provider) sets the target follow-up from now;
 * any other move clears an existing one. Settings that cannot be read leave the follow-up
 * cleared rather than blocking the move.
 */
export const followUpPatchForMove = async (
  c: { priority: string; followUpDueAt?: Date | null },
  to: string,
  now: Date,
): Promise<{ patch: Record<string, unknown>; action: 'set' | 'clear' | 'none'; dueAt?: Date }> => {
  const action = followUpMoveAction(to, !!c.followUpDueAt);
  if (action === 'none') return { patch: {}, action };
  if (action === 'set') {
    try {
      const [targets, hours] = await Promise.all([loadFollowUpTargets(), loadHours()]);
      const choice = chooseFollowUpDue(now, c.priority, targets, hours);
      if (choice.ok) {
        return {
          patch: {
            followUpDueAt: choice.dueAt,
            followUpSetAt: now,
            followUpSetById: null,
            followUpNote: null,
            followUpBreachedAt: null,
          },
          action,
          dueAt: choice.dueAt,
        };
      }
    } catch (e) {
      console.error('Follow-up target not set:', describeError(e));
    }
    return c.followUpDueAt ? { patch: { ...CLEARED_FOLLOW_UP }, action: 'clear' } : { patch: {}, action: 'none' };
  }
  return { patch: { ...CLEARED_FOLLOW_UP }, action };
};

/** Case event for what a status move did to the follow-up; never throws. */
export const recordFollowUpMove = async (
  caseId: string,
  moved: { action: 'set' | 'clear' | 'none'; dueAt?: Date },
  to: string,
) => {
  if (moved.action === 'none') return;
  try {
    if (moved.action === 'set') {
      await event(caseId, CASE_EVENT.followUpSet, null, { dueAt: moved.dueAt?.toISOString(), custom: false, source: 'status_move', to });
    } else {
      await event(caseId, CASE_EVENT.followUpCleared, null, { reason: 'status_move', to });
    }
  } catch (e) {
    console.error('Follow-up event not written:', describeError(e));
  }
};

// ---- agent actions -------------------------------------------------------------------

/** An agent promises a follow-up: the target by priority, or an earlier custom time. */
const setFollowUp = async (
  id: string,
  input: { dueAt?: string | Date | null; note?: string | null },
  actor: Actor,
  access: Access,
) => {
  const c = await loadCase(id, access);
  if (!(OPEN_STATUSES as string[]).includes(c.status)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Only an open case can have a follow-up');
  }
  let targets: FollowUpTargets;
  try {
    targets = await loadFollowUpTargets();
  } catch (e) {
    console.error('Follow-up targets not read:', describeError(e));
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Follow-up targets are not available; try again');
  }
  const now = new Date();
  const choice = chooseFollowUpDue(now, c.priority, targets, await loadHours(), input.dueAt ? new Date(input.dueAt) : null);
  if (!choice.ok) throw new AppError(httpStatus.BAD_REQUEST, choice.message, '', choice.code);

  const res = await prisma.supportCase.updateMany({
    where: { id, status: { in: OPEN_STATUSES } },
    data: {
      followUpDueAt: choice.dueAt,
      followUpSetAt: now,
      followUpSetById: actor.userId,
      followUpNote: input.note ?? null,
      followUpBreachedAt: null,
    },
  });
  if (res.count === 0) throw new AppError(httpStatus.CONFLICT, 'Case changed at the same time; reload');
  await event(
    id,
    CASE_EVENT.followUpSet,
    input.note ?? null,
    { dueAt: choice.dueAt.toISOString(), custom: choice.custom, source: 'agent', previousDueAt: c.followUpDueAt?.toISOString() ?? null },
    actor,
  );
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action: 'support.case_follow_up',
    entityType: 'support_case',
    entityId: id,
    before: { followUpDueAt: c.followUpDueAt ?? null },
    after: { followUpDueAt: choice.dueAt, custom: choice.custom }, // the note text is not in the audit
    ip: actor.ip,
  });
  return loadCase(id, access);
};

/** An agent drops the follow-up (it was set by mistake or handled another way). */
const cancelFollowUp = async (id: string, note: string | undefined, actor: Actor, access: Access) => {
  const c = await loadCase(id, access);
  if (!c.followUpDueAt) return c;
  const res = await prisma.supportCase.updateMany({
    where: { id, followUpDueAt: { not: null } },
    data: { ...CLEARED_FOLLOW_UP },
  });
  if (res.count === 1) {
    await event(id, CASE_EVENT.followUpCleared, note ?? null, { reason: 'agent' }, actor);
    await audit.record({
      actorId: actor.userId,
      actorRole: actor.role,
      actorProfiles: access.profiles,
      action: 'support.case_follow_up_cancel',
      entityType: 'support_case',
      entityId: id,
      before: { followUpDueAt: c.followUpDueAt },
      after: { followUpDueAt: null },
      ip: actor.ip,
    });
  }
  return loadCase(id, access);
};

/**
 * A customer-facing staff reply (chat message, email, call) clears the follow-up of the
 * open case(s) it belongs to. Never throws: a failure must not break sending the reply.
 */
export const clearFollowUpOnReply = async (
  match: { chatId?: string; caseId?: string },
  source: 'chat' | 'email' | 'call',
): Promise<number> => {
  try {
    if (!match.chatId && !match.caseId) return 0;
    const cases = await prisma.supportCase.findMany({
      where: {
        ...(match.caseId ? { id: match.caseId } : { chatId: match.chatId }),
        status: { in: OPEN_STATUSES },
        followUpDueAt: { not: null },
      },
      select: { id: true },
      take: 5,
    });
    let cleared = 0;
    for (const c of cases) {
      const res = await prisma.supportCase.updateMany({
        where: { id: c.id, followUpDueAt: { not: null } },
        data: { ...CLEARED_FOLLOW_UP },
      });
      if (res.count === 1) {
        cleared++;
        await event(c.id, CASE_EVENT.followUpCleared, null, { reason: 'staff_reply', source });
      }
    }
    return cleared;
  } catch (e) {
    console.error('Follow-up clearing failed:', describeError(e));
    return 0;
  }
};

// ---- breach sweep --------------------------------------------------------------------

const notifyBreach = async (
  c: { id: string; caseNumber: string; assigneeId: string | null; priority: string },
  dueAt: Date,
) => {
  const data = { caseId: c.id, caseNumber: c.caseNumber, priority: c.priority, followUpDueAt: dueAt.toISOString() };
  const base = { type: 'support_follow_up_breach', title: 'Support follow-up overdue' } as const;
  // The case owner first, then the CX Supervisors.
  if (c.assigneeId) {
    await notificationService.createNotificationForUsers([c.assigneeId], {
      ...base,
      message: `The follow-up on your case ${c.caseNumber} is overdue.`,
      data,
    } as never);
  }
  const supervisors = (await cxSupervisors()).filter(u => u !== c.assigneeId);
  if (supervisors.length) {
    await notificationService.createNotificationForUsers(supervisors, {
      ...base,
      message: `The follow-up on case ${c.caseNumber} is overdue${c.assigneeId ? '' : ' and the case has no owner'}.`,
      data,
    } as never);
  }
};

/** Marks overdue follow-ups once each (conditional update, safe on every pod); returns how many were marked. */
export const runFollowUpSweep = async (now = new Date()) => {
  const due = await prisma.supportCase.findMany({
    where: {
      status: { in: OPEN_STATUSES },
      followUpDueAt: { lte: now },
      AND: [unset('followUpBreachedAt')],
    },
    select: { id: true, caseNumber: true, assigneeId: true, priority: true, followUpDueAt: true },
    take: 200,
  });
  let marked = 0;
  for (const c of due) {
    if (!c.followUpDueAt) continue;
    // Only the follow-up that was read: a reply or a new follow-up in between wins.
    const res = await prisma.supportCase.updateMany({
      where: { id: c.id, AND: [unset('followUpBreachedAt')], followUpDueAt: c.followUpDueAt, status: { in: OPEN_STATUSES } },
      data: { followUpBreachedAt: now },
    });
    if (res.count !== 1) continue;
    marked++;
    await event(c.id, CASE_EVENT.followUpBreach, null, { dueAt: c.followUpDueAt.toISOString(), assigneeId: c.assigneeId });
    try {
      await notifyBreach(c, c.followUpDueAt);
    } catch (e) {
      console.error('Follow-up breach notification failed:', describeError(e));
    }
  }
  return marked;
};

// ---- repeat contact --------------------------------------------------------------------

const windowDays = async () => {
  try {
    const v = Number(await getSetting('support.repeatContact.windowDays'));
    return v > 0 ? v : REPEAT_WINDOW_DEFAULT_DAYS;
  } catch (e) {
    console.error('Repeat contact window not read:', describeError(e));
    return REPEAT_WINDOW_DEFAULT_DAYS;
  }
};

/**
 * Repeat check for the contact just made on a case: `new` (the case was opened) or
 * `reopen`. A customer without an account cannot be matched, so nothing is stored.
 * Stores `repeatOf` on the case and one `repeat_contact` event per contact event.
 */
export const detectRepeatContact = async (caseId: string, via: 'new' | 'reopen') => {
  const c = await prisma.supportCase.findUnique({ where: { id: caseId } });
  if (!c || !c.requesterId) return null;
  const own = await prisma.supportCaseEvent.findFirst({
    where: { caseId, kind: via === 'new' ? CASE_EVENT.created : CASE_EVENT.reopened },
    orderBy: { createdAt: 'desc' },
    select: { id: true, createdAt: true },
  });
  if (!own) return null;
  const key = repeatEventKey(own.id);
  if (await prisma.supportCaseEvent.findFirst({ where: { messageId: key }, select: { id: true } })) return null;

  const days = await windowDays();
  const since = new Date(own.createdAt.getTime() - days * 86_400_000);
  const cases = await prisma.supportCase.findMany({
    where: { requesterId: c.requesterId, AND: [unset('mergedIntoId')] },
    select: { id: true, caseNumber: true, category: true, bookingId: true, bookingIds: true },
    take: 200,
  });
  if (!cases.length) return null;
  const byId = new Map(cases.map(x => [x.id, x]));
  const events = await prisma.supportCaseEvent.findMany({
    where: {
      caseId: { in: cases.map(x => x.id) },
      kind: { in: [CASE_EVENT.created, CASE_EVENT.reopened] },
      createdAt: { gte: since, lt: own.createdAt },
    },
    select: { id: true, caseId: true, createdAt: true },
    take: 500,
  });
  const prior = events.flatMap(e => {
    const pc = byId.get(e.caseId);
    return pc ? [contactPointOf(pc, e.id, e.createdAt)] : [];
  });
  const match = findRepeatContact(contactPointOf(c, own.id, own.createdAt), prior, days);
  if (!match) return null;

  const earlier = byId.get(match.of.caseId);
  const sameCase = match.of.caseId === c.id;
  await prisma.supportCase.update({
    where: { id: c.id },
    data: {
      repeatAt: own.createdAt,
      ...(!sameCase && !c.repeatOfId ? { repeatOfId: match.of.caseId } : {}),
      ...(!c.repeatReason ? { repeatReason: match.reason } : {}),
    },
  });
  await prisma.supportCaseEvent.create({
    data: {
      caseId: c.id,
      kind: CASE_EVENT.repeatContact,
      messageId: key,
      data: {
        via,
        reason: match.reason,
        repeatOf: match.of.caseId,
        repeatOfCaseNumber: earlier?.caseNumber ?? null,
        windowDays: days,
      } as never,
    },
  });
  return match;
};

/** Best effort: a failed repeat check never fails opening or reopening a case. */
export const detectRepeatContactSafe = async (caseId: string, via: 'new' | 'reopen') => {
  try {
    return await detectRepeatContact(caseId, via);
  } catch (e) {
    console.error('Repeat contact detection failed:', describeError(e));
    return null;
  }
};

export const supportFollowUpServices = { setFollowUp, cancelFollowUp };
