import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access, accessHelpers } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import { getBalances, riderWalletSummary } from '../ledger/ledger.service';
import { ACCOUNT } from '../ledger/ledger.constants';
import { getRiderState } from '../dispatch/dispatch.service';
import { canSeeContact, canSeeMoney, contactOf, moneyOf } from './person360.masking';
import { revealPhone } from './person360.reveal';
import { consentServices } from '../consents/consent.service';
import { riderShiftSummary } from '../riders/rider.shift';
import { coachingNotes, TCoachingInput } from './person360.coaching';

// P2-CX-1: read-only Customer 360 and Rider 360. Every query is bounded (last
// 20 jobs, counts through groupBy/count, 30-day earnings window).

const RECENT_JOBS = 20;
const RECENT_ITEMS = 10;
const EARNINGS_DAYS = 30;

type Ctx = { access: Access; ip?: string | null };

const countBy = (rows: any[], key: string) => {
  const out: Record<string, number> = {};
  for (const r of rows) out[String(r[key])] = r._count?._all ?? 0;
  return out;
};
const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);

const auditRead = (ctx: Ctx, action: string, id: string) =>
  audit.record({
    actorId: ctx.access.userId,
    actorRole: ctx.access.role,
    actorProfiles: ctx.access.profiles,
    action,
    entityType: 'user',
    entityId: id,
    after: { moneyVisible: canSeeMoney(ctx.access), contactMasked: true, emailMasked: !canSeeContact(ctx.access) },
    ip: ctx.ip ?? null,
  });

/** Zone-scoped staff may open people of their zones (customers: also via a case or alert in a zone). */
const assertInScope = async (
  access: Access,
  user: { id: string; zoneId: string | null },
  isRider: boolean,
) => {
  if (access.zoneIds === null) return;
  if (user.zoneId && access.zoneIds.includes(user.zoneId)) return;
  if (!isRider) {
    const zone = accessHelpers.zoneFilter(access);
    const [c, a] = await Promise.all([
      prisma.supportCase.count({ where: { requesterId: user.id, zoneId: zone } }),
      prisma.riskAlert.count({
        where: { subjectType: 'customer', subjectId: user.id, zoneId: zone },
      }),
    ]);
    if (c + a > 0) return;
  }
  throw new AppError(httpStatus.FORBIDDEN, 'Outside your assigned zones');
};

const zoneScopedWhere = (access: Access) => {
  const f = accessHelpers.zoneFilter(access);
  return f ? { OR: [{ zoneId: f }, { zoneId: null }, { zoneId: { isSet: false } }] } : {};
};

const casesSection = async (access: Access, userId: string) => {
  const where = { requesterId: userId, ...zoneScopedWhere(access) };
  const rated = { ...where, csatScore: { not: null } };
  const [recent, total, avg, ratedCount] = await Promise.all([
    prisma.supportCase.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: RECENT_ITEMS,
      select: {
        id: true, caseNumber: true, category: true, status: true, priority: true,
        subject: true, jobNumber: true, csatScore: true, createdAt: true,
      },
    }),
    prisma.supportCase.count({ where }),
    prisma.supportCase.aggregate({ where: rated, _avg: { csatScore: true } }),
    prisma.supportCase.count({ where: rated }),
  ]);
  return { total, csatAverage: avg._avg.csatScore ?? null, csatCount: ratedCount, recent };
};

const riskSection = async (access: Access, subjectType: 'customer' | 'rider', id: string) => {
  const zone = zoneScopedWhere(access);
  const [alerts, alertTotal, measures] = await Promise.all([
    prisma.riskAlert.findMany({
      where: { subjectType, subjectId: id, ...zone },
      orderBy: { createdAt: 'desc' },
      take: RECENT_ITEMS,
      select: { id: true, kind: true, band: true, score: true, status: true, jobNumber: true, createdAt: true },
    }),
    prisma.riskAlert.count({ where: { subjectType, subjectId: id, ...zone } }),
    prisma.riskMeasure.findMany({
      where: { subjectId: id, ...zone },
      orderBy: { createdAt: 'desc' },
      take: RECENT_ITEMS,
      select: { id: true, kind: true, status: true, reasonCode: true, expiresAt: true, endedAt: true, createdAt: true },
    }),
  ]);
  return { alertTotal, alerts, measures };
};

