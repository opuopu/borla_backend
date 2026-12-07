// BO-4 (BB-06, CD-134): institutional services phase 1a. Setup only: accounts,
// sites, versioned contracts and schedule templates. Nothing here creates a
// job, an invoice or a wallet/ledger entry.

export const SECTORS = ['estate', 'school', 'hotel', 'church', 'corporate'] as const;
export type Sector = (typeof SECTORS)[number];

export const ACCOUNT_STATUS = {
  PROSPECT: 'PROSPECT',
  SURVEYED: 'SURVEYED',
  CONTRACT_DRAFT: 'CONTRACT_DRAFT',
  APPROVED: 'APPROVED',
  ACTIVE: 'ACTIVE',
  SUSPENDED: 'SUSPENDED',
  EXPIRED: 'EXPIRED',
  CLOSED: 'CLOSED',
} as const;
export type AccountStatus = keyof typeof ACCOUNT_STATUS;
export const ACCOUNT_STATUSES = Object.keys(ACCOUNT_STATUS) as AccountStatus[];

/** Prospect > Surveyed > Contract draft > Approved > Active > Suspended / Expired > Closed. */
export const ACCOUNT_TRANSITIONS: Record<AccountStatus, AccountStatus[]> = {
  PROSPECT: ['SURVEYED', 'CLOSED'],
  SURVEYED: ['CONTRACT_DRAFT', 'CLOSED'],
  CONTRACT_DRAFT: ['APPROVED', 'CLOSED'],
  APPROVED: ['ACTIVE', 'CLOSED'],
  ACTIVE: ['SUSPENDED', 'EXPIRED', 'CLOSED'],
  SUSPENDED: ['ACTIVE', 'CLOSED'],
  EXPIRED: ['CONTRACT_DRAFT', 'ACTIVE', 'CLOSED'],
  CLOSED: [],
};

/** Moves that need a written reason. */
export const REASON_REQUIRED: AccountStatus[] = ['SUSPENDED', 'CLOSED'];

export const PRICING_MODELS = ['per_bag', 'monthly_subscription', 'per_visit', 'event_quotation'] as const;
export type PricingModel = (typeof PRICING_MODELS)[number];

export const VERSION_STATUS = {
  DRAFT: 'DRAFT',
  PENDING_TERMS: 'PENDING_TERMS',
  PENDING_CONTRACT: 'PENDING_CONTRACT',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
} as const;
export type VersionStatus = keyof typeof VERSION_STATUS;
export const OPEN_VERSION_STATUSES: VersionStatus[] = ['DRAFT', 'PENDING_TERMS', 'PENDING_CONTRACT'];

export const SLA_PROFILES = ['institutional', 'custom'] as const;

export const FREQUENCIES = ['daily', 'weekly', 'monthly', 'once'] as const;
export type Frequency = (typeof FREQUENCIES)[number];

/** Nominal bags per vehicle (BB-06). Not verified payload ratings: used for a warning only. */
export const VEHICLE_NOMINAL_BAGS = { tricycle: 10, pickup: 30, van: 50 } as const;
export type VehicleRequirement = keyof typeof VEHICLE_NOMINAL_BAGS;
export const VEHICLES = Object.keys(VEHICLE_NOMINAL_BAGS) as VehicleRequirement[];

export const WASTE_CATEGORIES = ['general', 'organic', 'recyclable', 'event'] as const;

export const BPS_TOTAL = 10_000;
/** Longest calendar window one request may ask for. */
export const MAX_PREVIEW_DAYS = 92;
/** A moved occurrence stays within this many days of its planned date. */
export const MAX_MOVE_DAYS = 31;

export const PERMS = {
  view: 'institutional:view',
  manage: 'institutional:do',
} as const;

export const APPROVAL_TERMS = 'institutional.contract_terms' as const;
export const APPROVAL_CONTRACT = 'institutional.contract' as const;
