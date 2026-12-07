// BO-2 (CD-133): message-only campaigns. A campaign never changes a wallet,
// a price or the ledger. Lifecycle: draft -> review (audience snapshot saved)
// -> approved -> scheduled/live -> ended, with paused and cancelled.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { maskEmail } from '../../utils/safeLog';
import { Access, accessHelpers } from '../access/access.service';
import { approvalServices } from '../approvals/approval.service';
import { registerApprovalExecutor } from '../approvals/approval.registry';
import { audit } from '../audit/audit.service';
import { maskedPhone } from '../person360/person360.masking';
import {
  activationBlockReason,
  allStepsSigned,
  CAMPAIGN_CHANNELS,
  CAMPAIGN_STATUS,
  CampaignAction,
  CampaignChannel,
  CampaignLike,
  requiredSteps,
  ReviewEntry,
  reviewsOf,
  signBlockReason,
  statusesFor,
} from './campaign.rules';
import { evaluateAudience, isContactable, newCode, toCsv } from './segment.service';
import { SegmentEntity, SegmentRule } from './segment.rules';

type Actor = { userId: string; role: string; ip?: string | null };
const CHUNK = 1000;

const auditOf = (actor: Actor, access: Access) => ({
  actorId: actor.userId,
  actorRole: actor.role,
  actorProfiles: access.profiles,
  ip: actor.ip,
});

/** A zone-restricted staff member sees only campaigns bound to one of their zones. */
const zoneWhere = (access: Access) => (access.zoneIds === null ? {} : { zoneId: { in: access.zoneIds } });

const findOrThrow = async (id: string, access: Access) => {
  const campaign = await prisma.growthCampaign.findUnique({ where: { id } });
  if (!campaign) throw new AppError(httpStatus.NOT_FOUND, 'Campaign not found');
  accessHelpers.assertZoneAccess(access, campaign.zoneId);
  return campaign;
};

const segmentOrThrow = async (segmentId: string, access: Access) => {
  const segment = await prisma.growthSegment.findUnique({ where: { id: segmentId } });
  if (!segment || segment.status !== 'active') throw new AppError(httpStatus.BAD_REQUEST, 'Segment not found or archived');
  accessHelpers.assertZoneAccess(access, segment.zoneId);
  return segment;
};

const assertDates = (startAt?: Date | null, endAt?: Date | null) => {
  if (startAt && endAt && endAt.getTime() <= startAt.getTime()) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The end must be after the start');
  }
};

export type CampaignInput = {
  name: string;
  type: string;
  channels: CampaignChannel[];
  title: string;
  body: string;
  segmentId: string;
  startAt?: string | null;
  endAt?: string | null;
};

const toDate = (v?: string | null) => (v ? new Date(v) : null);

const create = async (input: CampaignInput, actor: Actor, access: Access) => {
  const segment = await segmentOrThrow(input.segmentId, access);
  const startAt = toDate(input.startAt);
  const endAt = toDate(input.endAt);
  assertDates(startAt, endAt);
  const campaign = await prisma.growthCampaign.create({
    data: {
      code: newCode('CMP'),
      name: input.name,
      type: input.type,
      channels: [...new Set(input.channels)],
      title: input.title,
      body: input.body,
      segmentId: segment.id,
      zoneId: segment.zoneId,
      startAt,
      endAt,
      preparedById: actor.userId,
      reviews: [],
    },
  });
  await audit.record({
    ...auditOf(actor, access),
    action: 'growth.campaign.created',
    entityType: 'growth_campaign',
    entityId: campaign.id,
    after: { code: campaign.code, type: campaign.type, channels: campaign.channels, segmentId: segment.id },
  });
  return campaign;
};

