// P1-FND-3: maker-checker request types. Each type names the permission that
// lets someone prepare it (maker) and the one that lets someone decide it
// (checker), taken from the table in roles-and-permissions.md section 6.

export type ApprovalTypeDef = {
  label: string;
  makerPermission: string;
  checkerPermission: string;
  /** Amount in pesewas is required (money types). */
  amountRequired: boolean;
  /** Above the Founder threshold the checker must be the Founder or a deputy (CD-60). */
  thresholdApplies: boolean;
  /** Always needs the Founder or a deputy (debt write-off, CD-55). */
  founderAlways: boolean;
  /** Appeal decision (CD-59): the original decider may not decide it. payload.originalDeciderId. */
  appeal: boolean;
  /** A designated Founder deputy (CD-60) may decide it without holding the checker permission. */
  deputyChecks: boolean;
};

/** Whether this person may act as checker of the type: the permission, or a deputy where the type allows one. */
export const holdsCheckerOf = (
  def: ApprovalTypeDef,
  access: { permissions: Set<string>; isFounderDeputy: boolean },
) => access.permissions.has(def.checkerPermission) || (def.deputyChecks && access.isFounderDeputy);

const t = (
  label: string,
  resource: string,
  o: Partial<ApprovalTypeDef> & { maker?: string; checker?: string } = {},
): ApprovalTypeDef => ({
  label,
  makerPermission: o.maker ?? `${resource}:prepare`,
  checkerPermission: o.checker ?? `${resource}:approve`,
  amountRequired: o.amountRequired ?? false,
  thresholdApplies: o.thresholdApplies ?? false,
  founderAlways: o.founderAlways ?? false,
  appeal: o.appeal ?? false,
  deputyChecks: o.deputyChecks ?? false,
});

export const APPROVAL_TYPES = {
  'refund.manual': t('Manual refund', 'refunds', { amountRequired: true, thresholdApplies: true }),
  // P1-MON-HUB4 (CD-119): close a refund the Hubtel Refund API answered
  // "nothing left to refund" for and that never reads Refunded. payload:
  // { refundId, providerEvidence, note }; amountPesewas = the refund amount.
  // P1-MON-HUB4b: above the Founder threshold it needs the Founder or a
  // deputy, as `refund.manual` does.
  'refund.close_confirmed': t('Close of a refund Hubtel has nothing left to refund on', 'refunds', {
    amountRequired: true,
    thresholdApplies: true,
  }),
  'ledger.correction': t('Ledger correction (reversal + replacement)', 'ledger.correction', {
    amountRequired: true,
    thresholdApplies: true,
  }),
  // P1-MON-7 / CD-76: legacy wallet balances. A classification inside the
  // history-based suggestion follows the normal threshold; one that books more
  // as earnings (or less as deposits) than the history supports, and every
  // release of a held amount, always needs the Founder or a deputy.
  'ledger.legacy_opening': t('Legacy wallet balance opening', 'ledger.correction', {
    amountRequired: true,
    thresholdApplies: true,
  }),
  'ledger.legacy_opening_override': t(
    'Legacy wallet balance opening outside the history-based suggestion',
    'ledger.correction',
    // thresholdApplies too, so the Founder (who has no ledger.correction cell)
    // can approve; a deputy still needs ledger.correction:approve.
    { amountRequired: true, founderAlways: true, thresholdApplies: true },
  ),
  'ledger.legacy_release': t('Release of a legacy held amount', 'ledger.correction', {
    amountRequired: true,
    founderAlways: true,
    thresholdApplies: true,
  }),
  // P2-FIN-1 / CD-28: daily reconciliation close. With open exceptions the
  // close needs override + note and the Founder or a deputy (thresholdApplies so
  // the Founder, who holds only finance.close:view, can approve; a deputy still
  // needs finance.close:approve).
  'finance.daily_close': t('Daily reconciliation close', 'finance.close'),
  'finance.daily_close_override': t('Daily reconciliation close with open exceptions', 'finance.close', {
    founderAlways: true,
    thresholdApplies: true,
  }),
  'pricing.override': t('Per-job price override', 'pricing.override', { amountRequired: true }),
  'pricing.tariff': t('Tariff, commission %, pricing formula', 'pricing.tariff'),
  'settings.money': t('Money settings change', 'settings.money'),
  'settings.dispatch': t('Dispatch settings change', 'settings.dispatch'),
  'payout.manual': t('Payout batch / manual payout', 'payouts.manual', { amountRequired: true }),
  // P1-MON-HUB (review): give a stuck withdrawal hold back to the rider after
  // a fresh Hubtel status check shows no record or a failure. payload:
  // { clientReference }; amountPesewas = the withdrawal amount.
  'payout.release': t('Release of a stuck withdrawal hold', 'payouts.manual', {
    amountRequired: true,
    thresholdApplies: true,
  }),
  // P1-MON-HUB2 (CD-117): move money from Borla's Hubtel Collection account to
  // its Disbursement account. amountPesewas = the transfer; no payload.
  'provider.transfer': t('Hubtel Collection to Disbursement transfer', 'payouts.manual', {
    amountRequired: true,
    thresholdApplies: true,
  }),
  // P1-MON-HUB2: accept a payout wallet whose registered name does not match
  // the rider (`payout.verification.mode` = enforce). payload: { riderId }.
  'payout.name_review': t('Payout wallet name mismatch review', 'payouts.manual'),
  'payout.writeoff': t('Bad-debt write-off', 'payouts.writeoff', {
    amountRequired: true,
    founderAlways: true,
  }),
  // BO-4 (BB-06, CD-134): a contract version is approved in two steps. The
  // terms request is decided by Finance; its executor opens the contract
  // request, which always needs the Founder or a deputy. payload:
  // { contractId, versionId, version, institutionId, excludedCheckerIds }.
  'institutional.contract_terms': t('Institutional contract terms (Finance)', 'institutional.terms'),
  'institutional.contract': t('Institutional contract (Founder or deputy)', 'institutional.contract', {
    founderAlways: true,
  }),
  'disposal.site': t('Transfer site create / change / deactivate', 'disposal.sites'),
  'risk.restriction_review': t('Review of a temporary safety restriction', 'risk.restriction', {
    maker: 'risk.restriction:do',
  }),
  'risk.freeze': t('Permanent account freeze', 'risk.freeze'),
  'risk.appeal': t('Appeal decision', 'risk.appeal', { appeal: true }),
  // BO-2: activated by the Founder (growth.campaigns:approve) or a designated deputy.
  'growth.campaign': t('Campaign, referral or loyalty rule', 'growth.campaigns', { deputyChecks: true }),
  'growth.reward_budget': t('Reward budget change', 'growth.rewardBudget'),
  'admin.privileged_profile': t('Grant or remove a privileged (FND, FAP, SYS or FAN) profile', 'admin.privileged'),
  // SEC-FIX-4: privileged changes keep the SYS prepares / Founder approves split.
  'settings.security': t('Security setting change (for example 2FA enforcement)', 'admin.privileged'),
  'admin.2fa_reset': t('Reset 2FA of a staff member who holds money or approval power', 'admin.privileged'),
} satisfies Record<string, ApprovalTypeDef>;

export type ApprovalType = keyof typeof APPROVAL_TYPES;

export const isApprovalType = (v: string): v is ApprovalType =>
  Object.prototype.hasOwnProperty.call(APPROVAL_TYPES, v);

export const APPROVAL_STATUS = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
  EXECUTED: 'EXECUTED',
} as const;

/** A claimed but unfinished execution can be taken over after this long (crash recovery). */
export const EXECUTION_CLAIM_STALE_MS = 5 * 60_000;
