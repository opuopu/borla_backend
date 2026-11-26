// P1-TAX-1 (CD-115): tax added on top of the service price. Split maths with
// rounding, the ledger postings of a MoMo and a cash job, and the cash
// exposure rule (commission + tax). Prisma is the in-memory fake.
jest.mock('@app/shared/prisma', () => {
  const { createFakePrisma } = require('./helpers/fakePrisma');
  return { __esModule: true, default: createFakePrisma() };
});

import prisma from '@app/shared/prisma';
import { splitJobOnTop, splitJobPrice, taxOnTop } from '@app/utils/money';
import { ACCOUNT } from '@app/modules/ledger/ledger.constants';
import { moneyPostings, riderMoneyBlock } from '@app/modules/ledger/ledger.postings';
import { settingsServices } from '@app/modules/settings/settings.service';
import { cashOwedForDispatch, commissionBpsForJob } from '@app/modules/dispatch/dispatch.service';
import { reverseJournal } from '@app/modules/ledger/ledger.service';
import { acc } from './helpers/fakePrisma';

const db = prisma as any;
const T = () => db.__tables as Record<string, any[]>;
const bal = (id: string) => db.__balance(id) as number;

const RIDER = '64b7f0c2a1b2c3d4e5f60940';
const USER = '64b7f0c2a1b2c3d4e5f60941';
const BOOKING = '64b7f0c2a1b2c3d4e5f60942';
const QUOTE = '64b7f0c2a1b2c3d4e5f60943';
const CD115 = { vatBps: 1500, nhilBps: 250, getFundBps: 250 };

const revenue = () => bal(acc.platform(ACCOUNT.commissionRevenue.code));
const taxPayable = () => bal(acc.platform(ACCOUNT.taxPayable.code));
const withdrawable = () => bal(acc.rider(RIDER, ACCOUNT.withdrawable.code));
const commissionOwed = () => bal(acc.rider(RIDER, ACCOUNT.commissionReceivable.code));
const held = () => bal(acc.customer(USER, ACCOUNT.customerFundsHeld.code));
const operating = () => bal(acc.rider(RIDER, ACCOUNT.operatingAvailable.code));

const seed = (subtotal = 4000) => {
  for (const k of Object.keys(T())) T()[k].length = 0;
  const t = taxOnTop(subtotal, CD115);
  T().jobQuote.push({
    id: QUOTE, bookingId: BOOKING, kind: 'initial', status: 'accepted', bagCount: 1,
    unitPricePesewas: subtotal, totalPesewas: t.totalPesewas, commissionBps: 2500, commissionVersion: 1,
    taxBps: 2000, ...t,
  });
  return { id: BOOKING, userId: USER, riderId: RIDER, pricePesewas: t.totalPesewas, quoteId: QUOTE };
};

beforeEach(() => {
  jest.spyOn(settingsServices, 'resolveSetting').mockImplementation((async () => ({
    value: 2500, version: 1,
  })) as any);
});
afterEach(() => jest.restoreAllMocks());

