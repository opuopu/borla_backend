// BO-2 (CD-133): campaign rules. Pure: no database. Campaigns are message-only
// (push, SMS, email); there is no discount, code, bonus or reward here.
//
// Chain: Growth prepares -> Operations (capacity) and CX Supervisor (wording)
// -> Founder or a designated deputy activates through the approvals module
// (type `growth.campaign`). The Finance Analyst and Finance Approver steps
// apply only to a campaign that carries spend (`spendOnly`); a message-only
// campaign has none, so it skips them. Nobody signs for their own campaign
// and nobody signs two steps of one campaign.

export const CAMPAIGN_STATUS = {
  DRAFT: 'draft',
  REVIEW: 'review',
  APPROVED: 'approved',
  SCHEDULED: 'scheduled',
  LIVE: 'live',
  PAUSED: 'paused',
  ENDED: 'ended',
  CANCELLED: 'cancelled',
} as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUS)[keyof typeof CAMPAIGN_STATUS];
export const CAMPAIGN_STATUSES = Object.values(CAMPAIGN_STATUS);

export const CAMPAIGN_TYPES = ['engagement', 'retention', 'acquisition', 'rider_activation'] as const;
export const CAMPAIGN_CHANNELS = ['push', 'sms', 'email'] as const;
export type CampaignChannel = (typeof CAMPAIGN_CHANNELS)[number];

/** Campaign channel -> consent channel (consent.constants.ts). */
export const CONSENT_CHANNEL_OF: Record<CampaignChannel, 'in_app' | 'sms' | 'email'> = {
  push: 'in_app',
  sms: 'sms',
  email: 'email',
};

export const DELIVERY_STATUS = {
  PENDING: 'pending',
  SENT: 'sent',
  RECORDED_NOT_SENT: 'recorded_not_sent',
  FAILED: 'failed',
  SUPPRESSED_OPT_OUT: 'suppressed_opt_out',
  SUPPRESSED_FREQUENCY: 'suppressed_frequency',
  SKIPPED: 'skipped',
} as const;

export type ReviewStepKey = 'operations' | 'cx_wording' | 'finance_analyst' | 'finance_approver';
export type ReviewStep = {
  key: ReviewStepKey;
  label: string;
  permission: string;
  after?: ReviewStepKey;
  /** Needed only when the campaign carries spend. */
  spendOnly?: boolean;
};

export const REVIEW_STEPS: ReviewStep[] = [
  { key: 'operations', label: 'Operations: rider supply and zone capacity', permission: 'growth.campaignCapacity:do' },
  { key: 'cx_wording', label: 'CX Supervisor: customer wording', permission: 'growth.campaignWording:do' },
  {
    key: 'finance_analyst',
    label: 'Finance Analyst: contribution and funding',
    permission: 'growth.campaignFinance:prepare',
    spendOnly: true,
  },
  {
    key: 'finance_approver',
    label: 'Finance Approver: financial rules',
    permission: 'growth.campaignFinance:approve',
    after: 'finance_analyst',
    spendOnly: true,
  },
];

export type ReviewEntry = {
  step: ReviewStepKey;
  decision: 'approve' | 'reject';
  byId: string;
  byName?: string | null;
  note?: string | null;
  at: string;
};

export type CampaignLike = {
  id: string;
  status: string;
  preparedById: string;
  reviews: unknown[];
  approvalRequestId: string | null;
  approvedById: string | null;
  approvedAt: Date | null;
  endAt: Date | null;
  /** Campaign spend in pesewas. Absent or 0 = message-only (every release 1 campaign). */
  budgetPesewas?: number | null;
};

type SpendLike = Pick<CampaignLike, 'budgetPesewas'>;

export const hasSpend = (campaign: SpendLike) => (campaign.budgetPesewas ?? 0) > 0;

/** The review steps this campaign needs: the finance steps only when it carries spend. */
export const requiredSteps = (campaign: SpendLike): ReviewStep[] =>
  hasSpend(campaign) ? REVIEW_STEPS : REVIEW_STEPS.filter(s => !s.spendOnly);

export const reviewsOf = (campaign: Pick<CampaignLike, 'reviews'>): ReviewEntry[] =>
  (campaign.reviews ?? []) as ReviewEntry[];

const signedSteps = (campaign: Pick<CampaignLike, 'reviews'>) =>
  new Set(reviewsOf(campaign).filter(r => r.decision === 'approve').map(r => r.step));

export const allStepsSigned = (campaign: Pick<CampaignLike, 'reviews' | 'budgetPesewas'>) => {
  const signed = signedSteps(campaign);
  return requiredSteps(campaign).every(s => signed.has(s.key));
};

