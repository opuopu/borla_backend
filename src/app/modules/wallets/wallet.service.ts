import { checkoutReturnUrls } from '../payments/payment.pages';
import prisma from 'app/shared/prisma';
import { describeError, summariseProviderPayload } from '../../utils/safeLog';
import AppError from 'app/error/AppError';
import httpStatus from 'http-status';
import axios from 'axios';
import crypto from 'crypto';
import config from 'app/config';
import { hubtelDescription, hubtelMsisdn, hubtelReference, hubtelUrl, payoutFailureCode, payoutFailureReason } from '../../utils/hubtel';
import {
  alertDisbursementBalanceLow,
  alertPayoutException,
  fetchSendMoneyStatus,
  payoutAmountMatches,
  sendMoney,
} from '../payments/hubtel.sendMoney';
import { disbursementCovers } from '../payments/hubtel.balance';
import {
  alertPayoutActualsMismatch,
  payoutActuals,
  payoutSendPesewas,
  sentPesewasOf,
} from '../payments/hubtel.payoutFee';
import { checkPayoutWallet } from './payout.verification';
import { noteRecoveredPayout, recordUnrecoveredPayout } from './payout.incident';
import {
  formatGhs,
  ghsToPesewas,
  legacyFloatToPesewas,
  pesewasToGhs,
} from '../../utils/money';
import { settingsServices } from '../settings/settings.service';
import { audit } from '../audit/audit.service';
import {
  LedgerInsufficientFunds,
  ledgerServices,
  ledgerTransaction,
} from '../ledger/ledger.service';
import { moneyPostings } from '../ledger/ledger.postings';
import { isPayoutChannel, PAYOUT_CHANNELS, TOP_UP_MINIMUM_PESEWAS } from './wallet.constants';
import { announceWithdrawalFailed } from './withdrawal.notify';

// Stable reference from the client's Idempotency-Key (per user, hashed), so a
// retried top-up maps to the first intent instead of a second Hubtel checkout.
// P1-MON-HUB: letters and digits only, at most 32 (Online Checkout).
const topUpReference = (userId: string, idempotencyKey?: string) =>
  hubtelReference(
    'BKTOP',
    idempotencyKey
      ? crypto
          .createHash('sha256')
          .update(`topup:${userId}:${idempotencyKey}`)
          .digest('hex')
          .slice(0, 24)
      : crypto.randomBytes(12).toString('hex'),
    'checkout',
  );

export type TopUpResult = {
  checkoutUrl: string | null;
  clientReference: string;
  status: string;
  amountPesewas: number;
  duplicate: boolean;
  // E2E-7: where Hubtel sends the customer after the checkout (fresh checkout only).
  returnUrls?: { success: string; failed: string };
};

// A repeat must be the same request: a different amount, or a key whose
// intent Hubtel refused, is answered 409 so the app starts a new top-up with
// a new key instead of looping on the old one.
const duplicateTopUp = (
  txn: { clientReference: string; status: string; amountPesewas: number | null; amount: number },
  requestedPesewas: number,
): TopUpResult => {
  const firstPesewas = txn.amountPesewas ?? legacyFloatToPesewas(txn.amount);
  if (firstPesewas !== requestedPesewas) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This Idempotency-Key was used for a different amount',
      '',
      'IDEMPOTENCY_KEY_REUSED',
    );
  }
  if (txn.status === 'failed') {
    throw new AppError(
      httpStatus.CONFLICT,
      'This top-up could not be started; start a new top-up with a new Idempotency-Key',
      '',
      'TOPUP_FAILED_RETRY_NEW_KEY',
    );
  }
  return duplicateTopUpResult(txn, firstPesewas);
};

const duplicateTopUpResult = (
  txn: { clientReference: string; status: string },
  amountPesewas: number,
): TopUpResult => ({
  // The hosted checkout URL is not stored (no schema field); the client
  // follows the first intent by its clientReference.
  checkoutUrl: null,
  clientReference: txn.clientReference,
  status: txn.status,
  amountPesewas,
  duplicate: true,
});

