import { unset } from '../../utils/unset';
import prisma from 'app/shared/prisma';
import AppError from 'app/error/AppError';
import httpStatus from 'http-status';
import { STATUS_MAP } from './booking.constants';
import { Prisma, bookingStatus } from '../../../generated/prisma';
import { getHistoryRange, HistoryFilter } from './booking.history';
import {
  myBookingsStatusWhere,
  riderBookingsStatusWhere,
  riderJobMoney,
  PUBLIC_RIDER_SELECT,
  toPublicRider,
  toCustomerViewForRider,
  riderJobFigures,
  riderPriceSplit,
  toCustomerViewForOffer,
  EMPTY_PRICE_SPLIT,
  POSTED_SPLIT_SELECT,
  derivePaymentStatus,
} from './booking.publicRider';
import {
  ICreateBooking,
  IGetBookingsQuery,
  IUpdateBookingStatus,
} from './booking.interface';
import {
  validateBookingQuery,
  isPointInsideBoundary,
  estimateTimeInMinutes,
  formatEstimatedTime,
} from './booking.utils';
import { calculateDistance } from './../riders/rider.utils';
import {
  bookingPriceBreakdown,
  bookingTaxFields,
  createInitialQuote,
  quoteTaxRatesOf,
  resolveMoneyRates,
  hasPendingQuote,
  isRevisedQuoteExpected,
  noLivePendingQuote,
  pesewasToGhs,
  quoteForBags,
} from '../pricing/pricing.service';
import { describeError } from '../../utils/safeLog';
import { emitToUser } from '../../utils/socket';
import { getRedis } from '../../utils/redis';
import { readLastLocation } from '../../utils/presence';
import { notificationService } from '../notifications/notification.service';
import { rewardPointServices } from '../rewards/rewardPoints.service';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import {
  nextJobNumber,
  recordJobEvent,
  recordNumberedJobEvents,
  staleToConflict,
  transactionWithRetry,
  updateBookingWithEvent,
} from '../jobEvents/jobEvent.service';
import {
  assertRiderCanTakeJob,
  getRiderState,
  jobBags,
  recheckRiderInTransaction,
} from '../dispatch/dispatch.service';
import {
  acceptOfferInTransaction,
  createOffersForJob,
  TManualOffer,
  declineOffer,
  expireOffer,
  expireOverdueOffers,
  liveOffersForRider,
  releaseRider,
} from '../dispatch/dispatch.offers.service';
import { registerOfferTimeoutHandler } from '../dispatch/offerTimers';
import { searchWaitingJobsAfterResponse } from '../dispatch/dispatch.waiting';
import { assertLegacyDisposalStepAllowed } from '../disposal/disposal.guard';
import { registerLateRiderHandler } from '../dispatch/lateRiderTimers';
import {
  afterJobExpiredUnassigned,
  claimReRequest,
  completeReRequest,
  dueLateRiderBookingIds,
  onRiderAccepted,
  processLateRider,
  releaseReRequestClaim,
  retryUnfinishedExpiries,
  cancelHeldScheduledJob,
  SEARCH_PAUSED,
} from '../dispatch/dispatch.late.service';
import {
  getReassignmentInfo,
  reassignmentOf,
} from '../dispatch/dispatch.releaseReason';
import { getSetting } from '../settings/settings.service';
import { moneyPostings } from '../ledger/ledger.postings';
import { pickupCoverage } from '../dispatch/dispatch.coverage';
import { bookingPaymentActual } from '../payments/payment.actual';
import { jobNotice, noticeRecipients } from './booking.notices';
import { sendJobNotices } from './booking.notify';
import { splitStationAddress, stationViewOrNull } from '../stations/station.view';
import { runAfterResponse, stepTimer } from '../../utils/afterResponse';
import { confirmJobPayment } from './booking.payment';
import {
  getScheduleRules,
  planScheduling,
  runIsolatedSteps,
  SEARCH_SCHEDULED,
  startDueScheduledSearches,
} from './booking.schedule';
import { cancellationServices } from '../cancellation/cancellation.service';

// P1-FND-2: actor type of a signed-in caller for job_event rows.
const customerActorType = (role?: string) =>
  role === 'user' || role === 'institute' ? 'customer' : 'staff';

// P1-DSP-2: the customer hears "still searching" at most this often.
const NO_MATCH_NOTICE_EVERY_MS = 15 * 60 * 1000;
// Matching validity from settings (CD-12, 120 min by default).
const matchingValidityMs = async () =>
  Number(await getSetting('dispatch.matchingValidityMinutes')) * 60 * 1000;
const RIDER_SEARCH_LOCK_MS = 2 * 60 * 1000;
// Most open jobs read for one rider's list before zone/capacity filtering.
const AVAILABLE_JOBS_SCAN_LIMIT = 500;

// Helper function to get rider statistics
const getRiderStats = async (riderId: string) => {
  // Get average rating for this rider
  const ratingStats = await prisma.rating.aggregate({
    where: {
      booking: {
        riderId: riderId,
      },
    },
    _avg: {
      rating: true,
    },
    _count: {
      rating: true,
    },
  });

  // Get count of completed bookings
  const completedBookingsCount = await prisma.booking.count({
    where: {
      riderId: riderId,
      status: 'completed',
    },
  });

  return {
    averageRating: ratingStats._avg.rating || 0,
    totalRatings: ratingStats._count.rating || 0,
    completedBookings: completedBookingsCount,
  };
};

const buildBookingNotificationData = (booking: any) => ({
  bookingId: booking.id,
  userId: booking.userId,
  status: booking.status,
  pickupAddress: booking.pickupAddress,
  pickupLocation: booking.pickupLocation,
  wasteCategory: booking.wasteCategory,
  binSize: booking.binSize,
  binQuantity: booking.binQuantity,
  wasteSize: booking.wasteSize,
  estimatedDistance: booking.estimatedDistance,
  estimatedTime: booking.estimatedTime,
  price: booking.price,
});

/** Run one durable rider-search pass. A short database lock prevents two app
 * instances from processing the same booking at the same time. */
const processRiderSearch = async (bookingId: string, manual?: TManualOffer) => {
  const now = new Date();
  const lockUntil = new Date(now.getTime() + RIDER_SEARCH_LOCK_MS);
  const lock = await prisma.booking.updateMany({
    where: {
      id: bookingId,
      status: 'pending',
      AND: [unset('riderId')],
      riderSearchStatus: 'active',
      OR: [
        { riderSearchLockUntil: null },
        { riderSearchLockUntil: { isSet: false } },
        { riderSearchLockUntil: { lt: now } },
      ],
    },
    data: { riderSearchLockUntil: lockUntil },
  });

  if (lock.count === 0) return null;

  try {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            profilePicture: true,
          },
        },
      },
    });

    if (!booking || booking.status !== 'pending' || booking.riderId)
      return null;

    const expiresAt =
      booking.riderSearchExpiresAt ||
      new Date(now.getTime() + (await matchingValidityMs()));

    if (expiresAt <= now) {
      const expiredCount = await updateBookingWithEvent(
        {
          id: booking.id,
          status: 'pending',
          AND: [unset('riderId')],
          riderSearchStatus: 'active',
        },
        {
          riderSearchStatus: 'expired',
          nextRiderSearchAt: null,
          riderSearchLockUntil: null,
          creatorSearchExpiredNotifiedAt: now,
        },
        {
          bookingId: booking.id,
          type: JOB_EVENT.searchExpired,
          fromStatus: 'pending',
          toStatus: 'pending',
          actor: { type: 'system' },
          data: { searchCycle: booking.riderSearchCycle },
        },
      );

      if (expiredCount > 0) {
        emitToUser(booking.userId, 'booking:rider-search-expired', {
          bookingId: booking.id,
          searchCycle: booking.riderSearchCycle,
          canRequestAgain: true,
          message:
            'No rider accepted your booking within the search time. You can request another rider search.',
        });
        await sendJobNotices(
          'search_expired',
          {
            id: booking.id,
            userId: booking.userId,
            jobNumber: (booking as { jobNumber?: string | null }).jobNumber,
          },
          {
            type: 'booking_rider_search_expired',
            data: { searchCycle: booking.riderSearchCycle, canRequestAgain: true },
          },
        ).catch(error =>
          // A failed notice must not skip the refund hook below.
          console.error('Search-expired notice failed:', describeError(error)),
        );
        // P1-DSP-3: EXPIRED_UNASSIGNED marker, Operations alert, refund hook.
        await afterJobExpiredUnassigned(booking.id).catch(error =>
          console.error('Expiry follow-up failed:', describeError(error)),
        );
      }
      return null;
    }

    // P1-DSP-2: sequential offers to eligible riders (P1-DSP-1 pipeline),
    // nearest first, 30 s each (zone setting); decline/timeout -> next rider.
    if (!booking.riderSearchExpiresAt || !booking.riderSearchStartedAt) {
      await prisma.booking.updateMany({
        where: { id: booking.id, status: 'pending', riderSearchStatus: 'active' },
        data: {
          riderSearchStartedAt: booking.riderSearchStartedAt || now,
          riderSearchExpiresAt: expiresAt,
        },
      });
    }
    const riderPayload = {
      ...buildBookingNotificationData(booking),
      jobNumber: booking.jobNumber,
      bagCount: booking.bagCount ?? booking.binQuantity,
      // MA-8f: cash vs MoMo decides the offer card's price label.
      paymentMethod: booking.paymentMethod,
      // MA-2y: integer pesewas and kilometres for the offer card.
      ...riderJobFigures(booking),
      // MA-8f: price, commission and "You keep" (read-only, pesewas).
      ...(await riderPriceSplit(booking)),
      createdAt: booking.createdAt,
      // MA-1z2: before assignment the rider sees the customer's name and photo only.
      user: toCustomerViewForOffer(booking.user),
    };
    const outcome = await createOffersForJob(booking, riderPayload, now, manual);

    if (outcome.status === 'aborted') return null;
    if (outcome.status === 'refused') {
      // AP-15d: a manual offer that was not allowed; the search schedule is untouched.
      await prisma.booking.updateMany({
        where: { id: booking.id, status: 'pending', AND: [unset('riderId')] },
        data: { riderSearchLockUntil: null },
      });
      return { offered: 0, status: 'refused' as const, reasons: outcome.reasons };
    }
    if (outcome.status !== 'offered') {
      // Nobody to offer now (or offers still running): look again later,
      // never beyond the job's expiry.
      const nextAt = new Date(
        Math.min(outcome.nextCheckAt.getTime(), expiresAt.getTime()),
      );
      const startedAt = (booking.riderSearchStartedAt ?? now).getTime();
      const notice =
        outcome.status === 'no_candidates' &&
        now.getTime() - (booking.lastNoMatchNoticeAt?.getTime() ?? 0) >=
          NO_MATCH_NOTICE_EVERY_MS &&
        now.getTime() - startedAt >= NO_MATCH_NOTICE_EVERY_MS;
      await prisma.booking.updateMany({
        where: { id: booking.id, status: 'pending', riderSearchStatus: 'active' },
        data: {
          lastRiderSearchAt: now,
          nextRiderSearchAt: nextAt,
          riderSearchLockUntil: null,
          ...(notice ? { lastNoMatchNoticeAt: now } : {}),
        },
      });
      if (notice) {
        emitToUser(booking.userId, 'booking:rider-search-no-match', {
          bookingId: booking.id,
          searchCycle: booking.riderSearchCycle,
          nextSearchAt: nextAt.toISOString(),
          searchExpiresAt: expiresAt.toISOString(),
          message:
            'No rider has accepted your booking yet. We will continue searching.',
        });
      }
      return { offered: 0, status: outcome.status };
    }

    // E2E-49: the lock is normally released with the offer send, so no
    // booking write lands while the offered rider is already accepting.
    if (!outcome.lockReleased) {
      await prisma.booking.updateMany({
        where: { id: booking.id, status: 'pending', AND: [unset('riderId')] },
        data: { riderSearchLockUntil: null },
      });
    }
    return { offered: outcome.offers.length, status: outcome.status };
  } catch (error) {
    await prisma.booking
      .update({
        where: { id: bookingId },
        data: { riderSearchLockUntil: null },
      })
      .catch(() => undefined);
    throw error;
  }
};

