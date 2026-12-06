// P1-MON-6: refunds (payments-and-wallet.md, "Refund before completion").
//
// - Automatic full refund when a paid job ends without being served (paid but
//   unassigned / cancelled, CD-40): verify the payment succeeded, the job was
//   not completed and no refund exists, then refund the original method.
// - Every other refund (duplicate payment, manual, partial, failed) goes to
//   the Finance queue and is approved through maker-checker (`refund.manual`,
//   no self-approval, Founder or deputy above the threshold, CD-60).
// - Ledger: approval moves customer funds held -> refund payable; the provider
//   payout moves refund payable -> provider collection account.
// - Hubtel refund calls only when `refund.providerCallsEnabled` (owner
//   configures Hubtel later, CD-70); until then Finance pays by hand and
//   records the provider reference ("mark paid").
// - P1-MON-HUB2 (CD-117): `refund.provider` = `refundApi` (default) sends a
//   refund through the Hubtel Refund API when it can take it (full amount of a
//   mobile money payment, at least GHS 1, not older than 45 days, order id
//   known). Every other refund, and one the Refund API answers 4509 / 4000
//   for, is paid by Send Money to the customer's account phone number with
//   one fixed reference per refund (CD-116). `sendMoney` = always Send Money.
//   The transport never changes which refunds exist or their amounts.
// - P1-MON-HUB4 (CD-119): a refund the Refund API answered "nothing left to
//   refund" for and that never reads `Refunded` is closed by two people
//   (`refund.close_confirmed`) with a Hubtel evidence reference, after a wait
//   and a fresh status check. See `executeCloseConfirmed`.
// Refund ids are deterministic ("refund:<bookingId>:<kind>:<paymentId>"), so
// the same payment is never refunded twice by the same path.
import crypto from 'crypto';
import { z } from 'zod';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { unset } from '../../utils/unset';
import config from '../../config';
import { describeError } from '../../utils/safeLog';
import { ghsToPesewas } from '../../utils/money';
import { hubtelDescription, hubtelMsisdn, hubtelReference, momoChannelOfMsisdn, payoutFailureCode, payoutFailureReason } from '../../utils/hubtel';
import {
  alertDisbursementBalanceLow,
  alertPayoutException,
  fetchSendMoneyStatus,
  payoutAmountMatches,
  sendMoney,
} from '../payments/hubtel.sendMoney';
import { BalanceGate, hubtelSetting, isCount, openBalanceGate } from '../payments/hubtel.balance';
import { isHubtelOrderId, refundApiConfigured, requestHubtelRefund } from '../payments/hubtel.refundApi';
import {
  alertPayoutActualsMismatch,
  payoutActuals,
  payoutSendPesewas,
  sentPesewasOf,
} from '../payments/hubtel.payoutFee';
import { isPayoutChannel } from '../wallets/wallet.constants';
import { getSetting } from '../settings/settings.service';
import { ledgerTransaction, reverseJournal, Tx } from '../ledger/ledger.service';
import { bookingFundsHeld, bookingPricePesewas, moneyPostings } from '../ledger/ledger.postings';
import { audit } from '../audit/audit.service';
import { recordRefundCloseRefused, recordRefundPaidTwice } from '../wallets/payout.incident';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import { recordJobEvent } from '../jobEvents/jobEvent.service';

export type RefundKind = 'auto_unassigned' | 'duplicate_payment' | 'manual';
type Actor = { type: 'system' | 'staff' | 'webhook'; id?: string | null };

export const REFUND_STATUS = {
  pendingApproval: 'pending_approval',
  pendingProvider: 'pending_provider',
  processing: 'processing',
  succeeded: 'succeeded',
  failed: 'failed',
  rejected: 'rejected',
} as const;

/** Text of the stored reason of a "nothing left to refund" answer (4000). */
export const NOTHING_LEFT_MARKER = 'nothing is left to refund';

const refundId = (bookingId: string, kind: RefundKind, ref: string) => `refund:${bookingId}:${kind}:${ref}`;

export { bookingFundsHeld };

const OPEN_REFUND_STATUSES = ['approved', 'pending_approval', 'pending_provider', 'processing', 'succeeded', 'failed'];

/** Approves inside tx: ledger funds held -> refund payable, status pending_provider. */
const approveInTx = async (tx: Tx, id: string, from: string, actor: Actor) => {
  const r = await tx.refund.findUniqueOrThrow({ where: { id } });
  const held = await bookingFundsHeld(tx, r.bookingId, r.customerId);
  // A job not yet allocated and not cancelled will still be served: keep
  // enough held for its allocation (only an overpayment can be refunded).
  const alloc0 = await tx.paymentAllocation.findUnique({ where: { id: r.bookingId } });
  if (!alloc0 && held >= r.amountPesewas) {
    const b = await tx.booking.findUnique({
      where: { id: r.bookingId },
      select: { status: true, pricePesewas: true, price: true },
    });
    if (b && b.status !== 'cancelled' && held - r.amountPesewas < bookingPricePesewas(b)) {
      throw new AppError(
        httpStatus.CONFLICT,
        'This job is still active; cancel it before refunding its payment, or refund after completion',
      );
    }
  }
  if (held < r.amountPesewas) {
    // Funds already allocated to the job (completed): a full manual refund
    // reverses the allocation first (rider share comes back from withdrawable
    // earnings). Never on the automatic path (that job was served).
    const alloc = await tx.paymentAllocation.findUnique({ where: { id: r.bookingId } });
    if (
      r.kind === 'manual' &&
      alloc &&
      alloc.status === 'allocated' &&
      alloc.method === 'momo' &&
      !alloc.disputed &&
      held === 0 &&
      r.amountPesewas === alloc.grossPesewas
    ) {
      await reverseJournal(tx, `job:${r.bookingId}:allocate`, {
        reason: `Refund ${id}`,
        actor: { type: actor.type === 'webhook' ? 'system' : actor.type, id: actor.id },
      });
      await tx.paymentAllocation.updateMany({ where: { id: alloc.id, status: 'allocated' }, data: { status: 'reversed' } });
    } else {
      throw new AppError(
        httpStatus.CONFLICT,
        'The customer funds are already allocated; a partial refund after completion needs a ledger correction',
      );
    }
  }
  const { count } = await tx.refund.updateMany({
    where: { id, status: from },
    data: { status: REFUND_STATUS.pendingProvider, decidedById: actor.id ?? undefined },
  });
  if (count !== 1) throw new AppError(httpStatus.CONFLICT, 'Refund already decided');
  await moneyPostings.postRefundApproved(tx, {
    refundId: id,
    bookingId: r.bookingId,
    customerId: r.customerId,
    amountPesewas: r.amountPesewas,
    actor: { type: actor.type === 'webhook' ? 'system' : actor.type, id: actor.id },
  });
  return r;
};

/**
 * Creates a refund in the caller's transaction. `auto_unassigned` is approved
 * at once (system-caused, CD-40); the other kinds wait in the Finance queue.
 */
export const requestRefundInTx = async (
  tx: Tx,
  p: {
    bookingId: string;
    jobNumber?: string | null;
    customerId: string;
    transactionId?: string | null;
    amountPesewas: number;
    kind: RefundKind;
    reason: string;
    actor: Actor;
    ref?: string;
  },
) => {
  const id = refundId(p.bookingId, p.kind, p.ref ?? p.transactionId ?? 'none');
  const existing = await tx.refund.findUnique({ where: { id } });
  if (existing) return existing;
  const auto = p.kind === 'auto_unassigned';
  // One open refund per payment, whatever the kind (a duplicate refund queued
  // for Finance and a later automatic refund must not both pay out).
  if (p.transactionId && p.kind !== 'manual') {
    const other = await tx.refund.findFirst({
      where: { transactionId: p.transactionId, status: { in: OPEN_REFUND_STATUSES } },
    });
    if (other) return other;
  }
  if (auto) {
    // Re-checked inside the transaction: a job allocated meanwhile was served.
    const alloc = await tx.paymentAllocation.findUnique({ where: { id: p.bookingId } });
    if (alloc && alloc.status === 'allocated') return null;
  }
  if (p.kind !== 'manual') {
    // Never more than this job still holds.
    const held = await bookingFundsHeld(tx, p.bookingId, p.customerId);
    const reserved = await tx.refund.aggregate({
      where: { bookingId: p.bookingId, status: { in: ['pending_approval'] } },
      _sum: { amountPesewas: true },
    });
    const free = held - (reserved._sum.amountPesewas ?? 0);
    if (free <= 0) return null;
    p = { ...p, amountPesewas: Math.min(p.amountPesewas, free) };
  }
  await tx.refund.create({
    data: {
      id,
      bookingId: p.bookingId,
      jobNumber: p.jobNumber ?? undefined,
      customerId: p.customerId,
      transactionId: p.transactionId ?? undefined,
      kind: p.kind,
      amountPesewas: p.amountPesewas,
      status: auto ? 'approved' : REFUND_STATUS.pendingApproval,
      reason: p.reason,
      requestedById: p.actor.id ?? undefined,
    },
  });
  if (auto) await approveInTx(tx, id, 'approved', p.actor);
  await recordJobEvent(tx, {
    bookingId: p.bookingId,
    type: JOB_EVENT.refundRequested,
    actor: { type: p.actor.type === 'staff' ? 'staff' : 'system', id: p.actor.id ?? undefined },
    reason: p.reason,
    data: { refundId: id, kind: p.kind, amountPesewas: p.amountPesewas, automatic: auto },
  });
  return tx.refund.findUniqueOrThrow({ where: { id } });
};

