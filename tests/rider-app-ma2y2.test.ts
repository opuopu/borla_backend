// MA-2y part 2: read-only additions for the rider app (offer figures, ETA cap in
// the rider state, derived payment status on GET /bookings/:id).
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    user: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
    booking: { findMany: jest.fn(), findUnique: jest.fn(), aggregateRaw: jest.fn(), count: jest.fn() },
    jobOffer: { findMany: jest.fn() },
    rating: { aggregate: jest.fn(), count: jest.fn() },
    wallet: { findMany: jest.fn() },
    ledgerAccount: { findMany: jest.fn() },
    paymentAllocation: { groupBy: jest.fn(), findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
    systemSetting: { findMany: jest.fn() },
    jobEvent: { findMany: jest.fn().mockResolvedValue([]) },
  };
  return { __esModule: true, default: db };
});

import prisma from '@app/shared/prisma';
import { getRiderState } from '@app/modules/dispatch/dispatch.service';
import { bookingServices } from '@app/modules/bookings/booking.service';
import {
  derivePaymentStatus,
  riderJobFigures,
} from '@app/modules/bookings/booking.publicRider';
import { clearSettingsCache } from '@app/modules/settings/settings.service';

const db = prisma as any;
const ZONE = '64b7f0c2a1b2c3d4e5f60900';
const RIDER = '64b7f0c2a1b2c3d4e5f60802';
const CUSTOMER = '64b7f0c2a1b2c3d4e5f60801';
const BOOKING = '64b7f0c2a1b2c3d4e5f60804';
const boundary = {
  type: 'Polygon',
  coordinates: [[[-0.3, 5.5], [-0.1, 5.5], [-0.1, 5.7], [-0.3, 5.7], [-0.3, 5.5]]],
};
const zone = { id: ZONE, name: 'Accra', isDeleted: false, boundary };
const riderRow = {
  id: RIDER, name: 'Kofi', status: 'active', isDeleted: false, riderVerified: true,
  role: 'rider', zoneId: ZONE, zone, onlineStatus: 'online', riderAvailability: 'available',
  location: { type: 'Point', coordinates: [-0.2, 5.6] },
};
const settings = (rows: Array<{ key: string; value: unknown; zoneKey?: string }>) =>
  db.systemSetting.findMany.mockResolvedValue(
    rows.map((r, i) => ({ zoneKey: 'global', version: i + 1, effectiveFrom: new Date(0), ...r })),
  );

beforeEach(() => {
  jest.resetAllMocks();
  clearSettingsCache();
  settings([]);
  db.booking.findMany.mockResolvedValue([]);
  db.wallet.findMany.mockResolvedValue([]);
  db.ledgerAccount.findMany.mockResolvedValue([]);
  db.paymentAllocation.groupBy.mockResolvedValue([]);
  db.paymentAllocation.findMany.mockResolvedValue([]);
  db.rating.aggregate.mockResolvedValue({ _avg: { rating: 4 }, _count: { rating: 1 } });
  db.booking.count.mockResolvedValue(1);
  db.jobEvent.findMany.mockResolvedValue([]);
});

describe('offer and open-job figures', () => {
  it('uses the stored pesewas and the km distance; null when absent (no float conversion)', () => {
    expect(riderJobFigures({ pricePesewas: 4000, estimatedDistance: 3.42 })).toEqual({
      totalPesewas: 4000,
      estimatedDistanceKm: 3.42,
    });
    expect(riderJobFigures({ pricePesewas: null, estimatedDistance: undefined })).toEqual({
      totalPesewas: null,
      estimatedDistanceKm: null,
    });
  });

  it('GET /bookings/available rows carry totalPesewas and estimatedDistanceKm and keep the old fields', async () => {
    db.user.findUnique.mockResolvedValue(riderRow);
    db.user.findFirst.mockResolvedValue(riderRow);
    db.jobOffer.findMany.mockResolvedValue([
      { id: 'o1', bookingId: BOOKING, expiresAt: new Date(Date.now() + 30_000), timeoutSeconds: 30 },
    ]);
    db.booking.aggregateRaw.mockResolvedValue([
      {
        _id: { $oid: BOOKING },
        userId: { $oid: CUSTOMER },
        pickupLocation: { type: 'Point', coordinates: [-0.19, 5.61] },
        estimatedDistance: 2.5,
        price: 40,
        pricePesewas: 4000,
        bagCount: 1,
        status: 'pending',
      },
    ]);
    const res = await bookingServices.getAvailableBookingsForRider(RIDER, {
      page: 1, limit: 10, status: 'pending',
    } as never);
    expect(res.bookings).toHaveLength(1);
    expect(res.bookings[0]).toMatchObject({
      totalPesewas: 4000,
      estimatedDistanceKm: 2.5,
      estimatedDistance: 2.5,
      price: 40,
    });
  });
});

