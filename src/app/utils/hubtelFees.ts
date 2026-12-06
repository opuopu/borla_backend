// P1-MON-HUB5: Hubtel's published service fees, as an ESTIMATE.
//
// Source: https://explore.hubtel.com/legal/service-fees/ (read 2026-12-01).
// When Hubtel changes its schedule, change the tables here and the read date.
//
// The result is used for display (checkout fee line) and for pre-checks (the
// Disbursement balance check). It is never posted to the ledger: the ledger
// keeps using the fee Hubtel reports for the transaction itself (`Charges`,
// `AmountDebited`, `Fees`, `charges`).
//
// Integer pesewas only. A percent fee is rounded half-up to the pesewa.
import { assertPesewas, divRoundHalfUp } from './money';

export const HUBTEL_FEES_SOURCE = 'https://explore.hubtel.com/legal/service-fees/';
export const HUBTEL_FEES_READ_ON = '2026-12-01';

export type HubtelFeeKind = 'send' | 'receive_consumer' | 'receive_business';
export type HubtelFeeChannel = 'mtn' | 'telecel' | 'at' | 'gmoney' | 'ghqr' | 'card' | 'bank';

/** One band: principal up to `upToPesewas` (inclusive) costs a flat fee or a percent. */
export type HubtelFeeBand =
  | { upToPesewas: number; flatPesewas: number }
  | { upToPesewas: number; basisPoints: number };

// Send Money (MTN, AT, bank). Bands are the principal in GHS:
// 0.01-1.00: 0.01 | 1.01-10.00: 0.10 | 10.01-50.00: 0.50 | 50.01-500.00: 1%
// | 500.01-1000.00: 5.00 | 1000.01-30000.00: 10.00
export const HUBTEL_SEND_BANDS: readonly HubtelFeeBand[] = [
  { upToPesewas: 100, flatPesewas: 1 },
  { upToPesewas: 1_000, flatPesewas: 10 },
  { upToPesewas: 5_000, flatPesewas: 50 },
  { upToPesewas: 50_000, basisPoints: 100 },
  { upToPesewas: 100_000, flatPesewas: 500 },
  { upToPesewas: 3_000_000, flatPesewas: 1_000 },
];

// Send Money to Telecel: the same, but the top band (1000.01-30000.00) is 17.50.
export const HUBTEL_SEND_BANDS_TELECEL: readonly HubtelFeeBand[] = [
  ...HUBTEL_SEND_BANDS.slice(0, -1),
  { upToPesewas: 3_000_000, flatPesewas: 1_750 },
];

// Receive Money, consumer pays (fee added on top), MTN:
// 0.01-1: 0.01 | 1.01-10: 0.10 | 10.01-50: 0.50 | 50.01-2000: 1% | 2000.01-100000: 20.00
export const HUBTEL_RECEIVE_CONSUMER_BANDS_MTN: readonly HubtelFeeBand[] = [
  { upToPesewas: 100, flatPesewas: 1 },
  { upToPesewas: 1_000, flatPesewas: 10 },
  { upToPesewas: 5_000, flatPesewas: 50 },
  { upToPesewas: 200_000, basisPoints: 100 },
  { upToPesewas: 10_000_000, flatPesewas: 2_000 },
];

// Receive Money, consumer pays, Telecel, AT, G-money and GHQR: the same, but
// 1% applies to 50.01-1000 and above that the fee is 10.00.
export const HUBTEL_RECEIVE_CONSUMER_BANDS_OTHER: readonly HubtelFeeBand[] = [
  { upToPesewas: 100, flatPesewas: 1 },
  { upToPesewas: 1_000, flatPesewas: 10 },
  { upToPesewas: 5_000, flatPesewas: 50 },
  { upToPesewas: 100_000, basisPoints: 100 },
  { upToPesewas: 10_000_000, flatPesewas: 1_000 },
];

// Receive Money, consumer pays, card-not-present Visa/Mastercard: 1%.
export const HUBTEL_RECEIVE_CONSUMER_CARD_BPS = 100;