/**
 * CD-40: called when a job ends without service (expired unassigned, or
 * cancelled before completion). Refunds every successful online payment of
 * the job that is still held for the customer. No-op when nothing was paid.
 */
const autoRefundIfPaidUnserved = async (bookingId: string, reason: string) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, userId: true, jobNumber: true, status: true },
  });
  if (!booking || booking.status === 'completed') return [];
  const alloc = await prisma.paymentAllocation.findUnique({ where: { id: bookingId } });
  if (alloc && alloc.status === 'allocated') return []; // served (payment confirmed at pickup)
  const payments = await prisma.transaction.findMany({
    where: { bookingId, type: 'RIDE_PAYMENT', status: 'success', reference: { not: `BK-${bookingId}` } },
  });
  const out = [];
  for (const t of payments) {
    const received = await prisma.ledgerJournal.findUnique({ where: { id: `pay:${t.id}:received` } });
    if (!received) continue; // not in custody on the ledger
    const refund = await ledgerTransaction(tx =>
      requestRefundInTx(tx, {
        bookingId,
        jobNumber: booking.jobNumber,
        customerId: booking.userId,
        transactionId: t.id,
        amountPesewas: received.totalPesewas,
        kind: 'auto_unassigned',
        reason,
        actor: { type: 'system' },
      }),
    );
    if (refund) out.push(refund);
  }
  if (out.length) void processProviderQueue().catch(() => undefined);
  return out;
};

// ---- Finance queue --------------------------------------------------------

/** Staff starts a manual refund; it waits for the approval request (refund.manual). */
const createManualRefund = async (
  p: { bookingId: string; amountPesewas: number; reason: string; approvalRequestId?: string },
  staff: { userId: string; role: string },
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: p.bookingId },
    select: { id: true, userId: true, jobNumber: true },
  });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  const payments = await prisma.transaction.findMany({
    where: { bookingId: p.bookingId, type: 'RIDE_PAYMENT', status: 'success', reference: { not: `BK-${p.bookingId}` } },
    orderBy: { createdAt: 'desc' },
  });
  const paid = payments[0];
  if (!paid) throw new AppError(httpStatus.CONFLICT, 'This job has no successful online payment to refund');
  const already = await prisma.refund.aggregate({
    where: { bookingId: p.bookingId, status: { notIn: [REFUND_STATUS.rejected] } },
    _sum: { amountPesewas: true },
  });
  // Cap: everything this job was paid online, minus refunds already open or paid.
  const paidPesewas = payments.reduce((sum, t) => sum + (t.amountPesewas ?? 0), 0);
  if ((already._sum.amountPesewas ?? 0) + p.amountPesewas > paidPesewas) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Refunds would exceed the amount paid');
  }
  const n = await prisma.refund.count({ where: { bookingId: p.bookingId, kind: 'manual' } });
  return ledgerTransaction(async tx => {
    const r = await requestRefundInTx(tx, {
      bookingId: p.bookingId,
      jobNumber: booking.jobNumber,
      customerId: booking.userId,
      transactionId: paid.id,
      amountPesewas: p.amountPesewas,
      kind: 'manual',
      reason: p.reason,
      actor: { type: 'staff', id: staff.userId },
      ref: `${paid.id}:${n + 1}`,
    });
    if (!r) throw new AppError(httpStatus.CONFLICT, 'Refund could not be created');
    await audit.record(
      {
        actorId: staff.userId,
        actorRole: staff.role,
        action: 'refund.requested',
        entityType: 'refund',
        entityId: r.id,
        after: { amountPesewas: p.amountPesewas, bookingId: p.bookingId },
        reason: p.reason,
      },
      tx,
    );
    return r;
  });
};

/** Links a queued refund to its approval request (one request per refund). */
const linkApproval = async (id: string, approvalRequestId: string) => {
  const current = await prisma.refund.findUnique({ where: { id }, select: { approvalRequestId: true } });
  let replaceable: string | null = null;
  if (current?.approvalRequestId && current.approvalRequestId !== approvalRequestId) {
    // A rejected or cancelled request may be replaced by a new one.
    const prev = await prisma.approvalRequest.findUnique({
      where: { id: current.approvalRequestId },
      select: { status: true },
    });
    if (prev && (prev.status === 'REJECTED' || prev.status === 'CANCELLED')) replaceable = current.approvalRequestId;
  }
  const { count } = await prisma.refund.updateMany({
    // No request linked yet (null or never written), or the closed one found above.
    where: {
      id,
      status: REFUND_STATUS.pendingApproval,
      ...(replaceable ? { approvalRequestId: replaceable } : unset('approvalRequestId')),
    },
    data: { approvalRequestId },
  });
  if (count !== 1) {
    const r = await prisma.refund.findUnique({ where: { id } });
    if (!r) throw new AppError(httpStatus.NOT_FOUND, 'Refund not found');
    if (r.approvalRequestId !== approvalRequestId) {
      throw new AppError(httpStatus.CONFLICT, 'Refund is not waiting for approval or already has a request');
    }
  }
};

/** Executor of an approved `refund.manual` request (idempotent). */
const executeApprovedRefund = async (refund: string, approvalId: string, actor: { userId: string; role: string }) => {
  const r = await prisma.refund.findUnique({ where: { id: refund } });
  if (!r) throw new AppError(httpStatus.NOT_FOUND, 'Refund not found');
  if (r.approvalRequestId && r.approvalRequestId !== approvalId) {
    throw new AppError(httpStatus.CONFLICT, 'Refund belongs to another approval request');
  }
  if (r.status !== REFUND_STATUS.pendingApproval) return { refundId: r.id, status: r.status };
  await ledgerTransaction(async tx => {
    await approveInTx(tx, r.id, REFUND_STATUS.pendingApproval, { type: 'staff', id: actor.userId });
    await audit.record(
      {
        actorId: actor.userId,
        actorRole: actor.role,
        action: 'refund.approved',
        entityType: 'refund',
        entityId: r.id,
        after: { amountPesewas: r.amountPesewas, approvalId },
      },
      tx,
    );
  });
  void processProviderQueue().catch(() => undefined);
  return { refundId: r.id, status: REFUND_STATUS.pendingProvider };
};

const rejectRefund = async (id: string, reason: string, actor: { userId: string; role: string }) => {
  const { count } = await prisma.refund.updateMany({
    where: { id, status: REFUND_STATUS.pendingApproval },
    data: { status: REFUND_STATUS.rejected, decidedById: actor.userId, failureReason: reason },
  });
  if (count !== 1) throw new AppError(httpStatus.CONFLICT, 'Refund is not waiting for approval');
  await audit.record({ actorId: actor.userId, actorRole: actor.role, action: 'refund.rejected', entityType: 'refund', entityId: id, reason });
};

const HAND_PAYABLE: string[] = [REFUND_STATUS.pendingProvider, REFUND_STATUS.processing, REFUND_STATUS.failed];

/** The row state a hand payment was checked against (guards the final update). */
type SeenRefund = { status: string; providerReference: string | null; refundApiAsked?: boolean };

/**
 * P1-MON-HUB2 (review): true when the Hubtel Refund API was asked for this
 * refund (it may still carry it out, whatever happened to the row since).
 * Rows written before `refundApiOrderId` existed keep the order id as their
 * provider reference.
 */
const refundApiAsked = (r: { refundApiOrderId?: string | null; providerRoute?: string | null; providerReference?: string | null }) =>
  Boolean(r.refundApiOrderId) || (r.providerRoute === 'refundApi' && Boolean(r.providerReference));

/**
 * The original payment's Transaction Status Check, for a refund. `status` is
 * Hubtel's word (`Paid`, `Refunded`, ...; '' = no usable answer).
 * `amountPesewas`: undefined = Hubtel named no amount, null = unreadable.
 * Throws when Hubtel cannot be reached.
 */
const readPaymentStatus = async (transactionId: string | null | undefined) => {
  if (!transactionId) return { status: '', amountPesewas: undefined };
  const txn = await prisma.transaction.findUnique({ where: { id: transactionId } });
  if (!txn) return { status: '', amountPesewas: undefined };
  const { fetchCollectionStatus } = await import('../payments/payment.service');
  const data = await fetchCollectionStatus(txn.clientReference);
  const raw = data?.amount ?? data?.Amount;
  let amountPesewas: number | null | undefined;
  if (raw === undefined || raw === null || raw === '') amountPesewas = undefined;
  else {
    try {
      amountPesewas = ghsToPesewas(raw as number | string);
    } catch {
      amountPesewas = null; // never rounded or guessed: a mismatch
    }
  }
  return { status: String(data?.status ?? ''), amountPesewas };
};

/**
 * P1-MON-HUB (review): before a hand payment of a refund that has a Send Money
 * reference, Hubtel is asked about that reference. Paid -> the refund is
 * completed from Hubtel's answer and the hand payment is refused (it would pay
 * the customer twice); still in progress -> refused. A refund in `processing`
 * (sent, outcome not known) is payable by hand only when Hubtel reports it
 * failed or says explicitly that it has no such transaction (HTTP 404), and
 * never in the first 30 minutes after the send; an unclear answer is refused.
 * A refund already `failed` (Hubtel refused it or reported it failed) stays
 * payable unless Hubtel now shows it paid or in progress.
 * Returns the state it saw: `markPaidInLedger` updates only that exact state,
 * so a refund claimed or settled in between is refused (409).
 */
