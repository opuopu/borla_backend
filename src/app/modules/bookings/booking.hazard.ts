// MA-6b0 (CD-32, CD-41): a rider reports hazardous waste at the pickup. The job is
// cancelled (no cancellation fee, no rider penalty or reliability impact), the rider's
// reservation is released, a safety case is opened and the customer is told what to do.
// Owner decision 2026-11-21: no charge, no rider pay; a paid job is refunded
// automatically in full (CD-40 automatic refund path).
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { describeError } from '../../utils/safeLog';
import { emitToUser } from '../../utils/socket';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import { recordJobEvent, transactionWithRetry } from '../jobEvents/jobEvent.service';
import { moneyPostings } from '../ledger/ledger.postings';
import { notificationService } from '../notifications/notification.service';
import { getSetting } from '../settings/settings.service';
import { openFromHazardReport } from '../supportCases/supportCase.safety';
import { refundServices } from '../refunds/refund.service';

export const HAZARD_REPORTABLE_STATUSES = ['accepted', 'arrived_pickup'] as const;
export const HAZARD_PHOTO_MIN = 1;
export const HAZARD_PHOTO_MAX = 5;
export const HAZARD_CANCEL_REASON = 'hazardous_waste';

type Input = { type: string; note?: string; photos: string[] };

const alreadyReported = () =>
  new AppError(
    httpStatus.CONFLICT,
    'Hazardous waste was already reported for this job',
    '',
    'HAZARD_ALREADY_REPORTED',
  );

const reportHazard = async (bookingId: string, riderId: string, input: Input) => {
  if (input.photos.length < HAZARD_PHOTO_MIN || input.photos.length > HAZARD_PHOTO_MAX) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Attach ${HAZARD_PHOTO_MIN} to ${HAZARD_PHOTO_MAX} photos of the hazardous items`,
    );
  }
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, userId: true, riderId: true, status: true, jobNumber: true },
  });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  if (booking.riderId !== riderId) {
    throw new AppError(httpStatus.FORBIDDEN, 'You are not assigned to this booking');
  }
  if (await prisma.hazardousReport.findUnique({ where: { bookingId }, select: { id: true } })) {
    throw alreadyReported();
  }
  if (!(HAZARD_REPORTABLE_STATUSES as readonly string[]).includes(booking.status)) {
    throw new AppError(
      httpStatus.CONFLICT,
      `Hazardous waste cannot be reported for a job in status "${booking.status}"`,
      '',
      'HAZARD_WRONG_STATUS',
    );
  }

  // One transaction: the conditional status change (the claim), its event and the
  // report row (bookingId unique). A concurrent second report fails on either.
  let report: Awaited<ReturnType<typeof prisma.hazardousReport.create>>;
  try {
    report = await transactionWithRetry(async tx => {
      const { count } = await tx.booking.updateMany({
        where: { id: bookingId, riderId, status: booking.status },
        data: {
          status: 'cancelled',
          cancelledAt: new Date(),
          cancellationReason: HAZARD_CANCEL_REASON,
          riderSearchStatus: 'cancelled',
          nextRiderSearchAt: null,
          riderSearchLockUntil: null,
        },
      });
      if (count !== 1) {
        throw new AppError(
          httpStatus.CONFLICT,
          'The booking changed while reporting; please refresh and try again',
        );
      }
      await recordJobEvent(tx, {
        bookingId,
        type: JOB_EVENT.hazardousReported,
        fromStatus: booking.status,
        toStatus: 'cancelled',
        actor: { type: 'rider', id: riderId },
        reason: HAZARD_CANCEL_REASON,
        data: { type: input.type, photoCount: input.photos.length },
      });
      return tx.hazardousReport.create({
        data: {
          bookingId,
          jobNumber: booking.jobNumber ?? null,
          riderId,
          customerId: booking.userId,
          type: input.type,
          note: input.note?.trim() || null,
          photos: input.photos,
        },
      });
    });
  } catch (e) {
    if ((e as { code?: string })?.code === 'P2002') throw alreadyReported();
    throw e;
  }

  // The rider's reservation is given back (a legitimate cancel, no penalty).
  await transactionWithRetry(tx =>
    moneyPostings.releaseReservations(tx, bookingId, 'job_cancelled'),
  ).catch(error =>
    console.error('Reservation release after hazard report failed:', describeError(error)),
  );

  // Owner decision 2026-11-21: a paid job stopped for hazardous waste gets the
  // automatic full refund (CD-40 path; verifies payment, not served, no
  // existing refund; idempotent). Failure is logged and never undoes the cancel;
  // Operations sees it on the safety case.
  await refundServices
    .autoRefundIfPaidUnserved(
      bookingId,
      'Pickup stopped: hazardous items reported by the rider (automatic refund)',
    )
    .catch(error =>
      console.error('Automatic refund after hazard report failed:', describeError(error)),
    );

  // The safety case never undoes the cancel.
  let caseId: string | null = null;
  try {
    const rider = await prisma.user.findUnique({
      where: { id: riderId },
      select: { role: true, zoneId: true },
    });
    const supportCase = await openFromHazardReport(
      {
        id: report.id,
        riderId,
        bookingId,
        jobNumber: booking.jobNumber,
        type: input.type,
      },
      { role: rider?.role ?? 'rider', zoneId: rider?.zoneId ?? null },
    );
    caseId = supportCase.id;
  } catch (e) {
    console.error('Hazard safety case not opened:', describeError(e));
  }

  await notifyCustomer(booking.userId, bookingId, booking.jobNumber ?? null, input.type);

  return { ...report, caseId: caseId ?? report.caseId ?? null, status: 'cancelled' as const };
};

// Best effort: the cancel has happened already, so a failed notice is only logged.
const notifyCustomer = async (
  customerId: string,
  bookingId: string,
  jobNumber: string | null,
  type: string,
) => {
  try {
    const guidance = await getSetting('hazard.customerGuidance');
    const data = { bookingId, jobNumber, hazardType: type, guidance, status: 'cancelled' };
    await notificationService.createNotificationForUsers([customerId], {
      type: 'job_hazardous_reported',
      title: 'Pickup cancelled: hazardous items',
      message: guidance,
      data,
    } as never);
    emitToUser(customerId, JOB_EVENT.hazardousReported, { ...data, message: guidance });
  } catch (e) {
    console.error('Hazard customer notice failed:', describeError(e));
  }
};

/** The customer, the assigned rider or staff may read the report. Others see "not found". */
const getHazardReport = async (
  bookingId: string,
  caller: { userId: string; role: string },
  staffRoles: string[],
) => {
  const report = await prisma.hazardousReport.findUnique({ where: { bookingId } });
  const allowed =
    report &&
    (report.customerId === caller.userId ||
      report.riderId === caller.userId ||
      staffRoles.includes(caller.role));
  if (!report || !allowed) {
    throw new AppError(httpStatus.NOT_FOUND, 'No hazardous-waste report for this job');
  }
  // The customer's copy carries the guidance text; the rider and staff see the report.
  const guidance =
    report.customerId === caller.userId ? await getSetting('hazard.customerGuidance') : undefined;
  return guidance ? { ...report, guidance } : report;
};

export const hazardServices = { reportHazard, getHazardReport };
