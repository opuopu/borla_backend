import httpStatus from 'http-status';
import { Prisma } from '../../../generated/prisma';
import prisma from 'app/shared/prisma';
import AppError from '../../error/AppError';
import { Access, accessHelpers, hasAnyPermission } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { maskedPhone } from '../person360/person360.masking';
import { getSetting } from '../settings/settings.service';
import { maskEmail } from '../../utils/safeLog';
import { BD_OPEN_STAGES, BD_STAGES, BD_WON_STAGES, BdOpenStage, BdStage, canMoveStage, isOpenStage } from './bd.constants';
import { rate } from './retention.calc';

// BO-3 (CD-132): Business Development lead / opportunity register. A record of
// sales work only: no stage (won, onboarding, active) switches on a service, a
// tariff or billing. Money figures are estimates in integer pesewas.

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const SUMMARY_CAP = 10_000;
export const BD_REVEAL_ACTION = 'bd.contact_reveal';

type Row = Prisma.BdOpportunityGetPayload<object>;
type Actor = { access: Access; ip?: string | null };

const canManage = (access: Access) => hasAnyPermission(access, ['growth.bd:do']);

/** Phone always masked; email masked for a viewer who cannot manage the register. */
const view = (row: Row, access: Access) => ({
  ...row,
  contactPhone: maskedPhone(row.contactPhone),
  contactEmail: canManage(access) ? row.contactEmail : ((maskEmail(row.contactEmail) as string | null) ?? null),
  contactMasked: true,
  overdue: isOpenStage(row.stage) && !!row.nextActionAt && row.nextActionAt.getTime() < Date.now(),
  daysInStage: Math.floor((Date.now() - row.stageChangedAt.getTime()) / DAY_MS),
});

const zoneWhere = (access: Access, zoneId?: string): Prisma.BdOpportunityWhereInput => {
  if (zoneId) {
    accessHelpers.assertZoneAccess(access, zoneId);
    return { zoneId };
  }
  const zones = accessHelpers.zoneFilter(access);
  return zones ? { zoneId: zones } : {};
};

/** The row when it is inside the caller's zones, else 404. */
const findScoped = async (id: string, access: Access) => {
  const row = await prisma.bdOpportunity.findFirst({ where: { id, ...zoneWhere(access) } });
  if (!row) throw new AppError(httpStatus.NOT_FOUND, 'Opportunity not found');
  return row;
};

/** Audit summary: never the contact details. */
const summaryOf = (row: Row) => ({
  organisation: row.organisation,
  type: row.type,
  stage: row.stage,
  ownerId: row.ownerId,
  zoneId: row.zoneId,
  nextActionAt: row.nextActionAt,
  estimatedMonthlyValuePesewas: row.estimatedMonthlyValuePesewas,
  institutionId: row.institutionId,
});

const assertOwner = async (ownerId: string) => {
  const owner = await prisma.user.findFirst({
    where: { id: ownerId, isDeleted: false, role: { notIn: ['user', 'rider', 'institute'] } },
    select: { id: true },
  });
  if (!owner) throw new AppError(httpStatus.BAD_REQUEST, 'The owner must be a staff account');
};

const assertZone = async (zoneId: string, access: Access) => {
  accessHelpers.assertZoneAccess(access, zoneId);
  const zone = await prisma.zone.findFirst({ where: { id: zoneId, isDeleted: false }, select: { id: true } });
  if (!zone) throw new AppError(httpStatus.BAD_REQUEST, 'Zone not found');
};

export type TBdInput = {
  organisation: string;
  contactName?: string | null;
  contactPhone?: string | null;
  contactEmail?: string | null;
  lawfulBasis: string;
  consentNote?: string | null;
  source: string;
  zoneId?: string | null;
  type: string;
  ownerId?: string;
  nextAction?: string | null;
  nextActionAt?: string | null;
  estimatedMonthlyValuePesewas?: number | null;
  notes?: string | null;
  institutionId?: string | null;
};

const blankToNull = (v: string | null | undefined) => (v === undefined ? undefined : v ? v : null);