const assertNotPaidByProvider = async (id: string): Promise<SeenRefund> => {
  const r = await prisma.refund.findUnique({ where: { id } });
  if (!r) throw new AppError(httpStatus.NOT_FOUND, 'Refund not found');
  const seen: SeenRefund = {
    status: r.status,
    providerReference: r.providerReference ?? null,
    refundApiAsked: refundApiAsked(r),
  };
  if (!HAND_PAYABLE.includes(r.status)) {
    throw new AppError(httpStatus.CONFLICT, 'Refund is not waiting for payment');
  }
  if (seen.refundApiAsked) {
    // P1-MON-HUB2 (review): the Refund API was asked for this refund, so the
    // original payment is read first. `Refunded` -> completed from Hubtel's
    // answer, hand payment refused. A request still open at Hubtel
    // (`processing`) is never payable by hand; a refused one (`failed`), or
    // one that fell back to Send Money, only while the payment still reads
    // `Paid`. No clear answer -> refused.
    let payment: Awaited<ReturnType<typeof readPaymentStatus>>;
    try {
      payment = await readPaymentStatus(r.transactionId);
    } catch (error) {
      console.error('Payment status check before a hand payment failed:', describeError(error));
      throw new AppError(
        httpStatus.BAD_GATEWAY,
        'Hubtel did not answer the status check of this payment; the refund was not marked paid. Try again.',
        '',
        'PROVIDER_ERROR',
      );
    }
    if (payment.status === 'Refunded') {
      await completeRefundApiRefund(r, payment.amountPesewas, HAND_PAYABLE);
      throw new AppError(
        httpStatus.CONFLICT,
        'Hubtel has already refunded this payment; do not pay it by hand',
        '',
        'REFUND_ALREADY_PAID_BY_PROVIDER',
      );
    }
    if (r.providerRoute === 'refundApi' && r.status === REFUND_STATUS.processing) {
      throw new AppError(
        httpStatus.CONFLICT,
        'This refund was requested from Hubtel and is still in progress; it cannot be paid by hand yet',
        '',
        'REFUND_PAYOUT_PENDING',
      );
    }
    if (payment.status !== 'Paid') {
      throw new AppError(
        httpStatus.CONFLICT,
        'Hubtel did not clearly say that this payment is still not refunded; it cannot be paid by hand yet. Check the Hubtel statement.',
        '',
        'REFUND_PAYOUT_PENDING',
      );
    }
  }
  if (!isRefundPayoutReference(r.providerReference)) return seen;
  if (r.status === REFUND_STATUS.pendingProvider) return seen;
  let checked: Awaited<ReturnType<typeof fetchSendMoneyStatus>>;
  try {
    checked = await fetchSendMoneyStatus(r.providerReference);
  } catch (error) {
    console.error('Refund payout status check failed:', describeError(error));
    throw new AppError(
      httpStatus.BAD_GATEWAY,
      'Hubtel did not answer the status check of this refund payout; it was not marked paid. Try again.',
      '',
      'PROVIDER_ERROR',
    );
  }
  if (checked.status === 'success') {
    if (payoutAmountMatches(checked, refundSentPesewas(r))) {
      const actuals = refundPayoutActuals(r, checked);
      if (await completeProviderRefund(r, { feePesewas: actuals.feePesewas, allowFailed: true })) {
        await alertRefundActuals(r, checked, actuals);
      }
    } else {
      await alertRefundAmountMismatch(r, checked.amountPesewas, refundSentPesewas(r));
    }
    throw new AppError(
      httpStatus.CONFLICT,
      'Hubtel has already paid this refund; do not pay it by hand',
      '',
      'REFUND_ALREADY_PAID_BY_PROVIDER',
    );
  }
  const pendingError = (message: string) => new AppError(httpStatus.CONFLICT, message, '', 'REFUND_PAYOUT_PENDING');
  if (checked.status && checked.status !== 'failed') {
    throw pendingError('The refund payout is still in progress at Hubtel; it cannot be paid by hand yet');
  }
  if (r.status === REFUND_STATUS.processing && checked.status !== 'failed') {
    const sentAt = new Date(r.providerSentAt ?? r.updatedAt ?? 0).getTime();
    if (Date.now() - sentAt < UNCONFIRMED_ALERT_MS) {
      throw pendingError('The refund payout was sent a moment ago; it cannot be paid by hand yet');
    }
    if (checked.record !== 'not_found') {
      throw pendingError(
        'Hubtel did not clearly say that this refund payout failed or does not exist; it cannot be paid by hand yet. Check the Hubtel statement.',
      );
    }
  }
  return seen;
};

/**
 * Finance records a refund paid outside the system. A refund that is in the
 * Send Money queue, being sent or already sent is protected twice: the status
 * check above, and the final update on the exact state that check saw.
 */
const markPaid = async (id: string, providerReference: string, actor: { userId: string; role: string }) => {
  const seen = await assertNotPaidByProvider(id);
  return markPaidInLedger(id, providerReference, actor, seen);
};

const markPaidInLedger = async (
  id: string,
  manualReference: string,
  actor: { userId: string; role: string },
  seen: SeenRefund,
) =>
  ledgerTransaction(async tx => {
    const r = await tx.refund.findUnique({ where: { id } });
    if (!r) throw new AppError(httpStatus.NOT_FOUND, 'Refund not found');
    // A Send Money (RFD) reference is never overwritten: Hubtel can still pay
    // it late, and only that reference finds the payment. The hand payment
    // reference has its own field.
    const sentByProvider = isRefundPayoutReference(seen.providerReference);
    // P1-MON-HUB2 (review): the same for a Refund API order id. Hubtel can
    // still carry that refund out, so the payment stays re-checked.
    const askedRefundApi = seen.refundApiAsked === true;
    const keepReference = sentByProvider || (askedRefundApi && Boolean(seen.providerReference));
    const { count } = await tx.refund.updateMany({
      // Exactly the state the status check saw. `pending_provider` and a
      // `processing` row without a reference are matched on the status alone
      // (the queue claim moves the status and sets the reference in one
      // write; a missing field cannot be matched as null on MongoDB).
      where: {
        id,
        status: seen.status,
        ...(seen.providerReference ? { providerReference: seen.providerReference } : {}),
      },
      data: {
        status: REFUND_STATUS.succeeded,
        manualReference,
        completedAt: new Date(),
        ...(keepReference ? {} : { providerReference: manualReference }),
        ...(sentByProvider ? { handPaidRecheck: true } : {}),
        ...(askedRefundApi ? { refundApiRecheck: true } : {}),
      },
    });
    if (count !== 1) {
      throw new AppError(
        httpStatus.CONFLICT,
        'Refund is not waiting for payment, or it was sent or settled a moment ago; check it again',
        '',
        'REFUND_STATE_CHANGED',
      );
    }
    await moneyPostings.postRefundPaid(tx, {
      refundId: id,
      bookingId: r.bookingId,
      customerId: r.customerId,
      amountPesewas: r.amountPesewas,
      actor: { type: 'staff', id: actor.userId },
    });
    await tx.booking.updateMany({ where: { id: r.bookingId }, data: { isRefunded: true, refundedAt: new Date() } });
    await audit.record(
      {
        actorId: actor.userId,
        actorRole: actor.role,
        action: 'refund.marked_paid',
        entityType: 'refund',
        entityId: id,
        after: {
          providerReference: manualReference,
          sendMoneyReference: sentByProvider ? seen.providerReference : null,
          refundApiAsked: askedRefundApi,
        },
      },
      tx,
    );
    return tx.refund.findUniqueOrThrow({ where: { id } });
  });

let providerRunning = false;
const PROVIDER_BATCH = 20; // provider calls per run
const UNCONFIRMED_ALERT_MS = 30 * 60_000;

/**
 * P1-MON-HUB: the Send Money reference of a refund. It is a hash of the refund
 * id, so one refund has exactly one reference for ever (a second send of the
 * same refund would be refused by Hubtel as a duplicate).
 */
export const refundPayoutReference = (refundIdValue: string) =>
  hubtelReference(
    'RFD',
    crypto.createHash('sha256').update(`refund-payout:${refundIdValue}`).digest('hex').slice(0, 32),
    'payout',
  );

const isRefundPayoutReference = (ref: string | null | undefined): ref is string =>
  typeof ref === 'string' && /^RFD[0-9a-f]{32}$/.test(ref);

const sendMoneyConfigured = () =>
  Boolean(config.HUBTEL_API_ID && config.HUBTEL_API_KEY && config.HUBTEL_PREPAID_ID);

// Days a Send Money refund marked failed is still re-checked for a late
// success (same setting as failed withdrawals); default 3.
const failedRecheckDays = async () => {
  try {
    const v = await getSetting('payout.failedRecheckDays');
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 3;
  } catch {
    return 3;
  }
};

const alertRefundAmountMismatch = (
  r: { id: string; amountPesewas: number },
  providerPesewas?: number | null,
  // P1-MON-HUB6: the `Amount` of the Send Money request when it is not the refund amount.
  sentPesewas?: number,
) =>
  alertPayoutException('REFUND_PAYOUT_AMOUNT_MISMATCH', `refund-amount:${r.id}`, {
    title: 'Hubtel refund amount does not match',
    message:
      'Hubtel reports a refund (or refund payout) whose amount is not the refund amount. The refund was not completed; check the Hubtel statement.',
    data: {
      refundId: r.id,
      expectedPesewas: sentPesewas ?? r.amountPesewas,
      refundPesewas: r.amountPesewas,
      providerPesewas: providerPesewas ?? null,
    },
  });

