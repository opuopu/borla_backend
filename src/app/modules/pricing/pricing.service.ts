import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { emitToUser } from '../../utils/socket';
import { runAfterResponse } from '../../utils/afterResponse';
import { sendJobNotices } from '../bookings/booking.notify';
import type { NoticeEvent } from '../bookings/booking.notices';
import { TaxBreakdown, TaxRates, ZERO_TAX_RATES, priceBreakdownOf, taxOnTop } from '../../utils/money';
import { settingsServices } from '../settings/settings.service';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import {
  recordJobEvent,
  transactionWithRetry,
} from '../jobEvents/jobEvent.service';

// P1-PRC-1: price book v1. Household price = standard bags x the standard bag
// price (CD-09, CD-30): no distance charge in the zone, weight only as the
// limit that makes a revised quotation expected. Small/Medium bands (CD-31)
// are inactive and not offered. Integer pesewas only.
//
// Provisional decisions (user 2026-11-12, pending client confirmation):
// - a revised quote re-counts the job in standard-bag equivalents at the
//   unit price of the quote in force; the customer accepts or rejects it;
// - a rejected, withdrawn or lapsed revised quote leaves the original quote;
// - pricing.maxBagsPerJob (default 10) caps automatic pricing;
// - pricing.revisedQuoteTimeoutMinutes (default 15): an unanswered revised
//   quote lapses so the job is never stuck;
// - legacy app bookings: each binQuantity unit is one standard bag.

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

// P1-TAX-1 (CD-115): totalPesewas = subtotal (bags x unit price) + VAT + NHIL
// + GETFund, each line half-up. The rates are fixed on the quote.
export type PriceQuote = TaxBreakdown & {
  bagCount: number;
  unitPricePesewas: number;
  currency: 'GHS';
  priceVersion: number | null;
  maxBagsPerJob: number;
  maxWeightPerBagKg: number;
};

/** P1-TAX-1 (CD-115): the three tax rates in force now (uncached, money rule). */
export const resolveTaxRates = async (): Promise<TaxRates> => {
  const [vat, nhil, getFund] = await Promise.all([
    settingsServices.resolveSetting('tax.vatBasisPoints'),
    settingsServices.resolveSetting('tax.nhilBasisPoints'),
    settingsServices.resolveSetting('tax.getFundBasisPoints'),
  ]);
  return {
    vatBps: vat.value as number,
    nhilBps: nhil.value as number,
    getFundBps: getFund.value as number,
  };
};

/** Stamped tax rates of a quote, or null for a legacy (tax-inclusive) quote. */
export const stampedTaxRates = (q: {
  subtotalPesewas?: number | null;
  vatBps?: number | null;
  nhilBps?: number | null;
  getFundBps?: number | null;
}): TaxRates | null =>
  typeof q.subtotalPesewas === 'number'
    ? { vatBps: q.vatBps ?? 0, nhilBps: q.nhilBps ?? 0, getFundBps: q.getFundBps ?? 0 }
    : null;

/** JobQuote columns for a quote's breakdown (P1-TAX-1). */
export const quoteTaxFields = (q: TaxBreakdown) => ({
  subtotalPesewas: q.subtotalPesewas,
  vatBps: q.vatBps,
  nhilBps: q.nhilBps,
  getFundBps: q.getFundBps,
  vatPesewas: q.vatPesewas,
  nhilPesewas: q.nhilPesewas,
  getFundPesewas: q.getFundPesewas,
  taxPesewas: q.taxPesewas,
  taxBps: q.vatBps + q.nhilBps + q.getFundBps,
});

/**
 * P1-TAX-1: the receipt lines of a job (before any MoMo fee). A legacy job
 * without stored lines shows its price as the subtotal with no tax (its tax
 * was 0% inclusive). Null when the job has no integer price.
 */
export type JobPriceBreakdown = {
  subtotalPesewas: number;
  vatPesewas: number;
  nhilPesewas: number;
  getFundPesewas: number;
  taxPesewas: number;
  totalPesewas: number;
  /** Rates from the quote (label "VAT 15%"); absent on legacy jobs. */
  vatBps?: number;
  nhilBps?: number;
  getFundBps?: number;
};

