// P1-MON-HUB (CD-116): the one Send Money client (withdrawals, bonuses and
// refund payouts) and its status check. Source: developers.hubtel.com,
// Direct Send Money (read 2026-12-01).
//
// Rules kept here so every caller gets them:
// - the caller writes its pending row (unique reference) BEFORE calling send;
// - a timeout or a duplicate answer is never followed by a new reference: the
//   caller keeps the row pending and the status check on the same reference
//   decides;
// - nothing here changes a balance or a row.
import axios from 'axios';
import config from '../../config';
import {
  classifyPayoutResponse,
  hubtelUrl,
  isHubtelReference,
  isPayoutStatusNoRecordBody,
  payoutFailureCode,
  payoutFailureCodeOfDescription,
  PayoutFailureCode,
  payoutStatusResponseOk,
  PayoutOutcome,
  pick,
} from '../../utils/hubtel';
import { ghsToPesewas, pesewasToGhs } from '../../utils/money';
import { describeError, summariseProviderPayload } from '../../utils/safeLog';

export const HUBTEL_SEND_TIMEOUT_MS = 30_000;

const authHeader = () =>
  `Basic ${Buffer.from(`${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`).toString('base64')}`;

export type SendMoneyInput = {
  recipientName: string | null | undefined;
  /** 233XXXXXXXXX (see `hubtelMsisdn`). */
  msisdn: string;
  channel: string;
  amountPesewas: number;
  /** Full URL of our callback route. */
  callbackUrl: string;
  /** Already cleaned with `hubtelDescription`. */
  description: string;
  clientReference: string;
  customerEmail?: string | null;
};

export type SendMoneyResult = {
  outcome: PayoutOutcome;
  httpStatus?: number;
  responseCode?: string;
};

/** Sends once and classifies the answer; never throws for a provider answer. */
export const sendMoney = async (input: SendMoneyInput): Promise<SendMoneyResult> => {
  if (!Number.isSafeInteger(input.amountPesewas) || input.amountPesewas <= 0) {
    throw new Error('Send Money amount must be positive integer pesewas');
  }
  if (!isHubtelReference(input.clientReference, 'payout')) {
    throw new Error('Send Money reference must be letters and digits, max 36');
  }
  const payload = {
    RecipientName: input.recipientName || input.msisdn,
    RecipientMsisdn: input.msisdn,
    ...(input.customerEmail ? { CustomerEmail: input.customerEmail } : {}),
    Channel: input.channel,
    Amount: pesewasToGhs(input.amountPesewas), // Hubtel takes GHS, 2 decimals
    PrimaryCallbackURL: input.callbackUrl,
    Description: input.description,
    ClientReference: input.clientReference,
  };
  const url = hubtelUrl('smp', `api/merchants/${config.HUBTEL_PREPAID_ID}/send/mobilemoney`);
  try {
    const response = await axios.post(url, payload, {
      headers: { 'Content-Type': 'application/json', Authorization: authHeader() },
      timeout: HUBTEL_SEND_TIMEOUT_MS,
    });
    console.log('Send Money response:', summariseProviderPayload(response?.data));
    const code = pick(response?.data, 'ResponseCode');
    return {
      outcome: classifyPayoutResponse(response?.status ?? 200, response?.data),
      httpStatus: response?.status ?? 200,
      responseCode: code === undefined ? undefined : String(code),
    };
  } catch (error) {
    console.error('Send Money error:', describeError(error));
    const res = (error as { response?: { status?: number; data?: unknown } })?.response;
    const code = pick(res?.data, 'ResponseCode');
    return {
      outcome: classifyPayoutResponse(res?.status, res?.data),
      httpStatus: res?.status,
      responseCode: code === undefined ? undefined : String(code),
    };
  }
};

export type SendMoneyStatus = {
  /**
   * Hubtel's `transactionStatus`, lower-cased; '' = no usable answer. Hubtel
   * documents no full list: callers act on `success` and `failed` only, and
   * every other value keeps the payout pending (never failed).
   */
  status: string;
  /**
   * What the answer proves about our reference:
   * - `found`: Hubtel returned a record of it;
   * - `not_found`: Hubtel said explicitly that it has no such transaction
   *   (HTTP 404 with Hubtel's JSON body, HTTP 400 with the "did not match
   *   any records" body, or a code in `PAYOUT_STATUS_NOT_FOUND_CODES`);
   * - `unknown`: anything else (an error body, another reference, no data).
   * Only `not_found` may be read as "nothing was sent"; `unknown` never
   * releases a hold and never allows a second payment.
   */
  record: 'found' | 'not_found' | 'unknown';
  /**
   * 4075 / 3050 when the status record itself names it; also 4075 for a
   * `failed` record whose description is "Insufficient prepaid balance.".
   */
  failureCode?: PayoutFailureCode;
  transactionId?: string;
  feePesewas: number;
  /**
   * The amount Hubtel names for the payout: undefined = not in the record,
   * null = present but not a readable GHS amount. Callers settle only when it
   * is undefined or equals the amount of their own row (`payoutAmountMatches`).
   */
  amountPesewas?: number | null;
  /**
   * P1-MON-HUB6: Hubtel's `AmountDebited` (what left the Disbursement
   * balance), when the record carries a readable one. Used only to post the
   * real fee; never to decide whether a payout settles.
   */
  debitedPesewas?: number;
  responseCode?: string;
};

// GHS value of a provider record -> integer pesewas through the string parser
// (no float maths). undefined = absent, null = not a GHS amount (2 decimals).
const providerGhs = (value: unknown): number | null | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  try {
    return ghsToPesewas(value);
  } catch {
    return null;
  }
};

