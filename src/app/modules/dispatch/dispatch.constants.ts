import { bookingStatus } from '../../../generated/prisma';

// P1-DSP-1: rider state and the eligibility pipeline (jobs-and-dispatch.md,
// "Dispatch" section 1; realtime-architecture.md section 8).
//
// The state is DERIVED on read from the account, the rider's own choice
// (`riderAvailability`), presence (Redis key or `onlineStatus`) and the
// rider's active bookings. Nothing stores it, so it cannot drift from the
// jobs. `offered` arrives with the offer model (P1-DSP-2).

export const RIDER_STATES = [
  'available',
  'offered',
  'assigned',
  'collecting',
  'transfer_bound',
  'paused',
  'offline',
  'restricted',
] as const;
export type TRiderState = (typeof RIDER_STATES)[number];

/** States a rider may choose (PATCH /dispatch/me/state). */
export const RIDER_AVAILABILITY = ['available', 'paused', 'offline'] as const;
export type TRiderAvailability = (typeof RIDER_AVAILABILITY)[number];

/**
 * Why a rider is excluded from a job. Every failing check is listed, so the
 * Operations view explains each exclusion (spec: explain why each rider was
 * selected or excluded).
 */
export const EXCLUSION = {
  deleted: 'DELETED',
  blocked: 'BLOCKED',
  notVerified: 'NOT_VERIFIED',
  noZone: 'NO_ZONE',
  outOfZone: 'OUT_OF_ZONE',
  offline: 'OFFLINE',
  paused: 'PAUSED',
  assigned: 'ASSIGNED',
  collecting: 'COLLECTING',
  transferBound: 'TRANSFER_BOUND',
  lowWallet: 'LOW_WALLET',
  // P1-MON-4: cash exposure (CD-34) and undisputed debt limit (CD-55).
  cashExposure: 'CASH_EXPOSURE',
  debtLimit: 'DEBT_LIMIT',
  overCapacity: 'OVER_CAPACITY',
  // P1-DSP-5 (CD-49): the load also respects the vehicle's weight and volume.
  overWeight: 'OVER_WEIGHT',
  overVolume: 'OVER_VOLUME',
  // P1-DSP-8 (CD-74): the rider marked the vehicle full.
  vehicleFull: 'VEHICLE_FULL',
  // P2-RSK-2 (CD-17, CD-59): temporary safety restriction or freeze. Not an
  // account exclusion: accept answers 409, and the rider can still log in.
  riskRestricted: 'RISK_RESTRICTED',
} as const;
export type TExclusion = (typeof EXCLUSION)[keyof typeof EXCLUSION];

/** Account problems: the rider is `restricted` whatever the jobs say. */
export const ACCOUNT_EXCLUSIONS: TExclusion[] = [
  EXCLUSION.deleted,
  EXCLUSION.blocked,
  EXCLUSION.notVerified,
  EXCLUSION.noZone,
];

// Booking statuses grouped by what they mean for the rider holding them.
// Accepted, not yet at the door: busy, no new offers.
export const ASSIGNED_STATUSES: bookingStatus[] = ['accepted'];
// At the customer's door until payment is settled: busy.
export const COLLECTING_STATUSES: bookingStatus[] = [
  'arrived_pickup',
  'garbage_ready',
  'garbage_collected',
  'awaiting_payment',
];
// Collected and paid, still on the vehicle: the rider may take more jobs
// (multi-job disposal trip, CD-23) while the load fits the capacity.
export const ON_BOARD_STATUSES: bookingStatus[] = [
  'payment_collected',
  'in_progress',
];
// Heading to or at the disposal site: no offers until "Resume pickup" (CD-26).
export const TRANSFER_STATUSES: bookingStatus[] = [
  'heading_to_station',
  'arrived_dropoff',
];

export const ACTIVE_RIDER_STATUSES: bookingStatus[] = [
  ...ASSIGNED_STATUSES,
  ...COLLECTING_STATUSES,
  ...ON_BOARD_STATUSES,
  ...TRANSFER_STATUSES,
];

/** Vehicle types with their own capacity limits (settings dispatch.vehicle.<type>.*). */
export const VEHICLE_TYPES = ['tricycle', 'motorbike', 'pickup', 'van'] as const;
export type TVehicleType = (typeof VEHICLE_TYPES)[number];

/** "Tri Cycle", "tri-cycle", "Tricycle" -> tricycle; unknown -> null (default limits). */
export const normaliseVehicleType = (
  value?: string | null,
): TVehicleType | null => {
  const key = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  return (VEHICLE_TYPES as readonly string[]).includes(key)
    ? (key as TVehicleType)
    : null;
};

/** Admin map room (same room as the location and offline events). */
export const RIDER_STATE_EVENT = 'realtime:rider:state';
// P1-DSP-8: the rider marked the vehicle full / the flag was cleared (admin map).
export const VEHICLE_FULL_EVENT = 'rider.vehicle_full';
export const VEHICLE_FULL_CLEARED_EVENT = 'rider.vehicle_full_cleared';

/**
 * AP-15d: the ETA shown to Operations is distance / this speed. A planning
 * estimate for the Dispatch screen only; matching does not use it.
 */
export const ETA_ASSUMED_SPEED_KMH = 25;

/** AP-15d: which Operations check group each reason code belongs to. */
export const CHECK_GROUP_OF: Record<TExclusion, 'account' | 'zone' | 'availability' | 'wallet' | 'capacity' | 'safety'> = {
  DELETED: 'account',
  BLOCKED: 'account',
  NOT_VERIFIED: 'account',
  NO_ZONE: 'account',
  OUT_OF_ZONE: 'zone',
  OFFLINE: 'availability',
  PAUSED: 'availability',
  ASSIGNED: 'availability',
  COLLECTING: 'availability',
  TRANSFER_BOUND: 'availability',
  LOW_WALLET: 'wallet',
  CASH_EXPOSURE: 'wallet',
  DEBT_LIMIT: 'wallet',
  OVER_CAPACITY: 'capacity',
  OVER_WEIGHT: 'capacity',
  OVER_VOLUME: 'capacity',
  VEHICLE_FULL: 'capacity',
  RISK_RESTRICTED: 'safety',
};
