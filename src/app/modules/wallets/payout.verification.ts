// P1-MON-HUB2 (CD-117): MoMo wallet name lookup before a rider's first payout
// to a number. Source: developers.hubtel.com, Verification (read 2026-12-01):
// GET rnv `/v2/merchantaccount/merchants/{Collection}/mobilemoney/verify
// ?channel=&customerMsisdn=` -> `{ responseCode: "0000", data: { isRegistered,
// name, status, profile } }`; HTTP 404 (3000 / 2001) = not registered.
//
// Setting `payout.verification.mode`:
// - `off`: no lookup.
// - `record` (default): look up once per number + network, store the result on
//   the rider and flag a mismatch for Finance. Never blocks a payout; a number
//   that is not a wallet is still refused by Hubtel itself (3050), as before.
// - `enforce`: also refuses a number Hubtel says is not registered, and holds
//   a payout to a number whose name does not match until Finance approves it
//   (approval type `payout.name_review`, which covers one number + network).
// A lookup that fails is stored as `error` and tried again at the next payout.
// In `record` mode it never blocks; in `enforce` mode it fails closed: the
// payout waits for a name review (or for a later lookup that matches).
// A stored result is judged again against the rider's current name at every
// payout, so a rider who changes name after a match is flagged again.
// Not covered: bonus payouts are not looked up (known-issues).
import axios from 'axios';
import httpStatus from 'http-status';
import config from '../../config';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { hubtelMsisdn, hubtelUrl, pick } from '../../utils/hubtel';
import { describeError } from '../../utils/safeLog';
import type { ApprovalExecutor } from '../approvals/approval.registry';
import { audit } from '../audit/audit.service';
import { hubtelSetting } from '../payments/hubtel.balance';
import { alertPayoutException } from '../payments/hubtel.sendMoney';
import { isPayoutChannel } from './wallet.constants';

export const HUBTEL_VERIFY_TIMEOUT_MS = 15_000;

export type WalletLookup =
  | { result: 'registered'; name: string }
  | { result: 'not_registered' }
  | { result: 'error' };

export const verificationConfigured = () =>
  Boolean(config.HUBTEL_API_ID && config.HUBTEL_API_KEY && config.HUBTEL_POS_ID);

/** Never throws: any unclear answer is `error`. */
export const lookupMomoWallet = async (msisdn: string, channel: string): Promise<WalletLookup> => {
  const url = hubtelUrl(
    'rnv',
    `v2/merchantaccount/merchants/${config.HUBTEL_POS_ID}/mobilemoney/verify?channel=${encodeURIComponent(channel)}&customerMsisdn=${encodeURIComponent(msisdn)}`,
  );
  const auth = Buffer.from(`${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`).toString('base64');
  try {
    const response = await axios.get(url, { headers: { Authorization: `Basic ${auth}` }, timeout: HUBTEL_VERIFY_TIMEOUT_MS });
    if (String(pick(response?.data, 'ResponseCode') ?? '').trim() !== '0000') return { result: 'error' };
    const data = pick(response?.data, 'Data');
    const registered = pick(data, 'IsRegistered');
    if (registered === false) return { result: 'not_registered' };
    const name = pick(data, 'Name');
    if (registered !== true || typeof name !== 'string' || !name.trim()) return { result: 'error' };
    return { result: 'registered', name: name.trim().slice(0, 120) };
  } catch (error) {
    const res = (error as { response?: { status?: number; data?: unknown } })?.response;
    const code = String(pick(res?.data, 'ResponseCode') ?? '').trim();
    // 404 with Hubtel's own code = the telco does not know the number. A bare
    // 404, 424 (data not yet available) and everything else prove nothing.
    if (res?.status === 404 && (code === '3000' || code === '2001')) return { result: 'not_registered' };
    console.error('Wallet name lookup failed:', describeError(error));
    return { result: 'error' };
  }
};

const tokens = (name: string | null | undefined) =>
  String(name ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 2);

