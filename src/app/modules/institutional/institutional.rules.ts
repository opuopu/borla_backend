// BO-4: pure rules of the institutional module (no database).
import {
  ACCOUNT_TRANSITIONS,
  AccountStatus,
  BPS_TOTAL,
  MAX_MOVE_DAYS,
  REASON_REQUIRED,
  VEHICLE_NOMINAL_BAGS,
  VehicleRequirement,
} from './institutional.constants';

// ---- dates (Ghana time = UTC, so a date is its UTC calendar day) -----------

const DAY_MS = 86_400_000;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const dayToMs = (day: string) => {
  const [y, m, d] = day.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
};
export const msToDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const todayInGhana = (now = new Date()) => now.toISOString().slice(0, 10);
export const addDays = (day: string, n: number) => msToDay(dayToMs(day) + n * DAY_MS);
export const daysBetween = (from: string, to: string) => Math.round((dayToMs(to) - dayToMs(from)) / DAY_MS);
export const isRealDay = (day: string) => DATE_RE.test(day) && msToDay(dayToMs(day)) === day;

// ---- account state machine -------------------------------------------------

export type TransitionCheck = { ok: true } | { ok: false; message: string; code: string };

/**
 * Whether an account may move from `from` to `to`.
 * - APPROVED needs an approved contract version.
 * - ACTIVE needs a contract in force and the `institutional.enabled` switch on.
 * - SUSPENDED and CLOSED need a reason.
 */
export const checkAccountTransition = (input: {
  from: string;
  to: AccountStatus;
  reason?: string | null;
  hasApprovedContract: boolean;
  hasContractInForce: boolean;
  enabled: boolean;
}): TransitionCheck => {
  const allowed = ACCOUNT_TRANSITIONS[input.from as AccountStatus] ?? [];
  if (!allowed.includes(input.to)) {
    return { ok: false, code: 'INSTITUTION_TRANSITION_INVALID', message: `An account cannot move from ${input.from} to ${input.to}` };
  }
  if (REASON_REQUIRED.includes(input.to) && !(input.reason ?? '').trim()) {
    return { ok: false, code: 'INSTITUTION_REASON_REQUIRED', message: 'A reason is required for this change' };
  }
  if (input.to === 'APPROVED' && !input.hasApprovedContract) {
    return { ok: false, code: 'INSTITUTION_NO_APPROVED_CONTRACT', message: 'The account needs an approved contract first' };
  }
  if (input.to === 'ACTIVE') {
    if (!input.enabled) {
      return { ok: false, code: 'INSTITUTIONAL_NOT_LIVE', message: 'Institutional services are not live yet; an account cannot be activated' };
    }
    if (!input.hasContractInForce) {
      return { ok: false, code: 'INSTITUTION_NO_CONTRACT_IN_FORCE', message: 'The account needs an approved contract that is in force today' };
    }
  }
  return { ok: true };
};

// ---- contract terms --------------------------------------------------------

export type ContractTerms = {
  effectiveFrom: string;
  effectiveTo?: string | null;
  pricingModel: string;
  tariffPesewas: number;
  includedBags?: number | null;
  includedVisits?: number | null;
  overageTariffPesewas?: number | null;
  riderShareBps: number;
  platformShareBps: number;
  splitOverrideReason?: string | null;
  slaProfile: string;
  slaFirstReplyMinutes?: number | null;
  slaResolutionMinutes?: number | null;
};

