// BO-2 (CD-132): segments. Growth manages (`growth.segments:do`), others read.
// Rules are versioned (every saved rule is an immutable GrowthSegmentVersion),
// membership is refreshed nightly and on demand, and segments may overlap.
// A segment never restricts, charges or penalises anyone.
import { randomBytes } from 'crypto';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { unset } from '../../utils/unset';
import { Access, accessHelpers } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { maskedPhone } from '../person360/person360.masking';
import { maskEmail } from '../../utils/safeLog';
import { loadPeople, marketingOptIns, Person } from './segment.facts';
import {
  describeRule,
  matchesRule,
  ruleProblems,
  SEGMENT_FIELDS,
  SEGMENT_TEMPLATES,
  SegmentEntity,
  SegmentRule,
} from './segment.rules';

type Actor = { userId: string; role: string; ip?: string | null };
const CHUNK = 1000;
const RESUME_AFTER_MS = 30 * 60_000;

export const newCode = (prefix: string) => `${prefix}-${randomBytes(4).toString('hex').toUpperCase()}`;

const inScope = (access: Access, zoneId: string | null) =>
  access.zoneIds === null || (!!zoneId && access.zoneIds.includes(zoneId));

/** A zone-restricted staff member works only with segments bound to one of their zones. */
const assertSegmentReach = (access: Access, segment: { zoneId: string | null }) =>
  accessHelpers.assertZoneAccess(access, segment.zoneId);

const assertRule = (entity: SegmentEntity, rule: unknown) => {
  const problems = ruleProblems(entity, rule);
  if (problems.length) throw new AppError(httpStatus.BAD_REQUEST, problems.join('; '));
};

const assertZoneExists = async (zoneId?: string | null) => {
  if (!zoneId) return;
  const zone = await prisma.zone.findFirst({ where: { id: zoneId, isDeleted: false }, select: { id: true } });
  if (!zone) throw new AppError(httpStatus.BAD_REQUEST, 'Zone not found');
};

export type Audience = { members: Person[]; optIns: Map<string, Set<string>>; truncated: boolean };

/** Evaluates a rule against live data. Shared by preview, refresh and the campaign snapshot. */
export const evaluateAudience = async (
  entity: SegmentEntity,
  rule: SegmentRule,
  zoneId: string | null,
  now = new Date(),
): Promise<Audience> => {
  const { people, truncated } = await loadPeople(entity, now);
  const members = people.filter(p => (!zoneId || p.zoneId === zoneId) && matchesRule(p.facts, rule));
  const optIns = await marketingOptIns();
  return { members, optIns, truncated };
};

/** Opted in to marketing on at least one channel, and the account is active. */
export const isContactable = (p: Person, optIns: Map<string, Set<string>>) => p.active && optIns.has(p.userId);

const personRow = (p: Person, optIns: Map<string, Set<string>>, zoneNames: Map<string, string>) => ({
  userId: p.userId,
  name: p.name,
  phone: maskedPhone(p.phoneNumber),
  email: maskEmail(p.email) as string | null,
  zoneId: p.zoneId,
  zoneName: p.zoneId ? (zoneNames.get(p.zoneId) ?? null) : null,
  marketingOptIn: isContactable(p, optIns),
  facts: p.facts,
});

const zoneNameMap = async () => {
  const zones = await prisma.zone.findMany({ where: { isDeleted: false }, select: { id: true, name: true } });
  return new Map(zones.map(z => [z.id, z.name]));
};

const view = <T extends { entityType: string; rule: unknown; ruleVersion: number; refreshedRuleVersion: number | null }>(s: T) => ({
  ...s,
  ruleText: describeRule(s.entityType as SegmentEntity, s.rule as SegmentRule),
  stale: s.refreshedRuleVersion !== s.ruleVersion,
});

const catalogue = () => ({
  fields: SEGMENT_FIELDS,
  templates: SEGMENT_TEMPLATES.map(t => ({ ...t, ruleText: describeRule(t.entityType, t.rule) })),
});

const list = async (access: Access, q: { entityType?: string; status?: string }) => {
  const rows = await prisma.growthSegment.findMany({
    where: {
      status: q.status ?? 'active',
      ...(q.entityType ? { entityType: q.entityType } : {}),
      ...(access.zoneIds === null ? {} : { zoneId: { in: access.zoneIds } }),
    },
    orderBy: { createdAt: 'desc' },
  });
  const [owners, zoneNames] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: [...new Set(rows.map(r => r.ownerId))] } }, select: { id: true, name: true } }),
    zoneNameMap(),
  ]);
  const ownerName = new Map(owners.map(o => [o.id, o.name]));
  return rows.map(r => ({
    ...view(r),
    ownerName: ownerName.get(r.ownerId) ?? null,
    zoneName: r.zoneId ? (zoneNames.get(r.zoneId) ?? null) : null,
    change: r.memberCount !== null && r.previousMemberCount !== null ? r.memberCount - r.previousMemberCount : null,
  }));
};