// MA-2y: amount arrives in integer pesewas (validated on the route). The
// pending TOPUP row is created first: with an Idempotency-Key its unique
// reference claims the key before Hubtel is called, so a repeat or a
// concurrent retry never opens a second checkout. Crediting still happens
// only after Hubtel confirms Paid for this amount (settleVerifiedTopUp).
const initiateRiderTopUp = async (
  userId: string,
  amountPesewas: number,
  idempotencyKey?: string,
): Promise<TopUpResult> => {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  if (user.role !== 'rider') {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Only riders can top up the operating wallet',
    );
  }
  if (!Number.isSafeInteger(amountPesewas) || amountPesewas <= 0) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Amount must be a positive number with at most 2 decimals',
    );
  }
  if (amountPesewas < TOP_UP_MINIMUM_PESEWAS) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `The minimum top-up is ${formatGhs(TOP_UP_MINIMUM_PESEWAS)}`,
    );
  }

  const clientReference = topUpReference(userId, idempotencyKey);
  if (idempotencyKey) {
    const existing = await prisma.transaction.findUnique({
      where: { reference: clientReference },
    });
    if (existing) return duplicateTopUp(existing, amountPesewas);
  }

  let transaction: { id: string };
  try {
    transaction = await prisma.transaction.create({
      data: {
        userId,
        amount: pesewasToGhs(amountPesewas),
        amountPesewas,
        currency: 'GHS',
        type: 'TOPUP',
        status: 'pending',
        clientReference,
        reference: clientReference,
      },
      select: { id: true },
    });
  } catch (error) {
    if ((error as { code?: string })?.code === 'P2002' && idempotencyKey) {
      const existing = await prisma.transaction.findUnique({
        where: { reference: clientReference },
      });
      if (existing) return duplicateTopUp(existing, amountPesewas);
    }
    throw error;
  }

  const auth = Buffer.from(
    `${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`,
  ).toString('base64');
  // E2E-7: the app closes its WebView when it reaches one of these.
  const returnUrls = checkoutReturnUrls('wallet');
  const payload = {
    totalAmount: pesewasToGhs(amountPesewas),
    description: hubtelDescription(`Borla Borla wallet top up ${user.name ?? ''}`),
    callbackUrl: `${config.server_url}/api/v1/wallets/receive-callback`,
    returnUrl: returnUrls.success,
    cancellationUrl: returnUrls.failed,
    merchantAccountNumber: config.HUBTEL_POS_ID,
    clientReference: clientReference,
  };

  try {
    const response = await axios.post(
      hubtelUrl('payproxyapi', 'items/initiate'),
      payload,
      { headers: { Authorization: `Basic ${auth}` }, timeout: HUBTEL_TIMEOUT_MS },
    );
    console.log('Hubtel response:', summariseProviderPayload(response.data));
    // The CheckoutId (the refund order id) is stored from this trusted
    // response, never from a callback.
    const checkoutId = response.data?.data?.checkoutId;
    if (typeof checkoutId === 'string' && checkoutId) {
      await prisma.transaction.update({
        where: { id: transaction.id },
        data: { checkoutId },
      });
    }
    const checkoutUrl = response.data?.data?.checkoutUrl;
    return {
      checkoutUrl: typeof checkoutUrl === 'string' ? checkoutUrl : null,
      clientReference,
      status: 'pending',
      amountPesewas,
      duplicate: false,
      returnUrls,
    };
  } catch (error: any) {
    console.error('Hubtel Top-up Error:', describeError(error));
    if (error.response) {
      // Hubtel refused the request: no checkout exists, close the intent.
      // An unknown outcome (timeout) stays pending for the status check.
      await prisma.transaction.updateMany({
        where: { id: transaction.id, status: 'pending' },
        data: { status: 'failed' },
      });
      // Hubtel's own status (e.g. 401 on bad merchant credentials) is never
      // passed to the app, where it would read as an expired session.
      throw new AppError(
        httpStatus.BAD_GATEWAY,
        'Hubtel failed to initiate top-up',
        '',
        'PROVIDER_ERROR',
      );
    }
    throw error;
  }
};

/*
    get or create wallet for user
*/
// P1-MON-2: balances come from the ledger. `balance` (GHS) is kept for the
// legacy app and equals the withdrawable earnings; `balances` has the
// separate rider accounts in pesewas.
const getWallet = async (userId: string) => {
  let wallet = await prisma.wallet.findUnique({ where: { userId } });
  if (!wallet) {
    wallet = await prisma.wallet.create({ data: { userId, balance: 0 } });
  }
  const balances = await ledgerServices.riderWalletSummary(userId);
  return {
    ...wallet,
    balance: pesewasToGhs(balances.withdrawablePesewas),
    balancePesewas: balances.withdrawablePesewas,
    balances,
  };
};

// P0-MONEY-1 (K1) order kept: hold first, then send, then settle.
// P1-MON-2: the hold moves withdrawable earnings to payout-in-transit on the
// ledger (the legacy 300 float rule is gone; the operating wallet is a
// separate account). Limits: payout.minimumAmount, payout.maximumPerDay (CD-39).
const HUBTEL_TIMEOUT_MS = 30_000;

const toWithdrawalPesewas = (raw: unknown) => {
  let pesewas: number;
  try {
    pesewas = ghsToPesewas(
      typeof raw === 'number' || typeof raw === 'string' ? raw : NaN,
    );
  } catch {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Amount must be a positive number with at most 2 decimals',
    );
  }
  if (pesewas <= 0) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Amount must be a positive number');
  }
  return pesewas;
};

export const withdrawalPesewasOf = (txn: { amountPesewas: number | null; amount: number }) =>
  txn.amountPesewas ?? legacyFloatToPesewas(txn.amount);

// A repeat must be the same request (as for top-ups): the same
// Idempotency-Key with another amount is answered 409, never the first row.
const duplicateWithdrawal = (
  existing: { status: string; amount: number; amountPesewas: number | null },
  clientReference: string,
  requestedPesewas: number,
) => {
  if (withdrawalPesewasOf(existing) !== requestedPesewas) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This Idempotency-Key was used for a different amount',
      '',
      'IDEMPOTENCY_KEY_REUSED',
    );
  }
  return {
    clientReference,
    status: existing.status,
    amount: existing.amount,
    duplicate: true,
  };
};

// Stable reference: derived from the client's Idempotency-Key when given, so
// a retried request maps to the same withdrawal instead of a second payout.
// P1-MON-HUB: letters and digits only, at most 36 (Send Money); the old
// keyless form (`WDL-<uuid>`, 40 characters) was over the limit.
const withdrawalReference = (userId: string, idempotencyKey?: string) =>
  hubtelReference(
    'WDL',
    idempotencyKey
      ? crypto
          .createHash('sha256')
          .update(`${userId}:${idempotencyKey}`)
          .digest('hex')
          .slice(0, 32)
      : crypto.randomBytes(16).toString('hex'),
    'payout',
  );

