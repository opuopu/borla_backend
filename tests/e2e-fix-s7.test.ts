// E2E-FIX-S7 (round 4): fewer database round trips on the ledger and job
// event paths (E2E-54), disposal trip start with several jobs and the clear
// time-limit error (E2E-60), the same notices whichever path settles a MoMo
// payment (E2E-58), revised-quote notices (E2E-61) and the top-up notice
// (E2E-63). Prisma is the in-memory fake.
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
jest.mock('@app/shared/prisma', () => {
  const { createFakePrisma } = require('./helpers/fakePrisma');
  return { __esModule: true, default: createFakePrisma() };
});
jest.mock('../src/app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn(async () => []) },
}));
jest.mock('../src/app/utils/socket', () => ({
  emitToUser: jest.fn(),
  emitToRooms: jest.fn(),
  REALTIME_MONITOR_ADMINS_ROOM: 'x',
}));

import axios from 'axios';
import prisma from '@app/shared/prisma';
import config from '../src/app/config';
import handlePrismaKnownError from '../src/app/error/PrismaKnownError';
import { jobNotice, noticeRecipients } from '../src/app/modules/bookings/booking.notices';
import { confirmJobPayment } from '../src/app/modules/bookings/booking.payment';
import { disposalServices } from '../src/app/modules/disposal/disposal.service';
import { recordNumberedJobEvents } from '../src/app/modules/jobEvents/jobEvent.service';
import { ACCOUNT } from '../src/app/modules/ledger/ledger.constants';
import {
  LedgerInsufficientFunds,
  platformAccount,
  postJournal,
  riderAccount,
} from '../src/app/modules/ledger/ledger.service';
import { notificationService } from '../src/app/modules/notifications/notification.service';
import { topUpNotice } from '../src/app/modules/payments/payment.notify';
import { paymentServices } from '../src/app/modules/payments/payment.service';
import { clearSettingsCache, getSetting, settingsServices } from '../src/app/modules/settings/settings.service';
import { flushAfterResponse } from '../src/app/utils/afterResponse';
import { emitToUser } from '../src/app/utils/socket';
import { acc } from './helpers/fakePrisma';

const db = prisma as any;
const T = () => db.__tables as Record<string, any[]>;
const bal = (id: string) => db.__balance(id) as number;
const get = axios.get as jest.Mock;
const notify = notificationService.createNotificationForUsers as jest.Mock;
const emit = emitToUser as jest.Mock;
const cfg = config as Record<string, unknown>;

const RIDER = '64b7f0c2a1b2c3d4e5f60d00';
const USER = '64b7f0c2a1b2c3d4e5f60d01';
const BOOKING = '64b7f0c2a1b2c3d4e5f60d02';
const STATION = '64b7f0c2a1b2c3d4e5f60d03';
const RATES: Record<string, number> = {
  'commission.rateBasisPoints': 2500,
  'tax.vatBasisPoints': 0,
  'tax.nhilBasisPoints': 0,
  'tax.getFundBasisPoints': 0,
  'payment.momoRetryMinutes': 10,
};
const savedCfg = { id: cfg.HUBTEL_API_ID, key: cfg.HUBTEL_API_KEY, pos: cfg.HUBTEL_POS_ID };

beforeEach(() => {
  for (const k of Object.keys(T())) T()[k].length = 0;
  clearSettingsCache();
  get.mockReset();
  notify.mockClear();
  emit.mockClear();
  Object.assign(cfg, { HUBTEL_API_ID: 'id', HUBTEL_API_KEY: 'key', HUBTEL_POS_ID: '1010' });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  await flushAfterResponse();
  Object.assign(cfg, { HUBTEL_API_ID: savedCfg.id, HUBTEL_API_KEY: savedCfg.key, HUBTEL_POS_ID: savedCfg.pos });
  jest.restoreAllMocks();
});

const journal = (id: string, legs: Parameters<typeof postJournal>[1]['legs']) =>
  db.$transaction((tx: any) => postJournal(tx, { id, kind: 'TEST' as never, legs, actor: { type: 'system' } }));