const update = async (id: string, input: Partial<CampaignInput>, actor: Actor, access: Access) => {
  const campaign = await findOrThrow(id, access);
  if (campaign.status !== CAMPAIGN_STATUS.DRAFT) {
    throw new AppError(httpStatus.CONFLICT, 'Only a draft can be edited; a campaign in review must be returned to draft first');
  }
  const segment = input.segmentId ? await segmentOrThrow(input.segmentId, access) : null;
  const startAt = input.startAt !== undefined ? toDate(input.startAt) : campaign.startAt;
  const endAt = input.endAt !== undefined ? toDate(input.endAt) : campaign.endAt;
  assertDates(startAt, endAt);
  const changed = await prisma.growthCampaign.updateMany({
    where: { id, status: CAMPAIGN_STATUS.DRAFT },
    data: {
      name: input.name ?? campaign.name,
      type: input.type ?? campaign.type,
      channels: input.channels ? [...new Set(input.channels)] : campaign.channels,
      title: input.title ?? campaign.title,
      body: input.body ?? campaign.body,
      segmentId: segment?.id ?? campaign.segmentId,
      zoneId: segment ? segment.zoneId : campaign.zoneId,
      startAt,
      endAt,
    },
  });
  if (changed.count !== 1) throw new AppError(httpStatus.CONFLICT, 'The campaign is no longer a draft');
  await audit.record({
    ...auditOf(actor, access),
    action: 'growth.campaign.updated',
    entityType: 'growth_campaign',
    entityId: id,
    before: { name: campaign.name, channels: campaign.channels, segmentId: campaign.segmentId },
    after: { name: input.name ?? campaign.name, channels: input.channels ?? campaign.channels, segmentId: segment?.id ?? campaign.segmentId },
  });
  return get(id, actor, access);
};

/**
 * Draft -> review. Saves the audience snapshot from the segment's current rule
 * version; reviewers and the send use this snapshot, never a later membership.
 */
const submit = async (id: string, actor: Actor, access: Access) => {
  const campaign = await findOrThrow(id, access);
  if (campaign.status !== CAMPAIGN_STATUS.DRAFT) throw new AppError(httpStatus.CONFLICT, 'Only a draft can be submitted');
  const segment = await segmentOrThrow(campaign.segmentId, access);
  const now = new Date();
  const audience = await evaluateAudience(segment.entityType as SegmentEntity, segment.rule as unknown as SegmentRule, segment.zoneId, now);
  if (audience.members.length === 0) throw new AppError(httpStatus.BAD_REQUEST, 'The segment has no members; nothing to send');
  // Claim the draft first so two submits cannot both write a snapshot.
  const claimed = await prisma.growthCampaign.updateMany({
    where: { id, status: CAMPAIGN_STATUS.DRAFT },
    data: { status: CAMPAIGN_STATUS.REVIEW, submittedAt: now, reviews: [], approvalRequestId: null, approvedById: null, approvedAt: null },
  });
  if (claimed.count !== 1) throw new AppError(httpStatus.CONFLICT, 'Only a draft can be submitted');
  const rows = audience.members.map(m => ({
    campaignId: id,
    userId: m.userId,
    zoneId: m.zoneId,
    contactable: isContactable(m, audience.optIns),
  }));
  try {
    await prisma.growthCampaignAudience.deleteMany({ where: { campaignId: id } });
    for (let i = 0; i < rows.length; i += CHUNK) {
      await prisma.growthCampaignAudience.createMany({ data: rows.slice(i, i + CHUNK) });
    }
  } catch (error) {
    // A half-written snapshot must not be reviewed: back to draft.
    await prisma.growthCampaign.updateMany({
      where: { id, status: CAMPAIGN_STATUS.REVIEW, submittedAt: now },
      data: { status: CAMPAIGN_STATUS.DRAFT },
    });
    throw error;
  }
  const eligibleCount = rows.filter(r => r.contactable).length;
  await prisma.growthCampaign.update({
    where: { id },
    data: {
      segmentVersion: segment.ruleVersion,
      zoneId: segment.zoneId,
      audienceSnapshotAt: now,
      audienceCount: rows.length,
      eligibleCount,
    },
  });
  await audit.record({
    ...auditOf(actor, access),
    action: 'growth.campaign.submitted',
    entityType: 'growth_campaign',
    entityId: id,
    after: { segmentId: segment.id, segmentVersion: segment.ruleVersion, audienceCount: rows.length, eligibleCount },
  });
  return get(id, actor, access);
};

