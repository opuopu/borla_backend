import { TRedis } from './redis';

// P0-RT-4 (K27 across pods): rider presence and last-known location in Redis
// (realtime-architecture sections 8-9). A rider is online while the key
// `presence:rider:<id>` exists; every socket of the rider refreshes it (on
// connect, every PRESENCE.TOUCH_EVERY_MS while connected, and on location
// updates). When the rider has no socket on any pod the key expires after
// PRESENCE.TTL_S, and the sweeper (one pod at a time, Redis lock) marks the
// rider offline. Operational tuning values, not business rules.

export const PRESENCE = {
  /** No refresh for this long = offline (doc: 90 s heartbeat). */
  TTL_S: 90,
  /** Each connected rider socket refreshes the key this often. */
  TOUCH_EVERY_MS: 30_000,
  /** Location packets refresh it at most this often. */
  TOUCH_MIN_MS: 20_000,
  /** Sweep interval and lock time. */
  SWEEP_EVERY_MS: 30_000,
  SWEEP_LOCK_MS: 25_000,
  /** Last-known location is kept this long after the last update. */
  LOCATION_TTL_S: 24 * 3600,
} as const;

export const presenceKey = (riderId: string) => `presence:rider:${riderId}`;
export const ONLINE_RIDERS_SET = 'presence:riders';
export const locationKey = (riderId: string) => `rider:loc:${riderId}`;
export const RIDERS_GEO = 'riders:geo';
const SWEEP_LOCK = 'presence:sweep:lock';

export const touchRiderPresence = async (redis: TRedis, riderId: string) => {
  await redis
    .multi()
    .set(presenceKey(riderId), '1', { EX: PRESENCE.TTL_S })
    .sAdd(ONLINE_RIDERS_SET, riderId)
    .exec();
};

export const recordLastLocation = async (
  redis: TRedis,
  riderId: string,
  lat: number,
  lng: number,
  receivedAt: number,
) => {
  await redis
    .multi()
    .hSet(locationKey(riderId), {
      lat: String(lat),
      lng: String(lng),
      receivedAt: String(receivedAt),
    })
    .expire(locationKey(riderId), PRESENCE.LOCATION_TTL_S)
    .geoAdd(RIDERS_GEO, { longitude: lng, latitude: lat, member: riderId })
    .exec();
};

export const readLastLocation = async (
  redis: TRedis,
  riderId: string,
): Promise<{ lat: number; lng: number; receivedAt: number } | null> => {
  const h = await redis.hGetAll(locationKey(riderId));
  const lat = Number(h?.lat);
  const lng = Number(h?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng, receivedAt: Number(h.receivedAt) || 0 };
};

export const isRiderOnline = async (redis: TRedis, riderId: string) =>
  (await redis.exists(presenceKey(riderId))) === 1;

/**
 * One sweep: riders in the online set whose presence key has expired are
 * removed and passed to `onOffline`. Only the pod holding the lock sweeps.
 * Returns the riders marked offline.
 */
export const sweepOfflineRiders = async (
  redis: TRedis,
  onOffline: (riderId: string) => Promise<void>,
  podId: string,
): Promise<string[]> => {
  const locked = await redis.set(SWEEP_LOCK, podId, {
    NX: true,
    PX: PRESENCE.SWEEP_LOCK_MS,
  });
  if (locked !== 'OK') return [];
  const offline: string[] = [];
  const riders = await redis.sMembers(ONLINE_RIDERS_SET);
  for (const riderId of riders) {
    if (await isRiderOnline(redis, riderId)) continue;
    // Remove first; a reconnect after this re-adds the rider via a touch.
    const removed = await redis.sRem(ONLINE_RIDERS_SET, riderId);
    if (!removed) continue;
    // Re-check: the rider may have reconnected between the two calls.
    if (await isRiderOnline(redis, riderId)) {
      await redis.sAdd(ONLINE_RIDERS_SET, riderId);
      continue;
    }
    offline.push(riderId);
    await onOffline(riderId);
  }
  return offline;
};
