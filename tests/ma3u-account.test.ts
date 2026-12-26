// MA-3u: self-delete guard (customer and PROVISIONAL rider rule), rider
// vehicle type and limits on my-profile and the state view, and the staff
// reply notification on a support case.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    user: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      findUnique: jest.fn(),
    },
    savedPlace: { deleteMany: jest.fn() },
    device: { deleteMany: jest.fn() },
    deviceHistory: { deleteMany: jest.fn() },
    verification: { deleteMany: jest.fn() },
    transaction: { findFirst: jest.fn() },
    legacyBalanceReview: { findFirst: jest.fn() },
    booking: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn() },
    refund: { findFirst: jest.fn() },
    wallet: { findMany: jest.fn(), findFirst: jest.fn() },
    ledgerAccount: { findMany: jest.fn() },
    paymentAllocation: { groupBy: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    systemSetting: { findMany: jest.fn() },
    sanitationChecklist: { count: jest.fn() },
    supportCase: { findMany: jest.fn() },
    notification: {
      create: jest.fn(async ({ data }: any) => ({ id: 'n1', isRead: false, ...data })),
    },
  };
  return { __esModule: true, default: db };
});

import prisma from '@app/shared/prisma';
import { userService } from '@app/modules/users/user.service';
import { selfDeletionBlockers } from '@app/modules/users/user.deletion';
import { getRiderState, getRiderVehicleLimits } from '@app/modules/dispatch/dispatch.service';
import {
  notifyRequesterOfReply,
  resetReplyNotifyThrottle,
} from '@app/modules/supportCases/supportCase.response';
import { clearSettingsCache } from '@app/modules/settings/settings.service';

const db = prisma as any;
const UID = '64b7f0c2a1b2c3d4e5f60801';

const ledgerRows = (rows: Record<string, number>) =>
  db.ledgerAccount.findMany.mockResolvedValue(
    Object.entries(rows).map(([code, balancePesewas]) => ({ code, balancePesewas, currency: 'GHS' })),
  );

beforeEach(() => {
  jest.resetAllMocks();
  clearSettingsCache();
  resetReplyNotifyThrottle();
  db.systemSetting.findMany.mockResolvedValue([]);
  db.booking.findMany.mockResolvedValue([]);
  db.booking.findFirst.mockResolvedValue(null);
  db.refund.findFirst.mockResolvedValue(null);
  db.wallet.findMany.mockResolvedValue([]);
  db.wallet.findFirst.mockResolvedValue(null);
  db.transaction.findFirst.mockResolvedValue(null);
  db.legacyBalanceReview.findFirst.mockResolvedValue(null);
  db.user.updateMany.mockResolvedValue({ count: 1 });
  db.ledgerAccount.findMany.mockResolvedValue([]);
  db.paymentAllocation.groupBy.mockResolvedValue([]);
  db.paymentAllocation.findMany.mockResolvedValue([]);
  db.sanitationChecklist.count.mockResolvedValue(0);
  db.notification.create.mockImplementation(async ({ data }: any) => ({ id: 'n1', isRead: false, ...data }));
});

