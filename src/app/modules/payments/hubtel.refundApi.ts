// P1-MON-HUB2 (CD-117): the Hubtel Refund API client. Source:
// developers.hubtel.com (Refund API + openapi/v1/refunds.json, read 2026-12-01).
//
// POST refund-api `/refund/{Collection_Account_Number}/order/{orderId}` with
// `{ callbackUrl }`. It refunds a completed mobile money payment IN FULL,
// within 45 days, order amount of at least GHS 1. The answer only says whether
// Hubtel took the request; the refund is completed elsewhere, by the status
// check of the original payment (`Refunded`). Nothing here changes a row.
import axios from 'axios';
import config from '../../config';
import { hubtelUrl, pick } from '../../utils/hubtel';
import { describeError, summariseProviderPayload } from '../../utils/safeLog';

export const HUBTEL_REFUND_TIMEOUT_MS = 30_000;

/**
 * What a Refund API answer means for the refund that was requested.
 * - pending (0001 / HTTP 202, also a 2xx 0000): Hubtel took it.
 * - already_processing (4515 / HTTP 423): an earlier request for the same
 *   order is in progress. Never sent again.
 * - not_found (3000, 4040): Hubtel has no order / no completed payment with
 *   that id. Nothing was refunded.
 * - nothing_left (4000 "Refund amount must be between 0.01 and 0."): Hubtel
 *   has nothing left to refund on the order, so it may already be refunded.
 *   Never asked again; only the payment's status check settles it.
 * - too_small (4000 for an order under GHS 1): nothing was refunded. Hubtel
 *   uses 4000 for other validation errors too, so it counts only when the
 *   amount we asked for is under GHS 1 or the message says so; any other 4000
 *   is `rejected` (Finance).
 * - not_eligible (4509): Hubtel will not refund this order through the API.
 * - rejected: any other clear refusal (401 keys, 403 address not allowed, 4xx).
 * - unknown: timeout, network error, 5xx. The refund may have been taken.
 */
export type RefundApiOutcome =
  | 'pending'
  | 'already_processing'
  | 'not_found'
  | 'nothing_left'
  | 'too_small'
  | 'not_eligible'
  | 'rejected'
  | 'unknown';

const UNDER_ONE_CEDI = /\b(less than|under|below|minimum|at least)\b[^.]{0,40}(\b1(\.0{1,2})?\b|\bone\b)/i;
// "Refund amount must be between 0.01 and 0.": the upper bound is zero.
const REFUND_RANGE = /refund amount must be between\s+\d+(?:\.\d+)?\s+and\s+(\d+(?:\.\d+)?)/i;
const nothingLeftToRefund = (message: string) => {
  const upper = REFUND_RANGE.exec(message)?.[1];
  return upper !== undefined && /^0+(\.0+)?$/.test(upper);
};
const messageOf = (body: unknown) => {
  const m = pick(body, 'Message');
  return typeof m === 'string' ? m : '';
};

export const classifyRefundApiResponse = (
  httpStatus: number | undefined,
  body: unknown,
  amountPesewas?: number,
): RefundApiOutcome => {
  const code = String(pick(body, 'ResponseCode') ?? '').trim();
  if (code === '0001' || code === '0000') return 'pending';
  if (code === '4515' || httpStatus === 423) return 'already_processing';
  if (code === '3000' || code === '4040') return 'not_found';
  if (code === '4000') {
    if (nothingLeftToRefund(messageOf(body))) return 'nothing_left';
    const small = (typeof amountPesewas === 'number' && amountPesewas < 100) || UNDER_ONE_CEDI.test(messageOf(body));
    return small ? 'too_small' : 'rejected';
  }
  if (code === '4509') return 'not_eligible';
  if (httpStatus === undefined) return 'unknown';
  if (httpStatus === 202) return 'pending';
  if (httpStatus >= 500 || httpStatus === 408 || httpStatus === 409 || httpStatus === 429) return 'unknown';
  if (httpStatus >= 400) return 'rejected';
  // A 2xx without a known code: Hubtel answered but did not say what it did.
  return 'unknown';
};

export type RefundApiResult = {
  outcome: RefundApiOutcome;
  httpStatus?: number;
  responseCode?: string;
  /** Hubtel's own message, cut to 160 characters (shown to Finance). */
  message?: string;
};

export const refundApiConfigured = () =>
  Boolean(config.HUBTEL_API_ID && config.HUBTEL_API_KEY && config.HUBTEL_POS_ID);

/** Hubtel order ids are letters and digits (32 hex in the docs). */
export const isHubtelOrderId = (id: unknown): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(id);

/** Asks once and classifies the answer; never throws for a provider answer. */
export const requestHubtelRefund = async (orderId: string, amountPesewas?: number): Promise<RefundApiResult> => {
  if (!isHubtelOrderId(orderId)) throw new Error('Refund API order id is not valid');
  if (!refundApiConfigured()) throw new Error('Refund API is not configured');
  const url = hubtelUrl('refund-api', `refund/${config.HUBTEL_POS_ID}/order/${encodeURIComponent(orderId)}`);
  const auth = Buffer.from(`${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`).toString('base64');
  const result = (status: number | undefined, data: unknown): RefundApiResult => {
    const code = pick(data, 'ResponseCode');
    return {
      outcome: classifyRefundApiResponse(status, data, amountPesewas),
      httpStatus: status,
      responseCode: code === undefined ? undefined : String(code),
      message: messageOf(data).replace(/\s+/g, ' ').trim().slice(0, 160) || undefined,
    };
  };
  try {
    const response = await axios.post(
      url,
      { callbackUrl: `${config.server_url}/api/v1/payments/refund-callback` },
      {
        headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
        timeout: HUBTEL_REFUND_TIMEOUT_MS,
      },
    );
    console.log('Refund API response:', summariseProviderPayload(response?.data));
    return result(response?.status ?? 200, response?.data);
  } catch (error) {
    console.error('Refund API error:', describeError(error));
    const res = (error as { response?: { status?: number; data?: unknown } })?.response;
    return result(res?.status, res?.data);
  }
};
