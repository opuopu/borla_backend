// BO-4 (BB-06, CD-134): institution accounts, sites, schedules and the
// overview. Contracts live in institutional.contract.ts. Setup data only:
// no job, invoice, wallet or ledger row is written from this module.
import { randomBytes, randomUUID } from 'node:crypto';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { maskEmail } from '../../utils/safeLog';
import { Access, accessHelpers } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { getSetting } from '../settings/settings.service';
import {
  ACCOUNT_STATUS,
  AccountStatus,
  MAX_PREVIEW_DAYS,
  PERMS,
} from './institutional.constants';
import {
  addDays,
  checkAccountTransition,
  daysBetween,
  occurrencesOf,
  renewalOf,
  scheduleProblems,
  todayInGhana,
  versionInForce,
} from './institutional.rules';

export type Actor = { userId: string; role: string; ip?: string | null };

const PHONE_REVEAL_ACTION = 'institutional.contact_phone_reveal';

export const actorFields = (actor: Actor, access: Access) => ({
  actorId: actor.userId,
  actorRole: actor.role,
  actorProfiles: access.profiles,
  ip: actor.ip ?? null,
});

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === 'P2002';

/** Short readable code such as INS-7K2M9Q (no look-alike characters). */
export const newCode = (prefix: string) => {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const bytes = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return `${prefix}-${out}`;
};

/** Retries a create whose generated code collides with an existing one. */
export const withFreshCode = async <T>(prefix: string, create: (code: string) => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await create(newCode(prefix));
    } catch (e) {
      if (!isUniqueViolation(e) || attempt >= 4) throw e;
    }
  }
};

export const isEnabled = async () => Boolean(await getSetting('institutional.enabled'));

/** Zone scope: staff limited to zones see only accounts and sites in those zones. */
const zoneWhere = (access: Access) => {
  const filter = accessHelpers.zoneFilter(access);
  return filter ? { zoneId: filter } : {};
};

const assertZoneExists = async (zoneId: string | null | undefined) => {
  if (!zoneId) return;
  const zone = await prisma.zone.findFirst({ where: { id: zoneId, isDeleted: false }, select: { id: true } });
  if (!zone) throw new AppError(httpStatus.BAD_REQUEST, 'Zone not found');
};

type AccountRow = NonNullable<Awaited<ReturnType<typeof prisma.institutionAccount.findUnique>>>;

/** The account as staff see it. Phones are masked by the staff response mask; emails here. */
const accountView = (row: AccountRow, access: Access) => {
  const full = access.permissions.has(PERMS.manage);
  return {
    ...row,
    contacts: row.contacts.map(c => ({ ...c, email: full ? c.email : (maskEmail(c.email) as string | null) })),
  };
};

export const loadAccount = async (id: string, access: Access) => {
  const row = await prisma.institutionAccount.findUnique({ where: { id } });
  if (!row) throw new AppError(httpStatus.NOT_FOUND, 'Institution account not found');
  accessHelpers.assertZoneAccess(access, row.zoneId);
  return row;
};

// ---- accounts ----------------------------------------------------------------

type ContactInput = {
  id?: string;
  name: string;
  role?: string | null;
  phone?: string | null;
  email?: string | null;
  authorisedRequester?: boolean;
};

/** A missing phone on an existing contact keeps the stored number (the form only ever shows it masked). */
const mergeContacts = (input: ContactInput[], existing: AccountRow['contacts'] = []) =>
  input.map(c => {
    const old = c.id ? existing.find(e => e.id === c.id) : undefined;
    return {
      id: old?.id ?? randomUUID(),
      name: c.name,
      role: c.role ?? null,
      phone: c.phone === undefined ? (old?.phone ?? null) : c.phone,
      email: c.email === undefined ? (old?.email ?? null) : c.email,
      authorisedRequester: c.authorisedRequester ?? old?.authorisedRequester ?? false,
    };
  });