/** Offer timer (BullMQ or in-process): expire it, then offer to the next rider. */
const handleOfferTimeout = async (offerId: string) => {
  const bookingId = await expireOffer(offerId);
  if (!bookingId) return;
  try {
    await processRiderSearch(bookingId);
  } finally {
    // E2E-70: the rider is free again; jobs that waited for a busy rider are
    // searched now, not at the next minute pass.
    const offer = await prisma.jobOffer
      .findUnique({ where: { id: offerId }, select: { riderId: true } })
      .catch(() => null);
    if (offer) searchWaitingJobsAfterResponse([offer.riderId], processRiderSearch);
  }
};
registerOfferTimeoutHandler(handleOfferTimeout);

// P1-DSP-3: late rider timers (ETA, +5 warn, +10 reassign and re-match).
const runLateRider = async (bookingId: string, etaAtIso?: string) => {
  const result = await processLateRider(bookingId, new Date(), etaAtIso);
  if (result.rematchBookingId) await processRiderSearch(result.rematchBookingId);
};
registerLateRiderHandler(async (_kind, bookingId, etaAtIso) =>
  runLateRider(bookingId, etaAtIso),
);

const processDueRiderSearches = async () => {
  const now = new Date();
  // MA-5e3: every step is isolated; a failure in one never skips the others.
  await runIsolatedSteps([
    {
      // MA-5e2: held scheduled jobs whose dispatch time has come start now (once).
      name: 'scheduled-dispatch',
      run: async () => {
        for (const scheduledId of await startDueScheduledSearches(
          now,
          await matchingValidityMs(),
        )) {
          try {
            await processRiderSearch(scheduledId);
          } catch (error) {
            console.error(
              `Scheduled dispatch failed for ${scheduledId}:`,
              describeError(error),
            );
          }
        }
      },
    },
    {
      // Safety sweep for offers whose timer was lost (pod restart).
      name: 'offer-expiry',
      run: async () => {
        for (const bookingId of await expireOverdueOffers(now)) {
          try {
            await processRiderSearch(bookingId);
          } catch (error) {
            console.error(
              `Dispatch after offer expiry failed for ${bookingId}:`,
              describeError(error),
            );
          }
        }
      },
    },
    {
      // Safety sweep for late-rider timers that were lost (pod restart).
      name: 'late-rider',
      run: async () => {
        for (const lateId of await dueLateRiderBookingIds(now)) {
          try {
            await runLateRider(lateId);
          } catch (error) {
            console.error(`Late-rider check failed for ${lateId}:`, describeError(error));
          }
        }
      },
    },
    { name: 'active-search', run: () => processActiveSearches(now) },
    {
      // MA-5e3: an expiry whose follow-up (marker + refund hook) never ran.
      name: 'expiry-retry',
      run: () => retryUnfinishedExpiries(),
    },
  ]);
};

const processActiveSearches = async (now: Date) => {
  const bookings = await prisma.booking.findMany({
    where: {
      status: 'pending',
      AND: [unset('riderId')],
      riderSearchStatus: 'active',
      OR: [
        { nextRiderSearchAt: { lte: now } },
        { riderSearchExpiresAt: { lte: now } },
      ],
    },
    select: { id: true },
    orderBy: { nextRiderSearchAt: 'asc' },
    take: 50,
  });

  for (const booking of bookings) {
    try {
      await processRiderSearch(booking.id);
    } catch (error) {
      console.error(
        `Rider search failed for booking ${booking.id}:`,
        describeError(error),
      );
    }
  }
};

// Create a new booking (User)
const createBooking = async (
  userId: string,
  payload: ICreateBooking,
  // P1-DSP-3: set when this job is a re-request of an expired one.
  previous?: { id: string; jobNumber: string | null },
) => {
  // E2E-18: the reads before the write run together (each is a database
  // round trip; one after another they took seconds on a distant database).
  const startedAt = Date.now();
  const [validityMs, user] = await Promise.all([
    matchingValidityMs(),
    // Verify user exists and is not a rider
    prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, isDeleted: true, riskStatus: true },
    }),
  ]);

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  }

  if (user.isDeleted) {
    throw new AppError(httpStatus.FORBIDDEN, 'User account is deleted');
  }

  // P2-RSK-2 (CD-59): a restricted or frozen customer cannot create bookings
  // (login, the account-status view, appeals and support still work).
  if (user.riskStatus === 'restricted' || user.riskStatus === 'frozen') {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Your account is restricted, so you cannot book a pickup right now. Open "Account status" to see why and how to appeal, or contact support.',
      '',
      'RISK_RESTRICTED',
    );
  }

  if (user.role === 'rider') {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Riders cannot create booking requests',
    );
  }

  // Create GeoJSON Point for pickup location
  const pickupLocation: {
    type: 'Point';
    coordinates: [number, number];
  } = {
    type: 'Point',
    coordinates: [payload.pickupLongitude, payload.pickupLatitude],
  };

  // Create GeoJSON Point for dropoff location if provided
  let dropoffLocation = null;
  if (payload.dropoffLatitude && payload.dropoffLongitude) {
    dropoffLocation = {
      type: 'Point',
      coordinates: [payload.dropoffLongitude, payload.dropoffLatitude],
    };
  }

  // E2E-18: started together, awaited below in the order the checks ran
  // before, so the first error a caller sees is unchanged.
  const bags = payload.bagCount ?? payload.binQuantity;
  const later = <T>(p: Promise<T>) => {
    p.catch(() => undefined); // awaited below; never an unhandled rejection
    return p;
  };
  const rulesP = later(getScheduleRules());
  const quoteP = bags == null ? null : later(quoteForBags(bags));
  // P1-MON-3 (CD-52): an unpaid job (MoMo failed after pickup) blocks new bookings.
  const canBookP = later(moneyPostings.assertCustomerCanBook(userId));
  const ratesP = later(resolveMoneyRates());
  // E2E-3: coverage is a warning only; a failed zone read never blocks a booking.
  const coverageP = pickupCoverage(
    payload.pickupLatitude,
    payload.pickupLongitude,
  ).catch(() => null);

  // MA-5e2: scheduled pickups must be a bookable slot; a scheduled job is
  // held (no rider search) until its dispatch start (booking.schedule.ts).
  const schedule = planScheduling(
    payload,
    new Date(),
    await rulesP,
    validityMs,
    { rerequest: !!previous },
  );

  // P1-PRC-1: price = standard bags x bag price (no distance, no weight
  // formula). Legacy app: each binQuantity unit is one standard bag; a
  // declared weight above bags x 13 kg only flags a revised quote at the door.
  if (bags == null || !quoteP) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Number of bags is required');
  }
  const quote = await quoteP;
  const STANDARD_BAG_BIN_SIZE = 'Standard bag';
  await canBookP;
  const rates = await ratesP;
  const readsMs = Date.now() - startedAt;
  const jobNumber = await nextJobNumber();
  const booking = await transactionWithRetry(async tx => {
   const created = await tx.booking.create({
    data: {
      jobNumber,
      ...(previous
        ? { previousJobId: previous.id, previousJobNumber: previous.jobNumber }
        : {}),
      userId,
      wasteCategory: payload.wasteCategory,
      wasteImages: payload.wasteImages,
      binSize: payload.binSize ?? STANDARD_BAG_BIN_SIZE,
      // Kept equal to the priced bags so riders see what was quoted.
      binQuantity: quote.bagCount,
      // MA-1b: without a declared weight, plan each bag at the standard bag
      // weight setting (CD-74), used by capacity and kg reports.
      wasteSize:
        payload.wasteSize ?? quote.bagCount * quote.maxWeightPerBagKg,
      pickupLocation,
      pickupAddress: payload.pickupAddress,
      // MA-8b2 (CD-105): private; never copied into offer/open-job payloads.
      gateNote: payload.gateNote ?? null,
      dropoffLocation,
      dropoffAddress: payload.dropoffAddress,
      vehicleType: payload.vehicleType,
      estimatedDistance: payload.estimatedDistance,
      estimatedTime: payload.estimatedTime,
      paymentMethod: payload.paymentMethod,
      // P1-MON-1: pesewas is the amount; price (GHS) is a legacy mirror.
      price: pesewasToGhs(quote.totalPesewas),
      pricePesewas: quote.totalPesewas,
      // P1-TAX-1 (CD-115): the price is subtotal + tax; lines kept on the job.
      ...bookingTaxFields(quote),
      currency: quote.currency,
      bagCount: quote.bagCount,
      revisedQuoteExpected: isRevisedQuoteExpected(quote, payload.wasteSize),
      neighbours: payload.neighbours || [],
      status: 'pending',
      // Scheduling fields
      isScheduled: schedule.isScheduled,
      scheduledFor: schedule.scheduledFor,
      scheduledDate: payload.scheduledDate,
      riderSearchCycle: 1,
      ...schedule.searchFields,
    },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
          profilePicture: true,
        },
      },
    },
   });
   const initialQuote = await createInitialQuote(
     tx,
     created.id,
     quote,
     { id: userId, role: user.role },
     rates,
   );
   await tx.booking.update({
     where: { id: created.id },
     data: { quoteId: initialQuote.id },
   });
   await recordJobEvent(tx, {
     bookingId: created.id,
     type: JOB_EVENT.created,
     toStatus: 'pending',
     actor: { type: customerActorType(user.role), id: userId },
     data: {
       paymentMethod: payload.paymentMethod,
       isScheduled: schedule.isScheduled,
       ...(schedule.scheduledFor
         ? {
             scheduledFor: schedule.scheduledFor.toISOString(),
             dispatchStartsAt: schedule.searchFields.nextRiderSearchAt.toISOString(),
           }
         : {}),
       quoteId: initialQuote.id,
       bagCount: quote.bagCount,
       totalPesewas: quote.totalPesewas,
       priceVersion: quote.priceVersion,
       ...(previous
         ? { previousJobId: previous.id, previousJobNumber: previous.jobNumber }
         : {}),
     },
   });
   return { ...created, quoteId: initialQuote.id };
  });

  // E2E-18: the first rider search no longer delays the answer (it took most
  // of the wait). It runs right after; if it fails, the search cron picks the
  // job up within a minute (`nextRiderSearchAt` is now).
  if (schedule.dispatchNow) {
    void processRiderSearch(booking.id).catch(error =>
      console.error(
        `First rider search failed for ${booking.id}:`,
        describeError(error),
      ),
    );
  }

  const totalMs = Date.now() - startedAt;
  if (totalMs > 3000) {
    console.warn('[booking:create] slow', { readsMs, totalMs });
  }

  // E2E-3: `coverage.pickupCovered` false = no service zone contains the
  // pickup; the app shows `coverage.warning`.
  return { ...booking, coverage: await coverageP };
};