describe('delete-my-account guard', () => {
  it('allows a customer with nothing open, soft-deletes and returns no user row', async () => {
    db.user.findFirst.mockResolvedValue({ id: UID, role: 'user' });
    await expect(userService.deleteMyAccount(UID)).resolves.toEqual({ id: UID, isDeleted: true });
    expect(db.user.updateMany).toHaveBeenCalledTimes(1);
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { id: UID, isDeleted: false },
      data: { isDeleted: true },
    });
  });

  it('refuses a customer with an open booking, a pending refund or a receivable (409 + reasons)', async () => {
    db.user.findFirst.mockResolvedValue({ id: UID, role: 'user' });
    db.booking.findFirst.mockResolvedValue({ id: 'b1' });
    db.refund.findFirst.mockResolvedValue({ id: 'r1' });
    ledgerRows({ CUSTOMER_RECEIVABLE: 1500, CUSTOMER_FUNDS_HELD: 0 });
    await expect(userService.deleteMyAccount(UID)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ACCOUNT_HAS_OPEN_ITEMS',
      reasons: ['OPEN_BOOKING', 'REFUND_PENDING', 'CUSTOMER_RECEIVABLE'],
    });
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.booking.findFirst.mock.calls[0][0].where).toMatchObject({
      userId: UID,
      status: { notIn: ['completed', 'cancelled'] },
    });
    expect(db.refund.findFirst.mock.calls[0][0].where.status.in).not.toContain('succeeded');
  });

  it('undoes the delete when something opens between the check and the flag (race)', async () => {
    db.user.findFirst.mockResolvedValue({ id: UID, role: 'rider' });
    db.booking.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'b-new' });
    await expect(userService.deleteMyAccount(UID)).rejects.toMatchObject({
      statusCode: 409,
      reasons: ['ACTIVE_JOB'],
    });
    expect(db.user.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: UID, isDeleted: true },
      data: { isDeleted: false },
    });
  });

  it('blocks on a refund payable, a pending payment and an unmigrated legacy wallet', async () => {
    ledgerRows({ REFUND_PAYABLE: 4000 });
    db.transaction.findFirst.mockResolvedValue({ id: 't1' });
    db.wallet.findFirst.mockResolvedValue({ balance: 120.0 });
    await expect(selfDeletionBlockers(UID, 'user')).resolves.toEqual([
      'REFUND_PAYABLE',
      'PAYMENT_PENDING',
      'LEGACY_BALANCE',
    ]);
    expect(db.transaction.findFirst.mock.calls[0][0].where).toEqual({
      userId: UID,
      type: 'RIDE_PAYMENT',
      status: 'pending',
    });
  });

  it('ignores a legacy wallet once its opening balance is posted, or when it is zero', async () => {
    db.wallet.findFirst.mockResolvedValue({ balance: 120.0 });
    db.legacyBalanceReview.findFirst.mockResolvedValue({ id: 'legacy:w1' });
    await expect(selfDeletionBlockers(UID, 'rider')).resolves.toEqual([]);
    db.legacyBalanceReview.findFirst.mockResolvedValue(null);
    db.wallet.findFirst.mockResolvedValue({ balance: 0.001 });
    await expect(selfDeletionBlockers(UID, 'rider')).resolves.toEqual([]);
  });

  it('blocks a rider with a pending withdrawal', async () => {
    db.transaction.findFirst.mockResolvedValue({ id: 'w1' });
    await expect(selfDeletionBlockers(UID, 'rider')).resolves.toEqual(['WITHDRAWAL_PENDING']);
  });

  it('refuses a customer with funds still held', async () => {
    ledgerRows({ CUSTOMER_FUNDS_HELD: 4000 });
    await expect(selfDeletionBlockers(UID, 'institute')).resolves.toEqual(['CUSTOMER_FUNDS_HELD']);
  });

  it('allows a rider only with no active job and every balance at zero', async () => {
    ledgerRows({
      OPERATING_AVAILABLE: 0,
      OPERATING_RESERVED: 0,
      WITHDRAWABLE_EARNINGS: 0,
      EARNINGS_HELD: 0,
      PAYOUT_IN_TRANSIT: 0,
      COMMISSION_RECEIVABLE: 0,
    });
    await expect(selfDeletionBlockers(UID, 'rider')).resolves.toEqual([]);
    expect(db.ledgerAccount.findMany.mock.calls[0][0].where).toEqual({ ownerType: 'rider', ownerId: UID });
  });

  it('lists every rider blocker (active job, each non-zero balance, negative too)', async () => {
    db.user.findFirst.mockResolvedValue({ id: UID, role: 'rider' });
    db.booking.findFirst.mockResolvedValue({ id: 'b1' });
    ledgerRows({
      OPERATING_AVAILABLE: 2000,
      OPERATING_RESERVED: 500,
      WITHDRAWABLE_EARNINGS: 1,
      EARNINGS_HELD: 300,
      PAYOUT_IN_TRANSIT: 700,
      COMMISSION_RECEIVABLE: -10,
    });
    await expect(userService.deleteMyAccount(UID)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ACCOUNT_HAS_OPEN_ITEMS',
      reasons: [
        'ACTIVE_JOB',
        'OPERATING_AVAILABLE',
        'OPERATING_RESERVED',
        'WITHDRAWABLE_EARNINGS',
        'EARNINGS_HELD',
        'PAYOUT_IN_TRANSIT',
        'COMMISSION_OWED',
      ],
    });
    expect(db.booking.findFirst.mock.calls[0][0].where.riderId).toBe(UID);
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it('a rider owing only commission is refused', async () => {
    ledgerRows({ COMMISSION_RECEIVABLE: 1250 });
    await expect(selfDeletionBlockers(UID, 'rider')).resolves.toEqual(['COMMISSION_OWED']);
  });
});

