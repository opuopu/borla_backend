import httpStatus from 'http-status';
import prisma from '../../shared/prisma';
import AppError from '../../error/AppError';
import { Prisma, bookingStatus } from '../../../generated/prisma';
import { JOB_NUMBER_PATTERN } from '../jobEvents/jobEvent.service';
import { bookingIdsInZones } from '../kpi/kpi.zone';
import { bookingPriceBreakdown } from '../pricing/pricing.service';
import { momoCustomerFeePesewas } from '../payments/payment.fee';

// P1-DSP-1 (for AP-2 Live Jobs): staff read-only views of jobs. No writes.

const OPEN: bookingStatus[] = ['pending'];
const ACTIVE: bookingStatus[] = [
  'accepted',
  'arrived_pickup',
  'garbage_ready',
  'garbage_collected',
  'awaiting_payment',
  'payment_collected',
  'in_progress',
  'heading_to_station',
  'arrived_dropoff',
];
const HISTORY: bookingStatus[] = ['completed', 'cancelled'];
const STATUS_GROUPS: Record<string, bookingStatus[]> = {
  open: OPEN,
  active: ACTIVE,
  history: HISTORY,
};
const ALL_STATUSES = [...OPEN, ...ACTIVE, ...HISTORY];

const MAX_LIMIT = 100;
const SEARCH_USER_LIMIT = 200;

const person = { select: { id: true, name: true, phoneNumber: true } };

const listSelect = {
  id: true,
  jobNumber: true,
  status: true,
  riderSearchStatus: true,
  riderSearchExpiresAt: true,
  createdAt: true,
  acceptedAt: true,
  completedAt: true,
  cancelledAt: true,
  price: true,
  bagCount: true,
  binQuantity: true,
  paymentMethod: true,
  isPaid: true,
  pickupAddress: true,
  pickupLocation: true,
  quoteId: true,
  user: person,
  rider: person,
} satisfies Prisma.BookingSelect;

type TListRow = Prisma.BookingGetPayload<{ select: typeof listSelect }>;

const toListItem = (b: TListRow, totalPesewas: number | null) => ({
  id: b.id,
  jobNumber: b.jobNumber,
  status: b.status,
  riderSearchStatus: b.riderSearchStatus,
  riderSearchExpiresAt: b.riderSearchExpiresAt,
  createdAt: b.createdAt,
  acceptedAt: b.acceptedAt,
  completedAt: b.completedAt,
  cancelledAt: b.cancelledAt,
  // Legacy GHS float; the accepted quote's integer total when there is one.
  priceGhs: b.price,
  totalPesewas,
  bagCount: b.bagCount ?? b.binQuantity,
  paymentMethod: b.paymentMethod,
  isPaid: b.isPaid,
  pickupAddress: b.pickupAddress,
  pickupLocation: b.pickupLocation,
  customer: b.user,
  rider: b.rider ?? null,
});

const quoteTotals = async (quoteIds: string[]) => {
  if (!quoteIds.length) return new Map<string, number>();
  const quotes = await prisma.jobQuote.findMany({
    where: { id: { in: quoteIds } },
    select: { id: true, totalPesewas: true },
  });
  return new Map(quotes.map(q => [q.id, q.totalPesewas]));
};

const parseDate = (value: unknown, name: string) => {
  if (value === undefined || value === '') return undefined;
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) {
    throw new AppError(httpStatus.BAD_REQUEST, `Invalid ${name} date`);
  }
  return d;
};

export type TListJobsQuery = {
  status?: string;
  search?: string;
  /** Jobs whose pickup point lies inside this zone's boundary (a booking has no zone field). */
  zoneId?: string;
  /** Rider search state, e.g. paused_review, expired, active. */
  riderSearchStatus?: string;
  /** AP-15c state filter: cancelled, disputed, failed, expired, reassigned. */
  state?: string;
  from?: string;
  to?: string;
  page?: string | number;
  limit?: string | number;
};

export const JOB_LIST_STATES = [
  'cancelled',
  'disputed',
  'failed',
  'expired',
  'reassigned',
] as const;

const REASSIGN_EVENTS = [
  'job.rider_released',
  'job.rider_late_reassigned',
  'job.reassignment_paused',
  'job.reassignment_resumed',
];
const STATE_SCAN = 5000;

const distinctIds = (ids: string[]) => Array.from(new Set(ids));

