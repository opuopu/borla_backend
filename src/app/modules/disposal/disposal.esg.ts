import prisma from 'app/shared/prisma';
import AppError from '../../error/AppError';
import { accessHelpers } from '../access/access.service';
import type { Access } from '../access/access.service';
import { TRIP_STATUS } from './disposal.constants';

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 30;
const MAX_DAYS = 366;
const MAX_TRIPS = 50_000;

export type TEsgQuery = {
  from?: string;
  to?: string;
  zoneId?: string;
  stationId?: string;
  groupBy?: 'day' | 'week' | 'month';
};

const ymd = (d: Date) => d.toISOString().slice(0, 10);

const periodKey = (d: Date, by: 'day' | 'week' | 'month') => {
  if (by === 'day') return ymd(d);
  if (by === 'month') return ymd(d).slice(0, 7);
  // week = Monday (UTC) the week starts on
  const day = (d.getUTCDay() + 6) % 7;
  return ymd(new Date(d.getTime() - day * DAY_MS));
};

type Bucket = { trips: number; bags: number };
const add = (m: Map<string, Bucket>, key: string, bags: number) => {
  const b = m.get(key) ?? { trips: 0, bags: 0 };
  b.trips += 1;
  b.bags += bags;
  m.set(key, b);
};

/** Verified waste delivered to stations: trips with status `verified` only. */
export const esgSummary = async (q: TEsgQuery, access: Access) => {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - DEFAULT_DAYS * DAY_MS);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
    throw new AppError(400, 'Invalid date range');
  }
  if (to.getTime() - from.getTime() > MAX_DAYS * DAY_MS) {
    throw new AppError(400, `Date range cannot exceed ${MAX_DAYS} days`);
  }
  const groupBy = q.groupBy ?? 'day';
  if (q.zoneId) accessHelpers.assertZoneAccess(access, q.zoneId);

  const zones = accessHelpers.zoneFilter(access);
  const stations = await prisma.station.findMany({
    where: {
      ...(q.stationId ? { id: q.stationId } : {}),
      ...(q.zoneId ? { zoneId: q.zoneId } : zones ? { zoneId: zones } : {}),
    },
    select: { id: true, name: true, zoneId: true },
  });
  const stationById = new Map(stations.map(s => [s.id, s]));

  const trips = stationById.size
    ? await prisma.disposalTrip.findMany({
        where: {
          status: TRIP_STATUS.verified,
          stationId: { in: [...stationById.keys()] },
          verifiedAt: { gte: from, lte: to },
        },
        select: { stationId: true, bagCount: true, verifiedAt: true },
        take: MAX_TRIPS,
      })
    : [];

  const byStation = new Map<string, Bucket>();
  const byZone = new Map<string, Bucket>();
  const byPeriod = new Map<string, Bucket>();
  let totalTrips = 0;
  let totalBags = 0;
  for (const t of trips) {
    const st = stationById.get(t.stationId);
    if (!st || !t.verifiedAt) continue;
    totalTrips += 1;
    totalBags += t.bagCount;
    add(byStation, st.id, t.bagCount);
    add(byZone, st.zoneId, t.bagCount);
    add(byPeriod, periodKey(t.verifiedAt, groupBy), t.bagCount);
  }

  const zoneIds = [...byZone.keys()];
  const zoneRows = zoneIds.length
    ? await prisma.zone.findMany({
        where: { id: { in: zoneIds } },
        select: { id: true, name: true },
      })
    : [];
  const zoneName = new Map(zoneRows.map(z => [z.id, z.name]));

  const byBags = (a: { bags: number }, b: { bags: number }) => b.bags - a.bags;
  return {
    window: { from: from.toISOString(), to: to.toISOString(), groupBy },
    totals: { trips: totalTrips, bags: totalBags, kg: null as number | null },
    byStation: [...byStation].map(([id, b]) => ({
      stationId: id,
      name: stationById.get(id)?.name ?? null,
      zoneId: stationById.get(id)?.zoneId ?? null,
      ...b,
      kg: null as number | null,
    })).sort(byBags),
    byZone: [...byZone].map(([id, b]) => ({
      zoneId: id,
      name: zoneName.get(id) ?? null,
      ...b,
      kg: null as number | null,
    })).sort(byBags),
    byPeriod: [...byPeriod]
      .map(([period, b]) => ({ period, ...b, kg: null as number | null }))
      .sort((a, b) => a.period.localeCompare(b.period)),
  };
};
