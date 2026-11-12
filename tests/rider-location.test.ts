// P0-RT-3 (K26): location validation, throttle, jump rejection, coalesced DB writes.
import {
  LOCATION_LIMITS,
  RiderLocationTracker,
  distanceMeters,
  locationPayloadSchema,
} from '../src/app/utils/riderLocation';

const R = 'rider1';
const BK = '64b7f0c2a1b2c3d4e5f60742';
const ACCRA = { lat: 5.6037, lng: -0.187 };

describe('locationPayloadSchema', () => {
  it('accepts a valid packet and rejects bad ranges and ids', () => {
    expect(
      locationPayloadSchema.safeParse({ bookingId: BK, latitude: 5.6, longitude: -0.18 })
        .success,
    ).toBe(true);
    for (const bad of [
      { bookingId: BK, latitude: 91, longitude: 0 },
      { bookingId: BK, latitude: 0, longitude: 'x' },
      { bookingId: 'abc', latitude: 0, longitude: 0 },
      { bookingId: BK, latitude: 0, longitude: 0, speed: -1 },
      { bookingId: BK, latitude: 0, longitude: 0, timestamp: 'x'.repeat(100) },
    ]) {
      expect(locationPayloadSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('RiderLocationTracker', () => {
  it('throttles packets closer than the minimum interval', () => {
    const t = new RiderLocationTracker();
    t.accept(R, ACCRA.lat, ACCRA.lng, 0);
    expect(t.check(R, ACCRA.lat, ACCRA.lng, LOCATION_LIMITS.MIN_INTERVAL_MS - 1)).toBe(
      'throttled',
    );
    expect(t.check(R, ACCRA.lat, ACCRA.lng, LOCATION_LIMITS.MIN_INTERVAL_MS)).toBe('ok');
  });

  it('rejects an impossible jump but allows GPS jitter and normal driving', () => {
    const t = new RiderLocationTracker();
    t.accept(R, ACCRA.lat, ACCRA.lng, 0);
    // ~11 km in 5 s
    expect(t.check(R, ACCRA.lat + 0.1, ACCRA.lng, 5_000)).toBe('jump');
    // ~330 m in 2 s: jitter below the minimum jump distance
    expect(t.check(R, ACCRA.lat + 0.003, ACCRA.lng, 2_000)).toBe('ok');
    // ~1.1 km in 120 s (~9 m/s)
    expect(t.check(R, ACCRA.lat + 0.01, ACCRA.lng, 120_000)).toBe('ok');
  });

  it('re-anchors after repeated jumps (the first fix was the bad one)', () => {
    const t = new RiderLocationTracker();
    t.accept(R, 0, 0, 0); // bad fix in the ocean
    expect(t.check(R, ACCRA.lat, ACCRA.lng, 5_000)).toBe('jump');
    expect(t.check(R, ACCRA.lat, ACCRA.lng, 10_000)).toBe('jump');
    expect(t.check(R, ACCRA.lat, ACCRA.lng, 15_000)).toBe('ok');
  });

  it('allows one DB write per interval per rider', () => {
    const t = new RiderLocationTracker();
    expect(t.takeDbWrite(R, 100_000)).toBe(true);
    expect(t.takeDbWrite(R, 100_000 + LOCATION_LIMITS.DB_WRITE_INTERVAL_MS - 1)).toBe(false);
    expect(t.takeDbWrite(R, 100_000 + LOCATION_LIMITS.DB_WRITE_INTERVAL_MS)).toBe(true);
  });

  it('caches booking assignment for a limited time and forgets on offline', () => {
    const t = new RiderLocationTracker();
    t.setBooking(BK, { userId: 'u', riderId: R, status: 'accepted' }, 0);
    expect(t.getBooking(BK, LOCATION_LIMITS.BOOKING_CACHE_MS)).toMatchObject({ riderId: R });
    expect(t.getBooking(BK, LOCATION_LIMITS.BOOKING_CACHE_MS + 1)).toBeNull();
    t.accept(R, 1, 1, 0);
    t.forget(R);
    expect(t.lastKnown(R)).toBeNull();
    expect(t.getBooking(BK, 0)).toBeNull();
  });

  it('distanceMeters is roughly right', () => {
    expect(distanceMeters(ACCRA, { lat: ACCRA.lat + 0.01, lng: ACCRA.lng })).toBeCloseTo(
      1112,
      -1,
    );
  });
});
