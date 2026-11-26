// P1-MON-3 / P1-MON-6: online payment settlement and payment confirmation on
// the pesewa ledger. Prisma is an in-memory fake (tests/helpers/fakePrisma.ts).
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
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
import { paymentSettlement } from '../src/app/modules/payments/payment.settlement';
import { confirmJobPayment } from '../src/app/modules/bookings/booking.payment';
import { bookingServices } from '../src/app/modules/bookings/booking.service';
import { settingsServices } from '../src/app/modules/settings/settings.service';
import { acc } from './helpers/fakePrisma';

const db = prisma as any;
const T = () => db.__tables as Record<string, any[]>;
const bal = (id: string) => db.__balance(id) as number;

const RIDER = '64b7f0c2a1b2c3d4e5f60740';
const USER = '64b7f0c2a1b2c3d4e5f60741';
const BOOKING = '64b7f0c2a1b2c3d4e5f60742';

const held = () => bal(acc.customer(USER, ACCOUNT.customerFundsHeld.code));
const receivable = () => bal(acc.customer(USER, ACCOUNT.customerReceivable.code));
const refundPayable = () => bal(acc.customer(USER, ACCOUNT.refundPayable.code));
const withdrawable = () => bal(acc.rider(RIDER, ACCOUNT.withdrawable.code));
const commissionOwed = () => bal(acc.rider(RIDER, ACCOUNT.commissionReceivable.code));
const revenue = () => bal(acc.platform(ACCOUNT.commissionRevenue.code));
const provider = () => bal(acc.platform(ACCOUNT.providerCollection.code));
const journalIds = () => T().ledgerJournal.map(j => j.id);
const booking = () => T().booking.find(b => b.id === BOOKING)!;

const RATES: Record<string, number> = {
  'commission.rateBasisPoints': 2500,
  'tax.vatBasisPoints': 0,
  'tax.nhilBasisPoints': 0,
  'tax.getFundBasisPoints': 0,
  'payment.momoRetryMinutes': 10,
};

const seed = (bookingOver: Record<string, unknown> = {}, txnOver: Record<string, unknown> = {}) => {
  for (const k of Object.keys(T())) T()[k].length = 0;
  T().booking.push({
    id: BOOKING, userId: USER, riderId: RIDER, jobNumber: 'BB-261112-0001', status: 'garbage_collected',
    isPaid: false, isPaidByCustomer: false, paymentReceivable: false, paymentMethod: 'hubtel',
    pricePesewas: 4000, price: 40, eventSeq: 0,
    garbageCollectedAt: new Date(), updatedAt: new Date(), createdAt: new Date(),
    ...bookingOver,
  });
  T().transaction.push({
    id: 't1', reference: 'BK-1700', type: 'RIDE_PAYMENT', status: 'pending',
    amount: 40, amountPesewas: 4000, bookingId: BOOKING, userId: USER, createdAt: new Date(),
    ...txnOver,
  });
};

let errSpy: jest.SpyInstance;
beforeEach(() => {
  jest.spyOn(settingsServices, 'resolveSetting').mockImplementation((async (key: string) => ({
    value: RATES[key], version: 1,
  })) as any);
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  seed();
});
afterEach(() => jest.restoreAllMocks());