// Gives the held amount back exactly once: only a WITHDRAWAL still pending
// can move to failed, and the credit happens in the same DB transaction.
// `failedAt` starts the late-success re-check window (payout.sweep.ts).
// opts.actor: the admin who approved a Finance release (journal actor);
// opts.inTx: extra writes of the same DB transaction (the release audit row).
export const reverseWithdrawal = async (
  reference: string,
  reason?: string,
  opts: {
    actor?: { type: 'staff'; id: string };
    inTx?: (tx: Parameters<Parameters<typeof ledgerTransaction>[0]>[0], txn: { id: string }) => Promise<unknown>;
  } = {},
) => {
  let failed: { riderId: string; transactionId: string; amountPesewas: number } | undefined;
  const reversed = await ledgerTransaction(async tx => {
    // Reset on every attempt: only the attempt that commits may announce.
    failed = undefined;
    const txn = await tx.transaction.findUnique({ where: { reference } });
    if (!txn || txn.type !== 'WITHDRAWAL') return false;
    const { count } = await tx.transaction.updateMany({
      where: { reference, status: 'pending' },
      data: { status: 'failed', failedAt: new Date(), ...(reason ? { description: reason } : {}) },
    });
    if (count !== 1) return false;
    await moneyPostings.failWithdrawal(tx, {
      riderId: txn.userId,
      transactionId: txn.id,
      amountPesewas: withdrawalPesewasOf(txn),
      ...(opts.actor ? { actor: opts.actor } : {}),
    });
    if (opts.inTx) await opts.inTx(tx, txn);
    failed = { riderId: txn.userId, transactionId: txn.id, amountPesewas: withdrawalPesewasOf(txn) };
    return true;
  });
  // E2E-67: after the commit, and only for the call that failed the row, so
  // the rider is told once (socket + stored notification, deferred).
  if (reversed && failed) announceWithdrawalFailed({ ...failed, internalReason: reason });
  return reversed;
};

// Pending + successful withdrawals since `dayStart` (counts toward the daily
// maximum, payout.maximumPerDay).
type TxnReader = { transaction: { findMany: typeof prisma.transaction.findMany } };
const withdrawnSincePesewas = async (db: TxnReader, userId: string, dayStart: Date) => {
  const rows = await db.transaction.findMany({
    where: {
      userId,
      type: 'WITHDRAWAL',
      status: { in: ['pending', 'success'] },
      createdAt: { gte: dayStart },
    },
    select: { amountPesewas: true, amount: true },
  });
  return rows.reduce((sum, t) => sum + withdrawalPesewasOf(t), 0);
};