/** One review step: approve signs it, reject sends the campaign back to draft. */
const review = async (
  id: string,
  input: { step: string; decision: 'approve' | 'reject'; note?: string | null },
  actor: Actor,
  access: Access,
) => {
  const campaign = await findOrThrow(id, access);
  const blocked = signBlockReason(campaign as CampaignLike, input.step, { userId: actor.userId, permissions: access.permissions });
  if (blocked) throw new AppError(httpStatus.FORBIDDEN, blocked);
  if (input.decision === 'reject' && !input.note?.trim()) {
    throw new AppError(httpStatus.BAD_REQUEST, 'A note is required to send a campaign back');
  }
  const me = await prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } });
  const entry: ReviewEntry = {
    step: input.step as ReviewEntry['step'],
    decision: input.decision,
    byId: actor.userId,
    byName: me?.name ?? null,
    note: input.note?.trim() || null,
    at: new Date().toISOString(),
  };
  // Guard on updatedAt: a concurrent sign-off must not be lost or doubled.
  const changed = await prisma.growthCampaign.updateMany({
    where: { id, status: CAMPAIGN_STATUS.REVIEW, updatedAt: campaign.updatedAt },
    data: {
      reviews: [...(campaign.reviews as never[]), entry as never],
      ...(input.decision === 'reject' ? { status: CAMPAIGN_STATUS.DRAFT } : {}),
    },
  });
  if (changed.count !== 1) throw new AppError(httpStatus.CONFLICT, 'The campaign changed; reload and try again');
  await audit.record({
    ...auditOf(actor, access),
    action: input.decision === 'approve' ? 'growth.campaign.step_signed' : 'growth.campaign.step_rejected',
    entityType: 'growth_campaign',
    entityId: id,
    after: { step: input.step, decision: input.decision },
    reason: entry.note,
  });
  return get(id, actor, access);
};

/** After every required step is signed, Growth asks the Founder or a deputy to activate (approvals module). */
const requestActivation = async (id: string, reason: string, actor: Actor, access: Access) => {
  const campaign = await findOrThrow(id, access);
  if (campaign.status !== CAMPAIGN_STATUS.REVIEW) throw new AppError(httpStatus.CONFLICT, 'The campaign is not in review');
  if (!allStepsSigned(campaign)) throw new AppError(httpStatus.CONFLICT, 'Every required review step must be signed first');
  let previous: string | null = null;
  if (campaign.approvalRequestId) {
    const old = await prisma.approvalRequest.findUnique({ where: { id: campaign.approvalRequestId } });
    if (old && old.status !== 'REJECTED' && old.status !== 'CANCELLED') {
      throw new AppError(httpStatus.CONFLICT, 'Activation was already requested');
    }
    previous = campaign.approvalRequestId;
  }
  const { request } = await approvalServices.createRequest(
    {
      type: 'growth.campaign',
      payload: {
        campaignId: id,
        code: campaign.code,
        name: campaign.name,
        channels: campaign.channels,
        audienceCount: campaign.audienceCount,
        eligibleCount: campaign.eligibleCount,
        messageOnly: true,
      },
      entityType: 'growth_campaign',
      entityId: id,
      reason,
      idempotencyKey: `campaign:${id}:${campaign.submittedAt?.getTime() ?? 0}:${previous ?? 'first'}`,
    },
    actor,
    access,
  );
  await prisma.growthCampaign.updateMany({
    where: { id, status: CAMPAIGN_STATUS.REVIEW, updatedAt: campaign.updatedAt },
    data: { approvalRequestId: request.id },
  });
  return get(id, actor, access);
};

