// P1-MON-3 / P1-MON-4: the money postings of a job, on the ledger
// (payments-and-wallet.md, Payment Flows section 3). Every function runs
// inside the caller's DB transaction and is idempotent through deterministic
// journal ids.
//
// When money moves (provisional reading of CD-62, owner may refine):
// - MoMo confirmed by Hubtel   -> customer funds held (not revenue yet).
// - Payment confirmed at pickup (pickup + payment done) -> allocation:
//     MoMo: funds held (total = subtotal + tax, P1-TAX-1) -> commission
//           revenue + TAX_PAYABLE + rider withdrawable.
//     Cash: rider collects the total and owes commission + tax (CD-115)
//           -> settled from the reservation,
//           then earnings, then the operating wallet (CD-54 order).
//     MoMo failed, retry window over (CD-52): customer receivable -> revenue
//           + rider withdrawable (the rider is paid normally).
// - Disposal verification and payout eligibility are separate events; a
//   disposal flag moves only that job's rider share to EARNINGS_HELD (CD-62).
// Rider-collected cash never posts to a platform cash account.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import {
  DEFAULT_CURRENCY,
  TaxRates,
  legacyFloatToPesewas,
  splitJobOnTop,
  splitJobPrice,
} from '../../utils/money';
import { settingsServices } from '../settings/settings.service';
import { ACCOUNT, LEDGER_KIND } from './ledger.constants';
import {
  accountId,
  balanceOf,
  ledgerTransaction,
  customerAccount,
  JournalInput,
  platformAccount,
  postJournal,
  riderAccount,
  Tx,
} from './ledger.service';

type Actor = JournalInput['actor'];
const SYSTEM: Actor = { type: 'system' };

/** Price of a booking in pesewas (legacy rows: from the float mirror, once). */
export const bookingPricePesewas = (b: { pricePesewas?: number | null; price?: number | null }) =>
  typeof b.pricePesewas === 'number' ? b.pricePesewas : legacyFloatToPesewas(b.price);

type BookingRates = {
  commissionBps: number;
  commissionVersion: number | null;
  taxBps: number;
  /** P1-TAX-1: set when the quote carries the tax-on-top breakdown. */
  onTop: { subtotalPesewas: number; rates: TaxRates } | null;
};

/**
 * Rates fixed on the quote in force; the current commission for a job without
 * one. P1-TAX-1 (CD-115): a quote priced with tax on top carries its subtotal
 * and three tax rates. Legacy quotes (and jobs without a quote) keep the
 * tax-inclusive reading with their stored rate (0% in practice), so their
 * numbers never change.
 */
const ratesForBooking = async (
  db: Tx | typeof prisma,
  booking: { quoteId?: string | null },
): Promise<BookingRates> => {
  if (booking.quoteId) {
    const q = await db.jobQuote.findUnique({
      where: { id: booking.quoteId },
      select: {
        commissionBps: true,
        commissionVersion: true,
        taxBps: true,
        subtotalPesewas: true,
        vatBps: true,
        nhilBps: true,
        getFundBps: true,
      },
    });
    if (q && typeof q.commissionBps === 'number') {
      const onTop =
        typeof q.subtotalPesewas === 'number'
          ? {
              subtotalPesewas: q.subtotalPesewas,
              rates: { vatBps: q.vatBps ?? 0, nhilBps: q.nhilBps ?? 0, getFundBps: q.getFundBps ?? 0 },
            }
          : null;
      return {
        commissionBps: q.commissionBps,
        commissionVersion: q.commissionVersion ?? null,
        taxBps: onTop ? onTop.rates.vatBps + onTop.rates.nhilBps + onTop.rates.getFundBps : (q.taxBps ?? 0),
        onTop,
      };
    }
  }
  const c = await settingsServices.resolveSetting('commission.rateBasisPoints');
  return { commissionBps: c.value as number, commissionVersion: c.version ?? null, taxBps: 0, onTop: null };
};

export const splitForBooking = async (
  db: Tx | typeof prisma,
  booking: { pricePesewas?: number | null; price?: number | null; quoteId?: string | null },
) => {
  const rates = await ratesForBooking(db, booking);
  const price = bookingPricePesewas(booking);
  if (rates.onTop) {
    const split = splitJobOnTop(rates.onTop.subtotalPesewas, rates.commissionBps, rates.onTop.rates);
    // The job price mirrors the quote in force (subtotal + tax); a mismatch
    // means the job and its quote disagree, so nothing is posted.
    if (split.grossPesewas !== price) {
      throw new AppError(httpStatus.CONFLICT, 'The job price does not match its quote; contact Finance');
    }
    return { ...split, rates: ratesOut(rates) };
  }
  return { ...splitJobPrice(price, rates.commissionBps, rates.taxBps), rates: ratesOut(rates) };
};

// Rates as stamped on journals and allocations (no nested objects).
const ratesOut = (r: BookingRates) => ({
  commissionBps: r.commissionBps,
  commissionVersion: r.commissionVersion,
  taxBps: r.taxBps,
});

/**
 * Funds still held for THIS job: the job's entries on the customer's
 * CUSTOMER_FUNDS_HELD account (credits - debits). The account is pooled per
 * customer, so a refund must never be checked against the whole pool.
 */
