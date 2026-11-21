// MA-5d2: an emergency alert is never blocked by a missing photo or description;
// optional category is an enum and an optional bookingId must be the reporter's own job.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    user: { findUnique: jest.fn() },
    booking: { findUnique: jest.fn() },
    emergencySupport: { create: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/supportCases/supportCase.safety', () => ({
  openFromEmergency: jest.fn().mockResolvedValue({ id: 'case-1' }),
  reviewRequired: jest.fn(),
}));

import prisma from '@app/shared/prisma';
import { openFromEmergency } from '@app/modules/supportCases/supportCase.safety';
import { emergencySupportValidations } from '@app/modules/emergencySupport/emergencySupport.validation';
import { emergencySupportServices } from '@app/modules/emergencySupport/emergencySupport.service';

const db = prisma as any;
const id = (n: number) => String(n).padStart(24, '0');
const ME = id(1);
const OTHER = id(2);
const BOOKING = id(50);
const location = JSON.stringify({ type: 'Point', coordinates: [-0.19, 5.6] });
const schema = emergencySupportValidations.createEmergencySupportZodSchema;

beforeEach(() => {
  jest.clearAllMocks();
  db.user.findUnique.mockResolvedValue({
    name: 'Ama',
    email: null,
    phoneNumber: '+233200000000',
    role: 'user',
    zoneId: null,
  });
  db.emergencySupport.create.mockImplementation(({ data }: any) =>
    Promise.resolve({ id: id(70), ...data }),
  );
});

describe('emergency submit validation', () => {
  it('accepts a submit with only a location (no photo, no description)', async () => {
    const r = await schema.safeParseAsync({ body: { location }, files: [] });
    expect(r.success).toBe(true);
    const r2 = await schema.safeParseAsync({ body: { location } });
    expect(r2.success).toBe(true);
  });

  it('still requires the location', async () => {
    const r = await schema.safeParseAsync({ body: {}, files: [] });
    expect(r.success).toBe(false);
  });

  it('rejects an unknown category', async () => {
    const r = await schema.safeParseAsync({
      body: { location, category: 'fire' },
    });
    expect(r.success).toBe(false);
    const ok = await schema.safeParseAsync({
      body: { location, category: 'unsafe_driving', bookingId: BOOKING },
    });
    expect(ok.success).toBe(true);
  });
});

describe('emergency submit service', () => {
  const base = {
    location: { type: 'Point' as const, coordinates: [-0.19, 5.6] as [number, number] },
    images: [],
  };

  it('stores a report without description as an empty string', async () => {
    const r: any = await emergencySupportServices.createEmergencySupport(ME, base);
    expect(db.emergencySupport.create.mock.calls[0][0].data.description).toBe('');
    expect(r.caseId).toBe('case-1');
  });

  it('rejects a bookingId the reporter is not part of with 403', async () => {
    db.booking.findUnique.mockResolvedValue({ userId: OTHER, riderId: id(3) });
    await expect(
      emergencySupportServices.createEmergencySupport(ME, { ...base, bookingId: BOOKING }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'EMERGENCY_BOOKING_NOT_OWNED' });
    expect(db.emergencySupport.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown bookingId with 403', async () => {
    db.booking.findUnique.mockResolvedValue(null);
    await expect(
      emergencySupportServices.createEmergencySupport(ME, { ...base, bookingId: BOOKING }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('accepts the customer or the assigned rider of the booking and links it', async () => {
    db.booking.findUnique.mockResolvedValue({ userId: ME, riderId: OTHER });
    await emergencySupportServices.createEmergencySupport(ME, {
      ...base,
      bookingId: BOOKING,
      category: 'accident',
    });
    expect(db.emergencySupport.create.mock.calls[0][0].data).toMatchObject({
      bookingId: BOOKING,
      category: 'accident',
    });
    expect(openFromEmergency).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: BOOKING }),
      expect.anything(),
    );

    db.booking.findUnique.mockResolvedValue({ userId: OTHER, riderId: ME });
    await expect(
      emergencySupportServices.createEmergencySupport(ME, { ...base, bookingId: BOOKING }),
    ).resolves.toBeTruthy();
  });
});
