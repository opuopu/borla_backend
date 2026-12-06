// P1-MON-HUB (review): the payout status sweep and the Finance release of a
// stuck withdrawal hold.
//
// Sweep (every 5 minutes, moneyCron):
// - WITHDRAWAL / BONUS rows still pending after 10 minutes are re-read from
//   Hubtel (a payout callback is sent once and never retried);
// - rows marked failed in the last `payout.failedRecheckDays` days (counted
//   from `failedAt`, the moment the row was failed or released; `createdAt`
//   for rows older than that field) are re-read too: Hubtel can pay after a
//   failure report, and only the status check notices it (late success ->
//   earnings taken again, or a Finance case);
// - a row still pending after `payout.stuckAlertMinutes` without a final
//   Hubtel status raises a Finance alert.
//
// Release: approval type `payout.release` (maker-checker, no self-approval).
// The hold goes back only after a fresh status check shows an explicit "no
// such transaction" (HTTP 404) or a failure; a paid payout is settled instead
// and any unclear answer releases nothing.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import type { ApprovalExecutor } from '../approvals/approval.registry';
import { audit } from '../audit/audit.service';
import config from '../../config';
import { hubtelDescription, hubtelMsisdn } from '../../utils/hubtel';
import { openBalanceGate } from '../payments/hubtel.balance';
import { payoutSendPesewas } from '../payments/hubtel.payoutFee';
import { alertDisbursementBalanceLow, alertPayoutException, fetchSendMoneyStatus, sendMoney } from '../payments/hubtel.sendMoney';
import { confirmProviderTransfers, maybeAutoTopUp } from '../payments/hubtel.transfer';
import { isPayoutChannel } from './wallet.constants';
import { getSetting } from '../settings/settings.service';
import { reverseWithdrawal, walletServices, withdrawalPesewasOf } from './wallet.service';

const PENDING_AFTER_MS = 10 * 60_000;
const SWEEP_BATCH = 10;

const numberSetting = async (key: 'payout.failedRecheckDays' | 'payout.stuckAlertMinutes', fallback: number) => {
  try {
    const v = await getSetting(key);
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
  } catch {
    return fallback;
  }
};

/** Days a failed payout (or Send Money refund) is still re-checked; default 3. */
export const failedRecheckDays = () => numberSetting('payout.failedRecheckDays', 3);
export const stuckAlertMinutes = () => numberSetting('payout.stuckAlertMinutes', 30);

const FINAL = new Set(['success', 'failed']);

/**
 * P1-MON-HUB2: the one claim of a withdrawal queued by the balance pre-check.
 * Whoever clears `sendDeferredAt` (the sender below, or the Finance release)
 * owns the row; the other one finds nothing to claim. So a queued withdrawal
 * is sent at most once and is never sent after its hold was released.
 *
 * P1-MON-HUB3 (review): the claim that sends also stamps `payoutSentAt` in the
 * same write, so a release that lost the claim always sees a fresh send time.
 */
// P1-MON-HUB6: a sending claim also stores the `Amount` of the request
// (`sentPesewas`; null = the payout itself), before anything is sent.
const claimDeferred = async (id: string, sending = false, sentPesewas: number | null = null) =>
  (
    await prisma.transaction.updateMany({
      where: { id, status: 'pending', type: 'WITHDRAWAL', sendDeferredAt: { not: null } },
      data: sending
        ? { sendDeferredAt: null, payoutSentAt: new Date(), payoutSentPesewas: sentPesewas }
        : { sendDeferredAt: null },
    })
  ).count === 1;

/**
 * Sends withdrawals that were queued because the Disbursement balance did not
 * cover them, oldest first, while the balance covers them. The reference is
 * the one the withdrawal was created with (its first and only send). Hubtel's
 * answer is handled as at request time: a clear refusal gives the hold back,
 * an unclear answer keeps it until the status check.
 *
 * Review fix: the number and network are the ones stored on the row when it
 * was queued, never the rider's profile at send time. If the rider's number is
 * no longer that number (or the row has no stored pair), nothing is sent: the
 * hold stays, the Founders are alerted and Finance decides (`payout.release`
 * gives the hold back; the rider can then ask again with the new number).
 */