export const bookingFundsHeld = async (tx: Tx, bookingId: string, customerId: string) => {
  const rows = await tx.ledgerEntry.groupBy({
    by: ['direction'],
    where: { bookingId, accountId: accountId(customerAccount(ACCOUNT.customerFundsHeld, customerId)) },
    _sum: { amountPesewas: true },
  });
  let held = 0;
  for (const r of rows) held += (r.direction === 'CREDIT' ? 1 : -1) * (r._sum.amountPesewas ?? 0);
  return held;
};

// ---- incoming money -----------------------------------------------------

/**
 * Hubtel confirmed a customer payment for a job. Pays an open customer
 * receivable first (CD-52), the rest is held for the customer until the job
 * allocates or is refunded.
 */
export const postMomoReceived = async (
  tx: Tx,
  p: {
    bookingId: string;
    customerId: string;
    transactionId: string;
    amountPesewas: number;
    actor?: Actor;
    /**
     * Hubtel fee kept out of what Borla receives (provider fee expense). Zero
     * when the customer paid the fee on top (P1-MON-HUB6, `collectionActuals`).
     */
    feePesewas?: number;
  },
) => {
  const id = `pay:${p.transactionId}:received`;
  const fee = Math.max(0, Math.min(p.feePesewas ?? 0, p.amountPesewas));
  if (await tx.ledgerJournal.findUnique({ where: { id }, select: { id: true } })) {
    return { created: false, toReceivable: 0, toHeld: 0 };
  }
  const alloc = await tx.paymentAllocation.findUnique({ where: { id: p.bookingId } });
  const toReceivable = Math.min(alloc?.receivableOutstandingPesewas ?? 0, p.amountPesewas);
  const toHeld = p.amountPesewas - toReceivable;
  const result = await postJournal(tx, {
    id,
    kind: toReceivable > 0 ? LEDGER_KIND.receivableCollected : LEDGER_KIND.momoReceived,
    legs: [
      { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas: p.amountPesewas - fee },
      { account: platformAccount(ACCOUNT.providerFeesExpense), side: 'DEBIT', amountPesewas: fee },
      {
        account: customerAccount(ACCOUNT.customerReceivable, p.customerId),
        side: 'CREDIT',
        amountPesewas: toReceivable,
      },
      { account: customerAccount(ACCOUNT.customerFundsHeld, p.customerId), side: 'CREDIT', amountPesewas: toHeld },
    ],
    bookingId: p.bookingId,
    transactionId: p.transactionId,
    customerId: p.customerId,
    actor: p.actor ?? { type: 'webhook' },
  });
  if (toReceivable > 0 && alloc) {
    const left = alloc.receivableOutstandingPesewas - toReceivable;
    const { count } = await tx.paymentAllocation.updateMany({
      where: { id: alloc.id, receivableOutstandingPesewas: alloc.receivableOutstandingPesewas },
      data: { receivableOutstandingPesewas: left },
    });
    if (count !== 1) throw Object.assign(new Error('allocation changed'), { code: 'P2034' });
    if (left === 0) {
      await tx.booking.updateMany({ where: { id: p.bookingId }, data: { paymentReceivable: false } });
    }
  }
  return { ...result, toReceivable, toHeld };
};

/** Rider top-up confirmed: operating wallet, then arrears first (CD-54, Q34). */
export const postTopUp = async (
  tx: Tx,
  // P1-MON-HUB6: `feePesewas` = a fee Hubtel kept out of what Borla received
  // for this top-up (Borla's expense; the rider is credited in full). Zero
  // legs are dropped by postJournal.
  p: { riderId: string; transactionId: string; amountPesewas: number; feePesewas?: number },
) => {
  const fee = Math.max(0, Math.min(p.feePesewas ?? 0, p.amountPesewas));
  const r = await postJournal(tx, {
    id: `topup:${p.transactionId}`,
    kind: LEDGER_KIND.topUp,
    legs: [
      { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas: p.amountPesewas - fee },
      { account: platformAccount(ACCOUNT.providerFeesExpense), side: 'DEBIT', amountPesewas: fee },
      { account: riderAccount(ACCOUNT.operatingAvailable, p.riderId), side: 'CREDIT', amountPesewas: p.amountPesewas },
    ],
    transactionId: p.transactionId,
    riderId: p.riderId,
    actor: { type: 'webhook' },
  });
  // E2E-63: how much of the wallet went straight to commission owed, so the
  // rider can be told (reporting only; the postings are unchanged).
  const debt = r.created ? await recoverRiderDebt(tx, p.riderId) : null;
  return { ...r, commissionSettledPesewas: debt?.fromOperatingPesewas ?? 0 };
};

// ---- allocation per job --------------------------------------------------

export type AllocationMethod = 'cash' | 'momo' | 'receivable';

/**
 * Posts the job's split once (allocation id = booking id). Called in the same
 * transaction as the move to payment_collected.
 */
