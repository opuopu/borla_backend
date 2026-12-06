// P1-DSP-1: derived rider state and the eligibility pipeline (zone, state,
// wallet gate, capacity, ranking), the accept guard and its in-transaction
// re-check, and the legacy status endpoint routed through guarded steps.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    zone: { findMany: jest.fn() },
    user: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    booking: { findMany: jest.fn(), findUnique: jest.fn() },
    wallet: { findMany: jest.fn() },
    ledgerAccount: { findMany: jest.fn() },
    paymentAllocation: { findMany: jest.fn() },
    systemSetting: { findMany: jest.fn() },
  };
  return { __esModule: true, default: db };
});

import prisma from '@app/shared/prisma';
import {
  assertRiderCanTakeJob,
  evaluateRidersForJob,
  getRiderState,
  recheckRiderInTransaction,
} from '@app/modules/dispatch/dispatch.service';
import { bookingServices } from '@app/modules/bookings/booking.service';
import { clearSettingsCache } from '@app/modules/settings/settings.service';

const db = prisma as any;
const ZONE = '64b7f0c2a1b2c3d4e5f60900';
const BOOKING = '64b7f0c2a1b2c3d4e5f60742';
const CUSTOMER = '64b7f0c2a1b2c3d4e5f60741';

// Square zone around Accra (lng -0.3..-0.1, lat 5.5..5.7).
const boundary = {
  type: 'Polygon',
  coordinates: [[[-0.3, 5.5], [-0.1, 5.5], [-0.1, 5.7], [-0.3, 5.7], [-0.3, 5.5]]],
};
const zone = { id: ZONE, name: 'Accra', isDeleted: false, boundary };
const point = (lng: number, lat: number) => ({ type: 'Point', coordinates: [lng, lat] });

const rider = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `Rider ${id.slice(-2)}`,
  status: 'active',
  isDeleted: false,
  riderVerified: true,
  zoneId: ZONE,
  onlineStatus: 'online',
  riderAvailability: 'available',
  location: point(-0.2, 5.6),
  zone,
  ...over,
});
const id = (n: number) => `64b7f0c2a1b2c3d4e5f607${String(n).padStart(2, '0')}`;
const job = { id: BOOKING, pickupLocation: point(-0.19, 5.61), bagCount: 2 };

const settings = (rows: Array<{ key: string; value: unknown }>) =>
  db.systemSetting.findMany.mockResolvedValue(
    rows.map((r, i) => ({ ...r, zoneKey: 'global', version: i + 1, effectiveFrom: new Date(0) })),
  );

beforeEach(() => {
  jest.resetAllMocks();
  clearSettingsCache();
  settings([]);
  db.zone.findMany.mockResolvedValue([{ id: ZONE, boundary }]);
  db.booking.findMany.mockResolvedValue([]);
  db.wallet.findMany.mockResolvedValue([]);
  db.ledgerAccount.findMany.mockResolvedValue([]);
  db.paymentAllocation.findMany.mockResolvedValue([]);
});

