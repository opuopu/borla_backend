import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Prisma } from '../../../generated/prisma';
import { Access } from '../access/access.service';
import { ACCOUNT, PLATFORM_OWNER_ID } from '../ledger/ledger.constants';
import { checkDrift } from '../ledger/ledger.service';
import { SEARCH_PAUSED } from '../dispatch/dispatch.late.service';
import { OPEN_STATUSES } from '../supportCases/supportCase.constants';
import { TRIP_STATUS } from '../disposal/disposal.constants';
import { settingsServices } from '../settings/settings.service';
import { bookingIdsInZones, resolveZones, riderIdsInZones, scopeBookings } from './kpi.zone';

// AP-4: read-only KPI strip and action list for the admin Overview (CD-66).
// Definitions below are the ones shown in the dashboard tooltips. The client
// blueprint section 12 is not in the docs; the measures used are the success
// measures in prd-and-journeys.md. Anything the data cannot give is returned
// with available=false and a reason, never estimated.

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 366;
const MAX_ROWS = 50_000;
const DRIFT_TTL_MS = 5 * 60_000;

type Unit = 'count' | 'percent' | 'pesewas' | 'seconds' | 'ratio';

type KpiDef = {
  key: string;
  label: string;
  unit: Unit;
  /** true = higher is better, false = lower is better, null = neutral. */
  higherIsBetter: boolean | null;
  definition: string;
};

const DEFS: KpiDef[] = [
  { key: 'jobsRequested', label: 'Jobs requested', unit: 'count', higherIsBetter: null, definition: 'Bookings created in the period (pickup inside the selected zone).' },
  { key: 'completionRate', label: 'Completion rate', unit: 'percent', higherIsBetter: true, definition: 'Of the bookings created in the period, the share that reached completed.' },
  { key: 'cancellationRate', label: 'Cancellation rate', unit: 'percent', higherIsBetter: false, definition: 'Of the bookings created in the period, the share that ended cancelled.' },
  { key: 'medianTimeToAssignment', label: 'Median time to assignment', unit: 'seconds', higherIsBetter: false, definition: 'Median of (accepted time - created time) for bookings created in the period that a rider accepted.' },
  { key: 'expiredUnassigned', label: 'Expired unassigned', unit: 'count', higherIsBetter: false, definition: 'Jobs whose rider search expired with no rider (EXPIRED_UNASSIGNED) in the period.' },
  { key: 'offerAcceptanceRate', label: 'Offer acceptance rate', unit: 'percent', higherIsBetter: true, definition: 'Of the offers answered or expired in the period, the share a rider accepted.' },
  { key: 'medianTimeToAccept', label: 'Median time to accept an offer', unit: 'seconds', higherIsBetter: false, definition: 'Median of (response time - offer time) over accepted offers made in the period.' },
  { key: 'avgPickupsPerRiderDay', label: 'Pickups per active rider-day', unit: 'ratio', higherIsBetter: true, definition: 'Jobs completed in the period divided by the number of distinct (rider, day) pairs with a completed job. The daily target of 25 is not a configurable setting yet.' },
  { key: 'commissionRevenue', label: 'Commission revenue', unit: 'pesewas', higherIsBetter: true, definition: 'Net credits to the platform commission revenue account in the period (allocation postings less reversals), attributed by the rider zone. Rider-collected cash is not counted as revenue.' },
  { key: 'customerReceivable', label: 'Customer receivable outstanding', unit: 'pesewas', higherIsBetter: false, definition: 'Sum of outstanding customer receivables (MoMo failed after pickup) right now.' },
  { key: 'refundsPaid', label: 'Refunds paid', unit: 'pesewas', higherIsBetter: false, definition: 'Total of refunds that succeeded in the period.' },
  { key: 'medianRefundTurnaround', label: 'Median refund turnaround', unit: 'seconds', higherIsBetter: false, definition: 'Median of (completed time - requested time) over refunds that succeeded in the period.' },
  { key: 'disposalVerifiedShare', label: 'Disposals verified', unit: 'percent', higherIsBetter: true, definition: 'Of the disposal trips started in the period that have a result, the share verified (the rest are flagged or rejected).' },
  { key: 'medianFirstResponse', label: 'Median support first response', unit: 'seconds', higherIsBetter: false, definition: 'Median of (first response - case created) over support cases created in the period that got a response.' },
  { key: 'supportSlaBreachRate', label: 'Support SLA breaches', unit: 'percent', higherIsBetter: false, definition: 'Of the support cases created in the period, the share whose first response took longer than support.firstResponseTargetMinutes (15) or whose resolution took longer than support.resolutionTargetHours (24); open cases count once they are past a target.' },
  { key: 'ridersOnline', label: 'Riders online now', unit: 'count', higherIsBetter: null, definition: 'Verified riders whose presence is online right now (point in time, no comparison).' },
];