const findOrThrow = async (id: string, access: Access) => {
  const segment = await prisma.growthSegment.findUnique({ where: { id } });
  if (!segment) throw new AppError(httpStatus.NOT_FOUND, 'Segment not found');
  assertSegmentReach(access, segment);
  return segment;
};

const get = async (id: string, access: Access) => {
  const segment = await findOrThrow(id, access);
  const versions = await prisma.growthSegmentVersion.findMany({ where: { segmentId: id }, orderBy: { version: 'desc' } });
  return {
    ...view(segment),
    versions: versions.map(v => ({
      ...v,
      ruleText: describeRule(segment.entityType as SegmentEntity, v.rule as unknown as SegmentRule),
    })),
  };
};

type SegmentInput = {
  name: string;
  description?: string | null;
  entityType: SegmentEntity;
  rule: SegmentRule;
  zoneId?: string | null;
  templateKey?: string | null;
};

const create = async (input: SegmentInput, actor: Actor, access: Access) => {
  assertRule(input.entityType, input.rule);
  accessHelpers.assertZoneAccess(access, input.zoneId ?? null);
  await assertZoneExists(input.zoneId);
  const segment = await prisma.growthSegment.create({
    data: {
      code: newCode('SEG'),
      name: input.name,
      description: input.description ?? null,
      entityType: input.entityType,
      rule: input.rule as never,
      ruleVersion: 1,
      zoneId: input.zoneId ?? null,
      templateKey: input.templateKey ?? null,
      ownerId: actor.userId,
    },
  });
  await prisma.growthSegmentVersion.create({
    data: { segmentId: segment.id, version: 1, name: segment.name, rule: input.rule as never, zoneId: segment.zoneId, createdById: actor.userId },
  });
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    ip: actor.ip,
    action: 'growth.segment.created',
    entityType: 'growth_segment',
    entityId: segment.id,
    after: { code: segment.code, entityType: segment.entityType, rule: input.rule, zoneId: segment.zoneId, version: 1 },
  });
  return view(segment);
};

const update = async (
  id: string,
  input: Partial<Pick<SegmentInput, 'name' | 'description' | 'rule' | 'zoneId'>>,
  actor: Actor,
  access: Access,
) => {
  const segment = await findOrThrow(id, access);
  if (segment.status !== 'active') throw new AppError(httpStatus.CONFLICT, 'An archived segment cannot be changed');
  const entity = segment.entityType as SegmentEntity;
  if (input.rule) assertRule(entity, input.rule);
  if (input.zoneId !== undefined) {
    accessHelpers.assertZoneAccess(access, input.zoneId);
    await assertZoneExists(input.zoneId);
  }
  const nextRule = input.rule ?? (segment.rule as unknown as SegmentRule);
  const nextZone = input.zoneId !== undefined ? input.zoneId : segment.zoneId;
  // A new rule or zone changes who belongs: that is a new version.
  const versioned = JSON.stringify(nextRule) !== JSON.stringify(segment.rule) || nextZone !== segment.zoneId;
  const version = versioned ? segment.ruleVersion + 1 : segment.ruleVersion;
  const changed = await prisma.growthSegment.updateMany({
    where: { id, ruleVersion: segment.ruleVersion, status: 'active' },
    data: {
      name: input.name ?? segment.name,
      description: input.description !== undefined ? input.description : segment.description,
      rule: nextRule as never,
      zoneId: nextZone,
      ruleVersion: version,
    },
  });
  if (changed.count !== 1) throw new AppError(httpStatus.CONFLICT, 'The segment was changed by someone else; reload it');
  if (versioned) {
    await prisma.growthSegmentVersion.create({
      data: { segmentId: id, version, name: input.name ?? segment.name, rule: nextRule as never, zoneId: nextZone, createdById: actor.userId },
    });
  }
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    ip: actor.ip,
    action: 'growth.segment.updated',
    entityType: 'growth_segment',
    entityId: id,
    before: { name: segment.name, rule: segment.rule, zoneId: segment.zoneId, version: segment.ruleVersion },
    after: { name: input.name ?? segment.name, rule: nextRule, zoneId: nextZone, version },
  });
  return get(id, access);
};

const archive = async (id: string, actor: Actor, access: Access) => {
  const segment = await findOrThrow(id, access);
  const open = await prisma.growthCampaign.count({
    where: { segmentId: id, status: { in: ['draft', 'review', 'approved', 'scheduled', 'live', 'paused'] } },
  });
  if (open) throw new AppError(httpStatus.CONFLICT, 'A campaign that is not finished uses this segment');
  await prisma.growthSegment.update({ where: { id }, data: { status: 'archived' } });
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    ip: actor.ip,
    action: 'growth.segment.archived',
    entityType: 'growth_segment',
    entityId: id,
    before: { status: segment.status },
    after: { status: 'archived' },
  });
  return { id, status: 'archived' };
};