describe('settleOnlineBookingPayment', () => {
  it('posts the confirmed MoMo as customer funds held, once, and marks the booking paid', async () => {
    const out = await paymentSettlement.settleOnlineBookingPayment('BK-1700', { checkoutId: 'c1' });
    expect(out).toMatchObject({ settled: true, credited: true, amountPesewas: 4000 });
    expect(journalIds()).toEqual(['pay:t1:received']);
    expect(held()).toBe(4000);
    expect(provider()).toBe(4000);
    expect(booking()).toMatchObject({ isPaid: true, paymentMethod: 'hubtel' });
    expect(T().transaction[0]).toMatchObject({ status: 'success', checkoutId: 'c1' });
  });

  it('gives the rider nothing at payment time', async () => {
    await paymentSettlement.settleOnlineBookingPayment('BK-1700');
    expect(withdrawable()).toBe(0);
    expect(T().ledgerAccount.some(a => a.ownerType === 'rider')).toBe(false);
  });

  it('a repeated callback or status sync is already_processed and posts no second journal', async () => {
    await paymentSettlement.settleOnlineBookingPayment('BK-1700');
    const again = await paymentSettlement.settleOnlineBookingPayment('BK-1700');
    expect(again).toEqual({ settled: false, reason: 'already_processed' });
    expect(T().ledgerJournal).toHaveLength(1);
    expect(held()).toBe(4000);
  });

  it('a success arriving after a failure report still settles once', async () => {
    T().transaction[0].status = 'failed';
    const out = await paymentSettlement.settleOnlineBookingPayment('BK-1700');
    expect(out).toMatchObject({ settled: true, credited: true });
    expect(held()).toBe(4000);
    expect(await paymentSettlement.settleOnlineBookingPayment('BK-1700')).toEqual({
      settled: false, reason: 'already_processed',
    });
    expect(T().ledgerJournal).toHaveLength(1);
  });

  it('never settles the cash row as an online payment', async () => {
    T().transaction[0].reference = `BK-${BOOKING}`;
    const out = await paymentSettlement.settleOnlineBookingPayment(`BK-${BOOKING}`);
    expect(out).toEqual({ settled: false, reason: 'not_a_ride_payment' });
    expect(T().ledgerJournal).toHaveLength(0);
  });

  it('ignores non-ride references and unknown references', async () => {
    T().transaction[0].type = 'TOPUP';
    expect(await paymentSettlement.settleOnlineBookingPayment('BK-1700')).toEqual({
      settled: false, reason: 'not_a_ride_payment',
    });
    expect(await paymentSettlement.settleOnlineBookingPayment('nope')).toEqual({
      settled: false, reason: 'not_found',
    });
  });

  it('a second paid attempt on a paid booking queues a duplicate refund and is not double-paid', async () => {
    booking().isPaid = true;
    booking().paidAt = new Date(0);
    const out = await paymentSettlement.settleOnlineBookingPayment('BK-1700');
    expect(out).toMatchObject({ settled: true, credited: false, reason: 'duplicate_payment' });
    expect(T().refund).toHaveLength(1);
    expect(T().refund[0]).toMatchObject({
      kind: 'duplicate_payment', status: 'pending_approval', amountPesewas: 4000, bookingId: BOOKING,
    });
    expect(booking().paidAt).toEqual(new Date(0)); // not re-stamped
    expect(withdrawable()).toBe(0);
    expect(errSpy).toHaveBeenCalled(); // ALERT DUPLICATE_BOOKING_PAYMENT
  });

  it('a payment for a cancelled booking is refunded automatically (funds held -> refund payable)', async () => {
    booking().status = 'cancelled';
    const out = await paymentSettlement.settleOnlineBookingPayment('BK-1700');
    expect(out).toMatchObject({ settled: true, credited: false, reason: 'cancelled_refunded' });
    expect(booking().isPaid).toBe(false);
    expect(T().refund).toHaveLength(1);
    expect(T().refund[0]).toMatchObject({ kind: 'auto_unassigned', status: 'pending_provider', amountPesewas: 4000 });
    const refundId = T().refund[0].id;
    expect(journalIds()).toEqual(['pay:t1:received', `${refundId}:approved`]);
    expect(held()).toBe(0);
    expect(refundPayable()).toBe(4000);
  });

  it('a payment for a job with a customer receivable reduces the receivable', async () => {
    // Job ended with the MoMo unpaid after the window: receivable of GHS 40.
    booking().status = 'payment_collected';
    await moneyPostings.allocateJob(db, { booking: booking(), method: 'receivable', actor: { type: 'system' } });
    booking().paymentReceivable = true;
    expect(receivable()).toBe(4000);

    const out = await paymentSettlement.settleOnlineBookingPayment('BK-1700');
    expect(out).toMatchObject({ settled: true, credited: true, reason: 'receivable_paid' });
    expect(receivable()).toBe(0);
    expect(held()).toBe(0);
    expect(T().paymentAllocation[0].receivableOutstandingPesewas).toBe(0);
    expect(booking()).toMatchObject({ paymentReceivable: false, isPaid: true });
    expect(T().refund).toHaveLength(0);
  });

  it('an overpayment of a receivable queues the excess as a duplicate refund', async () => {
    booking().status = 'payment_collected';
    await moneyPostings.allocateJob(db, { booking: booking(), method: 'receivable', actor: { type: 'system' } });
    booking().paymentReceivable = true;
    T().transaction[0].amountPesewas = 5000;
    await paymentSettlement.settleOnlineBookingPayment('BK-1700');
    expect(receivable()).toBe(0);
    expect(T().refund[0]).toMatchObject({ kind: 'duplicate_payment', amountPesewas: 1000, status: 'pending_approval' });
  });
});