const NOT_AVAILABLE: { key: string; label: string; unit: Unit; definition: string; reason: string }[] = [];

const POINT_IN_TIME = new Set(['ridersOnline', 'customerReceivable']);

const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
};

const pct = (num: number, den: number): number | null =>
  den === 0 ? null : Math.round((num / den) * 1000) / 10;

const secondsBetween = (a: Date, b: Date) =>
  Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000));

const parseDate = (value: unknown, name: string): Date | undefined => {
  if (value === undefined || value === '') return undefined;
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) {
    throw new AppError(httpStatus.BAD_REQUEST, `Invalid ${name} date`);
  }
  return d;
};

type Zones = string[] | null;
type Values = Record<string, number | null>;

const revenueAccountId = `platform:${PLATFORM_OWNER_ID}:${ACCOUNT.commissionRevenue.code}:GHS`;

/** Net credit to the commission revenue account in the window (integer pesewas). */
const revenueNet = async (riderIds: string[] | null, from: Date, to: Date): Promise<number> => {
  const where: Prisma.LedgerEntryWhereInput = {
    accountId: revenueAccountId,
    createdAt: { gte: from, lte: to },
  };
  if (riderIds) {
    const journals = await prisma.ledgerJournal.findMany({
      where: { createdAt: { gte: from, lte: to }, riderId: { in: riderIds } },
      select: { id: true },
      take: MAX_ROWS,
    });
    where.journalId = { in: journals.map(j => j.id) };
  }
  const sums = await prisma.ledgerEntry.groupBy({
    by: ['direction'],
    where,
    _sum: { amountPesewas: true },
  });
  let net = 0;
  for (const s of sums) {
    net += (s.direction === 'CREDIT' ? 1 : -1) * (s._sum.amountPesewas ?? 0);
  }
  return net;
};

const receivableOutstanding = async (zones: Zones): Promise<number> => {
  const riderIds = zones ? await riderIdsInZones(zones) : null;
  const agg = await prisma.paymentAllocation.aggregate({
    where: {
      receivableOutstandingPesewas: { gt: 0 },
      ...(riderIds ? { riderId: { in: riderIds } } : {}),
    },
    _sum: { receivableOutstandingPesewas: true },
  });
  return agg._sum.receivableOutstandingPesewas ?? 0;
};

