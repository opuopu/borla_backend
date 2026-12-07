// BO-2: segment rule evaluation and the campaign approval / send guards (pure rules).
import {
  describeRule,
  distinctMemberCount,
  matchesRule,
  ruleProblems,
  SEGMENT_TEMPLATES,
  SegmentRule,
} from '../src/app/modules/growth/segment.rules';
import { paidJobFacts } from '../src/app/modules/growth/segment.facts';
import {
  activationBlockReason,
  ApprovalLike,
  CampaignLike,
  allStepsSigned,
  requiredSteps,
  REVIEW_STEPS,
  sendBlockReason,
  signBlockReason,
} from '../src/app/modules/growth/campaign.rules';
import { APPROVAL_TYPES, holdsCheckerOf } from '../src/app/modules/approvals/approval.types';
import { decideDelivery } from '../src/app/modules/growth/campaign.send';

jest.mock('@app/shared/prisma', () => ({ __esModule: true, default: {} }));
jest.mock('../src/app/shared/prisma', () => ({ __esModule: true, default: {} }));
jest.mock('../src/app/utils/mailSender', () => ({ sendEmail: jest.fn() }));

const NOW = new Date('2026-12-07T12:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const template = (key: string) => SEGMENT_TEMPLATES.find(t => t.key === key)!.rule;

describe('segment rules', () => {
  it('counts each paid job once and sums spend in integer pesewas', () => {
    const f = paidJobFacts(
      [
        { personId: 'u', at: daysAgo(2), pricePesewas: 4000 },
        { personId: 'u', at: daysAgo(20), pricePesewas: 4000 },
        { personId: 'u', at: daysAgo(45), pricePesewas: 8000 },
      ],
      NOW,
    );
    expect(f).toEqual({ lifetime: 3, in7: 1, in30: 2, spend30: 8000, daysSinceLast: 2 });
    expect(paidJobFacts([], NOW).daysSinceLast).toBeNull();
  });

  it('applies the inactivity bands at their edges', () => {
    const atRisk = template('customer.at_risk');
    expect(matchesRule({ daysSinceLastPaidJob: 30 }, atRisk)).toBe(false);
    expect(matchesRule({ daysSinceLastPaidJob: 31 }, atRisk)).toBe(true);
    expect(matchesRule({ daysSinceLastPaidJob: 60 }, atRisk)).toBe(true);
    expect(matchesRule({ daysSinceLastPaidJob: 61 }, atRisk)).toBe(false);
    expect(matchesRule({ daysSinceLastPaidJob: 61 }, template('customer.inactive'))).toBe(true);
    expect(matchesRule({ daysSinceLastPaidJob: 91 }, template('customer.dormant'))).toBe(true);
  });

  it('keeps never-booked customers out of the inactivity bands (unknown fact never matches)', () => {
    const never = { daysSinceLastPaidJob: null, lifetimePaidJobs: 0 };
    expect(matchesRule(never, template('customer.dormant'))).toBe(false);
    expect(matchesRule(never, template('customer.at_risk'))).toBe(false);
    expect(matchesRule(never, template('customer.registered_no_paid'))).toBe(true);
    expect(matchesRule(never, { match: 'all', conditions: [{ field: 'daysSinceLastPaidJob', op: 'is_empty' }] })).toBe(true);
  });

  it('applies the spend bands in pesewas', () => {
    expect(matchesRule({ paidJobs30d: 1, spendPesewas30d: 7999 }, template('customer.spend_lt_80'))).toBe(true);
    expect(matchesRule({ paidJobs30d: 0, spendPesewas30d: 0 }, template('customer.spend_lt_80'))).toBe(false);
    expect(matchesRule({ spendPesewas30d: 8000 }, template('customer.spend_80_199'))).toBe(true);
    expect(matchesRule({ spendPesewas30d: 19999 }, template('customer.spend_80_199'))).toBe(true);
    expect(matchesRule({ spendPesewas30d: 20000 }, template('customer.spend_80_199'))).toBe(false);
    expect(matchesRule({ spendPesewas30d: 20000 }, template('customer.spend_200_plus'))).toBe(true);
  });

  it('needs the minimum sample for a rider rating rule', () => {
    const low = template('rider.low_rating');
    expect(matchesRule({ avgRating90d: 2, ratingCount90d: 4 }, low)).toBe(false);
    expect(matchesRule({ avgRating90d: 2, ratingCount90d: 5 }, low)).toBe(true);
    expect(matchesRule({ avgRating90d: null, ratingCount90d: 0 }, low)).toBe(false);
  });

  it('supports any-of rules and an empty rule matches nobody', () => {
    const any: SegmentRule = {
      match: 'any',
      conditions: [
        { field: 'paidJobs30d', op: 'gte', value: 4 },
        { field: 'accountActive', op: 'eq', value: false },
      ],
    };
    expect(matchesRule({ paidJobs30d: 1, accountActive: false }, any)).toBe(true);
    expect(matchesRule({ paidJobs30d: 1, accountActive: true }, any)).toBe(false);
    expect(matchesRule({ paidJobs30d: 9 }, { match: 'all', conditions: [] })).toBe(false);
  });

  it('counts overlapping members once', () => {
    expect(distinctMemberCount([['a', 'b'], ['b', 'c'], ['a']])).toBe(3);
  });

  it('rejects unknown fields, wrong value types and fields of the other entity', () => {
    expect(ruleProblems('customer', template('customer.at_risk'))).toEqual([]);
    for (const t of SEGMENT_TEMPLATES) expect(ruleProblems(t.entityType, t.rule)).toEqual([]);
    expect(ruleProblems('customer', { match: 'all', conditions: [{ field: 'kycVerified', op: 'eq', value: true }] })).toHaveLength(1);
    expect(ruleProblems('customer', { match: 'all', conditions: [{ field: 'paidJobs30d', op: 'gte', value: 'x' }] })).toHaveLength(1);
    expect(ruleProblems('customer', { match: 'all', conditions: [{ field: 'spendPesewas30d', op: 'gte', value: 80.5 }] })).toHaveLength(1);
    expect(ruleProblems('customer', { match: 'all', conditions: [{ field: 'paidJobs30d', op: 'between', value: [5, 1] }] })).toHaveLength(1);
    expect(ruleProblems('rider', { match: 'both', conditions: [] }).length).toBeGreaterThan(0);
    expect(describeRule('customer', template('customer.spend_80_199'))).toBe('Spend (last 30 days) between GHS 80.00 and GHS 199.99');
  });
});

const signed = (step: string, byId: string) => ({ step, decision: 'approve', byId, at: NOW.toISOString() });
const fullReviews = [signed('operations', 'ops'), signed('cx_wording', 'cx'), signed('finance_analyst', 'fan'), signed('finance_approver', 'fap')];
const messageReviews = fullReviews.slice(0, 2);
// The existing chain tests use a spend campaign (all four steps); message-only is tested apart.
const campaign = (over: Partial<CampaignLike> = {}): CampaignLike => ({
  budgetPesewas: 50_000,
  id: 'c1',
  status: 'review',
  preparedById: 'growth',
  reviews: [],
  approvalRequestId: null,
  approvedById: null,
  approvedAt: null,
  endAt: null,
  ...over,
});
const everything = new Set(REVIEW_STEPS.map(s => s.permission));
const approval = (over: Partial<ApprovalLike> = {}): ApprovalLike => ({
  id: 'a1',
  type: 'growth.campaign',
  status: 'EXECUTED',
  entityId: 'c1',
  makerId: 'growth',
  checkerId: 'founder',
  ...over,
});

describe('campaign review chain: no self-approval', () => {
  it('refuses the preparer on every step, even with every permission', () => {
    for (const s of REVIEW_STEPS) {
      const c = campaign({ reviews: s.after ? [signed(s.after, 'other')] : [] });
      expect(signBlockReason(c, s.key, { userId: 'growth', permissions: everything })).toBe(
        'You cannot review a campaign you prepared',
      );
    }
  });

  it('needs the permission of the step', () => {
    expect(signBlockReason(campaign(), 'operations', { userId: 'ops', permissions: new Set(['growth.campaignWording:do']) })).toBe(
      'You cannot sign this review step',
    );
    expect(signBlockReason(campaign(), 'operations', { userId: 'ops', permissions: everything })).toBeNull();
  });

  it('refuses one person signing two steps and the approver before the analyst', () => {
    const c = campaign({ reviews: [signed('finance_analyst', 'fan')] });
    expect(signBlockReason(c, 'finance_approver', { userId: 'fan', permissions: everything })).toBe(
      'You already signed another step of this campaign',
    );
    expect(signBlockReason(c, 'finance_approver', { userId: 'fap', permissions: everything })).toBeNull();
    expect(signBlockReason(campaign(), 'finance_approver', { userId: 'fap', permissions: everything })).toMatch(/must sign first/);
    expect(signBlockReason(campaign({ status: 'draft' }), 'operations', { userId: 'ops', permissions: everything })).toBe(
      'The campaign is not in review',
    );
  });

  it('activation: not by the preparer, not by a reviewer, not before every step is signed', () => {
    const ready = campaign({ reviews: fullReviews, approvalRequestId: 'a1' });
    expect(activationBlockReason(ready, 'a1', 'founder')).toBeNull();
    expect(activationBlockReason(ready, 'a1', 'growth')).toBe('You cannot activate a campaign you prepared');
    expect(activationBlockReason(ready, 'a1', 'fap')).toBe('You cannot activate a campaign you reviewed');
    expect(activationBlockReason(ready, 'other', 'founder')).toMatch(/not the current one/);
    expect(activationBlockReason(campaign({ reviews: fullReviews.slice(0, 3), approvalRequestId: 'a1' }), 'a1', 'founder')).toBe(
      'Not every review step is signed',
    );
    expect(activationBlockReason(campaign({ status: 'draft', reviews: fullReviews, approvalRequestId: 'a1' }), 'a1', 'founder')).toBe(
      'The campaign is not in review',
    );
  });
});

describe('message-only campaign (no spend): finance steps do not apply', () => {
  const noSpend = (over: Partial<CampaignLike> = {}) => campaign({ budgetPesewas: undefined, ...over });

  it('marks only the finance steps as spend-only', () => {
    expect(REVIEW_STEPS.filter(s => s.spendOnly).map(s => s.key)).toEqual(['finance_analyst', 'finance_approver']);
    expect(requiredSteps(noSpend()).map(s => s.key)).toEqual(['operations', 'cx_wording']);
    expect(requiredSteps(noSpend({ budgetPesewas: 0 })).map(s => s.key)).toEqual(['operations', 'cx_wording']);
    expect(requiredSteps(campaign()).map(s => s.key)).toEqual(REVIEW_STEPS.map(s => s.key));
  });

  it('activates and sends with Operations and CX signed, without the finance steps', () => {
    for (const budgetPesewas of [undefined, null, 0]) {
      const ready = noSpend({ budgetPesewas, reviews: messageReviews, approvalRequestId: 'a1' });
      expect(allStepsSigned(ready)).toBe(true);
      expect(activationBlockReason(ready, 'a1', 'founder')).toBeNull();
      const live = { ...ready, status: 'live', approvedById: 'founder', approvedAt: NOW };
      expect(sendBlockReason(live, approval(), NOW)).toBeNull();
    }
  });

  it('still needs both Operations and CX, and keeps no self-approval', () => {
    const half = noSpend({ reviews: messageReviews.slice(0, 1), approvalRequestId: 'a1' });
    expect(activationBlockReason(half, 'a1', 'founder')).toBe('Not every review step is signed');
    const ready = noSpend({ reviews: messageReviews, approvalRequestId: 'a1' });
    expect(activationBlockReason(ready, 'a1', 'growth')).toBe('You cannot activate a campaign you prepared');
    expect(activationBlockReason(ready, 'a1', 'ops')).toBe('You cannot activate a campaign you reviewed');
    expect(signBlockReason(noSpend(), 'operations', { userId: 'growth', permissions: everything })).toBe(
      'You cannot review a campaign you prepared',
    );
  });

  it('refuses a finance sign-off on a campaign without spend', () => {
    expect(signBlockReason(noSpend(), 'finance_analyst', { userId: 'fan', permissions: everything })).toMatch(/carries spend/);
  });

  it('a spend campaign still needs the finance steps to activate and to send', () => {
    const spend = campaign({ budgetPesewas: 1, reviews: messageReviews, approvalRequestId: 'a1' });
    expect(allStepsSigned(spend)).toBe(false);
    expect(activationBlockReason(spend, 'a1', 'founder')).toBe('Not every review step is signed');
    const live = { ...spend, status: 'live', approvedById: 'founder', approvedAt: NOW };
    expect(sendBlockReason(live, approval(), NOW)).toBe('reviews_incomplete');
    expect(activationBlockReason({ ...spend, reviews: fullReviews }, 'a1', 'founder')).toBeNull();
  });

  it('activation checker: the approve permission or a designated deputy, nobody else', () => {
    const def = APPROVAL_TYPES['growth.campaign'];
    const none = new Set<string>();
    expect(holdsCheckerOf(def, { permissions: new Set(['growth.campaigns:approve']), isFounderDeputy: false })).toBe(true);
    expect(holdsCheckerOf(def, { permissions: none, isFounderDeputy: true })).toBe(true);
    expect(holdsCheckerOf(def, { permissions: new Set(['growth.campaigns:prepare']), isFounderDeputy: false })).toBe(false);
    // The deputy route is per type: other types still need their checker permission.
    expect(holdsCheckerOf(APPROVAL_TYPES['growth.reward_budget'], { permissions: none, isFounderDeputy: true })).toBe(false);
    expect(holdsCheckerOf(APPROVAL_TYPES['refund.manual'], { permissions: none, isFounderDeputy: true })).toBe(false);
  });
});

describe('send guard: an unapproved campaign cannot send', () => {
  const live = (over: Partial<CampaignLike> = {}) =>
    campaign({ status: 'live', reviews: fullReviews, approvalRequestId: 'a1', approvedById: 'founder', approvedAt: NOW, ...over });

  it('sends for a live, fully approved campaign', () => {
    expect(sendBlockReason(live(), approval(), NOW)).toBeNull();
  });

  it('blocks every status but live (pause stops new sends)', () => {
    for (const status of ['draft', 'review', 'approved', 'scheduled', 'paused', 'ended', 'cancelled']) {
      expect(sendBlockReason(live({ status }), approval(), NOW)).toBe('not_live');
    }
  });

  it('blocks a live row without the approval on record', () => {
    expect(sendBlockReason(live({ approvalRequestId: null }), approval(), NOW)).toBe('not_approved');
    expect(sendBlockReason(live({ approvedById: null }), approval(), NOW)).toBe('not_approved');
    expect(sendBlockReason(live(), null, NOW)).toBe('approval_missing');
    expect(sendBlockReason(live(), approval({ status: 'PENDING' }), NOW)).toBe('approval_not_approved');
    expect(sendBlockReason(live(), approval({ status: 'REJECTED' }), NOW)).toBe('approval_not_approved');
    expect(sendBlockReason(live(), approval({ entityId: 'c2' }), NOW)).toBe('approval_mismatch');
    expect(sendBlockReason(live(), approval({ type: 'refund.manual' }), NOW)).toBe('approval_mismatch');
    expect(sendBlockReason(live(), approval({ checkerId: 'someone' }), NOW)).toBe('approval_mismatch');
    expect(sendBlockReason(live({ reviews: fullReviews.slice(1) }), approval(), NOW)).toBe('reviews_incomplete');
  });

  it('blocks self-approval and an expired campaign', () => {
    expect(sendBlockReason(live({ approvedById: 'growth' }), approval({ checkerId: 'growth' }), NOW)).toBe('self_approved');
    expect(sendBlockReason(live(), approval({ makerId: 'founder' }), NOW)).toBe('self_approved');
    expect(sendBlockReason(live({ endAt: daysAgo(1) }), approval(), NOW)).toBe('expired');
  });
});

describe('delivery decision', () => {
  const user = { id: 'u', email: 'a@b.c', status: 'active', isDeleted: false };
  const base = { user, channel: 'push' as const, optedInChannels: new Set(['in_app']), overFrequencyLimit: false, configured: true };

  it('excludes users without a marketing opt-in on the channel', () => {
    expect(decideDelivery({ ...base, optedInChannels: new Set() })).toMatchObject({ status: 'suppressed_opt_out', send: false });
    expect(decideDelivery({ ...base, channel: 'sms' })).toMatchObject({ status: 'suppressed_opt_out', send: false });
  });

  it('records but does not send when the channel is not configured', () => {
    expect(decideDelivery({ ...base, configured: false })).toMatchObject({ status: 'recorded_not_sent', send: false });
  });

  it('applies the frequency limit and skips inactive accounts', () => {
    expect(decideDelivery({ ...base, overFrequencyLimit: true })).toMatchObject({ status: 'suppressed_frequency', send: false });
    expect(decideDelivery({ ...base, user: { ...user, status: 'blocked' } })).toMatchObject({ status: 'skipped', send: false });
    expect(decideDelivery(base)).toMatchObject({ status: 'sent', send: true });
  });
});