// Ghana time is UTC all year.
const utcDayStart = (now = new Date()) => {
  const d = new Date(now);
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

/**
 * MA-2y: what the rider app shows before a withdrawal or top-up. All amounts
 * are integer pesewas and come from settings (the top-up floor has no
 * settings key yet; the enforced value is returned).
 */
const getPayoutOptions = async (riderId: string) => {
  const user = await prisma.user.findUnique({
    where: { id: riderId },
    select: { id: true, role: true, payoutChannel: true },
  });
  if (!user || user.role !== 'rider') {
    throw new AppError(httpStatus.FORBIDDEN, 'Only riders have payout options');
  }
  // CD-108: `payout.extraWithdrawalFee` is not returned; it is never charged, so it
  // must not be shown until the docs confirm when a fee applies (CD-39).
  const [minimum, maxPerDay, usedToday, scheduledTime] = await Promise.all([
    settingsServices.resolveSetting('payout.minimumAmount'),
    settingsServices.resolveSetting('payout.maximumPerDay'),
    withdrawnSincePesewas(prisma, riderId, utcDayStart()),
    // MA-8g2: display only (R07 "Daily payout at HH:mm" strip); null if the
    // setting cannot be read, so the endpoint never fails on it.
    settingsServices
      .resolveSetting('payout.scheduledTime')
      .then(r => (typeof r.value === 'string' ? r.value : null))
      .catch(() => null),
  ]);
  const dailyMaximumPesewas = maxPerDay.value as number;
  return {
    currency: 'GHS',
    channels: [...PAYOUT_CHANNELS],
    savedChannel: isPayoutChannel(user.payoutChannel) ? user.payoutChannel : null,
    withdrawMinimumPesewas: minimum.value as number,
    dailyMaximumPesewas,
    withdrawnTodayPesewas: usedToday,
    remainingTodayPesewas: Math.max(0, dailyMaximumPesewas - usedToday),
    topUpMinimumPesewas: TOP_UP_MINIMUM_PESEWAS,
    payoutScheduledTime: scheduledTime,
  };
};

const requestRiderWithdrawal = async (
  userId: string,
  rawAmount: unknown,
  channel: string,
  idempotencyKey?: string,
) => {
  const amountPesewas = toWithdrawalPesewas(rawAmount);
  const amount = pesewasToGhs(amountPesewas);
  // MA-2y: only the Hubtel send-money channels (also checked on the route).
  if (!isPayoutChannel(channel)) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `channel must be one of: ${PAYOUT_CHANNELS.join(', ')}`,
      '',
      'INVALID_CHANNEL',
    );
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      phoneNumber: true,
      role: true,
      wallet: { select: { id: true } },
    },
  });
  if (!user || user.role !== 'rider')
    throw new AppError(httpStatus.FORBIDDEN, 'Only riders can withdraw');
  if (!user.phoneNumber) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'A phone number is required to withdraw',
    );
  }
  const walletId = user.wallet?.id;

  const clientReference = withdrawalReference(userId, idempotencyKey);
  if (idempotencyKey) {
    const existing = await prisma.transaction.findUnique({
      where: { reference: clientReference },
    });
    if (existing) return duplicateWithdrawal(existing, clientReference, amountPesewas);
  }

  const [minimum, maxPerDay] = await Promise.all([
    settingsServices.resolveSetting('payout.minimumAmount'),
    settingsServices.resolveSetting('payout.maximumPerDay'),
  ]);
  if (amountPesewas < (minimum.value as number)) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `The minimum withdrawal is ${formatGhs(minimum.value as number)}`,
    );
  }
  const dayStart = utcDayStart();

  // P1-MON-HUB2: wallet name lookup at the first payout to a number. In the
  // default `record` mode it never stops a payout. In `enforce` mode a lookup
  // that gives no answer holds the payout for a name review (fail closed).
  try {
    await checkPayoutWallet(user, channel);
  } catch (error) {
    if (error instanceof AppError) throw error;
    console.error('Payout wallet check failed (not blocking):', describeError(error));
  }

  // P1-MON-HUB6: the `Amount` of the Send Money request. With
  // payout.feeMode = from_principal it is the payout plus the fee estimate, so
  // the rider still receives `amountPesewas`. Stored on the row before the
  // send; the hold and every amount the rider sees stay `amountPesewas`.
  // A fee mode that cannot be read sends nothing (nothing is held yet).
  let sendPesewas: number;
  try {
    sendPesewas = await payoutSendPesewas(amountPesewas, channel);
  } catch (error) {
    console.error('Payout fee mode could not be read:', describeError(error));
    throw new AppError(
      httpStatus.SERVICE_UNAVAILABLE,
      'Payouts are not available right now. Nothing was taken from your balance; please try again later.',
      '',
      'PAYOUT_TEMPORARILY_UNAVAILABLE',
    );
  }

  // 1. Hold: record the pending withdrawal and move the amount from
  //    withdrawable earnings to payout-in-transit in one DB transaction,
  //    before anything is sent (the ledger guard refuses an overdraw). The
  //    unique index on `reference` must exist (deploy precondition).
  try {
    await holdWithdrawal();
  } catch (error) {
    if ((error as { code?: string })?.code === 'P2002' && idempotencyKey) {
      const existing = await prisma.transaction.findUnique({
        where: { reference: clientReference },
      });
      if (existing) return duplicateWithdrawal(existing, clientReference, amountPesewas);
    }
    throw error;
  }

  async function holdWithdrawal() {
    return ledgerTransaction(async tx => {
      const usedToday = await withdrawnSincePesewas(tx, userId, dayStart);
      if (usedToday + amountPesewas > (maxPerDay.value as number)) {
        throw new AppError(
          httpStatus.BAD_REQUEST,
          `The daily withdrawal limit is ${formatGhs(maxPerDay.value as number)}`,
        );
      }
      const txn = await tx.transaction.create({
        data: {
          userId,
          walletId,
          amount,
          amountPesewas,
          currency: 'GHS',
          type: 'WITHDRAWAL',
          clientReference,
          reference: clientReference,
          status: 'pending',
          // The send follows this hold at once (cleared below if it is queued).
          payoutSentAt: new Date(),
          ...(sendPesewas > amountPesewas ? { payoutSentPesewas: sendPesewas } : {}),
          description: `Rider withdrawal via ${channel}`,
        },
      });
      try {
        await moneyPostings.holdWithdrawal(tx, {
          riderId: userId,
          transactionId: txn.id,
          amountPesewas,
        });
      } catch (error) {
        if (error instanceof LedgerInsufficientFunds) {
          throw new AppError(
            httpStatus.BAD_REQUEST,
            'Not enough withdrawable earnings for this amount',
          );
        }
        throw error;
      }
    });
  }

  // P1-MON-HUB2: balance pre-check. A Disbursement balance that does not cover
  // the amount plus the fee estimate only DELAYS the send: the hold stays, the
  // row is marked queued and the payout sweep sends it (same reference, first
  // and only send) once the balance covers it. An unreadable balance does not
  // delay anything.
  let covered = true;
  try {
    covered = await disbursementCovers(amountPesewas, clientReference, channel);
  } catch (error) {
    console.error('Balance pre-check failed (sending):', describeError(error));
  }
  if (!covered) {
    // The number and network of this request are stored on the row: the queue
    // sends only to them (review fix). Known gap (accepted, review LOW 7): if
    // this write fails the row is pending, not queued and never sent; the
    // stuck alert shows it and `payout.release` gives the hold back.
    await prisma.transaction.updateMany({
      where: { reference: clientReference, status: 'pending' },
      data: {
        sendDeferredAt: new Date(),
        payoutSentAt: null, // queued: not sent yet
        deferredChannel: channel,
        deferredMsisdn: hubtelMsisdn(user.phoneNumber),
      },
    });
    return {
      clientReference,
      status: 'pending',
      amount,
      queued: true,
      message: 'Withdrawal is queued and will be sent shortly',
    };
  }

  // 2. Send (P1-MON-HUB: one client, one classifier for Hubtel's answer).
  // `sendMoney` throws only before anything is sent (its own input checks, a
  // URL that cannot be built): the hold goes back at once.
  let sent: Awaited<ReturnType<typeof sendMoney>>;
  try {
    sent = await sendMoney({
      recipientName: user.name,
      msisdn: hubtelMsisdn(user.phoneNumber),
      channel,
      amountPesewas: sendPesewas,
      callbackUrl: `${config.server_url}/api/v1/wallets/send-callback`,
      description: hubtelDescription(`Borla Borla rider payout ${user.name ?? ''}`),
      clientReference,
    });
  } catch (error) {
    console.error('Withdrawal was not sent:', describeError(error));
    await reverseWithdrawal(clientReference, 'Not sent: the payout request could not be built');
    throw new AppError(
      httpStatus.SERVICE_UNAVAILABLE,
      'Payouts are not available right now. Your balance was restored; please try again later.',
      '',
      'PAYOUT_TEMPORARILY_UNAVAILABLE',
    );
  }
  const pendingResult = {
    clientReference,
    status: 'pending',
    amount,
    responseCode: sent.responseCode,
  };
  switch (sent.outcome) {
    case 'accepted':
      // 0001 = accepted for processing; the callback / status check settles it.
      return pendingResult;
    case 'duplicate':
      // Hubtel already has this reference: read ITS status. Never a new
      // reference, and never a reversal from this answer.
      await syncWithdrawalOrBonusStatus(clientReference).catch(error =>
        console.error('Status check after a duplicate answer failed:', describeError(error)),
      );
      return { ...pendingResult, message: 'Withdrawal is processing' };
    case 'insufficient_balance':
      // 4075: nothing was sent. The rider gets the money back and can ask
      // again once the owner has topped up the Disbursement account.
      await reverseWithdrawal(clientReference, 'Hubtel 4075: disbursement balance too low');
      await alertDisbursementBalanceLow(clientReference);
      throw new AppError(
        httpStatus.SERVICE_UNAVAILABLE,
        'Payouts are not available right now. Your balance was restored; please try again later.',
        '',
        'PAYOUT_TEMPORARILY_UNAVAILABLE',
      );
    case 'not_momo':
      await reverseWithdrawal(clientReference, 'Hubtel 3050: number not registered for mobile money');
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'This number is not a mobile money wallet on the chosen network. Check your number and network; your balance was restored.',
        '',
        'PAYOUT_NUMBER_NOT_MOMO',
      );
    case 'rejected':
      // A clear refusal means nothing was sent: give the money back now.
      await reverseWithdrawal(clientReference, `Hubtel refused the payout (${sent.responseCode ?? sent.httpStatus ?? 'refused'})`);
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'The payment provider rejected the withdrawal; your balance was restored',
      );
    default:
      // Timeout, network error or 5xx: outcome unknown, keep the hold. The
      // callback, the sweep or GET /wallets/verify-withdrawal settles it on
      // the same reference.
      return { ...pendingResult, message: 'Withdrawal is processing' };
  }
};