const periodValues = async (zones: Zones, from: Date, to: Date): Promise<Values> => {
  const [slaFirst, slaResolve] = await Promise.all([
    settingsServices.resolveSetting('support.firstResponseTargetMinutes'),
    settingsServices.resolveSetting('support.resolutionTargetHours'),
  ]);
  const slaFirstMs = Number(slaFirst.value) * 60_000;
  const slaResolveMs = Number(slaResolve.value) * 3_600_000;
  const riderIds = zones ? await riderIdsInZones(zones) : null;
  const refundBookingIds = zones
    ? await bookingIdsInZones(zones, { updatedAt: { gte: from } })
    : null;

  const [cohort, expiredCount, offers, completedRows, revenue, refunds, trips, cases] =
    await Promise.all([
      prisma.booking.findMany({
        where: await scopeBookings(zones, { createdAt: { gte: from, lte: to } }),
        select: { status: true, createdAt: true, acceptedAt: true },
        take: MAX_ROWS,
      }),
      prisma.booking.count({
        where: await scopeBookings(zones, { expiredUnassignedAt: { gte: from, lte: to } }),
      }),
      prisma.jobOffer.findMany({
        where: {
          offeredAt: { gte: from, lte: to },
          status: { in: ['accepted', 'declined', 'expired'] },
          ...(zones ? { zoneId: { in: zones } } : {}),
        },
        select: { status: true, offeredAt: true, respondedAt: true },
        take: MAX_ROWS,
      }),
      prisma.booking.findMany({
        where: await scopeBookings(zones, {
          status: 'completed',
          completedAt: { gte: from, lte: to },
          riderId: { not: null },
        }),
        select: { riderId: true, completedAt: true },
        take: MAX_ROWS,
      }),
      revenueNet(riderIds, from, to),
      prisma.refund.findMany({
        where: {
          status: 'succeeded',
          completedAt: { gte: from, lte: to },
          ...(refundBookingIds ? { bookingId: { in: refundBookingIds } } : {}),
        },
        select: { amountPesewas: true, createdAt: true, completedAt: true },
        take: MAX_ROWS,
      }),
      prisma.disposalTrip.findMany({
        where: {
          startedAt: { gte: from, lte: to },
          status: { in: [TRIP_STATUS.verified, TRIP_STATUS.flagged, TRIP_STATUS.rejected] },
          ...(zones ? { zoneId: { in: zones } } : {}),
        },
        select: { status: true },
        take: MAX_ROWS,
      }),
      prisma.supportCase.findMany({
        where: {
          createdAt: { gte: from, lte: to },
          ...(zones ? { zoneId: { in: zones } } : {}),
        },
        select: { createdAt: true, firstResponseAt: true, resolvedAt: true },
        take: MAX_ROWS,
      }),
    ]);

  const total = cohort.length;
  const assignSecs = cohort
    .filter(b => b.acceptedAt)
    .map(b => secondsBetween(b.createdAt, b.acceptedAt as Date));
  const accepted = offers.filter(o => o.status === 'accepted');
  const acceptSecs = accepted
    .filter(o => o.respondedAt)
    .map(o => secondsBetween(o.offeredAt, o.respondedAt as Date));
  const riderDays = new Set(
    completedRows.map(r => `${r.riderId}:${(r.completedAt as Date).toISOString().slice(0, 10)}`),
  );
  const verified = trips.filter(t => t.status === TRIP_STATUS.verified).length;

  return {
    jobsRequested: total,
    completionRate: pct(cohort.filter(b => b.status === 'completed').length, total),
    cancellationRate: pct(cohort.filter(b => b.status === 'cancelled').length, total),
    medianTimeToAssignment: median(assignSecs),
    expiredUnassigned: expiredCount,
    offerAcceptanceRate: pct(accepted.length, offers.length),
    medianTimeToAccept: median(acceptSecs),
    avgPickupsPerRiderDay:
      riderDays.size === 0 ? null : Math.round((completedRows.length / riderDays.size) * 10) / 10,
    commissionRevenue: revenue,
    refundsPaid: refunds.reduce((s, r) => s + r.amountPesewas, 0),
    medianRefundTurnaround: median(
      refunds.filter(r => r.completedAt).map(r => secondsBetween(r.createdAt, r.completedAt as Date)),
    ),
    disposalVerifiedShare: pct(verified, trips.length),
    medianFirstResponse: median(
      cases.filter(c => c.firstResponseAt).map(c => secondsBetween(c.createdAt, c.firstResponseAt as Date)),
    ),
    supportSlaBreachRate: pct(
      cases.filter(c => {
        const now = Date.now();
        const first = (c.firstResponseAt?.getTime() ?? now) - c.createdAt.getTime();
        const resolved = (c.resolvedAt?.getTime() ?? now) - c.createdAt.getTime();
        return first > slaFirstMs || resolved > slaResolveMs;
      }).length,
      cases.length,
    ),
  };
};

