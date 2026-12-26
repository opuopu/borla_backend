// MA-1z: public rider view on my-bookings / booking detail, booking-scoped chat,
// chat closed after the job is final, open/scheduled filters, unread count.
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    userBlock: { findMany: jest.fn().mockResolvedValue([]) },
    booking: { findMany: jest.fn(), count: jest.fn(), findUnique: jest.fn() },
    rating: { aggregate: jest.fn(), count: jest.fn().mockResolvedValue(0) },
    jobEvent: { findMany: jest.fn().mockResolvedValue([]) },
    chat: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    messages: {
      findMany: jest.fn(),
      count: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
      findUnique: jest.fn(),
    },
    images: { create: jest.fn() },
  },
}));

import prisma from '@app/shared/prisma';
import { bookingServices } from '@app/modules/bookings/booking.service';
import { messageServices } from '@app/modules/messages/message.service';
import { bookingMessageScope } from '@app/modules/messages/message.scope';
import {
  OPEN_BOOKING_STATUSES,
  toPublicRider,
} from '@app/modules/bookings/booking.publicRider';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

const CUSTOMER = '64b7f0c2a1b2c3d4e5f60801';
const RIDER = '64b7f0c2a1b2c3d4e5f60802';
const STRANGER = '64b7f0c2a1b2c3d4e5f60803';
const BOOKING = '64b7f0c2a1b2c3d4e5f60804';
const CHAT = '64b7f0c2a1b2c3d4e5f60805';

const riderRow = {
  id: RIDER,
  name: 'Kofi',
  profilePicture: '/p.png',
  phoneNumber: '+233200000000',
  vehicleType: 'tricycle',
  location: { type: 'Point', coordinates: [0, 5] },
  locationName: 'Adenta',
  email: 'rider@example.test',
  password: 'hash',
};

beforeEach(() => {
  jest.clearAllMocks();
  db.rating.aggregate.mockResolvedValue({ _avg: { rating: 4.5 }, _count: { rating: 2 } });
  db.booking.count.mockResolvedValue(1);
});

describe('public rider view', () => {
  it('never exposes email or account fields; phone/location only while open', () => {
    const open = toPublicRider(riderRow, 'accepted') as Record<string, unknown>;
    expect(open).not.toHaveProperty('email');
    expect(open).not.toHaveProperty('password');
    expect(open.phoneNumber).toBe(riderRow.phoneNumber);
    expect(open.vehicleType).toBe('tricycle');

    const done = toPublicRider(riderRow, 'completed') as Record<string, unknown>;
    expect(done).not.toHaveProperty('email');
    expect(done).not.toHaveProperty('phoneNumber');
    expect(done).not.toHaveProperty('location');
    expect(done.name).toBe('Kofi');
  });

  it('my-bookings selects no rider email and returns the public view', async () => {
    db.booking.findMany.mockResolvedValue([
      { id: BOOKING, userId: CUSTOMER, riderId: RIDER, status: 'completed', rider: riderRow },
    ]);
    const result = await bookingServices.getMyBookings(CUSTOMER, { status: 'history' });
    const args = db.booking.findMany.mock.calls[0][0];
    expect(args.include.rider.select).not.toHaveProperty('email');
    const rider = result.bookings[0].rider as Record<string, unknown>;
    expect(rider).not.toHaveProperty('email');
    expect(rider).not.toHaveProperty('phoneNumber');
    expect(args.where).toEqual({ userId: CUSTOMER, status: { in: ['completed', 'cancelled'] } });
  });

  it('booking detail returns the public rider view', async () => {
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING, userId: CUSTOMER, riderId: RIDER, status: 'accepted', rider: riderRow,
    });
    const result = await bookingServices.getBookingById(BOOKING, CUSTOMER);
    expect(db.booking.findUnique.mock.calls[0][0].include.rider.select).not.toHaveProperty('email');
    expect(result.rider).not.toHaveProperty('email');
    expect((result.rider as Record<string, unknown>).phoneNumber).toBe(riderRow.phoneNumber);
  });
});