// ---- P1-MON-HUB6: Send Money refund, fee taken out of the principal ----
type SentRefund = { id: string; amountPesewas: number; providerSentPesewas?: number | null };

/** The `Amount` of the Send Money request of this refund (the refund itself, or grossed up). */
const refundSentPesewas = (r: SentRefund) => sentPesewasOf(r.amountPesewas, r.providerSentPesewas);

/** What Hubtel took and delivered for a paid Send Money refund (actuals). */
const refundPayoutActuals = (r: SentRefund, checked: { feePesewas: number; debitedPesewas?: number }) =>
  payoutActuals({
    netPesewas: r.amountPesewas,
    sentPesewas: refundSentPesewas(r),
    chargesPesewas: checked.feePesewas,
    debitedPesewas: checked.debitedPesewas,
  });

const alertRefundActuals = (r: SentRefund, checked: { feePesewas: number }, actuals: ReturnType<typeof payoutActuals>) =>
  alertPayoutActualsMismatch(
    'refund',
    refundPayoutReference(r.id),
    { netPesewas: r.amountPesewas, sentPesewas: refundSentPesewas(r), chargesPesewas: checked.feePesewas },
    actuals,
  );

type RefundRow = {
  id: string;
  bookingId: string;
  customerId: string;
  amountPesewas: number;
  reason: string;
  jobNumber: string | null;
};

/** Marks a provider-paid refund succeeded and posts the ledger entry, once. */
const completeProviderRefund = async (
  r: Pick<RefundRow, 'id' | 'bookingId' | 'customerId' | 'amountPesewas'> & { refundApiOrderId?: string | null },
  // allowFailed: a Send Money payout reported failed that Hubtel paid after
  // all (failed -> succeeded only on a confirmed success).
  extra: { providerReference?: string; feePesewas?: number; allowFailed?: boolean } = {},
) =>
  ledgerTransaction(async tx => {
    const moved = await tx.refund.updateMany({
      where: {
        id: r.id,
        status: extra.allowFailed
          ? { in: [REFUND_STATUS.processing, REFUND_STATUS.failed] }
          : REFUND_STATUS.processing,
      },
      data: {
        status: REFUND_STATUS.succeeded,
        completedAt: new Date(),
        ...(extra.providerReference ? { providerReference: extra.providerReference } : {}),
        // Paid by Send Money after the Refund API was asked (fallback): the
        // payment is still watched for a late `Refunded`.
        ...(r.refundApiOrderId ? { refundApiRecheck: true } : {}),
      },
    });
    if (moved.count !== 1) return false;
    await moneyPostings.postRefundPaid(tx, {
      refundId: r.id,
      bookingId: r.bookingId,
      customerId: r.customerId,
      amountPesewas: r.amountPesewas,
      feePesewas: extra.feePesewas,
      actor: { type: 'webhook' },
    });
    await tx.booking.updateMany({ where: { id: r.bookingId }, data: { isRefunded: true, refundedAt: new Date() } });
    return true;
  });

/**
 * P1-MON-HUB2 (review): completes a refund Hubtel carried out through the
 * Refund API (the payment reads `Refunded`), once, from one of the `from`
 * statuses. An amount Hubtel names that is not the refund amount completes
 * nothing and alerts. A row that also has a Send Money reference keeps being
 * re-checked on it (that payout would be a second payment).
 */
const completeRefundApiRefund = async (
  r: Pick<RefundRow, 'id' | 'bookingId' | 'customerId' | 'amountPesewas'> & { providerReference?: string | null },
  providerPesewas: number | null | undefined,
  from: string[],
) => {
  if (providerPesewas !== undefined && providerPesewas !== r.amountPesewas) {
    await alertRefundAmountMismatch(r, providerPesewas);
    return false;
  }
  return ledgerTransaction(async tx => {
    const moved = await tx.refund.updateMany({
      where: { id: r.id, status: { in: from } },
      data: {
        status: REFUND_STATUS.succeeded,
        completedAt: new Date(),
        ...(isRefundPayoutReference(r.providerReference) ? { handPaidRecheck: true } : {}),
      },
    });
    if (moved.count !== 1) return false;
    await moneyPostings.postRefundPaid(tx, {
      refundId: r.id,
      bookingId: r.bookingId,
      customerId: r.customerId,
      amountPesewas: r.amountPesewas,
      actor: { type: 'webhook' },
    });
    await tx.booking.updateMany({ where: { id: r.bookingId }, data: { isRefunded: true, refundedAt: new Date() } });
    return true;
  });
};

const failProviderRefund = (id: string, failureReason: string) =>
  prisma.refund.updateMany({
    where: { id, status: REFUND_STATUS.processing },
    data: { status: REFUND_STATUS.failed, failureReason: failureReason.slice(0, 300) },
  });

/**
 * PROVISIONAL (CD-116): pays one approved refund by Hubtel Send Money to the
 * customer's account phone number. Returns true when a request was sent.
 * - The number is the customer's own account number; a number from a
 *   callback is never used (a forged callback could redirect the refund).
 * - The refund is claimed (pending_provider -> processing) together with its
 *   fixed reference BEFORE the call, so it is sent at most once; a refund in
 *   `processing` is never sent again, whatever the answer was.
 * - Only a clear refusal marks it `failed` (Finance pays by hand); an accepted,
 *   duplicate or unknown answer stays `processing` until the status check.
 */
const sendRefundBySendMoney = async (r: RefundRow, gate?: BalanceGate) => {
  const customer = await prisma.user.findUnique({
    where: { id: r.customerId },
    select: { name: true, phoneNumber: true, payoutChannel: true },
  });
  const msisdn = hubtelMsisdn(customer?.phoneNumber);
  const channel = isPayoutChannel(customer?.payoutChannel)
    ? (customer?.payoutChannel as string)
    : momoChannelOfMsisdn(msisdn);
  // No usable MoMo number: stays in the queue for Finance (mark-paid).
  if (!/^233\d{9}$/.test(msisdn) || !channel || r.amountPesewas <= 0) return false;

  const clientReference = refundPayoutReference(r.id);
  // P1-MON-HUB2: balance pre-check before the claim. Not covered = the refund
  // stays queued (`pending_provider`) and is tried again on the next run.
  // (The gate takes the refund amount and grosses it up itself.)
  if (gate && !(await gate.covers(r.amountPesewas, clientReference, channel))) return false;
  // P1-MON-HUB6 (CD-118): the customer must receive the full refund. When
  // Hubtel takes its fee out of the amount sent (payout.feeMode =
  // from_principal) the request `Amount` is the refund plus the fee estimate.
  // It is stored with the claim, before the send; the refund amount, the
  // refund payable and the ledger refund stay `r.amountPesewas`.
  // A mode that cannot be read sends nothing: the refund stays queued.
  let sendPesewas: number;
  try {
    sendPesewas = await payoutSendPesewas(r.amountPesewas, channel);
  } catch (error) {
    console.error('Payout fee mode could not be read; the refund stays queued:', describeError(error));
    return false;
  }
  const claimed = await prisma.refund.updateMany({
    where: { id: r.id, status: REFUND_STATUS.pendingProvider },
    data: {
      status: REFUND_STATUS.processing,
      providerReference: clientReference,
      providerSentAt: new Date(),
      providerRoute: 'sendMoney',
      providerSentPesewas: sendPesewas > r.amountPesewas ? sendPesewas : null,
    },
  });
  if (claimed.count !== 1) return false;

  let sent: Awaited<ReturnType<typeof sendMoney>>;
  try {
    sent = await sendMoney({
      recipientName: customer?.name,
      msisdn,
      channel,
      amountPesewas: sendPesewas,
      callbackUrl: `${config.server_url}/api/v1/payments/refund-callback`,
      description: hubtelDescription(`Borla Borla refund ${r.jobNumber ?? ''}`),
      clientReference,
    });
  } catch (error) {
    // `sendMoney` throws only before anything is sent (its own input checks,
    // a URL that cannot be built); a provider or network answer never throws.
    // Nothing left: the refund goes back to the queue (retryable), it does
    // not sit in `processing`.
    console.error('Refund Send Money was not sent:', describeError(error));
    await prisma.refund.updateMany({
      where: { id: r.id, status: REFUND_STATUS.processing, providerReference: clientReference },
      data: {
        status: REFUND_STATUS.pendingProvider,
        providerReference: null,
        providerSentAt: null,
        providerSentPesewas: null,
        failureReason: 'Not sent: the payout request could not be built',
      },
    });
    return false;
  }
  if (sent.outcome === 'insufficient_balance') {
    await failProviderRefund(r.id, 'Hubtel 4075: disbursement balance too low; pay by hand after the top-up');
    await alertDisbursementBalanceLow(clientReference);
  } else if (sent.outcome === 'not_momo') {
    await failProviderRefund(r.id, 'Hubtel 3050: the customer number is not a mobile money wallet on that network');
  } else if (sent.outcome === 'rejected') {
    await failProviderRefund(r.id, `Hubtel refused the refund payout (${sent.responseCode ?? sent.httpStatus ?? 'refused'})`);
  }
  // accepted / duplicate / unknown: stays `processing`; confirmProviderRefunds
  // reads the status of the same reference.
  return true;
};

// ---- P1-MON-HUB2: Refund API transport with Send Money fallback ----

export const REFUND_API_MIN_PESEWAS = 100; // Hubtel refuses an order under GHS 1 (4000)