describe('E2E-54 ledger posting: one write per leg', () => {
  const operating = riderAccount(ACCOUNT.operatingAvailable, RIDER);
  const reserved = riderAccount(ACCOUNT.operatingReserved, RIDER);
  const collection = platformAccount(ACCOUNT.providerCollection);
  const opId = acc.rider(RIDER, ACCOUNT.operatingAvailable.code);
  const resId = acc.rider(RIDER, ACCOUNT.operatingReserved.code);

  it('creates the accounts with the amount and stores the balance after each entry', async () => {
    const upsert = jest.spyOn(db.ledgerAccount, 'upsert');
    const update = jest.spyOn(db.ledgerAccount, 'update');
    const read = jest.spyOn(db.ledgerAccount, 'findUniqueOrThrow');
    await journal('j1', [
      { account: collection, side: 'DEBIT', amountPesewas: 2_000 },
      { account: operating, side: 'CREDIT', amountPesewas: 2_000 },
    ]);
    expect(bal(opId)).toBe(2_000);
    expect(T().ledgerAccount.find(a => a.id === opId)).toMatchObject({
      entryCount: 1,
      code: ACCOUNT.operatingAvailable.code,
    });
    // One write per leg, and no separate update or read back.
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();

    await journal('j2', [
      { account: collection, side: 'DEBIT', amountPesewas: 500 },
      { account: operating, side: 'CREDIT', amountPesewas: 500 },
    ]);
    expect(bal(opId)).toBe(2_500);
    expect(T().ledgerAccount.find(a => a.id === opId).entryCount).toBe(2);
    const entries = T().ledgerEntry.filter(e => e.accountId === opId);
    expect(entries.map(e => e.balanceAfterPesewas)).toEqual([2_000, 2_500]);
    expect(entries.map(e => e.amountPesewas)).toEqual([2_000, 500]);
  });

  it('a guarded debit still needs the balance, and reports the balance after it', async () => {
    await journal('j1', [
      { account: collection, side: 'DEBIT', amountPesewas: 2_000 },
      { account: operating, side: 'CREDIT', amountPesewas: 2_000 },
    ]);
    await journal('j3', [
      { account: operating, side: 'DEBIT', amountPesewas: 1_200 },
      { account: reserved, side: 'CREDIT', amountPesewas: 1_200 },
    ]);
    expect(bal(opId)).toBe(800);
    expect(bal(resId)).toBe(1_200);
    expect(
      T().ledgerEntry.find(e => e.journalId === 'j3' && e.accountId === opId).balanceAfterPesewas,
    ).toBe(800);

    await expect(
      journal('j4', [
        { account: operating, side: 'DEBIT', amountPesewas: 801 },
        { account: reserved, side: 'CREDIT', amountPesewas: 801 },
      ]),
    ).rejects.toBeInstanceOf(LedgerInsufficientFunds);
    expect(bal(opId)).toBe(800);
    expect(bal(resId)).toBe(1_200);
    expect(T().ledgerJournal.map(j => j.id)).toEqual(['j1', 'j3']);
  });

  it('a guarded debit on an account that does not exist is refused and leaves nothing', async () => {
    await expect(
      journal('j5', [
        { account: operating, side: 'DEBIT', amountPesewas: 1 },
        { account: reserved, side: 'CREDIT', amountPesewas: 1 },
      ]),
    ).rejects.toBeInstanceOf(LedgerInsufficientFunds);
    expect(T().ledgerAccount).toHaveLength(0);
    expect(T().ledgerJournal).toHaveLength(0);
  });

  it('posting the same journal id again changes nothing', async () => {
    const legs = [
      { account: collection, side: 'DEBIT' as const, amountPesewas: 700 },
      { account: operating, side: 'CREDIT' as const, amountPesewas: 700 },
    ];
    expect(await journal('j6', legs)).toMatchObject({ created: true });
    expect(await journal('j6', legs)).toMatchObject({ created: false });
    expect(bal(opId)).toBe(700);
    expect(T().ledgerEntry).toHaveLength(2);
  });
});

