// MA-2z: disposal follow-ups for the rider app: verified trips stay active
// until "Resume pickup", OUTSIDE_GEOFENCE code, own-trip read, capacity check
// on trip start, and rider-sized station pages.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    user: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
    booking: { findMany: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    disposalTripEvidence: { findMany: jest.fn() },
    disposalTrip: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
    station: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    wallet: { findMany: jest.fn() },
    ledgerAccount: { findMany: jest.fn() },
    paymentAllocation: { groupBy: jest.fn(), findMany: jest.fn() },
    systemSetting: { findMany: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/jobEvents/jobEvent.service', () => ({
  recordJobEvent: jest.fn(),
  recordNumberedJobEvents: jest.fn(),
  LONG_TX_TIMEOUT_MS: 45_000,
  transactionWithRetry: jest.fn(async (fn: any) => fn(require('@app/shared/prisma').default)),
}));
jest.mock('@app/utils/socket', () => ({
  emitToUser: jest.fn(),
  emitToRooms: jest.fn(),
  REALTIME_MONITOR_ADMINS_ROOM: 'x',
}));

import { unset } from '@app/utils/unset';
import prisma from '@app/shared/prisma';
import { disposalServices } from '@app/modules/disposal/disposal.service';
import { stationServices } from '@app/modules/stations/station.service';
import { clearSettingsCache } from '@app/modules/settings/settings.service';

const db = prisma as any;
const RIDER = '64b7f0c2a1b2c3d4e5f60001';
const OTHER = '64b7f0c2a1b2c3d4e5f60002';
const STATION = '64b7f0c2a1b2c3d4e5f60010';
const TRIP = '64b7f0c2a1b2c3d4e5f60020';
const bid = (n: number) => `64b7f0c2a1b2c3d4e5f607${String(n).padStart(2, '0')}`;

beforeEach(() => {
  jest.clearAllMocks();
  clearSettingsCache();
  db.systemSetting.findMany.mockResolvedValue([]);
  db.wallet.findMany.mockResolvedValue([]);
  db.ledgerAccount.findMany.mockResolvedValue([]);
  db.paymentAllocation.groupBy.mockResolvedValue([]);
  db.paymentAllocation.findMany.mockResolvedValue([]);
  db.disposalTripEvidence.findMany.mockResolvedValue([]);
  db.booking.findMany.mockResolvedValue([]);
  db.station.findUnique.mockResolvedValue({ name: 'Spintex' });
});

describe('active trip', () => {
  it('includes verified trips that are not resumed yet', async () => {
    db.disposalTrip.findFirst.mockResolvedValue({ id: TRIP, status: 'verified', bookingIds: [], stationId: STATION });
    await disposalServices.getMyActiveTrip(RIDER);
    const where = db.disposalTrip.findFirst.mock.calls[0][0].where;
    expect(where.riderId).toBe(RIDER);
    expect(where.AND).toContainEqual(unset('resumedAt'));
    expect(where.status.in).toEqual(
      expect.arrayContaining(['transfer_bound', 'at_site', 'flagged', 'verified']),
    );
    expect(where.status.in).not.toContain('rejected');
  });
});

