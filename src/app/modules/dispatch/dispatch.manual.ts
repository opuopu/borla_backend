import httpStatus from 'http-status';
import prisma from '../../shared/prisma';
import AppError from '../../error/AppError';
import { audit } from '../audit/audit.service';
import { Access, accessHelpers } from '../access/access.service';
import { evaluateRidersForJob } from './dispatch.service';
import { OFFER_STATUS, OFFER_ACCEPT_GRACE_MS } from './dispatch.offers.service';

// AP-15d (CD-127, provisional): manual dispatch is a targeted offer. Staff
// pick one rider from the candidate list; the rider still accepts, the offer
// window is the zone's `dispatch.offerTimeoutSeconds`, and the same
// eligibility pipeline as matching decides whether the rider may be offered.
// Nothing here assigns a rider directly.

const refuse = (status: number, message: string, code: string, reasons?: string[]) =>
  new AppError(
    status,
    reasons?.length ? `${message} (${reasons.join(', ')})` : message,
    '',
    code,
  );

const liveOfferOf = (bookingId: string, riderId: string) =>
  prisma.jobOffer.findFirst({
    where: {
      bookingId,
      riderId,
      status: OFFER_STATUS.pending,
      expiresAt: { gt: new Date(Date.now() - OFFER_ACCEPT_GRACE_MS) },
    },
    select: { id: true, riderId: true, expiresAt: true, timeoutSeconds: true },
  });

type TSearch = (
  bookingId: string,
  manual: { riderId: string; staffId: string; reason: string },
) => Promise<{ status: string; reasons?: string[] } | null>;

/**
 * Sends the job to one chosen rider. Safe against a double click: a live offer
 * to the same rider is returned instead of a second one.
 */
export const sendManualOffer = async (
  input: {
    bookingId: string;
    riderId: string;
    reason: string;
    actor: { userId: string; role: string };
    access?: Access;
  },
  search: TSearch,
) => {
  const booking = await prisma.booking.findUnique({
    where: { id: input.bookingId },
    select: {
      id: true,
      jobNumber: true,
      status: true,
      riderId: true,
      riderSearchStatus: true,
      pickupLocation: true,
      bagCount: true,
      binQuantity: true,
      paymentMethod: true,
      pricePesewas: true,
      subtotalPesewas: true,
      taxPesewas: true,
      quoteId: true,
      price: true,
    },
  });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  if (booking.status !== 'pending' || booking.riderId) {
    throw refuse(httpStatus.CONFLICT, 'This job is not open for offers', 'JOB_NOT_OPEN');
  }
  if (booking.riderSearchStatus !== 'active') {
    throw refuse(
      httpStatus.CONFLICT,
      booking.riderSearchStatus === 'paused_review'
        ? 'Matching is paused for review; resume it first'
        : 'The rider search for this job is not running',
      'SEARCH_NOT_ACTIVE',
    );
  }

  const existing = await liveOfferOf(booking.id, input.riderId);
  if (existing) return { duplicate: true, offer: existing };

  // Early, readable refusal; the same check runs again inside the offer step.
  const { riders } = await evaluateRidersForJob(booking);
  const target = riders.find(r => r.riderId === input.riderId);
  if (!target) {
    throw refuse(httpStatus.CONFLICT, 'This rider is not a candidate for this job', 'NOT_CANDIDATE');
  }
  if (input.access) accessHelpers.assertZoneAccess(input.access, target.zoneId);
  if (!target.eligible) {
    throw refuse(httpStatus.CONFLICT, 'This rider is not eligible for this job', 'RIDER_NOT_ELIGIBLE', target.reasons);
  }

  const result = await search(booking.id, {
    riderId: input.riderId,
    staffId: input.actor.userId,
    reason: input.reason,
  });
  if (!result || result.status === 'refused') {
    // A second click that lost the race finds the first one's offer.
    const raced = await liveOfferOf(booking.id, input.riderId);
    if (raced) return { duplicate: true, offer: raced };
    if (!result) {
      throw refuse(httpStatus.CONFLICT, 'The job is being processed; try again', 'JOB_BUSY');
    }
    const reasons = result.reasons ?? [];
    throw refuse(
      httpStatus.CONFLICT,
      reasons.includes('LIVE_OFFER_EXISTS')
        ? 'Another rider holds a live offer for this job; wait for it to end'
        : reasons.includes('RIDER_BUSY')
          ? 'This rider already holds another live offer'
          : 'This rider is not eligible for this job',
      reasons.includes('LIVE_OFFER_EXISTS')
        ? 'LIVE_OFFER_EXISTS'
        : reasons.includes('RIDER_BUSY')
          ? 'RIDER_BUSY'
          : 'RIDER_NOT_ELIGIBLE',
      reasons,
    );
  }

  const offer = await liveOfferOf(booking.id, input.riderId);
  await audit.record({
    actorId: input.actor.userId,
    actorRole: input.actor.role,
    action: 'dispatch.manual_offer',
    entityType: 'booking',
    entityId: booking.id,
    after: { riderId: input.riderId, offerId: offer?.id ?? null, jobNumber: booking.jobNumber },
    reason: input.reason,
  });
  return { duplicate: false, offer };
};