export const allocateJob = async (
  tx: Tx,
  p: {
    booking: {
      id: string;
      userId: string;
      riderId: string | null;
      jobNumber?: string | null;
      pricePesewas?: number | null;
      price?: number | null;
      quoteId?: string | null;
    };
    method: AllocationMethod;
    transactionId?: string | null;
    actor: Actor;
  },
) => {
  const { booking, method } = p;
  const existing = await tx.paymentAllocation.findUnique({ where: { id: booking.id } });
  if (existing) return { created: false, allocation: existing };
  if (!booking.riderId) throw new AppError(httpStatus.CONFLICT, 'No rider on this job');
  const riderId = booking.riderId;
  const customerId = booking.userId;
  const split = await splitForBooking(tx, booking);
  const owedByRider = split.commissionPesewas + split.taxPesewas;

  if (method === 'momo') {
    // Legacy rows paid before the ledger existed: post the receipt first.
    if (p.transactionId) {
      await postMomoReceived(tx, {
        bookingId: booking.id,
        customerId,
        transactionId: p.transactionId,
        amountPesewas: split.grossPesewas,
        actor: SYSTEM,
      });
    }
    // The pooled customer account must not fund this job from another job's
    // money (e.g. this payment was refunded meanwhile).
    if ((await bookingFundsHeld(tx, booking.id, customerId)) < split.grossPesewas) {
      throw new AppError(
        httpStatus.CONFLICT,
        "This job's payment is no longer held (refunded or not received); contact Finance",
      );
    }
  }

  const allocation = await tx.paymentAllocation.create({
    data: {
      id: booking.id,
      bookingId: booking.id,
      jobNumber: booking.jobNumber ?? undefined,
      riderId,
      customerId,
      method,
      grossPesewas: split.grossPesewas,
      taxPesewas: split.taxPesewas,
      netPesewas: split.netPesewas,
      commissionPesewas: split.commissionPesewas,
      riderSharePesewas: split.riderSharePesewas,
      commissionBps: split.rates.commissionBps,
      commissionVersion: split.rates.commissionVersion ?? undefined,
      taxBps: split.rates.taxBps,
      // P1-TAX-1 (CD-115): tax lines; all of the tax goes to TAX_PAYABLE.
      taxBasis: split.taxBasis,
      vatPesewas: split.vatPesewas,
      nhilPesewas: split.nhilPesewas,
      getFundPesewas: split.getFundPesewas,
      vatBps: split.vatBps,
      nhilBps: split.nhilBps,
      getFundBps: split.getFundBps,
      currency: DEFAULT_CURRENCY,
      transactionId: p.transactionId ?? undefined,
      status: 'allocated',
      commissionOutstandingPesewas: method === 'cash' ? owedByRider : 0,
      receivableOutstandingPesewas: method === 'receivable' ? split.grossPesewas : 0,
    },
  });

  const revenue = [
    { account: platformAccount(ACCOUNT.commissionRevenue), side: 'CREDIT' as const, amountPesewas: split.commissionPesewas },
    { account: platformAccount(ACCOUNT.taxPayable), side: 'CREDIT' as const, amountPesewas: split.taxPesewas },
  ];
  const base = {
    id: `job:${booking.id}:allocate`,
    bookingId: booking.id,
    transactionId: p.transactionId ?? null,
    riderId,
    customerId,
    actor: p.actor,
    data: {
      method,
      ...split.rates,
      grossPesewas: split.grossPesewas,
      taxBasis: split.taxBasis,
      subtotalPesewas: split.subtotalPesewas,
      taxPesewas: split.taxPesewas,
    },
  };

  if (method === 'cash') {
    await postJournal(tx, {
      ...base,
      kind: LEDGER_KIND.allocationCash,
      memo: `Rider-collected cash ${split.grossPesewas} (memo only, not platform cash)`,
      legs: [
        { account: riderAccount(ACCOUNT.commissionReceivable, riderId), side: 'DEBIT', amountPesewas: owedByRider },
        ...revenue,
      ],
    });
    await settleCashFromReservation(tx, booking.id, riderId);
    await recoverRiderDebt(tx, riderId);
  } else {
    await postJournal(tx, {
      ...base,
      kind: method === 'momo' ? LEDGER_KIND.allocationMomo : LEDGER_KIND.allocationReceivable,
      legs: [
        method === 'momo'
          ? { account: customerAccount(ACCOUNT.customerFundsHeld, customerId), side: 'DEBIT', amountPesewas: split.grossPesewas }
          : { account: customerAccount(ACCOUNT.customerReceivable, customerId), side: 'DEBIT', amountPesewas: split.grossPesewas },
        ...revenue,
        { account: riderAccount(ACCOUNT.withdrawable, riderId), side: 'CREDIT', amountPesewas: split.riderSharePesewas },
      ],
    });
    // A cash job's reservation is not needed once the customer paid by MoMo.
    await releaseReservations(tx, booking.id, 'paid_by_momo');
    await recoverRiderDebt(tx, riderId);
  }
  return { created: true, allocation };
};

// ---- commission reservation (P1-MON-4, CD-34) ------------------------------

/** Reserves the commission of a cash job at accept, up to the available balance. */
export const reserveCommission = async (
  tx: Tx,
  p: { bookingId: string; riderId: string; requiredPesewas: number },
) => {
  const active = await tx.commissionReservation.findFirst({
    where: { bookingId: p.bookingId, riderId: p.riderId, status: 'active' },
  });
  if (active) return active;
  const available = await balanceOf(riderAccount(ACCOUNT.operatingAvailable, p.riderId), tx);
  const reserved = Math.max(0, Math.min(available, p.requiredPesewas));
  const row = await tx.commissionReservation.create({
    data: {
      bookingId: p.bookingId,
      riderId: p.riderId,
      requiredPesewas: p.requiredPesewas,
      reservedPesewas: reserved,
      status: 'active',
    },
  });
  await postJournal(tx, {
    id: `reserve:${row.id}`,
    kind: LEDGER_KIND.reservation,
    legs: [
      { account: riderAccount(ACCOUNT.operatingAvailable, p.riderId), side: 'DEBIT', amountPesewas: reserved },
      { account: riderAccount(ACCOUNT.operatingReserved, p.riderId), side: 'CREDIT', amountPesewas: reserved },
    ],
    bookingId: p.bookingId,
    riderId: p.riderId,
    actor: { type: 'rider', id: p.riderId },
  });
  return row;
};