describe('E2E-54 numbered job events', () => {
  it('numbers the events from the counter the caller raised, in one insert', async () => {
    T().booking.push({ id: BOOKING, jobNumber: 'BB-1', eventSeq: 7 }); // raised by 2: was 5
    const update = jest.spyOn(db.booking, 'update');
    await recordNumberedJobEvents(db, [{ id: BOOKING, eventSeq: 7, jobNumber: 'BB-1' }], [
      { bookingId: BOOKING, type: 'a' as never, actor: { type: 'system' } },
      { bookingId: BOOKING, type: 'b' as never, actor: { type: 'system' } },
    ]);
    expect(T().jobEvent.map(e => [e.type, e.seq, e.jobNumber])).toEqual([
      ['a', 6, 'BB-1'],
      ['b', 7, 'BB-1'],
    ]);
    expect(update).not.toHaveBeenCalled();
  });

  it('a booking whose counter was never started takes the single-event path', async () => {
    T().booking.push({ id: BOOKING, jobNumber: 'BB-1', eventSeq: 0 });
    await recordNumberedJobEvents(db, [{ id: BOOKING, eventSeq: null, jobNumber: 'BB-1' }], [
      { bookingId: BOOKING, type: 'a' as never, actor: { type: 'system' } },
      { bookingId: BOOKING, type: 'b' as never, actor: { type: 'system' } },
    ]);
    expect(T().jobEvent.map(e => e.seq)).toEqual([1, 2]);
  });
});

describe('E2E-54 cash confirmation', () => {
  it('allocates once and writes its two events with the numbers of the status write', async () => {
    jest.spyOn(settingsServices, 'resolveSetting').mockImplementation((async (key: string) => ({
      value: RATES[key],
      version: 1,
    })) as any);
    T().booking.push({
      id: BOOKING, userId: USER, riderId: RIDER, jobNumber: 'BB-261202-0001', status: 'garbage_collected',
      isPaid: false, isPaidByCustomer: true, paymentReceivable: false, paymentMethod: 'cash',
      pricePesewas: 4000, price: 40, eventSeq: 9,
      garbageCollectedAt: new Date(), updatedAt: new Date(), createdAt: new Date(),
    });
    T().transaction.push({
      id: 'c1', reference: `BK-${BOOKING}`, type: 'RIDE_PAYMENT', status: 'pending',
      amount: 40, amountPesewas: 4000, bookingId: BOOKING, userId: USER, createdAt: new Date(),
    });
    const seqWrites = jest.spyOn(db.booking, 'update');
    const before = { ...T().booking[0] };
    const updated = await confirmJobPayment(before, { type: 'rider', id: RIDER });
    expect(updated.status).toBe('payment_collected');
    expect(T().booking[0].eventSeq).toBe(11);
    expect(T().jobEvent.map(e => e.seq)).toEqual([10, 11]);
    expect(T().jobEvent[0]).toMatchObject({ fromStatus: 'garbage_collected', toStatus: 'payment_collected' });
    expect(seqWrites).not.toHaveBeenCalled();
    // Cash: the rider owes the commission; nothing is platform cash.
    expect(bal(acc.platform(ACCOUNT.commissionRevenue.code))).toBe(1_000);
    expect(bal(acc.rider(RIDER, ACCOUNT.commissionReceivable.code))).toBe(1_000);
    expect(T().paymentAllocation).toHaveLength(1);
    // A second confirmation from the stale row is refused and posts nothing more.
    await expect(confirmJobPayment(before, { type: 'rider', id: RIDER })).rejects.toBeTruthy();
    expect(T().jobEvent).toHaveLength(2);
    expect(bal(acc.platform(ACCOUNT.commissionRevenue.code))).toBe(1_000);
  });
});

