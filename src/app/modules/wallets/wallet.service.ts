import prisma from 'app/shared/prisma';
import { describeError, summariseProviderPayload } from '../../utils/safeLog';
import AppError from 'app/error/AppError';
import httpStatus from 'http-status';
import axios from 'axios';
import crypto from 'crypto';
import config from 'app/config';
import { hubtelDescription, hubtelMsisdn, pick } from '../../utils/hubtel';
import {
  formatGhs,
  ghsToPesewas,
  legacyFloatToPesewas,
  pesewasToGhs,
} from '../../utils/money';
import { settingsServices } from '../settings/settings.service';
import {
  LedgerInsufficientFunds,
  ledgerServices,
  ledgerTransaction,
} from '../ledger/ledger.service';
import { moneyPostings } from '../ledger/ledger.postings';
import { isPayoutChannel, PAYOUT_CHANNELS, TOP_UP_MINIMUM_PESEWAS } from './wallet.constants';

// Stable reference from the client's Idempotency-Key (per user, hashed), so a
// retried top-up maps to the first intent instead of a second Hubtel checkout.
const topUpReference = (userId: string, idempotencyKey?: string) =>
  idempotencyKey
    ? `BK-TOP-${crypto
        .createHash('sha256')
        .update(`topup:${userId}:${idempotencyKey}`)
        .digest('hex')
        .slice(0, 24)}`
    : `BK-TOP-${crypto.randomBytes(12).toString('hex')}`;

