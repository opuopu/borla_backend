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
  // Old rows only (before P1-DSP-9 a late upload was STALE_ARRIVAL).
  staleArrival: 'STALE_ARRIVAL',
  // CD-75: a late upload whose photo was taken on time (likely connectivity)
  // versus late evidence (possible violation). Both are minor, for review.
  lateUploadCapturedOnTime: 'LATE_UPLOAD_CAPTURED_ON_TIME',
  lateEvidence: 'LATE_EVIDENCE',
  mockLocation: 'MOCK_LOCATION',
} as const;

export const MAX_JOBS_PER_TRIP = 20;
export const EVIDENCE_MAX_BYTES = 5 * 1024 * 1024;

// MA-6d0: rider review view, extra evidence and appeal.
export const REVIEW_STATE = {
  checking: 'checking', // system minor flag: Compliance is checking, nothing held
  verified: 'verified',
  flagged: 'flagged', // staff flag
  blocked: 'blocked', // serious flag or rejected: cannot resume
} as const;
export type TReviewState = (typeof REVIEW_STATE)[keyof typeof REVIEW_STATE];

export const APPEAL_OUTCOME_UPHELD = 'upheld'; // upheld for the rider (flag cleared)
export const APPEAL_CATEGORY = 'disposal'; // support case category
export const MAX_APPEAL_PHOTOS = 3;
// Provisional: cap on extra photos per trip (the docs set no number).
export const MAX_EXTRA_EVIDENCE = 10;
export const APPEAL_ERROR = {
  windowClosed: 'APPEAL_WINDOW_CLOSED',
  alreadyOpen: 'APPEAL_ALREADY_OPEN',
  notFlagged: 'TRIP_NOT_FLAGGED',
  independentDecider: 'INDEPENDENT_DECIDER_REQUIRED',
  extraEvidenceLimit: 'EXTRA_EVIDENCE_LIMIT',
} as const;