export const sendDeferredWithdrawals = async () => {
  const result = { sent: 0, waiting: 0, held: 0, shortfallPesewas: 0 };
  const queued = await prisma.transaction.findMany({
    where: { type: 'WITHDRAWAL', status: 'pending', sendDeferredAt: { not: null } },
    orderBy: { createdAt: 'asc' },
    take: 50,
  });
  if (!queued.length) return result;
  const gate = openBalanceGate();
  for (const t of queued) {
    const amountPesewas = withdrawalPesewasOf(t);
    const rider = await prisma.user.findUnique({
      where: { id: t.userId },
      select: { name: true, phoneNumber: true },
    });
    const msisdn = typeof t.deferredMsisdn === 'string' ? t.deferredMsisdn : '';
    const channel = t.deferredChannel;
    if (!/^233\d{9}$/.test(msisdn) || !isPayoutChannel(channel) || hubtelMsisdn(rider?.phoneNumber) !== msisdn) {
      // Not claimed and not sent; checked before the balance so it reserves nothing.
      result.held++;
      await alertPayoutException('QUEUED_PAYOUT_NUMBER_CHANGED', `queued-number:${t.clientReference}`, {
        title: 'A queued withdrawal was not sent',
        message:
          'The rider\'s phone number is no longer the number this queued withdrawal was asked for (or the row has no stored number). It was not sent and the hold is kept. Finance: release the hold with a "payout.release" approval; the rider can then ask again.',
        data: { clientReference: t.clientReference, riderId: t.userId, amountPesewas },
      });
      continue;
    }
    if (!(await gate.covers(amountPesewas, t.clientReference, channel))) {
      result.waiting++;
      continue;
    }
    // Known gap (accepted, review LOW 7): a process that stops between this
    // claim and the send leaves a pending row that was never sent. The stuck
    // alert shows it and `payout.release` gives the hold back after Hubtel
    // answers "no such transaction".
    // P1-MON-HUB6: the request `Amount` for the fee mode in force NOW (the
    // row was queued unsent, so nothing was fixed yet). The hold stays the payout.
    // A mode that cannot be read sends nothing: the row stays queued.
    let sendPesewas: number;
    try {
      sendPesewas = await payoutSendPesewas(amountPesewas, channel);
    } catch (error) {
      console.error('Payout fee mode could not be read; the withdrawal stays queued:', describeError(error));
      result.waiting++;
      continue;
    }
    if (!(await claimDeferred(t.id, true, sendPesewas > amountPesewas ? sendPesewas : null))) continue;
    let sent: Awaited<ReturnType<typeof sendMoney>>;
    try {
      sent = await sendMoney({
        recipientName: rider?.name,
        msisdn,
        channel,
        amountPesewas: sendPesewas,
        callbackUrl: `${config.server_url}/api/v1/wallets/send-callback`,
        description: hubtelDescription(`Borla Borla rider payout ${rider?.name ?? ''}`),
        clientReference: t.clientReference,
      });
    } catch (error) {
      // Thrown only before anything is sent.
      console.error('Queued withdrawal was not sent:', describeError(error));
      await reverseWithdrawal(t.clientReference, 'Not sent: the payout request could not be built');
      continue;
    }
    result.sent++;
    if (sent.outcome === 'duplicate') {
      await walletServices
        .syncWithdrawalOrBonusStatus(t.clientReference)
        .catch(error => console.error('Status check after a duplicate answer failed:', describeError(error)));
    } else if (sent.outcome === 'insufficient_balance') {
      await reverseWithdrawal(t.clientReference, 'Hubtel 4075: disbursement balance too low');
      await alertDisbursementBalanceLow(t.clientReference);
    } else if (sent.outcome === 'not_momo') {
      await reverseWithdrawal(t.clientReference, 'Hubtel 3050: number not registered for mobile money');
    } else if (sent.outcome === 'rejected') {
      await reverseWithdrawal(t.clientReference, `Hubtel refused the payout (${sent.responseCode ?? sent.httpStatus ?? 'refused'})`);
    }
    // accepted / unknown: pending; the callback or the status sweep settles it.
  }
  result.shortfallPesewas = gate.shortfallPesewas();
  return result;
};

