// BO-2 (CD-132): facts the segment rules read. Everything comes from stored,
// verified records: a paid job is a completed job that was paid and not
// refunded, and one Job ID counts once (payment retries and duplicate callbacks
// do not add rows to `bookings`). Read-only.
import prisma from '../../shared/prisma';
import { isPointInsideBoundary } from '../bookings/booking.utils';
import { Facts, SegmentEntity } from './segment.rules';

const DAY_MS = 86_400_000;
/** Newest completed jobs read in one pass; older ones are not counted (flag `truncated`). */
export const BOOKING_SCAN_CAP = 200_000;
const MARKETING_CHANNELS = ['in_app', 'email', 'sms'];

export type Person = {
  userId: string;
  name: string;
  phoneNumber: string | null;
  email: string | null;
  zoneId: string | null;
  active: boolean;
  facts: Facts;
};

export type PaidJob = { personId: string; at: Date | null; pricePesewas: number };

const daysBetween = (now: Date, then: Date) => Math.floor((now.getTime() - then.getTime()) / DAY_MS);

/** Pure: paid-job facts of one person. `jobs` must already be distinct by Job ID. */
export const paidJobFacts = (jobs: PaidJob[], now: Date) => {
  let last: Date | null = null;
  let in7 = 0;
  let in30 = 0;
  let spend30 = 0;
  for (const j of jobs) {
    if (!j.at) continue;
    if (!last || j.at > last) last = j.at;
    const age = now.getTime() - j.at.getTime();
    if (age <= 7 * DAY_MS) in7 += 1;
    if (age <= 30 * DAY_MS) {
      in30 += 1;
      spend30 += j.pricePesewas;
    }
  }
  return {
    lifetime: jobs.length,
    in7,
    in30,
    spend30,
    daysSinceLast: last ? daysBetween(now, last) : null,
  };
};

const pointOf = (location: unknown): [number, number] | null => {
  const c = (location as { coordinates?: unknown } | null)?.coordinates;
  if (!Array.isArray(c) || c.length !== 2) return null;
  const [lng, lat] = c.map(Number);
  return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null;
};

const push = <T>(map: Map<string, T[]>, key: string, value: T) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/**
 * Everyone of one entity type with their facts and zone. A customer's zone is
 * the zone of the pickup point of their latest paid job (a booking has no zone
 * field); a rider's zone is the assigned zone.
 */
