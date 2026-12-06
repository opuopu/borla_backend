// P1-MON-5: scheduled daily payouts (CD-39; payments-and-wallet.md, Wallet
// and Ledger section 5).
//
// - Once a day at payout.scheduledTime (Ghana time = UTC), one run per day
//   (`scheduled_runs` id "payout:<YYYY-MM-DD>", unique _id, so two pods never
//   both run it).
// - Per rider: undisputed commission is recovered first (CD-54), then the
//   withdrawable earnings are paid out in ONE aggregated payout (never per
//   job), capped at payout.maximumPerDay minus what was already withdrawn
//   today, only if at least payout.minimumAmount.
// - Each payout goes through the same guarded withdrawal path as a rider's
//   own request (ledger hold before the Hubtel call, reversal on a confirmed
//   failure) with a stable reference per rider and day, so a retry or a
//   re-run can never pay a rider twice for the same day.
// - Held (disputed) earnings, reserved commission and unsettled payments are
//   separate accounts and are never paid out. A suspended rider is still paid
//   verified, undisputed earnings (CD-59).
// - Off until the owner configures Hubtel (payout.scheduledEnabled, CD-70).
import { unset } from '../../utils/unset';
import config from '../../config';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { ACCOUNT } from '../ledger/ledger.constants';
import { balanceOf, ledgerTransaction, riderAccount } from '../ledger/ledger.service';
import { moneyPostings } from '../ledger/ledger.postings';
import { settingsServices } from '../settings/settings.service';
import { walletServices } from './wallet.service';
import { PAYOUT_CHANNELS } from './wallet.constants';

export { PAYOUT_CHANNELS };

export const hubtelPayoutConfigured = () =>
  Boolean(config.HUBTEL_API_ID && config.HUBTEL_API_KEY && config.HUBTEL_PREPAID_ID);

const setting = async (key: Parameters<typeof settingsServices.resolveSetting>[0]) =>
  (await settingsServices.resolveSetting(key)).value;

const ghanaDay = (now: Date) => now.toISOString().slice(0, 10);
const RESUME_AFTER_MS = 15 * 60_000;

/** True once today's scheduled time has passed (Ghana time is UTC). */
const isDue = (now: Date, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return now.getUTCHours() * 60 + now.getUTCMinutes() >= h * 60 + m;
};

type RiderOutcome = { riderId: string; status: string; amountPesewas?: number; reason?: string };

/** Pays one rider for `day`; safe to call again (stable reference). */
const payRider = async (
  rider: { id: string; payoutChannel: string | null; phoneNumber: string | null },
  day: string,
  limits: { minimum: number; maximumPerDay: number },
): Promise<RiderOutcome> => {
  if (!rider.payoutChannel) return { riderId: rider.id, status: 'skipped', reason: 'NO_PAYOUT_CHANNEL' };
  if (!rider.phoneNumber) return { riderId: rider.id, status: 'skipped', reason: 'NO_PHONE' };
  // Commission first (CD-54), then what is left is paid.
  await ledgerTransaction(tx => moneyPostings.recoverRiderDebt(tx, rider.id));
  const withdrawable = await balanceOf(riderAccount(ACCOUNT.withdrawable, rider.id));
  const dayStart = new Date(`${day}T00:00:00.000Z`);
  const today = await prisma.transaction.findMany({
    where: { userId: rider.id, type: 'WITHDRAWAL', status: { in: ['pending', 'success'] }, createdAt: { gte: dayStart } },
    select: { amountPesewas: true },
  });
  const used = today.reduce((s, t) => s + (t.amountPesewas ?? 0), 0);
  const amount = Math.min(withdrawable, limits.maximumPerDay - used);
  if (amount < limits.minimum) {
    return { riderId: rider.id, status: 'skipped', reason: 'BELOW_MINIMUM', amountPesewas: Math.max(amount, 0) };
  }
  const ghs = `${Math.floor(amount / 100)}.${String(amount % 100).padStart(2, '0')}`;
  const r = await walletServices.requestRiderWithdrawal(rider.id, ghs, rider.payoutChannel, `scheduled-payout:${day}`);
  // A same-day re-run returns the existing payout with its real status
  // (pending, success or failed); failed ones are listed for Finance.
  return { riderId: rider.id, status: r.status, amountPesewas: amount };
};

