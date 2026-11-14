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
    description: 'Maximum matching time from job creation, then EXPIRED_UNASSIGNED',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(15).max(1440),
    default: 120,
    source: 'CD-12',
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
  'tax.rateBasisPoints': {
    description:
      'Tax included in the job price (0 = none); commission is computed on the price before tax. 0% is a placeholder, not an exemption',
    unit: 'basis_points',
    zoneOverridable: false,
    schema: z.number().int().min(0).max(5_000),
    default: 0,
    source: 'CD-51, CD-68',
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
  'wallet.debtBlockThreshold': {
    description:
      'Undisputed commission a rider may owe; above it the rider cannot take new jobs (applied with the wallet gate)',
    unit: 'pesewas',
    zoneOverridable: false,
    schema: pesewas(10_000_000),
    default: 10_000,
    source: 'CD-55',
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
    default: 450,
    source: 'CD-49, CD-71 (owner)',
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
    default: 750,
    source: 'CD-49, CD-71 (owner)',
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
    description: 'Support SLA: first staff response to a new case within this time (in support hours)',
    unit: 'minutes',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(1440),
    default: 15,
    source: 'CD-71 (owner)',
  },
  'support.resolutionTargetHours': {
    description: 'Support SLA: case resolved within this many hours',
    unit: 'count',
    zoneOverridable: false,
    schema: z.number().int().min(1).max(720),
    default: 24,
    source: 'CD-71 (owner)',
  },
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
      'Staff with money or approval permissions must sign in with 2FA (emergency switch for the System Administrator; technical class)',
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

export type GovernanceClass = 'pricing' | 'money' | 'dispatch' | 'technical';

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
    key === 'dispatch.walletGateEnabled' ||
    key === 'cancellation.feeEnabled' ||
    key === 'cancellation.feeAfterArrivalPesewas'
  ) {
    return 'money';
  }
  if (
    key.startsWith('dispatch.') ||
    key.startsWith('cancellation.') ||
    key.startsWith('disposal.') ||
    // P2-RSK-1: risk weights and thresholds tune alerts only, no money effect.
    key.startsWith('risk.') ||
    key === 'rider.dailyPickupTarget'
  ) {
    return 'dispatch';
  }
  if (key.startsWith('support.') || key.startsWith('security.')) return 'technical';
  // Unlisted prefix: the strictest non-technical class, never technical.
  return 'money';
};

export const SETTING_GOVERNANCE = Object.fromEntries(
  (Object.keys(SETTINGS) as SettingKey[]).map(k => [k, classOfKey(k)]),
) as Record<SettingKey, GovernanceClass>;

export const governanceOf = (key: SettingKey): GovernanceClass => SETTING_GOVERNANCE[key];

/** Technical keys: published directly by `settings.technical:do`. */
export const TECHNICAL_PUBLISH_PERMISSION = 'settings.technical:do';
