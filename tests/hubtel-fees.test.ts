// P1-MON-HUB5: Hubtel's published fee schedule as an estimate
// (https://explore.hubtel.com/legal/service-fees/, read 2026-12-01).
import {
  HUBTEL_FEES_READ_ON,
  hubtelFeeChannelOf,
  hubtelFeePesewas,
} from '../src/app/utils/hubtelFees';
import { payoutFeeEstimatePesewas } from '../src/app/modules/payments/hubtel.balance';
import { checkoutFigures, momoCustomerFeePesewas } from '../src/app/modules/payments/payment.fee';
import { SETTINGS, governanceOf } from '../src/app/modules/settings/settings.constants';

const send = (channel: unknown, pesewas: number) => hubtelFeePesewas('send', channel, pesewas);
const consumer = (channel: unknown, pesewas: number) => hubtelFeePesewas('receive_consumer', channel, pesewas);
const business = (channel: unknown, pesewas: number) => hubtelFeePesewas('receive_business', channel, pesewas);

describe('Send Money table', () => {
  it.each(['mtn-gh', 'tigo-gh', 'bank', 'vodafone-gh'])('band edges below the top band are the same for %s', ch => {
    expect(send(ch, 1)).toBe(1); // 0.01
    expect(send(ch, 100)).toBe(1); // 1.00
    expect(send(ch, 101)).toBe(10); // 1.01
    expect(send(ch, 1_000)).toBe(10); // 10.00
    expect(send(ch, 1_001)).toBe(50); // 10.01
    expect(send(ch, 5_000)).toBe(50); // 50.00
    expect(send(ch, 5_001)).toBe(50); // 50.01 -> 1% = 50.01 -> 50
    expect(send(ch, 50_000)).toBe(500); // 500.00 -> 1%
    expect(send(ch, 50_001)).toBe(500); // 500.01 -> flat 5.00
    expect(send(ch, 100_000)).toBe(500); // 1000.00
  });

  it('top band: 10.00, Telecel 17.50', () => {
    for (const ch of ['mtn-gh', 'tigo-gh', 'bank']) {
      expect(send(ch, 100_001)).toBe(1_000); // 1000.01
      expect(send(ch, 3_000_000)).toBe(1_000); // 30000.00
    }
    expect(send('vodafone-gh', 100_000)).toBe(500);
    expect(send('vodafone-gh', 100_001)).toBe(1_750);
    expect(send('telecel', 3_000_000)).toBe(1_750);
  });

  it('a GHS 20 payout is estimated at 0.50 (the sandbox answered 0.20)', () => {
    expect(send('mtn-gh', 2_000)).toBe(50);
  });

  it('percent band rounds half-up to the pesewa', () => {
    expect(send('mtn-gh', 5_049)).toBe(50); // 50.49 -> 50
    expect(send('mtn-gh', 5_050)).toBe(51); // 50.50 -> 51
    expect(send('mtn-gh', 5_149)).toBe(51); // 51.49 -> 51
    expect(send('mtn-gh', 5_150)).toBe(52); // 51.50 -> 52
    expect(send('mtn-gh', 12_345)).toBe(123); // 123.45 -> 123
  });

  it('zero costs nothing; above the last band the top band is used; non-integers are rejected', () => {
    expect(send('mtn-gh', 0)).toBe(0);
    expect(send('mtn-gh', 3_000_001)).toBe(1_000);
    expect(send('vodafone-gh', 5_000_000)).toBe(1_750);
    expect(() => send('mtn-gh', 20.5)).toThrow();
    expect(() => send('mtn-gh', Number.NaN)).toThrow();
  });
});

describe('Receive Money, consumer pays', () => {
  it('MTN band edges: 1% up to 2000.00, then 20.00', () => {
    expect(consumer('mtn-gh', 100)).toBe(1);
    expect(consumer('mtn-gh', 101)).toBe(10);
    expect(consumer('mtn-gh', 1_000)).toBe(10);
    expect(consumer('mtn-gh', 1_001)).toBe(50);
    expect(consumer('mtn-gh', 5_000)).toBe(50);
    expect(consumer('mtn-gh', 5_001)).toBe(50);
    expect(consumer('mtn-gh', 100_000)).toBe(1_000); // 1000.00 -> 1%
    expect(consumer('mtn-gh', 100_001)).toBe(1_000); // still 1%
    expect(consumer('mtn-gh', 200_000)).toBe(2_000); // 2000.00 -> 1%
    expect(consumer('mtn-gh', 200_001)).toBe(2_000); // flat 20.00
    expect(consumer('mtn-gh', 10_000_000)).toBe(2_000);
  });

  it.each(['vodafone-gh', 'tigo-gh', 'g-money', 'ghqr'])('%s: 1% up to 1000.00, then 10.00', ch => {
    expect(consumer(ch, 100)).toBe(1);
    expect(consumer(ch, 101)).toBe(10);
    expect(consumer(ch, 1_001)).toBe(50);
    expect(consumer(ch, 5_000)).toBe(50);
    expect(consumer(ch, 50_000)).toBe(500);
    expect(consumer(ch, 100_000)).toBe(1_000); // 1000.00 -> 1%
    expect(consumer(ch, 100_001)).toBe(1_000); // flat 10.00
    expect(consumer(ch, 150_000)).toBe(1_000); // MTN would be 15.00
  });

  it('card-not-present: 1% of any amount, half-up', () => {
    expect(consumer('cardnotpresent-visa', 4_800)).toBe(48);
    expect(consumer('mastercard', 150)).toBe(2); // 1.5 -> 2
    expect(consumer('visa', 149)).toBe(1); // 1.49 -> 1
    expect(consumer('card', 49)).toBe(0);
  });

  it('an unknown channel uses the MTN table', () => {
    for (const ch of [undefined, null, '', 'hubtel', 'momo', 42]) {
      expect(consumer(ch, 150_000)).toBe(consumer('mtn-gh', 150_000));
      expect(consumer(ch, 150_000)).toBe(1_500);
      expect(consumer(ch, 4_800)).toBe(50);
    }
  });
});