type AccountInput = {
  legalName: string;
  billingName: string;
  sector: string;
  zoneId?: string | null;
  billingAddress?: string | null;
  notes?: string | null;
  contacts: ContactInput[];
};

const createAccount = async (input: AccountInput, actor: Actor, access: Access) => {
  await assertZoneExists(input.zoneId);
  if (access.zoneIds !== null) accessHelpers.assertZoneAccess(access, input.zoneId);
  const row = await withFreshCode('INS', code =>
    prisma.institutionAccount.create({
      data: {
        code,
        legalName: input.legalName,
        billingName: input.billingName,
        sector: input.sector,
        zoneId: input.zoneId ?? null,
        billingAddress: input.billingAddress ?? null,
        notes: input.notes ?? null,
        contacts: mergeContacts(input.contacts),
        documents: [],
        status: ACCOUNT_STATUS.PROSPECT,
        createdById: actor.userId,
      },
    }),
  );
  await audit.record({
    ...actorFields(actor, access),
    action: 'institutional.account_created',
    entityType: 'institution_account',
    entityId: row.id,
    after: { code: row.code, sector: row.sector, status: row.status, zoneId: row.zoneId },
  });
  return accountView(row, access);
};

const updateAccount = async (id: string, input: Partial<AccountInput>, actor: Actor, access: Access) => {
  const before = await loadAccount(id, access);
  if (before.status === ACCOUNT_STATUS.CLOSED) {
    throw new AppError(httpStatus.CONFLICT, 'A closed account cannot be changed');
  }
  if (input.zoneId !== undefined && input.zoneId !== before.zoneId) {
    await assertZoneExists(input.zoneId);
    if (access.zoneIds !== null) accessHelpers.assertZoneAccess(access, input.zoneId);
  }
  const { contacts, ...rest } = input;
  const row = await prisma.institutionAccount.update({
    where: { id },
    data: { ...rest, ...(contacts ? { contacts: mergeContacts(contacts, before.contacts) } : {}) },
  });
  await audit.record({
    ...actorFields(actor, access),
    action: 'institutional.account_updated',
    entityType: 'institution_account',
    entityId: id,
    // Field names only: contact details are personal data.
    after: { changed: Object.keys(input) },
  });
  return accountView(row, access);
};

const listAccounts = async (
  q: { sector?: string; status?: string; zoneId?: string; search?: string; page?: number; limit?: number },
  access: Access,
) => {
  const page = q.page && q.page > 0 ? q.page : 1;
  const limit = Math.min(q.limit && q.limit > 0 ? q.limit : 20, 100);
  if (q.zoneId) accessHelpers.assertZoneAccess(access, q.zoneId);
  const where = {
    ...zoneWhere(access),
    ...(q.zoneId ? { zoneId: q.zoneId } : {}),
    ...(q.sector ? { sector: q.sector } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.search
      ? {
          OR: [
            { legalName: { contains: q.search, mode: 'insensitive' as const } },
            { billingName: { contains: q.search, mode: 'insensitive' as const } },
            { code: { contains: q.search.toUpperCase() } },
          ],
        }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.institutionAccount.count({ where }),
    prisma.institutionAccount.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
  ]);
  const ids = rows.map(r => r.id);
  const sites = ids.length
    ? await prisma.institutionSite.groupBy({ by: ['institutionId'], where: { institutionId: { in: ids } }, _count: { _all: true } })
    : [];
  const siteCount = new Map(sites.map(s => [s.institutionId, s._count._all]));
  return {
    data: rows.map(r => ({
      id: r.id,
      code: r.code,
      legalName: r.legalName,
      billingName: r.billingName,
      sector: r.sector,
      status: r.status,
      zoneId: r.zoneId,
      contactCount: r.contacts.length,
      siteCount: siteCount.get(r.id) ?? 0,
      createdAt: r.createdAt,
    })),
    meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) },
  };
};