describe('evaluateRidersForJob', () => {
  it('lists riders whose zone covers the pickup with every failing check, eligible and nearest first', async () => {
    const outside = { ...zone, boundary: { ...boundary, coordinates: [[[1, 1], [2, 1], [2, 2], [1, 2], [1, 1]]] } };
    const listed = [
      rider(id(1), { location: point(-0.25, 5.65) }), // eligible, farther
      rider(id(2), { location: point(-0.19, 5.611) }), // eligible, nearest
      rider(id(3), { riderAvailability: 'paused' }),
      rider(id(4), { riderAvailability: 'offline', onlineStatus: 'offline' }),
      rider(id(5), { riderVerified: false }),
      rider(id(6)), // busy: accepted job
      rider(id(7)), // transfer-bound
      rider(id(8), { zone: outside, zoneId: 'other-zone' }), // other zone: filtered by the zoneId prefilter
      rider(id(9), { riderAvailability: null, onlineStatus: 'offline' }), // legacy toggle off
    ];
    db.user.findMany.mockImplementation(async ({ where }: any) =>
      listed.filter(r => where.zoneId.in.includes(r.zoneId)),
    );
    db.booking.findMany.mockResolvedValue([
      { id: 'b6', riderId: id(6), status: 'accepted', bagCount: 1, binQuantity: 1, jobNumber: null },
      { id: 'b7', riderId: id(7), status: 'heading_to_station', bagCount: 1, binQuantity: 1, jobNumber: null },
    ]);

    const result = await evaluateRidersForJob(job);
    const byId = Object.fromEntries(result.riders.map(r => [r.riderId, r]));

    expect(result.riders.map(r => r.riderId).slice(0, 2)).toEqual([id(2), id(1)]);
    expect(byId[id(8)]).toBeUndefined();
    expect(byId[id(3)]).toMatchObject({ eligible: false, state: 'paused', reasons: ['PAUSED'] });
    expect(byId[id(4)]).toMatchObject({ state: 'offline', reasons: ['OFFLINE'] });
    expect(byId[id(5)]).toMatchObject({ state: 'restricted', reasons: ['NOT_VERIFIED'] });
    expect(byId[id(6)]).toMatchObject({ state: 'assigned', reasons: ['ASSIGNED'] });
    expect(byId[id(7)]).toMatchObject({ state: 'transfer_bound', reasons: ['TRANSFER_BOUND'] });
    expect(byId[id(9)]).toMatchObject({ state: 'offline' });
    expect(result).toMatchObject({ jobBags: 2, capacityBags: 10, walletGateEnabled: false });
  });

  it('a rider with collected bags on board stays available but is excluded when the job does not fit', async () => {
    db.user.findMany.mockResolvedValue([rider(id(1))]);
    db.booking.findMany.mockResolvedValue([
      { id: 'b1', riderId: id(1), status: 'payment_collected', bagCount: 9, binQuantity: 9, jobNumber: null },
    ]);
    const [r] = (await evaluateRidersForJob(job)).riders;
    expect(r).toMatchObject({ state: 'available', loadBags: 9, eligible: false, reasons: ['OVER_CAPACITY'], effectiveBags: 10, bindingLimit: 'policy' });

    clearSettingsCache();
    settings([
      { key: 'dispatch.vehicleCapacityBags', value: 11 },
      { key: 'dispatch.vehicle.default.maxWeightKg', value: 1000 },
      { key: 'dispatch.vehicle.default.maxVolumeLitres', value: 10000 },
    ]);
    const [again] = (await evaluateRidersForJob(job)).riders;
    expect(again.eligible).toBe(true);
  });

  it('CD-74: a per-rider rating lowers the effective bag limit, names the binding limit; vehicle full excludes', async () => {
    db.user.findMany.mockResolvedValue([
      rider(id(1), { vehicleCargoVolumeL: 300 }),
      rider(id(2), { vehicleRatedPayloadKg: 26 }),
      rider(id(3), { vehicleMaxBags: 1 }),
      rider(id(4), { vehicleFullAt: new Date() }),
    ]);
    db.booking.findMany.mockResolvedValue([
      { id: 'b1', riderId: id(1), status: 'payment_collected', bagCount: 2, binQuantity: 2, jobNumber: null },
      { id: 'b2', riderId: id(2), status: 'payment_collected', bagCount: 1, binQuantity: 1, jobNumber: null },
    ]);
    const byId = Object.fromEntries((await evaluateRidersForJob(job)).riders.map(r => [r.riderId, r]));
    expect(byId[id(1)]).toMatchObject({ effectiveBags: 3, bindingLimit: 'volume', eligible: false, reasons: ['OVER_VOLUME'] });
    expect(byId[id(2)]).toMatchObject({ effectiveBags: 2, bindingLimit: 'payload', eligible: false, reasons: ['OVER_WEIGHT'] });
    expect(byId[id(3)]).toMatchObject({ effectiveBags: 1, bindingLimit: 'physical', reasons: ['OVER_CAPACITY'] });
    expect(byId[id(4)].reasons).toContain('VEHICLE_FULL');
  });

  it('applies the ledger wallet gate only when it is on: LOW_WALLET, DEBT_LIMIT, CASH_EXPOSURE', async () => {
    db.user.findMany.mockResolvedValue([rider(id(1)), rider(id(2)), rider(id(3)), rider(id(4))]);
    db.ledgerAccount.findMany.mockResolvedValue([
      { ownerId: id(1), balancePesewas: 1999 }, // below the GHS 20 minimum
      { ownerId: id(2), balancePesewas: 2000 },
      { ownerId: id(3), balancePesewas: 50_000 }, // plenty, but owes too much
      { ownerId: id(4), balancePesewas: 50_000 },
    ]);
    // E2E-40: debt is summed per row; the disputed part of a job is left out.
    db.paymentAllocation.findMany.mockResolvedValue([
      { riderId: id(3), disputed: false, commissionOutstandingPesewas: 10_001 },
      { riderId: id(4), disputed: false, commissionOutstandingPesewas: 10_000 }, // at the threshold: allowed
      { riderId: id(4), disputed: true, commissionOutstandingPesewas: 3_600, disputedCommissionPesewas: 3_600 },
    ]);
    expect((await evaluateRidersForJob(job)).riders.every(r => r.eligible)).toBe(true);
    expect(db.ledgerAccount.findMany).not.toHaveBeenCalled();

    clearSettingsCache();
    settings([{ key: 'dispatch.walletGateEnabled', value: true }]);
    const result = await evaluateRidersForJob(job);
    const byId = Object.fromEntries(result.riders.map(r => [r.riderId, r]));
    expect(byId[id(1)]).toMatchObject({ state: 'restricted', reasons: ['LOW_WALLET'], walletPesewas: 1999 });
    expect(byId[id(2)]).toMatchObject({ eligible: true, walletPesewas: 2000 });
    expect(byId[id(3)]).toMatchObject({ state: 'restricted', reasons: ['DEBT_LIMIT'] });
    expect(byId[id(4)]).toMatchObject({ eligible: true });

    // Cash job of GHS 40: commission 25% = 1000, so available - 1000 must stay >= 2000.
    const cashJob = { ...job, paymentMethod: 'cash', pricePesewas: 4000 };
    const cash = await evaluateRidersForJob(cashJob);
    const cashById = Object.fromEntries(cash.riders.map(r => [r.riderId, r]));
    expect(cashById[id(2)].reasons).toContain('CASH_EXPOSURE');
    expect(cashById[id(2)].eligible).toBe(false);
    expect(cashById[id(4)].eligible).toBe(true);
  });
});