/**
 * assignBonusToRider
 * Strictly follows Hubtel Direct Send Money API
 * URL: hubtelUrl('smp', 'api/merchants/{MerchantID}/send/mobilemoney')
 */
// SEC-FIX-7: the reference comes from the admin's Idempotency-Key (per rider,
// hashed), so a retried send maps to the first row instead of a second payout.
const bonusReference = (adminId: string, riderId: string, idempotencyKey: string) =>
  hubtelReference(
    'BNS',
    crypto
      .createHash('sha256')
      .update(`bonus:${adminId}:${riderId}:${idempotencyKey}`)
      .digest('hex')
      .slice(0, 24),
    'payout',
  );

const isDuplicateKeyError = (error: unknown) =>
  (error as { code?: string } | null)?.code === 'P2002';

/**
 * Admin bonus send (SEC-FIX-7). The amount is integer pesewas. The pending
 * transaction row is written before Hubtel is called, keyed by the
 * idempotency reference (unique), so the same key never sends twice. A
 * clear Hubtel refusal (4xx except 408/409/429) marks the row failed (use a
 * new key to retry); any other outcome (timeout, 5xx, 408/409/429) stays
 * pending and the callback / status check settles it. Bonuses have no ledger
 * posting yet (incentives are off; see payments-and-wallet.md), so none is
 * written here. The admin is part of the reference hash and the actor of the
 * audit row.
 */