// Hard delete is allowed only for the owner's own pending, unassigned,
// unpaid booking with no payment transaction; anything else would orphan
// money records (known-issues). Other bookings are cancelled, not deleted.
const deleteBooking = async (bookingId: string, userId: string) => {
  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, userId },
    select: {
      id: true,
      status: true,
      riderId: true,
      isPaid: true,
      isPaidByCustomer: true,
    },
  });
  if (!booking) return null;

  const transactionCount = await prisma.transaction.count({
    where: { bookingId },
  });
  if (
    booking.status !== 'pending' ||
    booking.riderId ||
    booking.isPaid ||
    booking.isPaidByCustomer ||
    transactionCount > 0
  ) {
    throw new AppError(
      httpStatus.CONFLICT,
      'Only an unpaid booking that has not been accepted can be deleted; cancel it instead',
    );
  }

  // The events stay (append-only); job.deleted records who removed the job.
  return transactionWithRetry(async tx => {
   await recordJobEvent(tx, {
     bookingId,
     type: JOB_EVENT.deleted,
     fromStatus: 'pending',
     actor: { type: 'customer', id: userId },
   });
   return tx.booking.delete({
    where: { id: bookingId, userId, status: 'pending', AND: [unset('riderId')] },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
          profilePicture: true,
        },
      },
    },
   });
  });
};

// Get available bookings for riders (within their assigned zone)
const getAvailableBookingsForRider = async (
  riderId: string,
  query: IGetBookingsQuery,
) => {
  // Verify rider exists and is verified, and get their zone
  const rider = await prisma.user.findUnique({
    where: { id: riderId },
    select: {
      role: true,
      riderVerified: true,
      zoneId: true,
      isDeleted: true,
      location: true,
      zone: {
        select: {
          id: true,
          name: true,
          boundary: true,
        },
      },
    },
  });

  if (!rider) {
    throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  }

  if (rider.isDeleted) {
    throw new AppError(httpStatus.FORBIDDEN, 'Rider account is deleted');
  }

  if (rider.role !== 'rider') {
    throw new AppError(httpStatus.FORBIDDEN, 'Only riders can access this');
  }

  if (!rider.riderVerified) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Your rider account is not verified yet',
    );
  }

  if (!rider.zoneId || !rider.zone) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'You have not been assigned to a zone yet. Please contact admin.',
    );
  }

  // Validate and sanitize query parameters
  const { status, page, limit, populateUser } = validateBookingQuery(query);

  const skip = (page - 1) * limit;

  // P1-DSP-1: a rider who cannot take new work (offline, paused, busy with a
  // job, transfer-bound, low wallet when enabled) sees no open jobs.
  const riderState = await getRiderState(riderId);
  const stateMeta = {
    riderState: riderState.state,
    reasons: riderState.reasons,
    loadBags: riderState.loadBags,
    capacityBags: riderState.capacityBags,
  };
  if (!riderState.canReceiveJobs) {
    return {
      bookings: [],
      meta: {
        page,
        limit,
        total: 0,
        totalPage: 0,
        zone: { id: rider.zone.id, name: rider.zone.name },
        ...stateMeta,
      },
    };
  }
  const freeBags = riderState.capacityBags - riderState.loadBags;
  // P1-DSP-2: a rider sees only jobs currently offered to them.
  const offers = await liveOffersForRider(riderId);
  const offerByBooking = new Map(offers.map(o => [o.bookingId, o]));

  const bookingsPipeline: any[] = [
    {
      $match: {
        status: status,
        riderId: null,
        riderSearchStatus: 'active',
        $and: [
          {
            $or: [
              { riderSearchExpiresAt: null },
              {
                riderSearchExpiresAt: {
                  $gt: { $date: new Date().toISOString() },
                },
              },
            ],
          },
        ],
      },
    },
    // {
    //   $match: {
    //     pickupLocation: {
    //       $geoWithin: {
    //         $geometry: zoneBoundary,
    //       },
    //     },
    //   },
    // },
    {
      $sort: { createdAt: -1 },
    },
    // Open jobs live at most the 2-hour search window; zone and capacity are
    // filtered below, then paged.
    {
      $limit: AVAILABLE_JOBS_SCAN_LIMIT,
    },
  ];

  if (populateUser) {
    bookingsPipeline.push(
      {
        $lookup: {
          from: 'User',
          localField: 'userId',
          foreignField: '_id',
          as: 'user',
        },
      },
      {
        $unwind: {
          path: '$user',
          preserveNullAndEmptyArrays: true,
        },
      },
    );
  }

  bookingsPipeline.push({
    $project: {
      _id: 1,
      jobNumber: 1,
      userId: 1,
      riderId: 1,
      wasteCategory: 1,
      wasteImages: 1,
      binSize: 1,
      binQuantity: 1,
      wasteSize: 1,
      pickupLocation: 1,
      pickupAddress: 1,
      dropoffLocation: 1,
      dropoffAddress: 1,
      vehicleType: 1,
      estimatedDistance: 1,
      estimatedTime: 1,
      paymentMethod: 1,
      price: 1,
      pricePesewas: 1,
      subtotalPesewas: 1,
      taxPesewas: 1,
      quoteId: 1,
      bagCount: 1,
      neighbours: 1,
      status: 1,
      isScheduled: 1,
      scheduledFor: 1,
      scheduledDate: 1,
      createdAt: 1,
      updatedAt: 1,
      ...(populateUser
        ? {
            'user._id': 1,
            'user.name': 1,
            'user.profilePicture': 1,
          }
        : {}),
    },
  });

  const candidates = await prisma.booking.aggregateRaw({
    pipeline: bookingsPipeline,
  });

  // P1-DSP-1: only jobs whose pickup is inside the rider's zone and that fit
  // the remaining vehicle capacity (the accept guard applies the same rules).
  const zoneBoundary = rider.zone.boundary;
  const fitting = (Array.isArray(candidates) ? candidates : []).filter(
    (booking: any) => {
      const coords = booking.pickupLocation?.coordinates;
      if (
        !Array.isArray(coords) ||
        coords.length !== 2 ||
        !isPointInsideBoundary(coords as [number, number], zoneBoundary)
      ) {
        return false;
      }
      return (
        offerByBooking.has(booking._id?.$oid) && jobBags(booking) <= freeBags
      );
    },
  );
  const total = fitting.length;
  const bookingsInZone = fitting.slice(skip, skip + limit);

  // Transform the results to match the expected format
  // P1-PRC-1: riders see the job's quoted price; there is no distance charge
  // inside a zone (CD-30).
  const getRiderMainPrice = (booking: any) => Number(booking.price);

  // MA-8f: offer card split per row (read-only); one bad row only loses its split.
  const splits = (
    await Promise.allSettled(
      (Array.isArray(bookingsInZone) ? bookingsInZone : []).map((b: any) =>
        riderPriceSplit(b),
      ),
    )
  ).map(r => (r.status === 'fulfilled' ? r.value : { ...EMPTY_PRICE_SPLIT }));
  const bookings = Array.isArray(bookingsInZone)
    ? bookingsInZone.map((booking: any, i: number) => ({
        id: booking._id.$oid,
        // E2E-62: same keys as the `offer.created` payload, so a listed offer
        // names its job like a pushed one.
        jobId: booking._id.$oid,
        jobNumber: booking.jobNumber ?? null,
        userId: booking.userId.$oid,
        riderId: booking.riderId?.$oid || null,
        wasteCategory: booking.wasteCategory,
        wasteImages: booking.wasteImages,
        binSize: booking.binSize,
        binQuantity: booking.binQuantity,
        wasteSize: booking.wasteSize,
        pickupLocation: booking.pickupLocation,
        pickupAddress: booking.pickupAddress,
        dropoffLocation: booking.dropoffLocation,
        dropoffAddress: booking.dropoffAddress,
        vehicleType: booking.vehicleType,
        estimatedDistance: booking.estimatedDistance,
        estimatedTime: booking.estimatedTime,
        paymentMethod: booking.paymentMethod,
        // Riders see the job's quoted price.
        price: getRiderMainPrice(booking),
        // MA-2y: integer pesewas (null on a legacy job) and km.
        ...riderJobFigures(booking),
        ...splits[i],
        offerId: offerByBooking.get(booking._id.$oid)?.id ?? null,
        offerExpiresAt:
          offerByBooking.get(booking._id.$oid)?.expiresAt ?? null,
        neighbours: booking.neighbours || [],
        status: booking.status,
        createdAt: booking.createdAt,
        updatedAt: booking.updatedAt,
        isScheduled: booking.isScheduled,
        scheduledFor: booking.scheduledFor,
        scheduledDate: booking.scheduledDate,
        user:
          populateUser && booking.user
            ? {
                id: booking.user._id.$oid,
                // MA-1z2: offered, not assigned: name and photo only.
                name: booking.user.name,
                profilePicture: booking.user.profilePicture,
              }
            : null,
      }))
    : [];

  return {
    bookings,
    meta: {
      page,
      limit,
      total,
      totalPage: Math.ceil(total / limit),
      zone: {
        id: rider.zone.id,
        name: rider.zone.name,
      },
      ...stateMeta,
    },
  };
};