type PaymentRow = {
  id: string;
  clientReference: string;
  amountPesewas: number | null;
  checkoutId: string | null;
  hubtelId: string | null;
  providerPaymentMethod: string | null;
  createdAt: Date | string;
};

/**
 * Which stored Hubtel id is the Refund API order id. Setting
 * `refund.api.orderIdSource`: `transactionId` (default: the collection status
 * check's `transactionId`, the id the sandbox accepts, 2026-12-01) or
 * `checkoutId` (refused with 4040 in the sandbox). Both are stored only from a
 * trusted response, never from a callback. One source never stands in for the
 * other.
 */
const refundOrderId = (txn: PaymentRow, source: string) => {
  const id = source === 'transactionId' ? txn.hubtelId : txn.checkoutId;
  return isHubtelOrderId(id) ? id : null;
};

/**
 * The transport of one approved refund. `refundApi` only when Hubtel's Refund
 * API can take it; the reason of a Send Money choice is returned for logs and
 * tests. Pure: no I/O.
 */
export const chooseRefundRoute = (
  r: { amountPesewas: number; providerRoute?: string | null },
  txn: PaymentRow | null,
  o: { provider: string; orderIdSource: string; maxAgeDays: number; now?: Date },
): { route: 'refundApi' | 'sendMoney'; reason: string; orderId?: string } => {
  const viaSendMoney = (reason: string) => ({ route: 'sendMoney' as const, reason });
  if (o.provider !== 'refundApi') return viaSendMoney('provider_setting');
  if (r.providerRoute === 'sendMoney') return viaSendMoney('refund_api_refused');
  if (!txn) return viaSendMoney('no_payment');
  if (txn.amountPesewas !== r.amountPesewas) return viaSendMoney('partial');
  if (r.amountPesewas < REFUND_API_MIN_PESEWAS) return viaSendMoney('under_minimum');
  // Known and not mobile money (card): the Refund API covers mobile money only.
  const method = String(txn.providerPaymentMethod ?? '').trim().toLowerCase();
  if (method && method !== 'mobilemoney') return viaSendMoney('not_mobile_money');
  const ageMs = (o.now ?? new Date()).getTime() - new Date(txn.createdAt).getTime();
  if (!(ageMs <= o.maxAgeDays * 86_400_000)) return viaSendMoney('too_old');
  const orderId = refundOrderId(txn, o.orderIdSource);
  if (!orderId) return viaSendMoney('no_order_id');
  return { route: 'refundApi', reason: 'eligible', orderId };
};

/**
 * P1-MON-HUB3: the payment has no stored transactionId. It is read from the
 * collection status check (a trusted response) and stored on the payment row.
 * Returns the row with the id, or null when Hubtel names none. Throws when
 * Hubtel cannot be reached. The checkoutId is never used in its place.
 *
 * Review fix: the id is taken only from an answer that is this payment: status
 * `Paid`, our clientReference, and the amount of our row (integer pesewas).
 * It is written only while the row has no `hubtelId`; a stored `hubtelId` that
 * is not a usable order id is never replaced (null: not the Refund API).
 */
const loadPaymentTransactionId = async (txn: PaymentRow): Promise<PaymentRow | null> => {
  if (txn.hubtelId) return null;
  const { fetchCollectionStatus } = await import('../payments/payment.service');
  const data = await fetchCollectionStatus(txn.clientReference);
  if (!data || String(data.status ?? '') !== 'Paid') return null;
  if ((data.clientReference ?? data.ClientReference) !== txn.clientReference) return null;
  let paidPesewas: number | null = null;
  try {
    const raw = data.amount ?? data.Amount;
    if (typeof raw === 'number' || typeof raw === 'string') paidPesewas = ghsToPesewas(raw);
  } catch {
    paidPesewas = null;
  }
  if (!Number.isInteger(txn.amountPesewas) || paidPesewas !== txn.amountPesewas) return null;
  const id = data.transactionId ?? data.TransactionId;
  if (!isHubtelOrderId(id)) return null;
  // Only while still unset: a parallel writer's id is never overwritten.
  const stored = await prisma.transaction.updateMany({
    where: { id: txn.id, OR: [{ hubtelId: null }, { hubtelId: { isSet: false } }] },
    data: { hubtelId: id },
  });
  if (stored.count !== 1) return null;
  return { ...txn, hubtelId: id };
};

/**
 * Refund API refused it and nothing was refunded: back to the queue, for Send
 * Money. `refundApiOrderId` stays on the row, so a later `Refunded` on the
 * payment is still noticed (paid twice: Finance case).
 */
const fallBackToSendMoney = (id: string, orderId: string, why: string) =>
  prisma.refund.updateMany({
    where: { id, status: REFUND_STATUS.processing, providerReference: orderId },
    data: {
      status: REFUND_STATUS.pendingProvider,
      providerRoute: 'sendMoney',
      providerReference: null,
      providerSentAt: null,
      failureReason: why.slice(0, 300),
    },
  });

/**
 * Asks the Hubtel Refund API for one refund. Returns true when a request was
 * made. The refund is claimed (pending_provider -> processing, with the order
 * id as its reference) BEFORE the call and is never asked for twice.
 * - 0001 / 202 pending, 4515 / 423 already processing, timeout or 5xx: stays
 *   `processing`; the payment's status check (`Refunded`) completes it.
 * - 4509 not eligible / 4000 under GHS 1 (a 4000 that does not say so is a
 *   plain refusal: `failed`, Finance): Hubtel refunded nothing. The payment
 *   is status-checked first: `Paid` -> Send Money fallback; `Refunded` -> it
 *   stays `processing` and is completed by the confirmation; no clear answer
 *   -> `failed` for Finance (never a blind second payout).
 * - 4000 "Refund amount must be between 0.01 and 0." (nothing left to refund,
 *   so possibly already refunded): stays `processing`, never asked again and
 *   never paid by Send Money; only the payment's status check (`Refunded`,
 *   with the refund amount) completes it.
 * - 3000 order not found / 4040 no completed payment with that id, and any
 *   other refusal: `failed` with Hubtel's message, Finance pays by hand.
 */
const sendRefundByRefundApi = async (r: RefundRow, txn: PaymentRow, orderId: string) => {
  const claimed = await prisma.refund.updateMany({
    where: { id: r.id, status: REFUND_STATUS.pendingProvider },
    data: {
      status: REFUND_STATUS.processing,
      providerReference: orderId,
      providerSentAt: new Date(),
      providerRoute: 'refundApi',
      refundApiOrderId: orderId,
    },
  });
  if (claimed.count !== 1) return false;
  let asked: Awaited<ReturnType<typeof requestHubtelRefund>>;
  try {
    asked = await requestHubtelRefund(orderId, r.amountPesewas);
  } catch (error) {
    // Thrown only before anything is sent: back to the queue, same route.
    console.error('Refund API request was not sent:', describeError(error));
    await prisma.refund.updateMany({
      where: { id: r.id, status: REFUND_STATUS.processing, providerReference: orderId },
      data: { status: REFUND_STATUS.pendingProvider, providerReference: null, providerSentAt: null, refundApiOrderId: null },
    });
    return false;
  }
  const code = asked.responseCode ?? String(asked.httpStatus ?? 'refused');
  switch (asked.outcome) {
    case 'pending':
    case 'already_processing':
    case 'unknown':
      return true;
    case 'nothing_left':
      console.error('Refund API: nothing left to refund on the order; waiting for the payment status check', {
        refundId: r.id,
      });
      // The reason is stored on the row so Finance sees why it waits. The
      // state does not change: still `processing`, never asked again, never
      // paid by Send Money or by hand from this answer.
      await prisma.refund.updateMany({
        where: { id: r.id, status: REFUND_STATUS.processing, providerReference: orderId },
        data: {
          // P1-MON-HUB4: start of the wait before a two-person close.
          nothingLeftAt: new Date(),
          failureReason:
            `Refund API ${code}: Hubtel says ${NOTHING_LEFT_MARKER} on this payment (it may already be refunded). Waiting for the payment status to read Refunded; check the Hubtel statement`.slice(
              0,
              300,
            ),
        },
      });
      return true;
    case 'not_eligible':
    case 'too_small': {
      let paymentStatus = '';
      try {
        const { fetchCollectionStatus } = await import('../payments/payment.service');
        paymentStatus = String((await fetchCollectionStatus(txn.clientReference))?.status ?? '');
      } catch (error) {
        console.error('Payment status check after a Refund API refusal failed:', describeError(error));
      }
      if (paymentStatus === 'Refunded') return true; // already refunded at Hubtel; the confirmation completes it
      if (paymentStatus === 'Paid') {
        await fallBackToSendMoney(r.id, orderId, `Refund API ${code}: not refundable through the API; paid by Send Money`);
      } else {
        await failProviderRefund(
          r.id,
          `Refund API ${code}; the payment status could not be confirmed. Pay by hand after checking the Hubtel statement`,
        );
      }
      return true;
    }
    case 'not_found':
      // Nothing was refunded. Finance sees Hubtel's own message.
      await failProviderRefund(
        r.id,
        `Refund API ${code}: ${asked.message ?? 'Hubtel has no completed payment with this id'}; pay by hand`,
      );
      return true;
    default:
      await failProviderRefund(r.id, `Hubtel refused the refund (${code}); pay by hand`);
      if (asked.httpStatus === 401 || asked.httpStatus === 403) {
        await alertPayoutException('HUBTEL_REFUND_API_REFUSED', 'refund-api-access', {
          title: 'Hubtel Refund API refused our request',
          message:
            'The Hubtel Refund API refused a refund request (keys or server address not allowed). Refunds go to Finance for hand payment until this is fixed.',
          data: { refundId: r.id, httpStatus: asked.httpStatus },
        });
      }
      return true;
  }
};

