// BO-1 (CD-129, CD-130): department SLA / OLA engine v2. Pure helpers only: the
// default target matrix (department x priority), the task-category deadlines that
// override it, the target lookup, the effective deadline (never later than the
// customer SLA), the four-step ladder and the waiting-on-customer pause.
// Values are the client's "Interdepartmental SLA & Escalation Framework"; every
// one can be overridden by an `OlaTarget` row. No database here.
import type { Department } from './supportCase.department';
import { SupportHours, addBusinessMinutes, businessMinutesBetween } from './supportCase.sla';

export const OLA_PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export type OlaPriority = (typeof OLA_PRIORITIES)[number];

export const OLA_TIERS = ['standard', 'institutional'] as const;
export type OlaTier = (typeof OLA_TIERS)[number];

/** Routine clocks count staffed hours; an `always` clock counts every minute (urgent safety). */
export const ALWAYS_HOURS: SupportHours = { startMin: 0, endMin: 1440 };
export type OlaCalendar = 'staffed' | 'always';
export const hoursOfCalendar = (calendar: string | null | undefined, staffed: SupportHours): SupportHours =>
  calendar === 'always' ? ALWAYS_HOURS : staffed;

const H = 60;
/** One staffed day (08:00-20:00) in minutes; "1 business day" and "5 working days" in the client table. */
const STAFFED_DAY = 12 * H;

type Pair = readonly [accept: number, resolve: number];

/** Section 1 of the client document: [accept, resolve] minutes; resolve counts from the handover. */
export const DEFAULT_MATRIX: Record<Department, Record<OlaPriority, Pair>> = {
  support: { urgent: [2, 1 * H], high: [5, 4 * H], normal: [10, 12 * H], low: [30, 24 * H] },
  operations: { urgent: [2, 30], high: [5, 2 * H], normal: [10, 4 * H], low: [30, 12 * H] },
  finance: { urgent: [5, 1 * H], high: [10, 2 * H], normal: [15, 4 * H], low: [30, 24 * H] },
  risk: { urgent: [5, 1 * H], high: [10, 4 * H], normal: [15, 12 * H], low: [30, 24 * H] },
  compliance: { urgent: [5, 1 * H], high: [10, 4 * H], normal: [15, 12 * H], low: [30, 24 * H] },
};

export type TaskCategory = {
  key: string;
  department: Department;
  label: string;
  acceptMinutes: number;
  resolveMinutes: number;
  /** The resolve target is containment or an actionable decision, not final closure. */
  containment?: true;
  /** Urgent safety: the clock runs 24/7. */
  always?: true;
  /** Urgent safety or active fraud: managers are alerted at once, no 50% / 75% steps. */
  bypass?: true;
};

const cat = (
  department: Department,
  key: string,
  label: string,
  acceptMinutes: number,
  resolveMinutes: number,
  flags: Pick<TaskCategory, 'containment' | 'always' | 'bypass'> = {},
): TaskCategory => ({ key: `${department}_${key}`, department, label, acceptMinutes, resolveMinutes, ...flags });

const SAFETY = { containment: true, always: true, bypass: true } as const;
const FRAUD = { containment: true, bypass: true } as const;
const CONTAIN = { containment: true } as const;

