// BO-2 (CD-133): campaign sweep and sending. Runs from the scheduler. A message
// goes out only when `sendBlockReason` returns null (campaign.rules.ts): live,
// every review step signed, Founder approval on record. Pause stops new sends:
// the status is re-read before every person. Each (campaign, user, channel) is
// claimed by its unique delivery row before the send, so a re-run or a second
// worker never sends twice (at most once; a crash mid-send is not retried).
import config from '../../config';
import prisma from '../../shared/prisma';
import { sendEmail } from '../../utils/mailSender';
import { sendPushToUser } from '../../utils/push';
import { describeError } from '../../utils/safeLog';
import { unset, unsetOr } from '../../utils/unset';
import { getSetting } from '../settings/settings.service';
import {
  ApprovalLike,
  CAMPAIGN_STATUS,
  CampaignChannel,
  CampaignLike,
  CONSENT_CHANNEL_OF,
  DELIVERY_STATUS,
  sendBlockReason,
} from './campaign.rules';
import { marketingOptIns } from './segment.facts';

const DAY_MS = 86_400_000;
const BATCH = 200;
const LOCK_MS = 5 * 60_000;
const COUNTED = [DELIVERY_STATUS.SENT, DELIVERY_STATUS.RECORDED_NOT_SENT, DELIVERY_STATUS.PENDING];

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Is the provider of a channel configured? No SMS provider helper exists yet. */
export const channelConfigured = (channel: CampaignChannel): boolean => {
  if (channel === 'push') return !!config.firebase_service_account_json;
  if (channel === 'email') return !!config.nodemailer_host_email && !!config.nodemailer_host_pass;
  return false;
};

type Target = { id: string; email: string | null; status: string; isDeleted: boolean } | null;
type Message = { id: string; title: string; body: string };

/**
 * Outcome of one channel for one person (no claim, no database). Order:
 * account gone or blocked -> skipped; no marketing opt-in on the channel ->
 * suppressed; over the weekly limit -> suppressed; provider not configured ->
 * recorded, not sent; otherwise send.
 */
export const decideDelivery = (input: {
  user: Target;
  channel: CampaignChannel;
  optedInChannels: Set<string>;
  overFrequencyLimit: boolean;
  configured: boolean;
}): { status: string; detail: string | null; send: boolean } => {
  const { user, channel } = input;
  if (!user || user.isDeleted || user.status !== 'active') {
    return { status: DELIVERY_STATUS.SKIPPED, detail: 'account not active', send: false };
  }
  if (!input.optedInChannels.has(CONSENT_CHANNEL_OF[channel])) {
    return { status: DELIVERY_STATUS.SUPPRESSED_OPT_OUT, detail: 'no marketing opt-in on this channel', send: false };
  }
  if (input.overFrequencyLimit) {
    return { status: DELIVERY_STATUS.SUPPRESSED_FREQUENCY, detail: 'weekly campaign limit reached', send: false };
  }
  if (channel === 'email' && !user.email) {
    return { status: DELIVERY_STATUS.SKIPPED, detail: 'no email address', send: false };
  }
  if (!input.configured) {
    return { status: DELIVERY_STATUS.RECORDED_NOT_SENT, detail: `${channel} provider not configured`, send: false };
  }
  return { status: DELIVERY_STATUS.SENT, detail: null, send: true };
};

const sendOne = async (channel: CampaignChannel, user: NonNullable<Target>, message: Message) => {
  if (channel === 'push') {
    // Fire and forget: "sent" means handed to FCM, not confirmed on a device.
    sendPushToUser(user.id, {
      channel: 'system',
      type: 'campaign',
      title: message.title,
      body: message.body,
      data: { campaignId: message.id },
    });
    return;
  }
  if (channel === 'email') {
    await sendEmail(user.email as string, message.title, `<p>${escapeHtml(message.body).replace(/\n/g, '<br/>')}</p>`);
  }
};

const loadApproval = async (campaign: { approvalRequestId: string | null }): Promise<ApprovalLike | null> =>
  campaign.approvalRequestId
    ? prisma.approvalRequest.findUnique({
        where: { id: campaign.approvalRequestId },
        select: { id: true, type: true, status: true, entityId: true, makerId: true, checkerId: true },
      })
    : null;

