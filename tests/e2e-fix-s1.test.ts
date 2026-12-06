// E2E-FIX-S1: fixes from the first real-device run.
// E2E-13 phone normalisation, E2E-7 payment return pages and error pages,
// E2E-3 pickup coverage warning, E2E-9 fee the customer paid, E2E-4 search
// again after a stopped search.
import request from 'supertest';

jest.mock('@app/shared/prisma', () => {
  const db: any = {
    transaction: { findFirst: jest.fn() },
    booking: {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      updateMany: jest.fn(),
    },
    zone: { findMany: jest.fn() },
    user: { findMany: jest.fn(), findFirst: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/jobEvents/jobEvent.service', () => ({
  ...jest.requireActual('@app/modules/jobEvents/jobEvent.service'),
  updateBookingWithEvent: jest.fn(),
}));

import prisma from '@app/shared/prisma';
import app from '../src/app';
import {
  canonicalPhone,
  phoneLookupValues,
  samePhone,
} from '@app/utils/phone';
import { pickPhoneAccount } from '@app/modules/auth/auth.service';
import {
  appReturnLink,
  checkoutReturnUrls,
  plainErrorPage,
  returnPageCopy,
  safeCheckoutId,
} from '@app/modules/payments/payment.pages';
import { coverageOf, PICKUP_NOT_COVERED_CODE } from '@app/modules/dispatch/dispatch.coverage';
import { paymentActualOf } from '@app/modules/payments/payment.actual';
import { bookingServices } from '@app/modules/bookings/booking.service';
import { updateBookingWithEvent } from '@app/modules/jobEvents/jobEvent.service';
import { JOB_EVENT } from '@app/modules/jobEvents/jobEvent.constants';

const db = prisma as any;
const withEvent = updateBookingWithEvent as jest.Mock;

beforeEach(() => jest.resetAllMocks());

describe('E2E-13 phone numbers have one canonical form', () => {
  it('every spelling of a Ghana number becomes +233XXXXXXXXX', () => {
    for (const typed of [
      '0240000201',
      '233240000201',
      '+233240000201',
      '00233240000201',
      '240000201',
      ' +233 24 000 0201 ',
      '024-000-0201',
    ]) {
      expect(canonicalPhone(typed)).toBe('+233240000201');
    }
  });

  it('keeps a number that is not a Ghana number, and an empty value empty', () => {
    expect(canonicalPhone('+8801712345678')).toBe('+8801712345678');
    expect(canonicalPhone('008801712345678')).toBe('+8801712345678');
    expect(canonicalPhone('')).toBe('');
    expect(canonicalPhone(null)).toBe('');
    // 233 + 8 digits is not a Ghana mobile: left as typed digits.
    expect(canonicalPhone('23324000020')).toBe('23324000020');
  });

  it('look-up values cover the older stored spellings of the same number', () => {
    expect(phoneLookupValues('233240000201')).toEqual([
      '+233240000201',
      '233240000201',
      '0240000201',
      '240000201',
    ]);
    expect(phoneLookupValues('0240000201')).toContain('+233240000201');
    expect(phoneLookupValues('')).toEqual([]);
  });

  it('samePhone compares numbers, not spellings', () => {
    expect(samePhone('+233240000201', '0240000201')).toBe(true);
    expect(samePhone('+233240000201', '0240000202')).toBe(false);
    expect(samePhone(null, null)).toBe(false);
  });

  it('with two old accounts on one number, the typed spelling picks its own account', () => {
    const rows = [
      { id: 'rider', phoneNumber: '233240000201' },
      { id: 'customer', phoneNumber: '+233240000201' },
    ];
    expect(pickPhoneAccount(rows, '233240000201')?.id).toBe('rider');
    expect(pickPhoneAccount(rows, '0240000201')?.id).toBe('customer');
    expect(pickPhoneAccount([], '0240000201')).toBeNull();
  });
});

describe('E2E-7 payment return pages', () => {
  it('only the stored status can say "received"', () => {
    expect(returnPageCopy('booking', 'returned', 'success').tone).toBe('ok');
    expect(returnPageCopy('booking', 'returned', 'pending').tone).toBe('wait');
    expect(returnPageCopy('booking', 'returned', null).tone).toBe('wait');
    expect(returnPageCopy('booking', 'cancelled', 'pending').tone).toBe('bad');
    expect(returnPageCopy('wallet', 'returned', 'failed').tone).toBe('bad');
    // A cancel URL opened after the payment did settle still tells the truth.
    expect(returnPageCopy('booking', 'cancelled', 'success').tone).toBe('ok');
  });

  it('accepts only a plain checkout id and a plain URL scheme', () => {
    expect(safeCheckoutId('abc-123')).toBe('abc-123');
    expect(safeCheckoutId('<script>')).toBe('');
    expect(safeCheckoutId(['a'])).toBe('');
    expect(appReturnLink(undefined)).toBe('borlaborla://');
    expect(appReturnLink('javascript:alert(1)//')).toBe('');
  });

  it('the app is told the same URLs Hubtel is given', () => {
    const urls = checkoutReturnUrls('booking');
    expect(urls.success.endsWith('/booking/success')).toBe(true);
    expect(urls.failed.endsWith('/booking/failed')).toBe(true);
    expect(checkoutReturnUrls('wallet').success.endsWith('/wallet/success')).toBe(true);
  });

  it('GET /booking/success renders a page from the stored status, without trusting the URL', async () => {
    db.transaction.findFirst.mockResolvedValue({ status: 'pending' });
    const res = await request(app)
      .get('/booking/success?checkoutid=abc123&message=<b>paid</b>')
      .set('Accept', 'text/html');
    expect(res.status).toBe(200);
    expect(res.text).toContain('We are confirming your payment');
    expect(res.text).toContain('borlaborla://');
    expect(res.text).not.toContain('<b>paid</b>');
    expect(db.transaction.findFirst.mock.calls[0][0].where).toEqual({
      checkoutId: 'abc123',
      type: 'RIDE_PAYMENT',
    });
  });

  it('the wallet return pages exist and a failed lookup still renders', async () => {
    db.transaction.findFirst.mockRejectedValue(new Error('db down at 10.0.0.1'));
    const res = await request(app).get('/wallet/failed?checkoutid=x1').set('Accept', 'text/html');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Payment not completed');
    expect(res.text).not.toContain('10.0.0.1');
  });
});

describe('E2E-7 errors never carry a stack trace', () => {
  it('the plain error page has no error text', () => {
    const html = plainErrorPage('req-1');
    expect(html).toContain('Something went wrong');
    expect(html).toContain('req-1');
    expect(plainErrorPage('<x>')).not.toContain('<x>');
  });

  it('an API error answers JSON without a stack, also in development', async () => {
    const config = require('../src/app/config').default;
    const before = config.NODE_ENV;
    config.NODE_ENV = 'development';
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const res = await request(app)
        .post('/api/v1/auth/login')
        .set('Content-Type', 'application/json')
        .send('{"broken":');
      expect(res.status).toBe(400);
      expect(res.body.stack).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toMatch(/\.ts:\d+|node_modules/);
    } finally {
      config.NODE_ENV = before;
      spy.mockRestore();
    }
  });
});