/** Section 2 of the client document. A task category overrides the matrix. */
export const TASK_CATEGORIES: TaskCategory[] = [
  cat('support', 'emergency_complaint', 'Emergency customer or rider complaint', 2, 1 * H, { always: true, bypass: true }),
  cat('support', 'active_pickup_complaint', 'Active pickup complaint', 5, 30),
  cat('support', 'booking_assistance', 'Customer booking assistance', 5, 1 * H),
  cat('support', 'account_issue', 'Customer or rider account issue', 10, 4 * H),
  cat('support', 'reopened_complaint', 'Reopened complaint', 5, 4 * H),
  cat('support', 'general_enquiry', 'General enquiries', 15, 12 * H),
  cat('support', 'feedback', 'Feedback and suggestions', 30, 24 * H),

  cat('operations', 'safety_incident', 'Customer or rider safety incident', 2, 30, SAFETY),
  cat('operations', 'rider_no_show', 'Rider fails to arrive', 5, 15),
  cat('operations', 'three_riders_dropped', 'Three riders drop the same job', 5, 30),
  cat('operations', 'manual_reassignment', 'Manual rider reassignment', 5, 15),
  cat('operations', 'no_rider_available', 'No rider available', 5, 30),
  cat('operations', 'vehicle_breakdown', 'Vehicle breakdown', 5, 30),
  cat('operations', 'quantity_pricing_dispute', 'Pickup quantity or pricing dispute', 5, 15),
  cat('operations', 'station_unavailable', 'Transfer station unavailable', 5, 30),
  cat('operations', 'rider_performance', 'Rider performance complaint', 10, 4 * H),
  cat('operations', 'general_investigation', 'General operational investigation', 15, 12 * H),

  cat('finance', 'duplicate_payment', 'Duplicate customer payment', 5, 1 * H),
  cat('finance', 'failed_momo_after_pickup', 'Failed MoMo payment after pickup', 5, 30),
  cat('finance', 'missing_payment_verification', 'Missing payment verification', 10, 2 * H),
  cat('finance', 'refund_approval', 'Customer refund approval', 15, 4 * H),
  cat('finance', 'wallet_discrepancy', 'Rider wallet discrepancy', 15, 4 * H),
  cat('finance', 'failed_withdrawal', 'Failed rider withdrawal', 10, 4 * H),
  cat('finance', 'commission_deduction', 'Incorrect commission deduction', 15, 4 * H),
  cat('finance', 'ledger_correction', 'Ledger correction', 15, 8 * H),
  cat('finance', 'historical_wallet_verification', 'Historical wallet verification', 30, 24 * H),
  cat('finance', 'debt_write_off', 'Rider debt write-off', 30, 24 * H),

  cat('risk', 'active_fraud', 'Active fraudulent transaction', 5, 30, FRAUD),
  cat('risk', 'account_compromise', 'Suspected account compromise', 5, 30, FRAUD),
  cat('risk', 'fake_pickup', 'Fake pickup request', 5, 1 * H),
  cat('risk', 'duplicate_collection', 'Duplicate collection', 10, 2 * H),
  cat('risk', 'gps_manipulation', 'Suspected GPS manipulation', 10, 4 * H),
  cat('risk', 'rider_overcharging', 'Rider overcharging', 10, 4 * H),
  cat('risk', 'referral_abuse', 'Referral abuse', 15, 12 * H),
  cat('risk', 'collusion', 'Customer or rider collusion', 15, 24 * H),
  cat('risk', 'complex_investigation', 'Complex fraud investigation', 15, 48 * H),

  cat('compliance', 'hazardous_waste', 'Hazardous waste incident', 2, 30, SAFETY),
  cat('compliance', 'illegal_dumping', 'Illegal dumping in progress', 5, 1 * H, CONTAIN),
  cat('compliance', 'minor_disposal_flag', 'Minor disposal evidence flag', 5, 15),
  cat('compliance', 'serious_disposal_flag', 'Serious disposal evidence flag', 10, STAFFED_DAY),
  cat('compliance', 'unapproved_station', 'Unapproved transfer station usage', 5, 2 * H),
  cat('compliance', 'expired_documents', 'Expired rider documentation', 15, 4 * H),
  cat('compliance', 'rider_kyc', 'Rider KYC verification', 30, 24 * H),
  cat('compliance', 'environmental_complaint', 'Environmental compliance complaint', 15, 24 * H),
  cat('compliance', 'disciplinary_appeal', 'Rider disciplinary appeal', 1 * H, 5 * STAFFED_DAY),
];

export const TASK_CATEGORY_KEYS = TASK_CATEGORIES.map(c => c.key);
const CATEGORY_BY_KEY = new Map(TASK_CATEGORIES.map(c => [c.key, c]));
export const taskCategoryOf = (key?: string | null) => (key ? (CATEGORY_BY_KEY.get(key) ?? null) : null);

