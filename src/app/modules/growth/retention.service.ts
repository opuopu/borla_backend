import prisma from 'app/shared/prisma';
import AppError from '../../error/AppError';
import type { Access } from '../access/access.service';
import { ACCOUNT, PLATFORM_OWNER_ID } from '../ledger/ledger.constants';
import { resolveZones, scopeBookings } from '../kpi/kpi.zone';
import { maskedPhone } from '../person360/person360.masking';
import { getSetting } from '../settings/settings.service';
import {
  AllocationRow,
  CohortPeriod,
  DAY_MS,
  PaidJob,
  activeRiders,
  activityBands,
  churnProxy,
  cohortHeatmap,
  daysSince,
  matureRetention,
  medianDaysToSecondJob,
  rate,
  repeatCustomerRate,
  riderWeek4Retention,
  uniquePaidJobs,
  valueOf,
} from './retention.calc';

// BO-3 (CD-132): retention analytics. Read-only: nothing here changes a job, a
// wallet, an account status or sends a message.
//
// Zone scope: a paid job belongs to the zone of its rider (the rule the money
// KPIs use); a request belongs to the zone its pickup point lies in.

const DEFAULT_DAYS = 30;
const MAX_DAYS = 366;
const MAX_ALLOCATIONS = 100_000;
const MAX_BOOKINGS = 50_000;
const QUEUE_LIMIT = 100;
const CHURN_WINDOW_DAYS = 60;
const RETENTION_WINDOW_DAYS = 30;
const WIN_BACK_AFTER_DAYS = 31;
// Provisional: look-back of the first-pickup and repeated-expiry lists, and the
// number of expired requests that counts as "repeated".
const RECOVERY_LOOKBACK_DAYS = 30;
const REPEATED_EXPIRY_COUNT = 2;

const revenueAccountId = `platform:${PLATFORM_OWNER_ID}:${ACCOUNT.commissionRevenue.code}:GHS`;

export type TRetentionQuery = { from?: string; to?: string; zoneId?: string };

const windowOf = (q: TRetentionQuery) => {
  const now = new Date();
  const to = q.to ? new Date(q.to) : now;
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - DEFAULT_DAYS * DAY_MS);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
    throw new AppError(400, 'Invalid date range');
  }
  if (to.getTime() - from.getTime() > MAX_DAYS * DAY_MS) {
    throw new AppError(400, `Date range cannot exceed ${MAX_DAYS} days`);
  }
  // Figures "as of" the end of the period, never later than now.
  return { from, to, asOf: to.getTime() > now.getTime() ? now : to };
};

/** Every paid job (once per booking) with the zone of its rider. */
const loadPaidJobs = async (zones: string[] | null) => {
  const rows = await prisma.paymentAllocation.findMany({
    where: { status: 'allocated' },
    select: {
      bookingId: true,
      customerId: true,
      riderId: true,
      status: true,
      allocatedAt: true,
      grossPesewas: true,
      netPesewas: true,
      commissionPesewas: true,
    },
    orderBy: { allocatedAt: 'desc' },
    take: MAX_ALLOCATIONS,
  });
  let jobs: PaidJob[] = uniquePaidJobs(rows as AllocationRow[]);
  const riderIds = [...new Set(jobs.map(j => j.riderId).filter((id): id is string => !!id))];
  const riders = riderIds.length
    ? await prisma.user.findMany({
        where: { id: { in: riderIds } },
        select: { id: true, zoneId: true },
      })
    : [];
  const zoneOfRider = new Map(riders.map(r => [r.id, r.zoneId]));
  jobs = jobs.map(j => ({ ...j, zoneId: j.riderId ? (zoneOfRider.get(j.riderId) ?? null) : null }));
  if (zones) jobs = jobs.filter(j => !!j.zoneId && zones.includes(j.zoneId));
  return { jobs, truncated: rows.length >= MAX_ALLOCATIONS };
};

const expiredOf = (b: { expiredUnassignedAt: Date | null }) => !!b.expiredUnassignedAt;

