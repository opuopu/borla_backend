// P2-RSK-1: hook points the existing flows call after their own change is
// committed. Each hook is fire-and-forget safe: it never throws, so a failure
// here (database, settings) cannot break cancellation, disposal, payments or
// location handling. Alerts never act on a person.
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { getSetting } from '../settings/settings.service';
import { RiskKind } from './risk.constants';
import { DISPOSAL_ALERT_CODES, disposalSignalKind, isImpossibleSpeed, speedKmh } from './risk.rules';
import { RiskSignal, raiseSignal } from './risk.service';

/** Runs `fn`; logs and swallows any error. Resolves null on failure. */
export const safeRisk = async <T>(label: string, fn: () => Promise<T>): Promise<T | null> => {
  try {
    return await fn();
  } catch (error) {
    console.error(`Risk hook ${label} failed:`, describeError(error));
    return null;
  }
};

export const zoneOfUser = async (userId: string): Promise<string | null> => {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { zoneId: true } });
  return u?.zoneId ?? null;
};

const send = async (signal: Omit<RiskSignal, 'zoneId'> & { zoneId?: string | null }) =>
  raiseSignal({ ...signal, zoneId: signal.zoneId ?? (await zoneOfUser(signal.subjectId)) });

// Location pings arrive every few seconds: one signal per rider per minute.
const lastPingSignal = new Map<string, number>();
const pingGate = (key: string, now: number) => {
  const last = lastPingSignal.get(key) ?? 0;
  if (now - last < 60_000) return false;
  lastPingSignal.set(key, now);
  if (lastPingSignal.size > 5000) lastPingSignal.clear();
  return true;
};

const minuteBucket = (now: number) => Math.floor(now / 60_000);

export const riskHooks = {
  /** Late-cancel threshold reached (CD-72 alert). */
  onLateCancelPattern: (p: { customerId: string; bookingId: string; count: number; windowDays: number }) =>
    safeRisk('late_cancel', async () =>
      send({
        kind: 'cancellation_pattern',
        subjectType: 'customer',
        subjectId: p.customerId,
        bookingId: p.bookingId,
        code: 'LATE_CANCEL_PATTERN',
        weight: Number(await getSetting('risk.weight.lateCancelPattern')),
        evidence: [{ type: 'job', id: p.bookingId, note: 'late cancellation' }],
        features: { lateCancels: p.count, windowDays: p.windowDays },
      }),
    ),

  /** A disposal trip was flagged by the automatic checks. */
  onDisposalFlagged: (p: { riderId: string; tripId: string; bookingIds: string[]; failed: string[] }) =>
    safeRisk('disposal_flag', async () => {
      const weight = Number(await getSetting('risk.weight.disposalFlag'));
      const mockWeight = Number(await getSetting('risk.weight.mockLocation'));
      const zoneId = await zoneOfUser(p.riderId);
      for (const code of p.failed.filter(c => DISPOSAL_ALERT_CODES.has(c))) {
        const kind = disposalSignalKind(code) as RiskKind;
        await raiseSignal({
          kind,
          subjectType: 'rider',
          subjectId: p.riderId,
          bookingId: p.bookingIds[0] ?? null,
          zoneId,
          code,
          weight: code === 'MOCK_LOCATION' ? mockWeight : weight,
          evidence: [{ type: 'disposal_trip', id: p.tripId, note: code }],
          features: { failed: p.failed },
        });
      }
    }),

  /** Hubtel reported a different (or no) amount for a collection. */
  onCollectionMismatch: (p: {
    transactionId: string;
    userId: string;
    isTopup: boolean;
    bookingId?: string | null;
    reason: string;
    expected: number;
    reported: number | null;
  }) =>
    safeRisk('amount_mismatch', async () =>
      send({
        kind: 'payment_anomaly',
        subjectType: p.isTopup ? 'rider' : 'customer',
        subjectId: p.userId,
        bookingId: p.bookingId ?? null,
        code: 'COLLECTION_AMOUNT_MISMATCH',
        weight: Number(await getSetting('risk.weight.amountMismatch')),
        evidence: [{ type: 'transaction', id: p.transactionId, note: p.reason }],
        features: { expectedPesewas: p.expected, reportedPesewas: p.reported },
      }),
    ),

  /** Two accepted pings with an impossible jump between them. */
  onJump: (p: {
    riderId: string;
    bookingId: string;
    distanceM: number;
    dtMs: number;
    now?: number;
  }) =>
    safeRisk('impossible_speed', async () => {
      const now = p.now ?? Date.now();
      if (!pingGate(`jump:${p.riderId}`, now)) return null;
      const max = Number(await getSetting('risk.maxSpeedKmh'));
      if (!isImpossibleSpeed(p.distanceM, p.dtMs, max)) return null;
      return send({
        kind: 'gps_integrity',
        subjectType: 'rider',
        subjectId: p.riderId,
        bookingId: p.bookingId,
        code: 'IMPOSSIBLE_SPEED',
        weight: Number(await getSetting('risk.weight.impossibleSpeed')),
        evidence: [
          {
            type: 'location',
            id: `${p.bookingId}:${minuteBucket(now)}`,
            note: `${Math.round(speedKmh(p.distanceM, p.dtMs))} km/h over ${Math.round(p.distanceM)} m`,
          },
        ],
        features: { maxSpeedKmh: max },
      });
    }),

  /** The app reported a mocked location on a ping. */
  onMockLocation: (p: { riderId: string; bookingId: string; now?: number }) =>
    safeRisk('mock_location', async () => {
      const now = p.now ?? Date.now();
      if (!pingGate(`mock:${p.riderId}`, now)) return null;
      return send({
        kind: 'gps_integrity',
        subjectType: 'rider',
        subjectId: p.riderId,
        bookingId: p.bookingId,
        code: 'MOCK_LOCATION',
        weight: Number(await getSetting('risk.weight.mockLocation')),
        evidence: [{ type: 'location', id: `${p.bookingId}:${minuteBucket(now)}`, note: 'mock location' }],
      });
    }),
};