export const bookingPriceBreakdown = (
  b: {
    pricePesewas?: number | null;
    subtotalPesewas?: number | null;
    vatPesewas?: number | null;
    nhilPesewas?: number | null;
    getFundPesewas?: number | null;
    taxPesewas?: number | null;
  },
  quote?: Parameters<typeof stampedTaxRates>[0] | null,
): JobPriceBreakdown | null => {
  if (typeof b.pricePesewas !== 'number') return null;
  if (typeof b.subtotalPesewas !== 'number') {
    return {
      subtotalPesewas: b.pricePesewas,
      vatPesewas: 0,
      nhilPesewas: 0,
      getFundPesewas: 0,
      taxPesewas: 0,
      totalPesewas: b.pricePesewas,
    };
  }
  const rates = quote ? stampedTaxRates(quote) : null;
  return {
    subtotalPesewas: b.subtotalPesewas,
    vatPesewas: b.vatPesewas ?? 0,
    nhilPesewas: b.nhilPesewas ?? 0,
    getFundPesewas: b.getFundPesewas ?? 0,
    taxPesewas: b.taxPesewas ?? 0,
    totalPesewas: b.pricePesewas,
    ...(rates ?? {}),
  };
};

/** Tax rates of a booking's quote in force (null when none / legacy). */
export const quoteTaxRatesOf = async (quoteId: unknown) => {
  const id =
    typeof quoteId === 'string'
      ? quoteId
      : quoteId && typeof quoteId === 'object' && typeof (quoteId as { $oid?: unknown }).$oid === 'string'
        ? (quoteId as { $oid: string }).$oid
        : null;
  if (!id) return null;
  return prisma.jobQuote.findUnique({
    where: { id },
    select: { subtotalPesewas: true, vatBps: true, nhilBps: true, getFundBps: true },
  });
};

/** Booking columns for the breakdown of the quote in force (P1-TAX-1). */
export const bookingTaxFields = (q: {
  subtotalPesewas: number;
  vatPesewas: number;
  nhilPesewas: number;
  getFundPesewas: number;
  taxPesewas: number;
}) => ({
  subtotalPesewas: q.subtotalPesewas,
  vatPesewas: q.vatPesewas,
  nhilPesewas: q.nhilPesewas,
  getFundPesewas: q.getFundPesewas,
  taxPesewas: q.taxPesewas,
});

/** pesewas -> legacy GHS float stored in Booking.price (exact for integers). */
export const pesewasToGhs = (pesewas: number) => pesewas / 100;

/**
 * Prices `bagCount` standard bags. Values are read uncached (money rule from
 * P1-FND-1). `fixedUnit` keeps the unit price and version of an existing
 * quote (a revised quote re-counts bags, it does not reprice them). Throws
 * 400 for a non-integer, zero or above-cap bag count.
 */
export const quoteForBags = async (
  bagCount: number,
  fixedUnit?: { unitPricePesewas: number; priceVersion: number | null },
  fixedTax?: TaxRates | null,
): Promise<PriceQuote> => {
  const [price, maxBags, maxKg, taxRates] = await Promise.all([
    fixedUnit ? null : settingsServices.resolveSetting('pricing.standardBagPrice'),
    settingsServices.resolveSetting('pricing.maxBagsPerJob'),
    settingsServices.resolveSetting('pricing.standardBagMaxWeightKg'),
    fixedTax ?? resolveTaxRates(),
  ]);
  const unitPricePesewas = fixedUnit
    ? fixedUnit.unitPricePesewas
    : (price!.value as number);
  const maxBagsPerJob = maxBags.value as number;
  if (!Number.isSafeInteger(bagCount) || bagCount < 1) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Number of bags must be a whole number of at least 1',
    );
  }
  if (bagCount > maxBagsPerJob) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `More than ${maxBagsPerJob} bags cannot be priced automatically; please contact support`,
    );
  }
  return {
    ...taxOnTop(unitPricePesewas * bagCount, taxRates),
    bagCount,
    unitPricePesewas,
    currency: 'GHS',
    priceVersion: fixedUnit ? fixedUnit.priceVersion : price!.version,
    maxBagsPerJob,
    maxWeightPerBagKg: maxKg.value as number,
  };
};

/** True when the declared weight is above bags x the per-bag limit. */
export const isRevisedQuoteExpected = (
  quote: PriceQuote,
  weightKg?: number | null,
) =>
  typeof weightKg === 'number' &&
  Number.isFinite(weightKg) &&
  weightKg > quote.bagCount * quote.maxWeightPerBagKg;

