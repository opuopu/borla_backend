// P1-MON-HUB (review): durable Finance record for a payout that Hubtel paid
// after it was reversed here and whose amount could not be taken back from the
// rider's withdrawable earnings (already withdrawn again). A log line is not
// enough: one support case (category `payment`, priority high) is opened per
// payout reference, with an audit row. Nothing here changes a balance.
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { audit } from '../audit/audit.service';
import { alertPayoutException } from '../payments/hubtel.sendMoney';

export type UnrecoveredPayout = {
  transactionId: string;
  riderId: string;
  clientReference: string;
  amountPesewas: number;
  feePesewas: number;
};

export const unrecoveredPayoutSubject = (clientReference: string) =>
  `Payout paid after reversal, not recovered: ${clientReference}`;

/**
 * Opens the Finance case once per reference (a repeat returns the first one).
 * Never throws: the caller is a status check that must still answer.
 */
export const recordUnrecoveredPayout = async (p: UnrecoveredPayout) => {
  const subject = unrecoveredPayoutSubject(p.clientReference);
  try {
    const existing = await prisma.supportCase.findFirst({
      where: { subject, category: 'payment' },
      select: { id: true },
    });
    if (existing) return { caseId: existing.id, created: false };

    // Lazy import: the support module reaches back into payments.
    const { addEvent, initialDue, newCaseNumber } = await import('../supportCases/supportCase.service');
    const rider = await prisma.user.findUnique({ where: { id: p.riderId }, select: { zoneId: true } });
    const data = {
      source: 'payout_paid_after_reversal',
      riderId: p.riderId,
      transactionId: p.transactionId,
      clientReference: p.clientReference,
      amountPesewas: p.amountPesewas,
      feePesewas: p.feePesewas,
    };
    let created: { id: string; caseNumber: string } | null = null;
    for (let attempt = 1; !created; attempt++) {
      try {
        created = await prisma.supportCase.create({
          data: {
            ...(await initialDue(new Date(), 'high')),
            caseNumber: newCaseNumber(),
            // No requester: an internal Finance case, not shown in the rider's own list.
            requesterId: null,
            requesterRole: 'rider',
            zoneId: rider?.zoneId ?? null,
            channel: 'in_app',
            category: 'payment',
            priority: 'high',
            subject,
          },
          select: { id: true, caseNumber: true },
        });
      } catch (error) {
        // Case number collision only.
        if ((error as { code?: string })?.code === 'P2002' && attempt < 3) continue;
        throw error;
      }
    }
    await addEvent(
      created.id,
      'created',
      null,
      'Hubtel paid this withdrawal after it was reversed. The rider had already used the returned earnings, so the amount could not be taken back. Finance: recover it from the rider or prepare a write-off.',
      data,
    );
    await audit.record({
      actorId: null,
      actorRole: 'system',
      action: 'wallet.payout.unrecovered',
      entityType: 'transaction',
      entityId: p.transactionId,
      after: { ...data, caseId: created.id },
    });
    await alertPayoutException('PAYOUT_PAID_AFTER_REVERSAL_UNRECOVERED', `unrecovered:${p.clientReference}`, {
      title: 'A reversed payout was paid by Hubtel',
      message: `Hubtel paid a withdrawal that was already reversed and the amount could not be taken back. Case ${created.caseNumber} was opened for Finance.`,
      data: { clientReference: p.clientReference, amountPesewas: p.amountPesewas, caseId: created.id },
    });
    return { caseId: created.id, created: true };
  } catch (error) {
    console.error('ALERT PAYOUT_UNRECOVERED_NOT_RECORDED', {
      clientReference: p.clientReference,
      error: describeError(error),
    });
    return { caseId: null, created: false };
  }
};

/**
 * A later re-check took the amount back from the rider's earnings after all.
 * When a Finance case is open for this payout, a case event and an audit row
 * say so, so Finance does not recover the amount a second time. The case
 * stays open for Finance to close. Never throws.
 */
