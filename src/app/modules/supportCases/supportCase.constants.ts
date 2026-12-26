// P1-SUP-1: basic support case on a conversation (support-and-risk.md).
// Lifecycle: new > triaged > assigned > investigating > awaiting > resolved > closed.
// P2-SUP-4 (CD-82) adds awaiting_internal and escalated (nine statuses in all).

export const CASE_STATUSES = [
  'new',
  'triaged',
  'assigned',
  'investigating',
  'awaiting',
  'awaiting_internal',
  'escalated',
  'resolved',
  'closed',
] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

// Allowed moves (provisional: the docs list the stages, not the exact edges).
// `resolved` can be reopened to `investigating`; `closed` is final.
export const CASE_TRANSITIONS: Record<CaseStatus, CaseStatus[]> = {
  new: ['triaged', 'assigned', 'investigating', 'resolved'],
  triaged: ['assigned', 'investigating', 'awaiting', 'awaiting_internal', 'escalated', 'resolved'],
  assigned: ['triaged', 'investigating', 'awaiting', 'awaiting_internal', 'escalated', 'resolved'],
  investigating: ['assigned', 'awaiting', 'awaiting_internal', 'escalated', 'resolved'],
  awaiting: ['assigned', 'investigating', 'awaiting_internal', 'escalated', 'resolved'],
  awaiting_internal: ['assigned', 'investigating', 'awaiting', 'escalated', 'resolved'],
  escalated: ['assigned', 'investigating', 'awaiting', 'awaiting_internal', 'resolved'],
  // Reopen (CD-82): a case event; the case returns to assigned or investigating.
  resolved: ['assigned', 'investigating', 'closed'],
  closed: [],
};

export const OPEN_STATUSES: CaseStatus[] = [
  'new',
  'triaged',
  'assigned',
  'investigating',
  'awaiting',
  'awaiting_internal',
  'escalated',
];

export const CASE_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;

// Provisional categories (the docs do not list them).
export const CASE_CATEGORIES = [
  'booking',
  'payment',
  'rider_conduct',
  'safety',
  'disposal', // MA-6d0: rider disposal appeals
  'account',
  'account_deletion', // STORE-2: web request page `/delete-account`
  'other',
] as const;

export const CASE_EVENT = {
  created: 'created',
  note: 'note',
  status: 'status',
  assigned: 'assigned',
  accepted: 'assignment_accepted', // P2-SUP-6
  returned: 'assignment_returned', // P2-SUP-6
  priority: 'priority',
  firstResponse: 'first_response',
  slaBreach: 'sla_breach',
  reopened: 'reopened',
  autoAck: 'auto_ack',
  csat: 'csat',
  qa: 'qa',
  emailIn: 'email_in',
  emailOut: 'email_out',
  callIn: 'call_in',
  callOut: 'call_out',
  // P2-SUP-8 (CD-84, CD-85)
  jobLinked: 'job_linked',
  jobUnlinked: 'job_unlinked',
  caseLinked: 'case_linked',
  caseUnlinked: 'case_unlinked',
  phoneRevealed: 'phone_revealed', // who and why; never the number
  // AP-15f (CD-124): department handoff opened and worked directly (Support department)
  handoffOpened: 'handoff_opened',
  handoffAccepted: 'handoff_accepted',
  handoffResolved: 'handoff_resolved',
  handoffCancelled: 'handoff_cancelled',
  // BO-1 (CD-129): ladder step fired, wait started / ended, officer changed
  handoffEscalated: 'handoff_escalated',
  handoffWaiting: 'handoff_waiting',
  handoffResumed: 'handoff_resumed',
  handoffReassigned: 'handoff_reassigned',
  // P2-SUP-10 (CD-93)
  reopenReview: 'reopen_review',
  reopenReviewAck: 'reopen_review_ack', // supervisor acknowledged the reopen review; data: reopenCount, flaggedAt
  // P2-SUP-11 (CD-90): duplicate detection and controlled merge
  duplicateSuggested: 'duplicate_suggested',
  duplicateDismissed: 'duplicate_dismissed',
  mergeProposed: 'merge_proposed',
  merged: 'case_merged', // on the primary: the provenance of what came in
  mergedInto: 'merged_into', // on the secondary: where it went
  // P2-SUP-14 (CD-90): follow-up deadline and repeat contact
  followUpSet: 'follow_up_set',
  followUpCleared: 'follow_up_cleared',
  followUpBreach: 'follow_up_breach',
  repeatContact: 'repeat_contact', // data: repeatOf, reason, via (new | reopen); one per contact
} as const;

// P2-SUP-10 (CD-94, Recommended): what an `awaiting` case waits on. Only a customer
// wait pauses the resolution clock (CD-82) until the client says otherwise (X49).
export const WAITING_ON = ['customer', 'rider', 'provider'] as const;
export type WaitingOn = (typeof WAITING_ON)[number];
export const PAUSING_WAITS: readonly string[] = ['customer'];

// P2-SUP-2
export const CSAT_WINDOW_DAYS = 7;
export const QA_SAMPLE_DAYS = 7;
export const SLA_PROFILE = 'CXS';

// P2-SUP-3
export const CASE_CHANNELS = ['in_app', 'email', 'phone'] as const;
export type CaseChannel = (typeof CASE_CHANNELS)[number];
