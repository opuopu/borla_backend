import { unset } from '../../utils/unset';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import { TRIP_STATUS } from '../disposal/disposal.constants';
import { bookingIdsInZones, resolveZones, riderIdsInZones, scopeBookings } from '../kpi/kpi.zone';
import { toCsv } from './reports.csv';
import { contactBreakdowns, loadContactStats } from './reports.support';
import { aggregateFinance, FINANCE_COLUMNS, FinOriginal } from './reports.finance';
import {
  MAX_RANGE_DAYS,
  MAX_ROWS,
  REPORT_KEYS,
  REPORTS,
  ReportDef,
  ReportKey,
  SNAPSHOT_TIME,
} from './reports.constants';

// P2-RPT-1: reports are rebuilt from events and the ledger, never from screens.
// Day = UTC day (Ghana time). Totals are the sum of each column.

const DAY_MS = 86_400_000;
const RESUME_AFTER_MS = 15 * 60_000;
const CHUNK = 500;

type Zones = string[] | null;
type Row = Record<string, string | number>;
type Table = { rows: Row[]; totals: Record<string, number> };

export const dayOf = (d: Date) => d.toISOString().slice(0, 10);

export const definitionOf = (key: string): ReportDef => {
  const def = REPORTS.find(r => r.key === key);
  if (!def) throw new AppError(httpStatus.NOT_FOUND, 'Unknown report');
  return def;
};

/** Inclusive YYYY-MM-DD range; default is the last 7 days ending yesterday. */
export const parseRange = (query: { from?: string; to?: string }, now = new Date()) => {
  const yesterday = dayOf(new Date(now.getTime() - DAY_MS));
  const to = query.to ?? yesterday;
  const from = query.from ?? dayOf(new Date(new Date(`${to}T00:00:00Z`).getTime() - 6 * DAY_MS));
  const start = new Date(`${from}T00:00:00Z`);
  const last = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(last.getTime())) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid date');
  }
  if (last < start) throw new AppError(httpStatus.BAD_REQUEST, '"from" must not be after "to"');
  const dayCount = Math.round((last.getTime() - start.getTime()) / DAY_MS) + 1;
  if (dayCount > MAX_RANGE_DAYS) {
    throw new AppError(httpStatus.BAD_REQUEST, `The range may not exceed ${MAX_RANGE_DAYS} days`);
  }
  const days = Array.from({ length: dayCount }, (_, i) => dayOf(new Date(start.getTime() + i * DAY_MS)));
  return { from, to, start, endExclusive: new Date(last.getTime() + DAY_MS), days };
};

type Range = ReturnType<typeof parseRange>;

const emptyRows = (def: ReportDef, days: string[]): Record<string, Record<string, number>> =>
  Object.fromEntries(days.map(d => [d, Object.fromEntries(def.columns.map(col => [col.key, 0]))]));

const finish = (def: ReportDef, days: string[], byDay: Record<string, Record<string, number>>): Table => {
  const totals: Record<string, number> = Object.fromEntries(def.columns.map(col => [col.key, 0]));
  const rows: Row[] = days.map(d => {
    const r: Row = { date: d };
    for (const col of def.columns) {
      const v = byDay[d][col.key] ?? 0;
      r[col.key] = v;
      totals[col.key] += v;
    }
    return r;
  });
  return { rows, totals };
};

const capped = <T>(rows: T[]): T[] => {
  if (rows.length > MAX_ROWS) {
    throw new AppError(httpStatus.UNPROCESSABLE_ENTITY, 'Too much data for this range; choose a shorter range');
  }
  return rows;
};

/** Ids (from `ids`) whose booking pickup lies in the zones; checked in small chunks so no scan cap applies. */
const idsInZones = async (zones: string[], ids: string[]): Promise<Set<string>> => {
  const out = new Set<string>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += CHUNK) {
    const part = await bookingIdsInZones(zones, { id: { in: unique.slice(i, i + CHUNK) } });
    for (const id of part) out.add(id);
  }
  return out;
};

const inWindow = (r: Range) => ({ gte: r.start, lt: r.endExclusive });

// ---- builders ---------------------------------------------------------------

