import { z } from 'zod';

// P1-FND-1: registry of system settings. A key that is not listed here cannot
// be stored. Money values are integer pesewas (GHS 1 = 100). Defaults are the
// confirmed client values (client-decisions.md); a value the client has not
// confirmed defaults to off/0 (blockers.md).
//
// Changing a value writes a new version (append-only, see SystemSetting in
// prisma/schema.prisma) and always needs a reason. P2-PRC-2: every key has a
// governance class (SETTING_GOVERNANCE below); governed keys change only
// through a maker-checker approval request, technical keys are published
// directly by `settings.technical:do`.

export const GLOBAL_ZONE_KEY = 'global';

const SEMVER = z
  .string()
  .trim()
  .regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/, 'Use x.y.z (for example 1.2.0)');

const pesewas = (max: number) => z.number().int().min(0).max(max);

export type SettingDefinition = {
  description: string;
  unit:
    | 'pesewas'
    | 'seconds'
    | 'minutes'
    | 'basis_points'
    | 'count'
    | 'kg'
    | 'meters'
    | 'time_of_day'
    | 'flag'
    | 'text';
  zoneOverridable: boolean;
  schema: z.ZodTypeAny;
  default: number | string | boolean;
  source: string;
};

// P2-SUP-4 (CD-78): per-priority support SLA targets, in support-hour minutes.
const slaFirstReply = (label: string, minutes: number, source = 'CD-78') => ({
  description: `Support SLA, ${label}: first meaningful human reply within this many support-hour minutes`,
  unit: 'minutes' as const,
  zoneOverridable: false,
  schema: z.number().int().min(1).max(1440),
  default: minutes,
  source,
});
const slaResolution = (label: string, minutes: number, source = 'CD-78') => ({
  description: `Support SLA, ${label}: case resolved within this many support-hour minutes (the awaiting-customer pause is excluded)`,
  unit: 'minutes' as const,
  zoneOverridable: false,
  schema: z.number().int().min(1).max(43_200),
  default: minutes,
  source,
});

// P2-SUP-14 (CD-90): follow-up deadline by priority (support-hour minutes).
const followUpMinutes = (label: string, minutes: number) => ({
  description: `Support follow-up, ${label} case: a promised follow-up (or a wait on the customer, rider or provider) is due within this many support-hour minutes unless the agent sets an earlier time (provisional)`,
  unit: 'minutes' as const,
  zoneOverridable: false,
  schema: z.number().int().min(1).max(43_200),
  default: minutes,
  source: 'CD-90 (value provisional)',
});

// AP-15f (CD-124): department SLA. Time a department has to accept and to resolve a case
// handed to it (support-hour minutes). 30 min / 8 h for every department until the client gives values.
const departmentAccept = (label: string) => ({
  description: `Department SLA, ${label}: accept a case handed to the department within this many support-hour minutes (provisional)`,
  unit: 'minutes' as const,
  zoneOverridable: false,
  schema: z.number().int().min(1).max(1440),
  default: 30,
  source: 'CD-124 (value provisional)',
});
const departmentResolve = (label: string) => ({
  description: `Department SLA, ${label}: resolve a case handed to the department within this many support-hour minutes (provisional)`,
  unit: 'minutes' as const,
  zoneOverridable: false,
  schema: z.number().int().min(1).max(43_200),
  default: 480,
  source: 'CD-124 (value provisional)',
});

// P2-SUP-5 (CD-80): internal team task deadlines (support-hour minutes) and who is notified.
const taskAck = (label: string, minutes: number) => ({
  description: `Support team task, ${label}: acknowledge within this many support-hour minutes`,
  unit: 'minutes' as const,
  zoneOverridable: false,
  schema: z.number().int().min(1).max(1440),
  default: minutes,
  source: 'CD-80',
});
const taskAction = (label: string, minutes: number, source = 'CD-80') => ({
  description: `Support team task, ${label}: complete within this many support-hour minutes`,
  unit: 'minutes' as const,
  zoneOverridable: false,
  schema: z.number().int().min(1).max(43_200),
  default: minutes,
  source,
});
// P2-SUP-10 (CD-92): minutes an agent has to accept an auto-assigned case, by priority.
const acceptMinutes = (label: string, minutes: number, source: string) => ({
  description: `Support-hour minutes an agent has to accept ${label} priority auto-assigned case; after that it returns to the shared queue and the CX Supervisor is alerted`,
  unit: 'minutes' as const,
  zoneOverridable: false,
  schema: z.number().int().min(1).max(1440),
  default: minutes,
  source,
});
const IDS = /^\s*([a-f\d]{24}(\s*[,;\s]\s*[a-f\d]{24})*)?\s*$/i;
const idList = (label: string) => ({
  description: `${label}: user ids separated by commas; empty = nobody is notified at this step`,
  unit: 'text' as const,
  zoneOverridable: false,
  schema: z.string().max(1000).regex(IDS, 'Use 24-character user ids separated by commas'),
  default: '',
  source: 'CD-80 (who holds the role is an owner choice)',
});

// BO-3: chance (percent) that an opportunity in the stage is won; used only for the weighted pipeline forecast.
const bdProbability = (stage: string, value: number) => ({
  description: `Business Development: win probability (percent) of the ${stage} stage, for the weighted pipeline forecast (provisional)`,
  unit: 'count' as const,
  zoneOverridable: false,
  schema: z.number().int().min(0).max(100),
  default: value,
  source: 'CD-132 (provisional)',
});

// BO-1 (CD-129): who the department SLA ladder tells.
const departmentSupervisor = (d: string) => ({
  ...idList(`Department SLA, ${d} supervisor`),
  description: `Department SLA, ${d} supervisor (alerted at 75%): user ids separated by commas; empty = the team leads of the department (Support: the CX Supervisor)`,
  source: 'CD-129 (who holds the role is an owner choice)',
});
const departmentHead = (d: string) => ({
  ...idList(`Department SLA, ${d} head`),
  description: `Department SLA, ${d} department head (alerted at a breach): user ids separated by commas; empty = the department supervisor`,
  source: 'CD-129 (who holds the role is an owner choice)',
});

