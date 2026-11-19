// P2-SUP-2: pure support-hours arithmetic and SLA state (support-and-risk.md,
// "Support SLA, templates, CSAT and QA"). Ghana time is UTC, so every
// calculation is in UTC. No database access here.
// P2-SUP-4: per-priority targets (CD-78), resolution-only pause and the
// first-reply rule (CD-82), out-of-hours next staffed time (CD-81).
import { CaseStatus, OPEN_STATUSES } from './supportCase.constants';

export type SupportHours = { startMin: number; endMin: number };

export const DEFAULT_HOURS: SupportHours = { startMin: 8 * 60, endMin: 20 * 60 };

const MIN = 60_000;
const DAY = 86_400_000;
const MAX_DAYS = 800; // loop guard

/** "HH:mm" (or "24:00") to minutes of the day; null when malformed. */
export const parseClock = (s: string): number | null => {
  const m = /^(\d{2}):(\d{2})$/.exec(s ?? '');
  if (!m) return null;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v <= 1440 && Number(m[2]) < 60 ? v : null;
};

/** Settings strings to hours; a malformed or empty window falls back to the default. */
export const hoursFromSettings = (start: string, end: string): SupportHours => {
  const startMin = parseClock(start);
  const endMin = parseClock(end);
  if (startMin === null || endMin === null || endMin <= startMin || startMin >= 1440) {
    return DEFAULT_HOURS;
  }
  return { startMin, endMin };
};

const dayStart = (t: number) => t - (((t % DAY) + DAY) % DAY);

/**
 * `from` plus `minutes` of support time. A start outside the window moves to
 * the next opening; the window is the same every day (provisional).
 */
export const addBusinessMinutes = (from: Date, minutes: number, hours: SupportHours): Date => {
  let t = from.getTime();
  let left = Math.max(0, Math.round(minutes));
  for (let i = 0; i < MAX_DAYS; i++) {
    const d0 = dayStart(t);
    const open = d0 + hours.startMin * MIN;
    const close = d0 + hours.endMin * MIN;
    if (t < open) t = open;
    if (t >= close) {
      t = d0 + DAY + hours.startMin * MIN;
      continue;
    }
    const room = (close - t) / MIN;
    if (left <= room) return new Date(t + left * MIN);
    left -= room;
    t = d0 + DAY + hours.startMin * MIN;
  }
  return new Date(t);
};

/** Support-hour minutes between two instants (0 when `to` is not after `from`). */
export const businessMinutesBetween = (from: Date, to: Date, hours: SupportHours): number => {
  const a = from.getTime();
  const b = to.getTime();
  if (b <= a) return 0;
  let total = 0;
  let d0 = dayStart(a);
  for (let i = 0; i < MAX_DAYS && d0 < b; i++, d0 += DAY) {
    const lo = Math.max(a, d0 + hours.startMin * MIN);
    const hi = Math.min(b, d0 + hours.endMin * MIN);
    if (hi > lo) total += (hi - lo) / MIN;
  }
  return Math.round(total);
};

// ---- SLA state ------------------------------------------------------------

export const DUE_SOON_MINUTES = 60; // provisional: "due soon" = due within an hour

export const SLA_STATES = ['breached', 'due_soon', 'ok'] as const;
export type SlaState = (typeof SLA_STATES)[number];

type SlaCase = {
  status: string;
  firstResponseAt: Date | null;
  resolvedAt: Date | null;
  firstResponseDueAt: Date | null;
  resolutionDueAt: Date | null;
  firstResponseBreachedAt: Date | null;
  resolutionBreachedAt: Date | null;
  pausedAt: Date | null;
  pausedMinutes: number;
};