/** The CD-80 team-task type that already names one client task; the rest use the matrix. */
export const CATEGORY_OF_TASK_TYPE: Record<string, string | undefined> = {
  finance_manual_refund: 'finance_refund_approval',
  fraud_urgent: 'risk_active_fraud',
  compliance_minor: 'compliance_minor_disposal_flag',
  compliance_serious: 'compliance_serious_disposal_flag',
};

// ---- target lookup ---------------------------------------------------------------

/** One stored override (an `OlaTarget` row). */
export type OlaOverride = {
  scope: string; // matrix | task
  department: string;
  priority?: string | null;
  taskCategory?: string | null;
  tier: string;
  acceptMinutes: number;
  resolveMinutes: number;
};

export type OlaTargetSource = 'task_override' | 'task_default' | 'matrix_override' | 'matrix_default';
export type OlaTarget = { acceptMinutes: number; resolveMinutes: number; source: OlaTargetSource };

export const olaTier = (slaProfile?: string | null): OlaTier =>
  slaProfile === 'institutional' ? 'institutional' : 'standard';

export const olaPriority = (p?: string | null): OlaPriority =>
  (OLA_PRIORITIES as readonly string[]).includes(String(p)) ? (p as OlaPriority) : 'normal';

/**
 * Target of one handover. Order: task-category override, task-category default,
 * matrix override, matrix default. Inside a step a row for the customer's tier wins
 * over the `standard` row (a standard row applies to every tier).
 */
export const olaTargetFor = (
  q: { department: Department; priority?: string | null; taskCategory?: string | null; tier?: string | null },
  overrides: OlaOverride[] = [],
): OlaTarget => {
  const tier = q.tier === 'institutional' ? 'institutional' : 'standard';
  const pick = (rows: OlaOverride[]) => rows.find(r => r.tier === tier) ?? rows.find(r => r.tier === 'standard');
  const out = (r: { acceptMinutes: number; resolveMinutes: number }, source: OlaTargetSource): OlaTarget => ({
    acceptMinutes: r.acceptMinutes,
    resolveMinutes: r.resolveMinutes,
    source,
  });

  const category = taskCategoryOf(q.taskCategory);
  if (category && category.department === q.department) {
    const o = pick(overrides.filter(r => r.scope === 'task' && r.taskCategory === category.key));
    return o ? out(o, 'task_override') : out(category, 'task_default');
  }
  const priority = olaPriority(q.priority);
  const o = pick(
    overrides.filter(r => r.scope === 'matrix' && r.department === q.department && r.priority === priority),
  );
  if (o) return out(o, 'matrix_override');
  const [acceptMinutes, resolveMinutes] = DEFAULT_MATRIX[q.department][priority];
  return out({ acceptMinutes, resolveMinutes }, 'matrix_default');
};

/** Calendar and ladder bypass of a handover: urgent safety runs 24/7 and alerts managers at once; active fraud alerts at once. */
export const olaFlags = (c: { category?: string | null; priority?: string | null }, taskCategory?: string | null) => {
  const category = taskCategoryOf(taskCategory);
  const urgentSafety = c.category === 'safety' && c.priority === 'urgent';
  return {
    calendar: (urgentSafety || category?.always ? 'always' : 'staffed') as OlaCalendar,
    bypass: urgentSafety || !!category?.bypass,
  };
};

// ---- deadlines ---------------------------------------------------------------------

/**
 * Due times of both clocks, counted from the handover. The resolve time is the
 * earlier of the target and the customer's resolution time that is still ahead
 * (a customer SLA that already ran out cannot shorten anything); the accept time
 * is never after the resolve time.
 */
export const effectiveDue = (
  from: Date,
  acceptMinutes: number,
  resolveMinutes: number,
  hours: SupportHours,
  customerDueAt?: Date | null,
) => {
  let acceptDueAt = addBusinessMinutes(from, acceptMinutes, hours);
  let resolveDueAt = addBusinessMinutes(from, resolveMinutes, hours);
  let cappedByCustomerSla = false;
  if (customerDueAt && customerDueAt.getTime() > from.getTime() && customerDueAt.getTime() < resolveDueAt.getTime()) {
    resolveDueAt = customerDueAt;
    cappedByCustomerSla = true;
  }
  if (acceptDueAt.getTime() > resolveDueAt.getTime()) acceptDueAt = resolveDueAt;
  return { acceptDueAt, resolveDueAt, cappedByCustomerSla };
};