const getAccount = async (id: string, access: Access) => {
  const row = await loadAccount(id, access);
  const [sites, contracts, versions, schedules] = await Promise.all([
    prisma.institutionSite.findMany({ where: { institutionId: id }, orderBy: { createdAt: 'asc' } }),
    prisma.institutionContract.findMany({ where: { institutionId: id }, orderBy: { createdAt: 'desc' } }),
    prisma.institutionContractVersion.findMany({
      where: { institutionId: id },
      select: { id: true, contractId: true, version: true, status: true, appliesFrom: true, effectiveFrom: true, effectiveTo: true, renewalNoticeDays: true },
    }),
    prisma.institutionSchedule.count({ where: { institutionId: id } }),
  ]);
  const today = todayInGhana();
  return {
    ...accountView(row, access),
    sites,
    scheduleCount: schedules,
    contracts: contracts.map(c => {
      const own = versions.filter(v => v.contractId === c.id);
      const inForce = versionInForce(own, today);
      return {
        ...c,
        versionCount: own.length,
        latestVersion: own.reduce((m, v) => Math.max(m, v.version), 0),
        versionInForce: inForce ? { id: inForce.id, version: inForce.version, effectiveTo: inForce.effectiveTo } : null,
        renewal: renewalOf(own, today),
      };
    }),
  };
};

const transitionAccount = async (
  id: string,
  to: AccountStatus,
  reason: string | null | undefined,
  actor: Actor,
  access: Access,
) => {
  const account = await loadAccount(id, access);
  const versions = await prisma.institutionContractVersion.findMany({
    where: { institutionId: id, status: 'APPROVED' },
    select: { id: true, contractId: true, version: true, status: true, appliesFrom: true, effectiveTo: true },
  });
  const today = todayInGhana();
  const byContract = new Map<string, typeof versions>();
  versions.forEach(v => byContract.set(v.contractId, [...(byContract.get(v.contractId) ?? []), v]));
  const check = checkAccountTransition({
    from: account.status,
    to,
    reason,
    hasApprovedContract: versions.length > 0,
    hasContractInForce: Array.from(byContract.values()).some(list => versionInForce(list, today) !== null),
    enabled: await isEnabled(),
  });
  if (!check.ok) throw new AppError(httpStatus.CONFLICT, check.message, '', check.code);

  // Guarded on the status read above: a concurrent change loses.
  const moved = await prisma.institutionAccount.updateMany({
    where: { id, status: account.status },
    data: { status: to, statusChangedAt: new Date() },
  });
  if (moved.count === 0) throw new AppError(httpStatus.CONFLICT, 'The account changed at the same time; reload and retry');
  await audit.record({
    ...actorFields(actor, access),
    action: 'institutional.account_status_changed',
    entityType: 'institution_account',
    entityId: id,
    before: { status: account.status },
    after: { status: to },
    reason: reason ?? null,
  });
  return getAccount(id, access);
};

const addDocument = async (
  id: string,
  input: { name: string; url: string; kind?: string },
  actor: Actor,
  access: Access,
) => {
  const account = await loadAccount(id, access);
  if (account.documents.length >= 50) throw new AppError(httpStatus.CONFLICT, 'This account already holds 50 documents');
  const doc = { id: randomUUID(), name: input.name, url: input.url, kind: input.kind ?? 'other', addedById: actor.userId, addedAt: new Date() };
  await prisma.institutionAccount.update({ where: { id }, data: { documents: { push: doc } } });
  await audit.record({
    ...actorFields(actor, access),
    action: 'institutional.document_added',
    entityType: 'institution_account',
    entityId: id,
    after: { documentId: doc.id, name: doc.name, kind: doc.kind },
  });
  return doc;
};

const removeDocument = async (id: string, documentId: string, actor: Actor, access: Access) => {
  const account = await loadAccount(id, access);
  const doc = account.documents.find(d => d.id === documentId);
  if (!doc) throw new AppError(httpStatus.NOT_FOUND, 'Document not found');
  await prisma.institutionAccount.update({
    where: { id },
    data: { documents: account.documents.filter(d => d.id !== documentId) },
  });
  await audit.record({
    ...actorFields(actor, access),
    action: 'institutional.document_removed',
    entityType: 'institution_account',
    entityId: id,
    before: { documentId, name: doc.name, kind: doc.kind },
  });
  return { removed: documentId };
};

