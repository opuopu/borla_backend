// MA-1z: what a customer may see about the rider on their booking.
// Never email or other account fields. Phone and live location are only
// returned while the job is still open (the app calls and tracks the rider);
// a finished job keeps the name, photo, vehicle and rating only.
export const PUBLIC_RIDER_SELECT = {
  id: true,
  name: true,
  profilePicture: true,
  phoneNumber: true,
  vehicleType: true,
  location: true,
  locationName: true,
} as const;

export const FINAL_BOOKING_STATUSES = ['completed', 'cancelled'];

// All statuses that are not final, used by `my-bookings?status=open`.
export const OPEN_BOOKING_STATUSES = [
  'pending',
  'accepted',
  'arrived_pickup',
  'garbage_ready',
  'garbage_collected',
  'payment_collected',
  'heading_to_station',
  'in_progress',
  'arrived_dropoff',
  'awaiting_payment',
];

// A scheduled job that has not started yet (`my-bookings?status=scheduled`).
export const SCHEDULED_BOOKING_STATUSES = ['pending', 'accepted'];

type RiderRow = {
  id: string;
  name?: string | null;
  profilePicture?: string | null;
  phoneNumber?: string | null;
  vehicleType?: string | null;
  location?: unknown;
  locationName?: string | null;
};

type RiderStats = {
  averageRating?: number;
  totalRatings?: number;
  completedBookings?: number;
};

export const toPublicRider = (
  rider: RiderRow | null | undefined,
  bookingStatus: string,
  stats?: RiderStats,
) => {
  if (!rider) return null;
  const open = !FINAL_BOOKING_STATUSES.includes(bookingStatus);
  return {
    id: rider.id,
    name: rider.name ?? null,
    profilePicture: rider.profilePicture ?? null,
    vehicleType: rider.vehicleType ?? null,
    averageRating: stats?.averageRating || 0,
    totalRatings: stats?.totalRatings || 0,
    completedBookings: stats?.completedBookings || 0,
    ...(open
      ? {
          phoneNumber: rider.phoneNumber ?? null,
          location: rider.location ?? null,
          locationName: rider.locationName ?? null,
        }
      : {}),
  };
};

type CustomerRow = {
  id: string;
  name?: string | null;
  profilePicture?: string | null;
  phoneNumber?: string | null;
};

// MA-1z2: what a rider may see about the customer on a booking: id, name,
// photo, and the phone only while the job is open. Never email.
export const toCustomerViewForRider = (
  customer: CustomerRow | null | undefined,
  bookingStatus: string,
) => {
  if (!customer) return null;
  const open = !FINAL_BOOKING_STATUSES.includes(bookingStatus);
  return {
    id: customer.id,
    name: customer.name ?? null,
    profilePicture: customer.profilePicture ?? null,
    ...(open ? { phoneNumber: customer.phoneNumber ?? null } : {}),
  };
};

// Maps a `my-bookings` status key to a Prisma where fragment. Old keys keep working.
export const myBookingsStatusWhere = (
  status: string | undefined,
  statusMap: Record<string, string | string[]>,
): Record<string, unknown> => {
  if (!status) return {};
  if (status === 'open') return { status: { in: OPEN_BOOKING_STATUSES } };
  if (status === 'scheduled')
    return { isScheduled: true, status: { in: SCHEDULED_BOOKING_STATUSES } };
  const mapped = statusMap[status] ?? status;
  return Array.isArray(mapped)
    ? { status: { in: mapped } }
    : { status: mapped };
};