export const SETTINGS = {
  'wallet.minimumOperatingBalance': {
    description:
      'Rider operating wallet minimum; below it the rider is not in the dispatch pool and cannot accept',
    unit: 'pesewas',
    // CD-06 sets one minimum; zone overrides wait for a client decision.
    zoneOverridable: false,
    schema: pesewas(1_000_000),
    default: 2000,
    source: 'CD-06',
  },
  'wallet.minimumBalanceGrace': {
    description: 'Grace below the operating wallet minimum (no grace)',
    unit: 'pesewas',
    zoneOverridable: false,
    // CD-06: no automatic grace. Locked to 0 until the client changes that.
    schema: z.literal(0),
    default: 0,
    source: 'CD-06',
  },
  'dispatch.offerTimeoutSeconds': {
    description: 'Time a rider has to accept an offer before the next rider is tried',
    unit: 'seconds',
    zoneOverridable: true,
    schema: z.number().int().min(10).max(300),
    default: 30,
    source: 'CD-13',
  },
  'dispatch.matchingValidityMinutes': {
    description:
      'Maximum matching time from dispatch start (creation, or for a scheduled job its dispatch start), then EXPIRED_UNASSIGNED',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(15).max(1440),
    default: 120,
    source: 'CD-12',
  },
  // MA-5e2: scheduled pickup windows (provisional, not client-confirmed).
  // Times are Ghana time (Africa/Accra = UTC all year, no DST).
  'booking.schedule.minLeadMinutes': {
    description: 'Earliest scheduled pickup: at least this many minutes from now',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(1440),
    default: 60,
    source: 'MA-5e2 (provisional)',
  },
  'booking.schedule.maxDaysAhead': {
    description: 'Latest scheduled pickup: this many calendar days after today (Ghana time)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(60),
    default: 7,
    source: 'MA-5e2 (provisional)',
  },
  'booking.schedule.slotMinutes': {
    description: 'Length of one scheduled pickup slot; slots start at the window start',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(15).max(240),
    default: 60,
    source: 'MA-5e2 (provisional)',
  },
  'booking.schedule.windowStart': {
    description: 'First scheduled pickup slot of the day, Ghana time, HH:mm',
    unit: 'time_of_day',
    zoneOverridable: false,
    schema: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24 h)'),
    default: '06:00',
    source: 'MA-5e2 (provisional)',
  },
  'booking.schedule.windowEnd': {
    description: 'End of the scheduled pickup day, Ghana time, HH:mm (the last slot ends here)',
    unit: 'time_of_day',
    zoneOverridable: false,
    schema: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24 h)'),
    default: '18:00',
    source: 'MA-5e2 (provisional)',
  },
  'booking.schedule.dispatchLeadMinutes': {
    description: 'A scheduled job starts its rider search this many minutes before the slot',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(720),
    default: 30,
    source: 'MA-5e2 (provisional)',
  },
  'dispatch.maxLiveOffersPerRider': {
    description: 'Live offers one rider may hold at the same time (1 = one offer at a time)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(10),
    default: 1,
    source: 'E2E-70 (provisional)',
  },
  'dispatch.offersPerWave': {
    description: 'Riders offered the job at the same time (1 = sequential)',
    unit: 'count',
    zoneOverridable: true,
    schema: z.number().int().min(1).max(10),
    default: 1,
    source: 'jobs-and-dispatch.md section 4',
  },
  'dispatch.vehicleCapacityBags': {
    description:
      'Standard bags a rider can carry at once (jobs collected but not yet deposited count); a job that does not fit is not offered (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(100),
    default: 10,
    source: 'PD-09 (pending client confirmation)',
  },
  'dispatch.walletGateEnabled': {
    description:
      'Apply the operating wallet minimum to dispatch and accept; off until the operating wallet and top-ups exist (P1-MON-2)',
    unit: 'flag',
    zoneOverridable: false,
    schema: z.boolean(),
    default: false,
    source: 'CD-06 (sequencing: P1-MON-2, Hubtel top-ups X44)',
  },
  'payout.scheduledTime': {
    description: 'Daily scheduled payout time, Ghana time (Africa/Accra), HH:mm',
    unit: 'time_of_day',
    zoneOverridable: false,
    schema: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24 h)'),
    default: '18:00',
    source: 'CD-39',
  },
  'reconciliation.runTime': {
    description:
      'Daily reconciliation run time (Ghana time = UTC), HH:mm; reconciles the previous day (CD-28, provisional)',
    unit: 'time_of_day',
    zoneOverridable: false,
    schema: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24 h)'),
    default: '01:00',
    source: 'CD-28 (P2-FIN-1, provisional)',
  },
  'reconciliation.tolerancePesewas': {
    description:
      'Largest difference (pesewas) between the ledger, Hubtel and the bank that is still treated as a match (0 = exact)',
    unit: 'pesewas',
    zoneOverridable: false,
    schema: pesewas(10_000),
    default: 0,
    source: 'CD-28 (P2-FIN-1, provisional)',
  },
  'payout.scheduledEnabled': {
    description:
      'Run the daily scheduled payout of withdrawable earnings; off until the owner configures Hubtel (send money)',
    unit: 'flag',
    zoneOverridable: false,
    schema: z.boolean(),
    default: false,
    source: 'CD-39, CD-70',
  },
  'payout.minimumAmount': {
    description: 'Minimum payout amount',
    unit: 'pesewas',
    zoneOverridable: false,
    schema: pesewas(1_000_000),
    default: 2000,
    source: 'CD-39',
  },
  'payout.maximumPerDay': {
    description: 'Maximum payout per rider per day',
    unit: 'pesewas',
    zoneOverridable: false,
    schema: pesewas(100_000_000),
    default: 200_000,
    source: 'CD-39',
  },
  'payout.extraWithdrawalFee': {
    description:
      'Fee for an extra or instant withdrawal, disclosed before confirming (amount not confirmed: 0)',
    unit: 'pesewas',
    zoneOverridable: false,
    schema: pesewas(100_000),
    default: 0,
    source: 'CD-39, CD-35',
  },
  'commission.rateBasisPoints': {
    description:
      'Borla commission on the final approved price before tax (2500 = 25%); published by the Founder',
    unit: 'basis_points',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(10_000),
    default: 2500,
    source: 'CD-01',
  },
  'pricing.standardBagPrice': {
    description:
      'Price of one standard bag (up to the weight limit); the setting version is the price book version on each quote',
    unit: 'pesewas',
    zoneOverridable: false,
    schema: z.number().int().min(100).max(1_000_000),
    default: 4000,
    source: 'CD-09, CD-30',
  },
  'pricing.standardBagMaxWeightKg': {
    description:
      'Reference maximum weight of one standard bag; above it a revised quotation is expected',
    unit: 'kg',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(100),
    default: 13,
    source: 'CD-09, CD-30',
  },
  'pricing.maxBagsPerJob': {
    description:
      'Most standard bags one job can be priced for automatically; above it Operations handles the request (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(100),
    default: 10,
    source: 'User decision 2026-11-12 (pending client confirmation)',
  },
  'pricing.revisedQuoteTimeoutMinutes': {
    description:
      'Time the customer has to accept or reject a revised quote; after it the original quote stays (provisional)',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(2).max(120),
    default: 15,
    source: 'Realistic default 2026-11-12 (pending client confirmation)',
  },
  'approvals.founderThresholdPesewas': {
    description:
      'Refunds and ledger corrections above this amount also need the Founder or a designated deputy (GHS 500)',
    unit: 'pesewas',
    zoneOverridable: false,
    schema: pesewas(100_000_000),
    default: 50_000,
    source: 'CD-60',
  },
  'support.email': {
    description: 'Support email shown in the apps and emails',
    unit: 'text',
    zoneOverridable: false,
    schema: z.string().trim().email().max(100),
    default: 'support@borlaborla.com',
    source: 'CD-67 (client, 2026-11-12)',
  },
  'support.phone': {
    description: 'Support phone number shown in the apps (placeholder until Borla supplies one)',
    unit: 'text',
    zoneOverridable: false,
    schema: z.string().trim().min(5).max(30),
    default: '+233 00 000 0000',
    source: 'CD-67 (placeholder)',
  },
  // P1-TAX-1 (CD-115): tax is added on top of the service price, three lines
  // on the same base, each rounded half-up to the pesewa. Fixed on each quote
  // when priced, so a change never reprices an existing job.
  'tax.vatBasisPoints': {
    description:
      'VAT added on top of the service price (1500 = 15%); commission is computed on the price before tax',
    unit: 'basis_points',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(5_000),
    default: 1500,
    source: 'CD-115',
  },
  'tax.nhilBasisPoints': {
    description: 'NHIL added on top of the service price, same base as VAT (250 = 2.5%)',
    unit: 'basis_points',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(5_000),
    default: 250,
    source: 'CD-115',
  },
  'tax.getFundBasisPoints': {
    description: 'GETFund levy added on top of the service price, same base as VAT (250 = 2.5%)',
    unit: 'basis_points',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(5_000),
    default: 250,
    source: 'CD-115',
  },
  'payment.momoRetryMinutes': {
    description:
      'After collection, time the customer has to retry MoMo or switch to cash; then the job completes with a customer receivable',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(240),
    default: 10,
    source: 'CD-52',
  },
  'payments.momoCustomerFeeBasisPoints': {
    description:
      'DEPRECATED (P1-MON-HUB5), no longer read: the checkout fee estimate now comes from the Hubtel published consumer-pays fee table (utils/hubtelFees.ts). Was: estimated MoMo checkout fee in basis points, display only',
    unit: 'basis_points',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(1_000),
    default: 0,
    source: 'CD-50 (MA-1y; deprecated by P1-MON-HUB5)',
  },
  'wallet.debtBlockThreshold': {
    description:
      'Undisputed commission a rider may owe; above it the rider cannot take new jobs (applied with the wallet gate)',
    unit: 'pesewas',
    zoneOverridable: false,
    schema: pesewas(10_000_000),
    default: 10_000,
    source: 'CD-55',
  },
  // P1-MON-HUB (review): Send Money payouts. A payout or refund payout that
  // was marked failed is still re-checked for this many days (Hubtel can pay
  // late); a withdrawal that stays pending without a usable Hubtel status
  // raises a Finance alert after this many minutes (and may then be released
  // by a `payout.release` approval).
  'payout.failedRecheckDays': {
    description:
      'Days a failed withdrawal, bonus or Send Money refund is still re-checked with Hubtel for a late success (0 = never)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(30),
    default: 3,
    source: 'P1-MON-HUB money review (provisional)',
  },
  'payout.stuckAlertMinutes': {
    description:
      'Minutes after which a withdrawal or bonus still pending without a final Hubtel status raises a Finance alert; also the minimum age before Finance may release the hold',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(10).max(10_080),
    default: 30,
    source: 'P1-MON-HUB money review (provisional)',
  },
  'refund.providerCallsEnabled': {
    description:
      'Send approved refunds to Hubtel automatically; off until the owner configures Hubtel (Finance marks them paid by hand meanwhile)',
    unit: 'flag',
    zoneOverridable: false,
    schema: z.boolean(),
    default: false,
    source: 'CD-40, CD-70',
  },
  // P1-MON-HUB2 (CD-117): Hubtel allows every API Borla needs, so the Refund
  // API is the default transport; Send Money stays the fallback (CD-116).
  'refund.provider': {
    description:
      'How an approved refund is paid when provider calls are on: refundApi = Hubtel Refund API when it can take the refund (full amount of a mobile money payment, at least GHS 1, inside the age limit), Send Money for every other refund and when the Refund API answers that the order is not eligible; sendMoney = always Hubtel Send Money to the customer account phone number',
    unit: 'text',
    zoneOverridable: false,
    schema: z.enum(['sendMoney', 'refundApi']),
    default: 'refundApi',
    source: 'CD-117',
  },
  // P1-MON-HUB4 (CD-119): two-person close of a "nothing left" refund.
  'refund.closeConfirmed.minWaitHours': {
    description:
      'Hours that must pass after the Hubtel Refund API answered "nothing left to refund" before Finance may ask to close that refund with Hubtel evidence (refund.close_confirmed approval)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(720),
    default: 24,
    source: 'CD-119 (owner decision 2026-12-01)',
  },
  'refund.api.maxAgeDays': {
    description:
      'A payment older than this many days is not sent to the Hubtel Refund API (Hubtel limit: 45 days); its refund is paid by Send Money',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(45),
    default: 45,
    source: 'CD-117 (Hubtel Refund API)',
  },
  'refund.api.orderIdSource': {
    description:
      'Which stored Hubtel id is sent to the Refund API as the order id: checkoutId (from the checkout response) or transactionId (from the payment status check). The sandbox accepts the transactionId only (2026-12-01); a checkoutId gets 4040',
    unit: 'text',
    zoneOverridable: false,
    schema: z.enum(['checkoutId', 'transactionId']),
    default: 'transactionId',
    source: 'CD-117 (sandbox run 2026-12-01)',
  },
  // P1-MON-HUB2 (CD-117): Disbursement balance pre-check, top-up and wallet
  // name lookup. None of these changes an amount or a payout rule.
  'payout.balanceCheck.enabled': {
    description:
      'Read the Hubtel Disbursement balance before a withdrawal, bonus or Send Money refund; when it does not cover the amount plus the fee estimate the send waits (the withdrawal hold is kept) and the Founders are alerted. If the balance cannot be read the send goes ahead',
    unit: 'flag',
    zoneOverridable: false,
    schema: z.boolean(),
    default: true,
    source: 'CD-117',
  },
  'payout.balanceCheck.feeSource': {
    description:
      'Where the fee estimate of the balance pre-check comes from: hubtel_table = the Hubtel published Send Money fee table (utils/hubtelFees.ts, read 2026-12-01); basis_points = the older flat percent in payout.balanceCheck.feeBasisPoints. An estimate only: it delays a send, it never changes an amount or the ledger',
    unit: 'text',
    zoneOverridable: false,
    schema: z.enum(['hubtel_table', 'basis_points']),
    default: 'hubtel_table',
    source: 'CD-117 (P1-MON-HUB5)',
  },
  // P1-MON-HUB6 (CD-118, owner 2026-12-01): Hubtel's fee page is the source of
  // truth for the Send Money fee. Borla bears it either way.
  // STORE-2b (provisional): KYC documents of a deleted rider.
  'privacy.kycRetentionDays': {
    description:
      'Days the KYC documents of a deleted rider account are kept (the retention date is stored at deletion; provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(3650),
    default: 90,
    source: 'STORE-2b (provisional)',
  },
  'payout.feeMode': {
    description:
      'How Hubtel takes the Send Money fee of a withdrawal, bonus or Send Money refund. from_principal = Hubtel takes the fee out of the amount sent (Hubtel fee page, https://explore.hubtel.com/legal/service-fees/): the request amount is raised by the fee estimate so the rider or customer still receives the full payout. on_top = Hubtel adds the fee to the amount (sandbox behaviour): the request amount is the payout itself. The hold, the refund amount and the ledger payout stay the payout; the fee posted is the one Hubtel reports',
    unit: 'text',
    zoneOverridable: false,
    schema: z.enum(['from_principal', 'on_top']),
    default: 'from_principal',
    source: 'CD-118 (P1-MON-HUB6, owner 2026-12-01)',
  },
  'payout.balanceCheck.feeBasisPoints': {
    description:
      'Used only when payout.balanceCheck.feeSource is basis_points: fee estimate added to the amount in the balance pre-check, in basis points of the amount (100 = 1%), rounded up',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(1000),
    default: 100,
    source: 'CD-117 (fallback since P1-MON-HUB5)',
  },
  'payout.lowBalanceAlertPesewas': {
    description:
      'Alert the Founders when the Hubtel Disbursement balance falls below this amount (0 = no alert)',
    unit: 'pesewas',
    zoneOverridable: false,
    schema: pesewas(100_000_000),
    default: 20_000,
    source: 'CD-117 (provisional)',
  },
  'payout.autoTopUp': {
    description:
      'Provisional, off by default: when queued payouts do not fit the Disbursement balance, the payout sweep may move the shortfall from the Hubtel Collection account without an approval, up to the daily cap. Off = every transfer needs a provider.transfer approval',
    unit: 'flag',
    zoneOverridable: false,
    schema: z.boolean(),
    default: false,
    source: 'CD-117 (provisional)',
  },
  'payout.autoTopUp.dailyCapPesewas': {
    description:
      'Most the automatic top-up may move from Collection to Disbursement in one day (0 = nothing)',
    unit: 'pesewas',
    zoneOverridable: false,
    schema: pesewas(1_000_000_000),
    default: 0,
    source: 'CD-117 (provisional)',
  },
  'payout.verification.mode': {
    description:
      'Hubtel wallet name lookup at a rider\'s first payout to a number: off = no lookup; record = store the looked-up name and flag a mismatch for Finance, never stops a payout; enforce = also refuse a number that is not a registered wallet and hold a payout whose wallet name does not match until a payout.name_review approval',
    unit: 'text',
    zoneOverridable: false,
    schema: z.enum(['off', 'record', 'enforce']),
    default: 'record',
    source: 'CD-117 (provisional name rule)',
  },
  'hubtel.callbackAllowedIps': {
    description:
      'Hubtel callback source addresses, separated by commas (Checkout 108.129.40.25, Send Money 18.202.122.131). A callback from another address is only logged; it is still verified by a status check. Empty = no check',
    unit: 'text',
    zoneOverridable: false,
    schema: z
      .string()
      .max(500)
      .regex(/^\s*$|^\s*[0-9a-fA-F:.]+(\s*,\s*[0-9a-fA-F:.]+)*\s*$/, 'Use IP addresses separated by commas'),
    default: '108.129.40.25,18.202.122.131',
    source: 'CD-116',
  },
  // P1-DSP-3: late rider (CD-38) and repeated drops (CD-57).
  'dispatch.lateWarnAfterMinutes': {
    description:
      'Minutes after the rider ETA when the rider is warned and asked to confirm or give a new ETA',
    unit: 'minutes',
    zoneOverridable: true,
    schema: z.number().int().min(1).max(60),
    default: 5,
    source: 'CD-38',
  },
  'dispatch.lateReassignAfterMinutes': {
    description:
      'Minutes after the rider ETA when the job is taken from the rider and re-matched (same Job ID)',
    unit: 'minutes',
    zoneOverridable: true,
    schema: z.number().int().min(2).max(120),
    default: 10,
    source: 'CD-38',
  },
  'dispatch.defaultEtaMinutes': {
    description:
      'ETA used when the rider position is unknown at accept (provisional)',
    unit: 'minutes',
    zoneOverridable: true,
    schema: z.number().int().min(5).max(180),
    default: 30,
    source: 'Realistic default 2026-11-12 (pending client confirmation)',
  },
  'dispatch.maxEtaExtensionMinutes': {
    description:
      'Longest new ETA a rider can propose (the customer must accept it) (provisional)',
    unit: 'minutes',
    zoneOverridable: true,
    schema: z.number().int().min(5).max(120),
    default: 30,
    source: 'Realistic default 2026-11-12 (pending client confirmation)',
  },
  'dispatch.maxResumesPerJob': {
    description:
      'Times staff can resume a paused job; after that only cancel with automatic refund, so a job is never postponed indefinitely (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(10),
    default: 2,
    source: 'CD-73 (limit provisional)',
  },
  'dispatch.reassignmentPauseAfterRiders': {
    description:
      'Different riders who dropped a job before automatic reassignment pauses and Operations is alerted',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(2).max(20),
    default: 3,
    source: 'CD-57',
  },
  // P1-DSP-5: capacity by weight and volume per vehicle type (CD-49). A rider
  // without a vehicle type uses dispatch.vehicleCapacityBags and the default
  // weight/volume below. All values are provisional until Operations confirms.
  // AP-16a (BB-04): Rider and zone command figures. Display only; dispatch does
  // not read them. All provisional until Operations confirms.
  'operations.command.jobsPerRiderPerHour': {
    description: 'Jobs one rider can serve in an hour, used for the recruitment target (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(20),
    default: 2,
    source: 'AP-16a (provisional)',
  },
  'operations.command.forecastHours': {
    description: 'Hours ahead covered by predicted demand (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(12),
    default: 3,
    source: 'AP-16a (provisional)',
  },
  'operations.command.demandHistoryWeeks': {
    description: 'Past weeks averaged for predicted demand, same weekday and hour (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(12),
    default: 4,
    source: 'AP-16a (provisional)',
  },
  'operations.command.activeRiderDays': {
    description: 'A rider who accepted a job within this many days counts as active for recruitment (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(31),
    default: 7,
    source: 'AP-16a (provisional)',
  },
  'operations.command.heatmapDays': {
    description: 'Default days of pickups shown on the demand and response heatmaps (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(31),
    default: 7,
    source: 'AP-16a (provisional)',
  },
  'dispatch.bagVolumeLitres': {
    description: 'Planning volume of one standard bag; nominal planning figure (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(500),
    default: 100,
    source: 'CD-49, CD-71 (owner)',
  },
  'dispatch.vehicle.default.maxWeightKg': {
    description: 'Nominal planning weight capacity (not a verified safe load) for a rider with no vehicle type (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(5000),
    default: 130,
    source: 'CD-49, CD-71 (owner)',
  },
  'dispatch.vehicle.default.maxVolumeLitres': {
    description: 'Nominal planning volume capacity (not a verified safe load) for a rider with no vehicle type (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(50000),
    default: 1000,
    source: 'CD-49, CD-71 (owner)',
  },
  'dispatch.vehicle.tricycle.maxBags': {
    description: 'Most standard bags a tricycle carries at once, nominal planning capacity (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(100),
    default: 10,
    source: 'CD-49, PD-09 (provisional)',
  },
  'dispatch.vehicle.tricycle.maxWeightKg': {
    description: 'Nominal planning weight capacity (not a verified safe load) of a tricycle (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(5000),
    default: 130,
    source: 'CD-49, CD-71 (owner)',
  },
  'dispatch.vehicle.tricycle.maxVolumeLitres': {
    description: 'Nominal planning volume capacity (not a verified safe load) of a tricycle (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(50000),
    default: 1000,
    source: 'CD-49, CD-71 (owner)',
  },
  'dispatch.vehicle.motorbike.maxBags': {
    description: 'Most standard bags a motorbike carries at once, nominal planning capacity (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(100),
    default: 2,
    source: 'CD-49, CD-71 (owner)',
  },
  'dispatch.vehicle.motorbike.maxWeightKg': {
    description: 'Nominal planning weight capacity (not a verified safe load) of a motorbike (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(5000),
    default: 30,
    source: 'CD-49, CD-71 (owner)',
  },
  'dispatch.vehicle.motorbike.maxVolumeLitres': {
    description: 'Nominal planning volume capacity (not a verified safe load) of a motorbike (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(50000),
    default: 200,
    source: 'CD-49, CD-71 (owner)',
  },
  'dispatch.vehicle.pickup.maxBags': {
    description: 'Most standard bags a pickup truck carries at once, nominal planning capacity (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(100),
    default: 30,
    source: 'CD-49, CD-71 (owner)',
  },
  'dispatch.vehicle.pickup.maxWeightKg': {
    description: 'Nominal planning weight capacity (not a verified safe load) of a pickup truck (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(5000),
    default: 390,
    source: 'CD-49, CD-71, CD-136 (30 bags x 13 kg)',
  },
  'dispatch.vehicle.pickup.maxVolumeLitres': {
    description: 'Nominal planning volume capacity (not a verified safe load) of a pickup truck (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(50000),
    default: 3000,
    source: 'CD-49, CD-71 (owner)',
  },
  'dispatch.vehicle.van.maxBags': {
    description: 'Most standard bags a van carries at once, nominal planning capacity (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(200),
    default: 50,
    source: 'CD-49, CD-71 (owner)',
  },
  'dispatch.vehicle.van.maxWeightKg': {
    description: 'Nominal planning weight capacity (not a verified safe load) of a van (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(5000),
    default: 650,
    source: 'CD-49, CD-71, CD-136 (50 bags x 13 kg)',
  },
  'dispatch.vehicle.van.maxVolumeLitres': {
    description: 'Nominal planning volume capacity (not a verified safe load) of a van (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(50000),
    default: 5000,
    source: 'CD-49, CD-71 (owner)',
  },
  // P1-DSP-5: disposal trip (CD-44, CD-62).
  'disposal.geofenceRadiusMeters': {
    description:
      'Default radius around a station within which the rider must be to arrive; a station can override it',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(10).max(2000),
    default: 100,
    source: 'CD-44',
  },
  'disposal.requireTripForCompletion': {
    description:
      'When on, a job can only be taken to a site and completed through a disposal trip (geofence, photo); off keeps the legacy one-button flow for the old app',
    unit: 'flag',
    zoneOverridable: false,
    schema: z.boolean(),
    default: false,
    source: 'CD-23, CD-44 (on when the new mobile app ships)',
  },
  'disposal.minDwellSeconds': {
    description:
      'Shortest time between arrival at the site and the disposal photo; less is flagged for review (provisional)',
    unit: 'seconds',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(1800),
    default: 60,
    source: 'disposal-proof.md section 5 (provisional)',
  },
  'disposal.maxArrivalAgeMinutes': {
    description:
      'Longest time the rider can take from arrival to photo before the trip is flagged (provisional)',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(5).max(480),
    default: 120,
    source: 'disposal-proof.md section 5 (provisional)',
  },
  'disposal.maxClockSkewSeconds': {
    description:
      'Largest device clock difference for which the device capture time of a disposal photo is trusted (provisional)',
    unit: 'seconds',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(3600),
    default: 300,
    source: 'CD-75 (value provisional)',
  },
  'disposal.minorFlagReviewMinutes': {
    description: 'Review target for a minor disposal flag (staffed Compliance hours)',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(1440),
    default: 15,
    source: 'CD-62',
  },
  'disposal.seriousFlagReviewMinutes': {
    description: 'Review target for a serious disposal flag (one business day)',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(60).max(10080),
    default: 1440,
    source: 'CD-62',
  },
  'cancellation.feeEnabled': {
    description:
      'Charge the cancellation fee after the rider arrived; off until the Terms disclose it',
    unit: 'flag',
    zoneOverridable: false,
    schema: z.boolean(),
    default: false,
    source: 'CD-41, CD-56',
  },
  'cancellation.feeAfterArrivalPesewas': {
    description: 'Cancellation fee after the rider arrived (100% to the rider, separate charge)',
    unit: 'pesewas',
    zoneOverridable: false,
    schema: pesewas(100_000),
    default: 500,
    source: 'CD-41, CD-56',
  },
  'cancellation.travelGraceMinutes': {
    description:
      'Minutes after acceptance a cancel still counts as before the rider started travelling (free, no warning; provisional)',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(60),
    default: 2,
    source: 'CD-41 (proxy for "started travelling", pending client confirmation)',
  },
  'cancellation.movementThresholdMeters': {
    description:
      'Distance from the accept position that counts as real rider movement in the cancellation GPS evidence (evidence only, provisional)',
    unit: 'meters',
    zoneOverridable: false,
    schema: z.number().int().min(10).max(2000),
    default: 100,
    source: 'CD-72 (value provisional)',
  },
  'cancellation.repeatLateThreshold': {
    description: 'Late cancellations in the window that flag the customer to Operations (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(100),
    default: 3,
    source: 'CD-41 (pending client confirmation)',
  },
  'cancellation.repeatLateWindowDays': {
    description: 'Window for counting repeated late cancellations, days (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(365),
    default: 30,
    source: 'CD-41 (pending client confirmation)',
  },
  'support.firstResponseTargetMinutes': {
    description: 'Legacy, no longer read (the case SLA and the KPI use support.sla.<priority>.firstReplyMinutes since P2-SUP-4 / P2-SUP-14)',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(1440),
    default: 15,
    source: 'CD-71 (owner)',
  },
  'support.resolutionTargetHours': {
    description: 'Legacy, no longer read (the case SLA and the KPI use support.sla.<priority>.resolutionMinutes since P2-SUP-4 / P2-SUP-14)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(720),
    default: 24,
    source: 'CD-71 (owner)',
  },
  'support.sla.urgent.firstReplyMinutes': slaFirstReply('urgent', 5),
  'support.sla.urgent.resolutionMinutes': slaResolution('urgent', 120),
  'support.sla.high.firstReplyMinutes': slaFirstReply('high', 10),
  'support.sla.high.resolutionMinutes': slaResolution('high', 480),
  'support.sla.normal.firstReplyMinutes': slaFirstReply('normal', 15),
  'support.sla.normal.resolutionMinutes': slaResolution('normal', 1440),
  'support.sla.low.firstReplyMinutes': slaFirstReply('low', 60),
  'support.sla.low.resolutionMinutes': slaResolution('low', 2880),
  // BO-4 (BB-06, CD-134): institutional services are built behind this switch.
  'institutional.enabled': {
    description:
      'Institutional services are live. While off, staff can set up accounts, sites, contracts and schedules, but no account can be activated and nothing reaches customers or dispatch',
    unit: 'flag',
    zoneOverridable: false,
    schema: z.boolean(),
    default: false,
    source: 'CD-64, CD-134',
  },
  'institutional.defaultRiderShareBps': {
    description:
      'Default rider share of the pre-tax service value on an institutional contract, in basis points (75%); the platform keeps the rest. A contract with another split needs a written reason',
    unit: 'basis_points',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(10_000),
    default: 7_500,
    source: 'CD-64',
  },
  'institutional.defaultPaymentTermsDays': {
    description: 'Default payment terms on a new institutional contract, in days (a contract may set its own)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(180),
    default: 14,
    source: 'BB-06 (proposed initial terms)',
  },
  'support.sla.institutional.enabled': {
    description:
      'Use the institutional SLA profile for cases marked institutional (Normal priority only); off until the institutional service launches',
    unit: 'flag',
    zoneOverridable: false,
    schema: z.boolean(),
    default: false,
    source: 'CD-79 (conditional: institutional launch)',
  },
  'support.sla.institutional.firstReplyMinutes': slaFirstReply('institutional Normal', 10, 'CD-79'),
  'support.sla.institutional.resolutionMinutes': slaResolution('institutional Normal', 480, 'CD-79'),
  'support.hoursStart': {
    description: 'Support hours start, Ghana time (= UTC), HH:mm; the SLA clock runs only inside support hours (provisional)',
    unit: 'time_of_day',
    zoneOverridable: false,
    schema: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24 h)'),
    default: '08:00',
    source: 'P2-SUP-2 (provisional)',
  },
  'support.hoursEnd': {
    description: 'Support hours end, Ghana time (= UTC), HH:mm (24:00 allowed); must be after the start (provisional)',
    unit: 'time_of_day',
    zoneOverridable: false,
    schema: z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'Use HH:mm (24 h)'),
    default: '20:00',
    source: 'P2-SUP-2 (provisional)',
  },
  'support.assignment.autoEnabled': {
    description:
      'Assign new support cases to agents automatically (urgency, skill, zone, availability, workload); off = cases wait in the shared queue for a manual pick',
    unit: 'flag',
    zoneOverridable: false,
    schema: z.boolean(),
    default: true,
    source: 'CD-83',
  },
  'support.assignment.maxActiveCases': {
    description: 'Most active (open) support cases one agent may hold; agents at the cap are skipped (pilot starting point)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(200),
    default: 15,
    source: 'CD-83',
  },
  'support.assignment.maxUrgentCases': {
    description: 'Most urgent support cases one agent may hold at once (pilot starting point)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(50),
    default: 2,
    source: 'CD-83',
  },
  // P2-SUP-10 (CD-92): acceptance timeout by priority. Urgent 2, Normal 10; High and Low follow Normal (provisional).
  'support.assignment.acceptMinutes.urgent': acceptMinutes('an urgent', 2, 'CD-92'),
  'support.assignment.acceptMinutes.high': acceptMinutes('a high', 10, 'CD-92 (High follows Normal, provisional)'),
  'support.assignment.acceptMinutes.normal': acceptMinutes('a normal', 10, 'CD-92'),
  'support.assignment.acceptMinutes.low': acceptMinutes('a low', 10, 'CD-92 (Low follows Normal, provisional)'),
  'support.task.finance_routine.ackMinutes': taskAck('Finance routine payment verification', 15),
  'support.task.finance_routine.actionMinutes': taskAction('Finance routine payment verification', 120),
  'support.task.finance_manual_refund.ackMinutes': taskAck('Finance manual refund decision', 15),
  'support.task.finance_manual_refund.actionMinutes': taskAction('Finance manual refund decision', 240),
  'support.task.operations_active_pickup.ackMinutes': taskAck('Operations active pickup issue', 10),
  'support.task.operations_active_pickup.actionMinutes': taskAction('Operations active pickup issue', 30),
  'support.task.operations_other.ackMinutes': taskAck('Operations other issue', 10),
  'support.task.operations_other.actionMinutes': taskAction('Operations other issue', 120),
  'support.task.fraud_urgent.ackMinutes': taskAck('Fraud and Risk urgent containment', 15),
  'support.task.fraud_urgent.actionMinutes': taskAction('Fraud and Risk urgent containment', 60),
  'support.task.fraud_non_urgent.ackMinutes': taskAck('Fraud and Risk non-urgent assessment', 15),
  'support.task.fraud_non_urgent.actionMinutes': taskAction('Fraud and Risk non-urgent assessment', 240),
  'support.task.compliance_minor.ackMinutes': taskAck('Compliance minor disposal flag', 15),
  'support.task.compliance_minor.actionMinutes': taskAction('Compliance minor disposal flag', 15),
  'support.task.compliance_serious.ackMinutes': taskAck('Compliance serious flag', 15),
  'support.task.compliance_serious.actionMinutes': taskAction(
    'Compliance serious flag (1 business day = one 12-hour support day, provisional)',
    720,
    'CD-80, CD-62 (provisional minutes)',
  ),
  'support.task.technical_diagnosis.ackMinutes': taskAck('Technical initial diagnosis', 30),
  'support.task.technical_diagnosis.actionMinutes': taskAction('Technical initial diagnosis', 240),
  'support.task.escalationWarnPercent': {
    description: 'Support team task: share of the allocated time at which the team lead is notified',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(99),
    default: 75,
    source: 'CD-80',
  },
  'support.task.managerEscalationMinutes': {
    description: 'Support team task: support-hour minutes after the deadline before the Operations Manager is alerted',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(1440),
    default: 30,
    source: 'CD-80',
  },
  'support.team.finance.leadIds': idList('Finance team lead'),
  'support.team.operations.leadIds': idList('Operations/Dispatch team lead'),
  'support.team.fraud_risk.leadIds': idList('Fraud and Risk team lead'),
  'support.team.compliance.leadIds': idList('Compliance/Disposal team lead'),
  'support.team.technical.leadIds': idList('Technical/App Support team lead'),
  'support.cxSupervisorIds': idList('Customer Experience Supervisor (empty = staff with the CXS profile)'),
  'support.operationsManagerIds': idList('Operations Manager or designated functional manager (empty = staff with the OPM profile)'),
  'support.emergencyResponderIds': {
    ...idList('Emergency responders'),
    description:
      'Emergency and safety responders alerted at once for a safety case, at any hour: user ids separated by commas; empty = staff with the CXS and OPM profiles (logged)',
    source: 'CD-87 (responder and on-call rota are the client choice; provisional)',
  },
  'support.emergencyOnCallEnabled': {
    description:
      'A staffed emergency on-call rota exists. On: the app may advertise 24/7 emergency help; off: customers are never told emergency help is available 24/7 (CD-81, CD-89)',
    unit: 'flag',
    zoneOverridable: false,
    schema: z.boolean(),
    default: true,
    source: 'CD-89 (24/7 on-call confirmed at launch)',
  },
  // MA-6b0 (CD-32): text the customer receives when the rider reports hazardous waste.
  'hazard.customerGuidance': {
    description:
      'Guidance sent to the customer when the rider reports hazardous waste at the pickup and the job is cancelled (technical class, wording only; provisional)',
    unit: 'text',
    zoneOverridable: false,
    schema: z.string().trim().min(10).max(1000),
    default:
      'Your pickup was cancelled because the rider found hazardous items. We cannot collect hazardous waste such as medical waste, chemicals, batteries or flammable items. Please contact an authorised hazardous-waste handler or your local assembly for safe disposal. Our support team will follow up on any payment you made.',
    source: 'CD-32 (wording provisional until the client supplies it)',
  },
  'support.reopenReviewThreshold': {
    description:
      'Reopen count at which a support case is flagged for CX Supervisor review and the supervisors are notified (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(50),
    default: 2,
    source: 'CD-93 (threshold provisional)',
  },
  'support.phoneReveal.maxPerHour': {
    description:
      'Most phone-number reveals one staff member may make in a rolling hour (each needs a reason and is audit-logged); over it the reveal is refused (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(500),
    default: 20,
    source: 'CD-85 (value provisional)',
  },
  'support.duplicate.windowHours': {
    description:
      'Look-back window (hours) for duplicate-case detection: open cases of the same customer and category opened within it are suggested as duplicates (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(720),
    default: 72,
    source: 'CD-90 (window provisional)',
  },
  'support.followUp.urgentMinutes': followUpMinutes('an urgent', 60),
  'support.followUp.highMinutes': followUpMinutes('a high', 240),
  'support.followUp.normalMinutes': followUpMinutes('a normal', 1440),
  'support.followUp.lowMinutes': followUpMinutes('a low', 2880),
  'sla.department.support.acceptMinutes': departmentAccept('Support'),
  'sla.department.support.resolveMinutes': departmentResolve('Support'),
  'sla.department.operations.acceptMinutes': departmentAccept('Operations'),
  'sla.department.operations.resolveMinutes': departmentResolve('Operations'),
  'sla.department.finance.acceptMinutes': departmentAccept('Finance'),
  'sla.department.finance.resolveMinutes': departmentResolve('Finance'),
  'sla.department.risk.acceptMinutes': departmentAccept('Risk'),
  'sla.department.risk.resolveMinutes': departmentResolve('Risk'),
  'sla.department.compliance.acceptMinutes': departmentAccept('Compliance'),
  'sla.department.compliance.resolveMinutes': departmentResolve('Compliance'),
  // BO-1 (CD-129, CD-130): SLA / OLA engine v2. The accept / resolve minutes above are no
  // longer read: targets come from the matrix and task categories (supportCase.ola.ts,
  // edited on the SLA settings screen). These keys set the ladder and who is told.
  'sla.department.reminderPercent': {
    description: 'Department SLA ladder: share of the allowed time at which the assigned officer is reminded',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(99),
    default: 50,
    source: 'CD-129',
  },
  'sla.department.supervisorPercent': {
    description: 'Department SLA ladder: share of the allowed time at which the department supervisor is alerted',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(99),
    default: 75,
    source: 'CD-129',
  },
  'sla.department.seniorEscalationMinutes': {
    description: 'Department SLA ladder: minutes after a breach before senior management is alerted',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(1440),
    default: 30,
    source: 'CD-129',
  },
  'sla.department.seniorManagementIds': {
    ...idList('Department SLA, senior management'),
    description:
      'Department SLA, senior management alerted 30 minutes after a breach: user ids separated by commas; empty = staff with the Operations Manager and Founder profiles',
    source: 'CD-129 (who holds the role is an owner choice)',
  },
  'sla.department.support.supervisorIds': departmentSupervisor('support'),
  'sla.department.support.headIds': departmentHead('support'),
  'sla.department.operations.supervisorIds': departmentSupervisor('operations'),
  'sla.department.operations.headIds': departmentHead('operations'),
  'sla.department.finance.supervisorIds': departmentSupervisor('finance'),
  'sla.department.finance.headIds': departmentHead('finance'),
  'sla.department.risk.supervisorIds': departmentSupervisor('risk'),
  'sla.department.risk.headIds': departmentHead('risk'),
  'sla.department.compliance.supervisorIds': departmentSupervisor('compliance'),
  'sla.department.compliance.headIds': departmentHead('compliance'),
  'support.repeatContact.windowDays': {
    description:
      'Repeat contact window (days): a new case or reopen by the same customer within this many days of an earlier contact on the same category or a linked job is a repeat contact (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(90),
    default: 7,
    source: 'CD-90 (window provisional)',
  },
  // BO-2 (CD-133): marketing frequency limit. Provisional default.
  'growth.campaigns.maxCampaignsPerUserPerWeek': {
    description:
      'Most campaigns that may message one user in 7 days; a further campaign is suppressed for that user (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(50),
    default: 2,
    source: 'CD-133 (limit provisional)',
  },
  'rider.dailyPickupTarget': {
    description: 'Rider productivity target per day (a target, not a guarantee)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(500),
    default: 25,
    source: 'CD-22',
  },
  'security.staffTwoFactorEnforced': {
    description:
      'Staff with money or approval permissions must sign in with 2FA (security class: the System Administrator proposes, the Founder approves, both with 2FA)',
    unit: 'flag',
    zoneOverridable: false,
    schema: z.boolean(),
    default: true,
    source: 'CD-65',
  },
  'risk.weight.lateCancelPattern': {
    description: 'Risk score added by repeated late cancellations (customer)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(100),
    default: 30,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.weight.repeatedDrops': {
    description: 'Risk score added when a rider drops several jobs in the window',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(100),
    default: 30,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.weight.mockLocation': {
    description: 'Risk score added by a mocked location report',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(100),
    default: 50,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.weight.impossibleSpeed': {
    description: 'Risk score added by travel faster than risk.maxSpeedKmh between two pings',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(100),
    default: 50,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.weight.disposalFlag': {
    description: 'Risk score added by each automatic disposal flag reason',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(100),
    default: 40,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.weight.fastCompletion': {
    description: 'Risk score added when a job is completed faster than risk.minJobMinutes',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(100),
    default: 30,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.weight.amountMismatch': {
    description: 'Risk score added by a collection amount mismatch',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(100),
    default: 50,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.weight.frequentRefunds': {
    description: 'Risk score added when a customer is refunded on many recent jobs',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(100),
    default: 30,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.weight.debtAboveBlock': {
    description: 'Risk score added when a rider owes more undisputed commission than wallet.debtBlockThreshold',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(100),
    default: 30,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.weight.sharedDevice': {
    description: 'Risk score added when one device is used on several accounts',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(100),
    default: 40,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.maxSpeedKmh': {
    description: 'Speed between two location pings above which the movement is flagged (km/h)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(20).max(400),
    default: 120,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.minJobMinutes': {
    description: 'Pickup to completion faster than this many minutes is flagged',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(120),
    default: 3,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.dropsThreshold': {
    description: 'Jobs dropped by one rider in the window that raise an alert',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(100),
    default: 3,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.dropsWindowDays': {
    description: 'Window for counting dropped jobs, days',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(365),
    default: 7,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.refundJobsWindow': {
    description: 'Number of the latest jobs of a customer checked for refunds',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(100),
    default: 10,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.refundJobsThreshold': {
    description: 'Refunded jobs among the latest jobs that raise an alert (more than 2 = 3)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(100),
    default: 3,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.deviceAccountsThreshold': {
    description: 'Accounts on one device that raise an alert',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(2).max(100),
    default: 3,
    source: 'P2-RSK-1 (provisional)',
  },
  'risk.restrictionHours': {
    description: 'Hours a temporary safety restriction lasts unless a different manager confirms it (CD-59)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(720),
    default: 72,
    source: 'CD-59',
  },
  'risk.appealWindowDays': {
    description: 'Calendar days after a restriction or freeze in which the person may appeal (CD-59)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(60),
    default: 7,
    source: 'CD-59',
  },
  'risk.appealDecisionWorkingDays': {
    description: 'Working days (Mon-Fri) to decide an appeal before the case is flagged overdue (CD-59)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(30),
    default: 5,
    source: 'CD-59 (working-day calendar provisional)',
  },
  // BO-3 (CD-132, CD-135): ESG estimate, retention display rules and the
  // Business Development stage probabilities. Reporting only, no money effect.
  'esg.estimatedKgPerBag': {
    description: 'Estimated weight of one verified standard bag for the ESG report (an estimate, never a measured weight)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(100),
    default: 13,
    source: 'CD-135 (bag limit of CD-16)',
  },
  'growth.retention.minSampleSize': {
    description: 'Smallest denominator for a retention rate to be shown without a small-sample warning (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(1000),
    default: 20,
    source: 'CD-132 (provisional)',
  },
  'growth.retention.riderInactivityDays': {
    description: 'Days without a completed job before an active rider is listed for the Rider Manager (provisional)',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(365),
    default: 14,
    source: 'CD-132 (provisional)',
  },
  'growth.bd.probability.new': bdProbability('New', 10),
  'growth.bd.probability.qualified': bdProbability('Qualified', 25),
  'growth.bd.probability.discovery': bdProbability('Discovery', 40),
  'growth.bd.probability.proposal': bdProbability('Proposal', 60),
  'growth.bd.probability.negotiation': bdProbability('Negotiation', 80),
  // MA-4a: app update gate (technical class). Plain semver x.y.z; the app compares its own version.
  'app.minimumVersion.android': {
    description: 'Oldest Android app version allowed; older builds see a blocking "update required" screen',
    unit: 'text',
    zoneOverridable: false,
    schema: SEMVER,
    default: '1.0.0',
    source: 'MA-4a',
  },
  'app.minimumVersion.ios': {
    description: 'Oldest iOS app version allowed; older builds see a blocking "update required" screen',
    unit: 'text',
    zoneOverridable: false,
    schema: SEMVER,
    default: '1.0.0',
    source: 'MA-4a',
  },
  'app.latestVersion.android': {
    description: 'Newest Android app version in the store; older builds are offered the update once',
    unit: 'text',
    zoneOverridable: false,
    schema: SEMVER,
    default: '1.0.0',
    source: 'MA-4a',
  },
  'app.latestVersion.ios': {
    description: 'Newest iOS app version in the store; older builds are offered the update once',
    unit: 'text',
    zoneOverridable: false,
    schema: SEMVER,
    default: '1.0.0',
    source: 'MA-4a',
  },
  'app.storeUrl.ios': {
    description: 'App Store link of the iOS app (empty until the owner has the listing)',
    unit: 'text',
    zoneOverridable: false,
    schema: z
      .string()
      .trim()
      .max(300)
      .refine(v => v === '' || /^https:\/\/\S+$/.test(v), 'Use an https link or leave empty'),
    default: '',
    source: 'MA-4a',
  },
} satisfies Record<string, SettingDefinition>;