describe('E2E-3 pickup coverage warning', () => {
  const boundary = {
    type: 'Polygon',
    coordinates: [[[-0.3, 5.5], [-0.1, 5.5], [-0.1, 5.7], [-0.3, 5.7], [-0.3, 5.5]]],
  };
  const zones = [{ id: 'z1', name: 'Spintex', boundary }];

  it('a pickup inside a zone is covered, with no warning', () => {
    expect(coverageOf([-0.2, 5.6], zones)).toEqual({
      pickupCovered: true,
      zoneId: 'z1',
      zoneName: 'Spintex',
      warning: null,
    });
  });

  it('a pickup outside every zone is flagged with a stable code (a warning, not a refusal)', () => {
    const out = coverageOf([0.5, 6.5], zones);
    expect(out.pickupCovered).toBe(false);
    expect(out.warning?.code).toBe(PICKUP_NOT_COVERED_CODE);
    expect(coverageOf([-0.2, 5.6], []).pickupCovered).toBe(false);
  });
});

describe('E2E-9 fee the customer actually paid', () => {
  const row = {
    checkoutId: 'chk1',
    hubtelId: 'h1',
    amountPesewas: 4800,
    customerFeePesewas: 94,
    providerChargesPesewas: 94,
    providerPaymentMethod: 'mobilemoney',
  };

  it('reports the price, the fee Hubtel reported and their total in pesewas', () => {
    expect(paymentActualOf(row)).toMatchObject({
      pricePesewas: 4800,
      feePesewas: 94,
      totalPaidPesewas: 4894,
      hubtelChargesPesewas: 94,
      feeBorneBy: 'customer',
      paymentMethod: 'mobilemoney',
      currency: 'GHS',
      source: 'hubtel_status_check',
    });
  });

  it('an older payment without the stored fee shows no fee and no total', () => {
    expect(paymentActualOf({ ...row, customerFeePesewas: null })).toMatchObject({
      pricePesewas: 4800,
      feePesewas: null,
      totalPaidPesewas: null,
    });
  });

  it('a zero fee is a real answer; a cash record or a bad amount gives nothing', () => {
    const businessPays = paymentActualOf({ ...row, customerFeePesewas: 0 });
    expect(businessPays?.totalPaidPesewas).toBe(4800);
    expect(businessPays).toMatchObject({ hubtelChargesPesewas: 94, feeBorneBy: 'business' });
    expect(paymentActualOf({ ...row, checkoutId: null, hubtelId: null })).toBeNull();
    expect(paymentActualOf({ ...row, amountPesewas: null })).toBeNull();
    expect(paymentActualOf({ ...row, customerFeePesewas: 0.5 })?.feePesewas).toBeNull();
    expect(paymentActualOf(null)).toBeNull();
  });
});