/** Back to draft from review (Growth), for example after the Founder rejected the activation. */
const withdraw = async (id: string, actor: Actor, access: Access) => {
  const campaign = await findOrThrow(id, access);
  if (campaign.status !== CAMPAIGN_STATUS.REVIEW) throw new AppError(httpStatus.CONFLICT, 'The campaign is not in review');
  if (campaign.approvalRequestId) {
    const old = await prisma.approvalRequest.findUnique({ where: { id: campaign.approvalRequestId } });
    if (old?.status === 'PENDING') {
      throw new AppError(httpStatus.CONFLICT, 'Cancel the pending activation request in Approvals first');
    }
    // An approved request whose activation failed (campaign still in review) can be withdrawn too.
  }
  const changed = await prisma.growthCampaign.updateMany({
    where: { id, status: CAMPAIGN_STATUS.REVIEW, updatedAt: campaign.updatedAt },
    data: { status: CAMPAIGN_STATUS.DRAFT },
  });
  if (changed.count !== 1) throw new AppError(httpStatus.CONFLICT, 'The campaign changed; reload and try again');
  await audit.record({
    ...auditOf(actor, access),
    action: 'growth.campaign.withdrawn',
    entityType: 'growth_campaign',
    entityId: id,
    before: { status: CAMPAIGN_STATUS.REVIEW },
    after: { status: CAMPAIGN_STATUS.DRAFT },
  });
  return get(id, actor, access);
};

/** pause | resume | end | cancel. Pause stops new sends; resume needs no new approval. */
const act = async (id: string, action: CampaignAction, reason: string | null, actor: Actor, access: Access) => {
  const campaign = await findOrThrow(id, access);
  const from = statusesFor(action);
  if (!from.includes(campaign.status as never)) {
    throw new AppError(httpStatus.CONFLICT, `A ${campaign.status} campaign cannot be changed this way`);
  }
  const now = new Date();
  const data =
    action === 'pause'
      ? { status: CAMPAIGN_STATUS.PAUSED, pausedAt: now, pausedFromStatus: campaign.status }
      : action === 'resume'
        ? // Back to approved: the sweep moves it to scheduled or live by its dates.
          { status: CAMPAIGN_STATUS.APPROVED, pausedAt: null, pausedFromStatus: null }
        : action === 'end'
          ? { status: CAMPAIGN_STATUS.ENDED, endedAt: now, endReason: reason ?? 'ended_by_staff' }
          : { status: CAMPAIGN_STATUS.CANCELLED, cancelledAt: now, endReason: reason ?? 'cancelled_by_staff' };
  const changed = await prisma.growthCampaign.updateMany({ where: { id, status: campaign.status }, data });
  if (changed.count !== 1) throw new AppError(httpStatus.CONFLICT, 'The campaign changed; reload and try again');
  await audit.record({
    ...auditOf(actor, access),
    action: `growth.campaign.${action}`,
    entityType: 'growth_campaign',
    entityId: id,
    before: { status: campaign.status },
    after: { status: data.status },
    reason,
  });
  return get(id, actor, access);
};

const deliveryCounts = async (campaignIds: string[]) => {
  if (!campaignIds.length) return new Map<string, Record<string, number>>();
  const groups = await prisma.growthCampaignDelivery.groupBy({
    by: ['campaignId', 'status'],
    where: { campaignId: { in: campaignIds } },
    _count: { _all: true },
  });
  const out = new Map<string, Record<string, number>>();
  for (const g of groups) {
    const cur = out.get(g.campaignId) ?? {};
    cur[g.status] = g._count._all;
    out.set(g.campaignId, cur);
  }
  return out;
};