describe('E2E-60 disposal trip start', () => {
  const bid = (n: number) => `64b7f0c2a1b2c3d4e5f60e0${n}`;
  const seedTrip = (jobs: number) => {
    T().user.push({ id: RIDER, role: 'rider', isDeleted: false, vehicleType: 'tricycle' });
    T().station.push({
      id: STATION, isDeleted: false, zoneId: 'z1', name: 'Zoompak', geofenceRadiusM: 150,
      location: { type: 'Point', coordinates: [-0.1, 5.6] },
    });
    for (let i = 1; i <= jobs; i++) {
      T().booking.push({
        id: bid(i), userId: USER, riderId: RIDER, status: 'payment_collected',
        jobNumber: `BB-261201-000${i}`, bagCount: 1, eventSeq: 10 + i,
      });
    }
  };
  const input = (jobs: number) => ({
    bookingIds: Array.from({ length: jobs }, (_, i) => bid(i + 1)),
    stationId: STATION,
  });

  it('starts a trip with four jobs in a fixed number of writes', async () => {
    seedTrip(4);
    const updateMany = jest.spyOn(db.booking, 'updateMany');
    const update = jest.spyOn(db.booking, 'update');
    const createEvents = jest.spyOn(db.jobEvent, 'createMany');
    const trip = await disposalServices.startTrip(RIDER, input(4));
    expect(trip).toMatchObject({ status: 'transfer_bound', bagCount: 4 });
    // One guarded write for all jobs, no per-job counter write, one insert of events.
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(createEvents).toHaveBeenCalledTimes(1);
    for (let i = 1; i <= 4; i++) {
      const job = T().booking.find(b => b.id === bid(i));
      expect(job).toMatchObject({ status: 'heading_to_station', disposalTripId: trip.id, eventSeq: 12 + i });
      const events = T().jobEvent.filter(e => e.bookingId === bid(i));
      expect(events.map(e => e.seq)).toEqual([11 + i, 12 + i]);
      expect(events[0]).toMatchObject({
        fromStatus: 'payment_collected',
        toStatus: 'heading_to_station',
        jobNumber: `BB-261201-000${i}`,
      });
    }
    expect(emit).toHaveBeenCalledTimes(4);
  });

  it('a job that changed meanwhile stops the whole start and leaves nothing', async () => {
    seedTrip(3);
    const realFindMany = db.booking.findMany;
    // The pre-check read sees three free jobs; one moves before the write.
    jest.spyOn(db.booking, 'findMany').mockImplementationOnce(async (args: any) => {
      const rows = await realFindMany(args);
      T().booking.find(b => b.id === bid(2)).status = 'completed';
      return rows;
    });
    const err: any = await disposalServices.startTrip(RIDER, input(3)).catch(e => e);
    expect(err.statusCode).toBe(409);
    expect(T().disposalTrip).toHaveLength(0);
    expect(T().jobEvent).toHaveLength(0);
    expect(T().booking.find(b => b.id === bid(1)).status).toBe('payment_collected');
  });

  it('a transaction that ran out of time is reported clearly, not as a data error', () => {
    const out = handlePrismaKnownError({ code: 'P2028' });
    expect(out.statusCode).toBe(503);
    expect(out.message).toBe('This step took too long and may not have been saved. Refresh, then try again if needed.');
    expect(handlePrismaKnownError({ code: 'P9999' }).message).toMatch(/Database operation failed/);
  });
});