/**
 * Sends approved refunds to Hubtel when enabled. A refund is claimed with a
 * conditional pending_provider -> processing move, so it is sent at most once;
 * an unclear result stays `processing` until a status check decides.
 */
export const processProviderQueue = async () => {
  if (providerRunning) return { sent: 0 };
  if (((await getSetting('refund.providerCallsEnabled')) as boolean) !== true) return { sent: 0 };
  providerRunning = true;
  let sent = 0;
  try {
    const provider = (await getSetting('refund.provider')) as string;
    const orderIdSource = await hubtelSetting('refund.api.orderIdSource', (v): v is string => typeof v === 'string', 'transactionId');
    const maxAgeDays = await hubtelSetting('refund.api.maxAgeDays', isCount, 45);
    const apiReady = provider === 'refundApi' && refundApiConfigured();
    const payoutReady = sendMoneyConfigured();
    // Oldest first. More rows are read than are sent, so refunds that cannot
    // be sent (no usable number: Finance pays by hand) never starve later ones.
    const queued = await prisma.refund.findMany({
      where: { status: REFUND_STATUS.pendingProvider },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    const gate = openBalanceGate();
    for (const r of queued) {
      if (sent >= PROVIDER_BATCH) break;
      try {
        let txn =
          apiReady && r.transactionId
            ? ((await prisma.transaction.findUnique({ where: { id: r.transactionId } })) as PaymentRow | null)
            : null;
        const routeOptions = { provider: apiReady ? 'refundApi' : 'sendMoney', orderIdSource, maxAgeDays };
        let choice = chooseRefundRoute(r, txn, routeOptions);
        if (txn && choice.reason === 'no_order_id' && orderIdSource === 'transactionId') {
          // Otherwise eligible, only the transactionId is not stored: ask the
          // collection status check for it. Not reachable -> the refund stays
          // queued for the next run (nothing is claimed or sent).
          let withId: PaymentRow | null;
          try {
            withId = await loadPaymentTransactionId(txn);
          } catch (error) {
            console.error('Refund API: the payment transactionId could not be read; refund left queued:', describeError(error));
            continue;
          }
          if (withId) {
            txn = withId;
            choice = chooseRefundRoute(r, txn, routeOptions);
          }
        }
        if (choice.route === 'refundApi' && txn && choice.orderId) {
          if (await sendRefundByRefundApi(r, txn, choice.orderId)) sent++;
        } else if (payoutReady) {
          // Nothing is claimed while the Disbursement account is not configured.
          if (await sendRefundBySendMoney(r, gate)) sent++;
        }
      } catch (error) {
        console.error('Refund provider step failed:', describeError(error));
      }
    }
  } finally {
    providerRunning = false;
  }
  return { sent };
};

/**
 * Completes refunds Hubtel has carried out. Runs from the reconcile cron and
 * after a refund callback; never trusts a callback body.
 * - Send Money refunds (reference `RFD...`, P1-MON-HUB): the Send Money status
 *   check on that reference; `success` completes, `failed` marks it failed.
 * - Refund API refunds: the original payment's Transaction Status Check reads
 *   `Refunded` (and names the refund amount, when it names one). Also for one
 *   marked failed inside the re-check window.
 * - Refunds the Refund API was asked for and that were settled another way
 *   (by hand, Send Money fallback): a late `Refunded` is a second payment,
 *   reported to Finance (case + alert), never posted.
 * - Refunds paid by hand after a Send Money attempt: a late Hubtel success is
 *   reported to Finance (case + alert), never posted.
 */
export const confirmProviderRefunds = async (
  transactionId?: string,
  refundIdValue?: string,
  // Code of the callback that triggered this check (one refund only): a hint
  // for the reason and the balance alert, used only after Hubtel's status
  // check reads `failed`.
  hint: { callbackResponseCode?: string } = {},
) => {
  const scope = refundIdValue ? { id: refundIdValue } : transactionId ? { transactionId } : {};
  const now = new Date();
  const open = await prisma.refund.findMany({
    where: { status: REFUND_STATUS.processing, ...scope },
    // Rotate: least recently checked first (unchecked rows first), so a
    // batch of refunds that never complete cannot starve the others.
    orderBy: { lastCheckedAt: 'asc' },
    take: 20,
  });
  // Send Money refunds marked failed in the last days: Hubtel can pay after a
  // failure report. Only a confirmed success changes them.
  const windowDays = await failedRecheckDays();
  const days = sendMoneyConfigured() ? windowDays : 0;
  const lateFailed =
    days > 0
      ? await prisma.refund.findMany({
          where: {
            status: REFUND_STATUS.failed,
            providerReference: { startsWith: 'RFD' },
            providerSentAt: { gte: new Date(now.getTime() - days * 86_400_000) },
            ...scope,
          },
          orderBy: { lastCheckedAt: 'asc' },
          take: 10,
        })
      : [];
  // Paid by hand after a Send Money attempt: the RFD reference is still
  // re-checked for the same number of days after the hand payment. A Hubtel
  // payment found here is a second payment of the same refund.
  const handPaid =
    days > 0
      ? await prisma.refund.findMany({
          where: {
            status: REFUND_STATUS.succeeded,
            handPaidRecheck: true,
            completedAt: { gte: new Date(now.getTime() - days * 86_400_000) },
            ...scope,
          },
          orderBy: { lastCheckedAt: 'asc' },
          take: 10,
        })
      : [];
  for (const r of handPaid) {
    await prisma.refund.updateMany({ where: { id: r.id }, data: { lastCheckedAt: now } });
    if (!isRefundPayoutReference(r.providerReference) || r.providerReference !== refundPayoutReference(r.id)) continue;
    try {
      const checked = await fetchSendMoneyStatus(r.providerReference);
      if (checked.status !== 'success') continue;
      // No posting and no status change: the refund was already settled by
      // the hand payment. Finance gets a case, an audit row and an alert, and
      // decides how the second payment is recovered. The re-check stops only
      // once the case exists.
      const recorded = await recordRefundPaidTwice({
        refundId: r.id,
        bookingId: r.bookingId,
        customerId: r.customerId,
        amountPesewas: r.amountPesewas,
        providerReference: r.providerReference,
        manualReference: r.manualReference ?? null,
        providerPesewas: checked.amountPesewas ?? null,
      });
      if (recorded.caseId) {
        await prisma.refund.updateMany({
          where: { id: r.id, handPaidRecheck: true },
          data: { handPaidRecheck: false },
        });
      }
    } catch (error) {
      console.error('Hand-paid refund status check failed:', describeError(error));
    }
  }
  // P1-MON-HUB2 (review): refunds the Refund API was asked for and that were
  // then settled another way (by hand, or by Send Money after the fallback).
  // A payment that later reads `Refunded` is a second payment of the refund.
  const apiSettled =
    windowDays > 0
      ? await prisma.refund.findMany({
          where: {
            status: REFUND_STATUS.succeeded,
            refundApiRecheck: true,
            completedAt: { gte: new Date(now.getTime() - windowDays * 86_400_000) },
            ...scope,
          },
          orderBy: { lastCheckedAt: 'asc' },
          take: 10,
        })
      : [];
  for (const r of apiSettled) {
    await prisma.refund.updateMany({ where: { id: r.id }, data: { lastCheckedAt: now } });
    try {
      const payment = await readPaymentStatus(r.transactionId);
      if (payment.status !== 'Refunded') continue;
      const recorded = await recordRefundPaidTwice({
        refundId: r.id,
        bookingId: r.bookingId,
        customerId: r.customerId,
        amountPesewas: r.amountPesewas,
        providerReference: r.refundApiOrderId ?? r.providerReference ?? r.id,
        manualReference: r.manualReference ?? null,
        providerPesewas: payment.amountPesewas ?? null,
        via: 'refundApi',
      });
      if (recorded.caseId) {
        await prisma.refund.updateMany({
          where: { id: r.id, refundApiRecheck: true },
          data: { refundApiRecheck: false },
        });
      }
    } catch (error) {
      console.error('Refund API re-check of a settled refund failed:', describeError(error));
    }
  }
  // Refund API refunds marked failed in the window: Hubtel can still carry
  // one out. Only a `Refunded` payment changes them.
  const lateFailedApi =
    windowDays > 0
      ? await prisma.refund.findMany({
          where: {
            status: REFUND_STATUS.failed,
            providerRoute: 'refundApi',
            providerSentAt: { gte: new Date(now.getTime() - windowDays * 86_400_000) },
            ...scope,
          },
          orderBy: { lastCheckedAt: 'asc' },
          take: 10,
        })
      : [];
  let completed = 0;
  for (const r of [...open, ...lateFailed, ...lateFailedApi]) {
    const wasFailed = r.status === REFUND_STATUS.failed;
    await prisma.refund.updateMany({ where: { id: r.id }, data: { lastCheckedAt: now } });
    if (isRefundPayoutReference(r.providerReference)) {
      // Needs the payout (Send Money) configuration, not the collection one.
      if (!sendMoneyConfigured()) continue;
      // Only the reference this refund was claimed with is ever checked.
      if (r.providerReference !== refundPayoutReference(r.id)) continue;
      try {
        const checked = await fetchSendMoneyStatus(r.providerReference);
        if (checked.status === 'success') {
          const actuals = refundPayoutActuals(r, checked);
          if (!payoutAmountMatches(checked, refundSentPesewas(r))) {
            // Not our amount: nothing completes, Finance checks the statement.
            await alertRefundAmountMismatch(r, checked.amountPesewas, refundSentPesewas(r));
          } else if (await completeProviderRefund(r, { feePesewas: actuals.feePesewas, allowFailed: wasFailed })) {
            completed++;
            await alertRefundActuals(r, checked, actuals);
            if (wasFailed) console.error('ALERT REFUND_PAYOUT_SUCCESS_AFTER_FAILED', { refundId: r.id });
          }
        } else if (wasFailed) {
          // Already failed: `failed` or no record changes nothing.
        } else if (checked.status === 'failed') {
          // Also a 4075 / 3050 that came late (callback after an accepted
          // 0001). Nothing was posted for the payout, so the refund payable
          // stays and Finance pays by hand; processing -> failed happens once.
          const failureCode =
            checked.failureCode ?? (refundIdValue ? payoutFailureCode(hint.callbackResponseCode) : undefined);
          await failProviderRefund(
            r.id,
            failureCode ? `${payoutFailureReason(failureCode)}; pay by hand` : 'Hubtel reported the refund payout failed',
          );
          if (failureCode === '4075') await alertDisbursementBalanceLow(r.providerReference);
        } else if (
          !checked.status &&
          // Since it was sent (`updatedAt` moves with every status check).
          Date.now() - new Date(r.providerSentAt ?? r.updatedAt ?? Date.now()).getTime() > UNCONFIRMED_ALERT_MS
        ) {
          // Hubtel has no usable record of it: never resent; Finance checks
          // the statement and marks it paid or leaves it.
          console.error('ALERT REFUND_PAYOUT_UNCONFIRMED', { refundId: r.id });
        }
      } catch (error) {
        console.error('Refund payout status check failed:', describeError(error));
      }
      continue;
    }
    if (!r.transactionId) continue;
    let payment: Awaited<ReturnType<typeof readPaymentStatus>>;
    try {
      payment = await readPaymentStatus(r.transactionId);
    } catch (error) {
      console.error('Refund status check failed:', describeError(error));
      continue;
    }
    if (payment.status !== 'Refunded') {
      // P1-MON-HUB2: a Refund API refund Hubtel has not carried out a day
      // after the request is shown to the Founders (never asked for again).
      if (
        !wasFailed &&
        r.providerRoute === 'refundApi' &&
        Date.now() - new Date(r.providerSentAt ?? r.updatedAt ?? Date.now()).getTime() > 24 * 60 * 60_000
      ) {
        await alertPayoutException('REFUND_API_UNCONFIRMED', `refund-api-unconfirmed:${r.id}`, {
          title: 'A Hubtel refund is not confirmed',
          message:
            'A refund requested through the Hubtel Refund API is still not shown as refunded after a day. Check the Hubtel statement before paying it by hand.',
          data: { refundId: r.id, amountPesewas: r.amountPesewas },
        }, 24 * 60 * 60_000);
      }
      continue;
    }
    // The amount Hubtel names (when it names one) must be the refund amount.
    const from = wasFailed ? [REFUND_STATUS.processing, REFUND_STATUS.failed] : [REFUND_STATUS.processing];
    if (await completeRefundApiRefund(r, payment.amountPesewas, from)) {
      completed++;
      if (wasFailed) console.error('ALERT REFUND_API_SUCCESS_AFTER_FAILED', { refundId: r.id });
    }
  }
  return { completed };
};

// ---- P1-MON-HUB4 (CD-119): two-person close of a "nothing left" refund -----

const CLOSE_TYPE = 'refund.close_confirmed';
// Payment statuses (lower case) a close may rest on. Hubtel documents `Paid`,
// `Unpaid` and `Refunded` only; any other word is not understood.
const CLOSEABLE_PAYMENT_STATUSES = ['unpaid'];

export const closeConfirmedPayloadSchema = z.object({
  refundId: z.string().min(1).max(200),
  /** Hubtel support case reference or statement reference. */
  providerEvidence: z.string().trim().min(3).max(120),
  note: z.string().trim().min(5).max(500),
});

type CloseCandidate = {
  status: string;
  providerRoute?: string | null;
  providerReference?: string | null;
  failureReason?: string | null;
  nothingLeftAt?: Date | null;
  providerSentAt?: Date | null;
};

/**
 * When Hubtel answered "nothing left to refund" for this refund, or null when
 * the refund is not waiting on that answer. A row written before
 * `nothingLeftAt` existed is recognised by its stored reason and counts from
 * the send (the answer came back in the same call).
 */
export const nothingLeftSince = (r: CloseCandidate): Date | null => {
  if (r.status !== REFUND_STATUS.processing || r.providerRoute !== 'refundApi') return null;
  if (isRefundPayoutReference(r.providerReference)) return null;
  const marked = typeof r.failureReason === 'string' && r.failureReason.includes(NOTHING_LEFT_MARKER);
  if (!marked) return null;
  const at = r.nothingLeftAt ?? r.providerSentAt ?? null;
  return at ? new Date(at) : null;
};

const closeMinWaitHours = async () => {
  const hours = await hubtelSetting('refund.closeConfirmed.minWaitHours', isCount, 24);
  return hours >= 1 ? hours : 24;
};

/** 409 unless the refund waits on "nothing left" and the wait has passed. */
const assertCloseEligible = async (r: CloseCandidate, now = new Date()) => {
  const since = nothingLeftSince(r);
  if (!since) {
    throw new AppError(
      httpStatus.CONFLICT,
      'Only a refund still in progress that Hubtel answered "nothing left to refund" for can be closed this way',
      '',
      'REFUND_CLOSE_NOT_ELIGIBLE',
    );
  }
  const hours = await closeMinWaitHours();
  const allowedAt = new Date(since.getTime() + hours * 3_600_000);
  if (now.getTime() < allowedAt.getTime()) {
    throw new AppError(
      httpStatus.CONFLICT,
      `This refund can be closed only ${hours} hours after the Hubtel answer (from ${allowedAt.toISOString()})`,
      '',
      'REFUND_CLOSE_WAIT',
    );
  }
};

/**
 * Maker step: checks the refund may be closed now and that no other close
 * request is open for it. Returns the refund for the approval request.
 */
const prepareCloseConfirmed = async (id: string, maker: { userId: string }, idempotencyKey: string) => {
  const r = await prisma.refund.findUnique({ where: { id } });
  if (!r) throw new AppError(httpStatus.NOT_FOUND, 'Refund not found');
  await assertCloseEligible(r);
  const open = await prisma.approvalRequest.findFirst({
    where: { type: CLOSE_TYPE, entityType: 'refund', entityId: id, status: { in: ['PENDING', 'APPROVED'] } },
  });
  if (open && !(open.makerId === maker.userId && open.idempotencyKey === idempotencyKey)) {
    throw new AppError(httpStatus.CONFLICT, 'A close request is already open for this refund', '', 'REFUND_CLOSE_REQUEST_OPEN');
  }
  return r;
};

/**
 * P1-MON-HUB4b: a refusal that rests on Hubtel's answer (Paid, no answer, a
 * status that is not understood) ends this request. It is returned, not
 * thrown, so the approvals module stores it as the result of a finished
 * request (EXECUTED, outcome `refused`) that can never run again; Finance
 * files a new close request later, which needs its own approval. Nothing is
 * posted and the refund stays in progress.
 * The refusal is written on the request here, before anything else, so a
 * crash or a failed write afterwards cannot leave it open for a retry that
 * would read Hubtel again; `executeCloseConfirmed` answers a refused request
 * with this stored result.
 */
const refuseClose = async (
  request: { id: string; makerId: string },
  actor: { userId: string; role: string },
  refundId: string,
  code: string,
  message: string,
) => {
  const result = { refundId, status: REFUND_STATUS.processing, outcome: 'refused' as const, code, message };
  await prisma.approvalRequest.updateMany({
    where: { id: request.id, type: CLOSE_TYPE, status: 'APPROVED' },
    data: { status: 'EXECUTED', executedAt: new Date(), executionResult: result, executionError: null },
  });
  // No path stores a close on a refund still in progress today; kept so a
  // refused request can never stay named on the refund.
  await prisma.refund.updateMany({
    where: { id: refundId, status: REFUND_STATUS.processing, closeApprovalId: request.id },
    data: { closeApprovalId: null },
  });
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    action: 'refund.close_confirmed.refused',
    entityType: 'refund',
    entityId: refundId,
    after: { approvalId: request.id, makerId: request.makerId, code },
    reason: message,
  });
  return result;
};