/** Releases every active reservation of a job (legitimate cancel or release). */
export const releaseReservations = async (tx: Tx, bookingId: string, reason: string) => {
  const rows = await tx.commissionReservation.findMany({ where: { bookingId, status: 'active' } });
  for (const row of rows) {
    const { count } = await tx.commissionReservation.updateMany({
      where: { id: row.id, status: 'active' },
      data: { status: 'released', releasedReason: reason, closedAt: new Date() },
    });
    if (count !== 1) continue;
    await postJournal(tx, {
      id: `reserve:${row.id}:release`,
      kind: LEDGER_KIND.reservationRelease,
      reasonCode: reason,
      legs: [
        { account: riderAccount(ACCOUNT.operatingReserved, row.riderId), side: 'DEBIT', amountPesewas: row.reservedPesewas },
        { account: riderAccount(ACCOUNT.operatingAvailable, row.riderId), side: 'CREDIT', amountPesewas: row.reservedPesewas },
      ],
      bookingId,
      riderId: row.riderId,
      actor: SYSTEM,
    });
  }
};

/**
 * Safety sweep: an active reservation whose job is cancelled, or now has
 * another rider (or none), is released (a release after a committed cancel
 * can fail and is only logged).
 */
export const releaseOrphanedReservations = async () => {
  const active = await prisma.commissionReservation.findMany({
    where: { status: 'active', createdAt: { lte: new Date(Date.now() - 5 * 60_000) } },
    take: 100,
  });
  let released = 0;
  for (const r of active) {
    const b = await prisma.booking.findUnique({
      where: { id: r.bookingId },
      select: { status: true, riderId: true },
    });
    if (b && b.status !== 'cancelled' && b.riderId === r.riderId) continue;
    await ledgerTransaction(tx => releaseReservations(tx, r.bookingId, 'orphaned_sweep'));
    released++;
  }
  return { released };
};

/** Settles a cash job's commission from its reservation; the rest goes back. */
const settleCashFromReservation = async (tx: Tx, bookingId: string, riderId: string) => {
  const row = await tx.commissionReservation.findFirst({
    where: { bookingId, riderId, status: 'active' },
  });
  const alloc = await tx.paymentAllocation.findUniqueOrThrow({ where: { id: bookingId } });
  if (!row) return;
  const { count } = await tx.commissionReservation.updateMany({
    where: { id: row.id, status: 'active' },
    data: { status: 'settled', closedAt: new Date() },
  });
  if (count !== 1) return;
  const settle = Math.min(row.reservedPesewas, alloc.commissionOutstandingPesewas);
  const back = row.reservedPesewas - settle;
  await postJournal(tx, {
    id: `job:${bookingId}:settle-reserved`,
    kind: LEDGER_KIND.cashSettlement,
    legs: [
      { account: riderAccount(ACCOUNT.operatingReserved, riderId), side: 'DEBIT', amountPesewas: row.reservedPesewas },
      { account: riderAccount(ACCOUNT.commissionReceivable, riderId), side: 'CREDIT', amountPesewas: settle },
      { account: riderAccount(ACCOUNT.operatingAvailable, riderId), side: 'CREDIT', amountPesewas: back },
    ],
    bookingId,
    riderId,
    actor: SYSTEM,
  });
  if (settle > 0) {
    const moved = await tx.paymentAllocation.updateMany({
      where: { id: bookingId, commissionOutstandingPesewas: alloc.commissionOutstandingPesewas },
      data: { commissionOutstandingPesewas: alloc.commissionOutstandingPesewas - settle },
    });
    if (moved.count !== 1) throw Object.assign(new Error('allocation changed'), { code: 'P2034' });
  }
};

// ---- debt recovery (CD-54) ------------------------------------------------

/**
 * The part of a job's outstanding commission that is not under dispute
 * (E2E-40, CD-62). A flag suspends only the disputed amount: the rest is still
 * owed, recovered and counted for the CD-55 block. A disputed row without a
 * figure (`disputedCommissionPesewas` null) is wholly under dispute.
 */
export const undisputedOutstandingOf = (a: {
  disputed: boolean;
  commissionOutstandingPesewas: number;
  disputedCommissionPesewas?: number | null;
}) => {
  const outstanding = Math.max(0, a.commissionOutstandingPesewas);
  if (!a.disputed) return outstanding;
  if (typeof a.disputedCommissionPesewas !== 'number') return 0;
  return Math.max(0, outstanding - Math.max(0, a.disputedCommissionPesewas));
};

const DEBT_ROW = {
  riderId: true,
  disputed: true,
  commissionOutstandingPesewas: true,
  disputedCommissionPesewas: true,
} as const;

/**
 * Recovers undisputed commission owed by the rider, oldest job first, from
 * withdrawable earnings first and then the operating wallet. One itemised
 * journal per job and source. The disputed part of a job is left alone.
 */
