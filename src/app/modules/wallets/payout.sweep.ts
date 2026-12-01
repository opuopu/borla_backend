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
import { alertPayoutException, fetchSendMoneyStatus } from '../payments/hubtel.sendMoney';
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

export const runPayoutStatusSweep = async (now: Date = new Date()) => {
  const [days, alertMinutes] = await Promise.all([failedRecheckDays(), stuckAlertMinutes()]);
  const result = { checkedPending: 0, checkedFailed: 0, stuckAlerts: 0 };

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