export type SettingKey = keyof typeof SETTINGS;
export type SettingValue = number | string | boolean;

export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];

export const isSettingKey = (key: string): key is SettingKey =>
  Object.prototype.hasOwnProperty.call(SETTINGS, key);

// Values read by request paths are cached per process for this long, so a
// published change (or a scheduled version becoming effective) applies on
// every pod within this time.
export const SETTINGS_CACHE_MS = 30_000;

// effectiveFrom may be up to this much earlier than now (clock skew); it is
// then stored as now. Settings are never back-dated, so the value that applied
// at a past time never changes.
export const BACKDATE_TOLERANCE_MS = 60_000;

// Furthest a version can be scheduled ahead.
export const MAX_SCHEDULE_AHEAD_MS = 366 * 24 * 3_600_000;

// ---- governance (P2-PRC-2, roles-and-permissions.md section 8) -------------

export type GovernanceClass = 'pricing' | 'money' | 'dispatch' | 'security' | 'technical';

/** Approval type, maker permission and checker permission of each governed class. */
export const GOVERNANCE_CLASSES = {
  pricing: {
    approvalType: 'pricing.tariff',
    makerPermission: 'pricing.tariff:prepare',
    checkerPermission: 'pricing.tariff:approve',
  },
  money: {
    approvalType: 'settings.money',
    makerPermission: 'settings.money:prepare',
    checkerPermission: 'settings.money:approve',
  },
  dispatch: {
    approvalType: 'settings.dispatch',
    makerPermission: 'settings.dispatch:prepare',
    checkerPermission: 'settings.dispatch:approve',
  },
  // SEC-FIX-4: security.* keys (they switch staff 2FA enforcement) follow the
  // privileged-change split: SYS prepares, the Founder approves, both with 2FA.
  security: {
    approvalType: 'settings.security',
    makerPermission: 'admin.privileged:prepare',
    checkerPermission: 'admin.privileged:approve',
  },
} as const;