/**
 * PROVISIONAL name rule: names are lower-cased and split into words; they
 * match when two words are shared, or when every word of the shorter name is
 * in the longer one. ("Kofi Mensah" = "MENSAH KOFI A."; "Kofi" = "Kofi Mensah").
 */
export const payoutNameMatches = (riderName: string | null | undefined, walletName: string | null | undefined) => {
  const a = [...new Set(tokens(riderName))];
  const b = [...new Set(tokens(walletName))];
  if (!a.length || !b.length) return false;
  const shared = a.filter(t => b.includes(t)).length;
  return shared >= 2 || shared === Math.min(a.length, b.length);
};

export type VerificationMode = 'off' | 'record' | 'enforce';
const isMode = (v: unknown): v is VerificationMode => v === 'off' || v === 'record' || v === 'enforce';

type PayoutUser = { id: string; name: string | null; phoneNumber: string | null };

/**
 * Called before a withdrawal is held. Throws only in `enforce` mode. Returns
 * the stored status (or `skipped`).
 */
export const checkPayoutWallet = async (user: PayoutUser, channel: string) => {
  // A missing setting never switches the lookup on.
  const mode = await hubtelSetting<VerificationMode>('payout.verification.mode', isMode, 'off');
  if (mode === 'off' || !verificationConfigured()) return { status: 'skipped' as const };
  const msisdn = hubtelMsisdn(user.phoneNumber);
  if (!/^233\d{9}$/.test(msisdn)) return { status: 'skipped' as const };
  const saved = await prisma.user.findUnique({
    where: { id: user.id },
    select: {
      payoutVerifiedMsisdn: true,
      payoutVerifiedChannel: true,
      payoutVerifyStatus: true,
      payoutVerifiedName: true,
      payoutNameApprovedMsisdn: true,
      payoutNameApprovedChannel: true,
    },
  });
  let status = saved?.payoutVerifyStatus ?? null;
  const sameNumber = saved?.payoutVerifiedMsisdn === msisdn && saved?.payoutVerifiedChannel === channel;
  // The flag for Finance: an audit row (no phone number, no wallet name) and,
  // for a mismatch, an alert to the Founders.
  const flag = async (flagged: string) => {
    await audit
      .record({
        actorId: null,
        actorRole: 'system',
        action: `wallet.payout.verification_${flagged}`,
        entityType: 'user',
        entityId: user.id,
        after: { channel, mode },
      })
      .catch(error => console.error('Verification audit write failed:', describeError(error)));
    if (flagged === 'mismatch') {
      await alertPayoutException('PAYOUT_NAME_MISMATCH', `payout-name:${user.id}`, {
        title: 'Payout wallet name does not match the rider',
        message:
          mode === 'enforce'
            ? 'The mobile money wallet of a rider is registered under another name. Payouts to it wait for a "payout.name_review" approval.'
            : 'The mobile money wallet of a rider is registered under another name. The payout was not stopped; review the rider.',
        data: { riderId: user.id, channel },
      });
    }
  };
  // First payout to this number + network, or the last lookup gave no answer.
  if (!sameNumber || (status !== 'matched' && status !== 'mismatch')) {
    const looked = await lookupMomoWallet(msisdn, channel);
    status =
      looked.result === 'registered'
        ? payoutNameMatches(user.name, looked.name)
          ? 'matched'
          : 'mismatch'
        : looked.result;
    await prisma.user.update({
      where: { id: user.id },
      data: {
        payoutVerifiedMsisdn: msisdn,
        payoutVerifiedChannel: channel,
        payoutVerifiedName: looked.result === 'registered' ? looked.name : null,
        payoutVerifiedAt: new Date(),
        payoutVerifyStatus: status,
      },
    });
    if (status !== 'matched') await flag(status);
  } else if (saved?.payoutVerifiedName) {
    // Same number, already looked up: the stored wallet name is judged again
    // against the rider's CURRENT name (no new lookup). A rider renamed after
    // a match becomes a mismatch, and the other way round.
    const now = payoutNameMatches(user.name, saved.payoutVerifiedName) ? 'matched' : 'mismatch';
    if (now !== status) {
      status = now;
      await prisma.user.update({ where: { id: user.id }, data: { payoutVerifyStatus: status } });
      if (status === 'mismatch') await flag(status);
    }
  }
  if (mode === 'enforce') {
    const approved = saved?.payoutNameApprovedMsisdn === msisdn && saved?.payoutNameApprovedChannel === channel;
    if (status === 'not_registered') {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'This number is not a mobile money wallet on the chosen network. Check your number and network.',
        '',
        'PAYOUT_NUMBER_NOT_MOMO',
      );
    }
    // `error` = Hubtel gave no answer: fail closed in this mode.
    if ((status === 'mismatch' || status === 'error') && !approved) {
      throw new AppError(
        httpStatus.CONFLICT,
        status === 'error'
          ? 'The name on this mobile money wallet could not be checked. Try again later; support can also review it before the payout.'
          : 'The name on this mobile money wallet does not match your account. Support will review it before the payout.',
        '',
        'PAYOUT_NAME_REVIEW_REQUIRED',
      );
    }
  }
  return { status: status as string };
};