const overview = async (
  access: Access,
  query: { zoneId?: string; from?: string; to?: string },
) => {
  const zones = resolveZones(access, query.zoneId);
  const to = parseDate(query.to, 'to') ?? new Date();
  const from = parseDate(query.from, 'from') ?? new Date(to.getTime() - DEFAULT_DAYS * DAY_MS);
  const span = to.getTime() - from.getTime();
  if (span <= 0) throw new AppError(httpStatus.BAD_REQUEST, '"from" must be before "to"');
  if (span > MAX_DAYS * DAY_MS) {
    throw new AppError(httpStatus.BAD_REQUEST, `The period may not exceed ${MAX_DAYS} days`);
  }
  const prevTo = new Date(from.getTime() - 1);
  const prevFrom = new Date(prevTo.getTime() - span);

  const [current, previous, online, receivable] = await Promise.all([
    periodValues(zones, from, to),
    periodValues(zones, prevFrom, prevTo),
    prisma.user.count({
      where: {
        role: 'rider',
        isDeleted: false,
        riderVerified: true,
        onlineStatus: 'online',
        ...(zones ? { zoneId: { in: zones } } : {}),
      },
    }),
    receivableOutstanding(zones),
  ]);
  current.ridersOnline = online;
  current.customerReceivable = receivable;

  const kpis = DEFS.map(def => {
    const value = current[def.key] ?? null;
    const prev = POINT_IN_TIME.has(def.key) ? null : (previous[def.key] ?? null);
    const changePct =
      value !== null && prev !== null && prev !== 0
        ? Math.round(((value - prev) / Math.abs(prev)) * 1000) / 10
        : null;
    return { ...def, available: true, value, previous: prev, changePct };
  });

  return {
    period: { from, to, previousFrom: prevFrom, previousTo: prevTo },
    zoneIds: zones,
    generatedAt: new Date(),
    kpis,
    unavailable: NOT_AVAILABLE.map(k => ({ ...k, available: false, value: null })),
  };
};

// ---- action list ---------------------------------------------------------

type Severity = 'critical' | 'warning' | 'info' | 'ok';

let driftCache: {
  at: number;
  value: { balanced: boolean; drifted: number; checkedAccounts: number };
} | null = null;

/** The drift check scans all ledger entries, so cache it for a few minutes. */
const driftSummary = async () => {
  if (driftCache && Date.now() - driftCache.at < DRIFT_TTL_MS) return driftCache;
  const d = await checkDrift();
  driftCache = {
    at: Date.now(),
    value: { balanced: d.balanced, drifted: d.drift.length, checkedAccounts: d.checkedAccounts },
  };
  return driftCache;
};

const sev = (count: number, level: Severity): Severity => (count > 0 ? level : 'ok');

type ActionItem = {
  key: string;
  label: string;
  count: number | null;
  severity: Severity;
  link: string;
  note?: string;
  breakdown?: Record<string, number>;
};