export const runPayoutStatusSweep = async (now: Date = new Date()) => {
  const [days, alertMinutes] = await Promise.all([failedRecheckDays(), stuckAlertMinutes()]);
  const result = { checkedPending: 0, checkedFailed: 0, stuckAlerts: 0, deferredSent: 0, deferredWaiting: 0, deferredHeld: 0 };

  // P1-MON-HUB2: transfers first (a completed top-up lets queued payouts go),
  // then the queued withdrawals, then the optional automatic top-up. None of
  // these steps may stop the status sweep below.
  try {
    await confirmProviderTransfers();
    const deferred = await sendDeferredWithdrawals();
    result.deferredSent = deferred.sent;
    result.deferredWaiting = deferred.waiting;
    result.deferredHeld = deferred.held;
    if (deferred.shortfallPesewas > 0) await maybeAutoTopUp(deferred.shortfallPesewas, now);
  } catch (error) {
    console.error('Queued payout step failed:', describeError(error));
  }

  const pending = await prisma.transaction.findMany({
    where: {
      type: { in: ['WITHDRAWAL', 'BONUS'] },
      status: 'pending',
      createdAt: { lte: new Date(now.getTime() - PENDING_AFTER_MS) },
    },
    select: { id: true, clientReference: true, type: true, createdAt: true },
    // Rotate: least recently checked first (unchecked rows first).
    orderBy: { lastCheckedAt: 'asc' },
    take: SWEEP_BATCH,
  });
  for (const t of pending) {
    await prisma.transaction.update({ where: { id: t.id }, data: { lastCheckedAt: now } });
    const checked = await walletServices.syncWithdrawalOrBonusStatus(t.clientReference);
    result.checkedPending++;
    const ageMs = now.getTime() - new Date(t.createdAt).getTime();
    // A queued (not yet sent) withdrawal is not stuck: the low-balance alert
    // already covers it.
    if (checked.status === 'queued') continue;
    if (!FINAL.has(String(checked.status)) && ageMs >= alertMinutes * 60_000) {
      result.stuckAlerts++;
      await alertPayoutException('PAYOUT_STUCK_PENDING', `stuck:${t.clientReference}`, {
        title: 'A payout is stuck pending',
        message:
          t.type === 'WITHDRAWAL'
            ? 'A withdrawal has no final Hubtel status. Check the Hubtel statement; if Hubtel has no record of it, Finance can release the hold with a "payout.release" approval.'
            : 'A bonus payout has no final Hubtel status. Check the Hubtel statement.',
        data: {
          clientReference: t.clientReference,
          type: t.type,
          pendingMinutes: Math.floor(ageMs / 60_000),
          lastStatus: String(checked.status ?? ''),
        },
      });
    }
  }

  if (days > 0) {
    const since = new Date(now.getTime() - days * 86_400_000);
    const failed = await prisma.transaction.findMany({
      where: {
        type: { in: ['WITHDRAWAL', 'BONUS'] },
        status: 'failed',
        // The window counts from the failure (a hold released days after the
        // request is still watched for the full window). A row created inside
        // the window also failed inside it, which covers rows written before
        // `failedAt` existed without a null / missing-field filter.
        OR: [{ failedAt: { gte: since } }, { createdAt: { gte: since } }],
        createdAt: { lte: new Date(now.getTime() - PENDING_AFTER_MS) },
      },
      select: { id: true, clientReference: true },
      orderBy: { lastCheckedAt: 'asc' },
      take: SWEEP_BATCH,
    });
    for (const t of failed) {
      await prisma.transaction.update({ where: { id: t.id }, data: { lastCheckedAt: now } });
      // Only a confirmed success changes a failed row (the service re-deducts
      // or opens the Finance case); `failed` or no record changes nothing.
      await walletServices.syncWithdrawalOrBonusStatus(t.clientReference);
      result.checkedFailed++;
    }
  }
  return result;
};

/**
 * Executor of an approved `payout.release` request. Idempotent: a withdrawal
 * that is no longer pending is left as it is. payload: { clientReference };
 * the approved amount must be the withdrawal amount.
 */