const list = async (access: Access, q: { status?: string; page?: number; limit?: number }) => {
  const page = Math.max(1, q.page ?? 1);
  const limit = Math.min(100, Math.max(1, q.limit ?? 20));
  const where = { ...zoneWhere(access), ...(q.status ? { status: q.status } : {}) };
  const [rows, total, byStatus] = await Promise.all([
    prisma.growthCampaign.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
    prisma.growthCampaign.count({ where }),
    prisma.growthCampaign.groupBy({ by: ['status'], where: zoneWhere(access), _count: { _all: true } }),
  ]);
  const [segments, people, counts, totals] = await Promise.all([
    prisma.growthSegment.findMany({ where: { id: { in: [...new Set(rows.map(r => r.segmentId))] } }, select: { id: true, name: true, code: true } }),
    prisma.user.findMany({ where: { id: { in: [...new Set(rows.map(r => r.preparedById))] } }, select: { id: true, name: true } }),
    deliveryCounts(rows.map(r => r.id)),
    access.zoneIds === null
      ? prisma.growthCampaignDelivery.groupBy({ by: ['status'], _count: { _all: true } })
      : Promise.resolve([]),
  ]);
  const segmentOf = new Map(segments.map(s => [s.id, s]));
  const nameOf = new Map(people.map(p => [p.id, p.name]));
  return {
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
    data: {
      summary: {
        byStatus: Object.fromEntries(byStatus.map(s => [s.status, s._count._all])),
        // null for zone-restricted staff: delivery totals are not split by zone.
        deliveries: access.zoneIds === null ? Object.fromEntries(totals.map(t => [t.status, t._count._all])) : null,
      },
      campaigns: rows.map(r => ({
        ...r,
        segmentName: segmentOf.get(r.segmentId)?.name ?? null,
        segmentCode: segmentOf.get(r.segmentId)?.code ?? null,
        preparedByName: nameOf.get(r.preparedById) ?? null,
        deliveries: counts.get(r.id) ?? {},
      })),
    },
  };
};

const get = async (id: string, actor: Actor, access: Access) => {
  const campaign = await findOrThrow(id, access);
  const [segment, preparer, approval, byChannel, pendingAudience] = await Promise.all([
    prisma.growthSegment.findUnique({ where: { id: campaign.segmentId }, select: { id: true, name: true, code: true, entityType: true, ruleVersion: true } }),
    prisma.user.findUnique({ where: { id: campaign.preparedById }, select: { name: true } }),
    campaign.approvalRequestId
      ? prisma.approvalRequest.findUnique({
          where: { id: campaign.approvalRequestId },
          select: { id: true, status: true, makerId: true, checkerId: true, createdAt: true },
        })
      : null,
    prisma.growthCampaignDelivery.groupBy({ by: ['channel', 'status'], where: { campaignId: id }, _count: { _all: true } }),
    prisma.growthCampaignAudience.count({ where: { campaignId: id, OR: [{ processedAt: null }, { processedAt: { isSet: false } }] } }),
  ]);
  const reviews = reviewsOf(campaign);
  const me = { userId: actor.userId, permissions: access.permissions };
  return {
    ...campaign,
    segment,
    preparedByName: preparer?.name ?? null,
    approval,
    steps: requiredSteps(campaign as CampaignLike).map(s => {
      const signed = reviews.find(r => r.step === s.key && r.decision === 'approve') ?? null;
      const blocked = signBlockReason(campaign as CampaignLike, s.key, me);
      return { key: s.key, label: s.label, signed, canSign: !blocked, blockedReason: signed ? null : blocked };
    }),
    allStepsSigned: allStepsSigned(campaign),
    deliveries: byChannel.map(g => ({ channel: g.channel, status: g.status, count: g._count._all })),
    audiencePending: pendingAudience,
    channelOptions: CAMPAIGN_CHANNELS,
  };
};