const assignBonusToRider = async (
  riderId: string,
  amountPesewas: number,
  reason: string,
  idempotencyKey: string,
  actor: { userId: string; role?: string },
) => {
  const clientReference = bonusReference(actor.userId, riderId, idempotencyKey);

  const replay = async () => {
    const existing = await prisma.transaction.findUnique({
      where: { reference: clientReference },
    });
    if (!existing) return null;
    if (existing.userId !== riderId || existing.amountPesewas !== amountPesewas) {
      throw new AppError(
        httpStatus.CONFLICT,
        'Idempotency key already used for a different bonus',
      );
    }
    if (existing.status === 'failed') {
      throw new AppError(
        httpStatus.CONFLICT,
        'This bonus could not be sent; start a new bonus with a new Idempotency-Key',
        '',
        'BONUS_FAILED_RETRY_NEW_KEY',
      );
    }
    return {
      clientReference,
      status: existing.status,
      amountPesewas,
      duplicate: true,
    };
  };

  const replayed = await replay();
  if (replayed) return replayed;

  const rider = await prisma.user.findUnique({ where: { id: riderId } });
  if (!rider || rider.role !== 'rider') {
    throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  }
  // Same recipient data as withdrawals: the rider's saved payout channel and a
  // phone number. Checked before the pending row exists.
  const msisdn = hubtelMsisdn(rider.phoneNumber);
  if (!msisdn || !isPayoutChannel(rider.payoutChannel)) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'The rider has no phone number or saved payout channel',
      '',
      'RIDER_PAYOUT_DETAILS_MISSING',
    );
  }

  // P1-MON-HUB2: balance pre-check before anything is written. Nothing is
  // created and nothing is sent; the same Idempotency-Key works after the
  // top-up. An unreadable balance does not stop the bonus.
  let covered = true;
  try {
    covered = await disbursementCovers(amountPesewas, clientReference, rider.payoutChannel);
  } catch (error) {
    console.error('Balance pre-check failed (sending):', describeError(error));
  }
  if (!covered) {
    throw new AppError(
      httpStatus.SERVICE_UNAVAILABLE,
      'The Hubtel disbursement balance does not cover this bonus. Nothing was sent; top it up and send again with the same Idempotency-Key.',
      '',
      'DISBURSEMENT_BALANCE_LOW',
    );
  }

  // P1-MON-HUB6: as for withdrawals, the request `Amount` carries the fee
  // estimate when Hubtel takes the fee out of it; the bonus stays `amountPesewas`.
  // A fee mode that cannot be read sends nothing (no row exists yet).
  let sendPesewas: number;
  try {
    sendPesewas = await payoutSendPesewas(amountPesewas, rider.payoutChannel);
  } catch (error) {
    console.error('Payout fee mode could not be read:', describeError(error));
    throw new AppError(
      httpStatus.SERVICE_UNAVAILABLE,
      'The bonus could not be sent right now. Nothing was paid; try again with the same Idempotency-Key.',
      '',
      'PAYOUT_TEMPORARILY_UNAVAILABLE',
    );
  }

  let transactionId: string;
  try {
    const row = await prisma.transaction.create({
      data: {
        userId: riderId,
        amount: pesewasToGhs(amountPesewas), // legacy float mirror
        amountPesewas,
        ...(sendPesewas > amountPesewas ? { payoutSentPesewas: sendPesewas } : {}),
        type: 'BONUS',
        status: 'pending',
        clientReference,
        reference: clientReference,
        description: reason,
      },
    });
    transactionId = row.id;
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      const raced = await replay();
      if (raced) return raced;
    }
    throw error;
  }

  // Best effort: a failed audit write must not leave a pending row unsent.
  await audit
    .record({
      actorId: actor.userId,
      actorRole: actor.role ?? null,
      action: 'wallet.bonus.sent',
      entityType: 'transaction',
      entityId: transactionId,
      after: { riderId, amountPesewas, clientReference },
      reason,
    })
    .catch(error =>
      console.error('Bonus audit write failed:', describeError(error)),
    );

  const markFailed = (description: string) =>
    prisma.transaction.updateMany({
      where: { id: transactionId, status: 'pending' },
      data: { status: 'failed', failedAt: new Date(), description },
    });
  let sent: Awaited<ReturnType<typeof sendMoney>>;
  try {
    sent = await sendMoney({
      recipientName: rider.name,
      msisdn,
      customerEmail: rider.email,
      channel: rider.payoutChannel,
      amountPesewas: sendPesewas,
      callbackUrl: `${config.server_url}/api/v1/wallets/bonus-callback`,
      description: hubtelDescription(`Bonus ${reason}`),
      clientReference,
    });
  } catch (error) {
    // `sendMoney` throws only before anything is sent (its own input checks,
    // a URL that cannot be built): the row is marked failed once, so it does
    // not sit pending for ever.
    console.error('Bonus was not sent:', describeError(error));
    await markFailed(`${reason} (not sent: the payout request could not be built)`);
    throw new AppError(
      httpStatus.SERVICE_UNAVAILABLE,
      'The bonus could not be sent right now. Nothing was paid; try again later with a new Idempotency-Key.',
      '',
      'PAYOUT_TEMPORARILY_UNAVAILABLE',
    );
  }
  switch (sent.outcome) {
    case 'accepted':
      return { clientReference, status: 'pending', amountPesewas, duplicate: false };
    case 'duplicate':
      // Hubtel already has this reference: read its status, never resend.
      await syncWithdrawalOrBonusStatus(clientReference).catch(error =>
        console.error('Status check after a duplicate answer failed:', describeError(error)),
      );
      return { clientReference, status: 'pending', amountPesewas, duplicate: false };
    case 'insufficient_balance':
      await markFailed(`${reason} (Hubtel 4075: disbursement balance too low)`);
      await alertDisbursementBalanceLow(clientReference);
      throw new AppError(
        httpStatus.BAD_GATEWAY,
        'The Hubtel disbursement balance is too low. Top it up, then send the bonus with a new Idempotency-Key.',
        '',
        'PROVIDER_ERROR',
      );
    case 'not_momo':
    case 'rejected':
      // Hubtel clearly refused it: nothing was sent. Its own status is never
      // passed to the dashboard.
      await markFailed(
        sent.outcome === 'not_momo'
          ? `${reason} (Hubtel 3050: number not registered for mobile money)`
          : `${reason} (Hubtel refused: ${sent.responseCode ?? sent.httpStatus ?? 'refused'})`,
      );
      throw new AppError(
        httpStatus.BAD_GATEWAY,
        sent.outcome === 'not_momo'
          ? 'Hubtel refused the bonus: the rider number is not a mobile money wallet on the saved network'
          : 'Hubtel refused the bonus',
        '',
        'PROVIDER_ERROR',
      );
    default:
      // Outcome unknown: the row stays pending and a retry with the same key
      // returns it instead of sending again.
      throw new AppError(
        httpStatus.BAD_GATEWAY,
        'Hubtel did not confirm the bonus. Do not retry with a new key; check its status first.',
        '',
        'PROVIDER_ERROR',
      );
  }
};

/**
 * syncWithdrawalOrBonusStatus
 * Checks status for outbound transactions (Withdrawals/Bonuses)
 * URL: hubtelUrl('smrsc', 'api/merchants/{PrepaidID}/transactions/status')
 */
type LateRow = { id: string; userId: string; amountPesewas: number | null; amount: number };

