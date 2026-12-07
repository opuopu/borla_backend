// BO-2 (CD-132): segment rule engine. Pure: no database. A rule is a list of
// conditions over facts computed from verified data (segment.facts.ts). A fact
// that is not known (null) never matches a comparison; only `is_empty` does.
// Segments describe people; nothing here restricts, charges or penalises anyone.

export const SEGMENT_ENTITIES = ['customer', 'rider'] as const;
export type SegmentEntity = (typeof SEGMENT_ENTITIES)[number];

export const SEGMENT_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'not_empty'] as const;
export type SegmentOp = (typeof SEGMENT_OPS)[number];

export type FactValue = number | boolean | null;
export type Facts = Record<string, FactValue>;

export type SegmentCondition = {
  field: string;
  op: SegmentOp;
  /** number or boolean for single-value ops; [min, max] (inclusive) for `between`. */
  value?: number | boolean | [number, number];
};
export type SegmentRule = { match: 'all' | 'any'; conditions: SegmentCondition[] };

export type FieldDef = {
  label: string;
  type: 'number' | 'boolean';
  unit: 'count' | 'pesewas' | 'days' | 'stars' | 'flag';
  help: string;
};

const num = (label: string, unit: FieldDef['unit'], help: string): FieldDef => ({ label, type: 'number', unit, help });
const flag = (label: string, help: string): FieldDef => ({ label, type: 'boolean', unit: 'flag', help });

// A paid job = a completed job that was paid and not refunded; one Job ID counts once.
export const SEGMENT_FIELDS: Record<SegmentEntity, Record<string, FieldDef>> = {
  customer: {
    lifetimePaidJobs: num('Paid jobs (lifetime)', 'count', 'Completed, paid, not refunded jobs since registration'),
    paidJobs30d: num('Paid jobs (last 30 days)', 'count', 'Paid jobs completed in the last 30 days'),
    spendPesewas30d: num('Spend (last 30 days)', 'pesewas', 'Sum of the final price of paid jobs in the last 30 days'),
    daysSinceLastPaidJob: num('Days since last paid job', 'days', 'Empty for a customer who never had a paid job'),
    failedOrExpiredJobs90d: num('Failed or expired jobs (last 90 days)', 'count', 'Cancelled jobs and jobs that expired unassigned'),
    lowRatings90d: num('Low ratings given (last 90 days)', 'count', 'Ratings of 1 or 2 stars the customer gave'),
    daysSinceRegistered: num('Days since registration', 'days', 'Whole days since the account was created'),
    accountActive: flag('Account active', 'The account is not blocked'),
  },
  rider: {
    kycVerified: flag('KYC approved', 'Onboarding was approved by staff'),
    lifetimeCompletedJobs: num('Completed jobs (lifetime)', 'count', 'Completed paid jobs since onboarding'),
    completedJobs7d: num('Completed jobs (last 7 days)', 'count', 'Completed paid jobs in the last 7 days'),
    completedJobs30d: num('Completed jobs (last 30 days)', 'count', 'Completed paid jobs in the last 30 days'),
    daysSinceLastCompletedJob: num('Days since last completed job', 'days', 'Empty for a rider with no completed job'),
    avgRating90d: num('Average rating (last 90 days)', 'stars', 'Empty when the rider has no rating in the window'),
    ratingCount90d: num('Ratings received (last 90 days)', 'count', 'Use as the minimum sample for a rating rule'),
    daysSinceRegistered: num('Days since registration', 'days', 'Whole days since the account was created'),
    accountActive: flag('Account active', 'The account is not blocked'),
    restricted: flag('Restricted or frozen', 'An active risk restriction or freeze'),
  },
};

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Problems of a rule for an entity type; empty = valid. */
export const ruleProblems = (entity: SegmentEntity, rule: unknown): string[] => {
  const out: string[] = [];
  const r = rule as Partial<SegmentRule> | null;
  if (!r || (r.match !== 'all' && r.match !== 'any')) out.push('match must be "all" or "any"');
  const conditions = Array.isArray(r?.conditions) ? r!.conditions : [];
  if (conditions.length < 1 || conditions.length > 12) out.push('A rule needs 1 to 12 conditions');
  conditions.forEach((c, i) => {
    const at = `Condition ${i + 1}`;
    const def = SEGMENT_FIELDS[entity]?.[c?.field as string];
    if (!def) return void out.push(`${at}: unknown field for a ${entity} segment`);
    if (!SEGMENT_OPS.includes(c.op)) return void out.push(`${at}: unknown operator`);
    if (c.op === 'is_empty' || c.op === 'not_empty') return;
    if (def.type === 'boolean') {
      if (c.op !== 'eq' && c.op !== 'neq') out.push(`${at}: a yes/no field takes "is" or "is not"`);
      if (typeof c.value !== 'boolean') out.push(`${at}: value must be true or false`);
      return;
    }
    if (c.op === 'between') {
      const v = c.value as unknown;
      if (!Array.isArray(v) || v.length !== 2 || !isNum(v[0]) || !isNum(v[1]) || v[0] > v[1]) {
        out.push(`${at}: "between" needs [min, max] with min <= max`);
      }
      return;
    }
    if (!isNum(c.value)) out.push(`${at}: value must be a number`);
    else if (def.unit !== 'stars' && !Number.isInteger(c.value)) out.push(`${at}: value must be a whole number`);
  });
  return out;
};