export const loadPeople = async (
  entity: SegmentEntity,
  now = new Date(),
): Promise<{ people: Person[]; truncated: boolean }> => {
  const isRider = entity === 'rider';
  const [users, bookings, zones] = await Promise.all([
    prisma.user.findMany({
      where: { role: isRider ? 'rider' : { in: ['user', 'institute'] }, isDeleted: false },
      select: {
        id: true,
        name: true,
        phoneNumber: true,
        email: true,
        status: true,
        createdAt: true,
        zoneId: true,
        riderVerified: true,
        riskStatus: true,
      },
    }),
    prisma.booking.findMany({
      where: { status: 'completed' },
      orderBy: { completedAt: 'desc' },
      take: BOOKING_SCAN_CAP,
      select: {
        id: true,
        userId: true,
        riderId: true,
        completedAt: true,
        paidAt: true,
        pricePesewas: true,
        isPaid: true,
        isPaidByCustomer: true,
        isRefunded: true,
        pickupLocation: true,
      },
    }),
    isRider ? Promise.resolve([]) : prisma.zone.findMany({ where: { isDeleted: false }, select: { id: true, boundary: true } }),
  ]);

  const jobsOf = new Map<string, PaidJob[]>();
  const lastPickup = new Map<string, { at: number; location: unknown }>();
  const seen = new Set<string>();
  for (const b of bookings) {
    if (seen.has(b.id)) continue;
    seen.add(b.id);
    if (!(b.isPaid || b.isPaidByCustomer) || b.isRefunded) continue;
    const personId = isRider ? b.riderId : b.userId;
    if (!personId) continue;
    const at = b.completedAt ?? b.paidAt ?? null;
    push(jobsOf, personId, { personId, at, pricePesewas: b.pricePesewas ?? 0 });
    if (!isRider && at) {
      const prev = lastPickup.get(personId);
      if (!prev || at.getTime() > prev.at) lastPickup.set(personId, { at: at.getTime(), location: b.pickupLocation });
    }
  }

  const since90 = new Date(now.getTime() - 90 * DAY_MS);
  const failed = new Map<string, number>();
  const lowRatings = new Map<string, number>();
  const ratingSum = new Map<string, { sum: number; n: number }>();
  const ratings = await prisma.rating.findMany({
    where: { createdAt: { gte: since90 } },
    select: { rating: true, booking: { select: { userId: true, riderId: true } } },
  });
  for (const r of ratings) {
    if (isRider) {
      const id = r.booking?.riderId;
      if (!id) continue;
      const cur = ratingSum.get(id) ?? { sum: 0, n: 0 };
      ratingSum.set(id, { sum: cur.sum + r.rating, n: cur.n + 1 });
    } else if (r.rating <= 2 && r.booking?.userId) {
      lowRatings.set(r.booking.userId, (lowRatings.get(r.booking.userId) ?? 0) + 1);
    }
  }
  if (!isRider) {
    const rows = await prisma.booking.findMany({
      where: {
        createdAt: { gte: since90 },
        OR: [{ status: 'cancelled' }, { expiredUnassignedAt: { gte: since90 } }],
      },
      select: { userId: true },
    });
    for (const row of rows) failed.set(row.userId, (failed.get(row.userId) ?? 0) + 1);
  }

  const zoneOfPickup = (location: unknown): string | null => {
    const p = pointOf(location);
    if (!p) return null;
    return zones.find(z => isPointInsideBoundary(p, z.boundary))?.id ?? null;
  };

  const people = users.map((u): Person => {
    const paid = paidJobFacts(jobsOf.get(u.id) ?? [], now);
    const base = { daysSinceRegistered: daysBetween(now, u.createdAt), accountActive: u.status === 'active' };
    let facts: Facts;
    let zoneId: string | null;
    if (isRider) {
      const rating = ratingSum.get(u.id);
      zoneId = u.zoneId ?? null;
      facts = {
        ...base,
        kycVerified: !!u.riderVerified,
        lifetimeCompletedJobs: paid.lifetime,
        completedJobs7d: paid.in7,
        completedJobs30d: paid.in30,
        daysSinceLastCompletedJob: paid.daysSinceLast,
        avgRating90d: rating ? Math.round((rating.sum / rating.n) * 100) / 100 : null,
        ratingCount90d: rating?.n ?? 0,
        restricted: u.riskStatus === 'restricted' || u.riskStatus === 'frozen',
      };
    } else {
      const pickup = lastPickup.get(u.id);
      zoneId = pickup ? zoneOfPickup(pickup.location) : null;
      facts = {
        ...base,
        lifetimePaidJobs: paid.lifetime,
        paidJobs30d: paid.in30,
        spendPesewas30d: paid.spend30,
        daysSinceLastPaidJob: paid.daysSinceLast,
        failedOrExpiredJobs90d: failed.get(u.id) ?? 0,
        lowRatings90d: lowRatings.get(u.id) ?? 0,
      };
    }
    return {
      userId: u.id,
      name: u.name,
      phoneNumber: u.phoneNumber ?? null,
      email: u.email ?? null,
      zoneId,
      active: u.status === 'active',
      facts,
    };
  });
  return { people, truncated: bookings.length >= BOOKING_SCAN_CAP };
};

/**
 * Marketing channels each user has opted in to (consent rows are append-only,
 * the latest row per channel wins, no row = not opted in). Users without any
 * granted marketing channel are absent from the map.
 */
export const marketingOptIns = async (userIds?: string[]): Promise<Map<string, Set<string>>> => {
  const rows = await prisma.consentRecord.findMany({
    where: {
      purpose: 'marketing',
      channel: { in: MARKETING_CHANNELS },
      ...(userIds ? { userId: { in: userIds } } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { userId: true, channel: true, status: true },
  });
  const decided = new Set<string>();
  const out = new Map<string, Set<string>>();
  for (const r of rows) {
    const key = `${r.userId}:${r.channel}`;
    if (decided.has(key)) continue;
    decided.add(key);
    if (r.status !== 'granted') continue;
    const set = out.get(r.userId) ?? new Set<string>();
    set.add(r.channel);
    out.set(r.userId, set);
  }
  return out;
};