const getHistoryPage = async (
  userId: string,
  query: { filter: HistoryFilter; page: number; limit: number },
  role?: string,
) => {
  const { filter, page, limit } = query;
  const range = getHistoryRange(filter);
  const where: Prisma.BookingWhereInput = {
    // Customers see bookings they created; riders see bookings assigned to them.
    ...(role === 'rider' ? { riderId: userId } : { userId }),
    ...(range
      ? {
          OR: [
            { status: 'completed', completedAt: range },
            { status: 'cancelled', cancelledAt: range },
            // Older records may not have a terminal timestamp.
            {
              status: 'completed',
              OR: [{ completedAt: null }, { completedAt: { isSet: false } }],
              createdAt: range,
            },
            {
              status: 'cancelled',
              OR: [{ cancelledAt: null }, { cancelledAt: { isSet: false } }],
              createdAt: range,
            },
          ],
        }
      : { status: { in: ['completed', 'cancelled'] } }),
  };
  const [bookings, total, weight, payment] = await Promise.all([
    prisma.booking.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        status: true,
        wasteSize: true,
        binQuantity: true,
        wasteCategory: true,
        riderId: true,
        rider: { select: { id: true, name: true, profilePicture: true } },
      },
    }),
    prisma.booking.count({ where }),
    prisma.booking.aggregate({
      where: { AND: [where, { status: 'completed' }] },
      _sum: { wasteSize: true },
    }),
    prisma.booking.aggregate({
      where: {
        AND: [
          where,
          {
            isRefunded: false,
            OR: [{ isPaid: true }, { isPaidByCustomer: true }],
          },
        ],
      },
      _sum: { price: true },
    }),
  ]);
  const riderIds = [
    ...new Set(
      bookings
        .map(booking => booking.riderId)
        .filter((id): id is string => !!id),
    ),
  ];
  const riderStats = new Map(
    await Promise.all(
      riderIds.map(async id => [id, await getRiderStats(id)] as const),
    ),
  );
  return {
    summary: {
      filter,
      kgDeposited: Number((weight._sum.wasteSize ?? 0).toFixed(2)),
      paid: Number((payment._sum.price ?? 0).toFixed(2)),
      currency: 'GHS',
    },
    bookings: bookings.map(booking => ({
      id: booking.id,
      status: booking.status,
      statusLabel: booking.status === 'completed' ? 'Completed' : 'Cancelled',
      rider: booking.rider
        ? { ...booking.rider, ...riderStats.get(booking.rider.id) }
        : null,
      wasteSize: booking.wasteSize,
      binQuantity: booking.binQuantity,
      wasteCategory: booking.wasteCategory,
      receipt: {
        bookingId: booking.id,
        detailsEndpoint: `/api/v1/bookings/${booking.id}`,
      },
    })),
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
  };
};

// Get user's own bookings
const getMyBookings = async (userId: string, query: IGetBookingsQuery) => {
  const { page = 1, limit = 10, status } = query;
  const skip = (page - 1) * limit;

  // MA-1z: `open` = every non-final status; `scheduled` = isScheduled jobs not
  // started yet. Other keys map through STATUS_MAP as before.
  const whereCondition: Prisma.BookingWhereInput = {
    userId,
    ...myBookingsStatusWhere(status, STATUS_MAP),
  };

  const [bookings, total] = await Promise.all([
    prisma.booking.findMany({
      where: whereCondition,
      skip,
      take: Number(limit),
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            phoneNumber: true,
            profilePicture: true,
          },
        },
        // MA-1z: public rider view only (no email).
        rider: { select: PUBLIC_RIDER_SELECT },
      },
      orderBy: {
        createdAt: 'desc',
      },
    }),
    prisma.booking.count({ where: whereCondition }),
  ]);

  // Get unique rider IDs from bookings
  const riderIds = [
    ...new Set(bookings.map(b => b.riderId).filter(Boolean) as string[]),
  ];

  // Fetch rider stats for all riders
  const riderStatsMap = new Map();
  await Promise.all(
    riderIds.map(async riderId => {
      const stats = await getRiderStats(riderId);
      riderStatsMap.set(riderId, stats);
    }),
  );

  // MA-6c0: reassignment summary per row (one query for the page).
  const reassignments = await getReassignmentInfo(bookings.map(b => b.id));

  // Attach rider stats to bookings
  const bookingsWithStats = bookings.map(booking => ({
    ...booking,
    reassignment: reassignmentOf(reassignments, booking.id),
    rider: toPublicRider(
      booking.rider,
      booking.status,
      riderStatsMap.get(booking.riderId),
    ),
  }));

  return {
    bookings: bookingsWithStats,
    meta: {
      page: Number(page),
      limit: Number(limit),
      total,
      totalPage: Math.ceil(total / limit),
    },
  };
};

const getRiderAcceptedBookingDetails = async (
  riderId: string,
  query: { page: number; limit: number },
) => {
  const { page, limit } = query;
  const where = { riderId, status: 'accepted' as const };
  const [data, total] = await Promise.all([
    prisma.booking.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: [{ acceptedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        pickupAddress: true,
        pickupLocation: true,
        price: true,
        isPaid: true,
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            phoneNumber: true,
            profilePicture: true,
          },
        },
      },
    }),
    prisma.booking.count({ where }),
  ]);
  return {
    data,
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
  };
};

// Card data for bookings currently waiting for this rider to start collection.
const getAcceptedBookings = async (
  riderId: string,
  query: { page: number; limit: number },
) => {
  const { page, limit } = query;
  const where = { riderId, status: 'accepted' as const };
  const [bookings, total] = await Promise.all([
    prisma.booking.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: [{ acceptedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        status: true,
        pickupAddress: true,
        dropoffAddress: true,
        estimatedDistance: true,
        paymentMethod: true,
        price: true,
        scheduledFor: true,
        acceptedAt: true,
        requestedAt: true,
        user: {
          select: { name: true, role: true, profilePicture: true },
        },
        station: { select: { address: true } },
      },
    }),
    prisma.booking.count({ where }),
  ]);
  const data = bookings.map(({ user, station, ...booking }) => ({
    pickupAddress: booking.pickupAddress,
    estimatedDistance: booking.estimatedDistance,
    price: booking.price,
    customer: {
      name: user.name,
      profilePicture: user.profilePicture,
      roleLabel:
        user.role === 'institute'
          ? 'Institution'
          : user.role === 'user'
            ? 'User'
            : user.role,
    },
    dropoffAddress:
      booking.dropoffAddress ?? (station ? splitStationAddress(station.address).address : null),
    distanceUnit: 'km',
    currency: 'GHS',
    paymentLabel: booking.paymentMethod === 'cash' ? 'Cash' : 'Hubtel',
    displayTime:
      booking.scheduledFor ?? booking.acceptedAt ?? booking.requestedAt,
  }));
  return {
    data,
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
  };
};