/** Full contact number for the account manager: reason first, audit first, hourly cap. */
const revealContactPhone = async (id: string, contactId: string, reason: string, actor: Actor, access: Access) => {
  const account = await loadAccount(id, access);
  const contact = account.contacts.find(c => c.id === contactId);
  if (!contact) throw new AppError(httpStatus.NOT_FOUND, 'Contact not found');
  if (!contact.phone) throw new AppError(httpStatus.NOT_FOUND, 'No phone number on record');
  const max = Number(await getSetting('support.phoneReveal.maxPerHour'));
  const used = await prisma.auditLog.count({
    where: { actorId: actor.userId, action: PHONE_REVEAL_ACTION, createdAt: { gte: new Date(Date.now() - 3_600_000) } },
  });
  if (used >= max) {
    throw new AppError(httpStatus.TOO_MANY_REQUESTS, 'Phone reveal limit reached; try again later', '', 'REVEAL_LIMIT');
  }
  await audit.record({
    ...actorFields(actor, access),
    action: PHONE_REVEAL_ACTION,
    entityType: 'institution_account',
    entityId: id,
    after: { contactId },
    reason,
  });
  return { contactId, phone: contact.phone, revealedAt: new Date() };
};

// ---- sites -------------------------------------------------------------------

type SiteInput = {
  name: string;
  costCentreCode?: string | null;
  address?: string | null;
  latitude: number;
  longitude: number;
  zoneId?: string | null;
  accessNotes?: string | null;
  wasteCategories: string[];
  sectorFields?: Record<string, unknown> | null;
  active?: boolean;
};

const createSite = async (institutionId: string, input: SiteInput, actor: Actor, access: Access) => {
  const account = await loadAccount(institutionId, access);
  if (account.status === ACCOUNT_STATUS.CLOSED) throw new AppError(httpStatus.CONFLICT, 'A closed account cannot be changed');
  const zoneId = input.zoneId ?? account.zoneId ?? null;
  await assertZoneExists(zoneId);
  if (access.zoneIds !== null) accessHelpers.assertZoneAccess(access, zoneId);
  const row = await prisma.institutionSite.create({
    data: {
      institutionId,
      name: input.name,
      costCentreCode: input.costCentreCode ?? null,
      address: input.address ?? null,
      latitude: input.latitude,
      longitude: input.longitude,
      zoneId,
      accessNotes: input.accessNotes ?? null,
      wasteCategories: input.wasteCategories,
      sectorFields: (input.sectorFields ?? undefined) as never,
      active: input.active ?? true,
      createdById: actor.userId,
    },
  });
  await audit.record({
    ...actorFields(actor, access),
    action: 'institutional.site_created',
    entityType: 'institution_site',
    entityId: row.id,
    after: { institutionId, name: row.name, zoneId: row.zoneId },
  });
  return row;
};

const loadSite = async (id: string, access: Access) => {
  const site = await prisma.institutionSite.findUnique({ where: { id } });
  if (!site) throw new AppError(httpStatus.NOT_FOUND, 'Site not found');
  accessHelpers.assertZoneAccess(access, site.zoneId);
  return site;
};

const updateSite = async (id: string, input: Partial<SiteInput>, actor: Actor, access: Access) => {
  const before = await loadSite(id, access);
  if (input.zoneId !== undefined && input.zoneId !== before.zoneId) {
    await assertZoneExists(input.zoneId);
    if (access.zoneIds !== null) accessHelpers.assertZoneAccess(access, input.zoneId);
  }
  const { sectorFields, ...rest } = input;
  const row = await prisma.institutionSite.update({
    where: { id },
    data: { ...rest, ...(sectorFields !== undefined ? { sectorFields: (sectorFields ?? null) as never } : {}) },
  });
  // A schedule carries the zone of its site.
  if (row.zoneId !== before.zoneId) {
    await prisma.institutionSchedule.updateMany({ where: { siteId: id }, data: { zoneId: row.zoneId } });
  }
  await audit.record({
    ...actorFields(actor, access),
    action: 'institutional.site_updated',
    entityType: 'institution_site',
    entityId: id,
    after: { changed: Object.keys(input) },
  });
  return row;
};