describe('rider vehicle type and limits', () => {
  const riderRow = {
    id: UID,
    name: 'Kofi',
    status: 'active',
    isDeleted: false,
    riderVerified: true,
    zoneId: null,
    zone: null,
    onlineStatus: 'online',
    riderAvailability: 'available',
    role: 'rider',
    vehicleType: 'Tricycle',
    referralProfile: null,
  };

  it('my-profile carries the same vehicleType and limits as the state view', async () => {
    db.user.findUniqueOrThrow.mockResolvedValue(riderRow);
    db.user.findFirst.mockResolvedValue(riderRow);
    const profile: any = await userService.getById(UID);
    const state: any = await getRiderState(UID);
    expect(profile.vehicleType).toBe('tricycle');
    expect(state.vehicleType).toBe('tricycle');
    expect(Object.keys(profile.limits).sort()).toEqual(['bags', 'volumeLitres', 'weightKg']);
    for (const v of Object.values(profile.limits)) expect(Number.isFinite(v)).toBe(true);
    expect(profile.limits).toEqual(state.limits);
  });

  it('an unset type gets the default limits; a customer profile has no limits', async () => {
    const unset = await getRiderVehicleLimits(null);
    expect(unset.vehicleType).toBeNull();
    expect(unset.limits).toEqual(expect.objectContaining({ bags: expect.any(Number) }));
    db.user.findUniqueOrThrow.mockResolvedValue({ ...riderRow, role: 'user', vehicleType: null });
    const profile: any = await userService.getById(UID);
    expect(profile.limits).toBeUndefined();
  });
});

describe('staff reply notifies the support case requester', () => {
  const openCase = { id: 'case1', caseNumber: 'SC-0001', requesterId: UID };

  it('creates support_case_update with {caseId, caseNumber}, at most once per minute per case', async () => {
    db.supportCase.findMany.mockResolvedValue([openCase]);
    const t0 = 1_000_000;
    await expect(notifyRequesterOfReply('chat1', t0)).resolves.toBe(1);
    expect(db.notification.create).toHaveBeenCalledTimes(1);
    const data = db.notification.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ userId: UID, type: 'support_case_update' });
    expect(data.data).toEqual({ caseId: 'case1', caseNumber: 'SC-0001' });
    expect(db.supportCase.findMany.mock.calls[0][0].where.chatId).toBe('chat1');

    await expect(notifyRequesterOfReply('chat1', t0 + 30_000)).resolves.toBe(0);
    await expect(notifyRequesterOfReply('chat1', t0 + 60_000)).resolves.toBe(1);
    expect(db.notification.create).toHaveBeenCalledTimes(2);
  });

  it('does nothing without an open case and never throws', async () => {
    db.supportCase.findMany.mockResolvedValue([]);
    await expect(notifyRequesterOfReply('chat2')).resolves.toBe(0);
    db.supportCase.findMany.mockRejectedValue(new Error('db down'));
    await expect(notifyRequesterOfReply('chat2')).resolves.toBe(0);
    expect(db.notification.create).not.toHaveBeenCalled();
  });
});