const actions = async (access: Access, query: { zoneId?: string }) => {
  const zones = resolveZones(access, query.zoneId);
  const now = new Date();
  const startOfDay = new Date(now);
  startOfDay.setUTCHours(0, 0, 0, 0); // UTC = Ghana time
  const zoneWhere = zones ? { zoneId: { in: zones } } : {};

  const [
    approvals, refundsPending, refundsProvider, refundsFailed, paused, expiredToday,
    flagged, overdue, casesByPriority, ridersWaiting, drift,
  ] = await Promise.all([
    prisma.approvalRequest.count({ where: { status: 'PENDING' } }),
    prisma.refund.count({ where: { status: 'pending_approval' } }),
    prisma.refund.count({ where: { status: 'pending_provider' } }),
    prisma.refund.count({ where: { status: 'failed' } }),
    prisma.booking.count({
      where: await scopeBookings(zones, { riderSearchStatus: SEARCH_PAUSED }),
    }),
    prisma.booking.count({
      where: await scopeBookings(zones, { expiredUnassignedAt: { gte: startOfDay } }),
    }),
    prisma.disposalTrip.count({ where: { status: TRIP_STATUS.flagged, ...zoneWhere } }),
    prisma.disposalTrip.count({
      where: { status: TRIP_STATUS.flagged, reviewDueAt: { lt: now }, ...zoneWhere },
    }),
    prisma.supportCase.groupBy({
      by: ['priority'],
      where: { status: { in: [...OPEN_STATUSES] }, ...zoneWhere },
      _count: { _all: true },
    }),
    prisma.user.count({
      where: {
        role: 'rider',
        isDeleted: false,
        riderVerified: false,
        status: 'active',
        ...(zones ? { zoneId: { in: zones } } : {}),
      },
    }),
    driftSummary().catch(() => null),
  ]);

  const byPriority: Record<string, number> = { urgent: 0, high: 0, normal: 0, low: 0 };
  for (const c of casesByPriority) byPriority[c.priority] = c._count._all;
  const openCases = Object.values(byPriority).reduce((a, b) => a + b, 0);
  const refundsTotal = refundsPending + refundsProvider + refundsFailed;

  const ledgerItem: ActionItem = drift
    ? {
        key: 'ledgerDrift',
        label: 'Ledger drift',
        count: drift.value.drifted + (drift.value.balanced ? 0 : 1),
        severity: drift.value.drifted > 0 || !drift.value.balanced ? 'critical' : 'ok',
        link: '/finance',
        note: `All zones; checked ${new Date(drift.at).toISOString()}`,
      }
    : {
        key: 'ledgerDrift',
        label: 'Ledger drift',
        count: null,
        severity: 'info',
        link: '/finance',
        note: 'Check unavailable right now',
      };

  const items: ActionItem[] = [
    { key: 'approvals', label: 'Approvals waiting', count: approvals, severity: sev(approvals, 'warning'), link: '/approvals', note: 'All zones' },
    {
      key: 'refunds',
      label: 'Refunds waiting',
      count: refundsTotal,
      severity: refundsFailed > 0 ? 'critical' : sev(refundsTotal, 'warning'),
      link: '/finance/refunds',
      note: 'All zones',
      breakdown: { pendingApproval: refundsPending, pendingProvider: refundsProvider, failed: refundsFailed },
    },
    { key: 'pausedReview', label: 'Jobs paused for review', count: paused, severity: sev(paused, 'critical'), link: '/live-jobs?filter=paused_review' },
    { key: 'expiredToday', label: 'Jobs expired unassigned today', count: expiredToday, severity: sev(expiredToday, 'warning'), link: '/live-jobs?filter=expired_unassigned' },
    { key: 'disposalFlagged', label: 'Disposal trips flagged', count: flagged, severity: sev(flagged, 'warning'), link: '/disposal-review' },
    { key: 'disposalOverdue', label: 'Disposal reviews overdue', count: overdue, severity: sev(overdue, 'critical'), link: '/disposal-review' },
    {
      key: 'supportCases',
      label: 'Open support cases',
      count: openCases,
      severity: byPriority.urgent > 0 ? 'critical' : byPriority.high > 0 ? 'warning' : sev(openCases, 'info'),
      link: '/support-cases',
      breakdown: byPriority,
    },
    { key: 'ridersWaiting', label: 'Riders waiting verification', count: ridersWaiting, severity: sev(ridersWaiting, 'info'), link: '/rider-verification' },
    ledgerItem,
  ];

  return { generatedAt: now, zoneIds: zones, items };
};

export const kpiServices = { overview, actions };