// ---- schedules ---------------------------------------------------------------

type ScheduleInput = {
  siteId: string;
  contractId?: string | null;
  name: string;
  frequency: string;
  weekdays?: number[];
  dayOfMonth?: number | null;
  startDate: string;
  endDate?: string | null;
  windowStart: string;
  windowEnd: string;
  expectedBags: number;
  vehicleRequirement: string;
  exceptions?: { date: string; action: string; moveTo?: string | null; reason?: string | null }[];
  notes?: string | null;
  active?: boolean;
};

const assertScheduleValid = (s: Parameters<typeof scheduleProblems>[0]) => {
  const problems = scheduleProblems(s);
  if (problems.length) throw new AppError(httpStatus.BAD_REQUEST, problems.join('; '), '', 'INSTITUTION_SCHEDULE_INVALID');
};

const assertContractOf = async (contractId: string | null | undefined, institutionId: string) => {
  if (!contractId) return;
  const contract = await prisma.institutionContract.findFirst({ where: { id: contractId, institutionId }, select: { id: true } });
  if (!contract) throw new AppError(httpStatus.BAD_REQUEST, 'The contract does not belong to this institution');
};

const normaliseExceptions = (list: ScheduleInput['exceptions'] = []) =>
  list.map(e => ({ date: e.date, action: e.action, moveTo: e.action === 'move' ? (e.moveTo ?? null) : null, reason: e.reason ?? null }));

const createSchedule = async (institutionId: string, input: ScheduleInput, actor: Actor, access: Access) => {
  const account = await loadAccount(institutionId, access);
  if (account.status === ACCOUNT_STATUS.CLOSED) throw new AppError(httpStatus.CONFLICT, 'A closed account cannot be changed');
  const site = await loadSite(input.siteId, access);
  if (site.institutionId !== institutionId) throw new AppError(httpStatus.BAD_REQUEST, 'The site does not belong to this institution');
  await assertContractOf(input.contractId, institutionId);
  const data = {
    name: input.name,
    frequency: input.frequency,
    weekdays: input.frequency === 'weekly' ? Array.from(new Set(input.weekdays ?? [])).sort() : [],
    dayOfMonth: input.frequency === 'monthly' ? (input.dayOfMonth ?? null) : null,
    startDate: input.startDate,
    endDate: input.frequency === 'once' ? input.startDate : (input.endDate ?? null),
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    expectedBags: input.expectedBags,
    vehicleRequirement: input.vehicleRequirement,
    exceptions: normaliseExceptions(input.exceptions),
  };
  assertScheduleValid(data);
  const row = await prisma.institutionSchedule.create({
    data: {
      ...data,
      institutionId,
      siteId: site.id,
      contractId: input.contractId ?? null,
      zoneId: site.zoneId,
      notes: input.notes ?? null,
      active: input.active ?? true,
      createdById: actor.userId,
    },
  });
  await audit.record({
    ...actorFields(actor, access),
    action: 'institutional.schedule_created',
    entityType: 'institution_schedule',
    entityId: row.id,
    after: { institutionId, siteId: site.id, frequency: row.frequency, expectedBags: row.expectedBags },
  });
  return row;
};

const loadSchedule = async (id: string, access: Access) => {
  const row = await prisma.institutionSchedule.findUnique({ where: { id } });
  if (!row) throw new AppError(httpStatus.NOT_FOUND, 'Schedule not found');
  accessHelpers.assertZoneAccess(access, row.zoneId);
  return row;
};

