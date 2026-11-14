// P2-RSK-1: pure scoring rules (no database). Weights and thresholds come from
// settings `risk.*`; the rule version is stored on every alert.
import { Band, MAX_EVIDENCE, MAX_REPEAT } from './risk.constants';

export type RiskEvidence = {
  type: string;
  id: string;
  note?: string;
  at: string;
  by?: string | null;
};

export type SignalCounts = Record<string, { weight: number; count: number }>;

export type SignalInput = {
  code: string;
  weight: number;
  evidence: Array<Omit<RiskEvidence, 'at'> & { at?: string }>;
};

/** CD-66 bands: 0-30 low, 31-60 medium, 61-80 high, 81-100 critical. */
export const bandOf = (score: number): Band => {
  if (score <= 30) return 'low';
  if (score <= 60) return 'medium';
  if (score <= 80) return 'high';
  return 'critical';
};

/** Sum of each code's weight (a repeated code counts up to MAX_REPEAT times), capped at 100. */
export const scoreOf = (signals: SignalCounts): number => {
  let sum = 0;
  for (const s of Object.values(signals)) {
    sum += Math.max(0, Math.trunc(s.weight)) * Math.min(Math.max(s.count, 0), MAX_REPEAT);
  }
  return Math.min(100, sum);
};

const refKey = (e: { type: string; id: string }) => `${e.type}:${e.id}`;

/**
 * Merges one signal into an open alert (or starts one). Evidence refs already
 * on the alert are ignored, so the same event raised twice changes nothing.
 * A signal with at least one new ref adds one occurrence of its code.
 */
export const mergeSignal = (
  existing: { signals: SignalCounts; evidence: RiskEvidence[] } | null,
  signal: SignalInput,
  now: Date = new Date(),
) => {
  const signals: SignalCounts = { ...(existing?.signals ?? {}) };
  const evidence: RiskEvidence[] = [...(existing?.evidence ?? [])];
  const seen = new Set(evidence.map(refKey));
  let added = 0;
  for (const e of signal.evidence) {
    if (seen.has(refKey(e))) continue;
    seen.add(refKey(e));
    evidence.push({ ...e, at: e.at ?? now.toISOString() });
    added += 1;
  }
  if (added > 0) {
    const prev = signals[signal.code];
    signals[signal.code] = { weight: signal.weight, count: (prev?.count ?? 0) + 1 };
  }
  const trimmed = evidence.length > MAX_EVIDENCE ? evidence.slice(-MAX_EVIDENCE) : evidence;
  const score = scoreOf(signals);
  return {
    signals,
    evidence: trimmed,
    added,
    score,
    band: bandOf(score),
    reasonCodes: Object.keys(signals),
  };
};

// ---- rule predicates -------------------------------------------------------

export const speedKmh = (distanceM: number, dtMs: number) =>
  dtMs <= 0 ? 0 : (distanceM / 1000) / (dtMs / 3_600_000);

export const isImpossibleSpeed = (distanceM: number, dtMs: number, maxKmh: number) =>
  speedKmh(distanceM, dtMs) > maxKmh;

export const isFastCompletion = (startedAt: Date, completedAt: Date, minMinutes: number) => {
  const minutes = (completedAt.getTime() - startedAt.getTime()) / 60_000;
  return minutes >= 0 && minutes < minMinutes;
};

/** Disposal check codes that make an alert, and the queue each belongs to. */
export const disposalSignalKind = (code: string) =>
  code === 'MOCK_LOCATION' ? 'gps_integrity' : 'suspected_dumping';

export const DISPOSAL_ALERT_CODES = new Set([
  'OUTSIDE_GEOFENCE_AT_PHOTO',
  'SHORT_DWELL',
  'LATE_EVIDENCE',
  'STALE_ARRIVAL',
  'NO_PHOTO',
  'MOCK_LOCATION',
]);