const audienceRows = async (campaignId: string, skip?: number, take?: number) => {
  const rows = await prisma.growthCampaignAudience.findMany({ where: { campaignId }, orderBy: { id: 'asc' }, skip, take });
  const [users, zones] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: rows.map(r => r.userId) } }, select: { id: true, name: true, phoneNumber: true, email: true } }),
    prisma.zone.findMany({ where: { isDeleted: false }, select: { id: true, name: true } }),
  ]);
  const byId = new Map(users.map(u => [u.id, u]));
  const zoneName = new Map(zones.map(z => [z.id, z.name]));
  return rows.map(r => ({
    userId: r.userId,
    name: byId.get(r.userId)?.name ?? null,
    phone: maskedPhone(byId.get(r.userId)?.phoneNumber),
    email: maskEmail(byId.get(r.userId)?.email ?? null) as string | null,
    zoneName: r.zoneId ? (zoneName.get(r.zoneId) ?? null) : null,
    marketingOptIn: r.contactable,
    processedAt: r.processedAt,
  }));
};

const audience = async (id: string, access: Access, q: { page?: number; limit?: number }) => {
  await findOrThrow(id, access);
  const page = Math.max(1, q.page ?? 1);
  const limit = Math.min(100, Math.max(1, q.limit ?? 20));
  const [data, total] = await Promise.all([
    audienceRows(id, (page - 1) * limit, limit),
    prisma.growthCampaignAudience.count({ where: { campaignId: id } }),
  ]);
  return { meta: { page, limit, total, totalPage: Math.ceil(total / limit) }, data };
};

/** Audience snapshot export: masked contact details, audited. */
const exportAudience = async (id: string, actor: Actor, access: Access) => {
  const campaign = await findOrThrow(id, access);
  const rows = await audienceRows(id);
  const csv = toCsv(
    ['User ID', 'Name', 'Phone (masked)', 'Zone', 'Marketing opt-in at snapshot'],
    rows.map(r => [r.userId, r.name ?? '', r.phone ?? '', r.zoneName ?? '', r.marketingOptIn ? 'yes' : 'no']),
  );
  await audit.record({
    ...auditOf(actor, access),
    action: 'growth.campaign.audience_exported',
    entityType: 'growth_campaign',
    entityId: id,
    after: { code: campaign.code, rows: rows.length },
  });
  return { filename: `campaign-${campaign.code}-audience.csv`, csv };
};

export const campaignServices = {
  create,
  update,
  submit,
  review,
  requestActivation,
  withdraw,
  act,
  list,
  get,
  audience,
  exportAudience,
};

// Founder/deputy approval of the activation. Idempotent on the request id: a
// re-run after the campaign already left review with this request is a no-op.
registerApprovalExecutor('growth.campaign', async ({ request, actor }) => {
  const campaignId = (request.payload as { campaignId?: unknown } | null)?.campaignId;
  if (typeof campaignId !== 'string') {
    throw new AppError(httpStatus.BAD_REQUEST, 'This request does not name a campaign');
  }
  const campaign = await prisma.growthCampaign.findUnique({ where: { id: campaignId } });
  if (!campaign) throw new AppError(httpStatus.NOT_FOUND, 'Campaign not found');
  if (campaign.approvalRequestId === request.id && campaign.approvedAt) {
    return { campaignId, status: campaign.status, alreadyApplied: true };
  }
  // The approver on record is the checker of the request (a retry may be run by someone else).
  const approverId = request.checkerId ?? actor.userId;
  const blocked = activationBlockReason(campaign as CampaignLike, request.id, approverId);
  if (blocked) throw new AppError(httpStatus.CONFLICT, blocked);
  const now = new Date();
  const changed = await prisma.growthCampaign.updateMany({
    where: { id: campaignId, status: CAMPAIGN_STATUS.REVIEW, approvalRequestId: request.id },
    data: { status: CAMPAIGN_STATUS.APPROVED, approvedById: approverId, approvedAt: now },
  });
  if (changed.count !== 1) throw new AppError(httpStatus.CONFLICT, 'The campaign is not in review');
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    action: 'growth.campaign.approved',
    entityType: 'growth_campaign',
    entityId: campaignId,
    before: { status: CAMPAIGN_STATUS.REVIEW },
    after: { status: CAMPAIGN_STATUS.APPROVED, approvalRequestId: request.id },
  });
  return { campaignId, status: CAMPAIGN_STATUS.APPROVED };
});