const updateSchedule = async (id: string, input: Partial<Omit<ScheduleInput, 'siteId'>>, actor: Actor, access: Access) => {
  const before = await loadSchedule(id, access);
  if (input.contractId !== undefined) await assertContractOf(input.contractId, before.institutionId);
  const frequency = input.frequency ?? before.frequency;
  const startDate = input.startDate ?? before.startDate;
  const data = {
    name: input.name ?? before.name,
    frequency,
    weekdays: frequency === 'weekly' ? Array.from(new Set(input.weekdays ?? before.weekdays)).sort() : [],
    dayOfMonth: frequency === 'monthly' ? (input.dayOfMonth !== undefined ? input.dayOfMonth : before.dayOfMonth) : null,
    startDate,
    endDate: frequency === 'once' ? startDate : input.endDate !== undefined ? input.endDate : before.endDate,
    windowStart: input.windowStart ?? before.windowStart,
    windowEnd: input.windowEnd ?? before.windowEnd,
    expectedBags: input.expectedBags ?? before.expectedBags,
    vehicleRequirement: input.vehicleRequirement ?? before.vehicleRequirement,
    exceptions: input.exceptions ? normaliseExceptions(input.exceptions) : before.exceptions,
  };
  assertScheduleValid(data);
  const row = await prisma.institutionSchedule.update({
    where: { id },
    data: {
      ...data,
      ...(input.contractId !== undefined ? { contractId: input.contractId } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
    },
  });
  await audit.record({
    ...actorFields(actor, access),
    action: 'institutional.schedule_updated',
    entityType: 'institution_schedule',
    entityId: id,
    after: { changed: Object.keys(input) },
  });
  return row;
};

const listSchedules = async (q: { institutionId?: string; siteId?: string; active?: boolean }, access: Access) => {
  const rows = await prisma.institutionSchedule.findMany({
    where: {
      ...zoneWhere(access),
      ...(q.institutionId ? { institutionId: q.institutionId } : {}),
      ...(q.siteId ? { siteId: q.siteId } : {}),
      ...(q.active !== undefined ? { active: q.active } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: 500,
  });
  return withNames(rows);
};

const withNames = async <T extends { institutionId: string; siteId: string }>(rows: T[]) => {
  const [accounts, sites] = await Promise.all([
    prisma.institutionAccount.findMany({
      where: { id: { in: Array.from(new Set(rows.map(r => r.institutionId))) } },
      select: { id: true, legalName: true, code: true, sector: true, status: true },
    }),
    prisma.institutionSite.findMany({
      where: { id: { in: Array.from(new Set(rows.map(r => r.siteId))) } },
      select: { id: true, name: true },
    }),
  ]);
  const account = new Map(accounts.map(a => [a.id, a]));
  const site = new Map(sites.map(s => [s.id, s]));
  return rows.map(r => ({
    ...r,
    institutionName: account.get(r.institutionId)?.legalName ?? null,
    institutionCode: account.get(r.institutionId)?.code ?? null,
    sector: account.get(r.institutionId)?.sector ?? null,
    siteName: site.get(r.siteId)?.name ?? null,
  }));
};

const assertRange = (from: string, to: string) => {
  if (to < from) throw new AppError(httpStatus.BAD_REQUEST, 'The end of the range is before its start');
  if (daysBetween(from, to) > MAX_PREVIEW_DAYS) {
    throw new AppError(httpStatus.BAD_REQUEST, `A calendar range may cover at most ${MAX_PREVIEW_DAYS} days`);
  }
};

/**
 * Calendar preview. Occurrences are computed from the templates on every
 * call; none is stored and no job is created (job creation is not built).
 */
const previewOccurrences = async (
  q: { from: string; to: string; institutionId?: string; zoneId?: string; scheduleId?: string },
  access: Access,
) => {
  assertRange(q.from, q.to);
  if (q.zoneId) accessHelpers.assertZoneAccess(access, q.zoneId);
  const schedules = await prisma.institutionSchedule.findMany({
    where: {
      active: true,
      ...zoneWhere(access),
      ...(q.zoneId ? { zoneId: q.zoneId } : {}),
      ...(q.institutionId ? { institutionId: q.institutionId } : {}),
      ...(q.scheduleId ? { id: q.scheduleId } : {}),
      startDate: { lte: q.to },
    },
    take: 500,
  });
  const named = await withNames(schedules);
  const occurrences = named.flatMap(s =>
    occurrencesOf(s, q.from, q.to).map(o => ({
      ...o,
      scheduleName: s.name,
      institutionId: s.institutionId,
      institutionName: s.institutionName,
      sector: s.sector,
      siteId: s.siteId,
      siteName: s.siteName,
      zoneId: s.zoneId,
      contractId: s.contractId,
    })),
  );
  occurrences.sort((a, b) => (a.date === b.date ? a.windowStart.localeCompare(b.windowStart) : a.date.localeCompare(b.date)));
  return { from: q.from, to: q.to, previewOnly: true, enabled: await isEnabled(), occurrences };
};

// ---- overview ----------------------------------------------------------------

const overview = async (access: Access) => {
  const today = todayInGhana();
  const scope = zoneWhere(access);
  const accounts = await prisma.institutionAccount.findMany({
    where: scope,
    select: { id: true, code: true, legalName: true, sector: true, status: true },
  });
  const ids = accounts.map(a => a.id);
  const [versions, contracts, upcoming, siteCount] = await Promise.all([
    prisma.institutionContractVersion.findMany({
      where: { institutionId: { in: ids } },
      select: { id: true, contractId: true, institutionId: true, version: true, status: true, appliesFrom: true, effectiveTo: true, renewalNoticeDays: true, pricingModel: true },
    }),
    prisma.institutionContract.findMany({ where: { institutionId: { in: ids } }, select: { id: true, reference: true, title: true, institutionId: true } }),
    previewOccurrences({ from: today, to: addDays(today, 14) }, access),
    prisma.institutionSite.count({ where: { institutionId: { in: ids } } }),
  ]);
  const name = new Map(accounts.map(a => [a.id, a]));
  const count = <K extends string>(keys: K[]) => {
    const out: Record<string, number> = {};
    keys.forEach(k => (out[k] = (out[k] ?? 0) + 1));
    return out;
  };
  const activeContracts: unknown[] = [];
  const renewalsDue: unknown[] = [];
  for (const c of contracts) {
    const own = versions.filter(v => v.contractId === c.id);
    const inForce = versionInForce(own, today);
    const base = { contractId: c.id, reference: c.reference, title: c.title, institutionId: c.institutionId, institutionName: name.get(c.institutionId)?.legalName ?? null };
    if (inForce) activeContracts.push({ ...base, version: inForce.version, pricingModel: inForce.pricingModel, effectiveTo: inForce.effectiveTo });
    const renewal = renewalOf(own, today);
    if (renewal?.due) renewalsDue.push({ ...base, ...renewal });
  }
  return {
    enabled: await isEnabled(),
    today,
    accounts: { total: accounts.length, byStatus: count(accounts.map(a => a.status)), bySector: count(accounts.map(a => a.sector)) },
    sites: { total: siteCount },
    contracts: {
      total: contracts.length,
      inForce: activeContracts.length,
      awaitingApproval: versions.filter(v => v.status === 'PENDING_TERMS' || v.status === 'PENDING_CONTRACT').length,
      active: activeContracts,
    },
    upcomingOccurrences: upcoming.occurrences.filter(o => o.status !== 'skipped').slice(0, 30),
    renewalsDue,
  };
};

export const institutionalServices = {
  isEnabled,
  overview,
  listAccounts,
  getAccount,
  createAccount,
  updateAccount,
  transitionAccount,
  addDocument,
  removeDocument,
  revealContactPhone,
  createSite,
  updateSite,
  listSchedules,
  createSchedule,
  updateSchedule,
  loadSchedule,
  previewOccurrences,
};
