// STORE-2b: deleting an account clears personal data, keeps money records, and
// staff delete goes through the same open-items guard.
jest.mock('@app/shared/prisma', () => {
  const db: any = {};
  for (const name of [
    'user', 'savedPlace', 'device', 'deviceHistory', 'verification',
    'booking', 'transaction', 'wallet', 'ledgerAccount', 'ledgerEntry',
    'ledgerJournal', 'messages', 'supportCase', 'documents', 'refund',
    'legacyBalanceReview', 'systemSetting',
  ]) {
    db[name] = {};
    for (const op of [
      'create', 'update', 'updateMany', 'delete', 'deleteMany',
      'findFirst', 'findUnique', 'findMany',
    ]) db[name][op] = jest.fn();
  }
  return { __esModule: true, default: db };
});

import prisma from '@app/shared/prisma';
import { userService } from '@app/modules/users/user.service';
import { clearSettingsCache } from '@app/modules/settings/settings.service';

const db = prisma as any;
const UID = '64b7f0c2a1b2c3d4e5f60801';
const DAY = 24 * 60 * 60 * 1000;

const KEPT = [
  'booking', 'transaction', 'wallet', 'ledgerAccount', 'ledgerEntry',
  'ledgerJournal', 'messages', 'supportCase', 'documents', 'refund',
];
const expectMoneyRecordsUntouched = () => {
  for (const model of KEPT) {
    for (const op of ['create', 'update', 'updateMany', 'delete', 'deleteMany']) {
      expect(db[model][op]).not.toHaveBeenCalled();
    }
  }
};

const account = (over: Record<string, unknown> = {}) => ({
  id: UID,
  role: 'rider',
  isDeleted: false,
  profilePicture: null,
  profilePictureS3: null,
  kycRetentionUntil: null,
  ...over,
});

beforeEach(() => {
  jest.resetAllMocks();
  clearSettingsCache();
  db.systemSetting.findMany.mockResolvedValue([]);
  db.ledgerAccount.findMany.mockResolvedValue([]);
  db.user.updateMany.mockResolvedValue({ count: 1 });
  db.user.findFirst.mockResolvedValue(account());
  db.user.findUnique.mockResolvedValue(account());
});

const erasedData = () => db.user.update.mock.calls[0][0].data;

describe('account erasure', () => {
  it.each([
    ['self', () => userService.deleteMyAccount(UID)],
    ['staff', () => userService.deleteUser(UID)],
  ])('%s delete clears personal data and keeps money records', async (_name, run) => {
    await expect(run()).resolves.toEqual({ id: UID, isDeleted: true });
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { id: UID, isDeleted: false },
      data: { isDeleted: true },
    });
    expect(erasedData()).toMatchObject({
      name: 'Deleted user',
      email: null,
      phoneNumber: null,
      password: null,
      refreshFamilies: [],
      profilePicture: null,
      profilePictureS3: null,
      location: null,
      payoutVerifiedMsisdn: null,
      payoutVerifiedName: null,
    });
    expect(erasedData()).not.toHaveProperty('ghanaCardId');
    expect(erasedData()).not.toHaveProperty('ghanaCardIdS3');
    const days = (erasedData().kycRetentionUntil.getTime() - Date.now()) / DAY;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThanOrEqual(90);
    for (const model of ['savedPlace', 'device', 'deviceHistory', 'verification']) {
      expect(db[model].deleteMany).toHaveBeenCalledWith({ where: { userId: UID } });
    }
    expectMoneyRecordsUntouched();
  });

  it('sets no KYC retention date for a customer', async () => {
    db.user.findFirst.mockResolvedValue(account({ role: 'user' }));
    db.user.findUnique.mockResolvedValue(account({ role: 'user' }));
    await userService.deleteMyAccount(UID);
    expect(erasedData().kycRetentionUntil).toBeNull();
  });

  it.each([false, true])(
    'staff delete is refused with open items and erases nothing (already deleted: %s)',
    async isDeleted => {
      db.user.findUnique.mockResolvedValue(account({ isDeleted }));
      db.ledgerAccount.findMany.mockResolvedValue([
        { code: 'COMMISSION_RECEIVABLE', balancePesewas: 500, currency: 'GHS' },
      ]);
      db.booking.findFirst.mockResolvedValue({ id: 'b1' });
      await expect(userService.deleteUser(UID)).rejects.toMatchObject({
        statusCode: 409,
        code: 'ACCOUNT_HAS_OPEN_ITEMS',
        reasons: ['ACTIVE_JOB', 'COMMISSION_OWED'],
      });
      expect(db.user.update).not.toHaveBeenCalled();
      expect(db.user.updateMany).not.toHaveBeenCalled();
      expect(db.savedPlace.deleteMany).not.toHaveBeenCalled();
      expectMoneyRecordsUntouched();
    },
  );
});
