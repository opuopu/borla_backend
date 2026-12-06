// P2-RSK-1: hourly sweep for the pattern rules (support-and-risk.md "Running
// the rules"). Claimed once per hour in `scheduled_runs` (id `risk:<hour>`),
// so two pods never run the same hour. Every rule runs on its own: one rule
// failing does not stop the others. Evidence refs are stable ids, so a rule
// that sees the same events again changes nothing.
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { getSetting } from '../settings/settings.service';
import { undisputedOutstandingOf } from '../ledger/ledger.postings';
import { isFastCompletion } from './risk.rules';
import { zoneOfUser } from './risk.hooks';
import { raiseSignal } from './risk.service';

const DAY_MS = 86_400_000;
const hourId = (now: Date) => `risk:${now.toISOString().slice(0, 13)}`;

type Counts = Record<string, number>;

const bump = (c: Counts, k: string, n = 1) => {
  c[k] = (c[k] ?? 0) + n;
};

/** A rider dropped several jobs in the window (CD-57 pattern). */
const ruleDrops = async (now: Date, out: Counts) => {
  const [threshold, days, weight] = await Promise.all([
    getSetting('risk.dropsThreshold'),
    getSetting('risk.dropsWindowDays'),
    getSetting('risk.weight.repeatedDrops'),
  ]);
  const events = await prisma.jobEvent.findMany({
    where: {
      type: 'job.rider_released',
      actorType: 'rider',
      createdAt: { gte: new Date(now.getTime() - Number(days) * DAY_MS) },
    },
    select: { id: true, bookingId: true, jobNumber: true, data: true },
    take: 5000,
  });
  const byRider = new Map<string, typeof events>();
  for (const e of events) {
    const riderId = (e.data as { riderId?: string } | null)?.riderId;
    if (!riderId) continue;
    byRider.set(riderId, [...(byRider.get(riderId) ?? []), e]);
  }
  for (const [riderId, list] of byRider) {
    if (new Set(list.map(e => e.bookingId)).size < Number(threshold)) continue;
    await raiseSignal({
      kind: 'cancellation_pattern',
      subjectType: 'rider',
      subjectId: riderId,
      zoneId: await zoneOfUser(riderId),
      code: 'REPEATED_DROPS',
      weight: Number(weight),
      evidence: list.map(e => ({ type: 'job_event', id: e.id, note: e.jobNumber ?? undefined })),
      features: { drops: list.length, windowDays: Number(days) },
    });
    bump(out, 'drops');
  }
};

/** Pickup to completion faster than risk.minJobMinutes. */
const ruleFastCompletion = async (now: Date, out: Counts) => {
  const [minMinutes, weight] = await Promise.all([
    getSetting('risk.minJobMinutes'),
    getSetting('risk.weight.fastCompletion'),
  ]);
  const completed = await prisma.jobEvent.findMany({
    where: { type: 'job.completed', createdAt: { gte: new Date(now.getTime() - 2 * 3_600_000) } },
    select: { id: true, bookingId: true, jobNumber: true, createdAt: true },
    take: 1000,
  });
  if (!completed.length) return;
  const arrivals = await prisma.jobEvent.findMany({
    where: { type: 'job.arrived_pickup', bookingId: { in: completed.map(c => c.bookingId) } },
    select: { bookingId: true, createdAt: true },
  });
  const arrivedAt = new Map(arrivals.map(a => [a.bookingId, a.createdAt]));
  const bookings = await prisma.booking.findMany({
    where: { id: { in: completed.map(c => c.bookingId) } },
    select: { id: true, riderId: true },
  });
  const riderOf = new Map(bookings.map(b => [b.id, b.riderId]));
  for (const c of completed) {
    const start = arrivedAt.get(c.bookingId);
    const riderId = riderOf.get(c.bookingId);
    if (!start || !riderId || !isFastCompletion(start, c.createdAt, Number(minMinutes))) continue;
    await raiseSignal({
      kind: 'unusual_completion',
      subjectType: 'rider',
      subjectId: riderId,
      bookingId: c.bookingId,
      jobNumber: c.jobNumber,
      zoneId: await zoneOfUser(riderId),
      code: 'FAST_COMPLETION',
      weight: Number(weight),
      evidence: [{ type: 'job_event', id: c.id, note: c.jobNumber ?? undefined }],
      features: { minJobMinutes: Number(minMinutes) },
    });
    bump(out, 'fastCompletion');
  }
};

/** Refunds on more than 2 of a customer's latest 10 jobs. */
const ruleRefunds = async (now: Date, out: Counts) => {
  const [windowJobs, threshold, weight] = await Promise.all([
    getSetting('risk.refundJobsWindow'),
    getSetting('risk.refundJobsThreshold'),
    getSetting('risk.weight.frequentRefunds'),
  ]);
  const recent = await prisma.refund.findMany({
    where: {
      createdAt: { gte: new Date(now.getTime() - 2 * 3_600_000) },
      status: { notIn: ['rejected', 'failed'] },
    },
    select: { customerId: true },
    take: 500,
  });
  for (const customerId of new Set(recent.map(r => r.customerId))) {
    const jobs = await prisma.booking.findMany({
      where: { userId: customerId },
      orderBy: { createdAt: 'desc' },
      take: Number(windowJobs),
      select: { id: true },
    });
    const refunds = await prisma.refund.findMany({
      where: { bookingId: { in: jobs.map(j => j.id) }, status: { notIn: ['rejected', 'failed'] } },
      select: { id: true, bookingId: true },
    });
    if (new Set(refunds.map(r => r.bookingId)).size < Number(threshold)) continue;
    await raiseSignal({
      kind: 'payment_anomaly',
      subjectType: 'customer',
      subjectId: customerId,
      zoneId: null,
      code: 'FREQUENT_REFUNDS',
      weight: Number(weight),
      evidence: refunds.map(r => ({ type: 'refund', id: r.id })),
      features: { jobsChecked: jobs.length, refundedJobs: new Set(refunds.map(r => r.bookingId)).size },
    });
    bump(out, 'refunds');
  }
};