describe('GET /dispatch/me/state maxEtaExtensionMinutes', () => {
  it('returns the default, and the setting value once changed', async () => {
    db.user.findFirst.mockResolvedValue(riderRow);
    await expect(getRiderState(RIDER)).resolves.toMatchObject({ maxEtaExtensionMinutes: 30 });

    clearSettingsCache();
    settings([{ key: 'dispatch.maxEtaExtensionMinutes', value: 45 }]);
    await expect(getRiderState(RIDER)).resolves.toMatchObject({ maxEtaExtensionMinutes: 45 });
  });

  it('uses the rider zone override', async () => {
    db.user.findFirst.mockResolvedValue(riderRow);
    settings([
      { key: 'dispatch.maxEtaExtensionMinutes', value: 45 },
      { key: 'dispatch.maxEtaExtensionMinutes', value: 20, zoneKey: ZONE },
    ]);
    await expect(getRiderState(RIDER)).resolves.toMatchObject({ maxEtaExtensionMinutes: 20 });
  });
});

describe('payment status for the assigned rider', () => {
  it('derives each state', () => {
    expect(derivePaymentStatus({ paymentReceivable: true, isPaid: true })).toBe('receivable');
    expect(derivePaymentStatus({ isPaidByCustomer: true, paymentMethod: 'cash' })).toBe('cash_declared');
    expect(derivePaymentStatus({ isPaid: true, paymentMethod: 'hubtel' })).toBe('momo_settled');
    expect(derivePaymentStatus({ isPaid: false, paymentMethod: 'hubtel' })).toBe('momo_pending');
    expect(derivePaymentStatus({ paymentMethod: 'cash' })).toBe('unpaid');
  });

  const row = (over: Record<string, unknown> = {}) => ({
    id: BOOKING, userId: CUSTOMER, riderId: RIDER, status: 'garbage_collected',
    user: { id: CUSTOMER, name: 'Ama', email: 'a@example.test', phoneNumber: '+233201111111' },
    rider: { id: RIDER, name: 'Kofi' },
    paymentMethod: 'cash', isPaid: false, isPaidByCustomer: false, ...over,
  });

  it('the rider gets paymentStatus and cashDeclaredAt (only when stored); the customer does not', async () => {
    const at = new Date('2026-11-18T10:00:00Z');
    db.booking.findUnique.mockResolvedValue(row({ isPaidByCustomer: true, isPaidByCustomerAt: at }));
    const declared = await bookingServices.getBookingById(BOOKING, RIDER);
    expect(declared).toMatchObject({ paymentStatus: 'cash_declared', cashDeclaredAt: at });

    db.booking.findUnique.mockResolvedValue(row({ paymentMethod: 'hubtel' }));
    const pending: any = await bookingServices.getBookingById(BOOKING, RIDER);
    expect(pending.paymentStatus).toBe('momo_pending');
    expect(pending).not.toHaveProperty('cashDeclaredAt');

    db.booking.findUnique.mockResolvedValue(row({ isPaidByCustomer: true, isPaidByCustomerAt: at }));
    const asCustomer: any = await bookingServices.getBookingById(BOOKING, CUSTOMER);
    expect(asCustomer).not.toHaveProperty('paymentStatus');
    expect(asCustomer).not.toHaveProperty('cashDeclaredAt');
  });
});
