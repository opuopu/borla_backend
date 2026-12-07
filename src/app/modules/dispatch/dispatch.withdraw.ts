import prisma from '../../shared/prisma';
import { emitToUser } from '../../utils/socket';
import { describeError } from '../../utils/safeLog';
import { runAfterResponse } from '../../utils/afterResponse';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import { recordJobEvent, transactionWithRetry } from '../jobEvents/jobEvent.service';
import { OFFER_STATUS } from './dispatch.offers.service';

// P2-RSK-2 follow-up: a rider who is restricted or frozen gets no offers
// (support-and-risk.md "Restrictions, freezes and appeals"). Offers already
// sent end at once instead of waiting for the offer timeout, and each job is
// searched again. Jobs the rider already accepted are NOT touched: they
// continue unless Operations releases them (POST /dispatch/jobs/:id/release).

export const OFFER_WITHDRAWN_REASON = {
  // E2E-89: the rider chose "paused" (also set by the app on the disposal trip setup).
  paused: 'PAUSED',
  riskRestricted: 'RISK_RESTRICTED',
  riskFrozen: 'RISK_FROZEN',
  vehicleFull: 'VEHICLE_FULL',
} as const;
export type OfferWithdrawnReason =
  (typeof OFFER_WITHDRAWN_REASON)[keyof typeof OFFER_WITHDRAWN_REASON];

type TRunSearch = (bookingId: string) => Promise<unknown>;

/**
 * Ends every pending offer of this rider (status `cancelled`, reason code),
 * writes `job.offer_withdrawn` per job and tells the rider with the same
 * `offer.cancelled` socket event the accept path uses. Each offer ends in its
 * own conditional write, so a concurrent accept, decline or expiry has one
 * winner. Returns the offers this call ended.
 */
export const withdrawRiderOffers = async (
  riderId: string,
  reason: OfferWithdrawnReason,
  now = new Date(),
) => {
  const offers = await prisma.jobOffer.findMany({
    where: { riderId, status: OFFER_STATUS.pending },
    select: { id: true, bookingId: true, wave: true },
  });
  const withdrawn: { id: string; bookingId: string }[] = [];
  for (const offer of offers) {
    const ended = await transactionWithRetry(async tx => {
      const { count } = await tx.jobOffer.updateMany({
        where: { id: offer.id, status: OFFER_STATUS.pending },
        data: { status: OFFER_STATUS.cancelled, respondedAt: now, reason },
      });
      if (count !== 1) return false;
      await recordJobEvent(tx, {
        bookingId: offer.bookingId,
        type: JOB_EVENT.offerWithdrawn,
        actor: { type: 'system' },
        reason,
        data: { offerId: offer.id, riderId, wave: offer.wave },
      });
      return true;
    });
    if (!ended) continue;
    withdrawn.push({ id: offer.id, bookingId: offer.bookingId });
    emitToUser(riderId, 'offer.cancelled', {
      offerId: offer.id,
      bookingId: offer.bookingId,
      reason,
    });
  }
  return withdrawn;
};

/** The normal dispatch pass (loaded late: bookings is a large module). */
const defaultRunSearch: TRunSearch = async bookingId => {
  const { bookingServices } = await import('../bookings/booking.service');
  return bookingServices.processRiderSearch(bookingId);
};

/**
 * Called after a restriction or freeze is committed. Never throws: a failure
 * is logged and the measure stays (the minute offer sweep still expires the
 * offers, and accept refuses a restricted rider). The jobs whose offers ended
 * are searched again right after the current step.
 */
export const withdrawOffersOfBlockedRider = async (
  riderId: string,
  reason: OfferWithdrawnReason,
  runSearch: TRunSearch = defaultRunSearch,
) => {
  try {
    const withdrawn = await withdrawRiderOffers(riderId, reason);
    const bookingIds = [...new Set(withdrawn.map(o => o.bookingId))];
    if (bookingIds.length) {
      runAfterResponse('Re-search after offer withdrawal', async () => {
        for (const bookingId of bookingIds) {
          await Promise.resolve(runSearch(bookingId)).catch(error =>
            console.error(
              `Re-search of job ${bookingId} after offer withdrawal failed:`,
              describeError(error),
            ),
          );
        }
      });
    }
    return withdrawn.length;
  } catch (error) {
    console.error('Offer withdrawal after a risk measure failed:', describeError(error));
    return 0;
  }
};