/** Estimate for the booking screen (no write); same bag rule as create. */
const estimate = async (bagCount: number, weightKg?: number) => {
  const quote = await quoteForBags(bagCount);
  return {
    bagCount: quote.bagCount,
    unitPricePesewas: quote.unitPricePesewas,
    ...priceBreakdownOf(quote),
    estimatedPrice: pesewasToGhs(quote.totalPesewas),
    currency: quote.currency,
    priceVersion: quote.priceVersion,
    maxBagsPerJob: quote.maxBagsPerJob,
    revisedQuoteExpected: isRevisedQuoteExpected(quote, weightKg),
  };
};

/**
 * P1-MON-3: commission rate in force now. Stamped on a quote when it is
 * accepted, so a later rate change never reprices an accepted job. Tax rates
 * are stamped with the quote's breakdown when it is priced (P1-TAX-1).
 * Read uncached (money rule).
 */
export const resolveMoneyRates = async () => {
  const commission = await settingsServices.resolveSetting('commission.rateBasisPoints');
  return {
    commissionBps: commission.value as number,
    commissionVersion: commission.version,
  };
};
export type MoneyRates = Awaited<ReturnType<typeof resolveMoneyRates>>;

/** Writes the initial accepted quote inside the booking-create transaction. */
export const createInitialQuote = (
  tx: Tx,
  bookingId: string,
  quote: PriceQuote,
  customer: { id: string; role: string },
  rates: MoneyRates,
) =>
  tx.jobQuote.create({
    data: {
      ...rates,
      ...quoteTaxFields(quote),
      bookingId,
      kind: 'initial',
      bagCount: quote.bagCount,
      unitPricePesewas: quote.unitPricePesewas,
      totalPesewas: quote.totalPesewas,
      currency: quote.currency,
      priceVersion: quote.priceVersion,
      status: 'accepted',
      proposedById: customer.id,
      proposedByRole: customer.role,
      decidedById: customer.id,
      decidedAt: new Date(),
    },
  });

// The quote in force, as a revised quote needs it. P1-TAX-1: a revised quote
// keeps the tax rates fixed on it; a legacy (tax-inclusive, 0%) quote has
// none, so its re-count stays at 0% tax (the job keeps its original terms).
// A legacy quote with an inclusive tax above 0% cannot be re-counted on the
// on-top model (it would drop or change the tax): 409, Operations handles it.
const revisedTaxRates = (
  current: Parameters<typeof stampedTaxRates>[0] & { taxBps?: number | null },
) => {
  const stamped = stampedTaxRates(current);
  if (stamped) return stamped;
  if ((current.taxBps ?? 0) > 0) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This job was priced with tax included and cannot be re-counted automatically; contact Operations',
      '',
      'LEGACY_TAX_QUOTE',
    );
  }
  return ZERO_TAX_RATES;
};
const QUOTE_IN_FORCE_SELECT = {
  unitPricePesewas: true,
  priceVersion: true,
  totalPesewas: true,
  taxBps: true,
  subtotalPesewas: true,
  vatBps: true,
  nhilBps: true,
  getFundBps: true,
} as const;

// Statuses in which the rider may re-count at the door (before collection).
const REVISABLE_STATUSES = ['arrived_pickup', 'garbage_ready'];

/** Booking `where` fragment: no live revised quote (none, or it lapsed). */
export const noLivePendingQuote = (now: Date = new Date()) => ({
  OR: [
    { pendingQuoteUntil: null },
    { pendingQuoteUntil: { isSet: false } },
    { pendingQuoteUntil: { lte: now } },
  ],
});

/** True if the booking has a revised quote the customer can still answer. */
export const hasPendingQuote = async (bookingId: string) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { pendingQuoteUntil: true },
  });
  return !!booking?.pendingQuoteUntil && booking.pendingQuoteUntil > new Date();
};

type QuoteEvent = 'proposed' | 'accepted' | 'rejected' | 'withdrawn' | 'lapsed';

/**
 * MA-1y: tell the booking's customer and assigned rider that a revised quote
 * changed, so the app refetches instead of waiting for its poll. Call after
 * the transaction has committed. Sockets are best effort; a failure never
 * affects the quote.
 */
// E2E-61: the stored notice of a quote event (a lapsed quote has none: it is
// only noticed when someone acts on the job again).
const QUOTE_NOTICE: Partial<Record<QuoteEvent, NoticeEvent>> = {
  proposed: 'quote_proposed',
  accepted: 'quote_accepted',
  rejected: 'quote_rejected',
  withdrawn: 'quote_withdrawn',
};

