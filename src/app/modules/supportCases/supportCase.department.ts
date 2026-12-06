// AP-15f (CD-124): department SLA. Pure helpers only (departments, handoff state
// machine, met / breached maths, report roll-up); no database.
// A handoff has two clocks from the handoff time, in support-hour minutes:
// accept (the department takes the case) and resolve (the department finishes).
import { SupportHours, addBusinessMinutes, businessMinutesBetween } from './supportCase.sla';

export const DEPARTMENTS = ['support', 'operations', 'finance', 'risk', 'compliance'] as const;
export type Department = (typeof DEPARTMENTS)[number];

export const DEPARTMENT_LABEL: Record<Department, string> = {
  support: 'Support',
  operations: 'Operations',
  finance: 'Finance',
  risk: 'Risk',
  compliance: 'Compliance',
};

/** Department of a team-task team; `technical` has no department in CD-124. */
export const departmentOfTeam = (team: string): Department | null => {
  if (team === 'finance' || team === 'operations' || team === 'compliance') return team;
  if (team === 'fraud_risk') return 'risk';
  return null;
};

export const HANDOFF_STATUSES = ['open', 'accepted', 'resolved', 'cancelled'] as const;
export type HandoffStatus = (typeof HANDOFF_STATUSES)[number];
export const ACTIVE_HANDOFF_STATUSES: HandoffStatus[] = ['open', 'accepted'];

export type HandoffAction = 'accept' | 'resolve' | 'cancel';

/** Statuses an action may start from. A resolve from `open` also counts as the accept. */
export const HANDOFF_FROM: Record<HandoffAction, HandoffStatus[]> = {
  accept: ['open'],
  resolve: ['open', 'accepted'],
  cancel: ['open', 'accepted'],
};

const HANDOFF_TO: Record<HandoffAction, HandoffStatus> = {
  accept: 'accepted',
  resolve: 'resolved',
  cancel: 'cancelled',
};

/** Next status, or null when the action is not allowed from `status`. */
export const nextHandoffStatus = (status: string, action: HandoffAction): HandoffStatus | null =>
  HANDOFF_FROM[action].includes(status as HandoffStatus) ? HANDOFF_TO[action] : null;

export const handoffDue = (from: Date, acceptMinutes: number, resolveMinutes: number, hours: SupportHours) => ({
  acceptDueAt: addBusinessMinutes(from, acceptMinutes, hours),
  resolveDueAt: addBusinessMinutes(from, resolveMinutes, hours),
});

/** Met = done at or before the due time. */
export const metBy = (doneAt: Date, dueAt: Date) => doneAt.getTime() <= dueAt.getTime();

export type HandoffRow = {
  status: string;
  handedAt: Date;
  acceptDueAt: Date;
  resolveDueAt: Date;
  acceptedAt?: Date | null;
  resolvedAt?: Date | null;
  acceptMet?: boolean | null;
  resolveMet?: boolean | null;
};

/** The fields an action writes (status, time, met flag). `resolve` from `open` accepts too. */
export const handoffPatch = (h: HandoffRow, action: HandoffAction, now: Date, userId: string | null) => {
  if (action === 'accept') {
    return { status: 'accepted', acceptedAt: now, acceptedById: userId, acceptMet: metBy(now, h.acceptDueAt) };
  }
  if (action === 'resolve') {
    return {
      status: 'resolved',
      resolvedAt: now,
      resolvedById: userId,
      resolveMet: metBy(now, h.resolveDueAt),
      ...(h.acceptedAt ? {} : { acceptedAt: now, acceptedById: userId, acceptMet: metBy(now, h.acceptDueAt) }),
    };
  }
  return { status: 'cancelled', cancelledAt: now };
};

export type ClockState = 'met' | 'breached' | 'running' | 'none';
export const DEPARTMENT_SLA_STATES = ['breached', 'running', 'met'] as const;
export type DepartmentSlaState = (typeof DEPARTMENT_SLA_STATES)[number] | 'cancelled';

const clockState = (doneAt: Date | null | undefined, dueAt: Date, active: boolean, now: Date): ClockState => {
  if (doneAt) return metBy(doneAt, dueAt) ? 'met' : 'breached';
  if (!active) return 'none';
  return now.getTime() > dueAt.getTime() ? 'breached' : 'running';
};

/**
 * State of both clocks at `now`. A clock that passed its due time without being
 * done is already breached. Overall: breached if either clock is; met when the
 * handoff is resolved with both met; running otherwise. A cancelled handoff keeps
 * what was measured before the cancel (an accept that was late stays breached).
 */
export const handoffSla = (h: HandoffRow, now = new Date()) => {
  const cancelled = h.status === 'cancelled';
  const accept = clockState(h.acceptedAt, h.acceptDueAt, h.status === 'open', now);
  const resolve = clockState(
    h.resolvedAt,
    h.resolveDueAt,
    h.status === 'open' || h.status === 'accepted',
    now,
  );
  const breached = accept === 'breached' || resolve === 'breached';
  const state: DepartmentSlaState = breached
    ? 'breached'
    : cancelled
      ? 'cancelled'
      : h.status === 'resolved'
        ? 'met'
        : 'running';
  return { accept, resolve, breached, state };
};

// ---- report -----------------------------------------------------------------

export type DepartmentReportRow = {
  department: Department;
  count: number; // handoffs in the range, cancelled ones left out
  open: number; // still running, not breached
  met: number;
  breached: number;
  cancelled: number;
  metPercent: number | null; // met / (met + breached)
  acceptMetPercent: number | null;
  resolveMetPercent: number | null;
  avgAcceptMinutes: number | null; // support-hour minutes, handoff to accept
  avgResolveMinutes: number | null; // support-hour minutes, handoff to resolve
};

const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);
const average = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

/**
 * Per-department roll-up. Cancelled handoffs are counted apart and do not enter the
 * percentages. Met % counts decided handoffs only (met or breached); a running one
 * is neither yet.
 */
export const summariseHandoffs = (
  rows: (HandoffRow & { department: string })[],
  hours: SupportHours,
  now = new Date(),
): DepartmentReportRow[] =>
  DEPARTMENTS.map(department => {
    const mine = rows.filter(r => r.department === department);
    const live = mine.filter(r => r.status !== 'cancelled');
    const states = live.map(r => handoffSla(r, now));
    const met = states.filter(s => s.state === 'met').length;
    const breached = states.filter(s => s.breached).length;
    const acceptDecided = states.filter(s => s.accept === 'met' || s.accept === 'breached');
    const resolveDecided = states.filter(s => s.resolve === 'met' || s.resolve === 'breached');
    return {
      department,
      count: live.length,
      open: live.length - met - breached,
      met,
      breached,
      cancelled: mine.length - live.length,
      metPercent: percent(met, met + breached),
      acceptMetPercent: percent(acceptDecided.filter(s => s.accept === 'met').length, acceptDecided.length),
      resolveMetPercent: percent(resolveDecided.filter(s => s.resolve === 'met').length, resolveDecided.length),
      avgAcceptMinutes: average(
        live.filter(r => r.acceptedAt).map(r => businessMinutesBetween(r.handedAt, r.acceptedAt as Date, hours)),
      ),
      avgResolveMinutes: average(
        live.filter(r => r.resolvedAt).map(r => businessMinutesBetween(r.handedAt, r.resolvedAt as Date, hours)),
      ),
    };
  });