// Get rider's accepted bookings
const getRiderBookings = async (riderId: string, query: IGetBookingsQuery) => {
  const { page = 1, limit = 10, status } = query;
  const skip = (page - 1) * limit;

  // MA-2w: `open` = all non-final statuses; `scheduled` = scheduled, not
  // started, time still ahead. Other keys map through STATUS_MAP as before.
  const whereCondition: Prisma.BookingWhereInput = {
    riderId,
    ...riderBookingsStatusWhere(status, STATUS_MAP),
  };

  const [bookings, total] = await Promise.all([
    prisma.booking.findMany({
      where: whereCondition,
      skip,
      take: Number(limit),
      include: {
        user: {
          select: {
            id: true,
            name: true,
            role: true,
            email: true,
            phoneNumber: true,
            profilePicture: true,
          },
        },
        rider: {
          select: {
            id: true,
            name: true,
            email: true,
            phoneNumber: true,
            profilePicture: true,
            location: true,
            locationName: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    }),
    prisma.booking.count({ where: whereCondition }),
  ]);

  // Get rider stats for this specific rider
  const riderStats = await getRiderStats(riderId);

  // Attach rider stats to all bookings
  const bookingsWithStats = bookings.map(booking => ({
    ...booking,
    // MA-2w: same customer view as `/:id` for the rider (no email).
    user: toCustomerViewForRider(booking.user, booking.status),
    rider: booking.rider
      ? {
          ...booking.rider,
          averageRating: riderStats.averageRating,
          totalRatings: riderStats.totalRatings,
          completedBookings: riderStats.completedBookings,
        }
      : null,
  }));

  return {
    bookings: bookingsWithStats,
    meta: {
      page: Number(page),
      limit: Number(limit),
      total,
      totalPage: Math.ceil(total / limit),
    },
  };
};

// Get booking by ID
const getBookingById = async (bookingId: string, userId: string) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
          profilePicture: true,
        },
      },
      // MA-1z: public rider view only (no email).
      rider: { select: PUBLIC_RIDER_SELECT },
    },
  });

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }

  // Check if user has access to this booking
  if (booking.userId !== userId && booking.riderId !== userId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You do not have access to this booking',
    );
  }

  // MA-1z2: a rider sees the customer's id, name, photo and (while open) phone only.
  const isRiderView = booking.riderId === userId && booking.userId !== userId;
  // MA-2y: the assigned rider also sees the derived payment state; the cash
  // declaration time only when one was recorded.
  // MA-2w: commission and rider payable as posted (null until allocated).
  const allocation = isRiderView
    ? await prisma.paymentAllocation.findUnique({
        where: { id: booking.id },
        select: { ...POSTED_SPLIT_SELECT, riderId: true, method: true },
      })
    : null;
  const detail = isRiderView
    ? {
        ...booking,
        user: toCustomerViewForRider(booking.user, booking.status),
        paymentStatus: derivePaymentStatus(booking),
        ...riderJobMoney(allocation, userId),
        // MA-8f: split for R05/R25: the posted allocation once allocated to
        // this rider, else the expected split of the price in force.
        priceSplit: await riderPriceSplit(
          booking,
          allocation && allocation.riderId === userId ? allocation : null,
        ),
        // MA-8g2 (CD-52): the MoMo retry window for R-side MoMo screens, as
        // MA-8d2 gives the customer (null if unreadable; app uses its default).
        momoRetryMinutes: await getSetting('payment.momoRetryMinutes').catch(() => null),
        ...(booking.isPaidByCustomer && booking.isPaidByCustomerAt
          ? { cashDeclaredAt: booking.isPaidByCustomerAt }
          : {}),
      }
    : booking;

  // MA-1y: whether the customer already rated this job (hides the rating form).
  const ratedByMe =
    booking.userId === userId
      ? (await prisma.rating.count({ where: { bookingId } })) > 0
      : false;

  // MA-6c0 (C40/C41): customer view of a rider change or a paused search.
  const customerExtra =
    booking.userId === userId
      ? {
          riderSearchStatus: booking.riderSearchStatus ?? null,
          reassignmentPausedAt: booking.reassignmentPausedAt ?? null,
          reassignment: reassignmentOf(
            await getReassignmentInfo([booking.id]),
            booking.id,
          ),
          // MA-8d2 (CD-52): length of the MoMo retry window after pickup, so
          // the app shows the server setting instead of a constant (null if
          // the setting cannot be read; the app then uses its default).
          momoRetryMinutes: await getSetting('payment.momoRetryMinutes').catch(() => null),
        }
      : {};

  // E2E-9: what Hubtel reported for the paid MoMo collection (customer only).
  const paymentActual =
    booking.userId === userId && booking.isPaid
      ? await bookingPaymentActual(booking.id).catch(() => null)
      : null;

  // P1-TAX-1: receipt lines (customer and rider), with the quote's rates for
  // labels; legacy jobs: no rates, price shown as the subtotal.
  const priceBreakdown = bookingPriceBreakdown(
    booking,
    typeof booking.subtotalPesewas === 'number'
      ? await quoteTaxRatesOf(booking.quoteId).catch(() => null)
      : null,
  );

  // Add rider stats if rider exists
  if (booking.riderId) {
    const riderStats = await getRiderStats(booking.riderId);
    return {
      ...detail,
      ...customerExtra,
      ...(booking.userId === userId ? { paymentActual } : {}),
      priceBreakdown,
      ratedByMe,
      rider: toPublicRider(booking.rider, booking.status, riderStats),
    };
  }

  return {
    ...detail,
    ...customerExtra,
    ...(booking.userId === userId ? { paymentActual } : {}),
    priceBreakdown,
    ratedByMe,
  };
};

