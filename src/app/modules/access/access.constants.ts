// P1-FND-3: the 14 roles of CD-61 as 15 profile codes (profile 14 is split
// into Executive and the independent Auditor, CD-43) and the permission table
// of roles-and-permissions.md section 6. This file is the code form of that
// table; change the table in the docs first.

export const PROFILES = [
  'FND',
  'SYS',
  'OPM',
  'DSP',
  'FAN',
  'FAP',
  'CSA',
  'CXS',
  'FRA',
  'CMP',
  'RFM',
  'IAM',
  'GRM',
  'EXE',
  'AUD',
] as const;
export type ProfileCode = (typeof PROFILES)[number];

export type ZoneScopeRule = 'all' | 'assigned' | 'assigned_or_all';

export const PROFILE_INFO: Record<
  ProfileCode,
  { name: string; zoneScope: ZoneScopeRule }
> = {
  FND: { name: 'Super Admin / Founder', zoneScope: 'all' },
  SYS: { name: 'System Administrator', zoneScope: 'all' },
  OPM: { name: 'Operations Manager', zoneScope: 'assigned' },
  DSP: { name: 'Dispatch Officer', zoneScope: 'assigned' },
  FAN: { name: 'Finance Analyst', zoneScope: 'all' },
  FAP: { name: 'Finance Approver', zoneScope: 'all' },
  CSA: { name: 'Customer Support Agent', zoneScope: 'assigned_or_all' },
  CXS: { name: 'Customer Experience Supervisor', zoneScope: 'all' },
  FRA: { name: 'Fraud & Risk Analyst', zoneScope: 'all' },
  CMP: { name: 'Compliance Officer', zoneScope: 'all' },
  RFM: { name: 'Rider / Fleet Manager', zoneScope: 'assigned' },
  IAM: { name: 'Institutional Account Manager', zoneScope: 'all' },
  GRM: { name: 'Growth & Rewards Manager', zoneScope: 'all' },
  EXE: { name: 'Executive (reports)', zoneScope: 'all' },
  AUD: { name: 'Auditor (read-only)', zoneScope: 'all' },
};

// Cell letters: V view, X do, P prepare (maker), A approve (checker),
// R request only, a = approve only above the Founder threshold (the "(A)").
type Cell = 'V' | 'X' | 'P' | 'A' | 'R' | 'a' | '';

// Order of the cells = PROFILES. "-" is an empty cell.
const row = (cells: string): Cell[] => {
  const parts = cells.split(' ').map(c => (c === '-' ? '' : c)) as Cell[];
  if (parts.length !== PROFILES.length) {
    throw new Error(`permission row needs ${PROFILES.length} cells: ${cells}`);
  }
  return parts;
};