describe('E2E-54 settings cache', () => {
  it('a cold cache is filled by one query for every key', async () => {
    T().systemSetting.push({
      key: 'payment.momoRetryMinutes', zoneKey: 'global', version: 2, value: 12,
      effectiveFrom: new Date(Date.now() - 60_000),
    });
    const read = jest.spyOn(db.systemSetting, 'findMany');
    const [retry, bps, again] = await Promise.all([
      getSetting('payment.momoRetryMinutes'),
      getSetting('commission.rateBasisPoints'),
      getSetting('payment.momoRetryMinutes'),
    ]);
    await getSetting('dispatch.vehicleCapacityBags');
    expect(read).toHaveBeenCalledTimes(1);
    expect(typeof retry).toBe('number');
    expect(again).toBe(retry);
    expect(typeof bps).toBe('number');
    // A publish clears the cache: the next read goes to the database again.
    clearSettingsCache();
    await getSetting('payment.momoRetryMinutes');
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('E2E-58 MoMo settled by the status check (no callback)', () => {
  beforeEach(() => {
    jest.spyOn(settingsServices, 'resolveSetting').mockImplementation((async (key: string) => ({
      value: RATES[key],
      version: 1,
    })) as any);
    T().booking.push({
      id: BOOKING, userId: USER, riderId: RIDER, jobNumber: 'BB-261201-0053', status: 'garbage_collected',
      isPaid: false, isPaidByCustomer: false, paymentReceivable: false, paymentMethod: 'hubtel',
      pricePesewas: 4000, price: 40, eventSeq: 3,
      garbageCollectedAt: new Date(), updatedAt: new Date(), createdAt: new Date(),
    });
    T().transaction.push({
      id: 't1', reference: 'BK1700', clientReference: 'BK1700', type: 'RIDE_PAYMENT', status: 'pending',
      amount: 40, amountPesewas: 4000, bookingId: BOOKING, userId: USER, riderId: RIDER, createdAt: new Date(),
    });
    get.mockResolvedValue({
      data: { data: { status: 'Paid', transactionId: 'h1', amount: 40, charges: 0, amountAfterCharges: 40 } },
    });
  });

  it('tells both parties once, with their own wording and the rider event', async () => {
    // The app's verify call (or the reconcile cron): not a callback.
    expect(await paymentServices.syncTransactionStatus('BK1700')).toMatchObject({ success: true, status: 'Paid' });
    await flushAfterResponse();
    expect(T().booking[0]).toMatchObject({ isPaid: true, status: 'garbage_collected' });
    expect(notify).toHaveBeenCalledTimes(2);
    const byUser = new Map(notify.mock.calls.map(c => [c[0][0], c[1]]));
    expect(byUser.get(USER)).toMatchObject({
      type: 'booking_payment_callback_success',
      title: 'Payment Successful',
      message: 'We received your payment for job BB-261201-0053. Thank you.',
    });
    expect(byUser.get(RIDER)).toMatchObject({
      type: 'booking_payment_callback_success',
      title: 'Customer Payment Received',
      message: "The customer's payment for job BB-261201-0053 is confirmed.",
    });
    expect(byUser.get(RIDER).data).toMatchObject({ bookingId: BOOKING, transactionId: 't1', status: 'success' });
    const events = emit.mock.calls.filter(c => c[1] === 'payment:callback');
    expect(events.map(c => c[0]).sort()).toEqual([RIDER, USER].sort());
    expect(events[0][2]).toMatchObject({
      bookingId: BOOKING,
      jobNumber: 'BB-261201-0053',
      transactionId: 't1',
      clientReference: 'BK1700',
      status: 'success',
    });

    // A later check of the same payment (cron, callback or verify) is silent.
    notify.mockClear();
    emit.mockClear();
    expect(await paymentServices.syncTransactionStatus('BK1700', { fromCallback: true })).toMatchObject({
      success: false,
    });
    expect(await paymentServices.syncTransactionStatus('BK1700')).toMatchObject({ success: false });
    await flushAfterResponse();
    expect(notify).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(bal(acc.customer(USER, ACCOUNT.customerFundsHeld.code))).toBe(4_000);
  });

  it('a settled payment that did not pay for the job (cash was declared first) is not announced as received', async () => {
    T().booking[0].isPaidByCustomer = true;
    const out = await paymentServices.syncTransactionStatus('BK1700');
    expect(out.settlement).toMatchObject({ settled: true, credited: false, reason: 'duplicate_payment' });
    await flushAfterResponse();
    expect(notify).not.toHaveBeenCalled();
    expect(emit.mock.calls.filter(c => c[1] === 'payment:callback')).toHaveLength(0);
    expect(T().refund).toHaveLength(1);
  });

  it('says nothing while Hubtel has not confirmed the payment', async () => {
    get.mockResolvedValue({ data: { data: { status: 'Unpaid' } } });
    expect(await paymentServices.syncTransactionStatus('BK1700')).toMatchObject({
      success: false,
      status: 'Unpaid',
    });
    await flushAfterResponse();
    expect(notify).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(T().booking[0].isPaid).toBe(false);
  });
});

describe('E2E-63 top-up credited', () => {
  it('tells the rider once, with the part that paid commission owed', async () => {
    // The rider owes GHS 4.00 commission on an earlier cash job.
    T().paymentAllocation.push({
      id: 'old', bookingId: 'old', riderId: RIDER, customerId: USER, method: 'cash', status: 'allocated',
      commissionOutstandingPesewas: 400, disputed: false, allocatedAt: new Date(),
    });
    T().ledgerAccount.push({
      id: acc.rider(RIDER, ACCOUNT.commissionReceivable.code), ownerType: 'rider', ownerId: RIDER,
      code: ACCOUNT.commissionReceivable.code, balancePesewas: 400, entryCount: 1,
    });
    T().transaction.push({
      id: 't2', reference: 'BKTOP1', clientReference: 'BKTOP1', type: 'TOPUP', status: 'pending',
      amount: 20, amountPesewas: 2000, userId: RIDER, createdAt: new Date(),
    });
    get.mockResolvedValue({
      data: { data: { status: 'Paid', transactionId: 'h2', amount: 20, charges: 0, amountAfterCharges: 20 } },
    });
    expect(await paymentServices.syncTransactionStatus('BKTOP1')).toMatchObject({ success: true });
    await flushAfterResponse();
    expect(bal(acc.rider(RIDER, ACCOUNT.operatingAvailable.code))).toBe(1_600);
    expect(bal(acc.rider(RIDER, ACCOUNT.commissionReceivable.code))).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toEqual([RIDER]);
    expect(notify.mock.calls[0][1]).toMatchObject({
      type: 'wallet_topup_success',
      message:
        'We received your top-up of GHS 20.00. GHS 4.00 paid commission you owed and GHS 16.00 was added to your operating wallet.',
      data: {
        amountPesewas: 2000,
        commissionSettledPesewas: 400,
        walletAddedPesewas: 1600,
        clientReference: 'BKTOP1',
      },
    });
    expect(emit.mock.calls.filter(c => c[1] === 'wallet:topup:settled')).toHaveLength(1);

    notify.mockClear();
    expect(await paymentServices.syncTransactionStatus('BKTOP1')).toMatchObject({ success: false });
    await flushAfterResponse();
    expect(notify).not.toHaveBeenCalled();
    expect(bal(acc.rider(RIDER, ACCOUNT.operatingAvailable.code))).toBe(1_600);
  });

  it('wording without a debt, and the split never exceeds the top-up', () => {
    expect(topUpNotice({ amountPesewas: 2000, commissionSettledPesewas: 0 }).message).toBe(
      'We received your top-up of GHS 20.00. It was added to your operating wallet.',
    );
    expect(topUpNotice({ amountPesewas: 2000, commissionSettledPesewas: 5000 })).toMatchObject({
      commissionSettledPesewas: 2000,
      walletAddedPesewas: 0,
    });
  });
});

describe('E2E-61 revised quote notices', () => {
  it('each event tells only the party who did not act', () => {
    expect(noticeRecipients(USER, RIDER, 'quote_proposed')).toEqual([{ userId: USER, role: 'customer' }]);
    expect(noticeRecipients(USER, RIDER, 'quote_withdrawn')).toEqual([{ userId: USER, role: 'customer' }]);
    expect(noticeRecipients(USER, RIDER, 'quote_accepted')).toEqual([{ userId: RIDER, role: 'rider' }]);
    expect(noticeRecipients(USER, RIDER, 'quote_rejected')).toEqual([{ userId: RIDER, role: 'rider' }]);
  });

  it('wording names the job, the bags and the price', () => {
    expect(
      jobNotice('quote_proposed', 'customer', { jobNumber: 'BB-261201-0061', bagCount: 2, amountPesewas: 9600 }),
    ).toEqual({
      title: 'Revised Price',
      message:
        'Your rider counted 2 bags for job BB-261201-0061. The new price is GHS 96.00. Open the booking to accept or decline.',
    });
    expect(jobNotice('quote_accepted', 'rider', { jobNumber: 'BB-261201-0061', amountPesewas: 9600 }).message).toBe(
      'The customer accepted the revised price of GHS 96.00 for job BB-261201-0061. You can collect the bags.',
    );
    expect(jobNotice('quote_rejected', 'rider', { jobNumber: 'BB-261201-0061' }).message).toBe(
      'The customer declined the revised price for job BB-261201-0061. The original price stays.',
    );
  });
});