/** False when Hubtel names an amount that is not the amount of our row. */
export const payoutAmountMatches = (
  checked: Pick<SendMoneyStatus, 'amountPesewas'>,
  expectedPesewas: number,
) => checked.amountPesewas === undefined || checked.amountPesewas === expectedPesewas;

/**
 * ResponseCodes of a 2xx status answer that mean "no transaction with this
 * reference". Empty on purpose: Hubtel's answer for an unknown reference is
 * not documented and not yet seen in the sandbox (known-issues.md, Hubtel payouts). Add a
 * code here only after the sandbox test shows it.
 */
export const PAYOUT_STATUS_NOT_FOUND_CODES: readonly string[] = [];

/**
 * Send Money status check for one of OUR references. An answer whose
 * `ResponseCode` is not success/0000, or that names another reference, comes
 * back with an empty status (`record: 'unknown'`) so nothing settles on it.
 * HTTP 404 with Hubtel's JSON body (it must carry a `ResponseCode`), and HTTP 400 with the exact "did not match
 * any records" body (sandbox, 2026-12-01), are the explicit "no such
 * transaction" (`record: 'not_found'`); a 404 without Hubtel's body is
 * `unknown`.
 * Throws on every other transport or HTTP error (timeout, 5xx, any other 4xx).
 */
export const fetchSendMoneyStatus = async (clientReference: string): Promise<SendMoneyStatus> => {
  const url = hubtelUrl(
    'smrsc',
    `api/merchants/${config.HUBTEL_PREPAID_ID}/transactions/status?clientReference=${encodeURIComponent(clientReference)}`,
  );
  let response: { data?: unknown };
  try {
    response = await axios.get(url, {
      headers: { Authorization: authHeader() },
      timeout: HUBTEL_SEND_TIMEOUT_MS,
    });
  } catch (error) {
    const res = (error as { response?: { status?: number; data?: unknown } })?.response;
    if (res?.status === 404) {
      // A 404 also comes from a wrong merchant id, a changed route or a proxy.
      // It is "no such transaction" only when the body is Hubtel's own JSON
      // envelope with a ResponseCode; a bare 404, or a JSON 404 without one
      // (a gateway or framework error body), proves nothing.
      const body = res.data && typeof res.data === 'object' ? res.data : undefined;
      const code = body === undefined ? undefined : pick(body, 'ResponseCode');
      const envelope = code !== undefined && code !== null && String(code).trim() !== '';
      console.log(`Send Money status: HTTP 404 (${envelope ? 'no such transaction' : 'no Hubtel body, unknown'})`);
      return { status: '', record: envelope ? 'not_found' : 'unknown', feePesewas: 0 };
    }
    if (res?.status === 400 && isPayoutStatusNoRecordBody(res.data)) {
      console.log('Send Money status: HTTP 400 (no record of this reference)');
      return { status: '', record: 'not_found', feePesewas: 0, responseCode: 'error' };
    }
    throw error;
  }
  console.log('Send Money status:', summariseProviderPayload(response?.data));
  const responseCode = pick(response?.data, 'ResponseCode');
  const raw = pick(response?.data, 'Data');
  const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
  const base = {
    feePesewas: 0,
    responseCode: responseCode === undefined ? undefined : String(responseCode),
  };
  if (responseCode !== undefined && !payoutStatusResponseOk(responseCode)) {
    const explicit = PAYOUT_STATUS_NOT_FOUND_CODES.includes(String(responseCode).trim());
    return { status: '', record: explicit ? 'not_found' : 'unknown', ...base };
  }
  if (!data) return { status: '', record: 'unknown', ...base };
  const named = pick(data, 'ClientReference');
  if (typeof named === 'string' && named && named !== clientReference) {
    console.error('ALERT HUBTEL_STATUS_REFERENCE_MISMATCH', { clientReference });
    return { status: '', record: 'unknown', ...base };
  }
  const fees = providerGhs(pick(data, 'Fees', 'Charges'));
  if (fees === null) console.error('ALERT HUBTEL_STATUS_FEE_UNREADABLE', { clientReference });
  const amount = providerGhs(pick(data, 'Amount'));
  const debited = providerGhs(pick(data, 'AmountDebited'));
  const txId = pick(data, 'TransactionId');
  // The fee (`Fees`) is a separate field: `Amount` alone is compared with the
  // amount of our row.
  const status = String(pick(data, 'transactionStatus') ?? '').trim().toLowerCase();
  return {
    status,
    record: 'found',
    failureCode:
      payoutFailureCode(pick(data, 'ResponseCode')) ??
      (status === 'failed' ? payoutFailureCodeOfDescription(pick(data, 'Description')) : undefined),
    transactionId: typeof txId === 'string' && txId ? txId : undefined,
    feePesewas: typeof fees === 'number' && fees > 0 ? fees : 0,
    ...(amount === undefined ? {} : { amountPesewas: amount }),
    ...(typeof debited === 'number' && debited > 0 ? { debitedPesewas: debited } : {}),
    responseCode: base.responseCode,
  };
};

