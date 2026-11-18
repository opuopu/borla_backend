// MA-1b: the bag app creates a booking with `bagCount` only; the legacy
// bin/kg fields are optional and one of bagCount/binQuantity is required.
import { bookingValidations } from '../src/app/modules/bookings/booking.validation';

const schema = bookingValidations.createBookingZodSchema;
const base = {
  wasteCategory: 'general',
  pickupLatitude: '5.6',
  pickupLongitude: '-0.18',
  pickupAddress: 'Adenta, Accra',
  paymentMethod: 'cash',
};

describe('create booking validation (bags)', () => {
  it('accepts bagCount without binSize, binQuantity or wasteSize', () => {
    const res = schema.safeParse({ body: { ...base, bagCount: '3' } });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.body.bagCount).toBe(3);
      expect(res.data.body.wasteSize).toBeUndefined();
      expect(res.data.body.binSize).toBeUndefined();
    }
  });

  it('still accepts the legacy Flutter body', () => {
    const res = schema.safeParse({
      body: { ...base, binSize: 'Large', binQuantity: '2', wasteSize: '20' },
    });
    expect(res.success).toBe(true);
  });

  it('refuses a body with neither bagCount nor binQuantity', () => {
    const res = schema.safeParse({ body: { ...base, wasteSize: '13' } });
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.issues.some(i => i.path.join('.') === 'body.bagCount')).toBe(true);
    }
  });
});