/** Requests created in the window: first pickup completion, expiry and cancellation. */
const serviceHealth = async (from: Date, to: Date, zones: string[] | null, minSample: number) => {
  const where = await scopeBookings(zones, { createdAt: { gte: from, lte: to } });
  const bookings = await prisma.booking.findMany({
    where,
    select: { id: true, userId: true, status: true, createdAt: true, expiredUnassignedAt: true },
    orderBy: { createdAt: 'asc' },
    take: MAX_BOOKINGS,
  });
  const total = bookings.length;
  const expired = bookings.filter(expiredOf).length;
  const cancelled = bookings.filter(b => b.status === 'cancelled' && !expiredOf(b)).length;

  // First request of a customer = no earlier booking of that customer at all.
  const userIds = [...new Set(bookings.map(b => b.userId))];
  const earlier = userIds.length
    ? await prisma.booking.findMany({
        where: { userId: { in: userIds }, createdAt: { lt: from } },
        select: { userId: true },
        distinct: ['userId'],
      })
    : [];
  const hadEarlier = new Set(earlier.map(e => e.userId));
  const seen = new Set<string>();
  let firstResolved = 0;
  let firstCompleted = 0;
  for (const b of bookings) {
    if (hadEarlier.has(b.userId) || seen.has(b.userId)) continue;
    seen.add(b.userId);
    const ended = b.status === 'completed' || b.status === 'cancelled' || expiredOf(b);
    if (!ended) continue; // still open: not counted either way
    firstResolved += 1;
    if (b.status === 'completed') firstCompleted += 1;
  }

  return {
    requests: total,
    firstPickupCompletion: rate(firstCompleted, firstResolved, minSample),
    failedExpired: rate(expired, total, minSample),
    cancellation: rate(cancelled, total, minSample),
    truncated: total >= MAX_BOOKINGS,
  };
};

/** CSAT of support cases rated in the window. Cases carry no zone: N/A for a zone view. */
const csatOf = async (from: Date, to: Date, zones: string[] | null, minSample: number) => {
  if (zones) return { average: null as number | null, responses: 0, smallSample: false, zoneScoped: true };
  const agg = await prisma.supportCase.aggregate({
    where: { csatAt: { gte: from, lte: to }, csatScore: { not: null } },
    _avg: { csatScore: true },
    _count: { csatScore: true },
  });
  const responses = agg._count.csatScore;
  return {
    average: responses > 0 && agg._avg.csatScore != null ? Math.round(agg._avg.csatScore * 100) / 100 : null,
    responses,
    smallSample: responses > 0 && responses < minSample,
    zoneScoped: false,
  };
};

/**
 * Platform fee check for an all-zones view (the ledger has no zone). The
 * credits to the commission revenue account in the window are compared with
 * the fees of every allocation made in the window, whatever its status now
 * (a later refund does not change what was posted then). Reversals (debits)
 * are reported on their own; `earnedNow` is the fee of the jobs that are still
 * paid, which is lower than the credits by the jobs refunded since.
 */
const feeReconciliation = async (from: Date, to: Date, zones: string[] | null, earnedNowPesewas: number) => {
  if (zones) return null;
  const [sums, posted] = await Promise.all([
    prisma.ledgerEntry.groupBy({
      by: ['direction'],
      where: { accountId: revenueAccountId, createdAt: { gte: from, lte: to } },
      _sum: { amountPesewas: true },
    }),
    prisma.paymentAllocation.aggregate({
      where: { allocatedAt: { gte: from, lte: to } },
      _sum: { commissionPesewas: true },
    }),
  ]);
  const sumOf = (d: string) => sums.find(s => s.direction === d)?._sum.amountPesewas ?? 0;
  const credits = sumOf('CREDIT');
  const debits = sumOf('DEBIT');
  const allocationFees = posted._sum.commissionPesewas ?? 0;
  return {
    ledgerCreditsPesewas: credits,
    allocationFeesPesewas: allocationFees,
    differencePesewas: credits - allocationFees,
    reconciled: credits === allocationFees,
    ledgerReversalsPesewas: debits,
    ledgerNetPesewas: credits - debits,
    earnedNowPesewas,
  };
};

