// P2-RPT-1: report catalogue (roadmap.md, "Reports and exports"). Every report
// is a table of one row per Ghana day (UTC) with integer columns; the totals row
// is the sum of each column. Money columns are integer pesewas.

export type ColumnUnit = 'count' | 'pesewas';

export type ReportColumn = { key: string; label: string; unit: ColumnUnit; note?: string };

export const REPORT_KEYS = ['jobs', 'finance', 'disposal', 'support', 'riders'] as const;
export type ReportKey = (typeof REPORT_KEYS)[number];

export type ReportDef = {
  key: ReportKey;
  title: string;
  description: string;
  source: string;
  columns: ReportColumn[];
};

const c = (key: string, label: string, note?: string): ReportColumn => ({ key, label, unit: 'count', note });
const p = (key: string, label: string, note?: string): ReportColumn => ({ key, label, unit: 'pesewas', note });

export const REPORTS: ReportDef[] = [
  {
    key: 'jobs',
    title: 'Jobs',
    description: 'Jobs requested, completed, cancelled and expired unassigned per day.',
    source: 'job_events (job.created, job.completed, job.cancelled, job.expired_unassigned), by event day',
    columns: [
      c('requested', 'Requested'),
      c('completed', 'Completed'),
      c('cancelled', 'Cancelled'),
      c('expiredUnassigned', 'Expired unassigned'),
    ],
  },
  {
    key: 'finance',
    title: 'Finance',
    description:
      'Collections, commission revenue, tax, rider payable, payouts, refunds and receivables from ledger journals. Rider-collected cash is a memo only and is never platform revenue.',
    source: 'ledger_journals and ledger_entries by journal day; reversals net on their own day. Zone: the booking pickup zone, or the rider zone for journals without a booking',
    columns: [
      p('momoCollected', 'MoMo collected', 'Gross received through the provider (fee included)'),
      p('commissionRevenue', 'Commission revenue', 'Net credit to the commission revenue account (includes commission on cash jobs, not the cash itself)'),
      p('tax', 'Tax', 'Net credit to tax payable'),
      p('riderPayable', 'Rider payable', 'Rider share credited to withdrawable earnings by MoMo and receivable allocations'),
      p('payouts', 'Payouts paid', 'Rider withdrawals paid out (net of provider fee)'),
      p('refunds', 'Refunds paid'),
      p('providerFees', 'Provider fees', 'Provider fees expensed (collections and payouts)'),
      p('receivablesOpened', 'Receivables opened', 'Customer receivables created (MoMo failed after pickup)'),
      p('receivablesCollected', 'Receivables collected'),
      p('topUps', 'Rider top-ups', 'Operating wallet top-ups through the provider (a rider liability, not revenue)'),
      p('commissionReceivableOpened', 'Commission owed by riders (cash jobs)', 'Commission receivable opened by cash allocations'),
      p('writeOffs', 'Write-offs', 'Bad debt expense'),
      p('cashMemo', 'Cash collected by riders (memo)', 'Memo only: not revenue, not platform money'),
    ],
  },
  {
    key: 'disposal',
    title: 'Disposal',
    description: 'Disposal trips started per day, verified, rejected and flagged.',
    source: 'disposal_trips by start day',
    columns: [
      c('trips', 'Trips'),
      c('verified', 'Verified'),
      c('rejected', 'Rejected'),
      c('flagged', 'Flagged'),
      c('flaggedMinor', 'Flagged minor'),
      c('flaggedSerious', 'Flagged serious'),
      c('flaggedAutomatic', 'Flagged by automatic checks'),
      c('flaggedByStaff', 'Flagged by staff'),
      p('disputedAmount', 'Disputed amount'),
    ],
  },
  {
    key: 'support',
    title: 'Support',
    description: 'Support cases created per day, response and resolution times, SLA breaches, CSAT, contacts, repeat contacts and follow-up breaches (with a breakdown by category and by agent).',
    source: 'support_cases by creation day; contacts, repeat contacts and follow-up breaches from support_case_events by event day',
    columns: [
      c('cases', 'Cases'),
      c('firstResponded', 'First responded'),
      c('firstResponseSeconds', 'First response seconds (sum)', 'Divide by first responded for the average'),
      c('resolved', 'Resolved'),
      c('resolutionSeconds', 'Resolution seconds (sum)', 'Divide by resolved for the average'),
      c('firstResponseBreaches', 'First response SLA breaches'),
      c('resolutionBreaches', 'Resolution SLA breaches'),
      c('csatResponses', 'CSAT responses'),
      c('csatScoreSum', 'CSAT score (sum)', 'Divide by CSAT responses for the average'),
      c('contacts', 'Contacts', 'New cases plus reopens, by event day (P2-SUP-14)'),
      c('repeatContacts', 'Repeat contacts', 'Divide by contacts for the repeat-contact rate'),
      c('followUpBreaches', 'Follow-up breaches', 'Follow-up deadlines missed, by breach day'),
    ],
  },
  {
    key: 'riders',
    title: 'Riders',
    description: 'Active riders, pickups and offer acceptance per day.',
    source: 'bookings completed by day, job_offers by offer day',
    columns: [
      c('activeRiders', 'Active riders', 'Riders with a completed job that day; the total is rider-days'),
      c('pickups', 'Pickups completed', 'Total divided by rider-days gives pickups per rider-day'),
      c('offers', 'Offers answered or expired'),
      c('offersAccepted', 'Offers accepted', 'Divided by offers gives the acceptance rate'),
    ],
  },
];

export const MAX_RANGE_DAYS = 366;
export const MAX_ROWS = 50_000;
export const SNAPSHOT_TIME = '06:00';
