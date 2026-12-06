import { CHECK_GROUP_OF, ETA_ASSUMED_SPEED_KMH, TExclusion } from './dispatch.constants';

/** AP-15d: straight-line distance over a planning speed; null when unknown. */
export const etaMinutesOf = (distanceKm: number | null) =>
  distanceKm === null
    ? null
    : Math.max(1, Math.ceil((distanceKm / ETA_ASSUMED_SPEED_KMH) * 60));

/**
 * AP-15d: the reason codes grouped by check, for the Dispatch screen. Distance
 * and acceptance rate have no setting yet (section 7), so they are reported as
 * not checked, never as passed.
 */
export const candidateChecks = (reasons: string[]) => {
  const groups = ['account', 'zone', 'availability', 'wallet', 'capacity', 'safety'] as const;
  const checks: Record<string, { status: 'pass' | 'fail' | 'not_checked'; reasons: string[] }> = {};
  for (const g of groups) {
    const failed = reasons.filter(r => CHECK_GROUP_OF[r as TExclusion] === g);
    checks[g] = { status: failed.length ? 'fail' : 'pass', reasons: failed };
  }
  checks.distance = { status: 'not_checked', reasons: [] };
  checks.acceptance = { status: 'not_checked', reasons: [] };
  return { checks };
};
