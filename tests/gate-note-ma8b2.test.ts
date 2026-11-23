// MA-8b2 (CD-105, CD-106): optional "Directions for the rider" (gateNote) on
// bookings and saved places; saved place type 'other'. The note is private:
// customer and assigned rider only, never in offers or open-job rows.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    user: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
    booking: { findMany: jest.fn(), findUnique: jest.fn(), aggregateRaw: jest.fn(), count: jest.fn(), updateMany: jest.fn() },
    jobOffer: { findMany: jest.fn() },
    jobQuote: { findUnique: jest.fn(), findFirst: jest.fn() },
    rating: { aggregate: jest.fn(), count: jest.fn() },
    wallet: { findMany: jest.fn() },
    ledgerAccount: { findMany: jest.fn() },
    paymentAllocation: { groupBy: jest.fn(), findUnique: jest.fn() },
    systemSetting: { findMany: jest.fn() },
    jobEvent: { findMany: jest.fn() },
    savedPlace: { create: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
  };
  return { __esModule: true, default: db };
});

jest.mock('@app/modules/dispatch/dispatch.offers.service', () => ({
  ...jest.requireActual('@app/modules/dispatch/dispatch.offers.service'),
  createOffersForJob: jest.fn(),
}));

import prisma from '@app/shared/prisma';
import * as offersModule from '@app/modules/dispatch/dispatch.offers.service';
import { bookingServices } from '@app/modules/bookings/booking.service';
import { bookingValidations as BookingValidation } from '@app/modules/bookings/booking.validation';
import { savedPlaceValidation } from '@app/modules/savedPlaces/savedPlace.validation';
import { savedPlaceService } from '@app/modules/savedPlaces/savedPlace.service';
import { clearSettingsCache } from '@app/modules/settings/settings.service';

const db = prisma as any;
const ZONE = '64b7f0c2a1b2c3d4e5f60900';
const RIDER = '64b7f0c2a1b2c3d4e5f60802';
const OTHER_RIDER = '64b7f0c2a1b2c3d4e5f60803';
const CUSTOMER = '64b7f0c2a1b2c3d4e5f60801';
const BOOKING = '64b7f0c2a1b2c3d4e5f60804';
const PLACE = '64b7f0c2a1b2c3d4e5f60807';
const NOTE = 'Blue gate, ring twice';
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

const bookingBody = (extra: Record<string, unknown>) => ({
  body: {
    wasteCategory: 'general', bagCount: 1, pickupLatitude: 5.6, pickupLongitude: -0.2,
    pickupAddress: 'Spintex Rd, Accra', paymentMethod: 'cash', ...extra,
  },
});
const placeBody = (extra: Record<string, unknown>) => ({
  body: {
    placeType: 'home', placeTitle: 'Home', placeName: 'Home', address: 'Spintex Rd',
    latitude: 5.6, longitude: -0.2, ...extra,
  },
});

beforeEach(() => {
  jest.resetAllMocks();
  clearSettingsCache();
  db.systemSetting.findMany.mockResolvedValue([]);
  db.booking.findMany.mockResolvedValue([]);
  db.wallet.findMany.mockResolvedValue([]);
  db.ledgerAccount.findMany.mockResolvedValue([]);
  db.paymentAllocation.groupBy.mockResolvedValue([]);
  db.paymentAllocation.findUnique.mockResolvedValue(null);
  db.rating.aggregate.mockResolvedValue({ _avg: { rating: 4 }, _count: { rating: 1 } });
  db.rating.count.mockResolvedValue(0);
  db.booking.count.mockResolvedValue(1);
  db.jobQuote.findUnique.mockResolvedValue(null);
  db.jobEvent.findMany.mockResolvedValue([]);
});

describe('validation', () => {
  it('booking: trims the note, blank becomes null, omitted stays undefined', async () => {
    const schema = BookingValidation.createBookingZodSchema;
    expect((await schema.parseAsync(bookingBody({ gateNote: `  ${NOTE}  ` }))).body.gateNote).toBe(NOTE);
    expect((await schema.parseAsync(bookingBody({ gateNote: '   ' }))).body.gateNote).toBeNull();
    expect((await schema.parseAsync(bookingBody({}))).body.gateNote).toBeUndefined();
  });

  it('booking and saved place: at most 300 characters', async () => {
    await expect(
      BookingValidation.createBookingZodSchema.parseAsync(bookingBody({ gateNote: 'x'.repeat(301) })),
    ).rejects.toBeDefined();
    await expect(
      BookingValidation.createBookingZodSchema.parseAsync(bookingBody({ gateNote: 'x'.repeat(300) })),
    ).resolves.toBeDefined();
    await expect(
      savedPlaceValidation.createSavedPlaceZodSchema.parseAsync(placeBody({ gateNote: 'x'.repeat(301) })),
    ).rejects.toBeDefined();
  });

  it("saved place: accepts type 'other' and a gate note; rejects unknown types", async () => {
    const parsed = await savedPlaceValidation.createSavedPlaceZodSchema.parseAsync(
      placeBody({ placeType: 'other', gateNote: NOTE }),
    );
    expect(parsed.body).toMatchObject({ placeType: 'other', gateNote: NOTE });
    await expect(
      savedPlaceValidation.updateSavedPlaceZodSchema.parseAsync({ body: { placeType: 'other', gateNote: '' } }),
    ).resolves.toMatchObject({ body: { placeType: 'other', gateNote: null } });
    await expect(
      savedPlaceValidation.createSavedPlaceZodSchema.parseAsync(placeBody({ placeType: 'castle' })),
    ).rejects.toBeDefined();
  });
});