const recentJobs = async (access: Access, where: { userId: string } | { riderId: string }) => {
  const rows = await prisma.booking.findMany({
    where,
    orderBy: { requestedAt: 'desc' },
    take: RECENT_JOBS,
    select: {
      id: true, jobNumber: true, status: true, paymentMethod: true, isPaid: true,
      pricePesewas: true, bagCount: true, riderId: true, requestedAt: true,
      completedAt: true, cancelledAt: true, paymentReceivable: true,
    },
  });
  const quotes = rows.length
    ? await prisma.jobQuote.findMany({
        where: { bookingId: { in: rows.map(r => r.id) } },
        select: { bookingId: true, kind: true, status: true, totalPesewas: true },
      })
    : [];
  return rows.map(r => {
    const q = quotes.filter(x => x.bookingId === r.id);
    return {
      id: r.id, jobNumber: r.jobNumber, status: r.status, paymentMethod: r.paymentMethod,
      isPaid: r.isPaid, bagCount: r.bagCount, riderId: r.riderId,
      requestedAt: r.requestedAt, completedAt: r.completedAt, cancelledAt: r.cancelledAt,
      receivable: !!r.paymentReceivable,
      pricePesewas: moneyOf(access, r.pricePesewas),
      quotes: {
        count: q.length,
        revised: q.filter(x => x.kind === 'revised').length,
        acceptedTotalPesewas: moneyOf(access, q.find(x => x.status === 'accepted')?.totalPesewas ?? null),
      },
    };
  });
};