const buildJobs = async (def: ReportDef, zones: Zones, r: Range): Promise<Table> => {
  const byDay = emptyRows(def, r.days);
  const map: Record<string, string> = {
    [JOB_EVENT.created]: 'requested',
    [JOB_EVENT.completed]: 'completed',
    [JOB_EVENT.cancelled]: 'cancelled',
    [JOB_EVENT.expiredUnassigned]: 'expiredUnassigned',
  };
  const events = capped(
    await prisma.jobEvent.findMany({
      where: {
        type: { in: Object.keys(map) },
        createdAt: inWindow(r),
      },
      select: { type: true, createdAt: true, bookingId: true },
      take: MAX_ROWS + 1,
    }),
  );
  const inZone = zones ? await idsInZones(zones, events.map(e => e.bookingId)) : null;
  for (const e of events) {
    if (inZone && !inZone.has(e.bookingId)) continue;
    const row = byDay[dayOf(e.createdAt)];
    if (row) row[map[e.type]] += 1;
  }
  return finish(def, r.days, byDay);
};

const buildFinance = async (def: ReportDef, zones: Zones, r: Range): Promise<Table> => {
  const all = capped(
    await prisma.ledgerJournal.findMany({
      where: { createdAt: inWindow(r) },
      select: { id: true, kind: true, reversesId: true, createdAt: true, data: true, bookingId: true, riderId: true },
      take: MAX_ROWS + 1,
    }),
  );
  // One attribution rule: the booking's pickup zone; the rider's zone only for
  // journals without a booking; customer-only journals (no booking, no rider)
  // belong to no zone.
  let journals = all;
  if (zones) {
    const inZone = await idsInZones(zones, all.map(j => j.bookingId).filter((x): x is string => !!x));
    const zoneRiders = new Set(await riderIdsInZones(zones));
    journals = all.filter(j =>
      j.bookingId ? inZone.has(j.bookingId) : !!j.riderId && zoneRiders.has(j.riderId),
    );
  }
  const entries: Awaited<ReturnType<typeof prisma.ledgerEntry.findMany>> = [];
  for (let i = 0; i < journals.length; i += CHUNK) {
    const part = await prisma.ledgerEntry.findMany({
      where: { journalId: { in: journals.slice(i, i + CHUNK).map(j => j.id) } },
    });
    entries.push(...part);
  }
  const reversesIds = [...new Set(journals.map(j => j.reversesId).filter((x): x is string => !!x))];
  const originals = new Map<string, FinOriginal>();
  for (let i = 0; i < reversesIds.length; i += CHUNK) {
    const part = await prisma.ledgerJournal.findMany({
      where: { id: { in: reversesIds.slice(i, i + CHUNK) } },
      select: { id: true, kind: true, data: true },
    });
    for (const o of part) originals.set(o.id, { kind: o.kind, data: o.data });
  }
  const byDay = aggregateFinance(
    journals.map(j => ({ ...j, day: dayOf(j.createdAt) })),
    entries,
    originals,
    r.days,
  );
  // Same keys as the definition (guards a column drifting out of step).
  for (const col of FINANCE_COLUMNS) if (!def.columns.some(c => c.key === col)) throw new Error('finance column mismatch');
  return finish(def, r.days, byDay);
};

const buildDisposal = async (def: ReportDef, zones: Zones, r: Range): Promise<Table> => {
  const byDay = emptyRows(def, r.days);
  const trips = capped(
    await prisma.disposalTrip.findMany({
      where: { startedAt: inWindow(r), ...(zones ? { zoneId: { in: zones } } : {}) },
      select: { startedAt: true, status: true, flaggedAt: true, flagSeverity: true, flaggedById: true, disputedAmountPesewas: true },
      take: MAX_ROWS + 1,
    }),
  );
  for (const t of trips) {
    const row = byDay[dayOf(t.startedAt)];
    if (!row) continue;
    row.trips += 1;
    if (t.status === TRIP_STATUS.verified) row.verified += 1;
    if (t.status === TRIP_STATUS.rejected) row.rejected += 1;
    if (t.flaggedAt) {
      row.flagged += 1;
      if (t.flagSeverity === 'serious') row.flaggedSerious += 1;
      else row.flaggedMinor += 1;
      if (t.flaggedById) row.flaggedByStaff += 1;
      else row.flaggedAutomatic += 1;
      row.disputedAmount += t.disputedAmountPesewas ?? 0;
    }
  }
  return finish(def, r.days, byDay);
};

type ContactStats = Awaited<ReturnType<typeof loadContactStats>>;