/** Cross-field problems of a set of terms; empty when the terms can be submitted. */
export const termsProblems = (t: ContractTerms, defaultRiderShareBps: number): string[] => {
  const out: string[] = [];
  if (!Number.isInteger(t.tariffPesewas) || t.tariffPesewas <= 0) out.push('The tariff must be a whole number of pesewas above zero');
  if (!isRealDay(t.effectiveFrom)) out.push('The start date is not a valid date');
  if (t.effectiveTo) {
    if (!isRealDay(t.effectiveTo)) out.push('The end date is not a valid date');
    else if (t.effectiveTo <= t.effectiveFrom) out.push('The end date must be after the start date');
  }
  if (!Number.isInteger(t.riderShareBps) || !Number.isInteger(t.platformShareBps) || t.riderShareBps < 0 || t.platformShareBps < 0) {
    out.push('The split must be whole basis points');
  } else if (t.riderShareBps + t.platformShareBps !== BPS_TOTAL) {
    out.push('The rider and platform shares must add up to 100%');
  } else if (t.riderShareBps !== defaultRiderShareBps && !(t.splitOverrideReason ?? '').trim()) {
    out.push('A split other than the default needs a written reason');
  }
  if (t.pricingModel === 'monthly_subscription') {
    if (!t.includedBags && !t.includedVisits) out.push('A monthly subscription needs the included visits or bags');
    if (!t.overageTariffPesewas) out.push('A monthly subscription needs an overage tariff');
  }
  if (t.pricingModel === 'per_visit' && !t.includedBags) out.push('A per-visit price needs the bags included in a visit');
  if (t.slaProfile === 'custom' && !(t.slaFirstReplyMinutes && t.slaResolutionMinutes)) {
    out.push('A custom SLA needs the first reply and resolution minutes');
  }
  return out;
};

type ApprovedVersion = { id: string; version: number; status: string; appliesFrom: string | null; effectiveTo: string | null };

/**
 * The version of a contract in force on `day`: the approved version that
 * started most recently (appliesFrom <= day). A later version replaces an
 * earlier one from its own start only, so past days keep their old terms.
 * Returns null when that version has already ended.
 */
export const versionInForce = <V extends ApprovedVersion>(versions: V[], day: string): V | null => {
  const started = versions
    .filter(v => v.status === 'APPROVED' && v.appliesFrom && v.appliesFrom <= day)
    .sort((a, b) => (a.appliesFrom! === b.appliesFrom! ? b.version - a.version : a.appliesFrom! < b.appliesFrom! ? 1 : -1));
  const latest = started[0];
  if (!latest) return null;
  if (latest.effectiveTo && latest.effectiveTo < day) return null;
  return latest;
};

/** The later of the agreed start and the approval day: approved terms never reach back. */
export const appliesFromOf = (effectiveFrom: string, approvalDay: string) =>
  effectiveFrom > approvalDay ? effectiveFrom : approvalDay;

/** Renewal is due from (end - notice days) until the end, for the last approved version. */
export const renewalOf = (
  versions: (ApprovedVersion & { renewalNoticeDays: number })[],
  day: string,
): { dueFrom: string; endsOn: string; daysLeft: number; due: boolean } | null => {
  const approved = versions.filter(v => v.status === 'APPROVED' && v.appliesFrom).sort((a, b) => b.version - a.version);
  const last = approved[0];
  if (!last?.effectiveTo) return null;
  const dueFrom = addDays(last.effectiveTo, -last.renewalNoticeDays);
  const daysLeft = daysBetween(day, last.effectiveTo);
  return { dueFrom, endsOn: last.effectiveTo, daysLeft, due: day >= dueFrom && daysLeft >= 0 };
};

// ---- schedules and occurrences ---------------------------------------------

export type ScheduleException = { date: string; action: string; moveTo?: string | null; reason?: string | null };

export type ScheduleLike = {
  id: string;
  frequency: string;
  weekdays: number[];
  dayOfMonth?: number | null;
  startDate: string;
  endDate?: string | null;
  windowStart: string;
  windowEnd: string;
  expectedBags: number;
  vehicleRequirement: string;
  exceptions: ScheduleException[];
  active: boolean;
};

