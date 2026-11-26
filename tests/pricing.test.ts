// P1-PRC-1: standard-bag pricing, cap, revised quotation (re-count in bags),
// reject keeps the original quote, no price change at accept.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => {
  const db: any = {
    user: { findFirst: jest.fn() },
    systemSetting: { findMany: jest.fn() },
    booking: { findUnique: jest.fn(), count: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
    jobQuote: {
      count: jest.fn(),
      create: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      findUniqueOrThrow: jest.fn(),
    },
    jobEvent: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  return { __esModule: true, default: db };
});

import prisma from '@app/shared/prisma';
import { pricingServices, quoteForBags } from '@app/modules/pricing/pricing.service';
import * as socket from '@app/utils/socket';
import app from '../src/app';

const db = prisma as any;
const RIDER = '64b7f0c2a1b2c3d4e5f60740';
const CUSTOMER = '64b7f0c2a1b2c3d4e5f60741';
const BOOKING = '64b7f0c2a1b2c3d4e5f60742';
const OLD_QUOTE = '64b7f0c2a1b2c3d4e5f60750';
const NEW_QUOTE = '64b7f0c2a1b2c3d4e5f60751';

const FUTURE = () => new Date(Date.now() + 600_000);
const booking = (over: Record<string, unknown> = {}) => ({
  id: BOOKING,
  userId: CUSTOMER,
  riderId: RIDER,
  status: 'arrived_pickup',
  bagCount: 2,
  quoteId: OLD_QUOTE,
  pendingQuoteId: null,
  pendingQuoteUntil: null,
  isPaid: false,
  ...over,
});
// Booking waiting on NEW_QUOTE from the customer.
const pendingBooking = (over: Record<string, unknown> = {}) =>
  booking({ status: 'garbage_ready', pendingQuoteId: NEW_QUOTE, pendingQuoteUntil: FUTURE(), ...over });
const proposed = { id: NEW_QUOTE, bagCount: 3, totalPesewas: 12000, status: 'proposed', proposedById: RIDER };

function signedInAs(id: string, role: string) {
  db.user.findFirst.mockResolvedValue({
    id,
    role,
    status: 'active',
    isDeleted: false,
    verification: { status: true },
  });
  return `Bearer ${jwt.sign({ userId: id, role }, process.env.JWT_ACCESS_SECRET!)}`;
}

beforeEach(() => {
  jest.clearAllMocks();
  db.systemSetting.findMany.mockResolvedValue([]); // defaults: 4000 / 13 kg / 10 bags
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.booking.update.mockResolvedValue({ eventSeq: 1, jobNumber: 'BB-261112-0001' });
  db.booking.count.mockResolvedValue(1);
  db.booking.updateMany.mockResolvedValue({ count: 1 });
  db.jobQuote.count.mockResolvedValue(0);
  db.jobQuote.create.mockImplementation(async ({ data }: any) => ({ id: NEW_QUOTE, ...data }));
  db.jobQuote.updateMany.mockResolvedValue({ count: 1 });
  db.jobQuote.findUniqueOrThrow.mockResolvedValue({ id: NEW_QUOTE });
  // The quote in force (initial): unit price and version reused on revision.
  db.jobQuote.findFirst.mockImplementation(async ({ where }: any) =>
    where.id === OLD_QUOTE ? { unitPricePesewas: 4000, priceVersion: null, totalPesewas: 9600, subtotalPesewas: 8000, vatBps: 1500, nhilBps: 250, getFundBps: 250 } : proposed,
  );
  db.jobEvent.create.mockImplementation(async ({ data }: any) => data);
});