export type GovernedClass = keyof typeof GOVERNANCE_CLASSES;

// Every key is classified explicitly (a test fails for a key that is not
// listed, so a new key cannot silently default). Money-valued keys are never
// technical. Deviations from the prefix table in the docs: the wallet gate
// switch and the cancellation fee switch/amount are money (they apply or
// charge a money rule), `rider.dailyPickupTarget` is dispatch.
const classOfKey = (key: SettingKey): GovernanceClass => {
  if (key.startsWith('pricing.') || key.startsWith('commission.') || key.startsWith('tax.')) {
    return 'pricing';
  }
  if (
    key.startsWith('wallet.') ||
    key.startsWith('payout.') ||
    key.startsWith('refund.') ||
    key.startsWith('payment.') ||
    key.startsWith('reconciliation.') ||
    key.startsWith('approvals.') ||
    // BO-4: the launch switch and the contract defaults are commercial terms.
    key.startsWith('institutional.') ||
    key === 'payments.momoCustomerFeeBasisPoints' ||
    key === 'dispatch.walletGateEnabled' ||
    key === 'cancellation.feeEnabled' ||
    key === 'cancellation.feeAfterArrivalPesewas'
  ) {
    return 'money';
  }
  if (
    key.startsWith('dispatch.') ||
    // AP-16a: command screen display figures, no money effect.
    key.startsWith('operations.') ||
    // MA-5e2: scheduled pickup windows (no money effect).
    key.startsWith('booking.schedule.') ||
    key.startsWith('cancellation.') ||
    key.startsWith('disposal.') ||
    // P2-RSK-1: risk weights and thresholds tune alerts only, no money effect.
    key.startsWith('risk.') ||
    // BO-3: reporting figures only (ESG estimate, retention display, BD forecast), no money effect.
    key.startsWith('esg.') ||
    key.startsWith('growth.') ||
    key === 'rider.dailyPickupTarget'
  ) {
    return 'dispatch';
  }
  if (key.startsWith('security.')) return 'security';
  if (
    key.startsWith('support.') ||
    // AP-15f (CD-124): department SLA minutes are operational targets, no money effect.
    key.startsWith('sla.department.') ||
    key.startsWith('app.') ||
    // STORE-2b: data retention period, no money effect.
    key.startsWith('privacy.') ||
    // P1-MON-HUB: log-only callback source list, no money effect.
    key.startsWith('hubtel.') ||
    key.startsWith('hazard.')
  ) {
    return 'technical';
  }
  // Unlisted prefix: the strictest non-technical class, never technical.
  return 'money';
};

export const SETTING_GOVERNANCE = Object.fromEntries(
  (Object.keys(SETTINGS) as SettingKey[]).map(k => [k, classOfKey(k)]),
) as Record<SettingKey, GovernanceClass>;

export const governanceOf = (key: SettingKey): GovernanceClass => SETTING_GOVERNANCE[key];

/** Technical keys: published directly by `settings.technical:do`. */
export const TECHNICAL_PUBLISH_PERMISSION = 'settings.technical:do';