// Accept booking (Rider)
const acceptBooking = async (bookingId: string, riderId: string) => {
  // E2E-54: one timing line per accept; the two reads run together.
  const timer = stepTimer('accept');
  const [rider, booking] = await Promise.all([
    prisma.user.findUnique({
      where: { id: riderId },
      select: {
        role: true,
        riderVerified: true,
        isDeleted: true,
        location: true,
        wasteCapacity: true,
        // The accept answer's rider block (read here, not in the transaction).
        id: true,
        name: true,
        email: true,
        phoneNumber: true,
        profilePicture: true,
      },
    }),
    prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        id: true,
        userId: true,
        status: true,
        riderId: true,
        pickupLocation: true,
        price: true,
        pricePesewas: true,
        subtotalPesewas: true,
        taxPesewas: true,
        paymentMethod: true,
        quoteId: true,
        wasteSize: true,
        bagCount: true,
        binQuantity: true,
        riderSearchStatus: true,
        riderSearchExpiresAt: true,
      },
    }),
  ]);
  timer.mark('read');

  if (!rider) {
    throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  }

  if (rider.isDeleted) {
    throw new AppError(httpStatus.FORBIDDEN, 'Rider account is deleted');
  }

  if (rider.role !== 'rider') {
    throw new AppError(httpStatus.FORBIDDEN, 'Only riders can accept bookings');
  }

  if (!rider.riderVerified) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Your rider account is not verified yet',
    );
  }

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }

  if (booking.status !== 'pending') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot accept booking with status: ${booking.status}`,
    );
  }

  if (booking.riderId) {
    throw new AppError(
      httpStatus.CONFLICT,
      'Booking has already been accepted by another rider',
    );
  }

  const bookingWeight = booking.wasteSize;
  if (
    !rider.wasteCapacity ||
    !Number.isFinite(rider.wasteCapacity) ||
    rider.wasteCapacity <= 0
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Set a valid waste capacity in kg before accepting bookings',
    );
  }
  if (
    !Number.isFinite(bookingWeight) ||
    bookingWeight <= 0 ||
    bookingWeight > rider.wasteCapacity
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Booking weight exceeds your waste capacity or is invalid',
    );
  }
  if (
    booking.riderSearchStatus !== 'active' ||
    (booking.riderSearchExpiresAt && booking.riderSearchExpiresAt <= new Date())
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Rider search has expired. The customer must retry the search',
    );
  }

  // P1-DSP-1: zone, state (online, not paused, no other busy job, not
  // transfer-bound), wallet minimum when enabled, capacity.
  // E2E-54: the customer block of the answer is read alongside, so the accept
  // transaction does not load it.
  const [{ capacityBags }, customer] = await Promise.all([
    assertRiderCanTakeJob(riderId, booking),
    prisma.user.findUnique({
      where: { id: booking.userId },
      select: { id: true, name: true, email: true, phoneNumber: true, profilePicture: true },
    }),
  ]);
  timer.mark('eligibility');

  // Calculate distance and time
  let estimatedDistance: number | null = null;
  let estimatedTime: string | null = null;
  let etaMinutes: number | null = null;

  if (rider.location && booking.pickupLocation) {
    try {
      const riderLoc = rider.location as {
        type: string;
        coordinates: [number, number];
      };
      const pickupLoc = booking.pickupLocation as {
        type: string;
        coordinates: [number, number];
      };

      if (
        riderLoc.coordinates &&
        riderLoc.coordinates.length === 2 &&
        pickupLoc.coordinates &&
        pickupLoc.coordinates.length === 2
      ) {
        const [riderLon, riderLat] = riderLoc.coordinates;
        const [pickupLon, pickupLat] = pickupLoc.coordinates;

        estimatedDistance = calculateDistance(
          riderLat,
          riderLon,
          pickupLat,
          pickupLon,
        );
        const estimatedMinutes = estimateTimeInMinutes(estimatedDistance);
        estimatedTime = formatEstimatedTime(estimatedMinutes);
        etaMinutes = estimatedMinutes;
      }
    } catch (error) {
      console.error('Error calculating distance:', describeError(error));
      // Continue without distance/time if calculation fails
    }
  }

  // P1-PRC-1: accepting never changes the price (it is the accepted quote);
  // distance and time are for display and ETA only.

  // P1-DSP-6 (CD-72): the rider's last known position at accept, kept as the
  // starting point for the movement evidence (Redis presence, else User.location).
  let riderAcceptLocation: Prisma.InputJsonValue | undefined;
  try {
    const redis = getRedis();
    const last = redis ? await readLastLocation(redis, riderId) : null;
    const dbLoc = rider.location as { coordinates?: number[] } | null;
    if (last) {
      riderAcceptLocation = { type: 'Point', coordinates: [last.lng, last.lat] };
    } else if (dbLoc?.coordinates?.length === 2) {
      riderAcceptLocation = { type: 'Point', coordinates: dbLoc.coordinates };
    }
  } catch (error) {
    console.error('Accept location not read:', describeError(error));
  }

  timer.mark('location');
  // Update booking (and its job_event in the same transaction)
  let cancelledOffers: { id: string; riderId: string }[] = [];
  const updatedBooking = await transactionWithRetry(async tx => {
     // Serialises two accepts by the same rider (write conflict, retried).
     await recheckRiderInTransaction(tx, riderId, booking, capacityBags);
     // P1-DSP-2: only the rider holding a live offer can accept.
     cancelledOffers = await acceptOfferInTransaction(tx, bookingId, riderId);
     const accepted = await tx.booking.update({
      where: {
        id: bookingId,
        status: 'pending',
        riderSearchStatus: 'active',
        AND: [
          { OR: [{ riderId: null }, { riderId: { isSet: false } }] },
          {
            OR: [
              { riderSearchExpiresAt: null },
              { riderSearchExpiresAt: { isSet: false } },
              { riderSearchExpiresAt: { gt: new Date() } },
            ],
          },
        ],
      },
      data: {
        riderId,
        status: 'accepted',
        acceptedAt: new Date(),
        riderAcceptLocation,
        riderFirstMovedAt: null,
        riderMovedDistanceM: null,
        estimatedDistance,
        estimatedTime,
        riderSearchStatus: 'accepted',
        nextRiderSearchAt: null,
        riderSearchLockUntil: null,
        // E2E-54: the event number is raised by this same write.
        eventSeq: { increment: 1 },
      },
     });
     await recordNumberedJobEvents(tx, [accepted], [{
       bookingId,
       type: JOB_EVENT.accepted,
       fromStatus: 'pending',
       toStatus: 'accepted',
       actor: { type: 'rider', id: riderId },
       data: { price: booking.price, estimatedDistance },
     }]);
     // P1-MON-4 (CD-34): accepting a cash job reserves its commission (+ tax)
     // from the operating wallet, up to what is available; released on a
     // legitimate cancel or release, used when the cash is confirmed.
     const split = await moneyPostings.splitForBooking(tx, booking);
     await moneyPostings.assertRiderMoneyInTx(tx, {
       riderId,
       method: booking.paymentMethod,
       newCommissionPesewas: split.commissionPesewas + split.taxPesewas,
     });
     if (booking.paymentMethod === 'cash') {
       await moneyPostings.reserveCommission(tx, {
         bookingId,
         riderId,
         requiredPesewas: split.commissionPesewas + split.taxPesewas,
       });
     }
     return {
       ...accepted,
       user: customer,
       rider: {
         id: rider.id,
         name: rider.name,
         email: rider.email,
         phoneNumber: rider.phoneNumber,
         profilePicture: rider.profilePicture,
       },
     };
    })
    .catch((error: unknown) => {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'P2025'
      ) {
        throw new AppError(
          httpStatus.CONFLICT,
          'Booking is no longer available. It may have been accepted, cancelled or expired. Refresh the available bookings.',
        );
      }
      throw error;
    });

  timer.mark('transaction');

  // Riders whose parallel offers ended because this rider took the job.
  cancelledOffers.forEach(o =>
    emitToUser(o.riderId, 'offer.cancelled', {
      offerId: o.id,
      bookingId: updatedBooking.id,
      reason: 'taken',
    }),
  );
  // E2E-70: those riders are free again for jobs that waited for a busy rider.
  searchWaitingJobsAfterResponse(
    cancelledOffers.map(o => o.riderId),
    processRiderSearch,
  );

  // E2E-54: what the rider's answer does not need (the customer's events and
  // the stored notices) no longer holds the response.
  runAfterResponse('Accept notices', async () => {
    // MA-6c0 (C40): whether a new rider took over after a release, and why
    // the last rider left; the previous rider's identity is never sent.
    const reassignment = reassignmentOf(
      await getReassignmentInfo([updatedBooking.id]).catch(() => new Map()),
      updatedBooking.id,
    );
    emitToUser(updatedBooking.userId, 'booking:accepted', {
      bookingId: updatedBooking.id,
      jobNumber: updatedBooking.jobNumber ?? null,
      riderId,
      userId: updatedBooking.userId,
      status: updatedBooking.status,
      reassigned: reassignment.reassigned,
      previousReleaseReason: reassignment.lastReason,
      message: `${updatedBooking.rider?.name || 'A rider'} accepted your booking.`,
    });
    emitToUser(updatedBooking.userId, 'booking:tracking:started', {
      bookingId: updatedBooking.id,
      riderId,
      userId: updatedBooking.userId,
      status: updatedBooking.status,
      message: 'Live tracking has started for your booking.',
    });
    // E2E-48: each party gets its own wording.
    await sendJobNotices('accepted', updatedBooking, {
      type: 'booking_accepted',
      riderName: updatedBooking.rider?.name,
    });
  });

  // P1-DSP-3: ETA for the late-rider timers (a failure only leaves the job
  // without a late check, never blocks the accept). E2E-54: it is not part of
  // the answer, so it no longer holds the response (it is guarded on the job
  // still being accepted by this rider).
  runAfterResponse('ETA setup', () => onRiderAccepted(updatedBooking.id, riderId, etaMinutes));
  timer.done();

  return updatedBooking;
};

// P1-DSP-3 (CD-12): an expired job (EXPIRED_UNASSIGNED) is final; requesting
// again creates a NEW job (new Job ID, linked by previousJobId) and closes the
// old one. A paid expired job is refunded automatically first.
// E2E-4 (provisional): "Search again" after the customer stopped the search.
// Same job, same price, same payment state: the search goes back to active
// inside its original matching window (`riderSearchExpiresAt` is kept, so a
// window that already ended expires on the next search step as usual).
const resumeStoppedSearch = async (bookingId: string, userId: string) => {
  const now = new Date();
  const resumed = await updateBookingWithEvent(
    {
      id: bookingId,
      userId,
      status: 'pending',
      AND: [unset('riderId')],
      riderSearchStatus: 'stopped',
    },
    {
      riderSearchStatus: 'active',
      nextRiderSearchAt: now,
      riderSearchLockUntil: null,
    },
    {
      bookingId,
      type: JOB_EVENT.searchResumed,
      fromStatus: 'pending',
      toStatus: 'pending',
      actor: { type: 'customer', id: userId },
    },
  );
  if (resumed !== 1) {
    throw new AppError(
      httpStatus.CONFLICT,
      'The booking search state changed. Please refresh and try again.',
    );
  }
  void processRiderSearch(bookingId).catch(error =>
    console.error(
      `Resumed rider search failed for ${bookingId}:`,
      describeError(error),
    ),
  );
  return prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
};

const retryRiderSearch = async (bookingId: string, userId: string) => {
  const current = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { userId: true, status: true, riderId: true, riderSearchStatus: true },
  });
  if (
    current &&
    current.userId === userId &&
    current.status === 'pending' &&
    !current.riderId &&
    current.riderSearchStatus === 'stopped'
  ) {
    return resumeStoppedSearch(bookingId, userId);
  }
  const claim = await claimReRequest(bookingId, userId);
  let created;
  try {
    created = await createBooking(userId, claim.payload, claim.old);
  } catch (error) {
    await releaseReRequestClaim(claim.old.id);
    throw error;
  }
  if (!created) {
    await releaseReRequestClaim(claim.old.id);
    throw new AppError(httpStatus.INTERNAL_SERVER_ERROR, 'Could not create the new job');
  }
  await completeReRequest(claim.old, created, userId);
  return created;
};

// Stop the current two-hour search without cancelling the customer's booking.
// All scheduler and rider-accept queries require riderSearchStatus "active".
const stopRiderSearch = async (bookingId: string, userId: string) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, userId: true, riderId: true, status: true, riderSearchStatus: true },
  });

  if (!booking || booking.userId !== userId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }
  if (booking.status !== 'pending' || booking.riderId) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Only an unaccepted pending booking search can be stopped');
  }
  if (booking.riderSearchStatus !== 'active') {
    throw new AppError(httpStatus.CONFLICT, 'Rider search is not currently active');
  }

  const stoppedCount = await updateBookingWithEvent(
    {
      id: bookingId,
      userId,
      status: 'pending',
      AND: [unset('riderId')],
      riderSearchStatus: 'active',
    },
    {
      riderSearchStatus: 'stopped',
      nextRiderSearchAt: null,
      riderSearchLockUntil: null,
    },
    {
      bookingId,
      type: JOB_EVENT.searchStopped,
      fromStatus: 'pending',
      toStatus: 'pending',
      actor: { type: 'customer', id: userId },
    },
  );

  if (stoppedCount !== 1) {
    throw new AppError(httpStatus.CONFLICT, 'Rider search changed before it could be stopped');
  }

  return prisma.booking.findUniqueOrThrow({ where: { id: bookingId } });
};

// Update booking status
// Legacy generic status endpoint (PATCH /:id/status). P1-DSP-1: every
// target goes through the guarded transition that owns it, so this endpoint
// can no longer skip a rule (cancel without the paid check, in_progress
// without collection and payment). Allowed targets: validation schema.
const updateBookingStatus = async (
  bookingId: string,
  userId: string,
  payload: IUpdateBookingStatus,
  role?: string,
) => {
  switch (payload.status) {
    case 'accepted':
      return acceptBooking(bookingId, userId);
    case 'completed':
      return markCompleted(bookingId, userId);
    case 'in_progress':
      return startCollection(bookingId, userId);
    case 'cancelled': {
      await declineBooking(bookingId, userId, undefined, role);
      return prisma.booking.findUnique({
        where: { id: bookingId },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              phoneNumber: true,
              profilePicture: true,
            },
          },
          rider: {
            select: {
              id: true,
              name: true,
              email: true,
              phoneNumber: true,
              profilePicture: true,
            },
          },
        },
      });
    }
    default:
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Status "${payload.status}" cannot be set here; use the endpoint for that step`,
      );
  }
};

// Customer cancel / rider decline (K8, P0-SEC-3).
// Customer: only their own booking, only before collection, never once paid
// (a paid booking needs a refund, which goes through Finance approval,
// CD-15/CD-40; until that queue exists the customer contacts support).
// Rider: a decline affects only the offer, never the booking
// (jobs-and-dispatch); an assigned rider cannot drop the job here, rider
// cancellation with reassignment comes in Phase 1 (CD-14).
const CUSTOMER_CANCELLABLE_STATUSES: bookingStatus[] = [
  'pending',
  'accepted',
  'arrived_pickup',
];