export const matchesCondition = (facts: Facts, c: SegmentCondition): boolean => {
  const fact = facts[c.field];
  const empty = fact === null || fact === undefined;
  if (c.op === 'is_empty') return empty;
  if (c.op === 'not_empty') return !empty;
  if (empty) return false;
  if (typeof fact === 'boolean') {
    if (c.op === 'eq') return fact === c.value;
    if (c.op === 'neq') return fact !== c.value;
    return false;
  }
  if (c.op === 'between') {
    const v = c.value as [number, number];
    return Array.isArray(v) && fact >= v[0] && fact <= v[1];
  }
  const value = c.value;
  if (!isNum(value)) return false;
  switch (c.op) {
    case 'eq':
      return fact === value;
    case 'neq':
      return fact !== value;
    case 'gt':
      return fact > value;
    case 'gte':
      return fact >= value;
    case 'lt':
      return fact < value;
    case 'lte':
      return fact <= value;
    default:
      return false;
  }
};

/** Does a person with these facts belong to the segment? An empty rule matches nobody. */
export const matchesRule = (facts: Facts, rule: SegmentRule): boolean => {
  if (!rule?.conditions?.length) return false;
  return rule.match === 'any'
    ? rule.conditions.some(c => matchesCondition(facts, c))
    : rule.conditions.every(c => matchesCondition(facts, c));
};

/** Members of several segments counted once (membership may overlap). */
export const distinctMemberCount = (memberLists: string[][]): number => new Set(memberLists.flat()).size;

const OP_TEXT: Record<SegmentOp, string> = {
  eq: 'is',
  neq: 'is not',
  gt: 'more than',
  gte: 'at least',
  lt: 'less than',
  lte: 'at most',
  between: 'between',
  is_empty: 'is empty',
  not_empty: 'is not empty',
};

const valueText = (def: FieldDef | undefined, v: unknown): string => {
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (def?.unit === 'pesewas' && isNum(v)) return `GHS ${(v / 100).toFixed(2)}`;
  return String(v);
};

/** Plain-language form of a rule, for the segment table and the audit trail. */
export const describeRule = (entity: SegmentEntity, rule: SegmentRule): string =>
  (rule?.conditions ?? [])
    .map(c => {
      const def = SEGMENT_FIELDS[entity]?.[c.field];
      const label = def?.label ?? c.field;
      if (c.op === 'is_empty' || c.op === 'not_empty') return `${label} ${OP_TEXT[c.op]}`;
      if (c.op === 'between' && Array.isArray(c.value)) {
        return `${label} between ${valueText(def, c.value[0])} and ${valueText(def, c.value[1])}`;
      }
      return `${label} ${OP_TEXT[c.op]} ${valueText(def, c.value)}`;
    })
    .join(rule?.match === 'any' ? ' OR ' : ' AND ');

type Template = { key: string; name: string; entityType: SegmentEntity; group: string; description: string; rule: SegmentRule };
const all = (...conditions: SegmentCondition[]): SegmentRule => ({ match: 'all', conditions });
const c = (field: string, op: SegmentOp, value?: SegmentCondition['value']): SegmentCondition => ({ field, op, value });