export const recoverRiderDebt = async (tx: Tx, riderId: string) => {
  const owed = (
    await tx.paymentAllocation.findMany({
      where: { riderId, commissionOutstandingPesewas: { gt: 0 } },
      orderBy: { allocatedAt: 'asc' },
      take: 200,
    })
  ).filter(a => undisputedOutstandingOf(a) > 0);
  if (!owed.length) return { recoveredPesewas: 0, fromOperatingPesewas: 0 };
  let withdrawable = await balanceOf(riderAccount(ACCOUNT.withdrawable, riderId), tx);
  let operating = await balanceOf(riderAccount(ACCOUNT.operatingAvailable, riderId), tx);
  let recovered = 0;
  let fromOperating = 0;
  for (const a of owed) {
    let outstanding = a.commissionOutstandingPesewas;
    // Never below the disputed part (E2E-40).
    const floor = outstanding - undisputedOutstandingOf(a);
    for (const source of ['earnings', 'operating'] as const) {
      const pool = source === 'earnings' ? withdrawable : operating;
      const take = Math.min(pool, outstanding - floor);
      if (take <= 0) continue;
      const def = source === 'earnings' ? ACCOUNT.withdrawable : ACCOUNT.operatingAvailable;
      await postJournal(tx, {
        // Unique per state: outstanding strictly falls with each recovery.
        id: `recover:${a.bookingId}:${outstanding}:${source}`,
        kind: LEDGER_KIND.debtRecovery,
        reasonCode: source === 'earnings' ? 'FROM_EARNINGS' : 'FROM_OPERATING_WALLET',
        legs: [
          { account: riderAccount(def, riderId), side: 'DEBIT', amountPesewas: take },
          { account: riderAccount(ACCOUNT.commissionReceivable, riderId), side: 'CREDIT', amountPesewas: take },
        ],
        bookingId: a.bookingId,
        riderId,
        actor: SYSTEM,
      });
      const moved = await tx.paymentAllocation.updateMany({
        // Also on the dispute state that was read: a flag raised meanwhile
        // must not lose its disputed part to this recovery (retry instead).
        where: {
          id: a.id,
          commissionOutstandingPesewas: outstanding,
          disputed: a.disputed,
          ...(a.disputed && typeof a.disputedCommissionPesewas === 'number'
            ? { disputedCommissionPesewas: a.disputedCommissionPesewas }
            : {}),
        },
        data: { commissionOutstandingPesewas: outstanding - take },
      });
      if (moved.count !== 1) throw Object.assign(new Error('allocation changed'), { code: 'P2034' });
      outstanding -= take;
      recovered += take;
      if (source === 'earnings') withdrawable -= take;
      else {
        operating -= take;
        fromOperating += take;
      }
    }
    if (withdrawable <= 0 && operating <= 0) break;
  }
  return { recoveredPesewas: recovered, fromOperatingPesewas: fromOperating };
};

// ---- disposal flag holds only the disputed amount (CD-62) ------------------

/** Moves this job's rider share (what is still withdrawable) to EARNINGS_HELD. */
export const holdDisputedAmount = async (
  tx: Tx,
  bookingId: string,
  reason: string,
  actor: Actor,
  disputedAmountPesewas: number | null = null,
) => {
  const a = await tx.paymentAllocation.findUnique({ where: { id: bookingId } });
  if (!a || !a.riderId || a.disputed) return { heldPesewas: a?.heldPesewas ?? 0 };
  // Only the disputed amount (staff figure, capped at this job's rider
  // share); without a figure, the job's rider share.
  const fullShare = a.method === 'cash' ? 0 : a.riderSharePesewas;
  const share =
    typeof disputedAmountPesewas === 'number' && disputedAmountPesewas >= 0
      ? Math.min(Math.floor(disputedAmountPesewas), fullShare)
      : fullShare;
  const withdrawable = await balanceOf(riderAccount(ACCOUNT.withdrawable, a.riderId), tx);
  const hold = Math.min(share, withdrawable);
  // E2E-40: the commission this job still owes is suspended only up to the
  // disputed amount (what is left of the figure after the rider share; on a
  // cash job the whole figure). The rest stays owed. No figure: all of it.
  const figure =
    typeof disputedAmountPesewas === 'number' && disputedAmountPesewas >= 0
      ? Math.floor(disputedAmountPesewas)
      : null;
  const disputedCommissionPesewas =
    figure === null
      ? null
      : Math.min(Math.max(0, figure - share), Math.max(0, a.commissionOutstandingPesewas));
  const { count } = await tx.paymentAllocation.updateMany({
    where: {
      id: a.id,
      disputed: false,
      commissionOutstandingPesewas: a.commissionOutstandingPesewas,
    },
    data: { disputed: true, heldPesewas: hold, disputedCommissionPesewas },
  });
  if (count !== 1) {
    // Already flagged by a concurrent call: done. Otherwise the outstanding
    // amount moved under us: retry on a fresh read, never skip the hold.
    const again = await tx.paymentAllocation.findUnique({ where: { id: a.id } });
    if (again?.disputed) return { heldPesewas: again.heldPesewas };
    throw Object.assign(new Error('allocation changed'), { code: 'P2034' });
  }
  const n = await tx.ledgerJournal.count({ where: { bookingId, kind: LEDGER_KIND.earningsHold } });
  await postJournal(tx, {
    id: `hold:${bookingId}:${n + 1}`,
    kind: LEDGER_KIND.earningsHold,
    reasonCode: 'DISPOSAL_FLAG',
    memo: reason,
    legs: [
      { account: riderAccount(ACCOUNT.withdrawable, a.riderId), side: 'DEBIT', amountPesewas: hold },
      { account: riderAccount(ACCOUNT.earningsHeld, a.riderId), side: 'CREDIT', amountPesewas: hold },
    ],
    bookingId,
    riderId: a.riderId,
    actor,
  });
  return { heldPesewas: hold };
};

