import prisma from '../../shared/prisma';
import { isPointInsideBoundary } from '../bookings/booking.utils';

// E2E-3 (jobs-and-dispatch.md section 8): "warn the customer immediately if
// no zone covers the pickup". A warning only: the booking is not refused
// (refusing is an open rule, see blockers.md). Dispatch offers a job only to
// riders of a zone that contains the pickup, so an uncovered pickup can wait
// the whole matching window without an offer.

export const PICKUP_NOT_COVERED_CODE = 'PICKUP_NOT_COVERED';
export const PICKUP_NOT_COVERED_MESSAGE =
  'This pickup point is outside our current service zones. You can still book, but we may not find a rider for it.';

export type PickupCoverage = {
  /** True when a service zone contains the pickup point. */
  pickupCovered: boolean;
  zoneId: string | null;
  zoneName: string | null;
  /** Set only when the pickup is not covered. */
  warning: { code: typeof PICKUP_NOT_COVERED_CODE; message: string } | null;
};

type ZoneRow = { id: string; name: string; boundary: unknown };

/** Pure: coverage of `[longitude, latitude]` by the given zones. */
export const coverageOf = (point: [number, number], zones: ZoneRow[]): PickupCoverage => {
  const zone = zones.find(z => z.boundary && isPointInsideBoundary(point, z.boundary));
  return zone
    ? { pickupCovered: true, zoneId: zone.id, zoneName: zone.name, warning: null }
    : {
        pickupCovered: false,
        zoneId: null,
        zoneName: null,
        warning: { code: PICKUP_NOT_COVERED_CODE, message: PICKUP_NOT_COVERED_MESSAGE },
      };
};

/** Coverage of a pickup point by the live (not deleted) service zones. */
export const pickupCoverage = async (
  latitude: number,
  longitude: number,
): Promise<PickupCoverage> => {
  const zones = await prisma.zone.findMany({
    where: { isDeleted: false },
    select: { id: true, name: true, boundary: true },
  });
  return coverageOf([longitude, latitude], zones);
};