describe('my-bookings status filters', () => {
  beforeEach(() => db.booking.findMany.mockResolvedValue([]));

  it('open = every non-final status', async () => {
    await bookingServices.getMyBookings(CUSTOMER, { status: 'open' });
    const where = db.booking.findMany.mock.calls[0][0].where;
    expect(where.status.in).toEqual(OPEN_BOOKING_STATUSES);
    expect(where.status.in).toEqual(
      expect.arrayContaining(['in_progress', 'arrived_dropoff', 'awaiting_payment']),
    );
    expect(where.status.in).not.toContain('completed');
    expect(where.status.in).not.toContain('cancelled');
  });

  it('scheduled = isScheduled jobs not yet started; old keys still work', async () => {
    await bookingServices.getMyBookings(CUSTOMER, { status: 'scheduled' });
    expect(db.booking.findMany.mock.calls[0][0].where).toEqual({
      userId: CUSTOMER,
      isScheduled: true,
      status: { in: ['pending', 'accepted'] },
    });
    await bookingServices.getMyBookings(CUSTOMER, { status: 'pending' });
    expect(db.booking.findMany.mock.calls[1][0].where).toEqual({ userId: CUSTOMER, status: 'pending' });
  });
});

describe('booking-scoped chat', () => {
  const accepted = new Date('2026-11-10T10:00:00Z');
  const completed = new Date('2026-11-10T12:00:00Z');
  const booking = (status: string, extra: Record<string, unknown> = {}) => ({
    id: BOOKING,
    userId: CUSTOMER,
    riderId: RIDER,
    status,
    createdAt: new Date('2026-11-10T09:00:00Z'),
    acceptedAt: accepted,
    completedAt: null,
    cancelledAt: null,
    user: { id: CUSTOMER, name: 'Ama', profilePicture: null },
    rider: { id: RIDER, name: 'Kofi', profilePicture: null },
    ...extra,
  });

  it('scope: this booking id, or legacy rows inside accept..final window', () => {
    const where = bookingMessageScope(CHAT, booking('completed', { completedAt: completed }));
    expect(where).toEqual({
      chatId: CHAT,
      OR: [
        { bookingId: BOOKING },
        {
          OR: [{ bookingId: null }, { bookingId: { isSet: false } }],
          createdAt: { gte: accepted, lte: completed },
        },
      ],
    });
  });

  it('GET messages queries and marks seen only within the booking scope', async () => {
    db.booking.findUnique.mockResolvedValue(booking('completed', { completedAt: completed }));
    db.chat.findFirst.mockResolvedValue({ id: CHAT });
    db.messages.findMany.mockResolvedValue([{ id: 'm1' }]);
    db.messages.count.mockResolvedValue(1);
    db.messages.updateMany.mockResolvedValue({ count: 1 });

    await messageServices.getBookingMessages(CUSTOMER, BOOKING, {});
    const scope = bookingMessageScope(CHAT, booking('completed', { completedAt: completed }));
    expect(db.messages.findMany.mock.calls[0][0].where).toEqual(scope);
    expect(db.messages.count.mock.calls[0][0].where).toEqual(scope);
    expect(db.messages.updateMany.mock.calls[0][0].where).toEqual({
      AND: [scope, { receiverId: CUSTOMER, seen: false }],
    });
  });

  it('refuses a non-participant before revealing anything', async () => {
    db.booking.findUnique.mockResolvedValue(booking('cancelled', { riderId: null }));
    await expect(messageServices.getBookingMessages(STRANGER, BOOKING, {})).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it.each(['completed', 'cancelled'])('refuses a send when the booking is %s (409)', async status => {
    db.booking.findUnique.mockResolvedValue(booking(status));
    await expect(
      messageServices.sendMessage(CUSTOMER, { bookingId: BOOKING, text: 'hi' }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'BOOKING_CHAT_CLOSED' });
    expect(db.messages.create).not.toHaveBeenCalled();
  });

  it('stamps bookingId on new sends', async () => {
    db.booking.findUnique.mockResolvedValue(booking('accepted'));
    db.chat.findFirst.mockResolvedValue({ id: CHAT });
    db.messages.create.mockResolvedValue({ id: 'm2' });
    db.messages.findUnique.mockResolvedValue({ id: 'm2', chatId: CHAT, images: [] });
    await messageServices.sendMessage(CUSTOMER, { bookingId: BOOKING, text: 'hi' });
    expect(db.messages.create.mock.calls[0][0].data).toMatchObject({
      chatId: CHAT,
      bookingId: BOOKING,
      senderId: CUSTOMER,
      receiverId: RIDER,
    });
  });

  it('unread count is scoped to the booking and the caller', async () => {
    db.booking.findUnique.mockResolvedValue(booking('accepted'));
    db.chat.findFirst.mockResolvedValue({ id: CHAT });
    db.messages.count.mockResolvedValue(3);
    await expect(messageServices.getBookingUnreadCount(RIDER, BOOKING)).resolves.toEqual({
      bookingId: BOOKING,
      unread: 3,
    });
    expect(db.messages.count.mock.calls[0][0].where).toEqual({
      AND: [bookingMessageScope(CHAT, booking('accepted')), { receiverId: RIDER, seen: false }],
    });
  });
});
