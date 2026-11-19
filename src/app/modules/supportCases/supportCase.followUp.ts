// P2-SUP-14 (CD-90, BB-13): follow-up deadlines and repeat-contact rules. Pure
// functions only (no database); the service is supportCase.followUp.service.ts.
//
// Follow-up deadline: set when an agent promises a follow-up or a case goes to
// `awaiting`; the target is minutes in support hours by priority (settings), the
// agent may set an earlier time. Cleared by a customer-facing staff reply or any
// status move (a move into `awaiting` then sets a fresh one).
//
// Repeat contact: a contact is a new case or a reopen by the same customer. It is a
// repeat when an earlier contact lies within the window on the same category or on
// a linked job.
import { OPEN_STATUSES } from './supportCase.constants';
import { linkedJobIdsOf } from './supportCase.masking';
import {
  DUE_SOON_MINUTES,
  SLA_PRIORITIES,
  SlaPriority,
  SupportHours,
  addBusinessMinutes,
} from './supportCase.sla';

const MIN = 60_000;
const DAY = 86_400_000;

// ---- follow-up deadline ---------------------------------------------------------

/** Support-hour minutes by priority. */
export type FollowUpTargets = Record<SlaPriority, number>;

export const FOLLOW_UP_DEFAULTS: FollowUpTargets = { urgent: 60, high: 240, normal: 1440, low: 2880 };

export const followUpSettingKey = (p: SlaPriority) => `support.followUp.${p}Minutes` as const;

export const followUpTargetMinutes = (priority: string, targets: FollowUpTargets): number => {
  const p: SlaPriority = (SLA_PRIORITIES as readonly string[]).includes(priority) ? (priority as SlaPriority) : 'normal';
  return targets[p];
};

/** The target due time, counted from `from` in support hours. */
export const followUpTargetDue = (from: Date, priority: string, targets: FollowUpTargets, hours: SupportHours) =>
  addBusinessMinutes(from, followUpTargetMinutes(priority, targets), hours);

export type FollowUpChoice =
  | { ok: true; dueAt: Date; custom: boolean }
  | { ok: false; code: 'FOLLOW_UP_IN_PAST' | 'FOLLOW_UP_TOO_LATE'; message: string };

/**
 * The due time of a follow-up: the target by priority, or an earlier custom time the
 * agent picked. A custom time must be in the future and not later than the target.
 */
export const chooseFollowUpDue = (
  now: Date,
  priority: string,
  targets: FollowUpTargets,
  hours: SupportHours,
  customAt?: Date | null,
): FollowUpChoice => {
  const target = followUpTargetDue(now, priority, targets, hours);
  if (!customAt) return { ok: true, dueAt: target, custom: false };
  if (Number.isNaN(customAt.getTime()) || customAt.getTime() <= now.getTime()) {
    return { ok: false, code: 'FOLLOW_UP_IN_PAST', message: 'The follow-up time must be in the future' };
  }
  if (customAt.getTime() > target.getTime()) {
    return {
      ok: false,
      code: 'FOLLOW_UP_TOO_LATE',
      message: 'A custom follow-up time must be earlier than the target for this priority',
    };
  }
  return { ok: true, dueAt: customAt, custom: true };
};

export const FOLLOW_UP_STATES = ['late', 'due_soon', 'ok', 'none'] as const;
export type FollowUpState = (typeof FOLLOW_UP_STATES)[number];

type FollowUpCase = { status: string; followUpDueAt?: Date | null; followUpBreachedAt?: Date | null };

/** `late` = breached (or due and not yet swept); `due_soon` = due within the hour. */
export const followUpStateOf = (c: FollowUpCase, now = new Date()): FollowUpState => {
  if (!c.followUpDueAt || !(OPEN_STATUSES as string[]).includes(c.status)) return 'none';
  if (c.followUpBreachedAt || c.followUpDueAt.getTime() <= now.getTime()) return 'late';
  return c.followUpDueAt.getTime() <= now.getTime() + DUE_SOON_MINUTES * MIN ? 'due_soon' : 'ok';
};

/** What a status move does to the follow-up: a move into `awaiting` sets one, any other move clears it. */
export const followUpMoveAction = (to: string, hasFollowUp: boolean): 'set' | 'clear' | 'none' =>
  to === 'awaiting' ? 'set' : hasFollowUp ? 'clear' : 'none';

/** Fields written when a follow-up is cleared (the breach mark and the events stay as history). */
export const CLEARED_FOLLOW_UP = {
  followUpDueAt: null,
  followUpSetAt: null,
  followUpSetById: null,
  followUpNote: null,
} as const;

// ---- repeat contact -------------------------------------------------------------

/** One contact of a customer: a case opened or reopened. */
export type ContactPoint = {
  eventId: string;
  caseId: string;
  at: Date;
  category: string;
  jobIds: string[];
};

export type RepeatMatch = { of: ContactPoint; reason: 'job' | 'category' };

export const REPEAT_WINDOW_DEFAULT_DAYS = 7;

export const contactPointOf = (
  c: { id: string; category: string; bookingId?: string | null; bookingIds?: string[] | null },
  eventId: string,
  at: Date,
): ContactPoint => ({ eventId, caseId: c.id, at, category: c.category, jobIds: linkedJobIdsOf(c) });

/**
 * The earlier contact that makes `current` a repeat, or null. Prior contacts must lie
 * within `windowDays` before `current`; a shared job wins over a shared category, and the
 * most recent match wins within a reason.
 */
export const findRepeatContact = (
  current: ContactPoint,
  prior: ContactPoint[],
  windowDays = REPEAT_WINDOW_DEFAULT_DAYS,
): RepeatMatch | null => {
  const t = current.at.getTime();
  const jobs = new Set(current.jobIds);
  let best: RepeatMatch | null = null;
  for (const p of prior) {
    if (p.eventId === current.eventId) continue;
    const gap = t - p.at.getTime();
    if (gap <= 0 || gap > windowDays * DAY) continue;
    const reason: 'job' | 'category' | null = p.jobIds.some(j => jobs.has(j))
      ? 'job'
      : p.category === current.category
        ? 'category'
        : null;
    if (!reason) continue;
    const better =
      !best ||
      (reason === 'job' && best.reason !== 'job') ||
      (reason === best.reason && p.at.getTime() > best.of.at.getTime());
    if (better) best = { of: p, reason };
  }
  return best;
};

/** Idempotency key of a repeat-contact event: one per contact event. */
export const repeatEventKey = (contactEventId: string) => `repeat:${contactEventId}`;