const syncWithdrawalOrBonusStatus = async (
  clientReference: string,
  // The code of the callback that triggered this check. Never trusted for a
  // state change: it only names the reason (and raises the balance alert)
  // after Hubtel's own status reads `failed`.
  hint: { callbackResponseCode?: string } = {},
) => {
  try {
    // P1-MON-HUB2: a withdrawal queued by the balance pre-check was never
    // sent, so Hubtel has nothing to say about it and nothing may settle.
    const queued = await prisma.transaction.findUnique({
      where: { reference: clientReference },
      select: { status: true, sendDeferredAt: true },
    });
    if (queued?.status === 'pending' && queued.sendDeferredAt) {
      return { success: false, status: 'queued', data: undefined };
    }
    // smrsc answers { ResponseCode: "success" | "0000", Data: { TransactionId,
    // transactionStatus, Fees, ... } } with mixed key casing. The client
    // returns an empty status for any other ResponseCode or reference.
    const checked = await fetchSendMoneyStatus(clientReference);
    const hubtelData = checked.status
      ? { TransactionId: checked.transactionId, transactionStatus: checked.status }
      : undefined;
    let feePesewas = checked.feePesewas;

    if (hubtelData?.transactionStatus === 'success') {
      // Hubtel's amount must be the `Amount` we sent for our row (P1-MON-HUB6:
      // the payout, or the payout plus the fee estimate when the fee comes
      // out of the principal): on a mismatch nothing settles and Finance is
      // alerted (the row keeps its state).
      const own = await prisma.transaction.findUnique({
        where: { reference: clientReference },
      });
      const ownPayout = own && (own.type === 'WITHDRAWAL' || own.type === 'BONUS') ? own : null;
      const netPesewas = ownPayout ? withdrawalPesewasOf(ownPayout) : 0;
      const sentPesewas = ownPayout ? sentPesewasOf(netPesewas, ownPayout.payoutSentPesewas) : 0;
      // P1-MON-HUB6: the fee posted is what Hubtel took above the payout
      // (actuals), whatever the estimate was.
      const actuals = ownPayout
        ? payoutActuals({
            netPesewas,
            sentPesewas,
            chargesPesewas: checked.feePesewas,
            debitedPesewas: checked.debitedPesewas,
          })
        : null;
      if (actuals) feePesewas = actuals.feePesewas;
      const alertActuals = async () => {
        if (!ownPayout || !actuals) return;
        await alertPayoutActualsMismatch(
          ownPayout.type === 'BONUS' ? 'bonus' : 'withdrawal',
          clientReference,
          { netPesewas, sentPesewas, chargesPesewas: checked.feePesewas },
          actuals,
        );
      };
      if (ownPayout && !payoutAmountMatches(checked, sentPesewas)) {
        await alertPayoutException('PAYOUT_AMOUNT_MISMATCH', `amount:${clientReference}`, {
          title: 'Hubtel payout amount does not match',
          message:
            'Hubtel reports a paid payout whose amount is not the amount of our record. Nothing was settled; check the Hubtel statement.',
          data: {
            clientReference,
            expectedPesewas: sentPesewas,
            payoutPesewas: netPesewas,
            providerPesewas: checked.amountPesewas ?? null,
          },
        });
        return { success: false, status: 'amount_mismatch', data: hubtelData };
      }
      // pending -> success only, with the ledger posting in the same DB
      // transaction; never overwrites a settled transaction.
      const count = await ledgerTransaction(async tx => {
        const txn = await tx.transaction.findUnique({
          where: { reference: clientReference },
        });
        if (!txn) return 0;
        const moved = await tx.transaction.updateMany({
          where: {
            reference: clientReference,
            status: 'pending',
            type: { in: ['WITHDRAWAL', 'BONUS'] },
          },
          data: { status: 'success', hubtelId: hubtelData.TransactionId },
        });
        if (moved.count === 1 && txn.type === 'WITHDRAWAL') {
          await moneyPostings.completeWithdrawal(tx, {
            riderId: txn.userId,
            transactionId: txn.id,
            amountPesewas: withdrawalPesewasOf(txn),
            feePesewas,
          });
        }
        return moved.count;
      });
      if (count === 0) {
        // A bonus we marked failed that Hubtel paid anyway (we only mark it
        // failed on a clear refusal, but a wrong guess must still be visible).
        // No ledger entry exists for bonuses, so only the status moves.
        const lateBonus = await prisma.transaction.updateMany({
          where: { reference: clientReference, type: 'BONUS', status: 'failed' },
          data: { status: 'success', hubtelId: hubtelData.TransactionId },
        });
        if (lateBonus.count === 1) {
          console.error('ALERT BONUS_SUCCESS_AFTER_FAILED', { clientReference });
          await alertActuals();
          return { success: true, status: 'success', data: hubtelData };
        }
        // Paid after we already reversed it (late settlement): take the
        // earnings back so the rider is not paid twice. If they were already
        // withdrawn the posting is refused (LedgerInsufficientFunds): the row
        // stays `failed`, a Finance case is opened once (durable) and the
        // sweep tries again while the row is inside the re-check window. Any
        // other error is transient: no case, the sweep simply tries again.
        let lateRow: LateRow | null = null;
        try {
          const rededucted = await ledgerTransaction(async tx => {
            const txn = await tx.transaction.findUnique({
              where: { reference: clientReference },
            });
            if (!txn || txn.type !== 'WITHDRAWAL' || txn.status !== 'failed') return false;
            lateRow = txn;
            const moved = await tx.transaction.updateMany({
              where: { reference: clientReference, status: 'failed' },
              data: { status: 'success', hubtelId: hubtelData.TransactionId },
            });
            if (moved.count !== 1) return false;
            await moneyPostings.lateWithdrawalSuccess(tx, {
              riderId: txn.userId,
              transactionId: txn.id,
              amountPesewas: withdrawalPesewasOf(txn),
              feePesewas,
            });
            return true;
          });
          if (rededucted) {
            console.error('ALERT WITHDRAWAL_SUCCESS_AFTER_REVERSAL', {
              clientReference,
            });
            await alertActuals();
            // A Finance case may be open from an earlier refused attempt:
            // tell Finance the amount is back, so it is not recovered twice.
            const recovered = lateRow as LateRow | null;
            if (recovered) {
              await noteRecoveredPayout({
                transactionId: recovered.id,
                riderId: recovered.userId,
                clientReference,
                amountPesewas: withdrawalPesewasOf(recovered),
                feePesewas,
              });
            }
            return { success: true, status: 'success', lateSuccess: true, data: hubtelData };
          }
        } catch (error) {
          if (!(error instanceof LedgerInsufficientFunds)) {
            // Transient (database, network): nothing is known to be lost yet.
            console.error('Late payout success could not be posted; the sweep retries:', describeError(error));
            return { success: false, status: 'success', retry: true, data: hubtelData };
          }
          console.error('ALERT WITHDRAWAL_SUCCESS_AFTER_REVERSAL_UNRECOVERED', {
            clientReference,
            error: describeError(error),
          });
          const row = lateRow as LateRow | null;
          if (row) {
            await recordUnrecoveredPayout({
              transactionId: row.id,
              riderId: row.userId,
              clientReference,
              amountPesewas: withdrawalPesewasOf(row),
              feePesewas,
            });
          }
          return { success: false, status: 'success', unrecovered: true, data: hubtelData };
        }
        // Nothing moved now: an already-settled payout still answers success.
        const settled = await prisma.transaction.findUnique({
          where: { reference: clientReference },
          select: { status: true, type: true },
        });
        return {
          success:
            settled?.status === 'success' &&
            (settled.type === 'WITHDRAWAL' || settled.type === 'BONUS'),
          status: 'success',
          data: hubtelData,
        };
      }
      await alertActuals();
      return { success: true, status: 'success', data: hubtelData };
    }

    if (hubtelData?.transactionStatus === 'failed') {
      // Withdrawals get the held amount back once; bonuses were never debited
      // from the wallet, so they are only marked failed (no credit).
      // A final 4075 / 3050 (also when it came late, by callback after an
      // accepted 0001) ends like the request-time refusal: the hold goes back
      // by a reversal journal, once (pending -> failed is atomic, so the
      // callback and the sweep cannot both do it), the payout is failed and
      // the rider may ask again; 4075 also alerts the Founders.
      const failureCode = checked.failureCode ?? payoutFailureCode(hint.callbackResponseCode);
      const reversed = await reverseWithdrawal(clientReference, payoutFailureReason(failureCode));
      let failedNow = reversed;
      if (!reversed) {
        const bonus = await prisma.transaction.updateMany({
          where: {
            reference: clientReference,
            status: 'pending',
            type: 'BONUS',
          },
          data: { status: 'failed', failedAt: new Date() },
        });
        failedNow = bonus.count === 1;
      }
      // Only when this check failed the row: the re-check of an already
      // failed payout (sweep) must not alert again.
      if (failureCode === '4075' && failedNow) await alertDisbursementBalanceLow(clientReference);
      return {
        success: false,
        status: 'failed',
        failureCode,
        message: reversed
          ? 'Transaction failed and rider refunded.'
          : 'Transaction failed.',
      };
    }

    // Any other value (Hubtel documents no full list) or no usable record:
    // nothing settles and nothing is reversed; the payout stays pending.
    if (payoutFailureCode(hint.callbackResponseCode)) {
      // The callback named a final failure but the status check does not
      // confirm it: the hold stays until Hubtel's status says so.
      console.error('ALERT PAYOUT_FAILURE_CALLBACK_UNCONFIRMED', {
        clientReference,
        callbackResponseCode: payoutFailureCode(hint.callbackResponseCode),
      });
    }
    return {
      success: false,
      status: hubtelData?.transactionStatus || 'pending',
      data: hubtelData,
    };
  } catch (error: any) {
    console.error('Withdrawal Status Check Error:', describeError(error));

    // Structured Error Parsing
    const hubtelError = error.response?.data;
    const errorMessage = hubtelError?.Data || error.message;
    const responseCode = hubtelError?.ResponseCode || 'UNKNOWN_CODE';

    // Readable Console Log
    console.error(`\n--- HUBTEL STATUS CHECK FAILED ---`);
    console.error(`ClientRef: ${clientReference}`);
    console.error(`ResponseCode: ${responseCode}`);
    console.error(`Message: ${errorMessage}`);
    console.error(`----------------------------------\n`);

    return {
      success: false,
      status: 'error',
      message: errorMessage,
      code: responseCode,
    };
  }
};