const dataOf = (input: Partial<TBdInput>) => ({
  organisation: input.organisation,
  contactName: blankToNull(input.contactName),
  contactPhone: blankToNull(input.contactPhone),
  contactEmail: blankToNull(input.contactEmail),
  lawfulBasis: input.lawfulBasis,
  consentNote: blankToNull(input.consentNote),
  source: input.source,
  zoneId: input.zoneId === undefined ? undefined : input.zoneId || null,
  type: input.type,
  ownerId: input.ownerId,
  nextAction: blankToNull(input.nextAction),
  nextActionAt:
    input.nextActionAt === undefined ? undefined : input.nextActionAt ? new Date(input.nextActionAt) : null,
  estimatedMonthlyValuePesewas: input.estimatedMonthlyValuePesewas,
  notes: blankToNull(input.notes),
  institutionId: blankToNull(input.institutionId),
});

const create = async (input: TBdInput, actor: Actor) => {
  const { access } = actor;
  const ownerId = input.ownerId ?? access.userId;
  if (input.ownerId) await assertOwner(input.ownerId);
  if (input.zoneId) await assertZone(input.zoneId, access);
  else if (access.zoneIds) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Choose one of your zones for this opportunity');
  }
  const now = new Date();
  const row = await prisma.$transaction(async tx => {
    const created = await tx.bdOpportunity.create({
      data: {
        ...(dataOf(input) as Prisma.BdOpportunityUncheckedCreateInput),
        ownerId,
        stage: 'new',
        stageChangedAt: now,
        stageHistory: [{ stage: 'new', at: now, byId: access.userId, reason: null }],
        createdById: access.userId,
      },
    });
    await audit.record(
      {
        actorId: access.userId,
        actorRole: access.role,
        actorProfiles: access.profiles,
        action: 'bd.opportunity_created',
        entityType: 'bd_opportunity',
        entityId: created.id,
        after: summaryOf(created),
        ip: actor.ip ?? null,
      },
      tx,
    );
    return created;
  });
  return view(row, access);
};

const update = async (id: string, input: Partial<TBdInput>, actor: Actor) => {
  const { access } = actor;
  const before = await findScoped(id, access);
  if (input.ownerId) await assertOwner(input.ownerId);
  if (input.zoneId) await assertZone(input.zoneId, access);
  else if (input.zoneId === null && access.zoneIds) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Choose one of your zones for this opportunity');
  }
  const data = dataOf(input);
  const contactChanged = ['contactName', 'contactPhone', 'contactEmail'].filter(
    k => (data as Record<string, unknown>)[k] !== undefined,
  );
  const row = await prisma.$transaction(async tx => {
    const updated = await tx.bdOpportunity.update({
      where: { id },
      data: data as Prisma.BdOpportunityUncheckedUpdateInput,
    });
    await audit.record(
      {
        actorId: access.userId,
        actorRole: access.role,
        actorProfiles: access.profiles,
        action: 'bd.opportunity_updated',
        entityType: 'bd_opportunity',
        entityId: id,
        before: summaryOf(before),
        after: { ...summaryOf(updated), contactFieldsChanged: contactChanged },
        ip: actor.ip ?? null,
      },
      tx,
    );
    return updated;
  });
  return view(row, access);
};