export const slaOf = (c: SlaCase, now = new Date()) => {
  const open = (OPEN_STATUSES as string[]).includes(c.status);
  const soon = now.getTime() + DUE_SOON_MINUTES * MIN;
  const near = (due: Date | null, done: boolean, paused: boolean) =>
    open && !paused && !done && !!due && due.getTime() > now.getTime() && due.getTime() <= soon;
  // CD-82: the pause stops the resolution clock only; first reply keeps running.
  const state: SlaState =
    c.firstResponseBreachedAt || c.resolutionBreachedAt
      ? 'breached'
      : near(c.firstResponseDueAt, !!c.firstResponseAt, false) ||
          near(c.resolutionDueAt, !!c.resolvedAt, !!c.pausedAt)
        ? 'due_soon'
        : 'ok';
  return {
    firstResponseDueAt: c.firstResponseDueAt,
    resolutionDueAt: c.resolutionDueAt,
    firstResponseBreached: !!c.firstResponseBreachedAt,
    resolutionBreached: !!c.resolutionBreachedAt,
    paused: !!c.pausedAt,
    pausedMinutes: c.pausedMinutes,
    state,
  };
};

// ---- per-priority targets (CD-78, CD-79) ---------------------------------------

export const SLA_PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export type SlaPriority = (typeof SLA_PRIORITIES)[number];
export type SlaTarget = { firstReplyMinutes: number; resolutionMinutes: number };
export type SlaTargets = Record<SlaPriority, SlaTarget>;
export const INSTITUTIONAL_PROFILE = 'institutional';

/**
 * Targets of a case. The institutional profile replaces the Normal target only,
 * and only when the caller passes it (the setting is on) and the case carries the profile.
 * An unknown priority uses the Normal target.
 */
export const slaTargetFor = (
  priority: string,
  targets: SlaTargets,
  opts: { profile?: string | null; institutional?: SlaTarget | null } = {},
): SlaTarget => {
  const p: SlaPriority = (SLA_PRIORITIES as readonly string[]).includes(priority)
    ? (priority as SlaPriority)
    : 'normal';
  if (p === 'normal' && opts.profile === INSTITUTIONAL_PROFILE && opts.institutional) {
    return opts.institutional;
  }
  return targets[p];
};

/** Due times counted from `from` in support hours; paused resolution minutes are added on top. */
export const dueTimesFor = (
  from: Date,
  priority: string,
  targets: SlaTargets,
  hours: SupportHours,
  opts: { profile?: string | null; institutional?: SlaTarget | null; pausedMinutes?: number } = {},
) => {
  const t = slaTargetFor(priority, targets, opts);
  return {
    firstResponseDueAt: addBusinessMinutes(from, t.firstReplyMinutes, hours),
    resolutionDueAt: addBusinessMinutes(from, t.resolutionMinutes + (opts.pausedMinutes ?? 0), hours),
  };
};

// ---- breach rate for the KPI (P2-SUP-14) ---------------------------------------------

type BreachCase = {
  createdAt: Date;
  priority: string;
  slaProfile?: string | null;
  firstResponseAt: Date | null;
  resolvedAt: Date | null;
  firstResponseDueAt?: Date | null;
  resolutionDueAt?: Date | null;
  firstResponseBreachedAt?: Date | null;
  resolutionBreachedAt?: Date | null;
  pastResolutionBreaches?: Date[] | null;
  pausedAt?: Date | null;
};

/**
 * Whether a case missed its per-priority target (CD-78), for the KPI. The stored due times
 * (support hours, pause-adjusted) decide; a breach already marked counts. A case without
 * stored due times (before P2-SUP-2) is measured against createdAt plus the target of its
 * priority in plain minutes. An open case counts once it is past a target; a case waiting on
 * the customer (paused) is not late on resolution.
 */
export const caseSlaBreached = (
  c: BreachCase,
  now: Date,
  targets: SlaTargets,
  institutional: SlaTarget | null = null,
): boolean => {
  if (c.firstResponseBreachedAt || c.resolutionBreachedAt || c.pastResolutionBreaches?.length) return true;
  const t = slaTargetFor(c.priority, targets, { profile: c.slaProfile, institutional });
  const firstDue = c.firstResponseDueAt ?? new Date(c.createdAt.getTime() + t.firstReplyMinutes * MIN);
  const resolutionDue = c.resolutionDueAt ?? new Date(c.createdAt.getTime() + t.resolutionMinutes * MIN);
  const first = (c.firstResponseAt ?? now).getTime() > firstDue.getTime();
  const resolved = c.pausedAt && !c.resolvedAt ? false : (c.resolvedAt ?? now).getTime() > resolutionDue.getTime();
  return first || resolved;
};

// ---- pause and clock moves (CD-82) -------------------------------------------