//                                           FND SYS OPM DSP FAN FAP CSA CXS FRA CMP RFM IAM GRM EXE AUD
export const PERMISSION_TABLE: Record<string, { label: string; cells: Cell[] }> = {
  'jobs.view': { label: 'View live jobs and map', cells: row('V - V V - - V V V V V V - - V') },
  'jobs.assign': { label: 'Assign / reassign a job; resolve EXPIRED_UNASSIGNED', cells: row('- - X X - - - - - - - - - - -') },
  'jobs.cancel': { label: 'Cancel a job for a customer', cells: row('- - X X - - X X - - - - - - -') },
  'riders.view': { label: 'View rider profile and KYC documents', cells: row('V - V - - - - - V V V - - - V') },
  'riders.onboard': { label: 'Approve / reject rider onboarding; assign zone', cells: row('- - X - - - - - - - X - - - -') },
  'pricing.tariff': { label: 'Tariff, commission %, pricing formula', cells: row('A - R - P - - - - - - - - - V') },
  'pricing.override': { label: 'Per-job price override', cells: row('- - R R P A R - - - - - - - V') },
  'settings.money': { label: 'Money settings', cells: row('A - R - P - - - - - - - - - V') },
  'settings.dispatch': { label: 'Dispatch settings', cells: row('V - A P - - - - - - - - - - V') },
  'settings.technical': { label: 'Technical configuration, integrations', cells: row('- X - - - - - - - - - - - - V') },
  'ledger.view': { label: 'View wallets, ledgers, payments', cells: row('V - - - V V - - V - - - - V V') },
  'ledger.correction': { label: 'Ledger correction', cells: row('- - - - P A - - - - - - - - V') },
  'refunds': { label: 'Manual refund', cells: row('a - - - P A P P - - - - - - V') },
  'payouts.manual': { label: 'Payout batch / manual payout', cells: row('- - - - P A - - - - - - - - V') },
  'payouts.writeoff': { label: 'Bad-debt write-off', cells: row('A - - - P A - - - - - - - - V') },
  'finance.reports': { label: 'Reconciliation and finance reports', cells: row('V - - - X V - - - - - - - V V') },
  'finance.close': { label: 'Prepare and approve the daily reconciliation close (provisional, P2-FIN-1)', cells: row('V - - - P A - - - - - - - - V') },
  'disposal.sites': { label: 'Create / change / deactivate a transfer site', cells: row('- - A - - - - - - P - - - - V') },
  'disposal.evidence': { label: 'Review flagged disposal evidence', cells: row('- - V - - - - - V X V - - - V') },
  'risk.alerts': { label: 'Risk alerts and investigations', cells: row('- - - - - - - - X V - - - - V') },
  'risk.restriction': { label: 'Temporary safety restriction', cells: row('- - A - - - - - X X A - - - V') },
  'risk.freeze': { label: 'Permanent account freeze', cells: row('A - A - - - - - P P P - - - V') },
  'risk.appeal': { label: 'Appeal decision', cells: row('A - A - - - - - - P - - - - V') },
  'support.cases': { label: 'Support cases and customer messages', cells: row('- - V - - - X X - - - - - - V') },
  // P2-SUP-10 (CD-91): read access to serious safety cases (the Founder reads; CXS/OPM act).
  'support.safety': { label: 'Read serious safety cases (Emergency & Safety queue)', cells: row('V - V - - - - V - - - - - - V') },
  // P2-SUP-12 (CD-90): knowledge base. CXS write, agents (CSA), OPM and audit read.
  'support.kb': { label: 'Support knowledge base articles', cells: row('- - V - - - V X - - - - - - V') },
  'support.escalations': { label: 'Escalations, SLA monitoring, QA sampling', cells: row('- - V - - - - X - - - - - V V') },
  // BO-2 (CD-133): OPM, FAP and CXS read campaigns because they sign a review step.
  'growth.campaigns': { label: 'Campaigns, referral and loyalty rules', cells: row('A - V - V V - V - - - - P - V') },
  // BO-2 (CD-132/133): segments (Growth manages, others read) and the campaign review steps.
  'growth.segments': { label: 'Customer and rider segments, audience export', cells: row('V - V - V - - V - - - - X V V') },
  'growth.campaignCapacity': { label: 'Campaign review: rider supply and zone capacity', cells: row('- - X - - - - - - - - - - - V') },
  'growth.campaignWording': { label: 'Campaign review: customer wording', cells: row('- - - - - - - X - - - - - - V') },
  'growth.campaignFinance': { label: 'Campaign review: finance (analyst prepares, approver confirms)', cells: row('- - - - P A - - - - - - - - V') },
  'growth.rewardBudget': { label: 'Reward budget change', cells: row('A - - - V - - - - - - - P - V') },
  // BO-3 (CD-132): retention analytics (read-only figures and recovery lists) and the Business Development register.
  'growth.retention': { label: 'Retention analytics and recovery lists', cells: row('V - V - V - - V - - V - X V V') },
  'growth.bd': { label: 'Business Development leads and opportunities', cells: row('V - V - V - - - - V - X X - V') },
  // BO-4 (BB-06, CD-134): IAM sets up; Operations, Finance and the Founder read.
  'institutional': { label: 'Business accounts, contracts, service levels', cells: row('V - V - V V - - - - - X - - V') },
  // BO-4: a contract version is approved in two steps: Finance approves the
  // terms, then the Founder or a deputy approves the contract.
  'institutional.terms': { label: 'Institutional contract terms (Finance step)', cells: row('- - - - - A - - - - - P - - V') },
  'institutional.contract': { label: 'Institutional contract (Founder or deputy step)', cells: row('A - - - - A - - - - - P - - V') },
  'reports.kpi': { label: 'KPI dashboards and exports', cells: row('V - V - V V - V - - - - - V V') },
  'admin.staff': { label: 'Create staff users; assign non-financial profiles', cells: row('- X - - - - - - - - - - - - V') },
  'admin.privileged': { label: 'Grant FND, FAP or SYS profiles', cells: row('A P - - - - - - - - - - - - V') },
  'admin.audit': { label: 'View the audit log', cells: row('V - - - - V - - - - - - - - V') },
  'admin.breakglass': { label: 'Break-glass access', cells: row('X - - - - - - - - - - - - - V') },
};