export const scheduleProblems = (s: Omit<ScheduleLike, 'id' | 'active'>): string[] => {
  const out: string[] = [];
  if (!isRealDay(s.startDate)) out.push('The start date is not a valid date');
  if (s.endDate && (!isRealDay(s.endDate) || s.endDate < s.startDate)) out.push('The end date must be on or after the start date');
  if (s.frequency === 'weekly' && s.weekdays.length === 0) out.push('A weekly schedule needs at least one weekday');
  if (s.frequency === 'monthly' && !s.dayOfMonth) out.push('A monthly schedule needs the day of the month');
  if (s.windowEnd <= s.windowStart) out.push('The service window must end after it starts');
  const seen = new Set<string>();
  for (const e of s.exceptions) {
    if (!isRealDay(e.date)) out.push(`Exception date ${e.date} is not a valid date`);
    if (seen.has(e.date)) out.push(`Two exceptions share the date ${e.date}`);
    seen.add(e.date);
    if (e.action === 'move') {
      if (!e.moveTo || !isRealDay(e.moveTo)) out.push(`The exception on ${e.date} needs a new date`);
      else if (Math.abs(daysBetween(e.date, e.moveTo)) > MAX_MOVE_DAYS) out.push(`The exception on ${e.date} moves more than ${MAX_MOVE_DAYS} days`);
    }
  }
  return out;
};

/** One key per schedule and planned day. A moved occurrence keeps the key of its planned day. */
export const occurrenceKey = (scheduleId: string, plannedDate: string) => `${scheduleId}:${plannedDate}`;

const isPlannedDay = (s: ScheduleLike, day: string) => {
  if (day < s.startDate || (s.endDate && day > s.endDate)) return false;
  const d = new Date(dayToMs(day));
  switch (s.frequency) {
    case 'daily':
      return true;
    case 'weekly':
      return s.weekdays.includes(d.getUTCDay());
    case 'monthly':
      return d.getUTCDate() === s.dayOfMonth;
    case 'once':
      return day === s.startDate;
    default:
      return false;
  }
};

export type Occurrence = {
  key: string;
  scheduleId: string;
  plannedDate: string;
  /** The service day: the planned day, or the new day of a moved occurrence. */
  date: string;
  status: 'planned' | 'moved' | 'skipped';
  reason: string | null;
  windowStart: string;
  windowEnd: string;
  expectedBags: number;
  vehicleRequirement: string;
  /** Expected bags exceed the nominal bags of the vehicle (a warning, not a refusal). */
  overNominalCapacity: boolean;
};

/**
 * Occurrences of a schedule whose service day falls in [from, to]. Computed
 * only: nothing is stored and no job is created. Planned days are looked at
 * MAX_MOVE_DAYS either side of the window so that moved occurrences land in
 * (or leave) the window correctly.
 */
export const occurrencesOf = (s: ScheduleLike, from: string, to: string): Occurrence[] => {
  if (!s.active || to < from) return [];
  const byDate = new Map(s.exceptions.map(e => [e.date, e]));
  const nominal = VEHICLE_NOMINAL_BAGS[s.vehicleRequirement as VehicleRequirement];
  const out: Occurrence[] = [];
  const first = addDays(from, -MAX_MOVE_DAYS);
  const last = addDays(to, MAX_MOVE_DAYS);
  for (let day = first; day <= last; day = addDays(day, 1)) {
    if (!isPlannedDay(s, day)) continue;
    const ex = byDate.get(day);
    const moved = ex?.action === 'move' && ex.moveTo;
    const date = moved ? (ex!.moveTo as string) : day;
    if (date < from || date > to) continue;
    out.push({
      key: occurrenceKey(s.id, day),
      scheduleId: s.id,
      plannedDate: day,
      date,
      status: ex?.action === 'skip' ? 'skipped' : moved ? 'moved' : 'planned',
      reason: ex?.reason ?? null,
      windowStart: s.windowStart,
      windowEnd: s.windowEnd,
      expectedBags: s.expectedBags,
      vehicleRequirement: s.vehicleRequirement,
      overNominalCapacity: nominal !== undefined && s.expectedBags > nominal,
    });
  }
  return out.sort((a, b) => (a.date === b.date ? a.windowStart.localeCompare(b.windowStart) : a.date.localeCompare(b.date)));
};