/**
 * P1-MON-HUB4b: closes the check-then-create gap of the maker step. Of the
 * open close requests of one refund the oldest stands; the maker route
 * cancels any other right after creating it.
 */
const isFirstOpenClose = async (refundId: string, requestId: string) => {
  const open = await prisma.approvalRequest.findMany({
    where: { type: CLOSE_TYPE, entityType: 'refund', entityId: refundId, status: { in: ['PENDING', 'APPROVED'] } },
    select: { id: true, createdAt: true },
  });
  const [first] = open.sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt) || (a.id < b.id ? -1 : 1));
  return !first || first.id === requestId;
};

/**
 * Executor of an approved `refund.close_confirmed` request. Idempotent on the
 * request id; the refund is claimed at most once (processing -> succeeded,
 * no close stored yet) in the transaction that posts the ledger entry.
 * Hubtel's status of the original payment is read first, every time:
 * - `Refunded`: completed the normal way (the amount must match).
 * - `Paid`: refused. Hubtel says the customer still has not been refunded,
 *   which contradicts "nothing left"; closing could hide a refund that is
 *   still owed, and a hand payment could pay twice. A Finance case is opened.
 * - No answer, an answer without a status, or a word Hubtel does not
 *   document: refused (try again); the close never rests on a check that was
 *   not made or not understood.
 *   These three refusals finish the request (`refuseClose`) and a new one can
 *   be filed; every other refusal throws and leaves the request open.
 * - `Unpaid` (the only other documented status): closed as refunded by the
 *   provider, with the same ledger entry a completed refund posts, and the
 *   evidence stored on the row.
 * Status words are compared without case and outer spaces. The request must
 * be the one the checker saw: its entity and amount must be this refund's.
 */