describe('accept guard', () => {
  it('rejects a paused rider with 409 and an unverified one with 403', async () => {
    db.user.findUnique.mockResolvedValueOnce(rider(id(1), { riderAvailability: 'paused' }));
    await expect(assertRiderCanTakeJob(id(1), job)).rejects.toMatchObject({ statusCode: 409 });

    db.user.findUnique.mockResolvedValueOnce(rider(id(1), { riderVerified: false }));
    await expect(assertRiderCanTakeJob(id(1), job)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('rejects a pickup outside the rider zone', async () => {
    db.user.findUnique.mockResolvedValueOnce(rider(id(1)));
    await expect(
      assertRiderCanTakeJob(id(1), { ...job, pickupLocation: point(1.5, 1.5) }),
    ).rejects.toThrow(/OUT_OF_ZONE/);
  });

  it('in the transaction: touches the rider and refuses a second busy job or an overload', async () => {
    const tx: any = { user: { update: jest.fn() }, booking: { findMany: jest.fn() } };
    tx.booking.findMany.mockResolvedValueOnce([{ status: 'accepted', bagCount: 1, binQuantity: 1 }]);
    await expect(recheckRiderInTransaction(tx, id(1), job, 10)).rejects.toThrow(/ASSIGNED/);
    expect(tx.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: id(1) }, data: { riderStateChangedAt: expect.any(Date) } }),
    );

    tx.booking.findMany.mockResolvedValueOnce([{ status: 'payment_collected', bagCount: 9, binQuantity: 9 }]);
    await expect(recheckRiderInTransaction(tx, id(1), job, 10)).rejects.toThrow(/OVER_CAPACITY/);

    tx.booking.findMany.mockResolvedValueOnce([{ status: 'payment_collected', bagCount: 8, binQuantity: 8 }]);
    await expect(recheckRiderInTransaction(tx, id(1), job, 10)).resolves.toBeUndefined();
  });
});

