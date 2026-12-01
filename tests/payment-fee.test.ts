// MA-1y item 2 (CD-50): MoMo fee on top is a display estimate only.
// P1-MON-HUB5: the estimate is Hubtel's published consumer-pays table (MTN
// table when the channel is unknown); band edges are in hubtel-fees.test.ts.
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(), get: jest.fn() } }));
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    $runCommandRaw: jest.fn(),
    booking: { findUnique: jest.fn() },
    transaction: { create: jest.fn(), update: jest.fn(), updateMany: jest.fn(), findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
  },
}));

import axios from 'axios';
import prisma from '@app/shared/prisma';
import { paymentServices } from '../src/app/modules/payments/payment.service';
import { checkoutFigures, momoCustomerFeePesewas } from '../src/app/modules/payments/payment.fee';
import { SETTINGS, governanceOf } from '../src/app/modules/settings/settings.constants';
import { splitJobPrice } from '../src/app/utils/money';

const db = prisma as unknown as {
  booking: { findUnique: jest.Mock };
  transaction: { create: jest.Mock };
};
const post = axios.post as jest.Mock;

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
  it('flat bands, then 1% rounded half-up to the pesewa', () => {
    expect(momoCustomerFeePesewas(4_000)).toBe(50); // 10.01-50.00 -> 0.50
    expect(momoCustomerFeePesewas(5_050)).toBe(51); // 50.50 -> 51
    expect(momoCustomerFeePesewas(5_049)).toBe(50); // 50.49 -> 50
    expect(momoCustomerFeePesewas(0)).toBe(0);
  });
  it('rejects non-integer inputs', () => {
    expect(() => momoCustomerFeePesewas(40.5)).toThrow();
  });
  it('total = price + fee, an estimate, GHS', () => {
    expect(checkoutFigures(12_000)).toEqual({
      pricePesewas: 12_000,
      feePesewas: 120,
      totalPesewas: 12_120,
      feeProvisional: true,
      currency: 'GHS',
    });
  });
});

describe('setting', () => {
  it('the deprecated basis-points key keeps its schema and governance (no longer read)', () => {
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
    const res = await paymentServices.initiateBookingPayment(booking.id, USER);
    const ref = post.mock.calls[0][1].clientReference;
    expect(res).toEqual({
      checkoutUrl: 'https://pay.example/x',
      clientReference: ref,
      // E2E-7: the URLs given to Hubtel, so the app closes its WebView on them.
      returnUrls: {
        success: expect.stringMatching(/\/booking\/success$/),
        failed: expect.stringMatching(/\/booking\/failed$/),
      },
      pricePesewas: 4_000,
      feePesewas: 50,
      totalPesewas: 4_050,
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
    db.booking.findUnique.mockResolvedValue({
      ...booking, price: 48, pricePesewas: 4_800, subtotalPesewas: 4_000,
      vatPesewas: 600, nhilPesewas: 100, getFundPesewas: 100, taxPesewas: 800,
    });
    const res = await paymentServices.initiateBookingPayment(booking.id, USER);
    expect(res).toMatchObject({
      pricePesewas: 4_800,
      feePesewas: 50,
      totalPesewas: 4_850,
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
    const a = await paymentServices.initiateBookingPayment(booking.id, USER);
    const b = await paymentServices.initiateBookingPayment(booking.id, USER);
    const pick = (r: typeof a) => [r.pricePesewas, r.feePesewas, r.totalPesewas];
    expect(pick(b)).toEqual(pick(a));
  });
});