describe('saved place service', () => {
  it('stores the note on create; update clears it with null and leaves it when omitted', async () => {
    db.user.findUnique.mockResolvedValue({ id: CUSTOMER });
    db.savedPlace.create.mockImplementation(async ({ data }: any) => ({ id: PLACE, ...data }));
    const created = await savedPlaceService.createSavedPlace(CUSTOMER, {
      placeType: 'other', placeTitle: 'Spintex Rd', placeName: 'Spintex Rd', address: 'Spintex Rd, Accra',
      latitude: 5.6, longitude: -0.2, gateNote: NOTE,
    });
    expect(created).toMatchObject({ placeType: 'other', gateNote: NOTE });

    db.savedPlace.findFirst.mockResolvedValue({ id: PLACE, userId: CUSTOMER });
    db.savedPlace.update.mockResolvedValue({});
    await savedPlaceService.updateSavedPlace(CUSTOMER, PLACE, { placeTitle: 'Gran' });
    expect(db.savedPlace.update.mock.calls[0][0].data).not.toHaveProperty('gateNote');
    await savedPlaceService.updateSavedPlace(CUSTOMER, PLACE, { gateNote: null });
    expect(db.savedPlace.update.mock.calls[1][0].data).toEqual({ gateNote: null });
  });
});

describe('privacy', () => {
  it('the offer payload (offer.created / booking:new / notification) has no gate note', async () => {
    const createOffersForJob = offersModule.createOffersForJob as jest.Mock;
    createOffersForJob.mockResolvedValue({ status: 'aborted' });
    db.booking.updateMany.mockResolvedValue({ count: 1 });
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING, userId: CUSTOMER, riderId: null, status: 'pending', gateNote: NOTE,
      riderSearchStatus: 'active', riderSearchCycle: 1, notifiedRiderIds: [],
      riderSearchStartedAt: new Date(), riderSearchExpiresAt: new Date(Date.now() + 3_600_000),
      pricePesewas: 4000, paymentMethod: 'cash', bagCount: 1,
      user: { id: CUSTOMER, name: 'Ama', profilePicture: null },
    });
    await bookingServices.processRiderSearch(BOOKING);
    expect(createOffersForJob).toHaveBeenCalled();
    const payload = createOffersForJob.mock.calls[0][1];
    expect(payload).not.toHaveProperty('gateNote');
    expect(JSON.stringify(payload)).not.toContain(NOTE);
  });

  it('/bookings/available rows have no gate note (not projected, not mapped)', async () => {
    db.user.findUnique.mockResolvedValue(riderRow);
    db.user.findFirst.mockResolvedValue(riderRow);
    db.jobOffer.findMany.mockResolvedValue([
      { id: 'o1', bookingId: BOOKING, expiresAt: new Date(Date.now() + 30_000), timeoutSeconds: 30 },
    ]);
    db.booking.aggregateRaw.mockResolvedValue([
      { _id: { $oid: BOOKING }, userId: { $oid: CUSTOMER }, gateNote: NOTE,
        pickupLocation: { type: 'Point', coordinates: [-0.19, 5.61] },
        pricePesewas: 4000, bagCount: 1, status: 'pending' },
    ]);
    const res = await bookingServices.getAvailableBookingsForRider(RIDER, {
      page: 1, limit: 10, status: 'pending',
    } as never);
    expect(res.bookings).toHaveLength(1);
    expect(JSON.stringify(res.bookings)).not.toContain(NOTE);
    const pipeline = db.booking.aggregateRaw.mock.calls[0][0].pipeline as any[];
    const project = pipeline.find(stage => stage.$project)?.$project;
    expect(project).toBeDefined();
    expect(project).not.toHaveProperty('gateNote');
  });

  const assignedBooking = () => ({
    id: BOOKING, userId: CUSTOMER, riderId: RIDER, status: 'accepted', gateNote: NOTE,
    user: { id: CUSTOMER, name: 'Ama' }, rider: { id: RIDER, name: 'Kofi' },
    paymentMethod: 'cash', isPaid: false, isPaidByCustomer: false, pricePesewas: 4000,
  });

  it('the assigned rider and the customer see the gate note on GET /bookings/:id', async () => {
    db.booking.findUnique.mockResolvedValue(assignedBooking());
    const asRider: any = await bookingServices.getBookingById(BOOKING, RIDER);
    expect(asRider.gateNote).toBe(NOTE);
    const asCustomer: any = await bookingServices.getBookingById(BOOKING, CUSTOMER);
    expect(asCustomer.gateNote).toBe(NOTE);
  });

  it('any other rider (offered or previous) is refused', async () => {
    db.booking.findUnique.mockResolvedValue(assignedBooking());
    await expect(bookingServices.getBookingById(BOOKING, OTHER_RIDER)).rejects.toMatchObject({
      statusCode: 403,
    });
  });
});