export const executePayoutRelease: ApprovalExecutor = async ({ request, actor }) => {
  const clientReference = (request.payload as { clientReference?: unknown })?.clientReference;
  if (typeof clientReference !== 'string' || !clientReference) {
    throw new AppError(httpStatus.BAD_REQUEST, 'payload.clientReference missing');
  }
  // Also enforced by the approval service; kept here because this moves money.
  if (request.makerId === actor.userId) {
    throw new AppError(httpStatus.FORBIDDEN, 'The maker cannot release the hold');
  }
  const txn = await prisma.transaction.findUnique({ where: { reference: clientReference } });
  if (!txn || txn.type !== 'WITHDRAWAL') {
    throw new AppError(httpStatus.NOT_FOUND, 'Withdrawal not found');
  }
  if (txn.status !== 'pending') return { released: false, status: txn.status };
  const amountPesewas = withdrawalPesewasOf(txn);
  if (request.amountPesewas !== amountPesewas) {
    throw new AppError(httpStatus.CONFLICT, 'The approved amount does not match the withdrawal');
  }
  const minutes = await stuckAlertMinutes();
  if (Date.now() - new Date(txn.createdAt).getTime() < minutes * 60_000) {
    throw new AppError(
      httpStatus.CONFLICT,
      `A withdrawal can be released only after ${minutes} minutes without a final status`,
      '',
      'PAYOUT_NOT_STUCK_YET',
    );
  }

  // P1-MON-HUB2: a withdrawal still queued by the balance pre-check was never
  // sent. Taking the queue claim proves it never will be; the hold goes back
  // without asking Hubtel (which has no record to give).
  if (txn.sendDeferredAt && (await claimDeferred(txn.id))) {
    const back = await reverseWithdrawal(
      clientReference,
      `Released by Finance (approval ${request.id}): queued for the disbursement balance, never sent`,
      {
        actor: { type: 'staff', id: actor.userId },
        inTx: tx =>
          audit.record(
            {
              actorId: actor.userId,
              actorRole: actor.role,
              action: 'wallet.payout.released',
              entityType: 'transaction',
              entityId: txn.id,
              after: { clientReference, amountPesewas, approvalId: request.id, makerId: request.makerId, neverSent: true },
            },
            tx,
          ),
      },
    );
    return { released: back, status: back ? 'failed' : txn.status, neverSent: true };
  }

  // P1-MON-HUB3 (review): the waiting time counts from the SEND, read again
  // now (the queue may have claimed and sent this row after the read above).
  // A send that is in flight, or that Hubtel has not listed yet, also answers
  // "no such transaction": it must never give the hold back. No send time on
  // the row (queued and claimed elsewhere, or a row older than this field)
  // releases nothing.
  const fresh = await prisma.transaction.findUnique({
    where: { reference: clientReference },
    select: { status: true, payoutSentAt: true },
  });
  if (!fresh || fresh.status !== 'pending') return { released: false, status: fresh?.status ?? txn.status };
  if (!fresh.payoutSentAt) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This withdrawal has no recorded send time; nothing was released. Check the Hubtel statement.',
      '',
      'PAYOUT_SEND_TIME_UNKNOWN',
    );
  }
  if (Date.now() - new Date(fresh.payoutSentAt).getTime() < minutes * 60_000) {
    throw new AppError(
      httpStatus.CONFLICT,
      `A withdrawal can be released only ${minutes} minutes after it was sent without a final status`,
      '',
      'PAYOUT_NOT_STUCK_YET',
    );
  }

  // Fresh status check, on the same reference, at execution time.
  let checked: Awaited<ReturnType<typeof fetchSendMoneyStatus>>;
  try {
    checked = await fetchSendMoneyStatus(clientReference);
  } catch (error) {
    console.error('Release status check failed:', describeError(error));
    throw new AppError(
      httpStatus.BAD_GATEWAY,
      'Hubtel did not answer the status check; nothing was released. Try again.',
      '',
      'PROVIDER_ERROR',
    );
  }
  if (FINAL.has(checked.status)) {
    // Hubtel knows the outcome: the normal path settles it (paid) or gives
    // the hold back (failed), exactly once.
    const settled = await walletServices.syncWithdrawalOrBonusStatus(clientReference);
    return { released: false, settledByStatusCheck: true, status: settled.status };
  }
  if (checked.status) {
    throw new AppError(
      httpStatus.CONFLICT,
      'Hubtel still reports this payout as in progress; nothing was released',
      '',
      'PAYOUT_STILL_PROCESSING',
    );
  }
  if (checked.record !== 'not_found') {
    // An error body, another reference or an empty record proves nothing:
    // the payout may still be paid, so the hold stays.
    throw new AppError(
      httpStatus.CONFLICT,
      'Hubtel did not clearly say that it has no record of this payout; nothing was released. Check the Hubtel statement and try again.',
      '',
      'PAYOUT_STATUS_UNKNOWN',
    );
  }
  // Hubtel explicitly has no such transaction: give the hold back once
  // (pending -> failed with `failedAt`, the reversal journal and the audit row
  // in one DB transaction). The failed re-check window starts now, at the
  // release, so a late payment is still noticed for the full window.
  const released = await reverseWithdrawal(
    clientReference,
    `Released by Finance (approval ${request.id}): Hubtel has no record of the payout`,
    {
      actor: { type: 'staff', id: actor.userId },
      inTx: tx =>
        audit.record(
          {
            actorId: actor.userId,
            actorRole: actor.role,
            action: 'wallet.payout.released',
            entityType: 'transaction',
            entityId: txn.id,
            after: { clientReference, amountPesewas, approvalId: request.id, makerId: request.makerId },
          },
          tx,
        ),
    },
  );
  if (released) return { released: true, status: 'failed' };
  // Settled by a callback or the sweep between the check and the reversal:
  // nothing was released here; report the state the row has now.
  const current = await prisma.transaction.findUnique({ where: { reference: clientReference }, select: { status: true } });
  return { released: false, status: current?.status ?? txn.status };
};
