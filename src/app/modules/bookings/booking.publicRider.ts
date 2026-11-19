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

// MA-2w: `rider-bookings` status keys. `open` = every non-final status;
// `scheduled` = a scheduled job not started yet whose time is still ahead.
// Other keys map through STATUS_MAP as before.
export const riderBookingsStatusWhere = (
  status: string | undefined,
  statusMap: Record<string, string | string[]>,
  now: Date = new Date(),
): Record<string, unknown> => {
  if (status === 'scheduled')
    return {
      isScheduled: true,
      status: { in: SCHEDULED_BOOKING_STATUSES },
      scheduledFor: { gt: now },
    };
  return myBookingsStatusWhere(status, statusMap);
};

type AllocationRow = {
  riderId?: string | null;
  method: string;
  status: string;
  grossPesewas: number;
  commissionPesewas: number;
  riderSharePesewas: number;
};

// MA-2w: per-job money for the assigned rider, read from the posted
// allocation (`payment_allocations`, id = booking id). Null until posted or
// after a reversal. Cash: the rider kept the cash, nothing is credited to the
// wallet (riderPayablePesewas 0) and the commission is owed to Borla.
export const riderJobMoney = (
  alloc: AllocationRow | null | undefined,
  riderId: string,
) => {
  if (!alloc || alloc.status !== 'allocated' || alloc.riderId !== riderId) {
    return {
      commissionPesewas: null,
      riderPayablePesewas: null,
      cashCollectedPesewas: null,
    };
  }
  const cash = alloc.method === 'cash';
  return {
    commissionPesewas: alloc.commissionPesewas,
    riderPayablePesewas: cash ? 0 : alloc.riderSharePesewas,
    cashCollectedPesewas: cash ? alloc.grossPesewas : 0,
  };
};

// MA-2y: money and distance a rider sees on an offer or an open-job row.
// `totalPesewas` is the stored integer (null for a legacy job that has none;
// the Float `price` is never converted). `estimatedDistance` is kilometres.
export const riderJobFigures = (b: {
  pricePesewas?: number | null;
  estimatedDistance?: number | null;
}) => ({
  totalPesewas: typeof b.pricePesewas === 'number' ? b.pricePesewas : null,
  estimatedDistanceKm:
    typeof b.estimatedDistance === 'number' ? b.estimatedDistance : null,
});

export type PaymentStatus =
  | 'unpaid'
  | 'cash_declared'
  | 'momo_pending'
  | 'momo_settled'
  | 'receivable';

// MA-2y: derived payment state for the assigned rider (read-only).
export const derivePaymentStatus = (b: {
  isPaid?: boolean | null;
  isPaidByCustomer?: boolean | null;
  paymentReceivable?: boolean | null;
  paymentMethod?: string | null;
}): PaymentStatus => {
  if (b.paymentReceivable) return 'receivable';
  if (b.isPaidByCustomer) return 'cash_declared';
  if (b.isPaid) return 'momo_settled';
  if (b.paymentMethod === 'hubtel') return 'momo_pending';
  return 'unpaid';
};
