// P2-SUP-2: pure support-hours arithmetic and SLA state (support-and-risk.md,
// "Support SLA, templates, CSAT and QA"). Ghana time is UTC, so every
// calculation is in UTC. No database access here.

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

const OPEN = ['new', 'triaged', 'assigned', 'investigating', 'awaiting'];

export const slaOf = (c: SlaCase, now = new Date()) => {
  const open = OPEN.includes(c.status);
  const soon = now.getTime() + DUE_SOON_MINUTES * MIN;
  const near = (due: Date | null, done: boolean) =>
    open && !c.pausedAt && !done && !!due && due.getTime() > now.getTime() && due.getTime() <= soon;
  const state: SlaState =
    c.firstResponseBreachedAt || c.resolutionBreachedAt
      ? 'breached'
      : near(c.firstResponseDueAt, !!c.firstResponseAt) || near(c.resolutionDueAt, !!c.resolvedAt)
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