describe('rider state view', () => {
  it('reports collecting while at the door, with the job listed', async () => {
    db.user.findFirst.mockResolvedValue(rider(id(1)));
    db.booking.findMany.mockResolvedValue([
      { id: 'b1', riderId: id(1), status: 'garbage_ready', bagCount: 3, binQuantity: 3, jobNumber: 'BB-261112-0001' },
    ]);
    await expect(getRiderState(id(1))).resolves.toMatchObject({
      state: 'collecting',
      canReceiveJobs: false,
      reasons: ['COLLECTING'],
      loadBags: 3,
      activeJobs: [{ bookingId: 'b1', jobNumber: 'BB-261112-0001', status: 'garbage_ready', bags: 3 }],
    });
  });
});

describe('legacy PATCH /bookings/:id/status', () => {
  it('cancel goes through the customer cancel rules (paid booking refused)', async () => {
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING,
      userId: CUSTOMER,
      riderId: null,
      status: 'pending',
      isPaid: true,
      isPaidByCustomer: true,
    });
    await expect(
      bookingServices.updateBookingStatus(BOOKING, CUSTOMER, { status: 'cancelled' } as any, 'user'),
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('refuses a status that has its own endpoint', async () => {
    await expect(
      bookingServices.updateBookingStatus(BOOKING, CUSTOMER, { status: 'garbage_ready' } as any, 'user'),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

// P2-RSK-2: a restricted or frozen account is excluded from dispatch, cannot
// accept (also inside the accept transaction) and cannot create bookings.
describe('risk restriction enforcement (P2-RSK-2)', () => {
  it('excludes a restricted or frozen rider from offers with RISK_RESTRICTED', async () => {
    db.user.findMany.mockResolvedValue([
      rider(id(1), { riskStatus: 'restricted' }),
      rider(id(2), { riskStatus: 'frozen' }),
      rider(id(3), { riskStatus: 'none' }),
      rider(id(4), { riskStatus: null }),
    ]);
    const byId = Object.fromEntries((await evaluateRidersForJob(job)).riders.map(r => [r.riderId, r]));
    expect(byId[id(1)]).toMatchObject({ eligible: false, state: 'restricted', reasons: ['RISK_RESTRICTED'] });
    expect(byId[id(2)]).toMatchObject({ eligible: false, reasons: ['RISK_RESTRICTED'] });
    expect(byId[id(3)]).toMatchObject({ eligible: true });
    expect(byId[id(4)]).toMatchObject({ eligible: true });
  });

  it('accept answers 409 RISK_RESTRICTED, also from the in-transaction recheck', async () => {
    db.user.findUnique.mockResolvedValueOnce(rider(id(1), { riskStatus: 'restricted' }));
    await expect(assertRiderCanTakeJob(id(1), job)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/RISK_RESTRICTED/),
    });
    // Restricted after matching, before the accept transaction.
    const tx: any = { user: { update: jest.fn().mockResolvedValue({ id: id(1), riskStatus: 'frozen' }) }, booking: { findMany: jest.fn() } };
    await expect(recheckRiderInTransaction(tx, id(1), job, 10)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/RISK_RESTRICTED/),
    });
    expect(tx.booking.findMany).not.toHaveBeenCalled();
  });

  it('a restricted rider cannot go online but can go offline', async () => {
    const { setRiderAvailability } = await import('@app/modules/dispatch/dispatch.service');
    db.user.findUnique.mockResolvedValue({ riskStatus: 'restricted' });
    await expect(setRiderAvailability(id(1), 'available')).rejects.toMatchObject({
      statusCode: 403,
      code: 'RISK_RESTRICTED',
    });
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it('a restricted customer cannot create a booking (403 RISK_RESTRICTED)', async () => {
    db.user.findUnique.mockResolvedValue({ role: 'user', isDeleted: false, riskStatus: 'restricted' });
    await expect(bookingServices.createBooking(CUSTOMER, {} as any)).rejects.toMatchObject({
      statusCode: 403,
      code: 'RISK_RESTRICTED',
    });
  });
});