/**
 * Credits a top-up that Hubtel has confirmed (called only from the status
 * check, P0-MONEY-4). Once: conditional pending/failed -> success in the same
 * DB transaction as the ledger posting (operating wallet, arrears first).
 */
const settleVerifiedTopUp = async (
  transactionId: string,
  // P1-MON-HUB6: `chargesPesewas` = a fee Hubtel kept out of what Borla
  // received (0 when the rider paid it on top). The rider is credited in full.
  refs: {
    hubtelId?: string | null;
    salesInvoiceId?: string | null;
    checkoutId?: string | null;
    chargesPesewas?: number;
  },
) =>
  ledgerTransaction(async tx => {
    const txn = await tx.transaction.findUnique({ where: { id: transactionId } });
    if (!txn || txn.type !== 'TOPUP') return null;
    const amountPesewas = withdrawalPesewasOf(txn);
    const { count } = await tx.transaction.updateMany({
      where: { id: txn.id, type: 'TOPUP', status: { in: ['pending', 'failed'] } },
      data: {
        status: 'success',
        amountPesewas,
        ...(refs.hubtelId ? { hubtelId: refs.hubtelId } : {}),
        ...(refs.salesInvoiceId ? { salesInvoiceId: refs.salesInvoiceId } : {}),
        ...(refs.checkoutId ? { checkoutId: refs.checkoutId } : {}),
      },
    });
    if (count !== 1) return null;
    const posted = await moneyPostings.postTopUp(tx, {
      riderId: txn.userId,
      transactionId: txn.id,
      amountPesewas,
      feePesewas: refs.chargesPesewas ?? 0,
    });
    // E2E-63: figures for the rider's notice (null above = not credited now).
    return {
      riderId: txn.userId,
      transactionId: txn.id,
      amountPesewas,
      commissionSettledPesewas: Math.min(posted.commissionSettledPesewas, amountPesewas),
    };
  });

export const walletServices = {
  settleVerifiedTopUp,
  initiateRiderTopUp,
  requestRiderWithdrawal,
  getPayoutOptions,
  getWallet,
  assignBonusToRider,
  syncWithdrawalOrBonusStatus,
};
