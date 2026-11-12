// P1-MON-1: money is integer minor units (pesewas, GHS 1 = 100) with a
// currency. No float arithmetic on money: amounts from requests or legacy
// float fields are converted once, via their decimal string, to pesewas.

export const DEFAULT_CURRENCY = 'GHS';
export type Currency = typeof DEFAULT_CURRENCY;

export interface Money {
  amountPesewas: number;
  currency: Currency;
}

/** Throws unless `value` is a safe integer (optionally >= 0). */
export const assertPesewas = (value: number, label = 'amount', allowNegative = false) => {
  if (!Number.isSafeInteger(value) || (!allowNegative && value < 0)) {
    throw new Error(`${label} must be an integer number of pesewas`);
  }
  return value;
};

/**
 * Converts a GHS amount (number or decimal string, at most 2 decimals) to
 * pesewas without float multiplication. 12.5 -> 1250, "40" -> 4000.
 * Throws on more than two decimals, NaN or non-finite values.
 */
export const ghsToPesewas = (value: number | string): number => {
  const text = typeof value === 'number' ? numberToPlainString(value) : value.trim();
  const match = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) throw new Error(`Invalid GHS amount: ${String(value)}`);
  const [, sign, whole, frac = ''] = match;
  const pesewas = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return assertPesewas(sign ? -pesewas : pesewas, 'amount', true);
};

/**
 * Legacy float fields (Booking.price, Transaction.amount) may carry binary
 * noise such as 39.99999999. They are rounded to the nearest pesewa once, here,
 * and only for reading old rows; new code stores pesewas.
 */
export const legacyFloatToPesewas = (value: number | null | undefined): number => {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return 0;
  return Math.round(Number(value) * 100);
};

/** Display/legacy mirror only: pesewas -> GHS number. Never compute with it. */
export const pesewasToGhs = (pesewas: number): number => assertPesewas(pesewas, 'amount', true) / 100;

/** "GHS 40.00" */
export const formatGhs = (pesewas: number, currency: string = DEFAULT_CURRENCY) => {
  const negative = pesewas < 0;
  const abs = Math.abs(pesewas);
  const text = `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
  return `${negative ? '-' : ''}${currency} ${text}`;
};

/** round(numerator / denominator), halves away from zero, integers only. */
export const divRoundHalfUp = (numerator: number, denominator: number): number => {
  if (denominator <= 0) throw new Error('denominator must be positive');
  const negative = numerator < 0;
  const n = Math.abs(numerator);
  const q = Math.floor((2 * n + denominator) / (2 * denominator));
  return negative ? -q : q;
};

/** basisPoints of amount, rounded half-up to the pesewa (2500 bp = 25%). */
export const percentOf = (amountPesewas: number, basisPoints: number) =>
  divRoundHalfUp(assertPesewas(amountPesewas) * basisPoints, 10_000);

export interface JobSplit {
  grossPesewas: number; // final approved price, tax-inclusive (CD-51)
  taxPesewas: number;
  netPesewas: number; // price before tax
  commissionPesewas: number; // Borla share of the pre-tax price
  riderSharePesewas: number; // remainder of the pre-tax price
  commissionBps: number;
  taxBps: number;
}

/**
 * CD-01, CD-33, CD-51: the price is tax-inclusive; tax = gross x t/(1+t);
 * commission = rate x (gross - tax), half-up to the pesewa; the rider gets the
 * remainder of the pre-tax price. With tax 0% (CD-68) net = gross.
 */
export const splitJobPrice = (
  grossPesewas: number,
  commissionBps: number,
  taxBps = 0,
): JobSplit => {
  assertPesewas(grossPesewas, 'price');
  const taxPesewas = taxBps > 0 ? divRoundHalfUp(grossPesewas * taxBps, 10_000 + taxBps) : 0;
  const netPesewas = grossPesewas - taxPesewas;
  const commissionPesewas = percentOf(netPesewas, commissionBps);
  return {
    grossPesewas,
    taxPesewas,
    netPesewas,
    commissionPesewas,
    riderSharePesewas: netPesewas - commissionPesewas,
    commissionBps,
    taxBps,
  };
};

// Number -> plain decimal string without exponent (1e-7 -> "0.0000001").
const numberToPlainString = (n: number) => {
  if (!Number.isFinite(n)) return 'NaN';
  const s = String(n);
  if (!/e/i.test(s)) return s;
  return n.toFixed(20).replace(/0+$/, '').replace(/\.$/, '');
};
