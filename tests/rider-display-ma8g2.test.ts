// MA-8g2: read-only rider display fields: payoutScheduledTime on payout-options,
// dailyTargetJobs on /dispatch/me/state, momoRetryMinutes on the rider's
// GET /bookings/:id. Each is null (endpoint still answers) if its setting fails.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    user: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
    booking: { findMany: jest.fn(), findUnique: jest.fn(), aggregateRaw: jest.fn(), count: jest.fn() },
    jobOffer: { findMany: jest.fn() },
    rating: { aggregate: jest.fn(), count: jest.fn() },
    wallet: { findMany: jest.fn() },
    ledgerAccount: { findMany: jest.fn() },
    paymentAllocation: { groupBy: jest.fn(), findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn() },
    systemSetting: { findMany: jest.fn() },
    jobEvent: { findMany: jest.fn() },
    transaction: { findMany: jest.fn() },
  };
  return { __esModule: true, default: db };
});

import prisma from '@app/shared/prisma';
import * as settingsModule from '@app/modules/settings/settings.service';
import { clearSettingsCache, settingsServices } from '@app/modules/settings/settings.service';
import { getRiderState } from '@app/modules/dispatch/dispatch.service';
import { bookingServices } from '@app/modules/bookings/booking.service';
import { walletServices } from '@app/modules/wallets/wallet.service';

const db = prisma as any;
const ZONE = '64b7f0c2a1b2c3d4e5f60900';
const RIDER = '64b7f0c2a1b2c3d4e5f60802';
const CUSTOMER = '64b7f0c2a1b2c3d4e5f60801';
const BOOKING = '64b7f0c2a1b2c3d4e5f60804';
const zone = {
  id: ZONE,
  name: 'Accra',
  isDeleted: false,
  boundary: {
    type: 'Polygon',
    coordinates: [[[-0.3, 5.5], [-0.1, 5.5], [-0.1, 5.7], [-0.3, 5.7], [-0.3, 5.5]]],
  },
};
const riderRow = {
  id: RIDER, name: 'Kofi', status: 'active', isDeleted: false, riderVerified: true,
  role: 'rider', zoneId: ZONE, zone, onlineStatus: 'online', riderAvailability: 'available',
  location: { type: 'Point', coordinates: [-0.2, 5.6] },
};
const settings = (rows: Array<{ key: string; value: unknown }>) =>
  db.systemSetting.findMany.mockResolvedValue(
    rows.map((r, i) => ({ zoneKey: 'global', version: i + 1, effectiveFrom: new Date(0), ...r })),
  );

const realGet = settingsModule.getSetting;
const realResolve = settingsServices.resolveSetting;
// Makes one setting key fail to read; every other key reads normally.
const failKey = (key: string) => {
  jest
    .spyOn(settingsModule, 'getSetting')
    .mockImplementation(((k: any, z?: string) =>
      k === key ? Promise.reject(new Error('down')) : realGet(k, z)) as any);
  jest
    .spyOn(settingsServices, 'resolveSetting')
    .mockImplementation(((k: any, z?: string) =>
      k === key ? Promise.reject(new Error('down')) : realResolve(k, z)) as any);
};

beforeEach(() => {
  jest.restoreAllMocks();
  jest.resetAllMocks();
  clearSettingsCache();
  settings([]);
  db.booking.findMany.mockResolvedValue([]);
  db.wallet.findMany.mockResolvedValue([]);
  db.ledgerAccount.findMany.mockResolvedValue([]);
  db.paymentAllocation.groupBy.mockResolvedValue([]);
  db.paymentAllocation.findMany.mockResolvedValue([]);
  db.paymentAllocation.findUnique.mockResolvedValue(null);
  db.rating.aggregate.mockResolvedValue({ _avg: { rating: 4 }, _count: { rating: 1 } });
  db.rating.count.mockResolvedValue(0);
  db.booking.count.mockResolvedValue(1);
  db.jobEvent.findMany.mockResolvedValue([]);
  db.transaction.findMany.mockResolvedValue([]);
});

describe('payout-options payoutScheduledTime', () => {
  beforeEach(() => {
    db.user.findUnique.mockResolvedValue({ id: RIDER, role: 'rider', payoutChannel: null });
  });

  it('returns the default, then the published value', async () => {
    await expect(walletServices.getPayoutOptions(RIDER)).resolves.toMatchObject({
      payoutScheduledTime: '18:00',
    });
    clearSettingsCache();
    settings([{ key: 'payout.scheduledTime', value: '17:30' }]);
    await expect(walletServices.getPayoutOptions(RIDER)).resolves.toMatchObject({
      payoutScheduledTime: '17:30',
    });
  });

  it('is null when the setting cannot be read; the rest still answers', async () => {
    failKey('payout.scheduledTime');
    const out = await walletServices.getPayoutOptions(RIDER);
    expect(out.payoutScheduledTime).toBeNull();
    expect(out.currency).toBe('GHS');
  });
});

describe('/dispatch/me/state dailyTargetJobs', () => {
  beforeEach(() => db.user.findFirst.mockResolvedValue(riderRow));

  it('returns the target (default 25, or the published value)', async () => {
    await expect(getRiderState(RIDER)).resolves.toMatchObject({ dailyTargetJobs: 25 });
    clearSettingsCache();
    settings([{ key: 'rider.dailyPickupTarget', value: 12 }]);
    await expect(getRiderState(RIDER)).resolves.toMatchObject({ dailyTargetJobs: 12 });
  });

  it('is null for 0 (no target) and when the setting cannot be read', async () => {
    settings([{ key: 'rider.dailyPickupTarget', value: 0 }]);
    await expect(getRiderState(RIDER)).resolves.toMatchObject({ dailyTargetJobs: null });
    clearSettingsCache();
    settings([]);
    failKey('rider.dailyPickupTarget');
    await expect(getRiderState(RIDER)).resolves.toMatchObject({ dailyTargetJobs: null });
  });
});

describe('rider GET /bookings/:id momoRetryMinutes', () => {
  const row = {
    id: BOOKING, userId: CUSTOMER, riderId: RIDER, status: 'garbage_collected',
    user: { id: CUSTOMER, name: 'Ama', phoneNumber: '+233201111111' },
    rider: { id: RIDER, name: 'Kofi' },
    paymentMethod: 'hubtel', isPaid: false,
  };

  it('gives the assigned rider the retry window', async () => {
    settings([{ key: 'payment.momoRetryMinutes', value: 15 }]);
    db.booking.findUnique.mockResolvedValue(row);
    await expect(bookingServices.getBookingById(BOOKING, RIDER)).resolves.toMatchObject({
      momoRetryMinutes: 15,
    });
  });

  it('is null when the setting cannot be read', async () => {
    failKey('payment.momoRetryMinutes');
    db.booking.findUnique.mockResolvedValue(row);
    await expect(bookingServices.getBookingById(BOOKING, RIDER)).resolves.toMatchObject({
      momoRetryMinutes: null,
    });
  });
});
