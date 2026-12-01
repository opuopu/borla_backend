// MA-8f: read-only price split for the rider (offer card, open-job row,
// R05 cash confirm, R25 MoMo wait). Versioned commission, integer pesewas.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    user: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
    booking: { findMany: jest.fn(), findUnique: jest.fn(), aggregateRaw: jest.fn(), count: jest.fn(), updateMany: jest.fn() },
    jobOffer: { findMany: jest.fn() },
    jobQuote: { findUnique: jest.fn(), findFirst: jest.fn() },
    rating: { aggregate: jest.fn(), count: jest.fn() },
    wallet: { findMany: jest.fn() },
    ledgerAccount: { findMany: jest.fn(), create: jest.fn(), update: jest.fn() },
    ledgerJournal: { create: jest.fn() },
    ledgerEntry: { create: jest.fn(), createMany: jest.fn() },
    paymentAllocation: { groupBy: jest.fn(), findUnique: jest.fn() },
    systemSetting: { findMany: jest.fn() },
    jobEvent: { findMany: jest.fn() },
  };
  return { __esModule: true, default: db };
});

jest.mock('@app/modules/dispatch/dispatch.offers.service', () => ({
  ...jest.requireActual('@app/modules/dispatch/dispatch.offers.service'),
  createOffersForJob: jest.fn(),
}));

import prisma from '@app/shared/prisma';
import * as offersModule from '@app/modules/dispatch/dispatch.offers.service';
import { moneyPostings } from '@app/modules/ledger/ledger.postings';
import { pricingServices } from '@app/modules/pricing/pricing.service';
import { splitJobPrice } from '@app/utils/money';
import { bookingServices } from '@app/modules/bookings/booking.service';
import { riderPriceSplit } from '@app/modules/bookings/booking.publicRider';
import { clearSettingsCache } from '@app/modules/settings/settings.service';

const db = prisma as any;
const ZONE = '64b7f0c2a1b2c3d4e5f60900';
const RIDER = '64b7f0c2a1b2c3d4e5f60802';
const CUSTOMER = '64b7f0c2a1b2c3d4e5f60801';
const BOOKING = '64b7f0c2a1b2c3d4e5f60804';
const QUOTE = '64b7f0c2a1b2c3d4e5f60805';
const boundary = {
  type: 'Polygon',
  coordinates: [[[-0.3, 5.5], [-0.1, 5.5], [-0.1, 5.7], [-0.3, 5.7], [-0.3, 5.5]]],
};
const riderRow = {
  id: RIDER, name: 'Kofi', status: 'active', isDeleted: false, riderVerified: true,
  role: 'rider', zoneId: ZONE, zone: { id: ZONE, name: 'Accra', isDeleted: false, boundary },
  onlineStatus: 'online', riderAvailability: 'available',
  location: { type: 'Point', coordinates: [-0.2, 5.6] },
};
const settings = (rows: Array<{ key: string; value: unknown }>) =>
  db.systemSetting.findMany.mockResolvedValue(
    rows.map((r, i) => ({ zoneKey: 'global', version: i + 1, effectiveFrom: new Date(0), ...r })),
  );

// P1-TAX-1: receipt lines on every split (legacy job: price = subtotal, no tax).
const lines = (subtotal: number, total = subtotal, vat = 0, nhil = 0, getFund = 0) => ({
  subtotalPesewas: subtotal, vatPesewas: vat, nhilPesewas: nhil, getFundPesewas: getFund, totalPesewas: total,
});
const NULL_LINES = {
  subtotalPesewas: null, vatPesewas: null, nhilPesewas: null, getFundPesewas: null, totalPesewas: null,
};

beforeEach(() => {
  jest.resetAllMocks();
  clearSettingsCache();
  settings([]);
  db.booking.findMany.mockResolvedValue([]);
  db.wallet.findMany.mockResolvedValue([]);
  db.ledgerAccount.findMany.mockResolvedValue([]);
  db.paymentAllocation.groupBy.mockResolvedValue([]);
  db.paymentAllocation.findUnique.mockResolvedValue(null);
  db.rating.aggregate.mockResolvedValue({ _avg: { rating: 4 }, _count: { rating: 1 } });
  db.booking.count.mockResolvedValue(1);
  db.jobQuote.findUnique.mockResolvedValue(null);
  db.jobEvent.findMany.mockResolvedValue([]);
});