/**
 * Runs today's scheduled payout once (no-op before the scheduled time, when
 * disabled, or when Hubtel is not configured).
 */
export const runScheduledPayouts = async (now: Date = new Date()) => {
  if ((await setting('payout.scheduledEnabled')) !== true) return { ran: false, reason: 'disabled' };
  if (!hubtelPayoutConfigured()) return { ran: false, reason: 'hubtel_not_configured' };
  if (!isDue(now, String(await setting('payout.scheduledTime')))) return { ran: false, reason: 'not_due' };
  const day = ghanaDay(now);
  const runId = `payout:${day}`;
  try {
    await prisma.scheduledRun.create({ data: { id: runId, kind: 'scheduled_payout', startedAt: now } });
  } catch (error) {
    if ((error as { code?: string })?.code !== 'P2002') throw error;
    // Resume a run that died before finishing (no heartbeat for 15 min).
    // Claimed by a conditional update so only one pod resumes it; riders
    // already paid return their existing payout (stable reference).
    const existing = await prisma.scheduledRun.findUnique({ where: { id: runId } });
    if (!existing || existing.finishedAt) return { ran: false, reason: 'already_ran' };
    if (now.getTime() - existing.startedAt.getTime() < RESUME_AFTER_MS) return { ran: false, reason: 'running' };
    const claimed = await prisma.scheduledRun.updateMany({
      where: { id: runId, AND: [unset('finishedAt')], startedAt: existing.startedAt },
      data: { startedAt: now },
    });
    if (claimed.count !== 1) return { ran: false, reason: 'running' };
  }
  const limits = {
    minimum: Number(await setting('payout.minimumAmount')),
    maximumPerDay: Number(await setting('payout.maximumPerDay')),
  };
  const accounts = await prisma.ledgerAccount.findMany({
    where: { code: ACCOUNT.withdrawable.code, ownerType: 'rider', balancePesewas: { gte: limits.minimum } },
    select: { ownerId: true },
    take: 5000,
  });
  const riders = await prisma.user.findMany({
    where: { id: { in: accounts.map(a => a.ownerId) }, role: 'rider', isDeleted: false },
    select: { id: true, payoutChannel: true, phoneNumber: true },
  });
  const outcomes: RiderOutcome[] = [];
  for (const rider of riders) {
    try {
      // Heartbeat so a live long run is not resumed by another pod.
      await prisma.scheduledRun.update({ where: { id: runId }, data: { startedAt: new Date() } });
      outcomes.push(await payRider(rider, day, limits));
    } catch (error) {
      outcomes.push({ riderId: rider.id, status: 'error', reason: (error as Error)?.message?.slice(0, 200) });
      console.error('Scheduled payout failed for a rider:', describeError(error));
    }
  }
  const summary = {
    riders: outcomes.length,
    sent: outcomes.filter(o => o.status === 'pending' || o.status === 'success').length,
    skipped: outcomes.filter(o => o.status === 'skipped').length,
    failed: outcomes.filter(o => o.status === 'failed').length,
    errors: outcomes.filter(o => o.status === 'error').length,
    totalPesewas: outcomes
      .filter(o => o.status === 'pending' || o.status === 'success')
      .reduce((s, o) => s + (o.amountPesewas ?? 0), 0),
  };
  await prisma.scheduledRun.update({
    where: { id: runId },
    data: { finishedAt: new Date(), result: { summary, outcomes: outcomes.slice(0, 2000) } as never },
  });
  return { ran: true, day, summary };
};

const listRuns = (limit = 30) =>
  prisma.scheduledRun.findMany({ where: { kind: 'scheduled_payout' }, orderBy: { startedAt: 'desc' }, take: limit });

const setPayoutChannel = (riderId: string, channel: (typeof PAYOUT_CHANNELS)[number]) =>
  prisma.user.update({ where: { id: riderId }, data: { payoutChannel: channel }, select: { id: true, payoutChannel: true } });

export const payoutServices = { runScheduledPayouts, listRuns, setPayoutChannel, hubtelPayoutConfigured };
