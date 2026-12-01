// E2E-FIX-S5: notice wording per recipient (E2E-48), retry wait (E2E-49),
// duplicate phone on staff create (E2E-52).
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(),
  },
}));

import prisma from '@app/shared/prisma';
import { jobNotice, noticeRecipients } from '@app/modules/bookings/booking.notices';
import { transactionWithRetry, txRetryDelayMs } from '@app/modules/jobEvents/jobEvent.service';
import { userService } from '@app/modules/users/user.service';

const db = prisma as unknown as {
  user: { findFirst: jest.Mock; create: jest.Mock; update: jest.Mock };
  $transaction: jest.Mock;
};

beforeEach(() => jest.resetAllMocks());

describe('job notices (E2E-48)', () => {
  it('gives the customer and the rider different wording for every event', () => {
    for (const event of ['accepted', 'garbage_ready', 'garbage_collected', 'payment_success'] as const) {
      const customer = jobNotice(event, 'customer', { riderName: 'Kofi', jobNumber: 'BB-1' });
      const rider = jobNotice(event, 'rider', { riderName: 'Kofi', jobNumber: 'BB-1' });
      expect(customer.message).not.toBe(rider.message);
      expect(`${customer.title} ${customer.message} ${rider.title} ${rider.message}`).not.toMatch(/callback/i);
    }
  });

  it('never tells the rider "your booking" or the customer to confirm collection', () => {
    expect(jobNotice('accepted', 'customer', { riderName: 'Kofi' }).message).toBe('Kofi accepted your booking.');
    expect(jobNotice('accepted', 'rider', { jobNumber: 'BB-1' }).message).not.toMatch(/your booking/);
    expect(jobNotice('garbage_ready', 'rider').message).toMatch(/Confirm collection/);
    expect(jobNotice('garbage_ready', 'customer').message).not.toMatch(/Confirm collection/);
    expect(jobNotice('garbage_collected', 'customer').message).toMatch(/You can now pay/);
    expect(jobNotice('garbage_collected', 'rider').message).not.toMatch(/your garbage/);
  });

  it('lists each present party once with its role', () => {
    expect(noticeRecipients('c1', 'r1')).toEqual([
      { userId: 'c1', role: 'customer' },
      { userId: 'r1', role: 'rider' },
    ]);
    expect(noticeRecipients('c1', null)).toEqual([{ userId: 'c1', role: 'customer' }]);
  });
});

describe('transaction retry wait (E2E-49)', () => {
  const conflict = () => Object.assign(new Error('write conflict'), { code: 'P2034' });

  it('waits longer before each retry', () => {
    expect(txRetryDelayMs(1, 0)).toBe(60);
    expect(txRetryDelayMs(2, 0)).toBe(120);
    expect(txRetryDelayMs(4, 1)).toBe(720);
  });

  it('an accept that meets conflicts while another writer is open still succeeds once', async () => {
    db.$transaction
      .mockRejectedValueOnce(conflict())
      .mockRejectedValueOnce(conflict())
      .mockRejectedValueOnce(conflict())
      .mockImplementationOnce(fn => fn(prisma));
    const fn = jest.fn(async () => 'accepted');
    const started = Date.now();
    await expect(transactionWithRetry(fn)).resolves.toBe('accepted');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(db.$transaction).toHaveBeenCalledTimes(4);
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
  });
});

describe('staff create with a used phone (E2E-52)', () => {
  const payload = () => ({ name: 'New', phoneNumber: '0240000201', password: 'Str0ng!Pass9', role: 'user' }) as never;

  it('answers 409 with a clear message, not 502', async () => {
    db.user.findFirst.mockResolvedValue({
      id: 'u1',
      phoneNumber: '+233240000201',
      isDeleted: false,
      status: 'active',
      verification: { status: true },
    });
    await expect(userService.create(payload())).rejects.toMatchObject({
      statusCode: 409,
      message: 'A user with this phone number already exists',
    });
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it('maps a unique-index refusal on create to 409', async () => {
    db.user.findFirst.mockResolvedValue(null);
    db.user.create.mockRejectedValue(Object.assign(new Error('Unique constraint'), { code: 'P2002' }));
    await expect(userService.create(payload())).rejects.toMatchObject({ statusCode: 409 });
  });
});