export const noteRecoveredPayout = async (p: UnrecoveredPayout) => {
  try {
    const found = await prisma.supportCase.findFirst({
      where: { subject: unrecoveredPayoutSubject(p.clientReference), category: 'payment' },
      select: { id: true, caseNumber: true },
    });
    if (!found) return { caseId: null, noted: false };
    const { addEvent } = await import('../supportCases/supportCase.service');
    await addEvent(
      found.id,
      'note',
      null,
      'RECOVERED AUTOMATICALLY: a later status check took the full amount back from the withdrawable earnings of the rider (ledger journal "paid-after-failure"). Do not recover it again; close this case.',
      {
        source: 'payout_paid_after_reversal_recovered',
        transactionId: p.transactionId,
        clientReference: p.clientReference,
        amountPesewas: p.amountPesewas,
      },
    );
    await audit.record({
      actorId: null,
      actorRole: 'system',
      action: 'wallet.payout.recovered',
      entityType: 'transaction',
      entityId: p.transactionId,
      after: { clientReference: p.clientReference, amountPesewas: p.amountPesewas, riderId: p.riderId, caseId: found.id },
    });
    await alertPayoutException('PAYOUT_PAID_AFTER_REVERSAL_RECOVERED', `recovered:${p.clientReference}`, {
      title: 'A reversed payout was recovered',
      message: `The amount of a payout Hubtel paid after its reversal was taken back from the rider earnings. Case ${found.caseNumber} can be closed; do not recover it again.`,
      data: { clientReference: p.clientReference, amountPesewas: p.amountPesewas, caseId: found.id },
    });
    return { caseId: found.id, noted: true };
  } catch (error) {
    console.error('ALERT PAYOUT_RECOVERY_NOT_NOTED', {
      clientReference: p.clientReference,
      error: describeError(error),
    });
    return { caseId: null, noted: false };
  }
};

export type RefundPaidTwice = {
  refundId: string;
  bookingId: string;
  customerId: string;
  amountPesewas: number;
  providerReference: string;
  manualReference: string | null;
  /** Amount Hubtel names for its payment (may differ from the refund). */
  providerPesewas: number | null;
  /** `refundApi` = the second payment is a Hubtel Refund API refund of the payment. */
  via?: 'sendMoney' | 'refundApi';
};

export const refundPaidTwiceSubject = (providerReference: string) =>
  `Refund paid twice (by hand and by Hubtel): ${providerReference}`;

/**
 * A refund Finance paid by hand that Hubtel also paid on its Send Money
 * reference (late). Nothing is posted: the second payment is money to get
 * back from the customer, which Finance decides. One case per reference, an
 * audit row and a Founder alert. Never throws; `caseId` null = not recorded
 * (the caller keeps re-checking).
 */
export const recordRefundPaidTwice = async (p: RefundPaidTwice) => {
  const subject = refundPaidTwiceSubject(p.providerReference);
  try {
    const existing = await prisma.supportCase.findFirst({
      where: { subject, category: 'payment' },
      select: { id: true },
    });
    if (existing) return { caseId: existing.id, created: false };
    const { addEvent, initialDue, newCaseNumber } = await import('../supportCases/supportCase.service');
    const data = { source: 'refund_paid_twice', ...p };
    let created: { id: string; caseNumber: string } | null = null;
    for (let attempt = 1; !created; attempt++) {
      try {
        created = await prisma.supportCase.create({
          data: {
            ...(await initialDue(new Date(), 'high')),
            caseNumber: newCaseNumber(),
            // Internal Finance case: not shown in the customer's own list.
            requesterId: null,
            requesterRole: 'user',
            channel: 'in_app',
            category: 'payment',
            priority: 'high',
            subject,
            bookingId: p.bookingId,
          },
          select: { id: true, caseNumber: true },
        });
      } catch (error) {
        // Case number collision only.
        if ((error as { code?: string })?.code === 'P2002' && attempt < 3) continue;
        throw error;
      }
    }
    await addEvent(
      created.id,
      'created',
      null,
      p.via === 'refundApi'
        ? 'This refund was already paid (by hand or by Send Money) and Hubtel later refunded the original payment through its Refund API. The customer received it twice. Nothing was posted for the second payment. Finance: recover it from the customer or prepare a ledger correction.'
        : 'This refund was paid by hand and Hubtel later paid the same refund by Send Money. The customer received it twice. Nothing was posted for the second payment. Finance: recover it from the customer or prepare a ledger correction.',
      data,
    );
    await audit.record({
      actorId: null,
      actorRole: 'system',
      action: 'refund.paid_twice',
      entityType: 'refund',
      entityId: p.refundId,
      after: { ...data, caseId: created.id },
    });
    await alertPayoutException('REFUND_PAID_TWICE', `refund-twice:${p.refundId}`, {
      title: 'A refund was paid twice',
      message: `Hubtel paid a refund that had already been paid. Case ${created.caseNumber} was opened for Finance.`,
      data: { refundId: p.refundId, amountPesewas: p.amountPesewas, caseId: created.id },
    });
    return { caseId: created.id, created: true };
  } catch (error) {
    console.error('ALERT REFUND_PAID_TWICE_NOT_RECORDED', { refundId: p.refundId, error: describeError(error) });
    return { caseId: null, created: false };
  }
};

