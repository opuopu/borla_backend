import prisma from '../../shared/prisma';
import { Prisma } from '../../../generated/prisma';
import { isPointInsideBoundary } from '../bookings/booking.utils';
import { Access, accessHelpers } from '../access/access.service';

// AP-4: a booking has no zone field. A job belongs to a zone when its pickup
// point lies inside the zone boundary (the same test dispatch uses to pick
// riders). Money postings are attributed through the rider's zone instead.

const MAX_SCAN = 50_000;

const coordinatesOf = (point: unknown): [number, number] | null => {
  const c = (point as { coordinates?: unknown } | null)?.coordinates;
  if (!Array.isArray(c) || c.length !== 2) return null;
  const [lng, lat] = c.map(Number);
  return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null;
};

/**
 * Zones a request is limited to: the requested zone (checked against the
 * staff scope), else the staff user's own zones. null = all zones.
 */
export const resolveZones = (access: Access, zoneId?: string): string[] | null => {
  if (zoneId) {
    accessHelpers.assertZoneAccess(access, zoneId);
    return [zoneId];
  }
  return access.zoneIds;
};

/** Ids of bookings matching `where` whose pickup lies inside one of the zones. */
export const bookingIdsInZones = async (
  zoneIds: string[],
  where: Prisma.BookingWhereInput = {},
): Promise<string[]> => {
  if (zoneIds.length === 0) return [];
  const zones = await prisma.zone.findMany({
    where: { id: { in: zoneIds }, isDeleted: false },
    select: { boundary: true },
  });
  if (zones.length === 0) return [];
  const rows = await prisma.booking.findMany({
    where,
    select: { id: true, pickupLocation: true },
    take: MAX_SCAN,
  });
  return rows
    .filter(r => {
      const p = coordinatesOf(r.pickupLocation);
      return !!p && zones.some(z => isPointInsideBoundary(p, z.boundary));
    })
    .map(r => r.id);
};

/** `where` limited to the zones (no change when zones is null). */
export const scopeBookings = async (
  zones: string[] | null,
  where: Prisma.BookingWhereInput,
): Promise<Prisma.BookingWhereInput> => {
  if (zones === null) return where;
  return { AND: [where, { id: { in: await bookingIdsInZones(zones, where) } }] };
};

export const riderIdsInZones = async (zoneIds: string[]): Promise<string[]> => {
  if (zoneIds.length === 0) return [];
  const rows = await prisma.user.findMany({
    where: { role: 'rider', zoneId: { in: zoneIds } },
    select: { id: true },
    take: MAX_SCAN,
  });
  return rows.map(r => r.id);
};