describe('E2E-4 search again after a stopped search', () => {
  const BOOKING = '64b7f0c2a1b2c3d4e5f60742';
  const CUSTOMER = '64b7f0c2a1b2c3d4e5f60741';
  const stopped = { userId: CUSTOMER, status: 'pending', riderId: null, riderSearchStatus: 'stopped' };

  it('resumes the same job: stopped -> active, guarded, with its own event, no new job', async () => {
    db.booking.findUnique.mockResolvedValue(stopped);
    withEvent.mockResolvedValue(1);
    db.booking.updateMany.mockResolvedValue({ count: 0 }); // first search step: lock not taken
    db.booking.findUniqueOrThrow.mockResolvedValue({ id: BOOKING, riderSearchStatus: 'active' });

    const result = await bookingServices.retryRiderSearch(BOOKING, CUSTOMER);

    expect(result).toMatchObject({ id: BOOKING, riderSearchStatus: 'active' });
    const [where, data, event] = withEvent.mock.calls[0];
    expect(where).toMatchObject({ id: BOOKING, userId: CUSTOMER, status: 'pending', riderSearchStatus: 'stopped' });
    expect(data.riderSearchStatus).toBe('active');
    // Price, payment and the matching window are not touched.
    expect(Object.keys(data).sort()).toEqual(['nextRiderSearchAt', 'riderSearchLockUntil', 'riderSearchStatus']);
    expect(event.type).toBe(JOB_EVENT.searchResumed);
  });

  it('a search that changed in between answers 409', async () => {
    db.booking.findUnique.mockResolvedValue(stopped);
    withEvent.mockResolvedValue(0);
    await expect(bookingServices.retryRiderSearch(BOOKING, CUSTOMER)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("another customer's stopped job is not resumed", async () => {
    db.booking.findUnique.mockResolvedValue(stopped);
    await expect(bookingServices.retryRiderSearch(BOOKING, 'someone-else')).rejects.toMatchObject({ statusCode: 404 });
    expect(withEvent).not.toHaveBeenCalled();
  });
});
