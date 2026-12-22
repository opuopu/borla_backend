import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';

// AP-16b (BB-04), provisional rule: a shift is a period in which the rider is
// online and available or paused; it ends when the rider goes offline. Every
// function here is safe to call from dispatch and socket code: it never throws.
// `openKey` = riderId while open (at most one open shift per rider),
// `ended:<id>` afterwards.

export type TShiftEndReason = 'offline' | 'disconnected' | 'risk_restricted' | 'risk_frozen';

export const openRiderShift = async (riderId: string, now = new Date()) => {
  try {
    const open = await prisma.riderShift.findUnique({ where: { openKey: riderId }, select: { id: true } });
    if (open) return;
    await prisma.riderShift.create({ data: { openKey: riderId, riderId, startedAt: now } });
  } catch (error) {
    // A concurrent open loses on the unique key: the shift exists, nothing to do.
    if ((error as { code?: string })?.code !== 'P2002') {
      console.error('Rider shift open failed:', describeError(error));
    }
  }
};

export const closeRiderShift = async (riderId: string, endReason: TShiftEndReason, now = new Date()) => {
  try {
    const open = await prisma.riderShift.findUnique({ where: { openKey: riderId }, select: { id: true } });
    if (!open) return;
    // Guarded on the open key, so a second close changes nothing.
    await prisma.riderShift.updateMany({
      where: { id: open.id, openKey: riderId },
      data: { endedAt: now, endReason, openKey: `ended:${open.id}` },
    });
  } catch (error) {
    console.error('Rider shift close failed:', describeError(error));
  }
};

/** Socket (re)connect: a rider still set to available or paused is on shift again. */
export const resumeRiderShift = async (riderId: string) => {
  try {
    const rider = await prisma.user.findUnique({
      where: { id: riderId },
      select: { riderAvailability: true },
    });
    const choice = rider?.riderAvailability;
    if (choice === 'available' || choice === 'paused') await openRiderShift(riderId);
  } catch (error) {
    console.error('Rider shift resume failed:', describeError(error));
  }
};

const HOUR_MS = 3600_000;
const round1 = (n: number) => Math.round(n * 10) / 10;
export const SHIFT_DAYS = 14;

/** Rider 360: shifts that touch the last 14 days; hours are clipped to the window. */
export const riderShiftSummary = async (riderId: string, now = new Date()) => {
  const since = new Date(now.getTime() - SHIFT_DAYS * 24 * HOUR_MS);
  const [shifts, jobs] = await Promise.all([
    prisma.riderShift.findMany({
      // An open shift has no endedAt yet, so it is matched by its open key.
      where: { riderId, OR: [{ openKey: riderId }, { endedAt: { gte: since } }] },
      orderBy: { startedAt: 'desc' },
      take: 200,
    }),
    prisma.booking.findMany({
      where: { riderId, status: 'completed', completedAt: { gte: since } },
      orderBy: { completedAt: 'desc' },
      take: 1000,
      select: { completedAt: true },
    }),
  ]);
  let totalMs = 0;
  let totalJobs = 0;
  const rows = shifts.map(s => {
    const end = s.endedAt ?? now;
    const ms = Math.max(0, end.getTime() - Math.max(s.startedAt.getTime(), since.getTime()));
    const done = jobs.filter(j => j.completedAt && j.completedAt >= s.startedAt && j.completedAt <= end).length;
    totalMs += ms;
    totalJobs += done;
    return {
      id: s.id,
      startedAt: s.startedAt,
      endedAt: s.endedAt ?? null,
      endReason: s.endReason ?? null,
      hours: round1(ms / HOUR_MS),
      jobs: done,
    };
  });
  return { windowDays: SHIFT_DAYS, hoursWorked: round1(totalMs / HOUR_MS), jobs: totalJobs, recent: rows };
};