const emitQuoteEvent = (
  event: QuoteEvent,
  booking: { id: string; userId: string; riderId?: string | null; jobNumber?: string | null },
  quote: { id: string; bagCount: number; totalPesewas: number } | null,
) => {
  if (!quote) return;
  const noticeEvent = QUOTE_NOTICE[event];
  if (noticeEvent) {
    // One party per event (booking.notices.ts); stored after the response.
    runAfterResponse('Quote notice', () =>
      sendJobNotices(noticeEvent, booking, {
        type: `booking_${noticeEvent}`,
        amountPesewas: quote.totalPesewas,
        bagCount: quote.bagCount,
        data: { quoteId: quote.id, quoteStatus: event, totalPesewas: quote.totalPesewas },
      }),
    );
  }
  const payload = {
    bookingId: booking.id,
    quoteId: quote.id,
    status: event,
    bagCount: quote.bagCount,
    totalPesewas: quote.totalPesewas,
  };
  for (const userId of [booking.userId, booking.riderId]) {
    if (!userId) continue;
    try {
      emitToUser(userId, `booking:quote:${event}`, payload);
    } catch {
      // best effort
    }
  }
};

/**
 * Marks a lapsed proposed quote as expired (bookkeeping; idempotent). Expiry
 * is detected lazily (when the customer answers late or the rider proposes
 * again); there is no scheduler. Returns the quote when it was moved now.
 */
const expireLapsed = async (tx: Tx, bookingId: string, quoteId: string | null) => {
  if (!quoteId) return null;
  const moved = await tx.jobQuote.updateMany({
    where: { id: quoteId, bookingId, status: 'proposed' },
    data: { status: 'expired', decidedAt: new Date() },
  });
  if (moved.count === 1) {
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.quoteExpired,
      actor: { type: 'system' },
      data: { quoteId },
    });
    return tx.jobQuote.findUnique({
      where: { id: quoteId },
      select: { id: true, bagCount: true, totalPesewas: true },
    });
  }
  return null;
};

const proposeRevisedQuote = async (
  bookingId: string,
  riderId: string,
  input: { bagCount: number; reason: string; photos?: string[] },
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      userId: true,
      riderId: true,
      status: true,
      jobNumber: true,
      bagCount: true,
      quoteId: true,
      pendingQuoteId: true,
      pendingQuoteUntil: true,
    },
  });
  if (!booking || booking.riderId !== riderId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }
  const now = new Date();
  const live = !!booking.pendingQuoteUntil && booking.pendingQuoteUntil > now;
  if (live && booking.pendingQuoteId) {
    // Network retry of the same proposal: return it instead of failing.
    const existing = await prisma.jobQuote.findFirst({
      where: { id: booking.pendingQuoteId, status: 'proposed' },
    });
    if (existing && existing.bagCount === input.bagCount) return existing;
    throw new AppError(
      httpStatus.CONFLICT,
      'A revised quote is already waiting for the customer; withdraw it first',
    );
  }
  if (!REVISABLE_STATUSES.includes(booking.status)) {
    throw new AppError(
      httpStatus.CONFLICT,
      'A revised quote can only be sent after arriving and before collection',
    );
  }
  if (!booking.quoteId) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This booking has no bag-based quote; contact Operations',
    );
  }
  if (input.bagCount === booking.bagCount) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'The revised number of bags is the same as the current quote',
    );
  }
  const current = await prisma.jobQuote.findFirst({
    where: { id: booking.quoteId, bookingId, status: 'accepted' },
    select: QUOTE_IN_FORCE_SELECT,
  });
  if (!current) {
    throw new AppError(httpStatus.CONFLICT, 'The booking changed; refresh and try again');
  }
  // Same unit price, price book version and tax rates as the quote in force.
  const quote = await quoteForBags(input.bagCount, current, revisedTaxRates(current));
  const timeout = (
    await settingsServices.resolveSetting('pricing.revisedQuoteTimeoutMinutes')
  ).value as number;
  const until = new Date(now.getTime() + timeout * 60_000);

  let lapsedQuote: Awaited<ReturnType<typeof expireLapsed>> = null;
  const result = await transactionWithRetry(async tx => {
    lapsedQuote = await expireLapsed(tx, bookingId, booking.pendingQuoteId);
    const created = await tx.jobQuote.create({
      data: {
        bookingId,
        kind: 'revised',
        ...quoteTaxFields(quote),
        bagCount: quote.bagCount,
        unitPricePesewas: quote.unitPricePesewas,
        totalPesewas: quote.totalPesewas,
        currency: quote.currency,
        priceVersion: quote.priceVersion,
        status: 'proposed',
        proposedById: riderId,
        proposedByRole: 'rider',
        reason: input.reason,
        photos: input.photos ?? [],
      },
    });
    // The lock: written on the booking with the same status guard that
    // collection uses, so propose and collect cannot both succeed.
    const locked = await tx.booking.updateMany({
      where: {
        id: bookingId,
        riderId,
        status: booking.status,
        quoteId: booking.quoteId,
        ...noLivePendingQuote(now),
      },
      data: { pendingQuoteId: created.id, pendingQuoteUntil: until },
    });
    if (locked.count !== 1) {
      throw new AppError(httpStatus.CONFLICT, 'The booking changed; refresh and try again');
    }
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.quoteRevised,
      fromStatus: booking.status,
      toStatus: booking.status,
      actor: { type: 'rider', id: riderId },
      reason: input.reason,
      data: {
        quoteId: created.id,
        fromBags: booking.bagCount,
        toBags: quote.bagCount,
        totalPesewas: quote.totalPesewas,
        answerBy: until.toISOString(),
      },
    });
    return created;
  });
  emitQuoteEvent('lapsed', booking, lapsedQuote);
  emitQuoteEvent('proposed', booking, result);
  return result;
};

