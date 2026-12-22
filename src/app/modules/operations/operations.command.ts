import { Request, Response } from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import prisma from '../../shared/prisma';
import { Prisma } from '../../../generated/prisma';
import AppError from '../../error/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getSetting } from '../settings/settings.service';
import { isPointInsideBoundary } from '../bookings/booking.utils';
import { getFleetSnapshot } from '../dispatch/dispatch.service';
import {
  average,
  forecastWindows,
  objectIdAt,
  predictDemand,
  recruitmentTarget,
  responseSeconds,
  riderShortage,
} from './operations.command.calc';

// AP-16a (BB-04): read-only figures for the Rider and zone command screen.
// Nothing here changes dispatch. Every query is bounded.

const DAY_MS = 24 * 3_600_000;
const MAX_RIDERS = 2_000;
const MAX_JOBS = 20_000;
const MAX_POINTS = 5_000;
const MAX_RANGE_DAYS = 31;

export const commandRangeZodSchema = z.object({
  query: z
    .object({ startDate: z.string().optional(), endDate: z.string().optional() })
    .optional()
    .default({}),
});

type TRangeQuery = { startDate?: string; endDate?: string };

const resolveRange = async (query: TRangeQuery, defaultDays: number) => {
  const end = query.endDate ? new Date(query.endDate) : new Date();
  const start = query.startDate
    ? new Date(query.startDate)
    : new Date(end.getTime() - defaultDays * DAY_MS);
  const span = end.getTime() - start.getTime();
  if (!(span > 0) || span > MAX_RANGE_DAYS * DAY_MS) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `The date range must be valid and at most ${MAX_RANGE_DAYS} days`,
    );
  }
  return { start, end };
};

/** Lower `_id` bound (index) with one day of slack; `createdAt` is the real filter. */
const createdSince = (from: Date): Prisma.BookingWhereInput => ({
  id: { gte: objectIdAt(new Date(from.getTime() - DAY_MS)) },
});

const pointOf = (location: unknown): [number, number] | null => {
  const c = (location as { coordinates?: unknown } | null)?.coordinates;
  if (!Array.isArray(c) || c.length !== 2) return null;
  const [lng, lat] = c.map(Number);
  return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null;
};

const jobSelect = {
  status: true,
  pickupLocation: true,
  createdAt: true,
  acceptedAt: true,
  isScheduled: true,
  riderSearchStartedAt: true,
} satisfies Prisma.BookingSelect;

const jobsBetween = (start: Date, end: Date, take: number) =>
  prisma.booking.findMany({
    where: { ...createdSince(start), createdAt: { gte: start, lte: end } },
    select: jobSelect,
    orderBy: { id: 'desc' },
    take,
  });

/** Riders with their position and state; `offered` = live pending offer. */
const getCommandRiders = async () => {
  const fleet = await getFleetSnapshot(MAX_RIDERS);
  const offers = fleet.length
    ? await prisma.jobOffer.findMany({
        where: {
          status: 'pending',
          expiresAt: { gt: new Date() },
          riderId: { in: fleet.map(f => f.rider.id) },
        },
        select: { riderId: true },
        take: MAX_RIDERS,
      })
    : [];
  const offered = new Set(offers.map(o => o.riderId));

  return fleet.map(({ rider, derived, point }) => {
    const riskRestricted =
      rider.riskStatus === 'restricted' || rider.riskStatus === 'frozen';
    let state: string = derived.state;
    if (state === 'available' && offered.has(rider.id)) state = 'offered';
    // A restricted rider cannot go online, so without a job it would only ever
    // show as offline: the risk layer takes precedence here.
    if (riskRestricted && ['available', 'offered', 'offline', 'paused'].includes(state)) {
      state = 'restricted';
    }
    return {
      id: rider.id,
      name: rider.name,
      vehicleType: rider.vehicleType ?? null,
      zoneId: rider.zoneId ?? null,
      zoneName: rider.zone?.name ?? null,
      state,
      online: derived.online,
      riskRestricted,
      lat: point?.[1] ?? null,
      lng: point?.[0] ?? null,
    };
  });
};