const buildSupport = async (
  def: ReportDef,
  zones: Zones,
  r: Range,
  stats?: ContactStats,
): Promise<Table> => {
  const byDay = emptyRows(def, r.days);
  // P2-SUP-14: contacts, repeat contacts and follow-up breaches come from case events.
  const contactStats = stats ?? (await loadContactStats(zones, r));
  for (const d of r.days) Object.assign(byDay[d], contactStats.byDay[d]);
  const cases = capped(
    await prisma.supportCase.findMany({
      where: { createdAt: inWindow(r), ...(zones ? { zoneId: { in: zones } } : {}) },
      select: {
        createdAt: true, firstResponseAt: true, resolvedAt: true, firstResponseBreachedAt: true,
        resolutionBreachedAt: true, csatScore: true,
      },
      take: MAX_ROWS + 1,
    }),
  );
  const secs = (a: Date, b: Date) => Math.max(0, Math.round((b.getTime() - a.getTime()) / 1000));
  for (const s of cases) {
    const row = byDay[dayOf(s.createdAt)];
    if (!row) continue;
    row.cases += 1;
    if (s.firstResponseAt) {
      row.firstResponded += 1;
      row.firstResponseSeconds += secs(s.createdAt, s.firstResponseAt);
    }
    if (s.resolvedAt) {
      row.resolved += 1;
      row.resolutionSeconds += secs(s.createdAt, s.resolvedAt);
    }
    if (s.firstResponseBreachedAt) row.firstResponseBreaches += 1;
    if (s.resolutionBreachedAt) row.resolutionBreaches += 1;
    if (s.csatScore !== null && s.csatScore !== undefined) {
      row.csatResponses += 1;
      row.csatScoreSum += s.csatScore;
    }
  }
  return finish(def, r.days, byDay);
};

const buildRiders = async (def: ReportDef, zones: Zones, r: Range): Promise<Table> => {
  const byDay = emptyRows(def, r.days);
  const [completed, offers] = await Promise.all([
    prisma.booking.findMany({
      where: await scopeBookings(zones, {
        status: 'completed',
        completedAt: inWindow(r),
        riderId: { not: null },
      }),
      select: { riderId: true, completedAt: true },
      take: MAX_ROWS + 1,
    }),
    prisma.jobOffer.findMany({
      where: {
        offeredAt: inWindow(r),
        status: { in: ['accepted', 'declined', 'expired'] },
        ...(zones ? { zoneId: { in: zones } } : {}),
      },
      select: { status: true, offeredAt: true },
      take: MAX_ROWS + 1,
    }),
  ]);
  capped(completed);
  capped(offers);
  const riderDays = new Set<string>();
  for (const b of completed) {
    const day = dayOf(b.completedAt as Date);
    const row = byDay[day];
    if (!row) continue;
    row.pickups += 1;
    const k = `${day}:${b.riderId}`;
    if (!riderDays.has(k)) {
      riderDays.add(k);
      row.activeRiders += 1;
    }
  }
  for (const o of offers) {
    const row = byDay[dayOf(o.offeredAt)];
    if (!row) continue;
    row.offers += 1;
    if (o.status === 'accepted') row.offersAccepted += 1;
  }
  return finish(def, r.days, byDay);
};

const BUILDERS: Record<ReportKey, (d: ReportDef, z: Zones, r: Range) => Promise<Table>> = {
  jobs: buildJobs,
  finance: buildFinance,
  disposal: buildDisposal,
  support: buildSupport,
  riders: buildRiders,
};

// ---- public API ---------------------------------------------------------------

const buildReport = async (key: string, zones: Zones, query: { from?: string; to?: string }) => {
  const def = definitionOf(key);
  const range = parseRange(query);
  // P2-SUP-14: the support report also splits contacts, repeats and follow-up breaches by category and agent.
  const contactStats = def.key === 'support' ? await loadContactStats(zones, range) : undefined;
  const table =
    def.key === 'support'
      ? await buildSupport(def, zones, range, contactStats)
      : await BUILDERS[def.key](def, zones, range);
  const breakdowns = contactStats ? await contactBreakdowns(contactStats) : undefined;
  return {
    key: def.key,
    title: def.title,
    from: range.from,
    to: range.to,
    zoneIds: zones,
    columns: def.columns,
    ...table,
    ...(breakdowns ? { breakdowns } : {}),
    generatedAt: new Date(),
  };
};

const catalogue = () =>
  REPORTS.map(r => ({ key: r.key, title: r.title, description: r.description, source: r.source, columns: r.columns }));

