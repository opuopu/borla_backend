// P1-SUP-1: basic support case on a conversation (support-and-risk.md).
// Lifecycle: new > triaged > assigned > investigating > awaiting > resolved > closed.

export const CASE_STATUSES = [
  'new',
  'triaged',
  'assigned',
  'investigating',
  'awaiting',
  'resolved',
  'closed',
] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

// Allowed moves (provisional: the docs list the stages, not the exact edges).
// `resolved` can be reopened to `investigating`; `closed` is final.
export const CASE_TRANSITIONS: Record<CaseStatus, CaseStatus[]> = {
  new: ['triaged', 'assigned', 'investigating', 'resolved'],
  triaged: ['assigned', 'investigating', 'awaiting', 'resolved'],
  assigned: ['triaged', 'investigating', 'awaiting', 'resolved'],
  investigating: ['assigned', 'awaiting', 'resolved'],
  awaiting: ['assigned', 'investigating', 'resolved'],
  resolved: ['investigating', 'closed'],
  closed: [],
};

export const OPEN_STATUSES: CaseStatus[] = [
  'new',
  'triaged',
  'assigned',
  'investigating',
  'awaiting',
];

export const CASE_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;

// Provisional categories (the docs do not list them).
export const CASE_CATEGORIES = [
  'booking',
  'payment',
  'rider_conduct',
  'safety',
  'account',
  'other',
] as const;

export const CASE_EVENT = {
  created: 'created',
  note: 'note',
  status: 'status',
  assigned: 'assigned',
  priority: 'priority',
} as const;