/** Undisputed commission owed above the CD-55 block. */
const ruleDebt = async (_now: Date, out: Counts) => {
  const [threshold, weight] = await Promise.all([
    getSetting('wallet.debtBlockThreshold'),
    getSetting('risk.weight.debtAboveBlock'),
  ]);
  // E2E-40: a disputed job still counts its undisputed part.
  const rows = await prisma.paymentAllocation.findMany({
    where: { commissionOutstandingPesewas: { gt: 0 }, riderId: { not: null } },
    select: {
      riderId: true,
      disputed: true,
      commissionOutstandingPesewas: true,
      disputedCommissionPesewas: true,
    },
  });
  const byRider = new Map<string, number>();
  for (const a of rows) {
    if (!a.riderId) continue;
    byRider.set(a.riderId, (byRider.get(a.riderId) ?? 0) + undisputedOutstandingOf(a));
  }
  for (const g of [...byRider].map(([riderId, debt]) => ({ riderId, debt }))) {
    const debt = g.debt;
    if (!g.riderId || debt <= Number(threshold)) continue;
    await raiseSignal({
      kind: 'payment_anomaly',
      subjectType: 'rider',
      subjectId: g.riderId,
      zoneId: await zoneOfUser(g.riderId),
      code: 'DEBT_ABOVE_BLOCK',
      weight: Number(weight),
      // One ref per day, so a rider who stays above the block keeps being
      // noticed without the same day counting twice.
      evidence: [{ type: 'ledger_journal', id: `debt:${g.riderId}:${new Date().toISOString().slice(0, 10)}`, note: `${debt} pesewas owed` }],
      features: { debtPesewas: debt, thresholdPesewas: Number(threshold) },
    });
    bump(out, 'debt');
  }
};

/** One device on several accounts (provisional fingerprint: device, os, browser, ip). */
const ruleSharedDevice = async (now: Date, out: Counts) => {
  const [threshold, weight] = await Promise.all([
    getSetting('risk.deviceAccountsThreshold'),
    getSetting('risk.weight.sharedDevice'),
  ]);
  const rows = await prisma.deviceHistory.findMany({
    where: { createdAt: { gte: new Date(now.getTime() - 30 * DAY_MS) }, device: { not: null } },
    select: { userId: true, device: true, os: true, browser: true, ip: true },
    take: 5000,
  });
  const byDevice = new Map<string, Set<string>>();
  for (const r of rows) {
    const key = [r.device, r.os, r.browser, r.ip].join('|');
    byDevice.set(key, (byDevice.get(key) ?? new Set()).add(r.userId));
  }
  for (const [key, users] of byDevice) {
    if (users.size < Number(threshold)) continue;
    const ids = [...users];
    const profiles = await prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, role: true, zoneId: true },
    });
    for (const u of profiles) {
      await raiseSignal({
        kind: 'account_signal',
        subjectType: u.role === 'rider' ? 'rider' : 'customer',
        subjectId: u.id,
        zoneId: u.zoneId ?? null,
        code: 'SHARED_DEVICE',
        weight: Number(weight),
        // The key stays out of the evidence id (it holds an IP address): a
        // short hash is enough to tell devices apart.
        evidence: [{ type: 'device', id: hash(key), note: `${users.size} accounts` }],
        features: { accountsOnDevice: users.size },
      });
      bump(out, 'sharedDevice');
    }
  }
};

const hash = (s: string) => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return `dev-${(h >>> 0).toString(16)}`;
};

const RULES: Array<[string, (now: Date, out: Counts) => Promise<void>]> = [
  ['drops', ruleDrops],
  ['fastCompletion', ruleFastCompletion],
  ['refunds', ruleRefunds],
  ['debt', ruleDebt],
  ['sharedDevice', ruleSharedDevice],
];

/** Runs this hour's sweep once. No-op when another pod (or an earlier tick) claimed it. */
export const runRiskSweep = async (now: Date = new Date()) => {
  const runId = hourId(now);
  try {
    await prisma.scheduledRun.create({ data: { id: runId, kind: 'risk_sweep', startedAt: now } });
  } catch (error) {
    if ((error as { code?: string })?.code === 'P2002') return { ran: false, reason: 'already_ran' };
    throw error;
  }
  const raised: Counts = {};
  const failed: string[] = [];
  for (const [name, rule] of RULES) {
    try {
      await rule(now, raised);
    } catch (error) {
      failed.push(name);
      console.error(`Risk sweep rule ${name} failed:`, describeError(error));
    }
  }
  await prisma.scheduledRun.update({
    where: { id: runId },
    data: { finishedAt: new Date(), result: { raised, failed } as never },
  });
  return { ran: true, raised, failed };
};

export const riskSweepServices = { runRiskSweep };
