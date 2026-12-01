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
// - P1-MON-HUB (CD-116, PROVISIONAL): the Refund API is not one of Borla's
//   allowed Hubtel products. `refund.provider` = `sendMoney` (default) pays
//   the refund by Send Money to the customer's account phone number, with one
//   fixed reference per refund; `refundApi` keeps the old path.
// Refund ids are deterministic ("refund:<bookingId>:<kind>:<paymentId>"), so
// the same payment is never refunded twice by the same path.
import crypto from 'crypto';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import config from '../../config';
import { describeError } from '../../utils/safeLog';
import { hubtelDescription, hubtelMsisdn, hubtelReference, momoChannelOfMsisdn, payoutFailureCode, payoutFailureReason } from '../../utils/hubtel';
import {
  alertDisbursementBalanceLow,
  alertPayoutException,
  fetchSendMoneyStatus,
  payoutAmountMatches,
  sendMoney,
} from '../payments/hubtel.sendMoney';
import { isPayoutChannel } from '../wallets/wallet.constants';
import { getSetting } from '../settings/settings.service';
import { ledgerTransaction, reverseJournal, Tx } from '../ledger/ledger.service';
import { bookingFundsHeld, bookingPricePesewas, moneyPostings } from '../ledger/ledger.postings';
import { audit } from '../audit/audit.service';
import { recordRefundPaidTwice } from '../wallets/payout.incident';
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
    where: { id, status: REFUND_STATUS.pendingApproval, approvalRequestId: replaceable },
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
type SeenRefund = { status: string; providerReference: string | null };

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
  const seen: SeenRefund = { status: r.status, providerReference: r.providerReference ?? null };
  if (!HAND_PAYABLE.includes(r.status)) {
    throw new AppError(httpStatus.CONFLICT, 'Refund is not waiting for payment');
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
    if (payoutAmountMatches(checked, r.amountPesewas)) {
      await completeProviderRefund(r, { feePesewas: checked.feePesewas, allowFailed: true });
    } else {
      await alertRefundAmountMismatch(r, checked.amountPesewas);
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
        ...(sentByProvider ? { handPaidRecheck: true } : { providerReference: manualReference }),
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
        after: { providerReference: manualReference, sendMoneyReference: sentByProvider ? seen.providerReference : null },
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

const alertRefundAmountMismatch = (r: { id: string; amountPesewas: number }, providerPesewas?: number | null) =>
  alertPayoutException('REFUND_PAYOUT_AMOUNT_MISMATCH', `refund-amount:${r.id}`, {
    title: 'Hubtel refund payout amount does not match',
    message:
      'Hubtel reports a paid refund payout whose amount is not the refund amount. The refund was not completed; check the Hubtel statement.',
    data: { refundId: r.id, expectedPesewas: r.amountPesewas, providerPesewas: providerPesewas ?? null },
  });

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
  r: Pick<RefundRow, 'id' | 'bookingId' | 'customerId' | 'amountPesewas'>,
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
const sendRefundBySendMoney = async (r: RefundRow) => {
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
  const claimed = await prisma.refund.updateMany({
    where: { id: r.id, status: REFUND_STATUS.pendingProvider },
    data: { status: REFUND_STATUS.processing, providerReference: clientReference, providerSentAt: new Date() },
  });
  if (claimed.count !== 1) return false;

  let sent: Awaited<ReturnType<typeof sendMoney>>;
  try {
    sent = await sendMoney({
      recipientName: customer?.name,
      msisdn,
      channel,
      amountPesewas: r.amountPesewas,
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

/**
 * Sends approved refunds to Hubtel when enabled. A refund is claimed with a
 * conditional pending_provider -> processing move, so it is sent at most once;
 * an unclear result stays `processing` for Finance to confirm.
 */
export const processProviderQueue = async () => {
  if (providerRunning) return { sent: 0 };
  if (((await getSetting('refund.providerCallsEnabled')) as boolean) !== true) return { sent: 0 };
  providerRunning = true;
  let sent = 0;
  try {
    const provider = (await getSetting('refund.provider')) as string;
    // Oldest first. More rows are read than are sent, so refunds that cannot
    // be sent (no usable number: Finance pays by hand) never starve later ones.
    const queued = await prisma.refund.findMany({
      where: { status: REFUND_STATUS.pendingProvider },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    const due = provider === 'refundApi' ? queued.slice(0, PROVIDER_BATCH) : queued;
    if (provider !== 'refundApi') {
      // Default (CD-116): Send Money. Any amount can be sent. Nothing is
      // claimed while the Disbursement account is not configured.
      if (!(config.HUBTEL_API_ID && config.HUBTEL_API_KEY && config.HUBTEL_PREPAID_ID)) return { sent: 0 };
      for (const r of due) {
        if (sent >= PROVIDER_BATCH) break;
        try {
          if (await sendRefundBySendMoney(r)) sent++;
        } catch (error) {
          console.error('Refund Send Money step failed:', describeError(error));
        }
      }
      return { sent };
    }
    // Lazy import: payment.service imports this module through settlement.
    const { paymentServices } = await import('../payments/payment.service');
    for (const r of due) {
      const txn = r.transactionId ? await prisma.transaction.findUnique({ where: { id: r.transactionId } }) : null;
      // The Hubtel refund API refunds the whole order: only a refund of the
      // full payment goes automatically; partial ones are paid by Finance.
      // Hubtel refunds only whole orders of at least GHS 1 (Refund API).
      if (!txn?.checkoutId || txn.amountPesewas !== r.amountPesewas || r.amountPesewas < 100) continue;
      const claimed = await prisma.refund.updateMany({
        where: { id: r.id, status: REFUND_STATUS.pendingProvider },
        data: { status: REFUND_STATUS.processing },
      });
      if (claimed.count !== 1) continue;
      let res: { responseCode?: string } | null = null;
      try {
        res = (await paymentServices.processRefund(txn.checkoutId, r.reason)) as { responseCode?: string } | null;
        sent++;
      } catch (error) {
        // Only a provider rejection (HTTP 4xx) proves nothing was refunded; a
        // timeout or 5xx stays `processing` for Finance to confirm.
        const status = (error as { statusCode?: number; response?: { status?: number } })?.statusCode;
        if (!status || status >= 500) {
          console.error('Refund provider outcome unknown:', describeError(error));
          continue;
        }
        await prisma.refund.updateMany({
          where: { id: r.id, status: REFUND_STATUS.processing },
          data: { status: REFUND_STATUS.failed, failureReason: (error as Error)?.message?.slice(0, 300) ?? 'Provider error' },
        });
        console.error('Refund provider call failed:', describeError(error));
        continue;
      }
      if (res?.responseCode !== '0000') continue; // stays processing; Finance confirms (mark-paid)
      try {
        await ledgerTransaction(async tx => {
          const moved = await tx.refund.updateMany({
            where: { id: r.id, status: REFUND_STATUS.processing },
            data: { status: REFUND_STATUS.succeeded, completedAt: new Date(), providerReference: txn.checkoutId },
          });
          if (moved.count !== 1) return;
          await moneyPostings.postRefundPaid(tx, {
            refundId: r.id,
            bookingId: r.bookingId,
            customerId: r.customerId,
            amountPesewas: r.amountPesewas,
            actor: { type: 'webhook' },
          });
          await tx.booking.updateMany({ where: { id: r.bookingId }, data: { isRefunded: true, refundedAt: new Date() } });
        });
      } catch (error) {
        // Paid by the provider but not recorded: stays processing (never
        // `failed`, which would invite a second payout).
        console.error('ALERT REFUND_PAID_NOT_RECORDED', { refundId: r.id, error: describeError(error) });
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
 *   `Refunded`.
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
  const days = sendMoneyConfigured() ? await failedRecheckDays() : 0;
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
  const { fetchCollectionStatus } = await import('../payments/payment.service');
  let completed = 0;
  for (const r of [...open, ...lateFailed]) {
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
          if (!payoutAmountMatches(checked, r.amountPesewas)) {
            // Not our amount: nothing completes, Finance checks the statement.
            await alertRefundAmountMismatch(r, checked.amountPesewas);
          } else if (await completeProviderRefund(r, { feePesewas: checked.feePesewas, allowFailed: wasFailed })) {
            completed++;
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
    if (wasFailed || !r.transactionId) continue;
    const txn = await prisma.transaction.findUnique({ where: { id: r.transactionId } });
    if (!txn) continue;
    let data: Record<string, unknown> | null = null;
    try {
      data = await fetchCollectionStatus(txn.clientReference);
    } catch (error) {
      console.error('Refund status check failed:', describeError(error));
      continue;
    }
    if (String(data?.status ?? '') !== 'Refunded') continue;
    await ledgerTransaction(async tx => {
      const moved = await tx.refund.updateMany({
        where: { id: r.id, status: REFUND_STATUS.processing },
        data: { status: REFUND_STATUS.succeeded, completedAt: new Date() },
      });
      if (moved.count !== 1) return;
      await moneyPostings.postRefundPaid(tx, {
        refundId: r.id,
        bookingId: r.bookingId,
        customerId: r.customerId,
        amountPesewas: r.amountPesewas,
        actor: { type: 'webhook' },
      });
      await tx.booking.updateMany({ where: { id: r.bookingId }, data: { isRefunded: true, refundedAt: new Date() } });
    });
    completed++;
  }
  return { completed };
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
  processProviderQueue,
  confirmProviderRefunds,
  list,
  getOne,
};
