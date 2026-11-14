// P1-DSP-6 (CD-72): per-job GPS movement evidence while a job is `accepted`.
// Evidence only; the cancel stage and fee still follow the policy rule.
import prisma from '../../shared/prisma';
import { getSetting } from '../settings/settings.service';
import { calculateDistance } from '../riders/rider.utils';

/**
 * Keeps the largest straight-line distance from the accept position and stamps
 * `riderFirstMovedAt` once it passes `cancellation.movementThresholdMeters`.
 * Called from the throttled location write, so it costs one read per interval.
 */
export const recordRiderMovement = async (
  bookingId: string,
  riderId: string,
  lat: number,
  lng: number,
) => {
  const b = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      status: true,
      riderId: true,
      riderAcceptLocation: true,
      riderMovedDistanceM: true,
      riderFirstMovedAt: true,
    },
  });
  if (!b || b.status !== 'accepted' || b.riderId !== riderId) return;
  const accept = b.riderAcceptLocation as { coordinates?: number[] } | null;
  if (!accept?.coordinates || accept.coordinates.length !== 2) return;
  const distanceM = Math.round(
    calculateDistance(accept.coordinates[1], accept.coordinates[0], lat, lng) * 1000,
  );
  if (b.riderMovedDistanceM !== null && distanceM <= b.riderMovedDistanceM) return;
  const threshold = Number(await getSetting('cancellation.movementThresholdMeters'));
  const crossed = distanceM >= threshold && !b.riderFirstMovedAt;
  await prisma.booking.updateMany({
    where: { id: bookingId, status: 'accepted', riderId },
    data: {
      riderMovedDistanceM: distanceM,
      ...(crossed ? { riderFirstMovedAt: new Date() } : {}),
    },
  });
};