// Receive Money, business pays (percent of the principal, no bands).
export const HUBTEL_RECEIVE_BUSINESS_BPS: Readonly<Partial<Record<HubtelFeeChannel, number>>> = {
  mtn: 195,
  telecel: 195,
  at: 250,
  card: 195,
};

/** The table used when the channel is unknown or has no published row. */
export const HUBTEL_FEE_FALLBACK_CHANNEL: HubtelFeeChannel = 'mtn';

/**
 * Maps the channel names used in this code base and by Hubtel (`mtn-gh`,
 * `vodafone-gh`, `tigo-gh`, `cardnotpresent-visa`, ...) to a fee channel.
 * Null = not recognised.
 */
export const hubtelFeeChannelOf = (channel: unknown): HubtelFeeChannel | null => {
  if (typeof channel !== 'string') return null;
  const c = channel.trim().toLowerCase();
  if (!c) return null;
  if (c.includes('visa') || c.includes('mastercard') || c.includes('card')) return 'card';
  if (c.includes('ghqr')) return 'ghqr';
  if (c.includes('g-money') || c.includes('gmoney')) return 'gmoney';
  if (c.includes('mtn')) return 'mtn';
  if (c.includes('vodafone') || c.includes('telecel')) return 'telecel';
  if (c.includes('tigo') || c.includes('airtel') || c === 'at' || c === 'at-gh') return 'at';
  if (c.includes('bank')) return 'bank';
  return null;
};

const feeOfBands = (bands: readonly HubtelFeeBand[], amountPesewas: number): number => {
  // Above the last published band Hubtel names no fee: the top band is used.
  const band = bands.find(b => amountPesewas <= b.upToPesewas) ?? bands[bands.length - 1];
  return 'flatPesewas' in band ? band.flatPesewas : divRoundHalfUp(amountPesewas * band.basisPoints, 10_000);
};

/**
 * Estimated Hubtel fee in pesewas for `amountPesewas` (the principal).
 *
 * - `send`: Send Money, fee ON TOP of the principal (percent band =
 *   principal x p). This is the `payout.feeMode` = on_top reading (the sandbox:
 *   AmountDebited = Amount + Charges). Hubtel's fee page, the source of truth
 *   (owner, 2026-12-01), takes the fee OUT of the principal: for that reading
 *   use `sendGrossUpPesewas` / `sendNetOfPrincipalPesewas` below.
 * - `receive_consumer`: the customer pays the fee on top of the principal.
 * - `receive_business`: the business pays a percent of the principal.
 *
 * An unknown channel, or one with no published row for the kind, uses the
 * MTN table. Zero or less costs nothing.
 */
export const hubtelFeePesewas = (kind: HubtelFeeKind, channel: unknown, amountPesewas: number): number => {
  assertPesewas(amountPesewas, 'amount', true);
  if (amountPesewas <= 0) return 0;
  const ch = hubtelFeeChannelOf(channel) ?? HUBTEL_FEE_FALLBACK_CHANNEL;
  if (kind === 'send') {
    return feeOfBands(ch === 'telecel' ? HUBTEL_SEND_BANDS_TELECEL : HUBTEL_SEND_BANDS, amountPesewas);
  }
  if (kind === 'receive_consumer') {
    if (ch === 'card') return divRoundHalfUp(amountPesewas * HUBTEL_RECEIVE_CONSUMER_CARD_BPS, 10_000);
    const other = ch === 'telecel' || ch === 'at' || ch === 'gmoney' || ch === 'ghqr';
    return feeOfBands(other ? HUBTEL_RECEIVE_CONSUMER_BANDS_OTHER : HUBTEL_RECEIVE_CONSUMER_BANDS_MTN, amountPesewas);
  }
  const bps = HUBTEL_RECEIVE_BUSINESS_BPS[ch] ?? (HUBTEL_RECEIVE_BUSINESS_BPS[HUBTEL_FEE_FALLBACK_CHANNEL] as number);
  return divRoundHalfUp(amountPesewas * bps, 10_000);
};