/** Refunds completed in the window. A refunded job has no zone here, so a zone view shows N/A. */
const refundsOf = async (from: Date, to: Date, zones: string[] | null) => {
  if (zones) return { count: null as number | null, amountPesewas: null as number | null, zoneScoped: true };
  const agg = await prisma.refund.aggregate({
    where: { status: 'succeeded', completedAt: { gte: from, lte: to } },
    _sum: { amountPesewas: true },
    _count: { _all: true },
  });
  return { count: agg._count._all, amountPesewas: agg._sum.amountPesewas ?? 0, zoneScoped: false };
};

const zoneComparison = async (jobs: PaidJob[], from: Date, to: Date, asOf: Date, minSample: number) => {
  const byZone = new Map<string, PaidJob[]>();
  for (const j of jobs) {
    const key = j.zoneId ?? 'none';
    const list = byZone.get(key);
    if (list) list.push(j);
    else byZone.set(key, [j]);
  }
  const ids = [...byZone.keys()].filter(k => k !== 'none');
  const zones = ids.length
    ? await prisma.zone.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
    : [];
  const nameOf = new Map(zones.map(z => [z.id, z.name]));
  return [...byZone.entries()]
    .map(([zoneId, list]) => {
      const value = valueOf(list, from, to);
      return {
        zoneId: zoneId === 'none' ? null : zoneId,
        name: zoneId === 'none' ? null : (nameOf.get(zoneId) ?? null),
        ...value,
        activeCustomers: activityBands(list, asOf).active,
        repeatRate: repeatCustomerRate(list, from, to, minSample),
        retention30: matureRetention(list, from, to, asOf, RETENTION_WINDOW_DAYS, minSample),
      };
    })
    .sort((a, b) => b.paidJobs - a.paidJobs);
};

const summary = async (q: TRetentionQuery, access: Access) => {
  const { from, to, asOf } = windowOf(q);
  const zones = resolveZones(access, q.zoneId);
  const minSample = Number(await getSetting('growth.retention.minSampleSize'));
  const { jobs, truncated } = await loadPaidJobs(zones);
  const known = jobs.filter(j => j.paidAt.getTime() <= asOf.getTime());

  const value = valueOf(known, from, to);
  const [health, csat, refunds, reconciliation, byZone] = await Promise.all([
    serviceHealth(from, to, zones, minSample),
    csatOf(from, to, zones, minSample),
    refundsOf(from, to, zones),
    feeReconciliation(from, to, zones, value.earnedPlatformFeesPesewas),
    zoneComparison(known, from, to, asOf, minSample),
  ]);
  const bands = activityBands(known, asOf);

  return {
    window: { from: from.toISOString(), to: to.toISOString(), asOf: asOf.toISOString() },
    zoneIds: zones,
    minSampleSize: minSample,
    truncated: truncated || health.truncated,
    customers: {
      ...bands,
      repeatRate: repeatCustomerRate(known, from, to, minSample),
      retention30: matureRetention(known, from, to, asOf, RETENTION_WINDOW_DAYS, minSample),
      // A proxy on a fixed cohort and a disclosed window; not confirmed churn.
      churnProxy: churnProxy(known, asOf, CHURN_WINDOW_DAYS, minSample),
      medianDaysToSecondJob: medianDaysToSecondJob(known),
    },
    riders: {
      active: activeRiders(known, asOf),
      week4Retention: riderWeek4Retention(known, from, to, asOf, minSample),
    },
    serviceHealth: { ...health, csat },
    // Paid service value is what customers paid for the service before tax; it
    // is not revenue. Platform revenue is the earned platform fee only.
    value: { ...value, refunds, feeReconciliation: reconciliation },
    byZone,
  };
};

export type TCohortQuery = { period?: CohortPeriod; zoneId?: string };

