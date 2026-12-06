// Hubtel request helpers (developers.hubtel.com, read 2026-11-12).
import config from '../config';

/** Hubtel rejects descriptions with special characters (code 2001). */
export const hubtelDescription = (text: string) =>
  text.replace(/[^A-Za-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Borla Borla';

/** MSISDN in the 233XXXXXXXXX form Hubtel expects ("+233..", "0..", "233.."). */
export const hubtelMsisdn = (phone: string | null | undefined) => {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('233')) return digits;
  if (digits.startsWith('0')) return `233${digits.slice(1)}`;
  return digits.length === 9 ? `233${digits}` : digits;
};

/** Case-insensitive field read (Hubtel mixes `Data`/`data`, `TransactionId`/`transactionId`). */
export const pick = (obj: unknown, ...keys: string[]): unknown => {
  if (!obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  for (const k of keys) {
    const hit = Object.keys(rec).find(x => x.toLowerCase() === k.toLowerCase());
    if (hit !== undefined && rec[hit] !== undefined && rec[hit] !== null) return rec[hit];
  }
  return undefined;
};

// ---- P1-MON-HUB (CD-116): environment switch, references, payout answers ----
// Source: developers.hubtel.com (read 2026-12-01).

export type HubtelEnv = 'sandbox' | 'production';
// P1-MON-HUB2 (CD-117): `refund-api` (Refund API), `trnf` (balance query and
// Collection -> Disbursement transfer) and `rnv` (MoMo wallet verification).
// Production calls to these three hosts need Borla's server IP on Hubtel's
// allowlist (403 `4030` otherwise).
export type HubtelService = 'payproxyapi' | 'smp' | 'smrsc' | 'api-txnstatus' | 'refund-api' | 'trnf' | 'rnv';

/** `HUBTEL_ENV=sandbox` selects Hubtel's sandbox; anything else is production. */
export const hubtelEnv = (raw: string | undefined = config.HUBTEL_ENV): HubtelEnv =>
  String(raw ?? '').trim().toLowerCase() === 'sandbox' ? 'sandbox' : 'production';

// Confirmed for `payproxyapi`, `api-txnstatus`, `smp`, `smrsc` and `refund-api`
// (the Refund OpenAPI spec names its sandbox server). `trnf` and `rnv` follow
// the same documented rule (first part of the production host); the testing
// page does not list them by name (PROVISIONAL, blockers.md "For Hubtel").
const SANDBOX_BASE = 'https://developers.hubtel.com/sandbox/v1';

/**
 * The only place a Hubtel payment host is written. Production:
 * `https://<service>.hubtel.com/<path>`; sandbox: the first part of the
 * production host becomes a path segment under the developer portal.
 */
export const hubtelUrl = (service: HubtelService, path: string, env: HubtelEnv = hubtelEnv()) => {
  const tail = path.replace(/^\/+/, '');
  return env === 'sandbox' ? `${SANDBOX_BASE}/${service}/${tail}` : `https://${service}.hubtel.com/${tail}`;
};

/** ClientReference limits: Online Checkout 32, Send Money 36; letters and digits only. */
export const HUBTEL_REFERENCE_MAX = { checkout: 32, payout: 36 } as const;
export type HubtelProduct = keyof typeof HUBTEL_REFERENCE_MAX;

export const isHubtelReference = (ref: string, product: HubtelProduct) =>
  /^[A-Za-z0-9]+$/.test(ref) && ref.length <= HUBTEL_REFERENCE_MAX[product];

/** Builds a ClientReference and refuses one Hubtel would reject (never trimmed silently). */
export const hubtelReference = (prefix: string, body: string, product: HubtelProduct) => {
  const ref = `${prefix}${body}`;
  if (!isHubtelReference(ref, product)) {
    throw new Error(`Invalid Hubtel ${product} reference (letters and digits, max ${HUBTEL_REFERENCE_MAX[product]})`);
  }
  return ref;
};

/**
 * What a Send Money answer means for the row that was sent.
 * - accepted: Hubtel took it (0001/0000); the callback or status check settles it.
 * - duplicate: the reference was already used; status-check that reference.
 * - insufficient_balance (4075), not_momo (3050), rejected: nothing was sent.
 * - unknown: timeout, network error, 5xx; the outcome is decided by a status check.
 * A duplicate or unknown answer is never followed by a new reference.
 */
export type PayoutOutcome =
  | 'accepted'
  | 'duplicate'
  | 'insufficient_balance'
  | 'not_momo'
  | 'rejected'
  | 'unknown';

export const classifyPayoutResponse = (httpStatus: number | undefined, body: unknown): PayoutOutcome => {
  const code = String(pick(body, 'ResponseCode') ?? '').trim();
  let text = '';
  try {
    text = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  } catch {
    text = '';
  }
  // Duplicate reference (docs/errors, read 2026-12-01): HTTP 400 `4000`
  // "Provided client reference already exists. Please check and try again.",
  // or `2001` with rule HT-S0001. A `4000` without that wording is a plain
  // validation error (rejected), never a duplicate.
  if ((code === '4000' && /already exists/i.test(text)) || (code === '2001' && /HT-S0001/i.test(text))) {
    return 'duplicate';
  }
  if (code === '4075') return 'insufficient_balance';
  if (code === '3050') return 'not_momo';
  if (code === '2001' || code === '4000') return 'rejected';
  if (code === '5000') return 'unknown';
  if (httpStatus === undefined) return 'unknown';
  if (httpStatus >= 200 && httpStatus < 300) return 'accepted';
  if (httpStatus >= 500 || httpStatus === 408 || httpStatus === 409 || httpStatus === 429) return 'unknown';
  if (httpStatus >= 400) return 'rejected';
  return 'unknown';
};

/**
 * A final payout failure code we act on by name. 4075 (balance too low) and
 * 3050 (not a MoMo wallet) can come at request time or later by callback
 * after an accepted `0001`; any other value is not named.
 */
export type PayoutFailureCode = '4075' | '3050';
export const payoutFailureCode = (raw: unknown): PayoutFailureCode | undefined => {
  const code = String(raw ?? '').trim();
  return code === '4075' || code === '3050' ? code : undefined;
};
export const payoutFailureReason = (code: PayoutFailureCode | undefined) =>
  code === '4075'
    ? 'Hubtel 4075: disbursement balance too low'
    : code === '3050'
      ? 'Hubtel 3050: number not registered for mobile money'
      : 'Hubtel reported the payout failed';

/**
 * P1-MON-HUB3 (sandbox, 2026-12-01): a payout status record that failed for a
 * low balance carries no code, only `Description: "Insufficient prepaid
 * balance."`. That exact text reads as 4075; any other description names
 * nothing.
 */
export const payoutFailureCodeOfDescription = (raw: unknown): PayoutFailureCode | undefined =>
  typeof raw === 'string' && /^insufficient prepaid balance\.?$/i.test(raw.trim()) ? '4075' : undefined;

/**
 * P1-MON-HUB3 (sandbox, 2026-12-01): the payout status answer for a reference
 * Hubtel has never seen is HTTP 400 `{ ResponseCode: "error", Data: "Your
 * status check did not match any records..." }`. Both parts must be present.
 */
export const isPayoutStatusNoRecordBody = (body: unknown) => {
  const code = pick(body, 'ResponseCode');
  const text = pick(body, 'Data');
  return (
    typeof code === 'string' &&
    code.trim().toLowerCase() === 'error' &&
    typeof text === 'string' &&
    /did not match any records/i.test(text)
  );
};

/** Payout status check: `ResponseCode` is "success" or "0000" when `Data` is valid. */
export const payoutStatusResponseOk = (responseCode: unknown) => {
  const code = String(responseCode ?? '').trim().toLowerCase();
  return code === 'success' || code === '0000';
};

/**
 * PROVISIONAL (CD-116): MoMo network from the number prefix, used only when a
 * customer refund has no saved channel. Number porting can make it wrong;
 * Hubtel then answers 3050 and Finance pays by hand.
 */
const CHANNEL_PREFIXES: Record<string, string[]> = {
  'mtn-gh': ['24', '25', '53', '54', '55', '59'],
  'vodafone-gh': ['20', '50'],
  'tigo-gh': ['26', '27', '56', '57'],
};
export const momoChannelOfMsisdn = (phone: string | null | undefined): string | null => {
  const msisdn = hubtelMsisdn(phone);
  if (!/^233\d{9}$/.test(msisdn)) return null;
  const prefix = msisdn.slice(3, 5);
  for (const [channel, list] of Object.entries(CHANNEL_PREFIXES)) {
    if (list.includes(prefix)) return channel;
  }
  return null;
};