/** Clears the flag: the held amount goes back to withdrawable earnings. */
export const releaseDisputedAmount = async (tx: Tx, bookingId: string, reason: string, actor: Actor) => {
  const a = await tx.paymentAllocation.findUnique({ where: { id: bookingId } });
  if (!a || !a.riderId || !a.disputed) return { releasedPesewas: 0 };
  const { count } = await tx.paymentAllocation.updateMany({
    where: { id: a.id, disputed: true, heldPesewas: a.heldPesewas },
    data: { disputed: false, heldPesewas: 0, disputedCommissionPesewas: null },
  });
  if (count !== 1) return { releasedPesewas: 0 };
  const n = await tx.ledgerJournal.count({ where: { bookingId, kind: LEDGER_KIND.earningsHoldRelease } });
  await postJournal(tx, {
    id: `hold:${bookingId}:release:${n + 1}`,
    kind: LEDGER_KIND.earningsHoldRelease,
    memo: reason,
    legs: [
      { account: riderAccount(ACCOUNT.earningsHeld, a.riderId), side: 'DEBIT', amountPesewas: a.heldPesewas },
      { account: riderAccount(ACCOUNT.withdrawable, a.riderId), side: 'CREDIT', amountPesewas: a.heldPesewas },
    ],
    bookingId,
    riderId: a.riderId,
    actor,
  });
  await recoverRiderDebt(tx, a.riderId);
  return { releasedPesewas: a.heldPesewas };
};

// ---- withdrawals (rider-initiated; aggregated payouts are P1-MON-5) ---------

export const holdWithdrawal = (tx: Tx, p: { riderId: string; transactionId: string; amountPesewas: number }) =>
  postJournal(tx, {
    id: `wd:${p.transactionId}:hold`,
    kind: LEDGER_KIND.withdrawalHold,
    legs: [
      { account: riderAccount(ACCOUNT.withdrawable, p.riderId), side: 'DEBIT', amountPesewas: p.amountPesewas },
      { account: riderAccount(ACCOUNT.payoutInTransit, p.riderId), side: 'CREDIT', amountPesewas: p.amountPesewas },
    ],
    transactionId: p.transactionId,
    riderId: p.riderId,
    actor: { type: 'rider', id: p.riderId },
  });

// The rider gets the full amount; Borla bears Hubtel's Send Money fee
// (CD-118). `feePesewas` is what Hubtel took from the Disbursement balance
// above the payout (actuals, `payoutActuals`): the charges when the fee is on
// top of the amount, or the grossed-up part of the request when Hubtel takes
// the fee out of the amount sent (P1-MON-HUB6, payout.feeMode).
export const completeWithdrawal = (
  tx: Tx,
  p: { riderId: string; transactionId: string; amountPesewas: number; feePesewas?: number },
) =>
  postJournal(tx, {
    id: `wd:${p.transactionId}:paid`,
    kind: LEDGER_KIND.withdrawalPaid,
    legs: [
      { account: riderAccount(ACCOUNT.payoutInTransit, p.riderId), side: 'DEBIT', amountPesewas: p.amountPesewas },
      { account: platformAccount(ACCOUNT.providerFeesExpense), side: 'DEBIT', amountPesewas: Math.max(0, p.feePesewas ?? 0) },
      {
        account: platformAccount(ACCOUNT.providerCollection),
        side: 'CREDIT',
        amountPesewas: p.amountPesewas + Math.max(0, p.feePesewas ?? 0),
      },
    ],
    transactionId: p.transactionId,
    riderId: p.riderId,
    actor: { type: 'webhook' },
  });

// `actor`: the approving admin when Finance releases a stuck hold
// (`payout.release`); the status check otherwise.
export const failWithdrawal = (
  tx: Tx,
  p: { riderId: string; transactionId: string; amountPesewas: number; actor?: { type: 'staff'; id: string } },
) =>
  postJournal(tx, {
    id: `wd:${p.transactionId}:failed`,
    kind: LEDGER_KIND.withdrawalFailed,
    legs: [
      { account: riderAccount(ACCOUNT.payoutInTransit, p.riderId), side: 'DEBIT', amountPesewas: p.amountPesewas },
      { account: riderAccount(ACCOUNT.withdrawable, p.riderId), side: 'CREDIT', amountPesewas: p.amountPesewas },
    ],
    transactionId: p.transactionId,
    riderId: p.riderId,
    actor: p.actor ?? { type: 'webhook' },
  });

/**
 * A payout reported failed (and reversed) that the provider later confirms
 * paid: the money left, so the earnings are taken again (may fail if already
 * withdrawn; then Finance resolves it). The provider fee is an expense, as on
 * the normal success path (`completeWithdrawal`).
 */
export const lateWithdrawalSuccess = (
  tx: Tx,
  p: { riderId: string; transactionId: string; amountPesewas: number; feePesewas?: number },
) =>
  postJournal(tx, {
    id: `wd:${p.transactionId}:paid-after-failure`,
    kind: LEDGER_KIND.withdrawalPaid,
    legs: [
      { account: riderAccount(ACCOUNT.withdrawable, p.riderId), side: 'DEBIT', amountPesewas: p.amountPesewas },
      { account: platformAccount(ACCOUNT.providerFeesExpense), side: 'DEBIT', amountPesewas: Math.max(0, p.feePesewas ?? 0) },
      {
        account: platformAccount(ACCOUNT.providerCollection),
        side: 'CREDIT',
        amountPesewas: p.amountPesewas + Math.max(0, p.feePesewas ?? 0),
      },
    ],
    transactionId: p.transactionId,
    riderId: p.riderId,
    actor: { type: 'webhook' },
  });