describe('confirmJobPayment (payment confirmation at pickup)', () => {
  it('online: allocates commission 1000 and rider withdrawable 3000 for a GHS 40 job, once', async () => {
    await paymentSettlement.settleOnlineBookingPayment('BK-1700');
    const row = { ...booking() };
    const updated = await confirmJobPayment(row as any, { type: 'rider', id: RIDER });
    expect(updated.status).toBe('payment_collected');
    expect(held()).toBe(0);
    expect(revenue()).toBe(1000);
    expect(withdrawable()).toBe(3000);
    expect(commissionOwed()).toBe(0);
    expect(journalIds()).toEqual(expect.arrayContaining(['pay:t1:received', `job:${BOOKING}:allocate`]));
    expect(T().paymentAllocation[0]).toMatchObject({
      method: 'momo', commissionPesewas: 1000, riderSharePesewas: 3000, grossPesewas: 4000,
    });

    // A second confirmation (stale snapshot) is refused and posts nothing.
    const before = T().ledgerJournal.length;
    await expect(confirmJobPayment(row as any, { type: 'rider', id: RIDER })).rejects.toMatchObject({ statusCode: 409 });
    expect(T().ledgerJournal).toHaveLength(before);
    expect(withdrawable()).toBe(3000);

    // The allocation itself is idempotent by booking id.
    const again = await moneyPostings.allocateJob(db, { booking: row as any, method: 'momo', transactionId: 't1', actor: { type: 'system' } });
    expect(again.created).toBe(false);
    expect(withdrawable()).toBe(3000);
    expect(revenue()).toBe(1000);
  });

  it('markPaymentCollectedAtPickup (online) allocates through the same path', async () => {
    await paymentSettlement.settleOnlineBookingPayment('BK-1700');
    const out = await bookingServices.markPaymentCollectedAtPickup(BOOKING, RIDER);
    expect(out.status).toBe('payment_collected');
    expect(withdrawable()).toBe(3000);
  });

  it('cash: rider owes commission 1000, settled from the active reservation; no withdrawable credit, nothing to PROVIDER_COLLECTION', async () => {
    T().transaction.length = 0;
    T().transaction.push({
      id: 'c1', reference: `BK-${BOOKING}`, type: 'RIDE_PAYMENT', status: 'pending',
      amount: 40, amountPesewas: 4000, bookingId: BOOKING, createdAt: new Date(),
    });
    Object.assign(booking(), { isPaidByCustomer: true, paymentMethod: 'cash' });
    // Rider wallet GHS 50, commission of 1000 reserved at accept.
    await moneyPostings.postTopUp(db, { riderId: RIDER, transactionId: 'topup1', amountPesewas: 5000 });
    await moneyPostings.reserveCommission(db, { bookingId: BOOKING, riderId: RIDER, requiredPesewas: 1000 });
    const providerBefore = provider();

    const updated = await confirmJobPayment({ ...booking() } as any, { type: 'rider', id: RIDER });
    expect(updated).toMatchObject({ status: 'payment_collected', isPaid: true });

    const allocate = T().ledgerJournal.find(j => j.id === `job:${BOOKING}:allocate`)!;
    expect(allocate.kind).toBe('allocation_cash');
    const entries = T().ledgerEntry.filter(e => e.journalId === allocate.id);
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: acc.rider(RIDER, ACCOUNT.commissionReceivable.code), direction: 'DEBIT', amountPesewas: 1000 }),
      ]),
    );
    expect(journalIds()).toContain(`job:${BOOKING}:settle-reserved`);
    expect(T().commissionReservation[0].status).toBe('settled');
    expect(commissionOwed()).toBe(0); // settled from the reservation
    expect(bal(acc.rider(RIDER, ACCOUNT.operatingReserved.code))).toBe(0);
    expect(bal(acc.rider(RIDER, ACCOUNT.operatingAvailable.code))).toBe(4000);
    expect(withdrawable()).toBe(0);
    expect(revenue()).toBe(1000);
    expect(provider()).toBe(providerBefore); // rider-held cash is not platform cash
    expect(T().paymentAllocation[0]).toMatchObject({ method: 'cash', commissionOutstandingPesewas: 0 });
    expect(T().transaction[0]).toMatchObject({ status: 'success', commissionPesewas: 1000, riderSharePesewas: 3000 });
  });

  it('cash without a reservation leaves the commission as a rider receivable', async () => {
    T().transaction.length = 0;
    T().transaction.push({
      id: 'c1', reference: `BK-${BOOKING}`, type: 'RIDE_PAYMENT', status: 'pending',
      amount: 40, amountPesewas: 4000, bookingId: BOOKING, createdAt: new Date(),
    });
    Object.assign(booking(), { isPaidByCustomer: true, paymentMethod: 'cash' });
    await confirmJobPayment({ ...booking() } as any, { type: 'rider', id: RIDER });
    expect(commissionOwed()).toBe(1000);
    expect(withdrawable()).toBe(0);
    expect(T().paymentAllocation[0].commissionOutstandingPesewas).toBe(1000);
  });

  it('MoMo unpaid before the 10-minute window is refused with 409', async () => {
    booking().garbageCollectedAt = new Date(Date.now() - 5 * 60_000);
    await expect(confirmJobPayment({ ...booking() } as any, { type: 'rider', id: RIDER })).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/not confirmed yet/),
    });
    expect(booking().status).toBe('garbage_collected');
    expect(T().ledgerJournal).toHaveLength(0);
  });

  it('a job with neither online payment nor declared cash (non-MoMo) is refused with 409', async () => {
    Object.assign(booking(), { paymentMethod: 'cash', isPaidByCustomer: false });
    await expect(bookingServices.markPaymentCollectedAtPickup(BOOKING, RIDER)).rejects.toMatchObject({ statusCode: 409 });
    expect(booking().status).toBe('garbage_collected');
  });

  it('MoMo unpaid after the window opens a customer receivable and still pays the rider', async () => {
    booking().garbageCollectedAt = new Date(Date.now() - 11 * 60_000);
    const updated = await confirmJobPayment({ ...booking() } as any, { type: 'system' });
    expect(updated).toMatchObject({ status: 'payment_collected', paymentReceivable: true, isPaid: false });
    expect(receivable()).toBe(4000);
    expect(withdrawable()).toBe(3000);
    expect(revenue()).toBe(1000);
    expect(T().paymentAllocation[0]).toMatchObject({ method: 'receivable', receivableOutstandingPesewas: 4000 });
  });
});