describe('tax on top: maths (integer pesewas, half-up per line)', () => {
  it('GHS 40: subtotal 40.00, VAT 6.00, NHIL 1.00, GETFund 1.00, total 48.00; Borla 10.00, rider 30.00', () => {
    expect(splitJobOnTop(4000, 2500, CD115)).toMatchObject({
      subtotalPesewas: 4000, vatPesewas: 600, nhilPesewas: 100, getFundPesewas: 100,
      taxPesewas: 800, totalPesewas: 4800, grossPesewas: 4800, netPesewas: 4000,
      commissionPesewas: 1000, riderSharePesewas: 3000, taxBps: 2000, taxBasis: 'on_top',
    });
  });

  it('rounds each line half-up on its own, and total = subtotal + the lines', () => {
    // 4010: VAT 601.5 -> 602, NHIL 100.25 -> 100, GETFund 100.25 -> 100.
    expect(taxOnTop(4010, CD115)).toMatchObject({ vatPesewas: 602, nhilPesewas: 100, getFundPesewas: 100, taxPesewas: 802, totalPesewas: 4812 });
    // 4020: NHIL / GETFund 100.5 -> 101 each.
    expect(taxOnTop(4020, CD115)).toMatchObject({ vatPesewas: 603, nhilPesewas: 101, getFundPesewas: 101, totalPesewas: 4825 });
    // 4003: VAT 600.45 -> 600 (below the half).
    expect(taxOnTop(4003, CD115).vatPesewas).toBe(600);
    for (const subtotal of [1, 2, 3, 4001, 4002, 12345, 99999]) {
      const s = splitJobOnTop(subtotal, 2500, CD115);
      expect(s.vatPesewas + s.nhilPesewas + s.getFundPesewas).toBe(s.taxPesewas);
      expect(s.subtotalPesewas + s.taxPesewas).toBe(s.totalPesewas);
      expect(s.commissionPesewas + s.riderSharePesewas).toBe(subtotal);
      expect(s.commissionPesewas + s.taxPesewas + s.riderSharePesewas).toBe(s.grossPesewas);
    }
  });

  it('commission is on the pre-tax subtotal only (a tax change never moves it)', () => {
    const a = splitJobOnTop(4002, 2500, CD115);
    const b = splitJobOnTop(4002, 2500, { vatBps: 0, nhilBps: 0, getFundBps: 0 });
    expect(a.commissionPesewas).toBe(1001); // 1000.5 -> 1001
    expect(b.commissionPesewas).toBe(1001);
    expect(b.totalPesewas).toBe(4002);
  });

  it('refuses non-integer amounts and out-of-range rates', () => {
    expect(() => taxOnTop(40.5, CD115)).toThrow();
    expect(() => taxOnTop(4000, { ...CD115, vatBps: 1.5 })).toThrow();
    expect(() => taxOnTop(4000, { ...CD115, nhilBps: -1 })).toThrow();
  });

  it('legacy inclusive split is unchanged for old jobs', () => {
    expect(splitJobPrice(4000, 2500)).toMatchObject({ grossPesewas: 4000, taxPesewas: 0, commissionPesewas: 1000, taxBasis: 'inclusive' });
  });
});