describe('riderPriceSplit', () => {
  it('GHS 40 at the default 25%: 10 commission, 30 kept', async () => {
    await expect(riderPriceSplit({ pricePesewas: 4000 })).resolves.toEqual({
      ...lines(4000), pricePesewas: 4000, commissionPesewas: 1000, taxPesewas: 0, owedPesewas: 1000,
      riderKeepsPesewas: 3000, commissionBps: 2500,
    });
  });

  it('rounds half-up to the pesewa and the parts add up to the price', async () => {
    const s = await riderPriceSplit({ pricePesewas: 4002 });
    expect(s.commissionPesewas).toBe(1001); // 1000.5 -> 1001
    expect(s.riderKeepsPesewas).toBe(3001);
    expect(s.commissionPesewas! + s.riderKeepsPesewas!).toBe(4002);
  });

  it('uses the rate fixed on the accepted quote (versioned), also for a raw $oid', async () => {
    db.jobQuote.findUnique.mockResolvedValue({ commissionBps: 2000, commissionVersion: 3, taxBps: 0 });
    await expect(riderPriceSplit({ pricePesewas: 12000, quoteId: { $oid: QUOTE } })).resolves.toEqual({
      ...lines(12000), pricePesewas: 12000, commissionPesewas: 2400, taxPesewas: 0, owedPesewas: 2400,
      riderKeepsPesewas: 9600, commissionBps: 2000,
    });
    expect(db.jobQuote.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: QUOTE } }));
  });

  it('follows the live commission setting when there is no quote', async () => {
    settings([{ key: 'commission.rateBasisPoints', value: 3000 }]);
    await expect(riderPriceSplit({ pricePesewas: 4000 })).resolves.toMatchObject({
      commissionPesewas: 1200, riderKeepsPesewas: 2800, commissionBps: 3000,
    });
  });

  it('legacy job without pricePesewas: all null, no float conversion', async () => {
    await expect(riderPriceSplit({ pricePesewas: null })).resolves.toEqual({
      ...NULL_LINES, pricePesewas: null, commissionPesewas: null, taxPesewas: null, owedPesewas: null,
      riderKeepsPesewas: null, commissionBps: null,
    });
  });
});

describe('payloads', () => {
  it('open-job rows (offer restore) carry the split', async () => {
    db.user.findUnique.mockResolvedValue(riderRow);
    db.user.findFirst.mockResolvedValue(riderRow);
    db.jobOffer.findMany.mockResolvedValue([
      { id: 'o1', bookingId: BOOKING, expiresAt: new Date(Date.now() + 30_000), timeoutSeconds: 30 },
    ]);
    db.booking.aggregateRaw.mockResolvedValue([
      {
        _id: { $oid: BOOKING }, userId: { $oid: CUSTOMER }, jobNumber: 'BB-261202-0001',
        pickupLocation: { type: 'Point', coordinates: [-0.19, 5.61] },
        price: 80, pricePesewas: 8000, bagCount: 2, status: 'pending',
      },
    ]);
    const res = await bookingServices.getAvailableBookingsForRider(RIDER, {
      page: 1, limit: 10, status: 'pending',
    } as never);
    expect(res.bookings[0]).toMatchObject({
      pricePesewas: 8000, commissionPesewas: 2000, riderKeepsPesewas: 6000, commissionBps: 2500,
      offerId: 'o1', jobId: BOOKING, jobNumber: 'BB-261202-0001', // E2E-62
    });
  });

  it('assigned rider detail has priceSplit; the posted commission stays null until allocation', async () => {
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING, userId: CUSTOMER, riderId: RIDER, status: 'garbage_collected',
      user: { id: CUSTOMER, name: 'Ama' }, rider: { id: RIDER, name: 'Kofi' },
      paymentMethod: 'cash', isPaid: false, isPaidByCustomer: false, pricePesewas: 8000,
    });
    const d: any = await bookingServices.getBookingById(BOOKING, RIDER);
    expect(d.priceSplit).toEqual({
      ...lines(8000), pricePesewas: 8000, commissionPesewas: 2000, taxPesewas: 0, owedPesewas: 2000,
      riderKeepsPesewas: 6000, commissionBps: 2500,
    });
    expect(d.commissionPesewas).toBeNull();
    const asCustomer: any = await bookingServices.getBookingById(BOOKING, CUSTOMER);
    expect(asCustomer).not.toHaveProperty('priceSplit');
  });
});