const cohorts = async (q: TCohortQuery, access: Access) => {
  const zones = resolveZones(access, q.zoneId);
  const period = q.period ?? 'week';
  const minSample = Number(await getSetting('growth.retention.minSampleSize'));
  const { jobs, truncated } = await loadPaidJobs(zones);
  const now = new Date();
  return {
    period,
    asOf: now.toISOString(),
    minSampleSize: minSample,
    truncated,
    rows: cohortHeatmap(jobs, now, {
      period,
      cohorts: period === 'week' ? 12 : 6,
      offsets: period === 'week' ? 8 : 6,
      minSample,
    }),
  };
};

// ---- recovery queue ---------------------------------------------------------

type Person = { id: string; name: string; phoneNumber: string | null };

const peopleOf = async (ids: string[], role?: 'rider') => {
  if (!ids.length) return new Map<string, Person>();
  const rows = await prisma.user.findMany({
    where: { id: { in: ids }, isDeleted: false, status: 'active', ...(role ? { role } : {}) },
    select: { id: true, name: true, phoneNumber: true },
  });
  return new Map(rows.map(r => [r.id, r]));
};

const personView = (p: Person) => ({ userId: p.id, name: p.name, phone: maskedPhone(p.phoneNumber) });

/** Customers with marketing consent granted on at least one channel (latest row per channel wins). */
const marketingChannels = async (userIds: string[]) => {
  const out = new Map<string, string[]>();
  if (!userIds.length) return out;
  const rows = await prisma.consentRecord.findMany({
    where: { userId: { in: userIds }, purpose: 'marketing' },
    select: { userId: true, channel: true, status: true },
    orderBy: { createdAt: 'asc' },
  });
  const latest = new Map<string, string>();
  for (const r of rows) latest.set(`${r.userId}|${r.channel}`, r.status);
  for (const [key, status] of latest) {
    if (status !== 'granted') continue;
    const [userId, channel] = key.split('|');
    out.set(userId, [...(out.get(userId) ?? []), channel]);
  }
  return out;
};

const lastByKey = (jobs: PaidJob[], keyOf: (j: PaidJob) => string | null) => {
  const m = new Map<string, number>();
  for (const j of jobs) {
    const key = keyOf(j);
    if (!key) continue;
    const t = j.paidAt.getTime();
    if ((m.get(key) ?? 0) < t) m.set(key, t);
  }
  return m;
};