export type RefundCloseRefused = {
  refundId: string;
  bookingId: string;
  customerId: string;
  amountPesewas: number;
  approvalId: string;
  providerEvidence: string;
  /** The approver whose execution was refused. */
  actor: { userId: string; role: string };
};

export const refundCloseRefusedSubject = (refundId: string) =>
  `Refund close refused, Hubtel still reads Paid: ${refundId}`;

/**
 * P1-MON-HUB4: an approved close of a "nothing left to refund" refund was
 * refused because Hubtel's status check still reads the payment as `Paid`.
 * The two answers contradict each other, so Finance takes it up with Hubtel.
 * One case per refund, an audit row and a Founder alert; nothing is posted
 * and the refund does not change. Never throws.
 */
export const recordRefundCloseRefused = async (p: RefundCloseRefused) => {
  const subject = refundCloseRefusedSubject(p.refundId);
  try {
    const existing = await prisma.supportCase.findFirst({
      where: { subject, category: 'payment' },
      select: { id: true },
    });
    if (existing) return { caseId: existing.id, created: false };
    const { addEvent, initialDue, newCaseNumber } = await import('../supportCases/supportCase.service');
    const { actor, ...rest } = p;
    const data = { source: 'refund_close_refused_paid', ...rest };
    let created: { id: string; caseNumber: string } | null = null;
    for (let attempt = 1; !created; attempt++) {
      try {
        created = await prisma.supportCase.create({
          data: {
            ...(await initialDue(new Date(), 'high')),
            caseNumber: newCaseNumber(),
            // Internal Finance case: not shown in the customer's own list.
            requesterId: null,
            requesterRole: 'user',
            channel: 'in_app',
            category: 'payment',
            priority: 'high',
            subject,
            bookingId: p.bookingId,
          },
          select: { id: true, caseNumber: true },
        });
      } catch (error) {
        // Case number collision only.
        if ((error as { code?: string })?.code === 'P2002' && attempt < 3) continue;
        throw error;
      }
    }
    await addEvent(
      created.id,
      'created',
      null,
      'The Hubtel Refund API answered that nothing is left to refund on this payment, but the payment status check still reads Paid. An approved close of the refund was refused and nothing was posted. Finance: ask Hubtel which answer is right before the refund is closed or paid by hand (paying by hand now could pay the customer twice).',
      data,
    );
    await audit.record({
      actorId: actor.userId,
      actorRole: actor.role,
      action: 'refund.close_refused',
      entityType: 'refund',
      entityId: p.refundId,
      after: { ...data, caseId: created.id },
    });
    await alertPayoutException('REFUND_CLOSE_CONTRADICTION', `refund-close:${p.refundId}`, {
      title: 'A refund close was refused',
      message: `Hubtel says nothing is left to refund but still reads the payment as Paid. Case ${created.caseNumber} was opened for Finance.`,
      data: { refundId: p.refundId, amountPesewas: p.amountPesewas, caseId: created.id },
    });
    return { caseId: created.id, created: true };
  } catch (error) {
    console.error('ALERT REFUND_CLOSE_REFUSED_NOT_RECORDED', { refundId: p.refundId, error: describeError(error) });
    return { caseId: null, created: false };
  }
};