/** Safety cases never pause: waiting on the customer must not stop the clock. */
export const SAFETY_CATEGORY = 'safety';

export type ClockCase = {
  category: string;
  pausedAt: Date | null;
  pausedMinutes: number;
  resolutionDueAt: Date | null;
  waitingOn?: string | null;
};

/**
 * Only a wait on the customer pauses (CD-82, CD-94); an unknown or missing reason
 * (cases from before P2-SUP-10) counts as a customer wait.
 */
export const waitPauses = (waitingOn?: string | null) => !waitingOn || waitingOn === 'customer';

/**
 * Clock changes for a status move. Only `awaiting` on the customer pauses, and only
 * the resolution clock; `awaiting_internal` keeps both running. Resuming shifts
 * the resolution due time by the support minutes paused and adds them to the
 * running total. The first-reply due time is never touched.
 */
export const clockChange = (
  c: ClockCase,
  from: string,
  to: string,
  now: Date,
  hours: SupportHours,
  waitingOn: string | null | undefined = c.waitingOn,
): { pausedAt?: Date | null; pausedMinutes?: number; resolutionDueAt?: Date | null } => {
  if (
    to === 'awaiting' &&
    from !== 'awaiting' &&
    c.category !== SAFETY_CATEGORY &&
    !c.pausedAt &&
    waitPauses(waitingOn)
  ) {
    return { pausedAt: now };
  }
  if (from === 'awaiting' && c.pausedAt) {
    const paused = businessMinutesBetween(c.pausedAt, now, hours);
    return {
      pausedAt: null,
      pausedMinutes: c.pausedMinutes + paused,
      resolutionDueAt:
        c.resolutionDueAt && paused > 0 ? addBusinessMinutes(c.resolutionDueAt, paused, hours) : c.resolutionDueAt,
    };
  }
  return {};
};

/** A move out of `resolved` (to anything but `closed`) is a reopen (CD-82). */
export const isReopen = (from: string, to: CaseStatus | string) => from === 'resolved' && to !== 'closed';

// ---- first reply (CD-78) -----------------------------------------------------

/**
 * Only a meaningful human reply stops the first-reply clock: an automated
 * acknowledgement never counts, and an empty message (no text, no image) does not.
 */
export const isMeaningfulReply = (r: { text?: string | null; hasImages?: boolean; automated?: boolean }) =>
  !r.automated && (!!r.text?.trim() || !!r.hasImages);

// ---- support hours at a glance (CD-81) -----------------------------------------

/** The next instant staff are available: `now` inside the window, else the next opening. */
export const nextStaffedAt = (now: Date, hours: SupportHours): Date => addBusinessMinutes(now, 0, hours);

export const isStaffedAt = (now: Date, hours: SupportHours) =>
  nextStaffedAt(now, hours).getTime() === now.getTime();

const clock = (min: number) =>
  `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** Auto-acknowledgement for a case opened outside support hours; never a first reply. */
export const autoAckText = (caseNumber: string, next: Date, hours: SupportHours) => {
  const day = next.toISOString().slice(0, 10);
  return (
    `We have received your request, case ${caseNumber}. Our support team is available ` +
    `${clock(hours.startMin)} to ${clock(hours.endMin)} Ghana time. A person will reply from ` +
    `${clock(Math.floor(next.getTime() / MIN) % 1440)} Ghana time on ${day}.`
  );
};

const PRIORITY_STEPS = ['low', 'normal', 'high', 'urgent'];

/** One step up, capped at urgent; an unknown value is returned unchanged. */
export const raisePriority = (p: string): string => {
  const i = PRIORITY_STEPS.indexOf(p);
  return i < 0 ? p : PRIORITY_STEPS[Math.min(i + 1, PRIORITY_STEPS.length - 1)];
};

/** Fills {customerName} and {jobNumber}; unknown values stay as the placeholder. */
export const renderTemplate = (
  body: string,
  values: { customerName?: string | null; jobNumber?: string | null },
) => {
  const missing: string[] = [];
  const text = body.replace(/\{(customerName|jobNumber)\}/g, (all, key: 'customerName' | 'jobNumber') => {
    const v = values[key];
    if (v) return v;
    if (!missing.includes(key)) missing.push(key);
    return all;
  });
  return { text, missing };
};
