// K26/K27 (P0-RT-3): interim rider location ingest until Redis presence and
// the gps_ping pipeline (P0-RT-4, R1). Location is ephemeral: it is relayed
// at once, kept in memory, and written to Mongo at most every
// DB_WRITE_INTERVAL_MS per rider (dispatch reads `user.location`).
// Operational tuning values, not business rules (realtime-architecture s. 8-9).
import { z } from 'zod';

export const LOCATION_LIMITS = {
  /** Packets closer together than this are dropped (client sends every ~5 s). */
  MIN_INTERVAL_MS: 1_000,
  /** Last-known position is persisted at most this often per rider. */
  DB_WRITE_INTERVAL_MS: 30_000,
  /** Booking assignment/status is re-read after this long. */
  BOOKING_CACHE_MS: 30_000,
  /** Faster than this between two accepted points is an impossible jump. */
  MAX_SPEED_MPS: 50, // 180 km/h, far above a tricycle
  /** Jumps shorter than this are never rejected (GPS jitter). */
  JUMP_MIN_DISTANCE_M: 500,
  /** After this many jumps in a row the new position is accepted (the old anchor was the bad fix). */
  JUMP_REANCHOR_AFTER: 3,
  /** No socket for this long marks the rider offline (doc: 90 s heartbeat). */
  OFFLINE_GRACE_MS: 90_000,
  /** RT-S1: idle online riders (no job) send `rider:location:update`; faster packets are dropped. */
  IDLE_MIN_INTERVAL_MS: 10_000,
  /** RT-S1: an idle rider's last-known position is persisted at most this often. */
  IDLE_DB_WRITE_INTERVAL_MS: 60_000,
  /** RT-S1: the idle rider's availability / active-job check is re-read after this long. */
  IDLE_STATE_CACHE_MS: 60_000,
  /** RT-S2: dispatch distance uses the Redis last-known point only when it is younger than this. */
  FRESH_LOCATION_MS: 120_000,
  /** RT-S3: the admin map gets buffered rider positions in one batch this often. */
  ADMIN_MAP_BATCH_MS: 2_000,
} as const;

const finite = z.number().finite();

export const locationPayloadSchema = z.object({
  bookingId: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid bookingId'),
  latitude: finite.min(-90).max(90),
  longitude: finite.min(-180).max(180),
  heading: finite.min(0).max(360).optional().nullable(),
  speed: finite.min(0).max(100).optional().nullable(),
  accuracy: finite.min(0).max(10_000).optional().nullable(),
  timestamp: z.string().max(40).optional().nullable(),
  // P2-RSK-1: the device reports a mocked location (risk signal only).
  isMockLocation: z.boolean().optional(),
});

export type TLocationPayload = z.infer<typeof locationPayloadSchema>;

/** RT-S1: the same packet without a job (`rider:location:update`). */
export const idleLocationPayloadSchema = locationPayloadSchema.omit({ bookingId: true });

export type TIdleLocationPayload = z.infer<typeof idleLocationPayloadSchema>;

export const distanceMeters = (
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
) => {
  const R = 6_371_000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

type TPoint = { lat: number; lng: number; at: number };
type TBookingEntry = {
  userId: string;
  riderId: string | null;
  status: string;
  checkedAt: number;
};

/** Per-process state; becomes Redis keys with P0-RT-4. */
export class RiderLocationTracker {
  private lastAccepted = new Map<string, TPoint>();
  private lastDbWrite = new Map<string, number>();
  private bookings = new Map<string, TBookingEntry>();
  private jumpStreak = new Map<string, number>();

  /** `throttled`: too soon; `jump`: impossible movement; `ok`: accept. */
  check(
    riderId: string,
    lat: number,
    lng: number,
    now: number,
    minIntervalMs: number = LOCATION_LIMITS.MIN_INTERVAL_MS,
  ) {
    const prev = this.lastAccepted.get(riderId);
    if (prev) {
      const dt = now - prev.at;
      if (dt < minIntervalMs) return 'throttled' as const;
      const d = distanceMeters(prev, { lat, lng });
      if (
        d > LOCATION_LIMITS.JUMP_MIN_DISTANCE_M &&
        d / (dt / 1000) > LOCATION_LIMITS.MAX_SPEED_MPS
      ) {
        const streak = (this.jumpStreak.get(riderId) ?? 0) + 1;
        this.jumpStreak.set(riderId, streak);
        if (streak < LOCATION_LIMITS.JUMP_REANCHOR_AFTER) return 'jump' as const;
      }
    }
    return 'ok' as const;
  }

  accept(riderId: string, lat: number, lng: number, now: number) {
    this.lastAccepted.set(riderId, { lat, lng, at: now });
    this.jumpStreak.delete(riderId);
  }

  /** True when the position should be written now (and records the write). */
  takeDbWrite(
    riderId: string,
    now: number,
    intervalMs: number = LOCATION_LIMITS.DB_WRITE_INTERVAL_MS,
  ) {
    const last = this.lastDbWrite.get(riderId) ?? 0;
    if (now - last < intervalMs) return false;
    this.lastDbWrite.set(riderId, now);
    return true;
  }

  lastKnown(riderId: string) {
    return this.lastAccepted.get(riderId) ?? null;
  }

  getBooking(bookingId: string, now: number) {
    const entry = this.bookings.get(bookingId);
    if (!entry || now - entry.checkedAt > LOCATION_LIMITS.BOOKING_CACHE_MS) {
      return null;
    }
    return entry;
  }

  setBooking(bookingId: string, entry: Omit<TBookingEntry, 'checkedAt'>, now: number) {
    this.bookings.set(bookingId, { ...entry, checkedAt: now });
  }

  /** Called when the rider goes offline: frees memory. */
  forget(riderId: string) {
    this.lastAccepted.delete(riderId);
    this.lastDbWrite.delete(riderId);
    this.jumpStreak.delete(riderId);
    for (const [id, b] of this.bookings) {
      if (b.riderId === riderId) this.bookings.delete(id);
    }
  }
}