/**
 * Executor of an approved `payout.name_review` request (idempotent): Finance
 * accepts one payout wallet of a rider. payload: { riderId, msisdn, channel }.
 * The approval covers exactly that number + network: it is refused when the
 * rider's number, or the pair that was looked up, is no longer the pair in
 * the request (the rider changed number between the request and the approval).
 */
export const executePayoutNameReview: ApprovalExecutor = async ({ request, actor }) => {
  const payload = (request.payload ?? {}) as { riderId?: unknown; msisdn?: unknown; channel?: unknown };
  const riderId = payload.riderId;
  if (typeof riderId !== 'string' || !/^[0-9a-f]{24}$/i.test(riderId)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'payload.riderId missing');
  }
  const msisdn = typeof payload.msisdn === 'string' ? hubtelMsisdn(payload.msisdn) : '';
  const channel = payload.channel;
  if (!/^233\d{9}$/.test(msisdn) || !isPayoutChannel(channel)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'payload.msisdn and payload.channel are required');
  }
  if (request.makerId === actor.userId) {
    throw new AppError(httpStatus.FORBIDDEN, 'The maker cannot approve the review');
  }
  const rider = await prisma.user.findUnique({
    where: { id: riderId },
    select: {
      id: true,
      role: true,
      phoneNumber: true,
      payoutVerifiedMsisdn: true,
      payoutVerifiedChannel: true,
      payoutVerifyStatus: true,
      payoutNameApprovedMsisdn: true,
      payoutNameApprovedChannel: true,
    },
  });
  if (!rider || rider.role !== 'rider') throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  if (rider.payoutNameApprovedMsisdn === msisdn && rider.payoutNameApprovedChannel === channel) {
    return { approved: true, repeated: true };
  }
  if (
    hubtelMsisdn(rider.phoneNumber) !== msisdn ||
    rider.payoutVerifiedMsisdn !== msisdn ||
    rider.payoutVerifiedChannel !== channel
  ) {
    throw new AppError(
      httpStatus.CONFLICT,
      'The rider\'s payout number or network is no longer the one in this request; nothing was approved. Prepare a new request.',
      '',
      'PAYOUT_NUMBER_CHANGED',
    );
  }
  // `error` (no lookup answer) is reviewable too: `enforce` mode holds it.
  if (rider.payoutVerifyStatus !== 'mismatch' && rider.payoutVerifyStatus !== 'error') {
    throw new AppError(httpStatus.CONFLICT, 'This rider has no wallet name mismatch to review');
  }
  await prisma.user.update({
    where: { id: riderId },
    data: { payoutNameApprovedMsisdn: msisdn, payoutNameApprovedChannel: channel },
  });
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    action: 'wallet.payout.name_review_approved',
    entityType: 'user',
    entityId: riderId,
    after: { approvalId: request.id, makerId: request.makerId, channel },
  });
  return { approved: true, repeated: false };
};