// Default templates = the proposed pilot bands of the Customers & Growth spec.
// A template is only a starting point: it is copied into an editable segment.
export const SEGMENT_TEMPLATES: Template[] = [
  { key: 'customer.registered_no_paid', name: 'Registered, no paid pickup', entityType: 'customer', group: 'Customer lifecycle', description: 'Never had a paid job', rule: all(c('lifetimePaidJobs', 'eq', 0)) },
  { key: 'customer.first_paid', name: 'First paid pickup', entityType: 'customer', group: 'Customer lifecycle', description: 'Exactly one paid job', rule: all(c('lifetimePaidJobs', 'eq', 1)) },
  { key: 'customer.repeat', name: 'Repeat customers', entityType: 'customer', group: 'Customer lifecycle', description: 'Two or more lifetime paid jobs', rule: all(c('lifetimePaidJobs', 'gte', 2)) },
  { key: 'customer.active_30d', name: 'Active customers', entityType: 'customer', group: 'Customer lifecycle', description: 'A paid job in the last 30 days', rule: all(c('paidJobs30d', 'gte', 1)) },
  { key: 'customer.freq_1', name: '1 paid job in 30 days', entityType: 'customer', group: 'Frequency and value', description: 'One paid job in the last 30 days', rule: all(c('paidJobs30d', 'eq', 1)) },
  { key: 'customer.freq_2_3', name: '2-3 paid jobs in 30 days', entityType: 'customer', group: 'Frequency and value', description: 'Two or three paid jobs in the last 30 days', rule: all(c('paidJobs30d', 'between', [2, 3])) },
  { key: 'customer.freq_4_plus', name: '4+ paid jobs in 30 days', entityType: 'customer', group: 'Frequency and value', description: 'Four or more paid jobs in the last 30 days', rule: all(c('paidJobs30d', 'gte', 4)) },
  { key: 'customer.spend_lt_80', name: 'Spend under GHS 80 in 30 days', entityType: 'customer', group: 'Frequency and value', description: 'Paid at least once, under GHS 80 in 30 days', rule: all(c('paidJobs30d', 'gte', 1), c('spendPesewas30d', 'lt', 8000)) },
  { key: 'customer.spend_80_199', name: 'Spend GHS 80-199.99 in 30 days', entityType: 'customer', group: 'Frequency and value', description: 'GHS 80 to GHS 199.99 in 30 days', rule: all(c('spendPesewas30d', 'between', [8000, 19999])) },
  { key: 'customer.spend_200_plus', name: 'Spend GHS 200+ in 30 days', entityType: 'customer', group: 'Frequency and value', description: 'GHS 200 or more in 30 days', rule: all(c('spendPesewas30d', 'gte', 20000)) },
  { key: 'customer.at_risk', name: 'At risk (31-60 days)', entityType: 'customer', group: 'Inactivity', description: 'Paid before; last paid job 31 to 60 days ago', rule: all(c('daysSinceLastPaidJob', 'between', [31, 60])) },
  { key: 'customer.inactive', name: 'Inactive (61-90 days)', entityType: 'customer', group: 'Inactivity', description: 'Last paid job 61 to 90 days ago', rule: all(c('daysSinceLastPaidJob', 'between', [61, 90])) },
  { key: 'customer.dormant', name: 'Dormant (over 90 days)', entityType: 'customer', group: 'Inactivity', description: 'Last paid job more than 90 days ago', rule: all(c('daysSinceLastPaidJob', 'gt', 90)) },
  { key: 'customer.failed_or_expired', name: 'Failed or expired jobs', entityType: 'customer', group: 'Service', description: 'A cancelled or expired job in the last 90 days', rule: all(c('failedOrExpiredJobs90d', 'gte', 1)) },
  { key: 'customer.low_ratings', name: 'Gave a low rating', entityType: 'customer', group: 'Service', description: 'Rated a job 1 or 2 stars in the last 90 days', rule: all(c('lowRatings90d', 'gte', 1)) },
  { key: 'rider.kyc_pending', name: 'New, KYC pending', entityType: 'rider', group: 'Rider activity', description: 'Onboarding not approved yet', rule: all(c('kycVerified', 'eq', false)) },
  { key: 'rider.activated_no_jobs', name: 'Activated, no paid jobs', entityType: 'rider', group: 'Rider activity', description: 'Approved, no completed paid job yet', rule: all(c('kycVerified', 'eq', true), c('lifetimeCompletedJobs', 'eq', 0)) },
  { key: 'rider.active_7d', name: 'Active riders', entityType: 'rider', group: 'Rider activity', description: 'A completed job in the last 7 days', rule: all(c('completedJobs7d', 'gte', 1)) },
  { key: 'rider.inactive_8_30', name: 'Inactive riders (8-30 days)', entityType: 'rider', group: 'Rider activity', description: 'Last completed job 8 to 30 days ago', rule: all(c('daysSinceLastCompletedJob', 'between', [8, 30])) },
  { key: 'rider.dormant', name: 'Dormant riders (over 30 days)', entityType: 'rider', group: 'Rider activity', description: 'Last completed job more than 30 days ago', rule: all(c('daysSinceLastCompletedJob', 'gt', 30)) },
  { key: 'rider.low_rating', name: 'Low rated riders', entityType: 'rider', group: 'Rider performance', description: 'Average under 3 stars on at least 5 ratings in 90 days', rule: all(c('avgRating90d', 'lt', 3), c('ratingCount90d', 'gte', 5)) },
];