export type TopUpResult = {
  checkoutUrl: string | null;
  clientReference: string;
  status: string;
  amountPesewas: number;
  duplicate: boolean;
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
  const payload = {
    totalAmount: pesewasToGhs(amountPesewas),
    description: hubtelDescription(`Borla Borla wallet top up ${user.name ?? ''}`),
    callbackUrl: `${config.server_url}/api/v1/wallets/receive-callback`,
    returnUrl: `${config.server_url}/wallet/success`,
    cancellationUrl: `${config.server_url}/wallet/failed`,
    merchantAccountNumber: config.HUBTEL_POS_ID,
    clientReference: clientReference,
  };

  try {
    const response = await axios.post(
      'https://payproxyapi.hubtel.com/items/initiate',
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

const withdrawalPesewasOf = (txn: { amountPesewas: number | null; amount: number }) =>
  txn.amountPesewas ?? legacyFloatToPesewas(txn.amount);

// Stable reference: derived from the client's Idempotency-Key when given, so
// a retried request maps to the same withdrawal instead of a second payout.
const withdrawalReference = (userId: string, idempotencyKey?: string) =>
  idempotencyKey
    ? `WDL-${crypto
        .createHash('sha256')
        .update(`${userId}:${idempotencyKey}`)
        .digest('hex')
        .slice(0, 32)}`
    : `WDL-${crypto.randomUUID()}`;

// Gives the held amount back exactly once: only a WITHDRAWAL still pending
// can move to failed, and the credit happens in the same DB transaction.
export const reverseWithdrawal = async (reference: string) =>
  ledgerTransaction(async tx => {
    const txn = await tx.transaction.findUnique({ where: { reference } });
    if (!txn || txn.type !== 'WITHDRAWAL') return false;
    const { count } = await tx.transaction.updateMany({
      where: { reference, status: 'pending' },
      data: { status: 'failed' },
    });
    if (count !== 1) return false;
    await moneyPostings.failWithdrawal(tx, {
      riderId: txn.userId,
      transactionId: txn.id,
      amountPesewas: withdrawalPesewasOf(txn),
    });
    return true;
  });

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
  const [minimum, maxPerDay, extraFee, usedToday] = await Promise.all([
    settingsServices.resolveSetting('payout.minimumAmount'),
    settingsServices.resolveSetting('payout.maximumPerDay'),
    settingsServices.resolveSetting('payout.extraWithdrawalFee'),
    withdrawnSincePesewas(prisma, riderId, utcDayStart()),
  ]);
  const dailyMaximumPesewas = maxPerDay.value as number;
  const fee = extraFee.value;
  return {
    currency: 'GHS',
    channels: [...PAYOUT_CHANNELS],
    savedChannel: isPayoutChannel(user.payoutChannel) ? user.payoutChannel : null,
    withdrawMinimumPesewas: minimum.value as number,
    dailyMaximumPesewas,
    withdrawnTodayPesewas: usedToday,
    remainingTodayPesewas: Math.max(0, dailyMaximumPesewas - usedToday),
    topUpMinimumPesewas: TOP_UP_MINIMUM_PESEWAS,
    extraWithdrawalFeePesewas: typeof fee === 'number' ? fee : null,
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
    if (existing) {
      return {
        clientReference,
        status: existing.status,
        amount: existing.amount,
        duplicate: true,
      };
    }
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
      if (existing) {
        return {
          clientReference,
          status: existing.status,
          amount: existing.amount,
          duplicate: true,
        };
      }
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

  // 2. Send.
  const auth = Buffer.from(
    `${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`,
  ).toString('base64');
  const payload = {
    RecipientName: user.name,
    RecipientMsisdn: hubtelMsisdn(user.phoneNumber),
    Channel: channel,
    Amount: amount,
    PrimaryCallbackURL: `${config.server_url}/api/v1/wallets/send-callback`,
    Description: hubtelDescription(`Borla Borla rider payout ${user.name ?? ''}`),
    ClientReference: clientReference,
  };
  const url = `https://smp.hubtel.com/api/merchants/${config.HUBTEL_PREPAID_ID}/send/mobilemoney`;

  try {
    const response = await axios.post(url, payload, {
      headers: { Authorization: `Basic ${auth}` },
      timeout: HUBTEL_TIMEOUT_MS,
    });
    console.log(
      'Withdrawal accepted:',
      summariseProviderPayload(response.data),
    );
    // 0001 = accepted for processing; the callback / status check settles it.
    return {
      clientReference,
      status: 'pending',
      amount,
      responseCode: response.data?.ResponseCode,
    };
  } catch (error: any) {
    console.error('Hubtel withdrawal error:', describeError(error));
    const status = error?.response?.status;
    // A clear rejection (4xx, except 409 which may mean "already have it")
    // means nothing was sent: give the money back now.
    if (status && status >= 400 && status < 500 && status !== 409) {
      await reverseWithdrawal(clientReference);
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'The payment provider rejected the withdrawal; your balance was restored',
      );
    }
    // Timeout, network error or 5xx: outcome unknown, keep the hold. The
    // callback or GET /wallets/verify-withdrawal settles it.
    return {
      clientReference,
      status: 'pending',
      amount,
      message: 'Withdrawal is processing',
    };
  }
};

/**
 * assignBonusToRider
 * Strictly follows Hubtel Direct Send Money API
 * URL: https://smp.hubtel.com/api/merchants/{MerchantID}/send/mobilemoney
 */
const assignBonusToRider = async (
  riderId: string,
  amount: number,
  reason: string,
) => {
  console.log(
    'Assigning bonus with riderId:',
    riderId,
    'amount:',
    amount,
    'reason:',
    reason,
  );
  const rider = await prisma.user.findUnique({
    where: { id: riderId },
    include: { wallet: true },
  });

  if (!rider || rider.role !== 'rider') {
    throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  }

  const auth = Buffer.from(
    `${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`,
  ).toString('base64');

  // Format phone to international 233 format without '+'
  const formattedPhone = rider.phoneNumber?.replace('+', '') || '';

  // ClientReference must be unique and max 36 chars
  const clientReference = `BNS-${riderId.slice(-8)}-${Date.now()}`.slice(0, 36);

  const payload = {
    RecipientName: rider.name,
    RecipientMsisdn: formattedPhone,
    CustomerEmail: rider.email,
    Channel: 'tigo-gh', // Defaulting to Tigo-GH or make dynamic based on rider data
    Amount: Number(amount),
    PrimaryCallbackURL: `${config.server_url}/api/v1/wallets/bonus-callback`,
    Description: `Bonus: ${reason}`,
    ClientReference: clientReference,
  };

  // Endpoint uses the MerchantID (Prepaid ID)
  const url = `https://smp.hubtel.com/api/merchants/${config.HUBTEL_PREPAID_ID}/send/mobilemoney`;

  try {
    const response = await axios.post(url, payload, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${auth}`,
      },
    });

    console.log('Bonus response:', summariseProviderPayload(response.data));
    // Track the bonus in your database
    const transaction = await prisma.transaction.create({
      data: {
        userId: riderId,
        amount: Number(amount),
        type: 'BONUS',
        status: 'pending',
        clientReference,
        reference: clientReference,
        description: reason,
      },
    });

    console.log('Bonus transaction created in DB:', transaction);

    return response.data;
  } catch (error: any) {
    console.error('Hubtel Bonus Assignment Error:', describeError(error));
    console.error('error.response?.data:', error.response?.data);
    console.error('error.message:', error.message);
    if (error.response) {
      // Check for 4075: Insufficient prepaid balance
      const errorMessage =
        error.response.data.message || 'Bonus initiation failed';
      console.error(
        'Hubtel Bonus Error:',
        JSON.stringify(error.response.data, null, 2),
      );
      throw new AppError(
        error.response.status,
        `Bonus Failed: ${errorMessage}`,
      );
    }
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      'Hubtel SMP Service Unreachable',
    );
  }
};

/**
 * syncWithdrawalOrBonusStatus
 * Checks status for outbound transactions (Withdrawals/Bonuses)
 * URL: https://smrsc.hubtel.com/api/merchants/{PrepaidID}/transactions/status
 */
const syncWithdrawalOrBonusStatus = async (clientReference: string) => {
  const auth = Buffer.from(
    `${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`,
  ).toString('base64');

  const prepaidId = config.HUBTEL_PREPAID_ID;
  const url = `https://smrsc.hubtel.com/api/merchants/${prepaidId}/transactions/status?clientReference=${encodeURIComponent(clientReference)}`;

  try {
    const response = await axios.get(url, {
      headers: { Authorization: `Basic ${auth}` },
    });

    console.log(
      'Status check response:',
      summariseProviderPayload(response.data),
    );

    // smrsc answers { ResponseCode, Data: { TransactionId, transactionStatus,
    // Fees, ... } } with mixed key casing (Hubtel Direct Send Money page).
    const raw = pick(response.data, 'Data') as Record<string, unknown> | undefined;
    const hubtelData = raw
      ? {
          TransactionId: pick(raw, 'TransactionId') as string | undefined,
          transactionStatus: String(pick(raw, 'transactionStatus') ?? '').toLowerCase(),
          fees: Number(pick(raw, 'Fees', 'Charges')),
        }
      : undefined;
    const feePesewas =
      hubtelData && Number.isFinite(hubtelData.fees) && hubtelData.fees > 0
        ? legacyFloatToPesewas(hubtelData.fees)
        : 0;

    if (hubtelData?.transactionStatus === 'success') {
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
        // Paid after we already reversed it (late settlement): take the
        // earnings back so the rider is not paid twice. If they were already
        // withdrawn the posting is refused and Finance resolves it.
        try {
          const rededucted = await ledgerTransaction(async tx => {
            const txn = await tx.transaction.findUnique({
              where: { reference: clientReference },
            });
            if (!txn || txn.type !== 'WITHDRAWAL') return false;
            const moved = await tx.transaction.updateMany({
              where: { reference: clientReference, status: 'failed' },
              data: { status: 'success', hubtelId: hubtelData.TransactionId },
            });
            if (moved.count !== 1) return false;
            await moneyPostings.lateWithdrawalSuccess(tx, {
              riderId: txn.userId,
              transactionId: txn.id,
              amountPesewas: withdrawalPesewasOf(txn),
            });
            return true;
          });
          if (rededucted) {
            console.error('ALERT WITHDRAWAL_SUCCESS_AFTER_REVERSAL', {
              clientReference,
            });
          }
        } catch (error) {
          console.error('ALERT WITHDRAWAL_SUCCESS_AFTER_REVERSAL_UNRECOVERED', {
            clientReference,
            error: describeError(error),
          });
        }
      }
      return { success: count === 1, status: 'success', data: hubtelData };
    }

    if (hubtelData?.transactionStatus === 'failed') {
      // Withdrawals get the held amount back once; bonuses were never debited
      // from the wallet, so they are only marked failed (no credit).
      const reversed = await reverseWithdrawal(clientReference);
      if (!reversed) {
        await prisma.transaction.updateMany({
          where: {
            reference: clientReference,
            status: 'pending',
            type: 'BONUS',
          },
          data: { status: 'failed' },
        });
      }
      return {
        success: false,
        status: 'failed',
        message: reversed
          ? 'Transaction failed and rider refunded.'
          : 'Transaction failed.',
      };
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
    console.error(`URL: ${url}`);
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
  refs: { hubtelId?: string | null; salesInvoiceId?: string | null; checkoutId?: string | null },
) =>
  ledgerTransaction(async tx => {
    const txn = await tx.transaction.findUnique({ where: { id: transactionId } });
    if (!txn || txn.type !== 'TOPUP') return false;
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
    if (count !== 1) return false;
    await moneyPostings.postTopUp(tx, { riderId: txn.userId, transactionId: txn.id, amountPesewas });
    return true;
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