export type PermissionLevel =
  | 'view'
  | 'do'
  | 'prepare'
  | 'approve'
  | 'request'
  | 'approve_over_threshold';

const LEVEL_OF: Record<Exclude<Cell, ''>, PermissionLevel> = {
  V: 'view',
  X: 'do',
  P: 'prepare',
  A: 'approve',
  R: 'request',
  a: 'approve_over_threshold',
};

export const permissionKey = (resource: string, level: PermissionLevel) =>
  `${resource}:${level}`;

const IMPLIES_VIEW: PermissionLevel[] = [
  'do',
  'prepare',
  'approve',
  'approve_over_threshold',
];

const buildProfilePermissions = () => {
  const out = {} as Record<ProfileCode, Set<string>>;
  PROFILES.forEach(p => (out[p] = new Set<string>()));
  for (const [resource, def] of Object.entries(PERMISSION_TABLE)) {
    def.cells.forEach((cell, i) => {
      if (!cell) return;
      const set = out[PROFILES[i]];
      const level = LEVEL_OF[cell];
      set.add(permissionKey(resource, level));
      // Doing, preparing or approving implies being able to view (provisional).
      if (IMPLIES_VIEW.includes(level)) set.add(permissionKey(resource, 'view'));
    });
  }
  return out;
};

export const PROFILE_PERMISSIONS = buildProfilePermissions();

export const ALL_PERMISSIONS: string[] = Array.from(
  new Set(Object.values(PROFILE_PERMISSIONS).flatMap(s => Array.from(s))),
).sort();

/**
 * Profiles that carry money/approval power; granting them is itself
 * maker-checker. SEC-FIX-4: FAN is included (it prepares ledger corrections,
 * payouts and write-offs). Support profiles that prepare refunds (CSA, CXS)
 * stay out (provisional): their refunds need a Finance Approver anyway.
 */
export const PRIVILEGED_PROFILES: ProfileCode[] = ['FND', 'FAP', 'SYS', 'FAN'];

const hasActionRight = (p: ProfileCode) =>
  Array.from(PROFILE_PERMISSIONS[p]).some(k =>
    /:(do|prepare|approve|approve_over_threshold)$/.test(k),
  );

/** Pairs one person may not hold together (roles-and-permissions.md section 6, rule 2). */
export const INCOMPATIBLE_PAIRS: [ProfileCode, ProfileCode][] = [
  ['FAN', 'FAP'],
  ['SYS', 'FAP'],
  ['SYS', 'FND'],
  ...PROFILES.filter(p => p !== 'AUD' && hasActionRight(p)).map(
    p => ['AUD', p] as [ProfileCode, ProfileCode],
  ),
];

// Legacy accounts until each is assigned a profile (docs section 2).
export const LEGACY_ACCOUNT_PROFILES: Record<string, ProfileCode> = {
  support_team: 'CSA',
  sales_lead: 'GRM',
};

export const isProfileCode = (v: string): v is ProfileCode =>
  (PROFILES as readonly string[]).includes(v);

// P2-SEC-1 (CD-65): permissions that need a 2FA-verified session. From the
// spec: refunds, ledger correction, payouts, write-off, pricing, money settings
// and privileged profiles at P/A/X level; every approval permission; risk
// freeze, restriction and appeal at X level.
const TWO_FACTOR_MONEY_RESOURCES = [
  'refunds',
  'ledger.correction',
  'payouts.manual',
  'payouts.writeoff',
  'finance.close',
  'pricing.tariff',
  'pricing.override',
  'settings.money',
  'admin.privileged',
];
const TWO_FACTOR_RISK_RESOURCES = ['risk.freeze', 'risk.restriction', 'risk.appeal'];

export const TWO_FACTOR_PERMISSIONS: ReadonlySet<string> = new Set<string>([
  ...TWO_FACTOR_MONEY_RESOURCES.flatMap(r => [
    permissionKey(r, 'do'),
    permissionKey(r, 'prepare'),
    permissionKey(r, 'approve'),
    permissionKey(r, 'approve_over_threshold'),
  ]),
  ...TWO_FACTOR_RISK_RESOURCES.map(r => permissionKey(r, 'do')),
  ...ALL_PERMISSIONS.filter(
    k => k.endsWith(':approve') || k.endsWith(':approve_over_threshold'),
  ),
]);
