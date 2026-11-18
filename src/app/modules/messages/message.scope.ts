import { Prisma } from '../../../generated/prisma';

type BookingWindow = {
  id: string;
  createdAt: Date;
  acceptedAt?: Date | null;
  completedAt?: Date | null;
  cancelledAt?: Date | null;
};

// MA-1z: the customer/rider pair shares one chat across bookings. Rows written
// since MA-1z carry bookingId; older rows have none, so they count for a booking
// only when created between its accept time and its final time.
export const bookingMessageScope = (
  chatId: string,
  booking: BookingWindow,
): Prisma.MessagesWhereInput => {
  const start = booking.acceptedAt ?? booking.createdAt;
  const end = booking.completedAt ?? booking.cancelledAt ?? null;
  return {
    chatId,
    OR: [
      { bookingId: booking.id },
      {
        OR: [{ bookingId: null }, { bookingId: { isSet: false } }],
        createdAt: end ? { gte: start, lte: end } : { gte: start },
      },
    ],
  };
};
