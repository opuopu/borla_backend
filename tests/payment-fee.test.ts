// MA-1y item 2 (CD-50, provisional): MoMo fee on top is a display estimate only.
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    $runCommandRaw: jest.fn(),
    booking: { findUnique: jest.fn() },
    transaction: { create: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
  },
}));
jest.mock('../src/app/modules/payments/payment.fee', () => ({
  ...jest.requireActual('../src/app/modules/payments/payment.fee'),
  momoCustomerFeeBasisPoints: jest.fn(),
}));

import axios from 'axios';
import prisma from '@app/shared/prisma';
import { paymentServices } from '../src/app/modules/payments/payment.service';
import {
  checkoutFigures,
  momoCustomerFeeBasisPoints,
  momoCustomerFeePesewas,
} from '../src/app/modules/payments/payment.fee';
import { SETTINGS, governanceOf } from '../src/app/modules/settings/settings.constants';
import { splitJobPrice } from '../src/app/utils/money';

const db = prisma as unknown as {
  booking: { findUnique: jest.Mock };
  transaction: { create: jest.Mock };
};
const post = axios.post as jest.Mock;
const feeBps = momoCustomerFeeBasisPoints as jest.Mock;

const USER = '64b7f0c2a1b2c3d4e5f60741';
const booking = {
  id: '64b7f0c2a1b2c3d4e5f60742',
  userId: USER,
  riderId: '64b7f0c2a1b2c3d4e5f60740',
  status: 'garbage_collected',
  isPaid: false,
  isPaidByCustomer: false,
  price: 40,
  wasteCategory: 'general',
};

beforeEach(() => {
  jest.clearAllMocks();
  post.mockResolvedValue({ data: { data: { checkoutUrl: 'https://pay.example/x', checkoutId: 'c1' } } });
  db.transaction.create.mockResolvedValue({ id: 'row1' });
  db.booking.findUnique.mockResolvedValue(booking);
});

describe('momoCustomerFeePesewas', () => {
  it('rounds half-up to the pesewa', () => {
    expect(momoCustomerFeePesewas(4_000, 175)).toBe(70); // 70.00
    expect(momoCustomerFeePesewas(50, 100)).toBe(1); // 0.5 -> 1
    expect(momoCustomerFeePesewas(49, 100)).toBe(0); // 0.49 -> 0
    expect(momoCustomerFeePesewas(150, 100)).toBe(2); // 1.5 -> 2
  });
  it('is zero at 0 bp and 10% at the 1000 bp maximum', () => {
    expect(momoCustomerFeePesewas(4_000, 0)).toBe(0);
    expect(momoCustomerFeePesewas(4_000, 1_000)).toBe(400);
    expect(momoCustomerFeePesewas(123_457, 1_000)).toBe(12_346);
  });
  it('rejects non-integer inputs', () => {
    expect(() => momoCustomerFeePesewas(40.5, 100)).toThrow();
    expect(() => momoCustomerFeePesewas(4_000, 1.5)).toThrow();
  });
  it('total = price + fee, provisional, GHS', () => {
    expect(checkoutFigures(4_000, 150)).toEqual({
      pricePesewas: 4_000,
      feePesewas: 60,
      totalPesewas: 4_060,
      feeProvisional: true,
      currency: 'GHS',
    });
  });
});

describe('setting', () => {
  it('defaults to 0, accepts 0..1000 and is money-governed', () => {
    const def = SETTINGS['payments.momoCustomerFeeBasisPoints'];
    expect(def.default).toBe(0);
    expect(def.schema.safeParse(1_000).success).toBe(true);
    expect(def.schema.safeParse(1_001).success).toBe(false);
    expect(def.schema.safeParse(-1).success).toBe(false);
    expect(def.schema.safeParse(1.5).success).toBe(false);
    expect(governanceOf('payments.momoCustomerFeeBasisPoints')).toBe('money');
  });
});

describe('POST /payments/initiate figures', () => {
  it('returns price, fee, total and the verify reference; Hubtel and the row get the job price only', async () => {
    feeBps.mockResolvedValue(200);
    const res = await paymentServices.initiateBookingPayment(booking.id, USER);
    const ref = post.mock.calls[0][1].clientReference;
    expect(res).toEqual({
      checkoutUrl: 'https://pay.example/x',
      clientReference: ref,
      pricePesewas: 4_000,
      feePesewas: 80,
      totalPesewas: 4_080,
      feeProvisional: true,
      currency: 'GHS',
      reused: false,
      // Legacy job (no stored tax lines): price shown as the subtotal, no tax.
      priceBreakdown: {
        subtotalPesewas: 4_000, vatPesewas: 0, nhilPesewas: 0, getFundPesewas: 0,
        taxPesewas: 0, totalPesewas: 4_000,
      },
    });
    // /payments/verify/:clientReference looks the row up by `reference`.
    expect(db.transaction.create.mock.calls[0][0].data.reference).toBe(ref);
    // The fee never reaches Hubtel or the settlement amount.
    expect(post.mock.calls[0][1].totalAmount).toBe(40);
    expect(db.transaction.create.mock.calls[0][0].data.amountPesewas).toBe(4_000);
    // Commission and rider share come from the job price, not the total.
    const split = splitJobPrice(res.pricePesewas, 2_500);
    expect(split).toEqual(splitJobPrice(4_000, 2_500));
    expect(split.commissionPesewas + split.riderSharePesewas).toBe(4_000);
  });

  it('P1-TAX-1: tax-on-top job charges subtotal + tax; the fee is on top and untaxed', async () => {
    feeBps.mockResolvedValue(200);
    db.booking.findUnique.mockResolvedValue({
      ...booking, price: 48, pricePesewas: 4_800, subtotalPesewas: 4_000,
      vatPesewas: 600, nhilPesewas: 100, getFundPesewas: 100, taxPesewas: 800,
    });
    const res = await paymentServices.initiateBookingPayment(booking.id, USER);
    expect(res).toMatchObject({
      pricePesewas: 4_800,
      feePesewas: 96,
      totalPesewas: 4_896,
      priceBreakdown: {
        subtotalPesewas: 4_000, vatPesewas: 600, nhilPesewas: 100, getFundPesewas: 100,
        taxPesewas: 800, totalPesewas: 4_800,
      },
    });
    // Hubtel and the settlement row get subtotal + tax, never the fee.
    expect(post.mock.calls[0][1].totalAmount).toBe(48);
    expect(db.transaction.create.mock.calls[0][0].data.amountPesewas).toBe(4_800);
  });

  it('a repeat initiate for the same booking returns the same figures', async () => {
    feeBps.mockResolvedValue(175);
    const a = await paymentServices.initiateBookingPayment(booking.id, USER);
    const b = await paymentServices.initiateBookingPayment(booking.id, USER);
    const pick = (r: typeof a) => [r.pricePesewas, r.feePesewas, r.totalPesewas];
    expect(pick(b)).toEqual(pick(a));
  });
});