const changeStage = async (
  id: string,
  input: { stage: BdStage; lossReason?: string | null; note?: string | null },
  actor: Actor,
) => {
  const { access } = actor;
  const before = await findScoped(id, access);
  if (!canMoveStage(before.stage, input.stage)) {
    throw new AppError(
      httpStatus.CONFLICT,
      `An opportunity cannot move from ${before.stage} to ${input.stage}`,
      '',
      'BD_STAGE_NOT_ALLOWED',
    );
  }
  const lossReason = (input.lossReason ?? '').trim();
  if (input.stage === 'lost' && !lossReason) {
    throw new AppError(httpStatus.BAD_REQUEST, 'A loss reason is required', '', 'BD_LOSS_REASON_REQUIRED');
  }
  const now = new Date();
  const reason = input.stage === 'lost' ? lossReason : (input.note ?? '').trim() || null;
  const row = await prisma.$transaction(async tx => {
    // Guarded on the stage read above: two staff moving the same row cannot both win.
    const { count } = await tx.bdOpportunity.updateMany({
      where: { id, stage: before.stage },
      data: {
        stage: input.stage,
        stageChangedAt: now,
        lossReason: input.stage === 'lost' ? lossReason : null,
        stageHistory: { push: { stage: input.stage, at: now, byId: access.userId, reason } },
      },
    });
    if (count !== 1) {
      throw new AppError(httpStatus.CONFLICT, 'The stage was changed by someone else; reload and try again');
    }
    await audit.record(
      {
        actorId: access.userId,
        actorRole: access.role,
        actorProfiles: access.profiles,
        action: 'bd.stage_changed',
        entityType: 'bd_opportunity',
        entityId: id,
        before: { stage: before.stage },
        after: { stage: input.stage },
        reason,
        ip: actor.ip ?? null,
      },
      tx,
    );
    return tx.bdOpportunity.findUniqueOrThrow({ where: { id } });
  });
  return view(row, access);
};

export type TBdListQuery = {
  page?: string;
  limit?: string;
  stage?: string;
  type?: string;
  zoneId?: string;
  ownerId?: string;
  overdue?: string;
  search?: string;
};

const filterOf = (q: TBdListQuery, access: Access): Prisma.BdOpportunityWhereInput => ({
  ...zoneWhere(access, q.zoneId),
  ...(q.type ? { type: q.type } : {}),
  ...(q.ownerId ? { ownerId: q.ownerId } : {}),
});

const ownerNames = async (rows: { ownerId: string }[]) => {
  const ids = [...new Set(rows.map(r => r.ownerId))];
  if (!ids.length) return new Map<string, string>();
  const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  return new Map(users.map(u => [u.id, u.name]));
};

const list = async (q: TBdListQuery, access: Access) => {
  const page = Math.max(1, Number(q.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(q.limit) || 20));
  const where: Prisma.BdOpportunityWhereInput = {
    ...filterOf(q, access),
    ...(q.stage ? { stage: q.stage } : {}),
    ...(q.overdue === 'true'
      ? { stage: { in: [...BD_OPEN_STAGES] }, nextActionAt: { lt: new Date() } }
      : {}),
    ...(q.search ? { organisation: { contains: q.search.trim(), mode: 'insensitive' } } : {}),
  };
  if (q.overdue === 'true' && q.stage) {
    where.stage = isOpenStage(q.stage) ? q.stage : { in: [] };
  }
  const [rows, total] = await Promise.all([
    prisma.bdOpportunity.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.bdOpportunity.count({ where }),
  ]);
  const names = await ownerNames(rows);
  return {
    data: rows.map(r => ({ ...view(r, access), ownerName: names.get(r.ownerId) ?? null })),
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
  };
};

const getOne = async (id: string, access: Access) => {
  const row = await findScoped(id, access);
  const names = await ownerNames([row]);
  return { ...view(row, access), ownerName: names.get(row.ownerId) ?? null };
};

export const stageProbabilities = async (): Promise<Record<BdOpenStage, number>> => {
  const values = await Promise.all(BD_OPEN_STAGES.map(s => getSetting(`growth.bd.probability.${s}`)));
  // Whole percent 0-100 (the setting schema enforces it; guarded again so the forecast stays integer pesewas).
  const percent = (v: unknown) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
  };
  return Object.fromEntries(BD_OPEN_STAGES.map((s, i) => [s, percent(values[i])])) as Record<BdOpenStage, number>;
};

/** Value x probability (percent) in whole pesewas, rounded half up. Integer maths only. */
export const weightedPesewas = (valuePesewas: number, probabilityPercent: number) =>
  Math.floor((valuePesewas * probabilityPercent + 50) / 100);

type SummaryRow = Pick<Row, 'stage' | 'stageChangedAt' | 'nextActionAt' | 'estimatedMonthlyValuePesewas'>;

