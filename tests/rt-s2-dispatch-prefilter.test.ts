// RT-S2: zone prefilter + fresh Redis location in evaluateRidersForJob
// (eligibility and ranking unchanged).
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    zone: { findMany: jest.fn() },
    user: { findMany: jest.fn() },
    booking: { findMany: jest.fn() },
    wallet: { findMany: jest.fn() },
    ledgerAccount: { findMany: jest.fn() },
    paymentAllocation: { groupBy: jest.fn() },
    systemSetting: { findMany: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/utils/redis', () => ({ getRedis: jest.fn() }));

import prisma from '@app/shared/prisma';
import { getRedis } from '@app/utils/redis';
import { evaluateRidersForJob } from '@app/modules/dispatch/dispatch.service';
import { clearSettingsCache } from '@app/modules/settings/settings.service';

const db = prisma as any;
const ZONE_A = '64b7f0c2a1b2c3d4e5f60900';
const ZONE_B = '64b7f0c2a1b2c3d4e5f60901';
const square = (a: number, b: number, c: number, d: number) => ({
  type: 'Polygon',
  coordinates: [[[a, c], [b, c], [b, d], [a, d], [a, c]]],
});
const boundaryA = square(-0.3, -0.1, 5.5, 5.7);
const boundaryB = square(1, 2, 1, 2);
const point = (lng: number, lat: number) => ({ type: 'Point', coordinates: [lng, lat] });
const id = (n: number) => `64b7f0c2a1b2c3d4e5f607${String(n).padStart(2, '0')}`;
const job = { id: 'b1', pickupLocation: point(-0.2, 5.6), bagCount: 1 };

const rider = (n: number, zoneId: string, lng: number) => ({
  id: id(n),
  name: `R${n}`,
  status: 'active',
  isDeleted: false,
  riderVerified: true,
  zoneId,
  onlineStatus: 'online',
  riderAvailability: 'available',
  location: point(lng, 5.6),
  zone: { id: zoneId, name: 'Z', isDeleted: false, boundary: zoneId === ZONE_A ? boundaryA : boundaryB },
});
const all = [rider(1, ZONE_A, -0.25), rider(2, ZONE_A, -0.19), rider(3, ZONE_B, -0.2)];

const redisWith = (rows: Record<string, Record<string, string>>) => {
  const keys: string[] = [];
  const multi: any = {
    hGetAll: jest.fn((k: string) => { keys.push(k); return multi; }),
    exec: jest.fn(async () => keys.map(k => rows[k] ?? {})),
    mGet: jest.fn(),
  };
  return { multi: jest.fn(() => multi), mGet: jest.fn(async (ks: string[]) => ks.map(() => '1')), _m: multi };
};

beforeEach(() => {
  jest.resetAllMocks();
  clearSettingsCache();
  db.systemSetting.findMany.mockResolvedValue([]);
  db.booking.findMany.mockResolvedValue([]);
  db.wallet.findMany.mockResolvedValue([]);
  db.ledgerAccount.findMany.mockResolvedValue([]);
  db.paymentAllocation.groupBy.mockResolvedValue([]);
  db.zone.findMany.mockResolvedValue([
    { id: ZONE_A, boundary: boundaryA },
    { id: ZONE_B, boundary: boundaryB },
  ]);
  db.user.findMany.mockImplementation(async ({ where }: any) =>
    all.filter(r => where.zoneId.in.includes(r.zoneId)),
  );
  (getRedis as jest.Mock).mockReturnValue(null);
});

describe('evaluateRidersForJob prefilter (RT-S2)', () => {
  it('queries only riders of zones that contain the pickup, same result as the JS filter', async () => {
    const result = await evaluateRidersForJob(job);
    expect(db.user.findMany.mock.calls[0][0].where.zoneId).toEqual({ in: [ZONE_A] });
    expect(result.riders.map(r => r.riderId)).toEqual([id(2), id(1)]);
    expect(result.pickupCovered).toBe(true);
  });

  it('no pickup or no covering zone gives an empty result without a rider query', async () => {
    const none = await evaluateRidersForJob({ id: 'b2', pickupLocation: null });
    expect(none).toMatchObject({ pickupCovered: false, riders: [] });
    const far = await evaluateRidersForJob({ id: 'b3', pickupLocation: point(50, 50) });
    expect(far.riders).toEqual([]);
    expect(db.user.findMany).not.toHaveBeenCalled();
  });

  it('a fresh Redis point beats the stale database point; a stale one falls back', async () => {
    const now = Date.now();
    // DB: rider 1 at -0.25 (far), rider 2 at -0.19. Redis says rider 1 is now right at the pickup.
    const fresh = redisWith({
      [`rider:loc:${id(1)}`]: { lat: '5.6', lng: '-0.2', receivedAt: String(now - 30_000) },
      // Rider 2 has a stale point at the pickup: ignored, DB point used.
      [`rider:loc:${id(2)}`]: { lat: '5.6', lng: '-0.2', receivedAt: String(now - 10 * 60_000) },
    });
    (getRedis as jest.Mock).mockReturnValue(fresh);
    const result = await evaluateRidersForJob(job);
    const byId = Object.fromEntries(result.riders.map(r => [r.riderId, r]));
    expect(byId[id(1)].distanceKm).toBe(0);
    expect(byId[id(2)].distanceKm).toBeGreaterThan(0);
    expect(result.riders[0].riderId).toBe(id(1));
    expect(fresh._m.hGetAll).toHaveBeenCalledTimes(2);
  });
});