const declineBooking = async (
  bookingId: string,
  callerId: string,
  reason?: string,
  callerRole?: string,
  acknowledgeFee = false,
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      userId: true,
      riderId: true,
      status: true,
      isPaid: true,
      isPaidByCustomer: true,
      acceptedAt: true,
      jobNumber: true,
      riderAcceptLocation: true,
      riderFirstMovedAt: true,
      riderMovedDistanceM: true,
      riderSearchStatus: true,
    },
  });

  if (callerRole === 'rider') {
    if (!booking) {
      throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
    }
    if (booking.riderId === callerId) {
      // P1-DSP-2 (CD-14, CD-41): an assigned rider may cancel before arriving;
      // the job is re-matched with the same Job ID. Recorded as
      // job.rider_released with actor rider (reliability reporting).
      if (booking.status !== 'accepted') {
        throw new AppError(
          httpStatus.CONFLICT,
          'You can only cancel before arriving at the pickup. Contact operations.',
        );
      }
      const result = await releaseRider({
        bookingId,
        riderId: callerId,
        actor: { type: 'rider', id: callerId },
        reason: reason?.trim() || 'Rider cancelled',
      });
      if (result.searching) {
        await processRiderSearch(bookingId).catch(error =>
          console.error('Re-match failed:', describeError(error)),
        );
      }
      return { message: 'You have been removed from this job' };
    }
    if (booking.status !== 'pending' || booking.riderId) {
      throw new AppError(httpStatus.CONFLICT, 'This offer is no longer open');
    }
    // P1-DSP-2: declines the rider's live offer only; the next rider is tried.
    await declineOffer(bookingId, callerId, reason);
    await processRiderSearch(bookingId).catch(error =>
      console.error('Dispatch after decline failed:', describeError(error)),
    );
    // E2E-70: this rider can take a job that waited for a busy rider.
    searchWaitingJobsAfterResponse([callerId], processRiderSearch);
    return { message: 'Offer declined' };
  }

  // Customer path. A booking that is not theirs looks like a missing one.
  if (!booking || booking.userId !== callerId) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }
  // MA-5e3: a paid job still held for its scheduled time has no rider and no
  // offers. Cancelling it follows the unassigned-cancel path: the automatic
  // (idempotent) refund hook runs, no cancellation fee.
  // MA-6c0: the same for a paid job paused for review (C41, no rider).
  if (
    (booking.isPaid || booking.isPaidByCustomer) &&
    booking.status === 'pending' &&
    !booking.riderId &&
    (booking.riderSearchStatus === SEARCH_SCHEDULED ||
      booking.riderSearchStatus === SEARCH_PAUSED)
  ) {
    await cancelHeldScheduledJob(
      bookingId,
      callerId,
      reason?.trim().slice(0, 500) || 'Cancelled by the customer before dispatch',
    );
    return {
      message: booking.isPaid
        ? 'Booking cancelled. Your payment will be refunded automatically.'
        : 'Booking cancelled.',
      stage: null,
      warning: null,
      cancellationFeePesewas: 0,
    };
  }
  if (booking.isPaid || booking.isPaidByCustomer) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This booking is already paid and cannot be cancelled in the app. Please contact support for a refund.',
    );
  }
  if (!CUSTOMER_CANCELLABLE_STATUSES.includes(booking.status)) {
    throw new AppError(
      httpStatus.CONFLICT,
      `A booking in status "${booking.status}" cannot be cancelled`,
    );
  }
  // P1-DSP-4 (CD-41, CD-56): stage, warning and the (acknowledged) fee.
  const assessment = await cancellationServices.assessCustomerCancel(
    booking,
    acknowledgeFee,
  );

  // Conditional write: if a payment or a status change lands between the
  // read and this update, nothing is cancelled.
  // The status read above is part of the condition, so the event's
  // fromStatus is exactly the status that was cancelled.
  const count = await updateBookingWithEvent(
    {
      id: bookingId,
      userId: callerId,
      status: booking.status,
      isPaid: false,
      isPaidByCustomer: false,
    },
    {
      status: 'cancelled',
      cancelledAt: new Date(),
      cancellationReason: reason,
      riderSearchStatus: 'cancelled',
      nextRiderSearchAt: null,
      riderSearchLockUntil: null,
    },
    {
      bookingId,
      type: JOB_EVENT.cancelled,
      fromStatus: booking.status,
      toStatus: 'cancelled',
      actor: { type: 'customer', id: callerId },
      reason: reason?.slice(0, 500) ?? null,
      data: {
        stage: assessment.stage,
        travelBasis: assessment.travelBasis,
        gps: assessment.gps,
        feePesewas: assessment.feePesewas,
      },
    },
  );
  if (count === 0) {
    throw new AppError(
      httpStatus.CONFLICT,
      'The booking changed while cancelling; please refresh and try again',
    );
  }
  // E2E-53: the assigned rider is told at once (socket + notification + push)
  // so he stops driving to a cancelled pickup.
  if (booking.riderId) {
    const cancelData = {
      reason: reason?.trim().slice(0, 500) || null,
      cancelledBy: 'customer',
    };
    runAfterResponse('Cancel notice to the rider', () =>
      sendJobNotices(
        'cancelled_by_customer',
        { ...booking, status: 'cancelled' },
        {
          type: 'booking_cancelled',
          data: cancelData,
          socketEvent: 'booking:cancelled',
          socketData: { ...cancelData, status: 'cancelled' },
        },
      ),
    );
  }
  await cancellationServices.afterCustomerCancel(booking, assessment);
  // P1-MON-4: a legitimate cancel gives the rider's reservation back.
  await transactionWithRetry(tx =>
    moneyPostings.releaseReservations(tx, bookingId, 'job_cancelled'),
  ).catch(error =>
    console.error('Reservation release after cancel failed:', describeError(error)),
  );

  return {
    message: 'Booking cancelled successfully',
    stage: assessment.stage,
    warning: assessment.warning,
    cancellationFeePesewas: assessment.feePesewas,
  };
};

// Mark rider arrived at pickup (Rider)
const markArrivedAtPickup = async (bookingId: string, riderId: string) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
        },
      },
    },
  });

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }

  if (booking.riderId !== riderId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You are not assigned to this booking',
    );
  }

  if (booking.status !== 'accepted' && booking.status !== 'arrived_pickup') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot mark arrived from status: ${booking.status}`,
    );
  }

  const updatedBooking = await transactionWithRetry(async tx => {
    const changed = await tx.booking.update({
    // Guarded by the status read above (stale read = 409, no overwrite).
    where: { id: bookingId, status: booking.status },
    data: {
      status: 'arrived_pickup',
      arrivedAtPickup: new Date(),
      // E2E-54: the event number is raised by this same write.
      eventSeq: { increment: 1 },
    },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
          profilePicture: true,
        },
      },
      rider: {
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
          profilePicture: true,
        },
      },
    },
  });
    await recordNumberedJobEvents(tx, [changed], [{
      bookingId,
      type: JOB_EVENT.arrivedPickup,
      fromStatus: booking.status,
      toStatus: 'arrived_pickup',
      actor: { type: 'rider', id: riderId },
    }]);
    return changed;
  }).catch(staleToConflict);

  emitToUser(updatedBooking.userId, 'booking:arrived_pickup', {
    bookingId: updatedBooking.id,
    riderId,
    userId: updatedBooking.userId,
    status: updatedBooking.status,
    canPay: false,
    message: jobNotice('arrived_pickup', 'customer').message,
  });
  // E2E-48: only the customer is told ("Your rider has arrived"); E2E-54:
  // stored after the response.
  runAfterResponse('Arrival notice', () =>
    sendJobNotices('arrived_pickup', updatedBooking, { type: 'rider_arrived_pickup' }),
  );

  return updatedBooking;
};

const confirmHandover = async (
  bookingId: string,
  actorId: string,
  action: 'ready' | 'collect',
) => {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  const expectedActor = action === 'ready' ? booking.userId : booking.riderId;
  if (expectedActor !== actorId)
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You cannot confirm this handover',
    );
  if (!booking.riderId)
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'No rider is assigned to this booking',
    );
  const from = action === 'ready' ? 'arrived_pickup' : 'garbage_ready';
  const status = action === 'ready' ? 'garbage_ready' : 'garbage_collected';
  // A network retry must not create a second notification or move the booking backwards.
  if (booking.status === status) return booking;
  if (booking.status !== from)
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot confirm garbage ${action} from status: ${booking.status}`,
    );
  // P1-PRC-1: the price must be final before collection is confirmed.
  if (action === 'collect' && (await hasPendingQuote(bookingId))) {
    throw new AppError(
      httpStatus.CONFLICT,
      'A revised quote is waiting for the customer; collection can be confirmed after they decide',
    );
  }
  const claimed = await updateBookingWithEvent(
    {
      id: bookingId,
      userId: booking.userId,
      riderId: booking.riderId,
      status: from,
      // Same lock the revised quote writes: collect and propose cannot both win.
      ...(action === 'collect' ? noLivePendingQuote() : {}),
    },
    {
      status,
      ...(action === 'ready'
        ? { garbageReadyAt: new Date() }
        : { garbageCollectedAt: new Date() }),
    },
    {
      bookingId,
      type: action === 'ready' ? JOB_EVENT.garbageReady : JOB_EVENT.collected,
      fromStatus: from,
      toStatus: status,
      actor: { type: action === 'ready' ? 'customer' : 'rider', id: actorId },
    },
  );
  if (!claimed)
    throw new AppError(
      httpStatus.CONFLICT,
      'Booking changed. Refresh before confirming handover',
    );
  const updatedBooking = await prisma.booking.findUniqueOrThrow({
    where: { id: bookingId },
  });
  const event =
    action === 'ready' ? 'booking:garbage_ready' : 'booking:garbage_collected';
  // E2E-48: each party gets its own wording (same event and type for both).
  const noticeEvent = action === 'ready' ? 'garbage_ready' : 'garbage_collected';
  const notices = noticeRecipients(booking.userId, booking.riderId).map(r => {
    const notice = jobNotice(noticeEvent, r.role, { jobNumber: updatedBooking.jobNumber });
    const data = {
      bookingId,
      userId: booking.userId,
      riderId: booking.riderId,
      status,
      canPay: action === 'collect',
      message: notice.message,
    };
    return { userId: r.userId, notice, data };
  });
  notices.forEach(n => emitToUser(n.userId, event, n.data));
  runAfterResponse('Handover notices', () =>
    Promise.all(
      notices.map(n =>
        notificationService.createNotificationForUsers([n.userId], {
          type:
            action === 'ready'
              ? 'booking_garbage_ready'
              : 'booking_garbage_collected',
          ...n.notice,
          data: { ...n.data, jobNumber: updatedBooking.jobNumber ?? null, bookingStatus: status },
        }),
      ),
    ),
  );
  return updatedBooking;
};
const giveGarbage = (bookingId: string, userId: string) =>
  confirmHandover(bookingId, userId, 'ready');