const decideRevisedQuote = async (
  bookingId: string,
  customerId: string,
  quoteId: string,
  decision: 'accept' | 'reject',
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      userId: true,
      riderId: true,
      status: true,
      jobNumber: true,
      quoteId: true,
      pendingQuoteId: true,
      pendingQuoteUntil: true,
    },
  });
  if (!booking || booking.userId !== customerId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }
  const quote = await prisma.jobQuote.findFirst({
    where: { id: quoteId, bookingId, status: 'proposed' },
  });
  if (!quote || booking.pendingQuoteId !== quoteId) {
    throw new AppError(httpStatus.NOT_FOUND, 'No pending revised quote');
  }
  const now = new Date();
  if (!booking.pendingQuoteUntil || booking.pendingQuoteUntil <= now) {
    const lapsed = await transactionWithRetry(tx =>
      expireLapsed(tx, bookingId, quoteId),
    );
    emitQuoteEvent('lapsed', booking, lapsed);
    throw new AppError(
      httpStatus.CONFLICT,
      'This revised quote has expired; the original quote stays',
    );
  }

  const rates = await resolveMoneyRates();
  const decided = await transactionWithRetry(async tx => {
    const moved = await tx.jobQuote.updateMany({
      where: { id: quoteId, bookingId, status: 'proposed' },
      data: {
        status: decision === 'accept' ? 'accepted' : 'rejected',
        decidedById: customerId,
        decidedAt: new Date(),
        ...(decision === 'accept' ? rates : {}),
      },
    });
    if (moved.count !== 1) {
      throw new AppError(httpStatus.CONFLICT, 'The quote was already decided');
    }
    // Release the lock; on accept also move to the new quote. Guarded so the
    // price cannot change once paid, cash is declared or collection passed.
    const updated = await tx.booking.updateMany({
      where: {
        id: bookingId,
        userId: customerId,
        quoteId: booking.quoteId,
        pendingQuoteId: quoteId,
        pendingQuoteUntil: { gt: now },
        status: { in: REVISABLE_STATUSES as never },
        isPaid: false,
        isPaidByCustomer: false,
      },
      data: {
        pendingQuoteId: null,
        pendingQuoteUntil: null,
        ...(decision === 'accept'
          ? {
              quoteId,
              bagCount: quote.bagCount,
              binQuantity: quote.bagCount,
              price: pesewasToGhs(quote.totalPesewas),
              pricePesewas: quote.totalPesewas,
              ...(typeof quote.subtotalPesewas === 'number'
                ? bookingTaxFields({
                    subtotalPesewas: quote.subtotalPesewas,
                    vatPesewas: quote.vatPesewas ?? 0,
                    nhilPesewas: quote.nhilPesewas ?? 0,
                    getFundPesewas: quote.getFundPesewas ?? 0,
                    taxPesewas: quote.taxPesewas ?? 0,
                  })
                : {}),
              revisedQuoteExpected: false,
            }
          : {}),
      },
    });
    if (updated.count !== 1) {
      throw new AppError(httpStatus.CONFLICT, 'The booking changed; refresh and try again');
    }
    if (decision === 'accept' && booking.quoteId) {
      await tx.jobQuote.updateMany({
        where: { id: booking.quoteId, status: 'accepted' },
        data: { status: 'superseded' },
      });
    }
    await recordJobEvent(tx, {
      bookingId,
      type: decision === 'accept' ? JOB_EVENT.quoteAccepted : JOB_EVENT.quoteRejected,
      fromStatus: booking.status,
      toStatus: booking.status,
      actor: { type: 'customer', id: customerId },
      data: {
        quoteId,
        bagCount: quote.bagCount,
        totalPesewas: quote.totalPesewas,
        // Rejected: the original quote stays in force.
        quoteInForce: decision === 'accept' ? quoteId : booking.quoteId,
      },
    });
    return tx.jobQuote.findUniqueOrThrow({ where: { id: quoteId } });
  });
  emitQuoteEvent(decision === 'accept' ? 'accepted' : 'rejected', booking, decided);
  return decided;
};

