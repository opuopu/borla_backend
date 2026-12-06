// E2E-FIX-S3: no credential material in responses (E2E-41), a partial dispute
// suspends only the disputed commission (E2E-40), the ledger owner filter
// (E2E-43) and the masked referral email (E2E-44).
jest.mock('../src/app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn() },
}));
jest.mock('../src/app/utils/socket', () => ({ emitToUser: jest.fn() }));
jest.mock('@app/shared/prisma', () => {
  const { createFakePrisma } = require('./helpers/fakePrisma');
  return { __esModule: true, default: createFakePrisma() };
});

import prisma from '@app/shared/prisma';
import { ACCOUNT } from '../src/app/modules/ledger/ledger.constants';
import { moneyPostings } from '../src/app/modules/ledger/ledger.postings';
import {
  ledgerServices,
  platformAccount,
  postJournal,
  riderAccount,
} from '../src/app/modules/ledger/ledger.service';
import { stripUserSecrets } from '../src/app/utils/safeUser';
import { maskEmail } from '../src/app/utils/safeLog';
import { acc } from './helpers/fakePrisma';

const db = prisma as any;
const T = () => db.__tables as Record<string, any[]>;
const bal = (id: string) => db.__balance(id) as number;

const RIDER = '64b7f0c2a1b2c3d4e5f60740';
const USER = '64b7f0c2a1b2c3d4e5f60741';
const BOOKING = '64b7f0c2a1b2c3d4e5f60742';
const STAFF = { type: 'staff' as const };

const allocation = () => T().paymentAllocation.find(a => a.id === BOOKING)!;
const operating = () => bal(acc.rider(RIDER, ACCOUNT.operatingAvailable.code));

const seedCashDebt = async (outstanding = 3600) => {
  for (const k of Object.keys(T())) T()[k].length = 0;
  // The commission the rider owes for the cash job, as the ledger holds it.
  await postJournal(db, {
    id: `seed:${BOOKING}`,
    kind: 'JOB_ALLOCATION' as never,
    legs: [
      { account: riderAccount(ACCOUNT.commissionReceivable, RIDER), side: 'DEBIT', amountPesewas: outstanding },
      { account: platformAccount(ACCOUNT.commissionRevenue), side: 'CREDIT', amountPesewas: outstanding },
    ],
    bookingId: BOOKING,
    riderId: RIDER,
    actor: { type: 'system' },
  });
  T().paymentAllocation.push({
    id: BOOKING, bookingId: BOOKING, riderId: RIDER, customerId: USER, method: 'cash',
    grossPesewas: 14400, taxPesewas: 0, netPesewas: 14400, commissionPesewas: 3600,
    riderSharePesewas: 10800, commissionBps: 2500, taxBps: 0, currency: 'GHS',
    status: 'allocated', commissionOutstandingPesewas: outstanding, receivableOutstandingPesewas: 0,
    disputed: false, heldPesewas: 0, allocatedAt: new Date(),
  });
};

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('E2E-41 stripUserSecrets', () => {
  it('removes the password hash, token families, 2FA secrets and the OTP at any depth', () => {
    const when = new Date();
    const out = stripUserSecrets({
      user: {
        id: 'u1', name: 'Ama', password: '$2b$10$hash', refreshFamilies: [{ fam: 'f', jti: 'j' }],
        createdAt: when,
        verification: { otp: 123456, status: true },
        twoFactor: { enabled: true, secretEnc: 'x', pendingSecretEnc: 'y' },
      },
      rows: [{ rider: { id: 'r1', password: 'h' } }],
      otpToken: null,
    }) as any;
    expect(out.user).toEqual({
      id: 'u1', name: 'Ama', createdAt: when,
      verification: { status: true },
      twoFactor: { enabled: true },
    });
    expect(out.rows[0].rider).toEqual({ id: 'r1' });
    expect(JSON.stringify(out)).not.toMatch(/\$2b\$|secretEnc|refreshFamilies|123456/);
  });

  it('returns the same object when there is nothing to remove', () => {
    const body = { id: 'u1', verification: { status: true }, items: [1, 2] };
    expect(stripUserSecrets(body)).toBe(body);
  });
});

describe('E2E-40 partial dispute on a cash job', () => {
  it('suspends only the disputed 2000 of 3600; the other 1600 stays owed', async () => {
    await seedCashDebt();
    await moneyPostings.holdDisputedAmount(db, BOOKING, 'flag', STAFF, 2000);
    expect(allocation()).toMatchObject({ disputed: true, disputedCommissionPesewas: 2000, heldPesewas: 0 });
    expect(await moneyPostings.undisputedDebtPesewas(RIDER)).toBe(1600);
    const [money] = await moneyPostings.loadRiderMoney([RIDER]);
    expect(money.debtPesewas).toBe(1600);
  });

  it('recovers the undisputed part only, and the rest after the flag is cleared', async () => {
    await seedCashDebt();
    await moneyPostings.holdDisputedAmount(db, BOOKING, 'flag', STAFF, 2000);
    await moneyPostings.postTopUp(db, { riderId: RIDER, transactionId: 'topup1', amountPesewas: 5000 });
    // The top-up recovers what is owed at once (CD-54): the undisputed 1600.
    expect(allocation().commissionOutstandingPesewas).toBe(2000);
    expect(operating()).toBe(3400);
    // Nothing more while the dispute is open.
    expect((await moneyPostings.recoverRiderDebt(db, RIDER)).recoveredPesewas).toBe(0);
    expect(await moneyPostings.undisputedDebtPesewas(RIDER)).toBe(0);

    await moneyPostings.releaseDisputedAmount(db, BOOKING, 'cleared', STAFF);
    expect(allocation()).toMatchObject({ disputed: false, disputedCommissionPesewas: null, commissionOutstandingPesewas: 0 });
    expect(operating()).toBe(1400);
  });

  it('a flag without a figure still suspends the whole outstanding commission', async () => {
    await seedCashDebt();
    await moneyPostings.holdDisputedAmount(db, BOOKING, 'flag', STAFF, null);
    expect(allocation().disputedCommissionPesewas ?? null).toBeNull();
    expect(await moneyPostings.undisputedDebtPesewas(RIDER)).toBe(0);
  });

  it('caps the disputed part at what is outstanding, and reads old rows as wholly disputed', () => {
    const of = moneyPostings.undisputedOutstandingOf;
    expect(of({ disputed: false, commissionOutstandingPesewas: 3600 })).toBe(3600);
    expect(of({ disputed: true, commissionOutstandingPesewas: 3600 })).toBe(0);
    expect(of({ disputed: true, commissionOutstandingPesewas: 3600, disputedCommissionPesewas: 2000 })).toBe(1600);
    expect(of({ disputed: true, commissionOutstandingPesewas: 1500, disputedCommissionPesewas: 2000 })).toBe(0);
  });
});

describe('E2E-43 ledger owner filter', () => {
  it('refuses ownerId without ownerType instead of listing the whole ledger', async () => {
    await expect(
      ledgerServices.listEntries({ ownerId: RIDER, page: 1, limit: 10 }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('E2E-44 masked email', () => {
  it('keeps the first letter and the domain only', () => {
    expect(maskEmail('kofi.mensah@example.com')).toBe('k***@example.com');
  });
});