const collectGarbage = (bookingId: string, riderId: string) =>
  confirmHandover(bookingId, riderId, 'collect');

// Mark payment collected at pickup (Rider)
const markPaymentCollectedAtPickup = async (
  bookingId: string,
  riderId: string,
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
  });

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }

  if (booking.riderId !== riderId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You are not assigned to this booking',
    );
  }

  if (booking.status !== 'garbage_collected') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot mark payment collected from status: ${booking.status}`,
    );
  }

  // P0-MONEY-2 (K6): this step never credits the rider wallet.
  // - Online: the Hubtel settlement already credited the rider once; here the
  //   booking only moves on. A leftover pending cash row is voided.
  // - Cash: the rider holds the cash, so nothing is credited. The cash row is
  //   marked success with the commission the rider owes Borla (settled by the
  //   ledger later, CD-02). The rider can only confirm cash the customer
  //   declared; otherwise there is nothing to confirm.
  // P1-MON-3: confirming payment at pickup allocates the job on the ledger
  // (allocation id = booking id, so it posts once):
  // - online: customer funds held -> commission + rider withdrawable earnings;
  // - cash: the rider owes the commission, settled from the reservation, then
  //   earnings, then the operating wallet (CD-54);
  // - MoMo failed and the retry window (payment.momoRetryMinutes) is over:
  //   the job continues with a customer receivable and the rider is paid
  //   normally (CD-52).
  const timer = stepTimer('confirm-payment');
  const updatedBooking = await confirmJobPayment(booking, {
    type: 'rider',
    id: riderId,
  });
  timer.mark('confirm+ledger');
  timer.done();
  const paidOnline = updatedBooking.paymentMethod === 'hubtel' && updatedBooking.isPaid;

  console.log(
    `Booking ${bookingId} marked as payment collected by rider ${riderId} (${updatedBooking.paymentReceivable ? 'receivable' : paidOnline ? 'online' : 'cash'})`,
  );

  // E2E-48: per-recipient wording with the job number; E2E-54: stored after
  // the response (the ledger allocation above is already committed).
  runAfterResponse('Payment-collected notices', () =>
    sendJobNotices('payment_collected', updatedBooking, {
      type: 'booking_payment_collected',
      // Cash only when the customer declared cash (an older online row may
      // carry another paymentMethod value).
      method: updatedBooking.paymentReceivable
        ? 'receivable'
        : updatedBooking.isPaidByCustomer && !paidOnline
          ? 'cash'
          : 'online',
      amountPesewas: updatedBooking.pricePesewas,
    }),
  );

  emitToUser(updatedBooking.userId, 'booking:payment_collected', {
    bookingId: updatedBooking.id,
    riderId,
    userId: updatedBooking.userId,
    status: updatedBooking.status,
    message: 'Payment has been collected for this booking.',
  });

  return updatedBooking;
};

// Mark heading to station (Rider) - for bookings with dropoff to station
const markHeadingToStation = async (
  bookingId: string,
  riderId: string,
  stationId: string,
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
  });

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }

  if (booking.riderId !== riderId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You are not assigned to this booking',
    );
  }

  if (booking.status !== 'payment_collected') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot mark heading to station from status: ${booking.status}`,
    );
  }
  await assertLegacyDisposalStepAllowed(booking);

  const updatedBooking = await transactionWithRetry(async tx => {
    const changed = await tx.booking.update({
    // Guarded by the status read above (stale read = 409, no overwrite).
    where: { id: bookingId, status: booking.status },
    data: {
      status: 'heading_to_station',
      headingToStationAt: new Date(),
      stationId: stationId,
    },
  });
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.headingToStation,
      fromStatus: 'payment_collected',
      toStatus: 'heading_to_station',
      actor: { type: 'rider', id: riderId },
      data: { stationId },
    });
    return changed;
  }).catch(staleToConflict);

  runAfterResponse('Heading-to-station notices', () =>
    sendJobNotices('heading_to_station', updatedBooking, {
      type: 'booking_heading_to_station',
      data: { stationId },
    }),
  );

  emitToUser(updatedBooking.userId, 'booking:heading_to_station', {
    bookingId: updatedBooking.id,
    riderId,
    userId: updatedBooking.userId,
    stationId,
    status: updatedBooking.status,
    message: 'Your rider is now heading to the station.',
  });

  if (updatedBooking) {
    return updatedBooking;
  } else {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Failed to mark heading to station',
    );
  }
};

// Mark completed (Rider) - for bookings with dropoff to station after arriving at station
const markCompleted = async (
  bookingId: string,
  riderId: string,
  // P1-DSP-5: set by the disposal trip that completes its own jobs.
  viaTripId?: string,
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
  });

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }

  if (booking.riderId !== riderId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You are not assigned to this booking',
    );
  }

  if (booking.status !== 'heading_to_station') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot mark completed from status: ${booking.status}`,
    );
  }
  await assertLegacyDisposalStepAllowed(booking, viaTripId);

  const updatedBooking = await transactionWithRetry(async tx => {
    const completedBooking = await tx.booking.update({
      where: { id: bookingId },
      data: {
        status: 'completed',
        completedAt: new Date(),
      },
      include: {
        station: {
          select: {
            id: true,
            name: true,
            address: true,
          },
        },
      },
    });

    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.completed,
      fromStatus: 'heading_to_station',
      toStatus: 'completed',
      actor: { type: 'rider', id: riderId },
    });

    await rewardPointServices.applyBookingCompletionPointRewards(
      tx,
      completedBooking,
    );

    return completedBooking;
  });

  // E2E-48: the job number (never the database id), one wording per party.
  runAfterResponse('Completion notices', () =>
    sendJobNotices('completed', updatedBooking, {
      type: 'booking_completed',
      data: { completedAt: updatedBooking.completedAt },
    }),
  );

  emitToUser(updatedBooking.userId, 'booking:completed', {
    bookingId: updatedBooking.id,
    riderId,
    userId: updatedBooking.userId,
    status: updatedBooking.status,
    completedAt: updatedBooking.completedAt,
    message: 'Your booking has been completed.',
  });

  if (updatedBooking) {
    return { ...updatedBooking, station: stationViewOrNull(updatedBooking.station) };
  } else {
    throw new AppError(httpStatus.BAD_REQUEST, 'Failed to mark completed');
  }
};

// Start collecting waste (Rider)
const startCollection = async (bookingId: string, riderId: string) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
  });

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }

  if (booking.riderId !== riderId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You are not assigned to this booking',
    );
  }

  if (booking.status !== 'arrived_pickup') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot start collection from status: ${booking.status}`,
    );
  }

  const updatedBooking = await transactionWithRetry(async tx => {
    const changed = await tx.booking.update({
    // Guarded by the status read above (stale read = 409, no overwrite).
    where: { id: bookingId, status: booking.status },
    data: {
      status: 'in_progress',
    },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
          profilePicture: true,
        },
      },
      rider: {
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
          profilePicture: true,
        },
      },
    },
  });
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.statusChanged,
      fromStatus: booking.status,
      toStatus: 'in_progress',
      actor: { type: 'rider', id: riderId },
    });
    return changed;
  }).catch(staleToConflict);

  return updatedBooking;
};

// Mark arrived at dropoff (Rider) - if dropoff location exists
const markArrivedAtDropoff = async (bookingId: string, riderId: string) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
  });

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }

  if (booking.riderId !== riderId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You are not assigned to this booking',
    );
  }

  if (booking.status !== 'in_progress') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot mark arrived at dropoff from status: ${booking.status}`,
    );
  }

  const updatedBooking = await transactionWithRetry(async tx => {
    const changed = await tx.booking.update({
    // Guarded by the status read above (stale read = 409, no overwrite).
    where: { id: bookingId, status: booking.status },
    data: {
      status: 'arrived_dropoff',
      arrivedAtDropoff: new Date(),
    },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
          profilePicture: true,
        },
      },
      rider: {
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
          profilePicture: true,
        },
      },
    },
  });
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.statusChanged,
      fromStatus: booking.status,
      toStatus: 'arrived_dropoff',
      actor: { type: 'rider', id: riderId },
    });
    return changed;
  }).catch(staleToConflict);

  return updatedBooking;
};

// Request payment (Rider)
const requestPayment = async (bookingId: string, riderId: string) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
  });

  if (!booking) {
    throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  }

  if (booking.riderId !== riderId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You are not assigned to this booking',
    );
  }

  // Can request payment from either arrived_dropoff or in_progress
  if (
    !['in_progress', 'arrived_dropoff', 'arrived_pickup'].includes(
      booking.status,
    )
  ) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Cannot request payment from status: ${booking.status}`,
    );
  }

  const updatedBooking = await transactionWithRetry(async tx => {
    const changed = await tx.booking.update({
    // Guarded by the status read above (stale read = 409, no overwrite).
    where: { id: bookingId, status: booking.status },
    data: {
      status: 'awaiting_payment',
    },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
          profilePicture: true,
        },
      },
      rider: {
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
          profilePicture: true,
        },
      },
    },
  });
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.statusChanged,
      fromStatus: booking.status,
      toStatus: 'awaiting_payment',
      actor: { type: 'rider', id: riderId },
    });
    return changed;
  }).catch(staleToConflict);

  // TODO: Send notification to customer to make payment

  return updatedBooking;
};

export const bookingServices = {
  giveGarbage,
  collectGarbage,
  getRiderAcceptedBookingDetails,
  getHistoryPage,
  getAcceptedBookings,
  createBooking,
  deleteBooking,
  getAvailableBookingsForRider,
  getMyBookings,
  getRiderBookings,
  getBookingById,
  acceptBooking,
  updateBookingStatus,
  declineBooking,
  markArrivedAtPickup,
  markPaymentCollectedAtPickup,
  markHeadingToStation,
  markCompleted,
  startCollection,
  markArrivedAtDropoff,
  requestPayment,
  retryRiderSearch,
  stopRiderSearch,
  processDueRiderSearches,
  processRiderSearch,
};