/** Read-only `where` fragment for one AP-15c state. */
const stateWhere = async (state: string): Promise<Prisma.BookingWhereInput> => {
  switch (state) {
    case 'cancelled':
      return { status: 'cancelled' };
    case 'expired':
      // EXPIRED_UNASSIGNED
      return { status: 'pending', riderSearchStatus: 'expired' };
    case 'reassigned': {
      const events = await prisma.jobEvent.findMany({
        where: { type: { in: REASSIGN_EVENTS } },
        select: { bookingId: true },
        orderBy: { createdAt: 'desc' },
        take: STATE_SCAN,
      });
      return {
        OR: [
          { id: { in: distinctIds(events.map(e => e.bookingId)) } },
          { resumeCount: { gt: 0 } },
          { reassignmentPausedAt: { not: null } },
        ],
      };
    }
    case 'disputed': {
      // A flagged disposal trip carrying the job, or a disputed commission allocation.
      const [trips, allocations] = await Promise.all([
        prisma.disposalTrip.findMany({
          where: { status: 'flagged' },
          select: { bookingIds: true },
          take: STATE_SCAN,
        }),
        prisma.paymentAllocation.findMany({
          where: { disputed: true },
          select: { bookingId: true },
          take: STATE_SCAN,
        }),
      ]);
      return {
        id: {
          in: distinctIds([
            ...trips.flatMap(t => t.bookingIds),
            ...allocations.map(a => a.bookingId),
          ]),
        },
      };
    }
    case 'failed': {
      // A failed payment attempt on a job still unpaid, or a MoMo failure after pickup.
      const failed = await prisma.transaction.findMany({
        where: { status: 'failed', bookingId: { not: null } },
        select: { bookingId: true },
        orderBy: { createdAt: 'desc' },
        take: STATE_SCAN,
      });
      const ids = distinctIds(
        failed.map(t => t.bookingId).filter((id): id is string => !!id),
      );
      return {
        OR: [
          { paymentReceivable: true },
          { id: { in: ids }, isPaid: false, status: { not: 'cancelled' } },
        ],
      };
    }
    default:
      throw new AppError(httpStatus.BAD_REQUEST, `Unknown state "${state}"`);
  }
};

