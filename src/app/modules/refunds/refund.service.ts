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
// Refund ids are deterministic ("refund:<bookingId>:<kind>:<paymentId>"), so
// the same payment is never refunded twice by the same path.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { getSetting } from '../settings/settings.service';
import { ledgerTransaction, reverseJournal, Tx } from '../ledger/ledger.service';
import { bookingFundsHeld, bookingPricePesewas, moneyPostings } from '../ledger/ledger.postings';
import { audit } from '../audit/audit.service';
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

/** Finance records a refund paid outside the system (provider calls off). */
const markPaid = async (id: string, providerReference: string, actor: { userId: string; role: string }) =>
  ledgerTransaction(async tx => {
    const r = await tx.refund.findUnique({ where: { id } });
    if (!r) throw new AppError(httpStatus.NOT_FOUND, 'Refund not found');
    const { count } = await tx.refund.updateMany({
      where: { id, status: { in: [REFUND_STATUS.pendingProvider, REFUND_STATUS.processing, REFUND_STATUS.failed] } },
      data: { status: REFUND_STATUS.succeeded, providerReference, completedAt: new Date() },
    });
    if (count !== 1) throw new AppError(httpStatus.CONFLICT, 'Refund is not waiting for payment');
    await moneyPostings.postRefundPaid(tx, {
      refundId: id,
      bookingId: r.bookingId,
      customerId: r.customerId,
      amountPesewas: r.amountPesewas,
      actor: { type: 'staff', id: actor.userId },
    });
    await tx.booking.updateMany({ where: { id: r.bookingId }, data: { isRefunded: true, refundedAt: new Date() } });
    await audit.record(
      { actorId: actor.userId, actorRole: actor.role, action: 'refund.marked_paid', entityType: 'refund', entityId: id, after: { providerReference } },
      tx,
    );
    return tx.refund.findUniqueOrThrow({ where: { id } });
  });

let providerRunning = false;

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
    const due = await prisma.refund.findMany({ where: { status: REFUND_STATUS.pendingProvider }, take: 20 });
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
 * Completes refunds Hubtel has carried out: the original payment's
 * Transaction Status Check reads `Refunded` (Refund API -> status check). Runs
 * from the reconcile cron and after a refund callback; never trusts a
 * callback body.
 */
export const confirmProviderRefunds = async (transactionId?: string) => {
  const open = await prisma.refund.findMany({
    where: {
      status: REFUND_STATUS.processing,
      transactionId: transactionId ? transactionId : { not: null },
    },
    take: 20,
  });
  const { fetchCollectionStatus } = await import('../payments/payment.service');
  let completed = 0;
  for (const r of open) {
    const txn = await prisma.transaction.findUnique({ where: { id: r.transactionId! } });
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