describe('tax on top: ledger postings', () => {
  it('MoMo: funds held 48.00 -> revenue 10.00, TAX_PAYABLE 8.00, rider withdrawable 30.00', async () => {
    const booking = seed();
    await db.$transaction(async (tx: any) => {
      await moneyPostings.postMomoReceived(tx, {
        bookingId: BOOKING, customerId: USER, transactionId: 'txn1', amountPesewas: 4800,
      });
      await moneyPostings.allocateJob(tx, { booking, method: 'momo', actor: { type: 'system' } });
    });
    expect(held()).toBe(0);
    expect(revenue()).toBe(1000);
    expect(taxPayable()).toBe(800);
    expect(withdrawable()).toBe(3000);
    expect(T().paymentAllocation[0]).toMatchObject({
      grossPesewas: 4800, netPesewas: 4000, taxPesewas: 800, vatPesewas: 600, nhilPesewas: 100,
      getFundPesewas: 100, commissionPesewas: 1000, riderSharePesewas: 3000, taxBasis: 'on_top',
      commissionOutstandingPesewas: 0,
    });
  });

  it('MoMo: refuses to allocate when only the subtotal (not subtotal + tax) is held', async () => {
    const booking = seed();
    await expect(
      db.$transaction(async (tx: any) => {
        await moneyPostings.postMomoReceived(tx, {
          bookingId: BOOKING, customerId: USER, transactionId: 'txn1', amountPesewas: 4000,
        });
        await moneyPostings.allocateJob(tx, { booking, method: 'momo', actor: { type: 'system' } });
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(T().paymentAllocation).toHaveLength(0);
  });

  it('cash: the rider collects 48.00 and owes commission + tax (18.00); tax goes to TAX_PAYABLE only', async () => {
    const booking = seed();
    await db.$transaction((tx: any) =>
      moneyPostings.allocateJob(tx, { booking, method: 'cash', actor: { type: 'system' } }),
    );
    expect(commissionOwed()).toBe(1800);
    expect(revenue()).toBe(1000);
    expect(taxPayable()).toBe(800);
    expect(withdrawable()).toBe(0);
    expect(T().paymentAllocation[0]).toMatchObject({ grossPesewas: 4800, commissionOutstandingPesewas: 1800 });
    const journal = T().ledgerJournal.find(j => j.id === `job:${BOOKING}:allocate`)!;
    expect(journal.data).toMatchObject({ grossPesewas: 4800, subtotalPesewas: 4000, taxPesewas: 800, taxBasis: 'on_top' });
  });

  it('cash: the reservation at accept covers commission + tax and settles it', async () => {
    const booking = seed();
    T().ledgerAccount.push({
      id: acc.rider(RIDER, ACCOUNT.operatingAvailable.code), ownerType: 'rider', ownerId: RIDER,
      code: ACCOUNT.operatingAvailable.code, currency: 'GHS', balancePesewas: 5000, entryCount: 0,
    });
    await db.$transaction(async (tx: any) => {
      const split = await moneyPostings.splitForBooking(tx, booking);
      await moneyPostings.reserveCommission(tx, {
        bookingId: BOOKING, riderId: RIDER, requiredPesewas: split.commissionPesewas + split.taxPesewas,
      });
    });
    expect(T().commissionReservation[0]).toMatchObject({ requiredPesewas: 1800, reservedPesewas: 1800 });
    expect(operating()).toBe(3200);
    await db.$transaction((tx: any) =>
      moneyPostings.allocateJob(tx, { booking, method: 'cash', actor: { type: 'system' } }),
    );
    expect(commissionOwed()).toBe(0);
    expect(T().paymentAllocation[0].commissionOutstandingPesewas).toBe(0);
    expect(operating()).toBe(3200);
  });

  it('refund of an allocated MoMo job reverses the TAX_PAYABLE credit with the allocation', async () => {
    const booking = seed();
    await db.$transaction(async (tx: any) => {
      await moneyPostings.postMomoReceived(tx, {
        bookingId: BOOKING, customerId: USER, transactionId: 'txn1', amountPesewas: 4800,
      });
      await moneyPostings.allocateJob(tx, { booking, method: 'momo', actor: { type: 'system' } });
    });
    expect(taxPayable()).toBe(800);
    // Same steps as refund.service approveInTx for a full manual refund.
    await db.$transaction(async (tx: any) => {
      await reverseJournal(tx, `job:${BOOKING}:allocate`, { reason: 'Refund r1', actor: { type: 'system' } });
      await moneyPostings.postRefundApproved(tx, {
        refundId: 'r1', bookingId: BOOKING, customerId: USER, amountPesewas: 4800, actor: { type: 'system' },
      });
    });
    expect(taxPayable()).toBe(0);
    expect(revenue()).toBe(0);
    expect(withdrawable()).toBe(0);
    expect(held()).toBe(0);
    expect(bal(acc.customer(USER, ACCOUNT.refundPayable.code))).toBe(4800);
  });

  it('a job price that disagrees with its quote posts nothing', async () => {
    const booking = { ...seed(), pricePesewas: 4000 };
    await expect(
      db.$transaction((tx: any) =>
        moneyPostings.allocateJob(tx, { booking, method: 'cash', actor: { type: 'system' } }),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(T().ledgerJournal).toHaveLength(0);
  });
});

describe('cash exposure rule counts commission + tax (CD-115)', () => {
  const owed = splitJobOnTop(4000, 2500, CD115);
  const base = { debtPesewas: 0, minimumPesewas: 2000, debtThresholdPesewas: 10_000, method: 'cash' };
  it('available - (commission + tax) >= GHS 20 passes; one pesewa less blocks', () => {
    const need = owed.commissionPesewas + owed.taxPesewas; // 1800
    expect(riderMoneyBlock({ ...base, availablePesewas: 2000 + need, newCommissionPesewas: need })).toBeNull();
    expect(riderMoneyBlock({ ...base, availablePesewas: 2000 + need - 1, newCommissionPesewas: need })).toBe('CASH_EXPOSURE');
  });

  it('the dispatch pre-filter uses the same commission + tax as accept (not 25% of the total)', () => {
    const job = { id: BOOKING, pickupLocation: null, pricePesewas: 4800, subtotalPesewas: 4000, taxPesewas: 800 };
    expect(cashOwedForDispatch(job, 2500)).toBe(1800);
    // Legacy job (no stored breakdown): commission on the stored price only.
    expect(cashOwedForDispatch({ id: BOOKING, pickupLocation: null, pricePesewas: 4000 }, 2500)).toBe(1000);
  });

  it('the dispatch gate uses the commission rate stamped on the quote, not the current setting', async () => {
    seed();
    T().jobQuote[0].commissionBps = 2000;
    const job = { id: BOOKING, pickupLocation: null, quoteId: QUOTE, subtotalPesewas: 4000, taxPesewas: 800 };
    const bps = await commissionBpsForJob(job, 2500);
    expect(bps).toBe(2000);
    expect(cashOwedForDispatch(job, bps)).toBe(1600);
    expect(await commissionBpsForJob({ id: BOOKING, pickupLocation: null }, 2500)).toBe(2500);
  });
});