const recovery = async (q: { zoneId?: string }, access: Access) => {
  const zones = resolveZones(access, q.zoneId);
  const now = new Date();
  const since = new Date(now.getTime() - RECOVERY_LOOKBACK_DAYS * DAY_MS);
  const riderInactivityDays = Number(await getSetting('growth.retention.riderInactivityDays'));
  const { jobs } = await loadPaidJobs(zones);
  const paidCustomers = new Set(jobs.map(j => j.customerId));

  // 1 + 2: requests of the look-back window.
  const where = await scopeBookings(zones, { createdAt: { gte: since } });
  const recent = await prisma.booking.findMany({
    where,
    select: { id: true, jobNumber: true, userId: true, status: true, createdAt: true, expiredUnassignedAt: true },
    orderBy: { createdAt: 'asc' },
    take: MAX_BOOKINGS,
  });
  const recentUsers = [...new Set(recent.map(b => b.userId))];
  const earlier = recentUsers.length
    ? await prisma.booking.findMany({
        where: { userId: { in: recentUsers }, createdAt: { lt: since } },
        select: { userId: true },
        distinct: ['userId'],
      })
    : [];
  const hadEarlier = new Set(earlier.map(e => e.userId));

  const firstFailed: { userId: string; bookingId: string; jobNumber: string | null; at: Date; reason: string }[] = [];
  const seen = new Set<string>();
  const expiredByUser = new Map<string, { count: number; last: Date }>();
  for (const b of recent) {
    if (expiredOf(b)) {
      const e = expiredByUser.get(b.userId) ?? { count: 0, last: b.createdAt };
      expiredByUser.set(b.userId, { count: e.count + 1, last: b.createdAt });
    }
    if (hadEarlier.has(b.userId) || seen.has(b.userId)) continue;
    seen.add(b.userId);
    const failed = expiredOf(b) || b.status === 'cancelled';
    if (failed && !paidCustomers.has(b.userId)) {
      firstFailed.push({
        userId: b.userId,
        bookingId: b.id,
        jobNumber: b.jobNumber,
        at: b.createdAt,
        reason: expiredOf(b) ? 'expired_unassigned' : 'cancelled',
      });
    }
  }
  const repeated = [...expiredByUser.entries()]
    .filter(([, e]) => e.count >= REPEATED_EXPIRY_COUNT)
    .sort((a, b) => b[1].count - a[1].count);

  // 3: win-back candidates (last paid job 31+ days ago), most recent first.
  const lastPaid = lastByKey(jobs, j => j.customerId);
  const lapsed = [...lastPaid.entries()]
    .filter(([, t]) => daysSince(t, now) >= WIN_BACK_AFTER_DAYS)
    .sort((a, b) => b[1] - a[1]);
  const consent = await marketingChannels(lapsed.map(([id]) => id));
  const winBack = lapsed.filter(([id]) => consent.has(id));

  // 4: active verified riders with no completed job in the period.
  const riderLast = lastByKey(jobs, j => j.riderId);
  const riders = await prisma.user.findMany({
    where: {
      role: 'rider',
      riderVerified: true,
      status: 'active',
      isDeleted: false,
      createdAt: { lt: new Date(now.getTime() - riderInactivityDays * DAY_MS) },
      ...(zones ? { zoneId: { in: zones } } : {}),
    },
    select: { id: true, name: true, phoneNumber: true, zoneId: true },
    take: MAX_BOOKINGS,
  });
  const idleRiders = riders
    .map(r => ({ rider: r, last: riderLast.get(r.id) ?? null }))
    .filter(r => r.last === null || daysSince(r.last, now) >= riderInactivityDays)
    .sort((a, b) => (b.last ?? 0) - (a.last ?? 0));

  const people = await peopleOf([
    ...firstFailed.slice(-QUEUE_LIMIT).map(f => f.userId),
    ...repeated.slice(0, QUEUE_LIMIT).map(([id]) => id),
    ...winBack.slice(0, QUEUE_LIMIT).map(([id]) => id),
  ]);
  const withPerson = <T extends { userId: string }>(rows: T[]) =>
    rows.flatMap(r => {
      const p = people.get(r.userId);
      return p ? [{ ...r, ...personView(p) }] : [];
    });

  return {
    asOf: now.toISOString(),
    zoneIds: zones,
    lookbackDays: RECOVERY_LOOKBACK_DAYS,
    riderInactivityDays,
    // Lists only: no message is sent and no account is changed from here.
    firstPickupFailure: {
      team: 'customer_experience',
      total: firstFailed.length,
      rows: withPerson(firstFailed.slice(-QUEUE_LIMIT).reverse()),
    },
    repeatedExpiry: {
      team: 'operations',
      total: repeated.length,
      rows: withPerson(
        repeated.slice(0, QUEUE_LIMIT).map(([userId, e]) => ({ userId, expiredRequests: e.count, lastAt: e.last })),
      ),
    },
    winBack: {
      team: 'growth',
      // Customers without marketing consent are never listed.
      total: winBack.length,
      excludedNoConsent: lapsed.length - winBack.length,
      rows: withPerson(
        winBack.slice(0, QUEUE_LIMIT).map(([userId, t]) => ({
          userId,
          lastPaidAt: new Date(t),
          daysInactive: daysSince(t, now),
          channels: consent.get(userId) ?? [],
        })),
      ),
    },
    riderInactivity: {
      team: 'rider_manager',
      total: idleRiders.length,
      rows: idleRiders.slice(0, QUEUE_LIMIT).map(r => ({
        ...personView(r.rider),
        zoneId: r.rider.zoneId,
        lastJobAt: r.last ? new Date(r.last) : null,
        daysInactive: r.last ? daysSince(r.last, now) : null,
      })),
    },
  };
};

export const retentionServices = { summary, cohorts, recovery };
