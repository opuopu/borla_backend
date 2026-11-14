// Hubtel callbacks (2026-11-14 answers): not signed; failed checkout sample is
// a flat object, success callbacks wrap the same fields in Data.
import { hubtelCallbackRefs } from '../src/app/modules/payments/payment.callback';

describe('hubtelCallbackRefs', () => {
  it('reads Hubtel\'s flat failed-callback sample', () => {
    const r = hubtelCallbackRefs({
      Amount: 1.01,
      Status: 'Failed',
      CheckoutId: 'f1ec81afb75444f9b651583afdb15dc6',
      Description: 'Transaction Failed',
      PaymentDetails: { Channel: 'mtn-gh', PaymentType: 'mobilemoney', MobileMoneyNumber: '233000000000' },
      SalesInvoiceId: '2165a7b342a840f9a7cd8ca8e4df23d6',
      ClientReference: '62A4024A18393986',
      CustomerPhoneNumber: '233000000000',
    });
    expect(r).toMatchObject({
      status: 'Failed',
      clientReference: '62A4024A18393986',
      checkoutId: 'f1ec81afb75444f9b651583afdb15dc6',
      message: 'Transaction Failed',
    });
    expect(r.responseCode).toBeUndefined();
  });

  it('reads the Data-wrapped shape and camelCase refund callbacks', () => {
    expect(
      hubtelCallbackRefs({ ResponseCode: '0000', Status: 'Success', Data: { ClientReference: 'ref-1', CheckoutId: 'c1' } }),
    ).toMatchObject({ responseCode: '0000', status: 'Success', clientReference: 'ref-1', checkoutId: 'c1' });
    expect(hubtelCallbackRefs({ responseCode: '0001', data: { orderId: 'o1' } })).toMatchObject({
      responseCode: '0001',
      orderId: 'o1',
    });
  });

  it('ignores junk bodies', () => {
    expect(hubtelCallbackRefs(undefined)).toEqual({});
    expect(hubtelCallbackRefs({ Data: [1], ClientReference: '  ' }).clientReference).toBeUndefined();
  });
});