/** Why this person cannot sign this step now, or null when they can. */
export const signBlockReason = (
  campaign: CampaignLike,
  stepKey: string,
  actor: { userId: string; permissions: Set<string> },
): string | null => {
  const step = REVIEW_STEPS.find(s => s.key === stepKey);
  if (!step) return 'Unknown review step';
  if (step.spendOnly && !hasSpend(campaign)) return 'This step applies only to a campaign that carries spend';
  if (campaign.status !== CAMPAIGN_STATUS.REVIEW) return 'The campaign is not in review';
  if (campaign.approvalRequestId) return 'Activation was already requested for this campaign';
  if (!actor.permissions.has(step.permission)) return 'You cannot sign this review step';
  if (campaign.preparedById === actor.userId) return 'You cannot review a campaign you prepared';
  const reviews = reviewsOf(campaign);
  if (reviews.some(r => r.decision === 'approve' && r.step === step.key)) return 'This step is already signed';
  if (reviews.some(r => r.decision === 'approve' && r.byId === actor.userId)) {
    return 'You already signed another step of this campaign';
  }
  if (step.after && !signedSteps(campaign).has(step.after)) {
    const before = REVIEW_STEPS.find(s => s.key === step.after);
    return `${before?.label ?? step.after} must sign first`;
  }
  return null;
};

export type ApprovalLike = {
  id: string;
  type: string;
  status: string;
  entityId: string | null;
  makerId: string;
  checkerId: string | null;
};

/** Why the approval (Founder or designated deputy) may not activate the campaign, or null when it may. */
export const activationBlockReason = (campaign: CampaignLike, requestId: string, approverId: string): string | null => {
  if (campaign.status !== CAMPAIGN_STATUS.REVIEW) return 'The campaign is not in review';
  if (campaign.approvalRequestId !== requestId) return 'This approval request is not the current one for the campaign';
  if (!allStepsSigned(campaign)) return 'Not every review step is signed';
  if (campaign.preparedById === approverId) return 'You cannot activate a campaign you prepared';
  if (reviewsOf(campaign).some(r => r.decision === 'approve' && r.byId === approverId)) {
    return 'You cannot activate a campaign you reviewed';
  }
  return null;
};

/**
 * The send guard. A message goes out only for a live campaign whose whole
 * chain is on record: every review step signed, and an approved request of
 * type growth.campaign for this campaign, decided by someone who is neither
 * its preparer nor the maker of the request. Returns the reason sending is
 * blocked, or null when it may send.
 */
export const sendBlockReason = (campaign: CampaignLike, approval: ApprovalLike | null, now: Date): string | null => {
  if (campaign.status !== CAMPAIGN_STATUS.LIVE) return 'not_live';
  if (!campaign.approvalRequestId || !campaign.approvedById || !campaign.approvedAt) return 'not_approved';
  if (!allStepsSigned(campaign)) return 'reviews_incomplete';
  if (campaign.approvedById === campaign.preparedById) return 'self_approved';
  if (!approval || approval.id !== campaign.approvalRequestId) return 'approval_missing';
  if (approval.type !== 'growth.campaign' || approval.entityId !== campaign.id) return 'approval_mismatch';
  if (approval.status !== 'APPROVED' && approval.status !== 'EXECUTED') return 'approval_not_approved';
  if (!approval.checkerId || approval.checkerId !== campaign.approvedById) return 'approval_mismatch';
  if (approval.checkerId === approval.makerId) return 'self_approved';
  if (campaign.endAt && campaign.endAt.getTime() <= now.getTime()) return 'expired';
  return null;
};

const NEXT: Record<string, CampaignStatus[]> = {
  pause: [CAMPAIGN_STATUS.LIVE, CAMPAIGN_STATUS.SCHEDULED],
  resume: [CAMPAIGN_STATUS.PAUSED],
  end: [CAMPAIGN_STATUS.LIVE, CAMPAIGN_STATUS.PAUSED],
  cancel: [
    CAMPAIGN_STATUS.DRAFT,
    CAMPAIGN_STATUS.REVIEW,
    CAMPAIGN_STATUS.APPROVED,
    CAMPAIGN_STATUS.SCHEDULED,
    CAMPAIGN_STATUS.LIVE,
    CAMPAIGN_STATUS.PAUSED,
  ],
};
export type CampaignAction = 'pause' | 'resume' | 'end' | 'cancel';
export const statusesFor = (action: CampaignAction): CampaignStatus[] => NEXT[action];