describe('own trip read', () => {
  it('returns the rider own trip and 404s otherwise', async () => {
    db.disposalTrip.findUnique.mockResolvedValue({ id: TRIP, riderId: RIDER, status: 'verified', bookingIds: [], stationId: STATION });
    await expect(disposalServices.getMyTrip(TRIP, RIDER)).resolves.toMatchObject({ id: TRIP });
    await expect(disposalServices.getMyTrip(TRIP, OTHER)).rejects.toMatchObject({ statusCode: 404 });
    db.disposalTrip.findUnique.mockResolvedValue(null);
    await expect(disposalServices.getMyTrip(TRIP, RIDER)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('geofence refusal', () => {
  it('is 422 with code OUTSIDE_GEOFENCE and keeps the message', async () => {
    db.disposalTrip.findUnique.mockResolvedValue({
      id: TRIP, riderId: RIDER, status: 'transfer_bound', stationId: STATION, geofenceRadiusM: 150,
    });
    db.station.findUnique.mockResolvedValue({
      id: STATION, name: 'Spintex', location: { type: 'Point', coordinates: [-0.1, 5.6] },
    });
    const err: any = await disposalServices
      .arriveAtSite(TRIP, RIDER, { latitude: 5.7, longitude: -0.2 })
      .catch(e => e);
    expect(err.statusCode).toBe(422);
    expect(err.code).toBe('OUTSIDE_GEOFENCE');
    expect(err.message).toMatch(/you must be within 150 m \(OUTSIDE_GEOFENCE\)/);
  });
});

describe('start trip capacity', () => {
  const setup = (bags: number[], rider: Record<string, unknown> = {}) => {
    db.user.findFirst.mockImplementation(async (a: any) =>
      a.select?.vehicleType ? { vehicleType: 'tricycle', ...rider } : { id: RIDER },
    );
    db.disposalTrip.findFirst.mockResolvedValue(null);
    db.station.findFirst.mockResolvedValue({
      id: STATION, zoneId: 'z', name: 'S', geofenceRadiusM: 100,
      location: { type: 'Point', coordinates: [-0.1, 5.6] },
    });
    db.booking.findMany.mockResolvedValue(
      bags.map((n, i) => ({
        id: bid(i + 1), userId: 'u', riderId: RIDER, status: 'payment_collected',
        jobNumber: `J${i}`, bagCount: n, binQuantity: null, disposalTripId: null,
      })),
    );
    db.disposalTrip.create.mockResolvedValue({ id: TRIP });
    // E2E-60: one guarded write for every job of the trip.
    db.booking.updateMany.mockResolvedValue({ count: bags.length });
  };
  const input = (n: number) => ({
    bookingIds: Array.from({ length: n }, (_, i) => bid(i + 1)),
    stationId: STATION,
  });

  it('rejects more bags than the effective limit with the binding-limit code', async () => {
    setup([6, 5]); // 11 bags, tricycle default 10
    const err: any = await disposalServices.startTrip(RIDER, input(2)).catch(e => e);
    expect(err.statusCode).toBe(422);
    expect(err.code).toBe('OVER_CAPACITY');
    expect(db.disposalTrip.create).not.toHaveBeenCalled();
  });

  it('uses the lower rated limit and names its code', async () => {
    setup([4], { vehicleType: 'tricycle', vehicleCargoVolumeL: 300 }); // 300 L / 100 L = 3 bags
    const err: any = await disposalServices.startTrip(RIDER, input(1)).catch(e => e);
    expect(err.statusCode).toBe(422);
    expect(err.code).toBe('OVER_VOLUME');
  });

  it('accepts a load within the limit', async () => {
    setup([6, 4]);
    await disposalServices.startTrip(RIDER, input(2));
    expect(db.disposalTrip.create).toHaveBeenCalled();
  });
});

describe('stations for riders', () => {
  beforeEach(() => {
    db.station.findMany.mockResolvedValue([]);
    db.station.count.mockResolvedValue(0);
  });

  it('lists active stations only and allows a page of 100', async () => {
    await stationServices.getAllStations({ limit: 100 }, 'rider');
    const args = db.station.findMany.mock.calls[0][0];
    expect(args.where.isDeleted).toBe(false);
    expect(args.take).toBe(100);
  });

  it('caps riders at 100 but leaves staff unchanged', async () => {
    await stationServices.getAllStations({ limit: 500 }, 'rider');
    expect(db.station.findMany.mock.calls[0][0].take).toBe(100);
    await stationServices.getAllStations({ limit: 500 }, 'admin');
    expect(db.station.findMany.mock.calls[1][0].take).toBe(500);
  });
});
