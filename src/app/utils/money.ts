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

// P1-TAX-1 (CD-115): tax is added ON TOP of the service price. Three lines on
// the same base (the pre-tax subtotal), each rounded half-up to the pesewa;
// total = subtotal + the sum of the lines. The MoMo fee is not taxed.
export interface TaxRates {
  vatBps: number;
  nhilBps: number;
  getFundBps: number;
}

export interface TaxBreakdown extends TaxRates {
  subtotalPesewas: number; // service price before tax
  vatPesewas: number;
  nhilPesewas: number;
  getFundPesewas: number;
  taxPesewas: number; // vat + nhil + getFund
  totalPesewas: number; // subtotal + tax (what the customer owes, before any MoMo fee)
}

export const ZERO_TAX_RATES: TaxRates = { vatBps: 0, nhilBps: 0, getFundBps: 0 };

const assertBps = (bps: number, label: string) => {
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10_000) {
    throw new Error(`${label} must be integer basis points between 0 and 10000`);
  }
  return bps;
};

/** CD-115: subtotal + VAT + NHIL + GETFund, each line half-up to the pesewa. */
export const taxOnTop = (subtotalPesewas: number, rates: TaxRates): TaxBreakdown => {
  assertPesewas(subtotalPesewas, 'subtotal');
  const vatBps = assertBps(rates.vatBps, 'vatBps');
  const nhilBps = assertBps(rates.nhilBps, 'nhilBps');
  const getFundBps = assertBps(rates.getFundBps, 'getFundBps');
  const vatPesewas = percentOf(subtotalPesewas, vatBps);
  const nhilPesewas = percentOf(subtotalPesewas, nhilBps);
  const getFundPesewas = percentOf(subtotalPesewas, getFundBps);
  const taxPesewas = vatPesewas + nhilPesewas + getFundPesewas;
  return {
    subtotalPesewas,
    vatBps,
    nhilBps,
    getFundBps,
    vatPesewas,
    nhilPesewas,
    getFundPesewas,
    taxPesewas,
    totalPesewas: assertPesewas(subtotalPesewas + taxPesewas, 'total'),
  };
};

export interface JobSplit {
  // What the customer owes for the job before any MoMo fee: subtotal + tax
  // (CD-115). For a legacy tax-inclusive job (CD-51) it is the stored price.
  grossPesewas: number;
  taxPesewas: number;
  netPesewas: number; // price before tax (= subtotalPesewas)
  commissionPesewas: number; // Borla share of the pre-tax price
  riderSharePesewas: number; // remainder of the pre-tax price
  commissionBps: number;
  taxBps: number; // sum of the tax rates (legacy: the single inclusive rate)
  /** 'on_top' (CD-115) or 'inclusive' (legacy CD-51 rows, kept as stored). */
  taxBasis: 'on_top' | 'inclusive';
  subtotalPesewas: number;
  vatPesewas: number;
  nhilPesewas: number;
  getFundPesewas: number;
  totalPesewas: number; // = grossPesewas
  vatBps: number;
  nhilBps: number;
  getFundBps: number;
}

/**
 * CD-115 + CD-33: tax on top of `subtotalPesewas`; commission = rate x the
 * pre-tax subtotal, half-up; the rider gets the rest of the subtotal. The tax
 * is a liability, never revenue or rider earnings. GHS 40 at 25% / 20% tax:
 * commission 10.00, rider 30.00, tax 8.00, total 48.00.
 */
export const splitJobOnTop = (
  subtotalPesewas: number,
  commissionBps: number,
  rates: TaxRates,
): JobSplit => {
  const t = taxOnTop(subtotalPesewas, rates);
  const commissionPesewas = percentOf(subtotalPesewas, commissionBps);
  return {
    grossPesewas: t.totalPesewas,
    taxPesewas: t.taxPesewas,
    netPesewas: subtotalPesewas,
    commissionPesewas,
    riderSharePesewas: subtotalPesewas - commissionPesewas,
    commissionBps,
    taxBps: t.vatBps + t.nhilBps + t.getFundBps,
    taxBasis: 'on_top',
    subtotalPesewas,
    vatPesewas: t.vatPesewas,
    nhilPesewas: t.nhilPesewas,
    getFundPesewas: t.getFundPesewas,
    totalPesewas: t.totalPesewas,
    vatBps: t.vatBps,
    nhilBps: t.nhilBps,
    getFundBps: t.getFundBps,
  };
};

/**
 * LEGACY (CD-51, superseded by CD-115): a tax-inclusive price; tax = gross x
 * t/(1+t); commission = rate x (gross - tax), half-up. Used only for jobs
 * quoted before P1-TAX-1 so their stored numbers never change. The single
 * inclusive tax is reported as one line (VAT) in the breakdown.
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
    taxBasis: 'inclusive',
    subtotalPesewas: netPesewas,
    vatPesewas: taxPesewas,
    nhilPesewas: 0,
    getFundPesewas: 0,
    totalPesewas: grossPesewas,
    vatBps: taxBps,
    nhilBps: 0,
    getFundBps: 0,
  };
};

/** The public breakdown fields every price response carries (P1-TAX-1). */
export const priceBreakdownOf = (s: {
  subtotalPesewas: number;
  vatPesewas: number;
  nhilPesewas: number;
  getFundPesewas: number;
  taxPesewas: number;
  totalPesewas: number;
  vatBps: number;
  nhilBps: number;
  getFundBps: number;
}) => ({
  subtotalPesewas: s.subtotalPesewas,
  vatPesewas: s.vatPesewas,
  nhilPesewas: s.nhilPesewas,
  getFundPesewas: s.getFundPesewas,
  taxPesewas: s.taxPesewas,
  totalPesewas: s.totalPesewas,
  vatBps: s.vatBps,
  nhilBps: s.nhilBps,
  getFundBps: s.getFundBps,
});
export type PriceBreakdown = ReturnType<typeof priceBreakdownOf>;

// Number -> plain decimal string without exponent (1e-7 -> "0.0000001").
const numberToPlainString = (n: number) => {
  if (!Number.isFinite(n)) return 'NaN';
  const s = String(n);
  if (!/e/i.test(s)) return s;
  return n.toFixed(20).replace(/0+$/, '').replace(/\.$/, '');
};