// ---- refunds (P1-MON-6) -----------------------------------------------------

export const postRefundApproved = (
  tx: Tx,
  p: { refundId: string; bookingId: string; customerId: string; amountPesewas: number; actor: Actor },
) =>
  postJournal(tx, {
    id: `${p.refundId}:approved`,
    kind: LEDGER_KIND.refundApproved,
    legs: [
      { account: customerAccount(ACCOUNT.customerFundsHeld, p.customerId), side: 'DEBIT', amountPesewas: p.amountPesewas },
      { account: customerAccount(ACCOUNT.refundPayable, p.customerId), side: 'CREDIT', amountPesewas: p.amountPesewas },
    ],
    bookingId: p.bookingId,
    customerId: p.customerId,
    actor: p.actor,
  });

export const postRefundPaid = (
  tx: Tx,
  // P1-MON-HUB: `feePesewas` is Hubtel's Send Money fee when the refund is
  // paid by Send Money (Borla bears it; zero legs are dropped by postJournal).
  p: { refundId: string; bookingId: string; customerId: string; amountPesewas: number; actor: Actor; feePesewas?: number },
) =>
  postJournal(tx, {
    id: `${p.refundId}:paid`,
    kind: LEDGER_KIND.refundPaid,
    legs: [
      { account: customerAccount(ACCOUNT.refundPayable, p.customerId), side: 'DEBIT', amountPesewas: p.amountPesewas },
      { account: platformAccount(ACCOUNT.providerFeesExpense), side: 'DEBIT', amountPesewas: Math.max(0, p.feePesewas ?? 0) },
      {
        account: platformAccount(ACCOUNT.providerCollection),
        side: 'CREDIT',
        amountPesewas: p.amountPesewas + Math.max(0, p.feePesewas ?? 0),
      },
    ],
    bookingId: p.bookingId,
    customerId: p.customerId,
    actor: p.actor,
  });

// ---- write-offs (CD-55: Finance prepares, Founder approves) -----------------

export const postCustomerWriteOff = async (
  tx: Tx,
  p: { bookingId: string; approvalId: string; actor: Actor },
) => {
  const a = await tx.paymentAllocation.findUnique({ where: { id: p.bookingId } });
  if (!a || a.receivableOutstandingPesewas <= 0) {
    throw new AppError(httpStatus.CONFLICT, 'Nothing outstanding to write off');
  }
  const { count } = await tx.paymentAllocation.updateMany({
    where: { id: a.id, receivableOutstandingPesewas: a.receivableOutstandingPesewas },
    data: { receivableOutstandingPesewas: 0 },
  });
  if (count !== 1) throw Object.assign(new Error('allocation changed'), { code: 'P2034' });
  await tx.booking.updateMany({ where: { id: p.bookingId }, data: { paymentReceivable: false } });
  return postJournal(tx, {
    id: `writeoff:customer:${p.bookingId}`,
    kind: LEDGER_KIND.writeOff,
    reasonCode: 'BAD_DEBT',
    legs: [
      { account: platformAccount(ACCOUNT.badDebtExpense), side: 'DEBIT', amountPesewas: a.receivableOutstandingPesewas },
      { account: customerAccount(ACCOUNT.customerReceivable, a.customerId), side: 'CREDIT', amountPesewas: a.receivableOutstandingPesewas },
    ],
    bookingId: p.bookingId,
    customerId: a.customerId,
    actor: p.actor,
    data: { approvalId: p.approvalId },
  });
};

export const postRiderCommissionWriteOff = async (
  tx: Tx,
  p: { bookingId: string; approvalId: string; actor: Actor },
) => {
  const a = await tx.paymentAllocation.findUnique({ where: { id: p.bookingId } });
  if (!a || !a.riderId || a.commissionOutstandingPesewas <= 0) {
    throw new AppError(httpStatus.CONFLICT, 'Nothing outstanding to write off');
  }
  const { count } = await tx.paymentAllocation.updateMany({
    where: { id: a.id, commissionOutstandingPesewas: a.commissionOutstandingPesewas },
    data: { commissionOutstandingPesewas: 0 },
  });
  if (count !== 1) throw Object.assign(new Error('allocation changed'), { code: 'P2034' });
  return postJournal(tx, {
    id: `writeoff:rider:${p.bookingId}`,
    kind: LEDGER_KIND.writeOff,
    reasonCode: 'BAD_DEBT',
    legs: [
      { account: platformAccount(ACCOUNT.badDebtExpense), side: 'DEBIT', amountPesewas: a.commissionOutstandingPesewas },
      { account: riderAccount(ACCOUNT.commissionReceivable, a.riderId), side: 'CREDIT', amountPesewas: a.commissionOutstandingPesewas },
    ],
    // The allocation's own bookingId: equal to p.bookingId for a job, and the
    // legacy wallet id for a legacy debt row ("legacy:<walletId>", P1-MON-7).
    bookingId: a.bookingId,
    riderId: a.riderId,
    actor: p.actor,
    data: { approvalId: p.approvalId },
  });
};

// ---- eligibility (P1-MON-4) ---------------------------------------------------