describe('money review fixes', () => {
  // P1-TAX-1 (CD-115): tax on top of the subtotal stamped on the quote.
  const ON_TOP_QUOTE = {
    commissionBps: 2500, commissionVersion: 2, taxBps: 2000,
    subtotalPesewas: 4000, vatBps: 1500, nhilBps: 250, getFundBps: 250,
  };

  it('tax on top: GHS 40 -> 10.00 / 30.00, tax 8.00, total 48.00; a cash rider owes commission + tax', async () => {
    db.jobQuote.findUnique.mockResolvedValue(ON_TOP_QUOTE);
    const s = await riderPriceSplit({ pricePesewas: 4800, quoteId: QUOTE });
    expect(s).toEqual({
      ...lines(4000, 4800, 600, 100, 100),
      pricePesewas: 4800,
      taxPesewas: 800,
      commissionPesewas: 1000,
      owedPesewas: 1800,
      riderKeepsPesewas: 3000,
      commissionBps: 2500,
      vatBps: 1500, nhilBps: 250, getFundBps: 250,
    });
    expect(s.commissionPesewas! + s.taxPesewas! + s.riderKeepsPesewas!).toBe(4800);
  });

  it('a job whose price disagrees with its on-top quote gets no split (never a guess)', async () => {
    db.jobQuote.findUnique.mockResolvedValue(ON_TOP_QUOTE);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(riderPriceSplit({ pricePesewas: 4000, quoteId: QUOTE })).resolves.toMatchObject({
      pricePesewas: null, owedPesewas: null,
    });
    log.mockRestore();
  });

  it('legacy job without a quote: no tax from the new settings, numbers unchanged', async () => {
    settings([{ key: 'tax.vatBasisPoints', value: 1500 }]);
    await expect(riderPriceSplit({ pricePesewas: 4000 })).resolves.toMatchObject({
      pricePesewas: 4000, taxPesewas: 0, commissionPesewas: 1000, riderKeepsPesewas: 3000,
    });
  });

  it('legacy inclusive quote (stored taxBps) keeps its stored reading', async () => {
    db.jobQuote.findUnique.mockResolvedValue({ commissionBps: 2500, commissionVersion: 1, taxBps: 1500 });
    const expected = splitJobPrice(4000, 2500, 1500);
    await expect(riderPriceSplit({ pricePesewas: 4000, quoteId: QUOTE })).resolves.toMatchObject({
      pricePesewas: 4000,
      taxPesewas: expected.taxPesewas,
      commissionPesewas: expected.commissionPesewas,
      riderKeepsPesewas: expected.riderSharePesewas,
    });
  });

  it('equals what allocateJob posts for the same job', async () => {
    // 8001 subtotal: VAT 1200.15 -> 1200, NHIL 200.025 -> 200, GETFund 200.
    db.jobQuote.findUnique.mockResolvedValue({ ...ON_TOP_QUOTE, subtotalPesewas: 8001 });
    const booking = { id: BOOKING, userId: CUSTOMER, riderId: RIDER, pricePesewas: 9601, quoteId: QUOTE };
    let posted: any = null;
    const stop = new Error('stop');
    const tx: any = {
      jobQuote: db.jobQuote,
      paymentAllocation: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: any) => {
          posted = data;
          throw stop;
        }),
      },
    };
    await expect(
      moneyPostings.allocateJob(tx, { booking, method: 'cash', actor: { type: 'system' } } as any),
    ).rejects.toBe(stop);
    expect(posted).toMatchObject({
      grossPesewas: 9601, netPesewas: 8001, taxPesewas: 1600, vatPesewas: 1200, nhilPesewas: 200,
      getFundPesewas: 200, commissionPesewas: 2000, riderSharePesewas: 6001, taxBasis: 'on_top',
      commissionOutstandingPesewas: 3600,
    });
    const s = await riderPriceSplit(booking);
    expect(s).toEqual({
      pricePesewas: posted.grossPesewas,
      subtotalPesewas: posted.netPesewas,
      vatPesewas: posted.vatPesewas,
      nhilPesewas: posted.nhilPesewas,
      getFundPesewas: posted.getFundPesewas,
      totalPesewas: posted.grossPesewas,
      commissionPesewas: posted.commissionPesewas,
      taxPesewas: posted.taxPesewas,
      owedPesewas: posted.commissionOutstandingPesewas,
      riderKeepsPesewas: posted.riderSharePesewas,
      commissionBps: posted.commissionBps,
      vatBps: posted.vatBps, nhilBps: posted.nhilBps, getFundBps: posted.getFundBps,
    });
  });

  it('after a revised quote the split uses the price and rate of the accepted revised quote', async () => {
    db.jobQuote.findUnique.mockResolvedValue({ commissionBps: 2500, commissionVersion: 1, taxBps: 0 });
    await expect(riderPriceSplit({ pricePesewas: 12000, quoteId: QUOTE })).resolves.toMatchObject({
      pricePesewas: 12000, commissionPesewas: 3000, riderKeepsPesewas: 9000, owedPesewas: 3000,
    });
  });

  it('revised-quote preview prices the re-count at the unit price of the quote in force', async () => {
    db.booking.findUnique.mockResolvedValue({ id: BOOKING, riderId: RIDER, bagCount: 2, quoteId: QUOTE });
    db.jobQuote.findFirst.mockResolvedValue({ unitPricePesewas: 4000, priceVersion: 1, totalPesewas: 8000 });
    settings([{ key: 'pricing.standardBagPrice', value: 5000 }]);
    await expect(pricingServices.previewRevisedQuote(BOOKING, RIDER, 3)).resolves.toMatchObject({
      // Legacy quote in force (no stamped tax): the re-count stays at 0% tax.
      bagCount: 3, subtotalPesewas: 12000, taxPesewas: 0, totalPesewas: 12000,
      bookedTotalPesewas: 8000, maxWeightPerBagKg: 13,
    });
    await expect(pricingServices.previewRevisedQuote(BOOKING, CUSTOMER, 3)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('an allocated job reads the split from the posted allocation, not a live recompute', async () => {
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING, userId: CUSTOMER, riderId: RIDER, status: 'payment_collected',
      user: { id: CUSTOMER, name: 'Ama' }, rider: { id: RIDER, name: 'Kofi' },
      paymentMethod: 'cash', isPaid: false, isPaidByCustomer: true, pricePesewas: 8000,
    });
    db.paymentAllocation.findUnique.mockResolvedValue({
      riderId: RIDER, method: 'cash', status: 'allocated', grossPesewas: 8000, taxPesewas: 0,
      commissionPesewas: 1600, riderSharePesewas: 6400, commissionBps: 2000,
    });
    const d: any = await bookingServices.getBookingById(BOOKING, RIDER);
    expect(d.priceSplit).toEqual({
      ...lines(8000), pricePesewas: 8000, commissionPesewas: 1600, taxPesewas: 0, owedPesewas: 1600,
      riderKeepsPesewas: 6400, commissionBps: 2000,
    });
    // The figures above are the allocation's (20%), not the current setting
    // (25% default), and no quote is read. E2E-FIX-S7: a settings miss now
    // loads every key in one query, so the query no longer shows which keys
    // a caller used.
    expect(db.jobQuote.findUnique).not.toHaveBeenCalled();
  });

  it('a rider who is only offered the job gets no priceSplit (403)', async () => {
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING, userId: CUSTOMER, riderId: null, status: 'pending',
      user: { id: CUSTOMER, name: 'Ama' }, pricePesewas: 8000,
    });
    await expect(bookingServices.getBookingById(BOOKING, RIDER)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('a failing split never fails the read: all null, error name logged only', async () => {
    db.jobQuote.findUnique.mockRejectedValue(Object.assign(new Error('secret detail'), { name: 'DbDown' }));
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(riderPriceSplit({ pricePesewas: 4000, quoteId: QUOTE })).resolves.toEqual({
      ...NULL_LINES, pricePesewas: null, commissionPesewas: null, taxPesewas: null, owedPesewas: null,
      riderKeepsPesewas: null, commissionBps: null,
    });
    expect(log).toHaveBeenCalledWith('Rider price split failed:', 'DbDown');
    log.mockRestore();
  });

  it('one bad row in /available keeps the page; rows carry no customer email or phone', async () => {
    db.user.findUnique.mockResolvedValue(riderRow);
    db.user.findFirst.mockResolvedValue(riderRow);
    const B2 = '64b7f0c2a1b2c3d4e5f60806';
    db.jobOffer.findMany.mockResolvedValue([
      { id: 'o1', bookingId: BOOKING, expiresAt: new Date(Date.now() + 30_000), timeoutSeconds: 30 },
      { id: 'o2', bookingId: B2, expiresAt: new Date(Date.now() + 30_000), timeoutSeconds: 30 },
    ]);
    db.jobQuote.findUnique.mockRejectedValue(new Error('x'));
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = { _id: { $oid: CUSTOMER }, name: 'Ama', email: 'a@example.test', phoneNumber: '+233201111111' };
    db.booking.aggregateRaw.mockResolvedValue([
      { _id: { $oid: BOOKING }, userId: { $oid: CUSTOMER }, pickupLocation: { type: 'Point', coordinates: [-0.19, 5.61] },
        pricePesewas: 8000, quoteId: { $oid: QUOTE }, bagCount: 1, status: 'pending', user },
      { _id: { $oid: B2 }, userId: { $oid: CUSTOMER }, pickupLocation: { type: 'Point', coordinates: [-0.19, 5.61] },
        pricePesewas: 4000, bagCount: 1, status: 'pending', user },
    ]);
    const res = await bookingServices.getAvailableBookingsForRider(RIDER, {
      page: 1, limit: 10, status: 'pending',
    } as never);
    log.mockRestore();
    expect(res.bookings).toHaveLength(2);
    const bad = res.bookings.find((b: any) => b.id === BOOKING) as any;
    const good = res.bookings.find((b: any) => b.id === B2) as any;
    expect(bad.commissionPesewas).toBeNull();
    expect(good).toMatchObject({ commissionPesewas: 1000, riderKeepsPesewas: 3000 });
    for (const row of res.bookings as any[]) {
      if (row.user) {
        expect(row.user).not.toHaveProperty('email');
        expect(row.user).not.toHaveProperty('phoneNumber');
      }
    }
  });

  it('the offer payload (socket and notification rows) has the customer name and photo only', async () => {
    const createOffersForJob = offersModule.createOffersForJob as jest.Mock;
    createOffersForJob.mockResolvedValue({ status: 'aborted' });
    db.booking.updateMany.mockResolvedValue({ count: 1 });
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING, userId: CUSTOMER, riderId: null, status: 'pending',
      riderSearchStatus: 'active', riderSearchCycle: 1, notifiedRiderIds: [],
      riderSearchStartedAt: new Date(), riderSearchExpiresAt: new Date(Date.now() + 3_600_000),
      pricePesewas: 4000, paymentMethod: 'cash', bagCount: 1,
      user: { id: CUSTOMER, name: 'Ama', email: 'a@example.test', phoneNumber: '+233201111111', profilePicture: null },
    });
    await bookingServices.processRiderSearch(BOOKING);
    expect(createOffersForJob).toHaveBeenCalled();
    const payload = createOffersForJob.mock.calls[0][1];
    expect(payload.user).toEqual({ id: CUSTOMER, name: 'Ama', profilePicture: null });
    expect(JSON.stringify(payload)).not.toContain('a@example.test');
    expect(JSON.stringify(payload)).not.toContain('+233201111111');
    expect(payload).toMatchObject({ commissionPesewas: 1000, riderKeepsPesewas: 3000, owedPesewas: 1000 });
  });
});