// ---- P1-MON-HUB6: Send Money fee taken out of the principal (fee page) ----
//
// Setting `payout.feeMode`: from_principal = the fee page (default, owner
// 2026-12-01); on_top = the fee is added to the amount (sandbox behaviour).
export type PayoutFeeMode = 'from_principal' | 'on_top';
export const PAYOUT_FEE_MODE_DEFAULT: PayoutFeeMode = 'from_principal';
export const isPayoutFeeMode = (v: unknown): v is PayoutFeeMode => v === 'from_principal' || v === 'on_top';
//
// Fee page: flat band = "Hubtel subtracts the Fee Amount from Principal Amount
// before sending funds"; percent band = send amount = principal / (1 + p).
// The principal is the `Amount` of the request and it picks the band.

const sendBandsOf = (channel: unknown) =>
  (hubtelFeeChannelOf(channel) ?? HUBTEL_FEE_FALLBACK_CHANNEL) === 'telecel'
    ? HUBTEL_SEND_BANDS_TELECEL
    : HUBTEL_SEND_BANDS;

// What reaches the recipient from `principal` in one band. The percent result
// is rounded DOWN: Hubtel's rounding is not published, so the recipient's
// worst case is assumed.
// Integer floor division (no float quotient).
const floorDiv = (n: number, d: number) => (n - (n % d)) / d;

const netOfBand = (band: HubtelFeeBand, principalPesewas: number) =>
  'flatPesewas' in band
    ? Math.max(0, principalPesewas - band.flatPesewas)
    : floorDiv(principalPesewas * 10_000, 10_000 + band.basisPoints);

/**
 * Estimated amount the recipient gets when `principalPesewas` is sent and
 * Hubtel takes its fee out of it. Above the last band the top band is used.
 */
export const sendNetOfPrincipalPesewas = (channel: unknown, principalPesewas: number): number => {
  assertPesewas(principalPesewas, 'principal');
  if (principalPesewas <= 0) return 0;
  const bands = sendBandsOf(channel);
  const band = bands.find(b => principalPesewas <= b.upToPesewas) ?? bands[bands.length - 1];
  return netOfBand(band, principalPesewas);
};

/**
 * The smallest principal to send so that the recipient gets at least
 * `netPesewas` after Hubtel takes its fee out of the principal.
 *
 * The band is the band of the PRINCIPAL, and adding the fee can move the
 * principal over a band edge (net 50.00 needs 50.50, which is in the 1% band;
 * net 495.05 cannot be reached in the 1% band at all and needs 500.05 with
 * the flat 5.00). So each band is tried from the lowest: the principal that
 * nets the amount in that band is accepted only if it lies inside that band.
 * The result is therefore stable (its own band gives the net) and minimal.
 * A percent principal is rounded up, so the recipient is never short.
 */
export const sendGrossUpPesewas = (
  channel: unknown,
  netPesewas: number,
): { grossPesewas: number; feePesewas: number } => {
  assertPesewas(netPesewas, 'amount');
  if (netPesewas <= 0) return { grossPesewas: 0, feePesewas: 0 };
  const bands = sendBandsOf(channel);
  let lower = 1;
  for (let i = 0; i < bands.length; i++) {
    const band = bands[i];
    let gross =
      'flatPesewas' in band
        ? netPesewas + band.flatPesewas
        : floorDiv(netPesewas * (10_000 + band.basisPoints) + 9_999, 10_000);
    if (gross < lower) gross = lower;
    while (netOfBand(band, gross) < netPesewas) gross++;
    if (i === bands.length - 1 || gross <= band.upToPesewas) {
      return { grossPesewas: gross, feePesewas: gross - netPesewas };
    }
    lower = band.upToPesewas + 1;
  }
  /* istanbul ignore next: the loop always returns in the last band */
  throw new Error('no Send Money fee band');
};
