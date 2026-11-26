import prisma from '../../shared/prisma';
import { splitForBooking } from '../ledger/ledger.postings';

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

// MA-8f: read-only price split for the rider (offer card, open-job row, cash
// confirm and MoMo wait). Before allocation it uses the versioned commission
// (rate fixed on the job's quote, else the current setting; CD-01, CD-33,
// CD-51) through `splitForBooking`, the same function `allocateJob` posts
// with; once the job is allocated it is read from the posted allocation row.
// `owedPesewas` = commission + tax, what a cash rider owes (as allocateJob).
// Integer pesewas; no ledger or wallet write. All null for a legacy job
// without `pricePesewas` (the Float price is never converted) or on any error.
// P1-TAX-1 (CD-115): `pricePesewas` = `totalPesewas` = subtotal + tax (what
// the customer owes and a cash rider collects); the tax lines are listed too.
export type RiderPriceSplit = {
  pricePesewas: number | null;
  subtotalPesewas: number | null;
  vatPesewas: number | null;
  nhilPesewas: number | null;
  getFundPesewas: number | null;
  taxPesewas: number | null;
  totalPesewas: number | null;
  commissionPesewas: number | null;
  owedPesewas: number | null;
  riderKeepsPesewas: number | null;
  commissionBps: number | null;
  /** Tax rates for labels ("VAT 15%"); only on tax-on-top jobs. */
  vatBps?: number;
  nhilBps?: number;
  getFundBps?: number;
};

export const EMPTY_PRICE_SPLIT: RiderPriceSplit = {
  pricePesewas: null,
  subtotalPesewas: null,
  vatPesewas: null,
  nhilPesewas: null,
  getFundPesewas: null,
  taxPesewas: null,
  totalPesewas: null,
  commissionPesewas: null,
  owedPesewas: null,
  riderKeepsPesewas: null,
  commissionBps: null,
};

type PostedSplitRow = {
  status: string;
  grossPesewas: number;
  netPesewas?: number | null;
  taxPesewas: number;
  vatPesewas?: number | null;
  nhilPesewas?: number | null;
  getFundPesewas?: number | null;
  commissionPesewas: number;
  riderSharePesewas: number;
  commissionBps: number;
  taxBasis?: string | null;
  vatBps?: number | null;
  nhilBps?: number | null;
  getFundBps?: number | null;
};

const ratesOf = (r: {
  taxBasis?: string | null;
  vatBps?: number | null;
  nhilBps?: number | null;
  getFundBps?: number | null;
}) =>
  r.taxBasis === 'on_top'
    ? { vatBps: r.vatBps ?? 0, nhilBps: r.nhilBps ?? 0, getFundBps: r.getFundBps ?? 0 }
    : {};

/** Allocation columns `riderPriceSplit` reads (P1-TAX-1 adds the tax lines). */
export const POSTED_SPLIT_SELECT = {
  status: true,
  grossPesewas: true,
  netPesewas: true,
  taxPesewas: true,
  vatPesewas: true,
  nhilPesewas: true,
  getFundPesewas: true,
  commissionPesewas: true,
  riderSharePesewas: true,
  commissionBps: true,
  taxBasis: true,
  vatBps: true,
  nhilBps: true,
  getFundBps: true,
} as const;

const idOf = (v: unknown): string | null => {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && typeof (v as { $oid?: unknown }).$oid === 'string') {
    return (v as { $oid: string }).$oid;
  }
  return null;
};

export const riderPriceSplit = async (
  b: { pricePesewas?: number | null; quoteId?: unknown },
  posted?: PostedSplitRow | null,
): Promise<RiderPriceSplit> => {
  try {
    if (posted && posted.status === 'allocated') {
      return {
        pricePesewas: posted.grossPesewas,
        subtotalPesewas: posted.netPesewas ?? posted.grossPesewas - posted.taxPesewas,
        // Legacy allocations have no lines: their single tax shows as VAT.
        vatPesewas: posted.vatPesewas ?? posted.taxPesewas,
        nhilPesewas: posted.nhilPesewas ?? 0,
        getFundPesewas: posted.getFundPesewas ?? 0,
        taxPesewas: posted.taxPesewas,
        totalPesewas: posted.grossPesewas,
        commissionPesewas: posted.commissionPesewas,
        owedPesewas: posted.commissionPesewas + posted.taxPesewas,
        riderKeepsPesewas: posted.riderSharePesewas,
        commissionBps: posted.commissionBps,
        ...ratesOf(posted),
      };
    }
    if (typeof b.pricePesewas !== 'number') return { ...EMPTY_PRICE_SPLIT };
    const split = await splitForBooking(prisma, {
      pricePesewas: b.pricePesewas,
      quoteId: idOf(b.quoteId),
    });
    return {
      pricePesewas: split.grossPesewas,
      subtotalPesewas: split.subtotalPesewas,
      vatPesewas: split.vatPesewas,
      nhilPesewas: split.nhilPesewas,
      getFundPesewas: split.getFundPesewas,
      taxPesewas: split.taxPesewas,
      totalPesewas: split.totalPesewas,
      commissionPesewas: split.commissionPesewas,
      owedPesewas: split.commissionPesewas + split.taxPesewas,
      riderKeepsPesewas: split.riderSharePesewas,
      commissionBps: split.commissionBps,
      ...ratesOf(split),
    };
  } catch (error) {
    // Display only: never fail an offer, a list or a job read because of it.
    console.error('Rider price split failed:', (error as Error)?.name);
    return { ...EMPTY_PRICE_SPLIT };
  }
};

// MA-8f (MA-1z2): the customer as an offered (not yet assigned) rider sees
// them: name and photo only, never email or phone.
export const toCustomerViewForOffer = (
  customer: { id?: string | null; name?: string | null; profilePicture?: string | null } | null | undefined,
) =>
  customer
    ? { id: customer.id ?? null, name: customer.name ?? null, profilePicture: customer.profilePicture ?? null }
    : null;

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
