// P1-MON-HUB2 (CD-117): Hubtel account balances and the pre-send balance
// check. Source: developers.hubtel.com, Balance Query & Transfers (read
// 2026-12-01): GET trnf `/api/inter-transfers/prepaid/{Disbursement}` and
// `/api/inter-transfers/{Collection}` answer `{ responseCode: "0000",
// data: { amount } }` (GHS).
//
// The check only DELAYS a send. It never cancels a payout, never changes an
// amount and never posts to the ledger. When the balance cannot be read the
// send goes ahead as before (Hubtel's own 4075 answer still protects it).
import axios from 'axios';
import config from '../../config';
import { hubtelUrl, pick } from '../../utils/hubtel';
import {
  hubtelFeeChannelOf,
  hubtelFeePesewas,
  isPayoutFeeMode,
  PAYOUT_FEE_MODE_DEFAULT,
  PayoutFeeMode,
  sendGrossUpPesewas,
} from '../../utils/hubtelFees';
import { ghsToPesewas } from '../../utils/money';
import { describeError } from '../../utils/safeLog';
import { getSetting } from '../settings/settings.service';
import { alertPayoutException } from './hubtel.sendMoney';

export const HUBTEL_BALANCE_TIMEOUT_MS = 15_000;

const authHeader = () =>
  `Basic ${Buffer.from(`${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`).toString('base64')}`;

const readBalance = async (path: string): Promise<number> => {
  const response = await axios.get(hubtelUrl('trnf', path), {
    headers: { Authorization: authHeader() },
    timeout: HUBTEL_BALANCE_TIMEOUT_MS,
  });
  const code = String(pick(response?.data, 'ResponseCode') ?? '').trim();
  if (code !== '0000') throw new Error(`Hubtel balance query answered ${code || 'no code'}`);
  const amount = pick(pick(response?.data, 'Data'), 'Amount');
  if (typeof amount !== 'number' && typeof amount !== 'string') throw new Error('Hubtel balance query: no amount');
  // GHS with at most 2 decimals -> integer pesewas through the string parser.
  const pesewas = ghsToPesewas(typeof amount === 'number' ? amount.toFixed(2) : amount);
  if (pesewas < 0) throw new Error('Hubtel balance query: negative amount');
  return pesewas;
};

export const disbursementConfigured = () =>
  Boolean(config.HUBTEL_API_ID && config.HUBTEL_API_KEY && config.HUBTEL_PREPAID_ID);
export const collectionConfigured = () =>
  Boolean(config.HUBTEL_API_ID && config.HUBTEL_API_KEY && config.HUBTEL_POS_ID);

/** Disbursement (prepaid) balance in pesewas. Throws when it cannot be read. */
export const fetchDisbursementBalance = async () => {
  if (!disbursementConfigured()) throw new Error('Hubtel disbursement account is not configured');
  return readBalance(`api/inter-transfers/prepaid/${config.HUBTEL_PREPAID_ID}`);
};

/** Collection balance in pesewas. Throws when it cannot be read. */
export const fetchCollectionBalance = async () => {
  if (!collectionConfigured()) throw new Error('Hubtel collection account is not configured');
  return readBalance(`api/inter-transfers/${config.HUBTEL_POS_ID}`);
};

export const hubtelSetting = async <T>(key: string, ok: (v: unknown) => v is T, fallback: T): Promise<T> => {
  try {
    const v = await getSetting(key as never);
    return ok(v) ? v : fallback;
  } catch {
    return fallback;
  }
};
export const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isFlag = (v: unknown): v is boolean => typeof v === 'boolean';

/**
 * Fallback estimate (`payout.balanceCheck.feeSource` = basis_points): basis
 * points of the amount, rounded up.
 */
export const estimatedPayoutFeePesewas = (amountPesewas: number, basisPoints: number) =>
  Math.ceil((amountPesewas * basisPoints) / 10_000);

export type PayoutFeeSource = 'hubtel_table' | 'basis_points';
const isFeeSource = (v: unknown): v is PayoutFeeSource => v === 'hubtel_table' || v === 'basis_points';

/**
 * P1-MON-HUB5: Send Money fee estimate from Hubtel's published table. When
 * the channel is not known or not recognised the dearer of the two published tables is used
 * (they differ only in the top band, Telecel), so the check never
 * under-reserves. The fee is added on top of the amount, as the sandbox
 * charged it (AmountDebited = Amount + Charges).
 */
export const payoutFeeEstimatePesewas = (amountPesewas: number, channel?: string | null) =>
  hubtelFeeChannelOf(channel)
    ? hubtelFeePesewas('send', channel, amountPesewas)
    : Math.max(hubtelFeePesewas('send', 'mtn', amountPesewas), hubtelFeePesewas('send', 'telecel', amountPesewas));

/**
 * P1-MON-HUB6: what one payout of `amountPesewas` (the NET payout) is expected
 * to take from the Disbursement balance. from_principal: the grossed-up
 * `Amount` of the request (the fee is inside it), and never less than the
 * on-top estimate. on_top: the amount plus the fee estimate.
 */
export const payoutBalanceNeedPesewas = (
  mode: PayoutFeeMode,
  amountPesewas: number,
  onTopFeePesewas: number,
  channel?: string | null,
) => {
  const onTop = amountPesewas + onTopFeePesewas;
  if (mode !== 'from_principal') return onTop;
  // Channel not known: the dearer table, as for the estimate.
  const gross = hubtelFeeChannelOf(channel)
    ? sendGrossUpPesewas(channel, amountPesewas).grossPesewas
    : Math.max(
        sendGrossUpPesewas('mtn', amountPesewas).grossPesewas,
        sendGrossUpPesewas('telecel', amountPesewas).grossPesewas,
      );
  return Math.max(gross, onTop);
};

export type BalanceGate = {
  /**
   * True = send now. False = keep it queued (the Founders were alerted).
   * `amountPesewas` is the NET payout; `channel` (e.g. `mtn-gh`) picks the
   * fee table of the estimate.
   */
  covers: (amountPesewas: number, reference: string, channel?: string | null) => Promise<boolean>;
  /** Amount that did not fit in this run (0 when everything fitted or the balance is unknown). */
  shortfallPesewas: () => number;
  /** Balance left after the covered sends; null = not read, switched off or unreadable. */
  balancePesewas: () => number | null;
};

/**
 * One gate per run: the balance is read once, at the first question, and each
 * covered amount (plus its fee estimate) is taken off the remembered value so
 * a batch cannot overspend one reading.
 */
export const openBalanceGate = (): BalanceGate => {
  let loaded = false;
  let balance: number | null = null;
  let feeBps = 0;
  let feeSource: PayoutFeeSource = 'hubtel_table';
  let feeMode: PayoutFeeMode = PAYOUT_FEE_MODE_DEFAULT;
  let threshold = 0;
  let short = 0;
  const load = async () => {
    loaded = true;
    // A missing setting never switches the check on.
    if ((await hubtelSetting('payout.balanceCheck.enabled', isFlag, false)) !== true) return;
    if (!disbursementConfigured()) return;
    feeSource = await hubtelSetting('payout.balanceCheck.feeSource', isFeeSource, 'hubtel_table');
    feeBps = await hubtelSetting('payout.balanceCheck.feeBasisPoints', isCount, 100);
    feeMode = await hubtelSetting('payout.feeMode', isPayoutFeeMode, PAYOUT_FEE_MODE_DEFAULT);
    threshold = await hubtelSetting('payout.lowBalanceAlertPesewas', isCount, 0);
    try {
      balance = await fetchDisbursementBalance();
    } catch (error) {
      // Not readable: the send goes ahead; Hubtel answers 4075 if it is short.
      console.error('Disbursement balance could not be read; sending without the pre-check:', describeError(error));
      balance = null;
    }
  };
  return {
    covers: async (amountPesewas, reference, channel) => {
      if (!loaded) await load();
      if (balance === null) return true;
      const fee =
        feeSource === 'basis_points'
          ? estimatedPayoutFeePesewas(amountPesewas, feeBps)
          : payoutFeeEstimatePesewas(amountPesewas, channel);
      const need = payoutBalanceNeedPesewas(feeMode, amountPesewas, fee, channel);
      if (balance < need) {
        short += need;
        await alertPayoutException(
          'HUBTEL_DISBURSEMENT_BALANCE_SHORT',
          'disbursement-balance-short',
          {
            title: 'Hubtel disbursement balance is too low',
            message:
              'A payout or refund was not sent because the Hubtel Disbursement balance does not cover it. It stays queued and is sent after the top-up (Collection to Disbursement transfer).',
            data: { reference, needPesewas: need, balancePesewas: balance },
          },
          30 * 60_000,
        );
        return false;
      }
      balance -= need;
      if (threshold > 0 && balance < threshold) {
        await alertPayoutException('HUBTEL_DISBURSEMENT_BALANCE_BELOW_THRESHOLD', 'disbursement-balance-threshold', {
          title: 'Hubtel disbursement balance is running low',
          message: 'The Hubtel Disbursement balance is below the alert level. Top it up before payouts start to queue.',
          data: { balancePesewas: balance, thresholdPesewas: threshold },
        });
      }
      return true;
    },
    shortfallPesewas: () => (balance === null ? 0 : Math.max(0, short - balance)),
    balancePesewas: () => balance,
  };
};

/** One question, one reading (withdrawal and bonus requests). */
export const disbursementCovers = (amountPesewas: number, reference: string, channel?: string | null) =>
  openBalanceGate().covers(amountPesewas, reference, channel);

/**
 * Read-only view for Finance and the Founder. A balance that cannot be read
 * comes back as null with `readable: false` (never a guess).
 */
export const getProviderBalances = async () => {
  const read = async (configured: boolean, fn: () => Promise<number>) => {
    if (!configured) return { configured: false, readable: false, balancePesewas: null as number | null };
    try {
      return { configured: true, readable: true, balancePesewas: (await fn()) as number | null };
    } catch (error) {
      console.error('Hubtel balance read failed:', describeError(error));
      return { configured: true, readable: false, balancePesewas: null as number | null };
    }
  };
  const [disbursement, collection] = await Promise.all([
    read(disbursementConfigured(), fetchDisbursementBalance),
    read(collectionConfigured(), fetchCollectionBalance),
  ]);
  const threshold = await hubtelSetting('payout.lowBalanceAlertPesewas', isCount, 0);
  return {
    currency: 'GHS',
    disbursement,
    collection,
    lowBalanceAlertPesewas: threshold,
    belowAlertLevel:
      disbursement.balancePesewas !== null && threshold > 0 && disbursement.balancePesewas < threshold,
    readAt: new Date().toISOString(),
  };
};