const executeCloseConfirmed = async (
  request: {
    id: string;
    payload: unknown;
    makerId: string;
    entityType?: string | null;
    entityId?: string | null;
    amountPesewas?: number | null;
  },
  actor: { userId: string; role: string },
) => {
  const parsed = closeConfirmedPayloadSchema.safeParse(request.payload);
  if (!parsed.success) {
    throw new AppError(httpStatus.BAD_REQUEST, 'payload needs refundId, providerEvidence (3-120 characters) and note');
  }
  const { refundId: id, providerEvidence, note } = parsed.data;
  if (request.makerId === actor.userId) {
    // Also refused by the approvals module; kept here so the money step never
    // depends on one guard only.
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot approve your own request');
  }
  // A request already refused stays refused, whatever calls this again.
  const stored = await prisma.approvalRequest.findUnique({
    where: { id: request.id },
    select: { status: true, executionResult: true, founderRequired: true },
  });
  const prior = stored?.executionResult as { outcome?: unknown } | null | undefined;
  if (stored?.status === 'EXECUTED' && prior?.outcome === 'refused') return prior;
  const r = await prisma.refund.findUnique({ where: { id } });
  if (!r) throw new AppError(httpStatus.NOT_FOUND, 'Refund not found');
  if (r.status === REFUND_STATUS.succeeded) {
    // Re-run of this request, or completed meanwhile (status check): nothing more.
    return {
      refundId: id,
      status: r.status,
      outcome: r.closeApprovalId === request.id ? 'closed_by_provider_evidence' : 'already_completed',
    };
  }
  if (request.entityType !== 'refund' || request.entityId !== id || request.amountPesewas !== r.amountPesewas) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This request does not name this refund and its amount; prepare a new close request from the refund',
      '',
      'REFUND_CLOSE_REQUEST_MISMATCH',
    );
  }
  // Founder threshold (CD-60), second guard: the approvals module decides it
  // at approval and keeps that answer for retries, so a request approved
  // before the rule applied to this type would pass a retry without it.
  const threshold = Number(await getSetting('approvals.founderThresholdPesewas'));
  if (Number.isFinite(threshold) && r.amountPesewas > threshold && stored?.founderRequired !== true) {
    return refuseClose(
      request,
      actor,
      id,
      'REFUND_CLOSE_FOUNDER_REQUIRED',
      'This amount needs the Founder or a designated deputy and this request was approved without that rule; the refund was not closed. File a new close request.',
    );
  }
  await assertCloseEligible(r);
  const txn = r.transactionId
    ? await prisma.transaction.findUnique({ where: { id: r.transactionId }, select: { id: true } })
    : null;
  if (!txn) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This refund has no payment whose status can be checked',
      '',
      'REFUND_CLOSE_NOT_ELIGIBLE',
    );
  }
  let payment: Awaited<ReturnType<typeof readPaymentStatus>>;
  try {
    payment = await readPaymentStatus(r.transactionId);
  } catch (error) {
    console.error('Payment status check before a refund close failed:', describeError(error));
    return refuseClose(
      request,
      actor,
      id,
      'PROVIDER_ERROR',
      'Hubtel did not answer the status check of this payment; the refund was not closed. File a new close request to try again.',
    );
  }
  const word = payment.status.trim().toLowerCase();
  if (word === 'refunded') {
    const done = await completeRefundApiRefund(r, payment.amountPesewas, [REFUND_STATUS.processing]);
    if (!done) {
      const now = await prisma.refund.findUnique({ where: { id }, select: { status: true } });
      if (now?.status === REFUND_STATUS.succeeded) return { refundId: id, status: now.status, outcome: 'already_completed' };
      throw new AppError(
        httpStatus.CONFLICT,
        'Hubtel reads Refunded with an amount that is not the refund amount; the refund was not closed. Check the Hubtel statement.',
        '',
        'REFUND_CLOSE_AMOUNT_MISMATCH',
      );
    }
    await audit.record({
      actorId: actor.userId,
      actorRole: actor.role,
      action: 'refund.close_confirmed.refunded_at_provider',
      entityType: 'refund',
      entityId: id,
      after: { approvalId: request.id, makerId: request.makerId, providerEvidence, paymentStatus: 'Refunded' },
      reason: note,
    });
    return { refundId: id, status: REFUND_STATUS.succeeded, outcome: 'refunded_at_provider' };
  }
  if (word === 'paid') {
    const recorded = await recordRefundCloseRefused({
      actor,
      refundId: id,
      bookingId: r.bookingId,
      customerId: r.customerId,
      amountPesewas: r.amountPesewas,
      approvalId: request.id,
      providerEvidence,
    });
    return refuseClose(
      request,
      actor,
      id,
      'REFUND_CLOSE_CONTRADICTION',
      `Hubtel still reads this payment as Paid (not refunded); the refund was not closed.${
        recorded.caseId ? ' A Finance case is open for it.' : ''
      } Do not pay it by hand before Hubtel explains the difference.`,
    );
  }
  if (!CLOSEABLE_PAYMENT_STATUSES.includes(word)) {
    return refuseClose(
      request,
      actor,
      id,
      'PROVIDER_ERROR',
      word
        ? 'Hubtel gave a payment status that is not understood; the refund was not closed. Check the Hubtel statement, then file a new close request.'
        : 'Hubtel gave no status for this payment; the refund was not closed. File a new close request to try again.',
    );
  }
  const paymentStatus = payment.status.trim().slice(0, 40);
  const closed = await ledgerTransaction(async tx => {
    const moved = await tx.refund.updateMany({
      // Claimed once: still processing on the Refund API order, no close stored.
      where: {
        id,
        status: REFUND_STATUS.processing,
        providerRoute: 'refundApi',
        ...unset('closeApprovalId'),
      },
      data: {
        status: REFUND_STATUS.succeeded,
        completedAt: new Date(),
        closeEvidence: providerEvidence,
        closeNote: note,
        closeApprovalId: request.id,
      },
    });
    if (moved.count !== 1) return false;
    await moneyPostings.postRefundPaid(tx, {
      refundId: id,
      bookingId: r.bookingId,
      customerId: r.customerId,
      amountPesewas: r.amountPesewas,
      actor: { type: 'staff', id: actor.userId },
    });
    await tx.booking.updateMany({ where: { id: r.bookingId }, data: { isRefunded: true, refundedAt: new Date() } });
    await audit.record(
      {
        actorId: actor.userId,
        actorRole: actor.role,
        action: 'refund.closed_confirmed',
        entityType: 'refund',
        entityId: id,
        before: { status: REFUND_STATUS.processing },
        after: {
          status: REFUND_STATUS.succeeded,
          approvalId: request.id,
          makerId: request.makerId,
          providerEvidence,
          paymentStatus,
          amountPesewas: r.amountPesewas,
        },
        reason: note,
      },
      tx,
    );
    return true;
  });
  const after = await prisma.refund.findUnique({ where: { id }, select: { status: true, closeApprovalId: true } });
  if (!closed && after?.status !== REFUND_STATUS.succeeded) {
    throw new AppError(httpStatus.CONFLICT, 'Refund changed a moment ago; check it again', '', 'REFUND_STATE_CHANGED');
  }
  return {
    refundId: id,
    status: REFUND_STATUS.succeeded,
    outcome: after?.closeApprovalId === request.id ? 'closed_by_provider_evidence' : 'already_completed',
  };
};

const list = async (q: { status?: string; kind?: string; bookingId?: string; page: number; limit: number }) => {
  const where = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.kind ? { kind: q.kind } : {}),
    ...(q.bookingId ? { bookingId: q.bookingId } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.refund.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.limit, take: q.limit }),
    prisma.refund.count({ where }),
  ]);
  return { items, meta: { page: q.page, limit: q.limit, total, totalPage: Math.ceil(total / q.limit) } };
};

const getOne = async (id: string) => {
  const r = await prisma.refund.findUnique({ where: { id } });
  if (!r) throw new AppError(httpStatus.NOT_FOUND, 'Refund not found');
  const journals = await prisma.ledgerJournal.findMany({ where: { id: { startsWith: id } } });
  return { ...r, journals };
};

export const refundServices = {
  requestRefundInTx,
  autoRefundIfPaidUnserved,
  createManualRefund,
  linkApproval,
  executeApprovedRefund,
  rejectRefund,
  markPaid,
  prepareCloseConfirmed,
  isFirstOpenClose,
  executeCloseConfirmed,
  processProviderQueue,
  confirmProviderRefunds,
  list,
  getOne,
};