const getCommandZones = async (query: TRangeQuery) => {
  const [jobsPerRider, hours, weeks, activeDays] = (
    await Promise.all([
      getSetting('operations.command.jobsPerRiderPerHour'),
      getSetting('operations.command.forecastHours'),
      getSetting('operations.command.demandHistoryWeeks'),
      getSetting('operations.command.activeRiderDays'),
    ])
  ).map(Number);
  const { start, end } = await resolveRange(query, 7);
  const now = new Date();
  const windows = forecastWindows(now, hours, weeks);
  const oldest = windows.reduce((min, w) => (w.from < min ? w.from : min), now);

  const [zones, jobs, history, open, riders] = await Promise.all([
    prisma.zone.findMany({
      where: { isDeleted: false },
      select: { id: true, name: true, boundary: true },
      orderBy: { name: 'asc' },
      take: 200,
    }),
    jobsBetween(start, end, MAX_JOBS),
    prisma.booking.findMany({
      where: {
        ...createdSince(oldest),
        OR: windows.map(w => ({ createdAt: { gte: w.from, lt: w.to } })),
      },
      select: { createdAt: true, pickupLocation: true },
      take: MAX_JOBS,
    }),
    // Open now: still looking for a rider (index on riderSearchStatus).
    prisma.booking.findMany({
      where: {
        riderSearchStatus: { in: ['active', 'paused_review'] },
        status: 'pending',
      },
      select: { pickupLocation: true },
      take: MAX_JOBS,
    }),
    getCommandRiders(),
  ]);

  const accepted = riders.length
    ? await prisma.booking.findMany({
        where: {
          riderId: { in: riders.map(r => r.id) },
          acceptedAt: { gte: new Date(now.getTime() - activeDays * DAY_MS) },
        },
        select: { riderId: true },
        distinct: ['riderId'],
      })
    : [];
  const workedRecently = new Set(accepted.map(a => a.riderId));

  /** A job belongs to the first zone whose boundary holds its pickup. */
  const zoneOf = (location: unknown) => {
    const p = pointOf(location);
    return p ? (zones.find(z => isPointInsideBoundary(p, z.boundary))?.id ?? null) : null;
  };
  const tag = <T extends { pickupLocation: unknown }>(rows: T[]) =>
    rows.map(row => ({ ...row, zoneId: zoneOf(row.pickupLocation) }));
  const taggedJobs = tag(jobs);
  const taggedHistory = tag(history);
  const taggedOpen = tag(open);

  return {
    range: { start, end },
    forecastHours: hours,
    jobsPerRiderPerHour: jobsPerRider,
    truncated: jobs.length === MAX_JOBS || riders.length === MAX_RIDERS,
    unzonedRequests: taggedJobs.filter(j => !j.zoneId).length,
    zones: zones.map(zone => {
      const inZone = taggedJobs.filter(j => j.zoneId === zone.id);
      const zoneRiders = riders.filter(r => r.zoneId === zone.id);
      const availableRiders = zoneRiders.filter(r => r.state === 'available').length;
      const openRequests = taggedOpen.filter(j => j.zoneId === zone.id).length;
      const forecast = predictDemand(
        taggedHistory.filter(j => j.zoneId === zone.id).map(j => j.createdAt),
        windows,
        hours,
        weeks,
      );
      const activeRiders = zoneRiders.filter(
        r => r.online || workedRecently.has(r.id),
      ).length;
      return {
        zoneId: zone.id,
        name: zone.name,
        requests: inZone.length,
        averageWaitSeconds: average(
          inZone.map(responseSeconds).filter((s): s is number => s !== null),
        ),
        cancellations: inZone.filter(j => j.status === 'cancelled').length,
        openRequests,
        availableRiders,
        shortage: riderShortage(openRequests, availableRiders),
        predictedDemand: forecast.total,
        peakHourlyDemand: forecast.peakHourly,
        activeRiders,
        recruitmentTarget: recruitmentTarget(
          forecast.peakHourly,
          jobsPerRider,
          activeRiders,
        ),
      };
    }),
  };
};

const getCommandHeatmap = async (query: TRangeQuery) => {
  const days = Number(await getSetting('operations.command.heatmapDays'));
  const { start, end } = await resolveRange(query, days);
  const jobs = await jobsBetween(start, end, MAX_POINTS);
  // About 11 m precision: enough for a heatmap, not a house address.
  const round = (n: number) => Math.round(n * 10_000) / 10_000;
  return {
    range: { start, end },
    truncated: jobs.length === MAX_POINTS,
    points: jobs.flatMap(job => {
      const p = pointOf(job.pickupLocation);
      return p
        ? [{ lat: round(p[1]), lng: round(p[0]), responseSeconds: responseSeconds(job) }]
        : [];
    }),
  };
};

const respond = (load: (query: TRangeQuery) => Promise<unknown>, message: string) =>
  catchAsync(async (req: Request, res: Response) => {
    const data = await load(req.query as TRangeQuery);
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data });
  });

export const operationsCommandServices = {
  getCommandRiders,
  getCommandZones,
  getCommandHeatmap,
};

export const operationsCommandControllers = {
  getRiders: respond(() => getCommandRiders(), 'Riders retrieved'),
  getZones: respond(getCommandZones, 'Zone figures retrieved'),
  getHeatmap: respond(getCommandHeatmap, 'Heatmap retrieved'),
};