// ---- Founder alerts for payout exceptions ----
const lastMoneyAlertAt = new Map<string, number>();

/**
 * Logs `ALERT <name>` and tells the Founders, at most once per `key` and
 * `everyMs` on this instance. Never throws. The data must hold references and
 * pesewas only (no phone numbers, no provider payloads).
 */
export const alertPayoutException = async (
  name: string,
  key: string,
  note: { title: string; message: string; data: Record<string, unknown> },
  everyMs = 6 * 60 * 60_000,
) => {
  console.error(`ALERT ${name}`, note.data);
  const now = Date.now();
  const last = lastMoneyAlertAt.get(key);
  if (last !== undefined && now - last < everyMs) return;
  if (lastMoneyAlertAt.size > 2000) lastMoneyAlertAt.clear();
  lastMoneyAlertAt.set(key, now);
  try {
    const { founderIds } = await import('../supportCases/supportCase.safety');
    const { notificationService } = await import('../notifications/notification.service');
    const to = await founderIds();
    if (!to.length) return;
    await notificationService.createNotificationForUsers(to, {
      type: name.toLowerCase(),
      title: note.title,
      message: note.message,
      data: note.data,
    } as never);
  } catch (error) {
    console.error('Payout exception alert failed:', describeError(error));
  }
};

// ---- disbursement balance alert (no Balance API among our allowed products) ----
const ALERT_EVERY_MS = 30 * 60_000;
let lastBalanceAlertAt = 0;

/** Founders are told (at most every 30 minutes per instance); never throws. */
export const alertDisbursementBalanceLow = async (clientReference: string) => {
  console.error('ALERT HUBTEL_DISBURSEMENT_BALANCE_LOW', { clientReference });
  const now = Date.now();
  if (now - lastBalanceAlertAt < ALERT_EVERY_MS) return;
  lastBalanceAlertAt = now;
  try {
    // Lazy imports: both modules reach back into payments.
    const { founderIds } = await import('../supportCases/supportCase.safety');
    const { notificationService } = await import('../notifications/notification.service');
    const to = await founderIds();
    if (!to.length) return;
    await notificationService.createNotificationForUsers(to, {
      type: 'hubtel_disbursement_balance_low',
      title: 'Hubtel disbursement balance is too low',
      message:
        'Hubtel refused a payout because the Disbursement account balance is too low (4075). Top it up from the Hubtel portal; riders can then withdraw again.',
      data: { clientReference },
    } as never);
  } catch (error) {
    console.error('Disbursement balance alert failed:', describeError(error));
  }
};