describe('Receive Money, business pays', () => {
  it('MTN 1.95%, Telecel 1.95%, AT 2.5%, card 1.95%; unknown = MTN', () => {
    expect(business('mtn-gh', 4_000)).toBe(78);
    expect(business('vodafone-gh', 4_000)).toBe(78);
    expect(business('tigo-gh', 4_000)).toBe(100);
    expect(business('visa', 4_000)).toBe(78);
    expect(business(undefined, 4_000)).toBe(78);
    expect(business('ghqr', 4_000)).toBe(78);
    expect(business('mtn-gh', 1_000)).toBe(20); // 19.5 -> 20
    expect(business('mtn-gh', 100)).toBe(2); // 1.95 -> 2
  });
});

describe('channel names', () => {
  it('maps the names used by the code and by Hubtel', () => {
    expect(hubtelFeeChannelOf('mtn-gh')).toBe('mtn');
    expect(hubtelFeeChannelOf('vodafone-gh')).toBe('telecel');
    expect(hubtelFeeChannelOf('Telecel-GH')).toBe('telecel');
    expect(hubtelFeeChannelOf('tigo-gh')).toBe('at');
    expect(hubtelFeeChannelOf('airteltigo')).toBe('at');
    expect(hubtelFeeChannelOf('cardnotpresent-mastercard')).toBe('card');
    expect(hubtelFeeChannelOf('hubtel')).toBeNull();
    expect(hubtelFeeChannelOf(undefined)).toBeNull();
    expect(HUBTEL_FEES_READ_ON).toBe('2026-12-01');
  });
});

describe('where the table is used', () => {
  it('checkout estimate: consumer-pays table, MTN when the channel is unknown; total = price + fee', () => {
    expect(momoCustomerFeePesewas(4_800)).toBe(50);
    expect(momoCustomerFeePesewas(150_000)).toBe(1_500);
    expect(momoCustomerFeePesewas(150_000, 'vodafone-gh')).toBe(1_000);
    expect(momoCustomerFeePesewas(0)).toBe(0);
    expect(() => momoCustomerFeePesewas(40.5)).toThrow();
    expect(() => momoCustomerFeePesewas(-1)).toThrow();
    expect(checkoutFigures(4_000)).toEqual({
      pricePesewas: 4_000,
      feePesewas: 50,
      totalPesewas: 4_050,
      feeProvisional: true,
      currency: 'GHS',
    });
  });

  it('balance pre-check estimate: send table; an unknown channel takes the dearer table', () => {
    expect(payoutFeeEstimatePesewas(2_000, 'mtn-gh')).toBe(50);
    expect(payoutFeeEstimatePesewas(200_000, 'mtn-gh')).toBe(1_000);
    expect(payoutFeeEstimatePesewas(200_000, 'vodafone-gh')).toBe(1_750);
    expect(payoutFeeEstimatePesewas(200_000)).toBe(1_750);
    expect(payoutFeeEstimatePesewas(200_000, null)).toBe(1_750);
    expect(payoutFeeEstimatePesewas(200_000, 'hubtel')).toBe(1_750); // not recognised
    expect(payoutFeeEstimatePesewas(2_000)).toBe(50);
  });

  it('settings: the pre-check can be switched back; the old checkout key is deprecated', () => {
    const src = SETTINGS['payout.balanceCheck.feeSource'];
    expect(src.default).toBe('hubtel_table');
    expect(src.schema.safeParse('basis_points').success).toBe(true);
    expect(src.schema.safeParse('other').success).toBe(false);
    expect(governanceOf('payout.balanceCheck.feeSource')).toBe('money');
    expect(SETTINGS['payments.momoCustomerFeeBasisPoints'].description).toMatch(/^DEPRECATED/);
  });
});