/** Undisputed commission the rider still owes (CD-55). */
export const undisputedDebtPesewas = async (riderId: string, db: Tx | typeof prisma = prisma) => {
  // Summed per row: a disputed job still owes its undisputed part (E2E-40).
  const rows = await db.paymentAllocation.findMany({
    where: { riderId, commissionOutstandingPesewas: { gt: 0 } },
    select: DEBT_ROW,
  });
  return rows.reduce((sum, a) => sum + undisputedOutstandingOf(a), 0);
};

export type MoneyBlock = 'LOW_WALLET' | 'CASH_EXPOSURE' | 'DEBT_LIMIT';

/**
 * CD-06, CD-34, CD-55: MoMo job needs available >= minimum; a cash job needs
 * available - commission(new job) >= minimum (the reserved part is already
 * out of `available`); undisputed debt above the threshold blocks any job.
 */
export const riderMoneyBlock = (p: {
  availablePesewas: number;
  debtPesewas: number;
  minimumPesewas: number;
  debtThresholdPesewas: number;
  method: 'cash' | 'hubtel' | string;
  newCommissionPesewas: number;
}): MoneyBlock | null => {
  if (p.debtPesewas > p.debtThresholdPesewas) return 'DEBT_LIMIT';
  if (p.method === 'cash') {
    return p.availablePesewas - p.newCommissionPesewas >= p.minimumPesewas ? null : 'CASH_EXPOSURE';
  }
  return p.availablePesewas >= p.minimumPesewas ? null : 'LOW_WALLET';
};

const MONEY_BLOCK_TEXT: Record<MoneyBlock, string> = {
  LOW_WALLET: 'Your operating wallet is below the minimum; top up to accept jobs',
  CASH_EXPOSURE:
    'The commission on this cash job would take your operating wallet below the minimum; top up to accept it',
  DEBT_LIMIT: 'You owe more commission than allowed; top up to settle it before taking new jobs',
};

/**
 * The money gate again inside the accept transaction (tx balances), so a
 * concurrent accept or recovery between the pre-check and the accept cannot
 * slip through. No-op while dispatch.walletGateEnabled is off.
 */
export const assertRiderMoneyInTx = async (
  tx: Tx,
  p: { riderId: string; method: string; newCommissionPesewas: number },
) => {
  const [gate, minimum, threshold] = await Promise.all([
    settingsServices.resolveSetting('dispatch.walletGateEnabled'),
    settingsServices.resolveSetting('wallet.minimumOperatingBalance'),
    settingsServices.resolveSetting('wallet.debtBlockThreshold'),
  ]);
  if (gate.value !== true) return;
  const [available, debt] = await Promise.all([
    balanceOf(riderAccount(ACCOUNT.operatingAvailable, p.riderId), tx),
    undisputedDebtPesewas(p.riderId, tx),
  ]);
  const block = riderMoneyBlock({
    availablePesewas: available,
    debtPesewas: debt,
    minimumPesewas: minimum.value as number,
    debtThresholdPesewas: threshold.value as number,
    method: p.method,
    newCommissionPesewas: p.newCommissionPesewas,
  });
  if (block) throw new AppError(httpStatus.CONFLICT, MONEY_BLOCK_TEXT[block]);
};

/** Loads the inputs of riderMoneyBlock for many riders at once (dispatch). */
export const loadRiderMoney = async (riderIds: string[]) => {
  const ids = riderIds.map(id => `rider:${id}:${ACCOUNT.operatingAvailable.code}:${DEFAULT_CURRENCY}`);
  const [accounts, debts] = await Promise.all([
    prisma.ledgerAccount.findMany({ where: { id: { in: ids } }, select: { ownerId: true, balancePesewas: true } }),
    prisma.paymentAllocation.findMany({
      where: { riderId: { in: riderIds }, commissionOutstandingPesewas: { gt: 0 } },
      select: DEBT_ROW,
    }),
  ]);
  const available = new Map(accounts.map(a => [a.ownerId, a.balancePesewas]));
  const debt = new Map<string, number>();
  for (const d of debts) {
    if (!d.riderId) continue;
    debt.set(d.riderId, (debt.get(d.riderId) ?? 0) + undisputedOutstandingOf(d));
  }
  return riderIds.map(id => ({
    riderId: id,
    availablePesewas: available.get(id) ?? 0,
    debtPesewas: debt.get(id) ?? 0,
  }));
};

/** CD-52: a customer with an unpaid job cannot create bookings. */
export const assertCustomerCanBook = async (customerId: string) => {
  const unpaid = await prisma.paymentAllocation.findFirst({
    where: { customerId, receivableOutstandingPesewas: { gt: 0 } },
    select: { bookingId: true, jobNumber: true, receivableOutstandingPesewas: true },
  });
  if (unpaid) {
    throw new AppError(
      httpStatus.PAYMENT_REQUIRED,
      `Please pay for your previous pickup${unpaid.jobNumber ? ` ${unpaid.jobNumber}` : ''} before booking again`,
    );
  }
};

export const moneyPostings = {
  bookingPricePesewas,
  splitForBooking,
  postMomoReceived,
  postTopUp,
  allocateJob,
  reserveCommission,
  releaseReservations,
  recoverRiderDebt,
  holdDisputedAmount,
  releaseDisputedAmount,
  holdWithdrawal,
  completeWithdrawal,
  failWithdrawal,
  lateWithdrawalSuccess,
  postRefundApproved,
  postRefundPaid,
  postCustomerWriteOff,
  postRiderCommissionWriteOff,
  undisputedDebtPesewas,
  undisputedOutstandingOf,
  riderMoneyBlock,
  assertRiderMoneyInTx,
  loadRiderMoney,
  assertCustomerCanBook,
};
