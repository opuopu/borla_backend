// P1-FND-2: event taxonomy for jobs (bookings). Names are `job.<what happened>`
// in the past tense. A type is never renamed or reused for another meaning;
// new behaviour gets a new type. The proposed lifecycle (jobs-and-dispatch.md)
// adds offer, reassignment, expiry and disposal types with P1-DSP-*.
export const JOB_EVENT = {
  created: 'job.created',
  searchExpired: 'job.search_expired',
  searchRestarted: 'job.search_restarted',
  searchStopped: 'job.search_stopped',
  // E2E-4: the customer started a stopped search again (same job).
  searchResumed: 'job.search_resumed',
  // MA-5e2: a scheduled job's rider search starts before its slot.
  scheduledDispatchStarted: 'job.scheduled_dispatch_started',
  offerDeclined: 'job.offer_declined',
  // P1-DSP-2 sequential offers and re-matching (same Job ID).
  offerCreated: 'job.offer_created',
  // AP-15d: Operations chose the rider for an offer.
  manualOfferSent: 'job.manual_offer_sent',
  offerExpired: 'job.offer_expired',
  // P2-RSK-2: a pending offer ended because the rider was restricted or frozen.
  offerWithdrawn: 'job.offer_withdrawn',
  riderReleased: 'job.rider_released',
  accepted: 'job.accepted',
  arrivedPickup: 'job.arrived_pickup',
  garbageReady: 'job.garbage_ready',
  collected: 'job.collected',
  // P1-PRC-1 quotes (initial quote is part of job.created).
  quoteRevised: 'job.quote_revised',
  quoteAccepted: 'job.quote_accepted',
  quoteRejected: 'job.quote_rejected',
  quoteWithdrawn: 'job.quote_withdrawn',
  quoteExpired: 'job.quote_expired',
  cashDeclared: 'job.cash_declared',
  // MA-6a0 (CD-37): the customer switched a cash job to MoMo before paying.
  paymentMethodChanged: 'job.payment_method_changed',
  paidOnline: 'job.paid_online',
  // A payment that arrived after the job was already paid or cancelled
  // (recorded, not credited; Finance refunds it).
  duplicatePayment: 'job.duplicate_payment',
  paymentConfirmed: 'job.payment_confirmed',
  headingToStation: 'job.heading_to_station',
  completed: 'job.completed',
  // P1-DSP-3 late rider, expiry and repeated drops (CD-38, CD-12, CD-57).
  etaSet: 'job.eta_set',
  etaProposed: 'job.eta_proposed',
  etaDecided: 'job.eta_decided',
  riderLateWarned: 'job.rider_late_warned',
  riderLateReassigned: 'job.rider_late_reassigned',
  expiredUnassigned: 'job.expired_unassigned',
  rerequested: 'job.rerequested',
  reassignmentPaused: 'job.reassignment_paused',
  reassignmentResumed: 'job.reassignment_resumed',
  // P1-DSP-5 disposal trip: pickup, payment, disposal verification and payout
  // eligibility are separate events (CD-62).
  disposalStarted: 'job.disposal_started',
  disposalVerified: 'job.disposal_verified',
  disposalFlagged: 'job.disposal_flagged',
  disposalCleared: 'job.disposal_cleared',
  payoutEligible: 'job.payout_eligible',
  // P1-MON-3/4/6 money events (ledger journals carry the amounts).
  paymentAllocated: 'job.payment_allocated',
  customerReceivableOpened: 'job.customer_receivable_opened',
  refundRequested: 'job.refund_requested',
  cancelled: 'job.cancelled',
  // MA-6b0 (CD-32): the rider reported hazardous waste; the job is cancelled
  // without a fee or rider penalty (the job status event is part of this one).
  hazardousReported: 'job.hazardous_reported',
  deleted: 'job.deleted',
  // Legacy generic transitions (PATCH /bookings/:id/status, start-collection,
  // arrived-dropoff, request-payment); replaced by the transition table.
  statusChanged: 'job.status_changed',
} as const;

export type JobEventType = (typeof JOB_EVENT)[keyof typeof JOB_EVENT];

export type JobEventActorType = 'customer' | 'rider' | 'staff' | 'system';

export const JOB_EVENT_ACTOR_TYPES: JobEventActorType[] = [
  'customer',
  'rider',
  'staff',
  'system',
];

export const JOB_NUMBER_PREFIX = 'BB';