/** Audience of an unsaved rule: counts and a masked sample. Writes nothing. */
const preview = async (
  input: { entityType: SegmentEntity; rule: SegmentRule; zoneId?: string | null },
  access: Access,
) => {
  assertRule(input.entityType, input.rule);
  if (input.zoneId) accessHelpers.assertZoneAccess(access, input.zoneId);
  const audience = await evaluateAudience(input.entityType, input.rule, input.zoneId ?? null);
  const members = audience.members.filter(m => inScope(access, m.zoneId));
  const zoneNames = await zoneNameMap();
  return {
    ruleText: describeRule(input.entityType, input.rule),
    memberCount: members.length,
    eligibleContactCount: members.filter(m => isContactable(m, audience.optIns)).length,
    truncated: audience.truncated,
    sample: members.slice(0, 20).map(m => personRow(m, audience.optIns, zoneNames)),
  };
};

/** Recomputes the membership of one segment from live data. */
export const refreshSegment = async (id: string, now = new Date()) => {
  const segment = await prisma.growthSegment.findUnique({ where: { id } });
  if (!segment) throw new AppError(httpStatus.NOT_FOUND, 'Segment not found');
  if (segment.status !== 'active') throw new AppError(httpStatus.CONFLICT, 'An archived segment is not refreshed');
  const audience = await evaluateAudience(segment.entityType as SegmentEntity, segment.rule as unknown as SegmentRule, segment.zoneId, now);
  const rows = audience.members.map(m => ({
    segmentId: id,
    userId: m.userId,
    zoneId: m.zoneId,
    contactable: isContactable(m, audience.optIns),
  }));
  await prisma.growthSegmentMember.deleteMany({ where: { segmentId: id } });
  try {
    for (let i = 0; i < rows.length; i += CHUNK) {
      await prisma.growthSegmentMember.createMany({ data: rows.slice(i, i + CHUNK) });
    }
  } catch (error) {
    if ((error as { code?: string })?.code === 'P2002') {
      throw new AppError(httpStatus.CONFLICT, 'This segment is being refreshed already; try again in a moment');
    }
    throw error;
  }
  return prisma.growthSegment.update({
    where: { id },
    data: {
      previousMemberCount: segment.memberCount,
      memberCount: rows.length,
      eligibleContactCount: rows.filter(r => r.contactable).length,
      refreshedRuleVersion: segment.ruleVersion,
      lastRefreshedAt: now,
    },
  });
};

const refresh = async (id: string, actor: Actor, access: Access) => {
  await findOrThrow(id, access);
  const segment = await refreshSegment(id);
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    ip: actor.ip,
    action: 'growth.segment.refreshed',
    entityType: 'growth_segment',
    entityId: id,
    after: { memberCount: segment.memberCount, eligibleContactCount: segment.eligibleContactCount, version: segment.ruleVersion },
  });
  return view(segment);
};

const members = async (id: string, access: Access, q: { page?: number; limit?: number }) => {
  await findOrThrow(id, access);
  const page = Math.max(1, q.page ?? 1);
  const limit = Math.min(100, Math.max(1, q.limit ?? 20));
  const where = { segmentId: id };
  const [rows, total] = await Promise.all([
    prisma.growthSegmentMember.findMany({ where, orderBy: { id: 'asc' }, skip: (page - 1) * limit, take: limit }),
    prisma.growthSegmentMember.count({ where }),
  ]);
  const [users, zoneNames] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: rows.map(r => r.userId) } },
      select: { id: true, name: true, role: true, phoneNumber: true, email: true },
    }),
    zoneNameMap(),
  ]);
  const byId = new Map(users.map(u => [u.id, u]));
  return {
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
    data: rows.map(r => {
      const u = byId.get(r.userId);
      return {
        userId: r.userId,
        name: u?.name ?? null,
        role: u?.role ?? null,
        phone: maskedPhone(u?.phoneNumber),
        email: maskEmail(u?.email ?? null) as string | null,
        zoneId: r.zoneId,
        zoneName: r.zoneId ? (zoneNames.get(r.zoneId) ?? null) : null,
        marketingOptIn: r.contactable,
      };
    }),
  };
};

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  // Leading = + - @ would run as a formula in a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
export const toCsv = (header: string[], rows: unknown[][]) =>
  [header, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n');

/** Audience export: masked contact details only, and every export is audited. */
const exportMembers = async (id: string, actor: Actor, access: Access) => {
  const segment = await findOrThrow(id, access);
  const rows = await prisma.growthSegmentMember.findMany({ where: { segmentId: id }, orderBy: { id: 'asc' } });
  const [users, zoneNames] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: rows.map(r => r.userId) } }, select: { id: true, name: true, phoneNumber: true } }),
    zoneNameMap(),
  ]);
  const byId = new Map(users.map(u => [u.id, u]));
  const csv = toCsv(
    ['User ID', 'Name', 'Phone (masked)', 'Zone', 'Marketing opt-in'],
    rows.map(r => [
      r.userId,
      byId.get(r.userId)?.name ?? '',
      maskedPhone(byId.get(r.userId)?.phoneNumber) ?? '',
      r.zoneId ? (zoneNames.get(r.zoneId) ?? '') : '',
      r.contactable ? 'yes' : 'no',
    ]),
  );
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    ip: actor.ip,
    action: 'growth.segment.exported',
    entityType: 'growth_segment',
    entityId: id,
    after: { code: segment.code, rows: rows.length, version: segment.refreshedRuleVersion },
  });
  return { filename: `segment-${segment.code}.csv`, csv };
};

