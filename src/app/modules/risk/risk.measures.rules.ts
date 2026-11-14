// P2-RSK-2: pure helpers for restrictions, freezes and appeals
// (support-and-risk.md "Restrictions, freezes and appeals").

export const MEASURE_KINDS = ['restriction', 'freeze'] as const;
export type MeasureKind = (typeof MEASURE_KINDS)[number];

export const MEASURE_STATUS = {
  active: 'active',
  expired: 'expired',
  lifted: 'lifted',
  superseded: 'superseded',
} as const;

export const APPEAL_STATUS = { open: 'open', decided: 'decided', closed: 'closed' } as const;
export const APPEAL_OUTCOMES = ['upheld', 'overturned'] as const;
export type AppealOutcome = (typeof APPEAL_OUTCOMES)[number];

// Reason codes (provisional list; the person sees the plain text, never the
// internal note or the evidence).
export const REASON_CODES = {
  SUSPECTED_DUMPING: 'We suspect waste was not delivered to an approved site.',
  GPS_MANIPULATION: 'We detected unusual location activity on your account.',
  PAYMENT_FRAUD: 'We detected unusual payment activity on your account.',
  REPEATED_CANCELLATIONS: 'Your account has a pattern of repeated cancellations.',
  ACCOUNT_ABUSE: 'We detected activity that breaks our terms of use.',
  SAFETY_CONCERN: 'We have a safety concern about your account.',
  OTHER: 'Your account is under review.',
} as const;
export type ReasonCode = keyof typeof REASON_CODES;
export const REASON_CODE_LIST = Object.keys(REASON_CODES) as [ReasonCode, ...ReasonCode[]];

export const RISK_STATUS = { none: 'none', restricted: 'restricted', frozen: 'frozen' } as const;
export type RiskStatus = (typeof RISK_STATUS)[keyof typeof RISK_STATUS];

/** A restricted or frozen account cannot take jobs or book (null = none). */
export const isRiskRestricted = (s: string | null | undefined) =>
  s === 'restricted' || s === 'frozen';

/** The cached status from the subject's active measures (freeze wins). */
export const riskStatusOf = (active: { kind: string }[]): RiskStatus =>
  active.some(m => m.kind === 'freeze')
    ? 'frozen'
    : active.some(m => m.kind === 'restriction')
      ? 'restricted'
      : 'none';

export const openKeyOfMeasure = (kind: string, subjectId: string) => `${kind}:${subjectId}`;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export const restrictionExpiry = (placedAt: Date, hours: number) =>
  new Date(placedAt.getTime() + hours * HOUR_MS);

/** Calendar-day deadline for the person to appeal (CD-59: 7 days). */
export const appealDeadline = (measureCreatedAt: Date, days: number) =>
  new Date(measureCreatedAt.getTime() + days * DAY_MS);

/**
 * Adds working days (Mon-Fri, UTC = Ghana time; holidays are not modelled,
 * provisional). The time of day is kept: a submission on Saturday counts its
 * first working day from Monday.
 */
export const addWorkingDays = (from: Date, days: number) => {
  const d = new Date(from.getTime());
  let left = days;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) left -= 1;
  }
  return d;
};