/** Sends one batch of a live campaign. Returns how many people were processed. */
export const sendCampaignBatch = async (campaignId: string, now = new Date()) => {
  const lock = await prisma.growthCampaign.updateMany({
    where: { id: campaignId, status: CAMPAIGN_STATUS.LIVE, AND: [unsetOr('sendLockUntil', { sendLockUntil: { lt: now } })] },
    data: { sendLockUntil: new Date(now.getTime() + LOCK_MS) },
  });
  if (lock.count !== 1) return { processed: 0, blocked: 'locked_or_not_live' };

  let processed = 0;
  let blocked: string | null = null;
  try {
    const limit = await getSetting('growth.campaigns.maxCampaignsPerUserPerWeek');
    const audience = await prisma.growthCampaignAudience.findMany({
      where: { campaignId, AND: [unset('processedAt')] },
      orderBy: { id: 'asc' },
      take: BATCH,
    });
    const ids = audience.map(a => a.userId);
    const [users, optIns] = await Promise.all([
      prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, email: true, status: true, isDeleted: true } }),
      // Consent is read now, not from the snapshot: an opt-out after approval is honoured.
      marketingOptIns(ids),
    ]);
    const userOf = new Map(users.map(u => [u.id, u]));

    for (const member of audience) {
      // Re-read before every person: a pause, cancel or end stops new sends at once.
      const campaign = await prisma.growthCampaign.findUnique({ where: { id: campaignId } });
      if (!campaign) break;
      blocked = sendBlockReason(campaign as CampaignLike, await loadApproval(campaign), new Date());
      if (blocked) break;

      const recent = await prisma.growthCampaignDelivery.findMany({
        where: {
          userId: member.userId,
          campaignId: { not: campaignId },
          status: { in: COUNTED },
          createdAt: { gte: new Date(Date.now() - 7 * DAY_MS) },
        },
        distinct: ['campaignId'],
        select: { campaignId: true },
      });
      const user = userOf.get(member.userId) ?? null;
      for (const channel of campaign.channels as CampaignChannel[]) {
        const decision = decideDelivery({
          user,
          channel,
          optedInChannels: optIns.get(member.userId) ?? new Set<string>(),
          overFrequencyLimit: recent.length >= limit,
          configured: channelConfigured(channel),
        });
        let row: { id: string };
        try {
          // The unique (campaign, user, channel) row is the claim.
          row = await prisma.growthCampaignDelivery.create({
            data: {
              campaignId,
              userId: member.userId,
              channel,
              status: decision.send ? DELIVERY_STATUS.PENDING : decision.status,
              detail: decision.detail,
            },
            select: { id: true },
          });
        } catch (error) {
          if ((error as { code?: string })?.code === 'P2002') continue;
          throw error;
        }
        if (!decision.send || !user) continue;
        try {
          await sendOne(channel, user, { id: campaignId, title: campaign.title, body: campaign.body });
          await prisma.growthCampaignDelivery.update({ where: { id: row.id }, data: { status: DELIVERY_STATUS.SENT } });
        } catch (error) {
          await prisma.growthCampaignDelivery.update({
            where: { id: row.id },
            data: { status: DELIVERY_STATUS.FAILED, detail: describeError(error).name ?? 'send failed' },
          });
        }
      }
      await prisma.growthCampaignAudience.update({ where: { id: member.id }, data: { processedAt: new Date() } });
      processed += 1;
    }

    if (!blocked) {
      const left = await prisma.growthCampaignAudience.count({ where: { campaignId, AND: [unset('processedAt')] } });
      if (left === 0) {
        await prisma.growthCampaign.updateMany({
          where: { id: campaignId, status: CAMPAIGN_STATUS.LIVE },
          data: { status: CAMPAIGN_STATUS.ENDED, endedAt: new Date(), endReason: 'completed' },
        });
      }
    }
  } finally {
    await prisma.growthCampaign.updateMany({ where: { id: campaignId }, data: { sendLockUntil: null } });
  }
  return { processed, blocked };
};

/**
 * Moves campaigns by their dates and sends for the live ones. Every step is a
 * conditional update, so it is safe on every worker.
 */
export const runCampaignSweep = async (now = new Date()) => {
  const noStart = unsetOr('startAt', { startAt: { lte: now } });
  // approved -> scheduled (start in the future) or live (start reached or not set).
  await prisma.growthCampaign.updateMany({
    where: { status: CAMPAIGN_STATUS.APPROVED, startAt: { gt: now } },
    data: { status: CAMPAIGN_STATUS.SCHEDULED },
  });
  await prisma.growthCampaign.updateMany({
    where: { status: { in: [CAMPAIGN_STATUS.APPROVED, CAMPAIGN_STATUS.SCHEDULED] }, AND: [noStart] },
    data: { status: CAMPAIGN_STATUS.LIVE, liveAt: now },
  });
  await prisma.growthCampaign.updateMany({
    where: {
      status: { in: [CAMPAIGN_STATUS.APPROVED, CAMPAIGN_STATUS.SCHEDULED, CAMPAIGN_STATUS.LIVE, CAMPAIGN_STATUS.PAUSED] },
      endAt: { lte: now },
    },
    data: { status: CAMPAIGN_STATUS.ENDED, endedAt: now, endReason: 'expired' },
  });
  const live = await prisma.growthCampaign.findMany({ where: { status: CAMPAIGN_STATUS.LIVE }, select: { id: true } });
  let processed = 0;
  for (const c of live) {
    try {
      processed += (await sendCampaignBatch(c.id, now)).processed;
    } catch (error) {
      console.error('Campaign send failed:', describeError(error));
    }
  }
  return { live: live.length, processed };
};