/** KPI cards and charts of the Segments page, computed from live data (zone scope applied). */
const overview = async (access: Access, zoneId?: string) => {
  if (zoneId) accessHelpers.assertZoneAccess(access, zoneId);
  const now = new Date();
  const [customers, riders, zoneNames] = await Promise.all([loadPeople('customer', now), loadPeople('rider', now), zoneNameMap()]);
  const keep = (p: Person) => (zoneId ? p.zoneId === zoneId : inScope(access, p.zoneId));
  const cs = customers.people.filter(keep);
  const rs = riders.people.filter(keep);
  const n = (list: Person[], test: (f: Person['facts']) => boolean) => list.filter(p => test(p.facts)).length;
  const days = (f: Person['facts']) => f.daysSinceLastPaidJob as number | null;
  const between = (v: number | null, a: number, b: number) => v !== null && v >= a && v <= b;
  const zoneCounts = new Map<string, { customers: number; riders: number }>();
  const bump = (id: string | null, key: 'customers' | 'riders') => {
    const k = id ?? 'none';
    const cur = zoneCounts.get(k) ?? { customers: 0, riders: 0 };
    cur[key] += 1;
    zoneCounts.set(k, cur);
  };
  cs.forEach(p => bump(p.zoneId, 'customers'));
  rs.forEach(p => bump(p.zoneId, 'riders'));
  return {
    generatedAt: now,
    truncated: customers.truncated || riders.truncated,
    kpis: {
      uniqueCustomers: cs.length,
      activeCustomers: n(cs, f => (f.paidJobs30d as number) >= 1),
      activeRiders: n(rs, f => (f.completedJobs7d as number) >= 1),
      atRiskCustomers: n(cs, f => between(days(f), 31, 60)),
    },
    lifecycle: [
      { key: 'never_paid', label: 'Registered, no paid pickup', count: n(cs, f => f.lifetimePaidJobs === 0) },
      { key: 'active', label: 'Active (paid in 30 days)', count: n(cs, f => (f.paidJobs30d as number) >= 1) },
      { key: 'at_risk', label: 'At risk (31-60 days)', count: n(cs, f => between(days(f), 31, 60)) },
      { key: 'inactive', label: 'Inactive (61-90 days)', count: n(cs, f => between(days(f), 61, 90)) },
      { key: 'dormant', label: 'Dormant (over 90 days)', count: n(cs, f => (days(f) ?? 0) > 90) },
    ],
    zones: [...zoneCounts.entries()].map(([id, v]) => ({
      zoneId: id === 'none' ? null : id,
      zoneName: id === 'none' ? 'No zone yet' : (zoneNames.get(id) ?? 'Unknown zone'),
      ...v,
    })),
  };
};

/** Nightly refresh of every active segment, claimed once per day in scheduled_runs. */
export const runNightlySegmentRefresh = async (now = new Date()) => {
  if (now.getUTCHours() < 2) return { ran: false, reason: 'too_early' };
  const date = now.toISOString().slice(0, 10);
  const runId = `growth_segments:${date}`;
  try {
    await prisma.scheduledRun.create({ data: { id: runId, kind: 'growth_segments', startedAt: now } });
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
  const segments = await prisma.growthSegment.findMany({ where: { status: 'active' }, select: { id: true } });
  let refreshed = 0;
  let failed = 0;
  for (const s of segments) {
    try {
      await refreshSegment(s.id, now);
      refreshed += 1;
    } catch (error) {
      failed += 1;
      console.error('Segment refresh failed:', describeError(error));
    }
  }
  await prisma.scheduledRun.update({ where: { id: runId }, data: { finishedAt: new Date(), result: { refreshed, failed } as never } });
  return { ran: true, refreshed, failed };
};

export const segmentServices = {
  catalogue,
  list,
  get,
  create,
  update,
  archive,
  preview,
  refresh,
  members,
  exportMembers,
  overview,
};