const getCustomer360 = async (id: string, ctx: Ctx) => {
  const { access } = ctx;
  const user = await prisma.user.findFirst({
    where: { id, isDeleted: false, role: { in: ['user', 'institute'] } },
    select: {
      id: true, name: true, email: true, phoneNumber: true, status: true, role: true,
      zoneId: true, rewardPoints: true, riskStatus: true, createdAt: true,
      zone: { select: { id: true, name: true } },
    },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'Customer not found');
  await assertInScope(access, user, false);
  const money = canSeeMoney(access);

  const [statusGroups, jobs, txGroups, refunds, refundGroups, charges, chargeGroups, receivable, balances, cases, risk, devices] =
    await Promise.all([
      prisma.booking.groupBy({ by: ['status'], where: { userId: id }, _count: { _all: true } }),
      recentJobs(access, { userId: id }),
      prisma.transaction.groupBy({
        by: ['status'], where: { userId: id }, _count: { _all: true }, _sum: { amountPesewas: true },
      }),
      prisma.refund.findMany({
        where: { customerId: id }, orderBy: { createdAt: 'desc' }, take: RECENT_ITEMS,
        select: { id: true, jobNumber: true, kind: true, status: true, amountPesewas: true, createdAt: true },
      }),
      prisma.refund.groupBy({ by: ['status'], where: { customerId: id }, _count: { _all: true } }),
      prisma.cancellationCharge.findMany({
        where: { customerId: id }, orderBy: { createdAt: 'desc' }, take: RECENT_ITEMS,
        select: { id: true, jobNumber: true, status: true, amountPesewas: true, createdAt: true },
      }),
      prisma.cancellationCharge.groupBy({ by: ['status'], where: { customerId: id }, _count: { _all: true } }),
      prisma.paymentAllocation.aggregate({
        where: { customerId: id, receivableOutstandingPesewas: { gt: 0 } },
        _sum: { receivableOutstandingPesewas: true },
        _count: { _all: true },
      }),
      money ? getBalances('customer', id) : Promise.resolve(null),
      casesSection(access, id),
      riskSection(access, 'customer', id),
      prisma.deviceHistory.count({ where: { userId: id } }),
    ]);

  const jobCounts = countBy(statusGroups, 'status');
  // P2-SUP-13: consent grid, preferred channels and the latest changes (no contact data).
  const [consentNow, consentHistory] = await Promise.all([
    consentServices.consentState(id),
    consentServices.history(id, { limit: RECENT_ITEMS }, true),
  ]);
  await auditRead(ctx, 'customer360.view', id);
  return {
    moneyVisible: money,
    profile: {
      id: user.id, name: user.name, ...contactOf(access, user), status: user.status,
      role: user.role, zone: user.zone, rewardPoints: user.rewardPoints,
      riskStatus: user.riskStatus ?? 'none', createdAt: user.createdAt,
    },
    jobs: { total: sum(jobCounts), byStatus: jobCounts, recent: jobs },
    payments: {
      byStatus: txGroups.map(g => ({
        status: g.status, count: g._count._all, totalPesewas: moneyOf(access, g._sum.amountPesewas),
      })),
      refunds: {
        byStatus: countBy(refundGroups, 'status'),
        recent: refunds.map(r => ({ ...r, amountPesewas: moneyOf(access, r.amountPesewas) })),
      },
      receivable: {
        openJobs: receivable._count._all,
        outstandingPesewas: moneyOf(access, receivable._sum.receivableOutstandingPesewas),
      },
      balances: balances
        ? {
            fundsHeldPesewas: balances[ACCOUNT.customerFundsHeld.code] ?? 0,
            receivablePesewas: balances[ACCOUNT.customerReceivable.code] ?? 0,
          }
        : null,
    },
    cancellations: {
      cancelledJobs: jobCounts.cancelled ?? 0,
      feesByStatus: countBy(chargeGroups, 'status'),
      recentFees: charges.map(c => ({ ...c, amountPesewas: moneyOf(access, c.amountPesewas) })),
    },
    cases,
    risk,
    devices: { count: devices },
    consent: { ...consentNow, recent: consentHistory.data, historyTotal: consentHistory.meta.total },
  };
};

const getRider360 = async (id: string, ctx: Ctx) => {
  const { access } = ctx;
  const user = await prisma.user.findFirst({
    where: { id, isDeleted: false, role: 'rider' },
    select: {
      id: true, name: true, email: true, phoneNumber: true, status: true, zoneId: true,
      riderVerified: true, riskStatus: true, createdAt: true,
      zone: { select: { id: true, name: true } },
    },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  await assertInScope(access, user, true);
  const money = canSeeMoney(access);
  const since = new Date(Date.now() - EARNINGS_DAYS * 24 * 3600 * 1000);
  // Mongo has no JSON path filter in Prisma: take the rider's latest jobs, then
  // count the release/late events of those jobs that name this rider.
  const dispatchEvents = async () => {
    const mine = await prisma.booking.findMany({
      where: { riderId: id }, orderBy: { requestedAt: 'desc' }, take: 500, select: { id: true },
    });
    const counts = { drops: 0, lateWarnings: 0, lateReassignments: 0 };
    if (!mine.length) return counts;
    const events = await prisma.jobEvent.findMany({
      where: {
        bookingId: { in: mine.map(b => b.id) },
        type: { in: [JOB_EVENT.riderReleased, JOB_EVENT.riderLateWarned, JOB_EVENT.riderLateReassigned] },
      },
      take: 2000,
      select: { type: true, data: true },
    });
    for (const e of events) {
      if ((e.data as { riderId?: string } | null)?.riderId !== id) continue;
      if (e.type === JOB_EVENT.riderReleased) counts.drops++;
      else if (e.type === JOB_EVENT.riderLateWarned) counts.lateWarnings++;
      else counts.lateReassignments++;
    }
    return counts;
  };

  const [state, statusGroups, jobs, docs, earnings, wallet, offerGroups, dispatchCounts,
    trips, tripGroups, ratings, cases, risk, devices, shifts, coaching] = await Promise.all([
    getRiderState(id),
    prisma.booking.groupBy({ by: ['status'], where: { riderId: id }, _count: { _all: true } }),
    recentJobs(access, { riderId: id }),
    prisma.documents.groupBy({ by: ['status'], where: { userId: id }, _count: { _all: true } }),
    prisma.paymentAllocation.aggregate({
      where: { riderId: id, status: 'allocated', allocatedAt: { gte: since } },
      _sum: { riderSharePesewas: true, commissionPesewas: true },
      _count: { _all: true },
    }),
    money ? riderWalletSummary(id) : Promise.resolve(null),
    prisma.jobOffer.groupBy({ by: ['status'], where: { riderId: id }, _count: { _all: true } }),
    dispatchEvents(),
    prisma.disposalTrip.findMany({
      where: { riderId: id }, orderBy: { createdAt: 'desc' }, take: RECENT_ITEMS,
      select: {
        id: true, status: true, bagCount: true, jobNumbers: true, flagSeverity: true,
        flagReason: true, disputedAmountPesewas: true, startedAt: true, verifiedAt: true,
      },
    }),
    prisma.disposalTrip.groupBy({ by: ['status'], where: { riderId: id }, _count: { _all: true } }),
    prisma.rating.aggregate({
      where: { booking: { riderId: id } }, _avg: { rating: true }, _count: { _all: true },
    }),
    casesSection(access, id),
    riskSection(access, 'rider', id),
    prisma.deviceHistory.count({ where: { userId: id } }),
    riderShiftSummary(id),
    coachingNotes(id),
  ]);

  const offers = countBy(offerGroups, 'status');
  const offered = sum(offers);
  const accepted = offers.accepted ?? 0;
  const jobCounts = countBy(statusGroups, 'status');
  await auditRead(ctx, 'rider360.view', id);
  return {
    moneyVisible: money,
    profile: {
      id: user.id, name: user.name, ...contactOf(access, user), status: user.status,
      zone: user.zone, riskStatus: user.riskStatus ?? 'none', createdAt: user.createdAt,
    },
    kyc: { riderVerified: user.riderVerified, documentsByStatus: countBy(docs, 'status') },
    state: {
      state: state.state, canReceiveJobs: state.canReceiveJobs, reasons: state.reasons, online: state.online,
    },
    vehicle: {
      type: state.vehicleType, ratings: state.vehicleRatings, effectiveBags: state.effectiveBags,
      bindingLimit: state.bindingLimit, vehicleFull: state.vehicleFull,
    },
    wallet,
    earnings: {
      windowDays: EARNINGS_DAYS,
      jobs: earnings._count._all,
      riderSharePesewas: moneyOf(access, earnings._sum.riderSharePesewas),
      commissionPesewas: moneyOf(access, earnings._sum.commissionPesewas),
    },
    dispatch: {
      offers, offered, accepted,
      acceptanceRate: offered > 0 ? Math.round((accepted / offered) * 1000) / 10 : null,
      ...dispatchCounts,
    },
    jobs: { total: sum(jobCounts), byStatus: jobCounts, recent: jobs },
    disposal: {
      byStatus: countBy(tripGroups, 'status'),
      recent: trips.map(t => ({ ...t, disputedAmountPesewas: moneyOf(access, t.disputedAmountPesewas) })),
    },
    ratings: { average: ratings._avg.rating ?? null, count: ratings._count._all },
    cases,
    risk,
    devices: { count: devices },
    shifts,
    coaching,
  };
};

// AP-16b: append-only coaching note; the audit row carries no note text.
const addCoachingNote = async (riderId: string, input: TCoachingInput, ctx: Ctx) => {
  const user = await prisma.user.findFirst({
    where: { id: riderId, isDeleted: false, role: 'rider' },
    select: { id: true, zoneId: true },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  await assertInScope(ctx.access, user, true);
  const followUpAt = input.followUpAt ? new Date(input.followUpAt) : null;
  return prisma.$transaction(async tx => {
    const row = await tx.riderCoachingNote.create({
      data: {
        riderId: user.id,
        staffId: ctx.access.userId,
        category: input.category,
        note: input.note.trim(),
        followUpAt,
      },
    });
    await audit.record(
      {
        actorId: ctx.access.userId,
        actorRole: ctx.access.role,
        actorProfiles: ctx.access.profiles,
        action: 'rider.coaching_note_added',
        entityType: 'user',
        entityId: user.id,
        after: { noteId: row.id, category: row.category, followUpAt },
        ip: ctx.ip ?? null,
      },
      tx,
    );
    return row;
  });
};

// P2-SUP-8 (CD-85): one number, with a reason, for staff who may open this person.
const revealPersonPhone = async (id: string, isRider: boolean, reason: string, ctx: Ctx) => {
  const user = await prisma.user.findFirst({
    where: { id, isDeleted: false, role: isRider ? 'rider' : { in: ['user', 'institute'] } },
    select: { id: true, zoneId: true, phoneNumber: true },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, isRider ? 'Rider not found' : 'Customer not found');
  await assertInScope(ctx.access, user, isRider);
  return revealPhone({
    access: ctx.access,
    ip: ctx.ip,
    reason,
    via: isRider ? 'rider360' : 'customer360',
    subjectUserId: user.id,
    phone: user.phoneNumber,
  });
};

// P2-CX-2 (CD-85): reveal from the users list, rider verification or a job.
// Customers and riders only (staff numbers are not revealed here); the same
// zone reach as a 360 view.
const revealUserPhone = async (
  id: string,
  reason: string,
  ctx: Ctx,
  opts: { via: 'user' | 'rider_verification' | 'booking'; riderOnly?: boolean; bookingId?: string },
) => {
  const user = await prisma.user.findFirst({
    where: {
      id,
      isDeleted: false,
      role: opts.riderOnly ? 'rider' : { in: ['user', 'institute', 'rider'] },
    },
    select: { id: true, zoneId: true, phoneNumber: true, role: true },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, opts.riderOnly ? 'Rider not found' : 'Customer or rider not found');
  await assertInScope(ctx.access, user, user.role === 'rider');
  return revealPhone({
    access: ctx.access,
    ip: ctx.ip,
    reason,
    via: opts.via,
    subjectUserId: user.id,
    phone: user.phoneNumber,
    bookingId: opts.bookingId ?? null,
  });
};

/** The customer's or the assigned rider's number on one job. */
const revealBookingPhone = async (
  bookingId: string,
  party: 'customer' | 'rider',
  reason: string,
  ctx: Ctx,
) => {
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId },
    select: { id: true, userId: true, riderId: true },
  });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  const target = party === 'rider' ? booking.riderId : booking.userId;
  if (!target) throw new AppError(httpStatus.NOT_FOUND, 'No rider assigned to this job');
  return revealUserPhone(target, reason, ctx, { via: 'booking', bookingId: booking.id });
};

export const person360Services = {
  getCustomer360,
  getRider360,
  addCoachingNote,
  revealPersonPhone,
  revealUserPhone,
  revealBookingPhone,
};
