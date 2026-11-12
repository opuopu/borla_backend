// P1-DSP-5: disposal trip (disposal-proof.md sections 2-4).
export const TRIP_STATUS = {
  transferBound: 'transfer_bound',
  atSite: 'at_site',
  verified: 'verified',
  flagged: 'flagged',
  rejected: 'rejected',
} as const;
export type TTripStatus = (typeof TRIP_STATUS)[keyof typeof TRIP_STATUS];
export const TRIP_STATUSES = Object.values(TRIP_STATUS);

/** minor = soft flag (rider may resume, 15 min review); serious = hard flag (blocked). */
export const FLAG_SEVERITY = ['minor', 'serious'] as const;
export type TFlagSeverity = (typeof FLAG_SEVERITY)[number];

/** Why the system flagged evidence for review (stored in trip.validation). */
export const CHECK = {
  noPhoto: 'NO_PHOTO',
  outsideGeofenceAtPhoto: 'OUTSIDE_GEOFENCE_AT_PHOTO',
  shortDwell: 'SHORT_DWELL',
  staleArrival: 'STALE_ARRIVAL',
  mockLocation: 'MOCK_LOCATION',
} as const;

export const MAX_JOBS_PER_TRIP = 20;
export const EVIDENCE_MAX_BYTES = 5 * 1024 * 1024;