const read = (access: Access, key: string, query: { zoneId?: string; from?: string; to?: string }) =>
  buildReport(key, resolveZones(access, query.zoneId), query);

type Actor = { access: Access; ip?: string | null };

const auditExport = (actor: Actor, entityId: string, after: Record<string, unknown>) =>
  audit.record({
    actorId: actor.access.userId,
    actorRole: actor.access.role,
    actorProfiles: actor.access.profiles,
    action: 'report.exported',
    entityType: 'report',
    entityId,
    after,
    ip: actor.ip ?? null,
  });

const exportCsv = async (
  actor: Actor,
  key: string,
  query: { zoneId?: string; from?: string; to?: string },
) => {
  const report = await read(actor.access, key, query);
  await auditExport(actor, report.key, {
    from: report.from,
    to: report.to,
    zoneIds: report.zoneIds,
    rows: report.rows.length,
  });
  return {
    filename: `borla-${report.key}-${report.from}_${report.to}.csv`,
    csv: toCsv({ columns: report.columns, rows: report.rows, totals: report.totals }),
  };
};

// ---- snapshots ---------------------------------------------------------------

const assertAllZones = (access: Access) => {
  if (access.zoneIds !== null) {
    throw new AppError(httpStatus.FORBIDDEN, 'Snapshots cover all zones; your access is zone-scoped');
  }
};

const listSnapshots = async (access: Access, query: { key?: string; limit?: number }) => {
  assertAllZones(access);
  const rows = await prisma.reportSnapshot.findMany({
    where: query.key ? { key: query.key } : {},
    select: { id: true, key: true, date: true, totals: true, generatedAt: true },
    orderBy: [{ date: 'desc' }, { key: 'asc' }],
    take: Math.min(query.limit && query.limit > 0 ? query.limit : 60, 200),
  });
  return rows;
};

const downloadSnapshot = async (actor: Actor, id: string) => {
  assertAllZones(actor.access);
  const snap = await prisma.reportSnapshot.findUnique({ where: { id } });
  if (!snap) throw new AppError(httpStatus.NOT_FOUND, 'Snapshot not found');
  const def = definitionOf(snap.key);
  await auditExport(actor, snap.key, { snapshot: snap.id, date: snap.date });
  return {
    filename: `borla-${snap.key}-${snap.date}-snapshot.csv`,
    csv: toCsv({
      columns: def.columns,
      rows: snap.rows as Row[],
      totals: snap.totals as Record<string, number>,
    }),
  };
};

const isDue = (now: Date, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return now.getUTCHours() * 60 + now.getUTCMinutes() >= h * 60 + m;
};

/** At 06:00 the previous day of every report is stored, once across pods. */
export const runScheduledSnapshots = async (now: Date = new Date()) => {
  if (!isDue(now, SNAPSHOT_TIME)) return { ran: false, reason: 'not_due' };
  const date = dayOf(new Date(now.getTime() - DAY_MS));
  const runId = `reports:${date}`;
  try {
    await prisma.scheduledRun.create({ data: { id: runId, kind: 'report_snapshots', startedAt: now } });
  } catch (error) {
    if ((error as { code?: string })?.code !== 'P2002') throw error;
    const existing = await prisma.scheduledRun.findUnique({ where: { id: runId } });
    if (!existing || existing.finishedAt) return { ran: false, reason: 'already_ran' };
    if (now.getTime() - existing.startedAt.getTime() < RESUME_AFTER_MS) return { ran: false, reason: 'running' };
    const claimed = await prisma.scheduledRun.updateMany({
      where: { id: runId, AND: [unset('finishedAt')], startedAt: existing.startedAt },
      data: { startedAt: now },
    });
    if (claimed.count !== 1) return { ran: false, reason: 'running' };
  }
  const stored: string[] = [];
  for (const key of REPORT_KEYS) {
    const report = await buildReport(key, null, { from: date, to: date });
    const data = { key, date, rows: report.rows as never, totals: report.totals as never, generatedAt: new Date() };
    await prisma.reportSnapshot.upsert({ where: { id: `${date}:${key}` }, create: { id: `${date}:${key}`, ...data }, update: data });
    stored.push(key);
  }
  await prisma.scheduledRun.update({
    where: { id: runId },
    data: { finishedAt: new Date(), result: { date, stored } as never },
  });
  return { ran: true, date, stored };
};

export const reportServices = {
  catalogue,
  read,
  exportCsv,
  listSnapshots,
  downloadSnapshot,
  runScheduledSnapshots,
};