// MA-1y: socket events to the customer and the assigned rider.
describe('quote socket events', () => {
  let emit: jest.SpyInstance;
  beforeEach(() => {
    emit = jest.spyOn(socket, 'emitToUser').mockReturnValue(1);
    db.jobQuote.findUnique = jest.fn().mockResolvedValue({ id: NEW_QUOTE, bagCount: 3, totalPesewas: 12000 });
    db.jobQuote.findUniqueOrThrow.mockResolvedValue({ id: NEW_QUOTE, bagCount: 3, totalPesewas: 12000 });
  });
  afterEach(() => emit.mockRestore());
  const body = (status: string) => ({
    bookingId: BOOKING,
    quoteId: NEW_QUOTE,
    status,
    bagCount: 3,
    totalPesewas: 12000,
  });

  it('proposed goes to the customer and the rider', async () => {
    db.booking.findUnique.mockResolvedValue(booking());
    await pricingServices.proposeRevisedQuote(BOOKING, RIDER, { bagCount: 3, reason: 'heavier' });
    expect(emit).toHaveBeenCalledWith(CUSTOMER, 'booking:quote:proposed', expect.objectContaining({ bookingId: BOOKING, status: 'proposed', bagCount: 3, totalPesewas: 14400 }));
    expect(emit).toHaveBeenCalledWith(RIDER, 'booking:quote:proposed', expect.objectContaining({ status: 'proposed' }));
  });

  it.each([
    ['accept', 'accepted'],
    ['reject', 'rejected'],
  ] as const)('%s emits %s with the quote summary', async (decision, status) => {
    db.booking.findUnique.mockResolvedValue(pendingBooking());
    await pricingServices.decideRevisedQuote(BOOKING, CUSTOMER, NEW_QUOTE, decision);
    expect(emit).toHaveBeenCalledWith(CUSTOMER, `booking:quote:${status}`, body(status));
    expect(emit).toHaveBeenCalledWith(RIDER, `booking:quote:${status}`, body(status));
  });

  it('withdrawn is emitted after the rider takes the quote back', async () => {
    db.booking.findUnique.mockResolvedValue(pendingBooking());
    await pricingServices.withdrawRevisedQuote(BOOKING, RIDER, NEW_QUOTE);
    expect(emit).toHaveBeenCalledWith(CUSTOMER, 'booking:quote:withdrawn', body('withdrawn'));
  });

  it('lapsed is emitted when a late answer finds the quote expired (lazy detection)', async () => {
    db.booking.findUnique.mockResolvedValue(pendingBooking({ pendingQuoteUntil: new Date(Date.now() - 1000) }));
    await expect(
      pricingServices.decideRevisedQuote(BOOKING, CUSTOMER, NEW_QUOTE, 'accept'),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(emit).toHaveBeenCalledWith(CUSTOMER, 'booking:quote:lapsed', body('lapsed'));
    expect(emit).toHaveBeenCalledWith(RIDER, 'booking:quote:lapsed', body('lapsed'));
  });

  it('no event when the decision fails', async () => {
    db.booking.findUnique.mockResolvedValue(pendingBooking());
    db.jobQuote.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      pricingServices.decideRevisedQuote(BOOKING, CUSTOMER, NEW_QUOTE, 'accept'),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('quoteForBags', () => {
  it('prices standard bags in integer pesewas (GHS 40 each by default)', async () => {
    await expect(quoteForBags(3)).resolves.toMatchObject({
      bagCount: 3,
      unitPricePesewas: 4000,
      totalPesewas: 14400, subtotalPesewas: 12000, vatPesewas: 1800, nhilPesewas: 300, getFundPesewas: 300, taxPesewas: 2400,
      currency: 'GHS',
      priceVersion: null,
    });
  });

  it('uses the published bag price and records its version', async () => {
    db.systemSetting.findMany.mockImplementation(async ({ where }: any) =>
      where.key.in[0] === 'pricing.standardBagPrice'
        ? [{ key: 'pricing.standardBagPrice', zoneKey: 'global', version: 2, value: 4500, effectiveFrom: new Date(0) }]
        : [],
    );
    await expect(quoteForBags(2)).resolves.toMatchObject({ subtotalPesewas: 9000, taxPesewas: 1800, totalPesewas: 10800, priceVersion: 2 });
  });

  it.each([0, 1.5, 11])('rejects %p bags (zero, fractional, above the cap of 10)', async bags => {
    await expect(quoteForBags(bags)).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('POST /bookings/estimate-price', () => {
  it('prices by bags and flags a revised quote when the weight is above bags x 13 kg', async () => {
    const res = await request(app)
      .post('/api/v1/bookings/estimate-price')
      .set('Authorization', signedInAs(CUSTOMER, 'user'))
      .send({ bagCount: 2, weight: 30 });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      bagCount: 2,
      subtotalPesewas: 8000, vatPesewas: 1200, nhilPesewas: 200, getFundPesewas: 200, taxPesewas: 1600, totalPesewas: 9600,
      estimatedPrice: 96,
      revisedQuoteExpected: true,
    });
  });

  it('legacy weight-only request prices one bag', async () => {
    const res = await request(app)
      .post('/api/v1/bookings/estimate-price')
      .set('Authorization', signedInAs(CUSTOMER, 'user'))
      .send({ weight: 10 });
    expect(res.body.data).toMatchObject({ bagCount: 1, estimatedPrice: 48, subtotalPesewas: 4000, totalPesewas: 4800, revisedQuoteExpected: false });
  });
});

describe('revised quote (rider re-counts in bags)', () => {
  const propose = (bagCount = 3) =>
    pricingServices.proposeRevisedQuote(BOOKING, RIDER, { bagCount, reason: 'one bag is 20 kg' });

  it('creates a proposed quote at bags x the quote-in-force price, locks the booking, logs job.quote_revised', async () => {
    db.booking.findUnique.mockResolvedValue(booking());
    // A newer bag price must not reprice a re-count.
    db.systemSetting.findMany.mockImplementation(async ({ where }: any) =>
      where.key.in[0] === 'pricing.standardBagPrice'
        ? [{ key: 'pricing.standardBagPrice', zoneKey: 'global', version: 5, value: 9999, effectiveFrom: new Date(0) }]
        : [],
    );
    const quote = await propose(3);
    expect(quote).toMatchObject({ kind: 'revised', status: 'proposed', bagCount: 3, subtotalPesewas: 12000, taxPesewas: 2400, totalPesewas: 14400, priceVersion: null });
    const lock = db.booking.updateMany.mock.calls[0][0];
    expect(lock.where).toMatchObject({ id: BOOKING, riderId: RIDER, status: 'arrived_pickup', quoteId: OLD_QUOTE });
    expect(lock.data.pendingQuoteId).toBe(NEW_QUOTE);
    expect(lock.data.pendingQuoteUntil.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
    expect(db.jobEvent.create.mock.calls[0][0].data).toMatchObject({
      type: 'job.quote_revised',
      actorType: 'rider',
      data: { fromBags: 2, toBags: 3, totalPesewas: 14400 },
    });
  });

  it('P1-TAX-1: a legacy quote with inclusive tax > 0 cannot be re-counted (409); 0% legacy can', async () => {
    db.booking.findUnique.mockResolvedValue(booking());
    db.jobQuote.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === OLD_QUOTE ? { unitPricePesewas: 4000, priceVersion: null, totalPesewas: 8000, taxBps: 1500 } : proposed,
    );
    await expect(propose(3)).rejects.toMatchObject({ statusCode: 409, code: 'LEGACY_TAX_QUOTE' });
    db.jobQuote.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === OLD_QUOTE ? { unitPricePesewas: 4000, priceVersion: null, totalPesewas: 8000, taxBps: 0 } : proposed,
    );
    await expect(propose(3)).resolves.toMatchObject({ subtotalPesewas: 12000, taxPesewas: 0, totalPesewas: 12000 });
  });

  it('P1-TAX-1: a re-count keeps the tax rates fixed on the quote in force, not newer settings', async () => {
    db.booking.findUnique.mockResolvedValue(booking());
    db.jobQuote.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === OLD_QUOTE
        ? { unitPricePesewas: 4000, priceVersion: null, totalPesewas: 8800, subtotalPesewas: 8000, vatBps: 1000, nhilBps: 0, getFundBps: 0 }
        : proposed,
    );
    db.systemSetting.findMany.mockImplementation(async ({ where }: any) =>
      where.key.in[0] === 'tax.vatBasisPoints'
        ? [{ key: 'tax.vatBasisPoints', zoneKey: 'global', version: 3, value: 2500, effectiveFrom: new Date(0) }]
        : [],
    );
    const quote = await propose(3);
    expect(quote).toMatchObject({
      subtotalPesewas: 12000,
      vatBps: 1000,
      nhilBps: 0,
      getFundBps: 0,
      vatPesewas: 1200,
      taxPesewas: 1200,
      taxBps: 1000,
      totalPesewas: 13200,
    });
  });

  it('only the assigned rider can propose', async () => {
    db.booking.findUnique.mockResolvedValue(booking({ riderId: CUSTOMER }));
    await expect(propose()).rejects.toMatchObject({ statusCode: 404 });
  });

  it.each(['accepted', 'garbage_collected', 'payment_collected'])(
    'not in status %s',
    async status => {
      db.booking.findUnique.mockResolvedValue(booking({ status }));
      await expect(propose()).rejects.toMatchObject({ statusCode: 409 });
    },
  );

  it('rejects the same bag count, above the cap, or a different second quote', async () => {
    db.booking.findUnique.mockResolvedValue(booking());
    await expect(propose(2)).rejects.toMatchObject({ statusCode: 400 });
    await expect(propose(11)).rejects.toMatchObject({ statusCode: 400 });
    db.booking.findUnique.mockResolvedValue(pendingBooking());
    await expect(propose(4)).rejects.toMatchObject({ statusCode: 409 });
    expect(db.jobQuote.create).not.toHaveBeenCalled();
  });

  it('a retried identical proposal returns the pending quote', async () => {
    db.booking.findUnique.mockResolvedValue(pendingBooking());
    await expect(propose(3)).resolves.toMatchObject({ id: NEW_QUOTE });
    expect(db.jobQuote.create).not.toHaveBeenCalled();
  });

  it('loses cleanly to a collection that landed first (lock write matches nothing)', async () => {
    db.booking.findUnique.mockResolvedValue(booking({ status: 'garbage_ready' }));
    db.booking.updateMany.mockResolvedValue({ count: 0 });
    await expect(propose(3)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('customer accept moves the booking to the new quote and price, supersedes the old', async () => {
    db.booking.findUnique.mockResolvedValue(pendingBooking());
    await pricingServices.decideRevisedQuote(BOOKING, CUSTOMER, NEW_QUOTE, 'accept');
    const call = db.booking.updateMany.mock.calls[0][0];
    expect(call.where).toMatchObject({
      id: BOOKING,
      userId: CUSTOMER,
      quoteId: OLD_QUOTE,
      pendingQuoteId: NEW_QUOTE,
      isPaid: false,
      isPaidByCustomer: false,
      status: { in: ['arrived_pickup', 'garbage_ready'] },
    });
    expect(call.data).toEqual({
      pendingQuoteId: null,
      pendingQuoteUntil: null,
      quoteId: NEW_QUOTE,
      bagCount: 3,
      binQuantity: 3,
      price: 120,
      pricePesewas: 12000,
      revisedQuoteExpected: false,
    });
    expect(db.jobQuote.updateMany).toHaveBeenCalledWith({
      where: { id: OLD_QUOTE, status: 'accepted' },
      data: { status: 'superseded' },
    });
    expect(db.jobEvent.create.mock.calls[0][0].data).toMatchObject({ type: 'job.quote_accepted' });
  });

  it('customer reject keeps the original quote and price (only the lock is released)', async () => {
    db.booking.findUnique.mockResolvedValue(pendingBooking());
    await pricingServices.decideRevisedQuote(BOOKING, CUSTOMER, NEW_QUOTE, 'reject');
    expect(db.booking.updateMany.mock.calls[0][0].data).toEqual({ pendingQuoteId: null, pendingQuoteUntil: null });
    expect(db.jobEvent.create.mock.calls[0][0].data).toMatchObject({
      type: 'job.quote_rejected',
      data: { quoteInForce: OLD_QUOTE },
    });
  });

  it('another customer cannot decide; a decided quote cannot be decided again', async () => {
    db.booking.findUnique.mockResolvedValue(booking({ userId: RIDER }));
    await expect(
      pricingServices.decideRevisedQuote(BOOKING, CUSTOMER, NEW_QUOTE, 'accept'),
    ).rejects.toMatchObject({ statusCode: 404 });
    db.booking.findUnique.mockResolvedValue(pendingBooking());
    db.jobQuote.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      pricingServices.decideRevisedQuote(BOOKING, CUSTOMER, NEW_QUOTE, 'accept'),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(db.booking.updateMany).not.toHaveBeenCalled();
  });

  it('a lapsed quote cannot be accepted; it is marked expired and the original stays', async () => {
    db.booking.findUnique.mockResolvedValue(pendingBooking({ pendingQuoteUntil: new Date(Date.now() - 1000) }));
    await expect(
      pricingServices.decideRevisedQuote(BOOKING, CUSTOMER, NEW_QUOTE, 'accept'),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(db.jobQuote.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'expired' });
    expect(db.jobEvent.create.mock.calls[0][0].data).toMatchObject({ type: 'job.quote_expired' });
    expect(db.booking.updateMany).not.toHaveBeenCalled();
  });

  it('the rider can withdraw a pending quote; the lock is released', async () => {
    await pricingServices.withdrawRevisedQuote(BOOKING, RIDER, NEW_QUOTE);
    expect(db.jobQuote.updateMany.mock.calls[0][0].where).toMatchObject({ status: 'proposed', proposedById: RIDER });
    expect(db.booking.updateMany.mock.calls[0][0].data).toEqual({ pendingQuoteId: null, pendingQuoteUntil: null });
    expect(db.jobEvent.create.mock.calls[0][0].data).toMatchObject({ type: 'job.quote_withdrawn' });
  });
});