/** Pipeline figures of a set of opportunities. Pure. */
export const pipelineOf = (rows: SummaryRow[], probabilities: Record<BdOpenStage, number>, now: Date) => {
  const byStage = BD_STAGES.map(stage => {
    const inStage = rows.filter(r => r.stage === stage);
    const value = inStage.reduce((s, r) => s + (r.estimatedMonthlyValuePesewas ?? 0), 0);
    const ages = inStage.map(r => (now.getTime() - r.stageChangedAt.getTime()) / DAY_MS);
    const open = isOpenStage(stage);
    return {
      stage,
      open,
      count: inStage.length,
      estimatedMonthlyValuePesewas: value,
      probabilityPercent: open ? probabilities[stage] : null,
      weightedPesewas: open
        ? inStage.reduce((s, r) => s + weightedPesewas(r.estimatedMonthlyValuePesewas ?? 0, probabilities[stage]), 0)
        : null,
      // Stage ageing: days the opportunities have been in this stage.
      averageDaysInStage: ages.length ? Math.round((ages.reduce((s, a) => s + a, 0) / ages.length) * 10) / 10 : null,
      oldestDaysInStage: ages.length ? Math.floor(Math.max(...ages)) : null,
    };
  });
  const openStages = byStage.filter(s => s.open);
  const won = rows.filter(r => BD_WON_STAGES.includes(r.stage as BdStage)).length;
  const lost = rows.filter(r => r.stage === 'lost').length;
  return {
    pipelineCount: openStages.reduce((s, r) => s + r.count, 0),
    pipelineValuePesewas: openStages.reduce((s, r) => s + r.estimatedMonthlyValuePesewas, 0),
    // A forecast (estimate x stage probability); never revenue.
    weightedPipelinePesewas: openStages.reduce((s, r) => s + (r.weightedPesewas ?? 0), 0),
    // Won (won, onboarding, active) / decided (won + lost); null when nothing is decided.
    winRate: rate(won, won + lost),
    won,
    lost,
    overdueFollowUps: rows.filter(
      r => isOpenStage(r.stage) && !!r.nextActionAt && r.nextActionAt.getTime() < now.getTime(),
    ).length,
    byStage,
  };
};

const summary = async (q: TBdListQuery, access: Access) => {
  const rows = await prisma.bdOpportunity.findMany({
    where: filterOf(q, access),
    select: { stage: true, stageChangedAt: true, nextActionAt: true, estimatedMonthlyValuePesewas: true },
    take: SUMMARY_CAP,
  });
  const now = new Date();
  return {
    asOf: now.toISOString(),
    currency: 'GHS',
    truncated: rows.length >= SUMMARY_CAP,
    ...pipelineOf(rows, await stageProbabilities(), now),
  };
};

/** Full contact details of one lead: reason required, rate limited, audited. */
const revealContact = async (id: string, reasonInput: string, actor: Actor) => {
  const { access } = actor;
  const reason = (reasonInput ?? '').trim();
  const row = await findScoped(id, access);
  const max = Number(await getSetting('support.phoneReveal.maxPerHour'));
  const used = await prisma.auditLog.count({
    where: { actorId: access.userId, action: BD_REVEAL_ACTION, createdAt: { gte: new Date(Date.now() - HOUR_MS) } },
  });
  if (used >= max) {
    throw new AppError(httpStatus.TOO_MANY_REQUESTS, 'Contact reveal limit reached; try again later', '', 'REVEAL_LIMIT');
  }
  // Audit first: no audit row, no contact details.
  await audit.record({
    actorId: access.userId,
    actorRole: access.role,
    actorProfiles: access.profiles,
    action: BD_REVEAL_ACTION,
    entityType: 'bd_opportunity',
    entityId: id,
    reason,
    ip: actor.ip ?? null,
  });
  return { id, phone: row.contactPhone, email: row.contactEmail, revealedAt: new Date() };
};

export const bdServices = { create, update, changeStage, list, getOne, summary, revealContact };