/** Staff job list: status or group filter, search, date range, paging. */
export const listJobs = async (query: TListJobsQuery) => {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number(query.limit) || 20));

  const where: Prisma.BookingWhereInput = {};
  const status = query.status?.trim();
  if (status) {
    const statuses =
      STATUS_GROUPS[status] ??
      (ALL_STATUSES.includes(status as bookingStatus)
        ? [status as bookingStatus]
        : null);
    if (!statuses) {
      throw new AppError(httpStatus.BAD_REQUEST, `Unknown status "${status}"`);
    }
    where.status = { in: statuses };
  }

  const searchStatus = query.riderSearchStatus?.trim();
  if (searchStatus) where.riderSearchStatus = searchStatus;

  const state = query.state?.trim();
  if (state) where.AND = [await stateWhere(state)];

  const from = parseDate(query.from, 'from');
  const to = parseDate(query.to, 'to');
  if (from || to) {
    where.createdAt = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) };
  }

  const search = query.search?.trim().slice(0, 100);
  if (search) {
    if (JOB_NUMBER_PATTERN.test(search.toUpperCase())) {
      where.jobNumber = search.toUpperCase();
    } else {
      const users = await prisma.user.findMany({
        where: {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { phoneNumber: { contains: search } },
          ],
        },
        select: { id: true },
        take: SEARCH_USER_LIMIT,
      });
      const ids = users.map(u => u.id);
      where.OR = [
        { jobNumber: { startsWith: search.toUpperCase() } },
        ...(ids.length
          ? [{ userId: { in: ids } }, { riderId: { in: ids } }]
          : []),
      ];
    }
  }

  if (query.zoneId) {
    // Narrow by the other filters first, then keep jobs picked up inside the zone.
    where.id = { in: await bookingIdsInZones([query.zoneId], where) };
  }

  const [rows, total] = await Promise.all([
    prisma.booking.findMany({
      where,
      select: listSelect,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.booking.count({ where }),
  ]);
  const totals = await quoteTotals(
    rows.map(r => r.quoteId).filter((id): id is string => !!id),
  );

  return {
    data: rows.map(r => toListItem(r, r.quoteId ? totals.get(r.quoteId) ?? null : null)),
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
  };
};

/** Staff job detail by booking id or Job ID. */
export const getJob = async (ref: string) => {
  const where: Prisma.BookingWhereUniqueInput = JOB_NUMBER_PATTERN.test(ref)
    ? { jobNumber: ref }
    : /^[a-f\d]{24}$/i.test(ref)
      ? { id: ref }
      : (() => {
          throw new AppError(
            httpStatus.BAD_REQUEST,
            'Use a booking id or a Job ID (BB-YYMMDD-NNNN)',
          );
        })();

  const booking = await prisma.booking.findUnique({
    where,
    select: {
      ...listSelect,
      wasteCategory: true,
      wasteImages: true,
      wasteSize: true,
      binSize: true,
      estimatedDistance: true,
      estimatedTime: true,
      cancellationReason: true,
      pendingQuoteId: true,
      pendingQuoteUntil: true,
      revisedQuoteExpected: true,
      notifiedRiderIds: true,
      riderSearchCycle: true,
      arrivedAtPickup: true,
      garbageReadyAt: true,
      garbageCollectedAt: true,
      paymentCollectedAt: true,
      headingToStationAt: true,
      isRefunded: true,
      riderEtaAt: true,
      originalEtaAt: true,
      resumeCount: true,
      pauseHistory: true,
      requestedAt: true,
      riderAcceptLocation: true,
      riderFirstMovedAt: true,
      riderMovedDistanceM: true,
      proposedEtaAt: true,
      lateWarnedAt: true,
      expiredUnassignedAt: true,
      reassignmentPausedAt: true,
      reassignmentPauseReason: true,
      previousJobNumber: true,
      rerequestedAsNumber: true,
      pricePesewas: true,
      subtotalPesewas: true,
      vatPesewas: true,
      nhilPesewas: true,
      getFundPesewas: true,
      taxPesewas: true,
      paymentReceivable: true,
    },
  });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Job not found');

  // AP-15c follow-up (read-only): the job's latest booking payment failed on a
  // still-unpaid, live job, or a customer receivable exists after a MoMo
  // failure (CD-49). Same rule as the list's `failed` state.
  const latestPayment = await prisma.transaction.findFirst({
    where: { bookingId: booking.id, type: 'RIDE_PAYMENT' },
    select: { status: true },
    orderBy: { createdAt: 'desc' },
  });
  const paymentReceivable = booking.paymentReceivable === true;
  const paymentFailed =
    paymentReceivable ||
    (latestPayment?.status === 'failed' && !booking.isPaid && booking.status !== 'cancelled');

  const quote = booking.quoteId
    ? await prisma.jobQuote.findUnique({ where: { id: booking.quoteId } })
    : null;
  const { notifiedRiderIds, ...rest } = booking;
  // P1-TAX-1: receipt lines (+ quote rates) and, for a MoMo job, the MoMo
  // fee estimate on the total (CD-50; never charged by us). P1-MON-HUB5: from
  // Hubtel's published consumer-pays table (channel unknown = MTN table).
  const breakdown = bookingPriceBreakdown(rest, quote);
  const momoFeePesewas =
    breakdown && rest.paymentMethod !== 'cash' ? momoCustomerFeePesewas(breakdown.totalPesewas) : null;

  return {
    ...toListItem(booking, quote?.totalPesewas ?? null),
    ...(breakdown ?? {}),
    momoFeePesewas,
    paymentFailed,
    paymentReceivable,
    wasteCategory: rest.wasteCategory,
    wasteImages: rest.wasteImages,
    wasteSize: rest.wasteSize,
    binSize: rest.binSize,
    binQuantity: rest.binQuantity,
    estimatedDistance: rest.estimatedDistance,
    estimatedTime: rest.estimatedTime,
    cancellationReason: rest.cancellationReason,
    quote,
    pendingQuoteId: rest.pendingQuoteId,
    pendingQuoteUntil: rest.pendingQuoteUntil,
    revisedQuoteExpected: rest.revisedQuoteExpected,
    riderSearchCycle: rest.riderSearchCycle,
    notifiedRiderCount: notifiedRiderIds.length,
    isRefunded: rest.isRefunded,
    riderEtaAt: rest.riderEtaAt,
    requestedAt: rest.requestedAt,
    originalEtaAt: rest.originalEtaAt,
    resumeCount: rest.resumeCount,
    pauseHistory: rest.pauseHistory,
    movement: {
      acceptLocation: rest.riderAcceptLocation,
      firstMovedAt: rest.riderFirstMovedAt,
      movedDistanceM: rest.riderMovedDistanceM,
    },
    proposedEtaAt: rest.proposedEtaAt,
    lateWarnedAt: rest.lateWarnedAt,
    expiredUnassignedAt: rest.expiredUnassignedAt,
    reassignmentPausedAt: rest.reassignmentPausedAt,
    reassignmentPauseReason: rest.reassignmentPauseReason,
    previousJobNumber: rest.previousJobNumber,
    rerequestedAsNumber: rest.rerequestedAsNumber,
    timestamps: {
      arrivedAtPickup: rest.arrivedAtPickup,
      garbageReadyAt: rest.garbageReadyAt,
      garbageCollectedAt: rest.garbageCollectedAt,
      paymentCollectedAt: rest.paymentCollectedAt,
      headingToStationAt: rest.headingToStationAt,
    },
  };
};

export const dispatchJobServices = { listJobs, getJob };