/** The rider takes back a revised quote (e.g. miscounted); original stays. */
const withdrawRevisedQuote = async (
  bookingId: string,
  riderId: string,
  quoteId: string,
) => {
  const withdrawn = await transactionWithRetry(async tx => {
    const moved = await tx.jobQuote.updateMany({
      where: { id: quoteId, bookingId, status: 'proposed', proposedById: riderId },
      data: { status: 'withdrawn', decidedById: riderId, decidedAt: new Date() },
    });
    if (moved.count !== 1) {
      throw new AppError(httpStatus.NOT_FOUND, 'No pending revised quote');
    }
    await tx.booking.updateMany({
      where: { id: bookingId, riderId, pendingQuoteId: quoteId },
      data: { pendingQuoteId: null, pendingQuoteUntil: null },
    });
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.quoteWithdrawn,
      actor: { type: 'rider', id: riderId },
      data: { quoteId },
    });
    return tx.jobQuote.findUniqueOrThrow({ where: { id: quoteId } });
  });
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, userId: true, riderId: true, jobNumber: true },
  });
  if (booking) emitQuoteEvent('withdrawn', booking, withdrawn);
  return withdrawn;
};

/** Quotes of a job, newest first: customer, assigned rider or staff. */
const listQuotes = async (
  bookingId: string,
  caller: { userId: string; role: string },
  staffRoles: string[],
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { userId: true, riderId: true },
  });
  const allowed =
    booking &&
    (booking.userId === caller.userId ||
      booking.riderId === caller.userId ||
      staffRoles.includes(caller.role));
  if (!allowed) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  return prisma.jobQuote.findMany({
    where: { bookingId },
    orderBy: { createdAt: 'desc' },
  });
};

/**
 * MA-8f (R16): what a revised quote of `bagCount` bags would cost, without
 * writing anything. Same rule as `proposeRevisedQuote`: the unit price and
 * price book version of the quote in force (a re-count, not a reprice).
 * Assigned rider only.
 */
const previewRevisedQuote = async (bookingId: string, riderId: string, bagCount: number) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, riderId: true, bagCount: true, quoteId: true },
  });
  if (!booking || booking.riderId !== riderId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }
  const current = booking.quoteId
    ? await prisma.jobQuote.findFirst({
        where: { id: booking.quoteId, bookingId, status: 'accepted' },
        select: QUOTE_IN_FORCE_SELECT,
      })
    : null;
  if (!current) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This booking has no bag-based quote; contact Operations',
    );
  }
  const quote = await quoteForBags(bagCount, current, revisedTaxRates(current));
  return {
    bagCount: quote.bagCount,
    bookedBagCount: booking.bagCount ?? null,
    bookedTotalPesewas: current.totalPesewas,
    unitPricePesewas: quote.unitPricePesewas,
    ...priceBreakdownOf(quote),
    currency: quote.currency,
    priceVersion: quote.priceVersion,
    maxBagsPerJob: quote.maxBagsPerJob,
    maxWeightPerBagKg: quote.maxWeightPerBagKg,
  };
};

export const pricingServices = {
  quoteForBags,
  previewRevisedQuote,
  estimate,
  proposeRevisedQuote,
  decideRevisedQuote,
  withdrawRevisedQuote,
  listQuotes,
  hasPendingQuote,
};
