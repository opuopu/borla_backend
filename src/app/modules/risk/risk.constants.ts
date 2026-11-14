// P2-RSK-1: risk alerts, rule-based v1 (support-and-risk.md "Risk alerts").

export const RULE_VERSION = 'v1';

export const RISK_KINDS = [
  'cancellation_pattern',
  'gps_integrity',
  'suspected_dumping',
  'unusual_completion',
  'payment_anomaly',
  'account_signal',
  // Reserved: referrals are after launch (CD-63), so no rule raises it yet.
  'referral_abuse',
] as const;
export type RiskKind = (typeof RISK_KINDS)[number];

export const SUBJECT_TYPES = ['rider', 'customer', 'job'] as const;
export type SubjectType = (typeof SUBJECT_TYPES)[number];

export const BANDS = ['low', 'medium', 'high', 'critical'] as const;
export type Band = (typeof BANDS)[number];

export const ALERT_STATUSES = ['detected', 'triaged', 'investigating', 'decided', 'closed'] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];
export const OPEN_STATUSES: AlertStatus[] = ['detected', 'triaged', 'investigating', 'decided'];

// `decided` is reached only through the decision (decider is not the assignee);
// `closed` only from `decided`.
export const ALERT_TRANSITIONS: Record<AlertStatus, AlertStatus[]> = {
  detected: ['triaged', 'investigating'],
  triaged: ['investigating'],
  investigating: ['triaged'],
  decided: ['closed'],
  closed: [],
};

// P2-RSK-2 attaches restrictions and freezes to the two *_requested outcomes.
export const DECISION_OUTCOMES = ['no_action', 'warning', 'restriction_requested', 'freeze_requested'] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

export const EVIDENCE_TYPES = [
  'job_event',
  'job',
  'disposal_trip',
  'photo',
  'ledger_journal',
  'transaction',
  'refund',
  'device',
  'location',
  'note',
  'other',
] as const;

export const EVENT = {
  created: 'created',
  signal: 'signal',
  assigned: 'assigned',
  status: 'status',
  note: 'note',
  evidence: 'evidence',
  decided: 'decided',
  closed: 'closed',
  // P2-RSK-2 (written only when the measure is linked to an alert).
  measurePlaced: 'measure_placed',
  confirmRequested: 'measure_confirm_requested',
  measureConfirmed: 'measure_confirmed',
  measureExpired: 'measure_expired',
  freezeRequested: 'freeze_requested',
  measureFrozen: 'measure_frozen',
  measureLifted: 'measure_lifted',
  appealSubmitted: 'appeal_submitted',
  appealDecisionRequested: 'appeal_decision_requested',
  appealDecided: 'appeal_decided',
} as const;

export const MAX_EVIDENCE = 200;
// A repeated signal of the same code raises the score up to this many times.
export const MAX_REPEAT = 3;
// Staff profile that receives alert notifications (Fraud & Risk Analyst).
export const RISK_PROFILE = 'FRA';