// ---- ladder ------------------------------------------------------------------------

export type OlaLadderConfig = { reminderPercent: number; supervisorPercent: number; seniorMinutes: number };
export const DEFAULT_LADDER: OlaLadderConfig = { reminderPercent: 50, supervisorPercent: 75, seniorMinutes: 30 };

/** 1 = reminder to the assigned officer, 2 = department supervisor, 3 = breach (head + CX Supervisor), 4 = senior management. */
export type OlaStep = 1 | 2 | 3 | 4;
export const OLA_BREACH_STEP = 3;

/**
 * Instants of the four steps of one clock. The percentages are taken on the
 * effective window (handover to the due time) in the clock's own calendar.
 */
export const olaLadderTimes = (from: Date, dueAt: Date, hours: SupportHours, cfg: OlaLadderConfig) => {
  const total = businessMinutesBetween(from, dueAt, hours);
  const at = (percent: number) => addBusinessMinutes(from, Math.floor((total * percent) / 100), hours);
  return [
    at(cfg.reminderPercent),
    at(cfg.supervisorPercent),
    dueAt,
    addBusinessMinutes(dueAt, cfg.seniorMinutes, hours),
  ] as const;
};

/** Highest step due at `now` (0 = none yet). */
export const olaStepDue = (times: readonly Date[], now: Date): number =>
  times.reduce((n, t, i) => (t.getTime() <= now.getTime() ? i + 1 : n), 0);

/**
 * Steps still to fire, in order. A bypassed handover (managers were alerted at the
 * handover) skips the reminder and supervisor steps; its breach is still recorded.
 */
export const olaStepsToFire = (recorded: number, due: number, bypass = false): OlaStep[] => {
  const out: OlaStep[] = [];
  for (let s = recorded + 1; s <= Math.min(due, 4); s++) {
    if (bypass && s < OLA_BREACH_STEP) continue;
    out.push(s as OlaStep);
  }
  return out;
};

// ---- waiting ------------------------------------------------------------------------

export const OLA_WAITING = ['customer', 'external_provider'] as const;
export type OlaWaiting = (typeof OLA_WAITING)[number];

/** Only a wait on the customer pauses the resolve clock; a wait on an external provider is timed apart. */
export const waitPausesResolve = (waitingOn: string) => waitingOn === 'customer';

type WaitRow = {
  waitingOn?: string | null;
  waitingSince?: Date | null;
  pausedAt?: Date | null;
  pausedMinutes?: number | null;
  externalWaitMinutes?: number | null;
  resolveDueAt: Date;
  resolveBreachedAt?: Date | null;
};

/**
 * Fields written when a wait ends. A customer wait moves the resolve time on by the
 * minutes it lasted (a breach that was already recorded stays, and so does its due
 * time); an external-provider wait only adds to its own counter.
 */
export const endWaitPatch = (h: WaitRow, now: Date, hours: SupportHours) => {
  const base = { waitingOn: null, waitingSince: null, pausedAt: null };
  if (h.pausedAt) {
    const minutes = businessMinutesBetween(h.pausedAt, now, hours);
    return {
      ...base,
      pausedMinutes: (h.pausedMinutes ?? 0) + minutes,
      ...(h.resolveBreachedAt ? {} : { resolveDueAt: addBusinessMinutes(h.resolveDueAt, minutes, hours) }),
    };
  }
  if (h.waitingOn === 'external_provider' && h.waitingSince) {
    return {
      ...base,
      externalWaitMinutes: (h.externalWaitMinutes ?? 0) + businessMinutesBetween(h.waitingSince, now, hours),
    };
  }
  return base;
};

export const OLA_OUTCOMES = [
  'resolved',
  'approved',
  'rejected',
  'action_initiated',
  'contained',
  'no_action_needed',
] as const;
export type OlaOutcome = (typeof OLA_OUTCOMES)[number];
