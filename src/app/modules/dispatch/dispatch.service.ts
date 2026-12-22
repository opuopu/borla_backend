import httpStatus from 'http-status';
import { OFFER_WITHDRAWN_REASON, withdrawOffersOfBlockedRider } from './dispatch.withdraw';
import { closeRiderShift, openRiderShift } from '../riders/rider.shift';
import { moneyPostings, bookingPricePesewas } from '../ledger/ledger.postings';
import { percentOf } from '../../utils/money';
import prisma from '../../shared/prisma';
import AppError from '../../error/AppError';
import { Prisma } from '../../../generated/prisma';
import { getSetting } from '../settings/settings.service';
import { isPointInsideBoundary } from '../bookings/booking.utils';
import { calculateDistance } from '../riders/rider.utils';
import { getRedis } from '../../utils/redis';
import { presenceKey, locationKey } from '../../utils/presence';
import { LOCATION_LIMITS } from '../../utils/riderLocation';
import { emitToRooms, REALTIME_MONITOR_ADMINS_ROOM } from '../../utils/socket';
import {
  normaliseVehicleType,
  VEHICLE_TYPES,
  ACCOUNT_EXCLUSIONS,
  ACTIVE_RIDER_STATUSES,
  ASSIGNED_STATUSES,
  COLLECTING_STATUSES,
  EXCLUSION,
  ON_BOARD_STATUSES,
  RIDER_STATE_EVENT,
  VEHICLE_FULL_CLEARED_EVENT,
  VEHICLE_FULL_EVENT,
  TExclusion,
  TRANSFER_STATUSES,
  TRiderAvailability,
  TRiderState,
} from './dispatch.constants';
import { candidateChecks, etaMinutesOf } from './dispatch.checks';

// P1-DSP-1: rider state (derived) and the eligibility pipeline
// (jobs-and-dispatch.md "Dispatch" section 1). Checks, in the doc's order:
// account (verified, not blocked/deleted, has a zone) -> zone contains the
// pickup -> state (online, not paused, not assigned/collecting/transfer-bound)
// -> wallet minimum (when `dispatch.walletGateEnabled`) -> capacity (bags on
// board + this job <= `dispatch.vehicleCapacityBags`). Eligible riders are
// ranked by distance to the pickup. Radius, acceptance-rate floor and risk
// checks are not settings yet (jobs-and-dispatch section 7); the commission
// exposure part of the wallet rule comes with P1-MON-4, offers with P1-DSP-2.

const riderSelect = {
  id: true,
  name: true,
  status: true,
  isDeleted: true,
  riderVerified: true,
  zoneId: true,
  onlineStatus: true,
  riderAvailability: true,
  vehicleType: true,
  // P1-DSP-8 (CD-74): per-vehicle ratings (only lower the type limits) and "full".
  vehicleRatedPayloadKg: true,
  vehicleCargoVolumeL: true,
  vehicleMaxBags: true,
  vehicleFullAt: true,
  riskStatus: true,
  location: true,
  zone: { select: { id: true, name: true, isDeleted: true, boundary: true } },
} satisfies Prisma.UserSelect;

type TRiderRow = Prisma.UserGetPayload<{ select: typeof riderSelect }>;

const isRiskRestricted = (s: string | null | undefined) =>
  s === 'restricted' || s === 'frozen';

/** P2-RSK-2: a restricted or frozen rider cannot go online (403, code RISK_RESTRICTED). */
export const assertNotRiskRestricted = async (userId: string) => {
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: { riskStatus: true },
  });
  if (isRiskRestricted(row?.riskStatus)) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Your account is restricted; you cannot go online. Open "Account status" to see why and how to appeal.',
      '',
      'RISK_RESTRICTED',
    );
  }
};

type TActiveJob = {
  id: string;
  riderId: string | null;
  jobNumber: string | null;
  status: string;
  bagCount: number | null;
  binQuantity: number | null;
};

type TPoint = { type?: string; coordinates?: unknown };
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

export type TJobForDispatch = {
  id: string;
  pickupLocation: unknown;
  bagCount?: number | null;
  binQuantity?: number | null;
  // P1-MON-4: a cash job's commission must fit the operating wallet.
  paymentMethod?: string | null;
  pricePesewas?: number | null;
  price?: number | null;
  // P1-TAX-1 (CD-115): stamped breakdown; absent on legacy jobs.
  subtotalPesewas?: number | null;
  taxPesewas?: number | null;
  /** The quote in force; its stamped commission rate drives the cash gate. */
  quoteId?: unknown;
};

/**
 * What a cash rider would owe Borla on this job (CD-34, CD-115): commission on
 * the pre-tax subtotal + the tax the rider collects. Legacy job (no stored
 * breakdown, tax 0% inclusive): commission on the price. Same figure accept
 * reserves (splitForBooking); `commissionBps` is the rate stamped on the
 * job's quote (`commissionBpsForJob`), the current setting only without one.
 */
export const cashOwedForDispatch = (job: TJobForDispatch, commissionBps: number) =>
  typeof job.subtotalPesewas === 'number'
    ? percentOf(job.subtotalPesewas, commissionBps) + (job.taxPesewas ?? 0)
    : percentOf(bookingPricePesewas(job), commissionBps);

const quoteIdOf = (v: unknown): string | null => {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && typeof (v as { $oid?: unknown }).$oid === 'string') {
    return (v as { $oid: string }).$oid;
  }
  return null;
};

/**
 * P1-TAX-1: the commission rate accept will use (stamped on the quote in
 * force, as `splitForBooking`), else `fallback` (the current setting).
 */
export const commissionBpsForJob = async (job: TJobForDispatch, fallback: number) => {
  const quoteId = quoteIdOf(job.quoteId);
  if (!quoteId) return fallback;
  // Pre-filter only: on a read error fall back; accept re-checks with the
  // quote's rate inside its transaction (splitForBooking).
  try {
    const q = await prisma.jobQuote.findUnique({
      where: { id: quoteId },
      select: { commissionBps: true },
    });
    return typeof q?.commissionBps === 'number' ? q.commissionBps : fallback;
  } catch {
    return fallback;
  }
};

/** Safe load of one vehicle type (CD-49); weight and volume are planning values. */
type TLimits = { bags: number; weightKg: number; volumeLitres: number };

type TContext = {
  /** Limits per vehicle type; `default` applies to a rider with no known type. */
  limits: Record<string, TLimits>;
  bagWeightKg: number;
  bagVolumeLitres: number;
  jobsByRider: Map<string, TActiveJob[]>;
  /** Riders with a live presence key; null = Redis not in use. */
  presence: Set<string> | null;
  walletPesewas: Map<string, number> | null;
  debtPesewas: Map<string, number> | null;
  capacityBags: number;
  walletGateEnabled: boolean;
  minimumBalancePesewas: number;
  debtThresholdPesewas: number;
  commissionBps: number;
};

/** Standard bags of a job (legacy bookings: binQuantity, else 1). */
export const jobBags = (job: {
  bagCount?: number | null;
  binQuantity?: number | null;
}) => {
  const n = Number(job.bagCount ?? job.binQuantity ?? 1);
  return Number.isInteger(n) && n > 0 ? n : 1;
};

const coordinatesOf = (point: unknown): [number, number] | null => {
  const c = (point as TPoint | null)?.coordinates;
  if (!Array.isArray(c) || c.length !== 2) return null;
  const [lng, lat] = c.map(Number);
  return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null;
};

const loadPresence = async (riderIds: string[]) => {
  const redis = getRedis();
  if (!redis || riderIds.length === 0) return null;
  try {
    const values = await redis.mGet(riderIds.map(presenceKey));
    return new Set(riderIds.filter((_, i) => values[i] !== null));
  } catch (error) {
    // Redis trouble: fall back to the database flag rather than stop dispatch.
    console.error('Presence read failed:', (error as Error)?.name);
    return null;
  }
};

/**
 * RT-S2: last-known points from Redis (one pipeline) for riders whose last
 * update is under FRESH_LOCATION_MS old; null when Redis is not in use or
 * fails (distance then falls back to the database location).
 */
const loadFreshLocations = async (riderIds: string[]) => {
  const redis = getRedis();
  if (!redis || riderIds.length === 0) return null;
  try {
    const multi = redis.multi();
    for (const id of riderIds) multi.hGetAll(locationKey(id));
    const rows = (await multi.exec()) as unknown as Array<
      Record<string, string> | null
    >;
    const now = Date.now();
    const points = new Map<string, [number, number]>();
    riderIds.forEach((id, i) => {
      const h = rows?.[i];
      if (!h) return;
      const lat = Number(h.lat);
      const lng = Number(h.lng);
      const receivedAt = Number(h.receivedAt) || 0;
      if (
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        h.lat !== undefined &&
        h.lng !== undefined &&
        now - receivedAt < LOCATION_LIMITS.FRESH_LOCATION_MS
      ) {
        points.set(id, [lng, lat]);
      }
    });
    return points;
  } catch (error) {
    console.error('Location read failed:', (error as Error)?.name);
    return null;
  }
};

const loadContext = async (riderIds: string[]): Promise<TContext> => {
  const [
    capacityBags,
    walletGate,
    minimumBalancePesewas,
    bagWeightKg,
    bagVolumeLitres,
    defaultWeight,
    defaultVolume,
    [debtThreshold, commissionBps],
    typed,
  ] = await Promise.all([
    getSetting('dispatch.vehicleCapacityBags'),
    getSetting('dispatch.walletGateEnabled'),
    getSetting('wallet.minimumOperatingBalance'),
    getSetting('pricing.standardBagMaxWeightKg'),
    getSetting('dispatch.bagVolumeLitres'),
    getSetting('dispatch.vehicle.default.maxWeightKg'),
    getSetting('dispatch.vehicle.default.maxVolumeLitres'),
    Promise.all([
      getSetting('wallet.debtBlockThreshold'),
      getSetting('commission.rateBasisPoints'),
    ]),
    Promise.all(
      VEHICLE_TYPES.map(async t => ({
        type: t,
        bags: Number(await getSetting(`dispatch.vehicle.${t}.maxBags`)),
        weightKg: Number(await getSetting(`dispatch.vehicle.${t}.maxWeightKg`)),
        volumeLitres: Number(
          await getSetting(`dispatch.vehicle.${t}.maxVolumeLitres`),
        ),
      })),
    ),
  ]);
  const limits: Record<string, TLimits> = {
    default: {
      bags: Number(capacityBags),
      weightKg: Number(defaultWeight),
      volumeLitres: Number(defaultVolume),
    },
  };
  for (const t of typed) {
    limits[t.type] = {
      bags: t.bags,
      weightKg: t.weightKg,
      volumeLitres: t.volumeLitres,
    };
  }
  const walletGateEnabled = (walletGate as boolean) === true;

  const [jobs, presence, wallets] = await Promise.all([
    riderIds.length
      ? prisma.booking.findMany({
          where: {
            riderId: { in: riderIds },
            status: { in: ACTIVE_RIDER_STATUSES },
          },
          select: {
            id: true,
            riderId: true,
            jobNumber: true,
            status: true,
            bagCount: true,
            binQuantity: true,
          },
        })
      : Promise.resolve([] as TActiveJob[]),
    loadPresence(riderIds),
    // P1-MON-2: operating wallet and undisputed debt from the ledger.
    walletGateEnabled && riderIds.length
      ? moneyPostings.loadRiderMoney(riderIds)
      : Promise.resolve(null),
  ]);

  const jobsByRider = new Map<string, TActiveJob[]>();
  for (const job of jobs as TActiveJob[]) {
    if (!job.riderId) continue;
    const list = jobsByRider.get(job.riderId) ?? [];
    list.push(job);
    jobsByRider.set(job.riderId, list);
  }

  let walletPesewas: Map<string, number> | null = null;
  let debtPesewas: Map<string, number> | null = null;
  if (wallets) {
    walletPesewas = new Map(wallets.map(w => [w.riderId, w.availablePesewas]));
    debtPesewas = new Map(wallets.map(w => [w.riderId, w.debtPesewas]));
  }

  return {
    jobsByRider,
    presence,
    walletPesewas,
    debtPesewas,
    debtThresholdPesewas: Number(debtThreshold),
    commissionBps: Number(commissionBps),
    limits,
    bagWeightKg: Number(bagWeightKg),
    bagVolumeLitres: Number(bagVolumeLitres),
    capacityBags: Number(capacityBags),
    walletGateEnabled,
    minimumBalancePesewas: Number(minimumBalancePesewas),
  };
};

const has = (job: TActiveJob, statuses: readonly string[]) =>
  statuses.includes(job.status);

/**
 * Rider state from the account, the rider's choice, presence and active jobs.
 * `reasons` are the job-independent exclusions (empty = can take new work).
 */
export const deriveRiderState = (rider: TRiderRow, ctx: TContext) => {
  const reasons: TExclusion[] = [];
  if (rider.isDeleted) reasons.push(EXCLUSION.deleted);
  if (rider.status === 'blocked') reasons.push(EXCLUSION.blocked);
  if (!rider.riderVerified) reasons.push(EXCLUSION.notVerified);
  if (!rider.zoneId || !rider.zone || rider.zone.isDeleted) {
    reasons.push(EXCLUSION.noZone);
  }

  const jobs = ctx.jobsByRider.get(rider.id) ?? [];
  const transfer = jobs.some(j => has(j, TRANSFER_STATUSES));
  const collecting = jobs.some(j => has(j, COLLECTING_STATUSES));
  const assigned = jobs.some(j => has(j, ASSIGNED_STATUSES));
  if (rider.vehicleFullAt) reasons.push(EXCLUSION.vehicleFull);
  if (isRiskRestricted(rider.riskStatus)) reasons.push(EXCLUSION.riskRestricted);
  if (transfer) reasons.push(EXCLUSION.transferBound);
  if (collecting) reasons.push(EXCLUSION.collecting);
  if (assigned) reasons.push(EXCLUSION.assigned);

  // Offline: the rider chose it (legacy toggle: onlineStatus with no choice
  // stored), or no live connection (Redis presence when in use).
  const choice = rider.riderAvailability;
  const chosenOffline =
    choice === 'offline' || (!choice && rider.onlineStatus !== 'online');
  const connected = ctx.presence
    ? ctx.presence.has(rider.id)
    : rider.onlineStatus === 'online';
  const online = !chosenOffline && connected;
  if (!online) reasons.push(EXCLUSION.offline);
  if (choice === 'paused') reasons.push(EXCLUSION.paused);

  let walletPesewas: number | null = null;
  if (ctx.walletGateEnabled) {
    walletPesewas = ctx.walletPesewas?.get(rider.id) ?? 0;
    if (walletPesewas < ctx.minimumBalancePesewas) {
      reasons.push(EXCLUSION.lowWallet);
    }
    if ((ctx.debtPesewas?.get(rider.id) ?? 0) > ctx.debtThresholdPesewas) {
      reasons.push(EXCLUSION.debtLimit);
    }
  }

  const loadBags = jobs.reduce((sum, j) => sum + jobBags(j), 0);

  let state: TRiderState;
  if (reasons.some(r => ACCOUNT_EXCLUSIONS.includes(r))) state = 'restricted';
  else if (transfer) state = 'transfer_bound';
  else if (collecting) state = 'collecting';
  else if (assigned) state = 'assigned';
  else if (!online) state = 'offline';
  else if (choice === 'paused') state = 'paused';
  else if (
    reasons.includes(EXCLUSION.lowWallet) ||
    reasons.includes(EXCLUSION.debtLimit) ||
    reasons.includes(EXCLUSION.riskRestricted)
  )
    state = 'restricted';
  else state = 'available';

  return {
    state,
    reasons,
    online,
    availability: choice ?? null,
    loadBags,
    walletPesewas,
    jobs,
  };
};

/** The vehicle-type limits (default limits when the type is unknown). */
const typeLimitsFor = (
  rider: Pick<TRiderRow, 'vehicleType'>,
  ctx: TContext,
): TLimits =>
  ctx.limits[normaliseVehicleType(rider.vehicleType) ?? 'default'] ??
  ctx.limits.default;

export type TBindingLimit = 'policy' | 'volume' | 'payload' | 'physical';

type TRatedRider = Pick<
  TRiderRow,
  | 'vehicleType'
  | 'vehicleRatedPayloadKg'
  | 'vehicleCargoVolumeL'
  | 'vehicleMaxBags'
>;

/**
 * CD-74: the one bag limit used everywhere (matching, accept, the recheck in
 * the accept transaction): the lowest of the policy bag count of the vehicle
 * type, vehicle volume / bag volume, rated payload / bag weight and the
 * vehicle's physical bag configuration. Per-rider ratings only lower the type
 * values. These are nominal planning capacities, not verified safe loads.
 * Ties go to the earlier name in the order policy, physical, volume, payload.
 */
export const effectiveLimit = (rider: TRatedRider, ctx: TContext) => {
  const limits = typeLimitsFor(rider, ctx);
  const volume = Math.min(limits.volumeLitres, rider.vehicleCargoVolumeL ?? Infinity);
  const payload = Math.min(limits.weightKg, rider.vehicleRatedPayloadKg ?? Infinity);
  const candidates: [TBindingLimit, number][] = [
    ['policy', limits.bags],
    ['physical', rider.vehicleMaxBags ?? Infinity],
    ['volume', Math.floor(volume / ctx.bagVolumeLitres)],
    ['payload', Math.floor(payload / ctx.bagWeightKg)],
  ];
  let [bindingLimit, effectiveBags] = candidates[0];
  for (const [name, n] of candidates.slice(1)) {
    if (n < effectiveBags) {
      bindingLimit = name;
      effectiveBags = n;
    }
  }
  return { ...limits, effectiveBags: Math.max(0, effectiveBags), bindingLimit };
};

/** The exclusion code that names the binding limit. */
const capacityExclusion = (binding: TBindingLimit): TExclusion =>
  binding === 'volume'
    ? EXCLUSION.overVolume
    : binding === 'payload'
      ? EXCLUSION.overWeight
      : EXCLUSION.overCapacity;

/** The rider's vehicle limits including the effective bag limit. */
const limitsFor = (rider: TRatedRider, ctx: TContext) => effectiveLimit(rider, ctx);

/** Full pipeline for one rider and one job: every failing check is listed. */
const evaluate = (
  rider: TRiderRow,
  job: TJobForDispatch,
  ctx: TContext,
  /** RT-S2: fresh Redis point [lng, lat]; replaces rider.location for distance. */
  livePoint: [number, number] | null = null,
) => {
  const derived = deriveRiderState(rider, ctx);
  const reasons = [...derived.reasons];
  const pickup = coordinatesOf(job.pickupLocation);

  if (
    rider.zone?.boundary &&
    (!pickup || !isPointInsideBoundary(pickup, rider.zone.boundary))
  ) {
    reasons.push(EXCLUSION.outOfZone);
  }
  // CD-34/CD-115: available - (commission + tax of the new cash job) >= minimum (the reserved
  // commission of open cash jobs is already out of the available balance).
  if (
    ctx.walletGateEnabled &&
    job.paymentMethod === 'cash' &&
    derived.walletPesewas !== null &&
    derived.walletPesewas >= ctx.minimumBalancePesewas
  ) {
    const owed = cashOwedForDispatch(job, ctx.commissionBps);
    if (derived.walletPesewas - owed < ctx.minimumBalancePesewas) {
      reasons.push(EXCLUSION.cashExposure);
    }
  }
  const bags = jobBags(job);
  // CD-74: one effective bag limit; the reason names the limit that binds.
  const limit = limitsFor(rider, ctx);
  if (derived.loadBags + bags > limit.effectiveBags) {
    reasons.push(capacityExclusion(limit.bindingLimit));
  }

  const riderPoint = livePoint ?? coordinatesOf(rider.location);
  const distanceKm =
    pickup && riderPoint
      ? Number(
          calculateDistance(
            riderPoint[1],
            riderPoint[0],
            pickup[1],
            pickup[0],
          ).toFixed(2),
        )
      : null;

  return {
    riderId: rider.id,
    name: rider.name,
    zoneId: rider.zoneId,
    state: derived.state,
    eligible: reasons.length === 0,
    reasons,
    distanceKm,
    loadBags: derived.loadBags,
    effectiveBags: limit.effectiveBags,
    bindingLimit: limit.bindingLimit,
    walletPesewas: derived.walletPesewas,
  };
};

type TEvaluation = ReturnType<typeof evaluate>;

/** Eligible first, then nearest first; unknown distance last. */
const rank = (a: TEvaluation, b: TEvaluation) => {
  if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
  const da = a.distanceKm ?? Number.POSITIVE_INFINITY;
  const db = b.distanceKm ?? Number.POSITIVE_INFINITY;
  return da - db;
};

/**
 * Every rider whose zone contains the pickup, with the result of each check
 * and the ranking. Used by dispatch and by the Operations explanation view.
 */
export const evaluateRidersForJob = async (job: TJobForDispatch) => {
  const pickup = coordinatesOf(job.pickupLocation);
  // RT-S2: pick the zones that contain the pickup first (small collection),
  // then load only the riders of those zones.
  let zoneIds: string[] = [];
  if (pickup) {
    const zones = await prisma.zone.findMany({
      where: { isDeleted: false },
      select: { id: true, boundary: true },
    });
    zoneIds = zones
      .filter(z => z.boundary && isPointInsideBoundary(pickup, z.boundary))
      .map(z => z.id);
  }
  const inZone = zoneIds.length
    ? await prisma.user.findMany({
        where: {
          role: 'rider',
          isDeleted: false,
          zoneId: { in: zoneIds },
        },
        select: riderSelect,
      })
    : [];
  const [baseCtx, livePoints] = await Promise.all([
    loadContext(inZone.map(r => r.id)),
    loadFreshLocations(inZone.map(r => r.id)),
  ]);
  const ctx = { ...baseCtx, commissionBps: await commissionBpsForJob(job, baseCtx.commissionBps) };
  const riders = inZone
    .map(r => evaluate(r, job, ctx, livePoints?.get(r.id) ?? null))
    .sort(rank);
  return {
    jobBags: jobBags(job),
    capacityBags: ctx.capacityBags,
    walletGateEnabled: ctx.walletGateEnabled,
    minimumBalancePesewas: ctx.minimumBalancePesewas,
    pickupCovered: inZone.length > 0,
    riders,
  };
};

/** Ranked ids of riders who may be sent this job now. */
export const eligibleRiderIdsForJob = async (job: TJobForDispatch) =>
  (await evaluateRidersForJob(job)).riders
    .filter(r => r.eligible)
    .map(r => r.riderId);

const EXCLUSION_MESSAGE: Record<TExclusion, string> = {
  DELETED: 'your account is deleted',
  BLOCKED: 'your account is blocked',
  NOT_VERIFIED: 'your rider account is not verified yet',
  NO_ZONE: 'you are not assigned to a zone',
  OUT_OF_ZONE: 'the pickup is outside your zone',
  OFFLINE: 'you are offline',
  PAUSED: 'you are paused',
  ASSIGNED: 'you already have an accepted job',
  COLLECTING: 'you are collecting another job',
  TRANSFER_BOUND: 'you are heading to a disposal site; select Resume pickup after it is verified',
  LOW_WALLET: 'your operating wallet is below the minimum; top up to accept jobs',
  CASH_EXPOSURE:
    'the commission on this cash job would take your operating wallet below the minimum; top up to accept it',
  DEBT_LIMIT: 'you owe more commission than allowed; top up to settle it before taking new jobs',
  OVER_CAPACITY: 'this job does not fit your remaining vehicle capacity',
  OVER_WEIGHT: 'this job would exceed the planned payload of your vehicle',
  OVER_VOLUME: 'this job would exceed the planned volume of your vehicle',
  VEHICLE_FULL: 'you marked your vehicle full; empty it at the disposal site first',
  RISK_RESTRICTED: 'your account is restricted; see Account status to learn why and how to appeal',
};

/**
 * Accept guard: the rider must pass every check for this job. Account
 * problems are 403, everything else 409. Returns the capacity used, for the
 * re-check inside the accept transaction.
 */
export const assertRiderCanTakeJob = async (
  riderId: string,
  job: TJobForDispatch,
) => {
  // E2E-54: the three reads run together (-1 = no rate stamped on a quote).
  const [rider, baseCtx, quoteBps] = await Promise.all([
    prisma.user.findUnique({ where: { id: riderId }, select: riderSelect }),
    loadContext([riderId]),
    commissionBpsForJob(job, -1),
  ]);
  if (!rider) throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  const ctx = { ...baseCtx, commissionBps: quoteBps === -1 ? baseCtx.commissionBps : quoteBps };
  const result = evaluate(rider, job, ctx);
  if (!result.eligible) {
    const account = result.reasons.some(r => ACCOUNT_EXCLUSIONS.includes(r));
    throw new AppError(
      account ? httpStatus.FORBIDDEN : httpStatus.CONFLICT,
      `You cannot accept this job: ${result.reasons
        .map(r => EXCLUSION_MESSAGE[r])
        .join('; ')} (${result.reasons.join(', ')})`,
    );
  }
  const limit = limitsFor(rider, ctx);
  return { capacityBags: limit.effectiveBags, bindingLimit: limit.bindingLimit };
};

/**
 * Inside the accept transaction: touches the rider document (two accepts by
 * the same rider then conflict and the loser is retried), and re-checks that
 * the rider holds no other busy job and the load still fits.
 */
export const recheckRiderInTransaction = async (
  tx: Tx,
  riderId: string,
  job: TJobForDispatch,
  capacityBags: number,
) => {
  const row = await tx.user.update({
    where: { id: riderId },
    data: { riderStateChangedAt: new Date() },
    select: {
      id: true,
      vehicleType: true,
      vehicleRatedPayloadKg: true,
      vehicleCargoVolumeL: true,
      vehicleMaxBags: true,
      vehicleFullAt: true,
      riskStatus: true,
    },
  });
  // P2-RSK-2: a restriction placed after matching still stops the accept.
  if (isRiskRestricted(row?.riskStatus)) {
    throw new AppError(
      httpStatus.CONFLICT,
      `You cannot accept this job: ${EXCLUSION_MESSAGE.RISK_RESTRICTED} (RISK_RESTRICTED)`,
    );
  }
  // CD-74: the same effective limit as matching and accept, read again inside
  // the transaction so a rating or "full" change in between is honoured.
  let limitBags = capacityBags;
  let binding: TBindingLimit = 'policy';
  if (row) {
    if (row.vehicleFullAt) {
      throw new AppError(
        httpStatus.CONFLICT,
        `You cannot accept this job: ${EXCLUSION_MESSAGE.VEHICLE_FULL} (VEHICLE_FULL)`,
      );
    }
    const eff = effectiveLimit(row, await loadContext([]));
    limitBags = eff.effectiveBags;
    binding = eff.bindingLimit;
  }
  const others = await tx.booking.findMany({
    where: {
      riderId,
      id: { not: job.id },
      status: { in: ACTIVE_RIDER_STATUSES },
    },
    select: { status: true, bagCount: true, binQuantity: true },
  });
  if (others.some(j => !ON_BOARD_STATUSES.includes(j.status))) {
    throw new AppError(
      httpStatus.CONFLICT,
      'You cannot accept this job: you already have an active job (ASSIGNED)',
    );
  }
  const load = others.reduce((sum, j) => sum + jobBags(j), 0);
  if (load + jobBags(job) > limitBags) {
    const code = capacityExclusion(binding);
    throw new AppError(
      httpStatus.CONFLICT,
      `You cannot accept this job: ${EXCLUSION_MESSAGE[code]} (${code})`,
    );
  }
};

/**
 * MA-2z: the rider's effective bag limit (CD-74) with the exclusion code that
 * names the binding limit (OVER_CAPACITY, OVER_VOLUME or OVER_WEIGHT).
 */
export const getRiderCapacity = async (riderId: string) => {
  const rider = await prisma.user.findFirst({
    where: { id: riderId, role: 'rider' },
    select: {
      vehicleType: true,
      vehicleRatedPayloadKg: true,
      vehicleCargoVolumeL: true,
      vehicleMaxBags: true,
    },
  });
  if (!rider) throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  const eff = effectiveLimit(rider, await loadContext([]));
  return {
    effectiveBags: eff.effectiveBags,
    bindingLimit: eff.bindingLimit,
    code: capacityExclusion(eff.bindingLimit) as string,
    message: EXCLUSION_MESSAGE[capacityExclusion(eff.bindingLimit)],
  };
};

/**
 * MA-3u: the rider's vehicle type and its type limits, as in the state view
 * (used by `my-profile`). Unknown or unset type = the default limits.
 */
export const getRiderVehicleLimits = async (vehicleType: string | null | undefined) => {
  const ctx = await loadContext([]);
  return {
    vehicleType: normaliseVehicleType(vehicleType),
    limits: typeLimitsFor({ vehicleType: vehicleType ?? null }, ctx),
  };
};

/** State view of one rider (rider app, Operations). */
/**
 * AP-16a (BB-04): read-only fleet snapshot for the Rider and zone command
 * screen. Same rider row and context as dispatch, so states cannot differ.
 */
export const getFleetSnapshot = async (take: number) => {
  const riders = await prisma.user.findMany({
    where: { role: 'rider', isDeleted: false },
    select: riderSelect,
    orderBy: { id: 'desc' },
    take,
  });
  const ids = riders.map(r => r.id);
  const [ctx, live] = await Promise.all([loadContext(ids), loadFreshLocations(ids)]);
  return riders.map(rider => ({
    rider,
    derived: deriveRiderState(rider, ctx),
    point: live?.get(rider.id) ?? coordinatesOf(rider.location),
  }));
};

export const getRiderState = async (riderId: string) => {
  const rider = await prisma.user.findFirst({
    where: { id: riderId, role: 'rider' },
    select: riderSelect,
  });
  if (!rider) throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  const ctx = await loadContext([riderId]);
  const derived = deriveRiderState(rider, ctx);
  // MA-2y: the cap on a rider's ETA extensions in this zone (CD-73).
  const maxEtaExtensionMinutes = Number(
    await getSetting('dispatch.maxEtaExtensionMinutes', rider.zone?.id ?? undefined),
  );
  // MA-8g2 (CD-22): daily pickup target for the R01 Jobs tile, display only.
  // Null when 0 (no target) or when the setting cannot be read.
  const dailyTargetJobs = await getSetting('rider.dailyPickupTarget')
    .then(v => (typeof v === 'number' && v > 0 ? v : null))
    .catch(() => null);
  return {
    riderId: rider.id,
    state: derived.state,
    canReceiveJobs: derived.reasons.length === 0,
    reasons: derived.reasons,
    availability: derived.availability,
    online: derived.online,
    zone: rider.zone ? { id: rider.zone.id, name: rider.zone.name } : null,
    loadBags: derived.loadBags,
    capacityBags: limitsFor(rider, ctx).effectiveBags,
    effectiveBags: limitsFor(rider, ctx).effectiveBags,
    bindingLimit: limitsFor(rider, ctx).bindingLimit,
    vehicleFull: !!rider.vehicleFullAt,
    vehicleFullAt: rider.vehicleFullAt,
    vehicleRatings: {
      ratedPayloadKg: rider.vehicleRatedPayloadKg,
      cargoVolumeL: rider.vehicleCargoVolumeL,
      maxBags: rider.vehicleMaxBags,
    },
    vehicleType: normaliseVehicleType(rider.vehicleType),
    limits: typeLimitsFor(rider, ctx),
    walletGateEnabled: ctx.walletGateEnabled,
    walletPesewas: derived.walletPesewas,
    minimumBalancePesewas: ctx.minimumBalancePesewas,
    // MA-6e: undisputed commission owed and the CD-55 block limit (R36).
    // Null while the wallet gate is off (the debt rule is not applied then).
    debtPesewas: ctx.debtPesewas ? (ctx.debtPesewas.get(rider.id) ?? 0) : null,
    debtThresholdPesewas: ctx.debtThresholdPesewas,
    maxEtaExtensionMinutes,
    dailyTargetJobs,
    activeJobs: derived.jobs.map(j => ({
      bookingId: j.id,
      jobNumber: j.jobNumber,
      status: j.status,
      bags: jobBags(j),
    })),
  };
};

/**
 * The rider chooses available, paused or offline. `onlineStatus` follows so
 * the legacy dashboard counts stay right; presence still decides whether the
 * rider is connected.
 */
export const setRiderAvailability = async (
  riderId: string,
  availability: TRiderAvailability,
) => {
  if (availability !== 'offline') await assertNotRiskRestricted(riderId);
  const updated = await prisma.user.updateMany({
    where: { id: riderId, role: 'rider', isDeleted: false },
    data: {
      riderAvailability: availability,
      riderStateChangedAt: new Date(),
      onlineStatus: availability === 'offline' ? 'offline' : 'online',
    },
  });
  if (updated.count !== 1) {
    throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  }
  // AP-16b: shift record (never throws).
  if (availability === 'offline') await closeRiderShift(riderId, 'offline');
  else await openRiderShift(riderId);
  // E2E-89: pausing ends a live offer at once (cancelled, not a decline) and the job is searched again.
  if (availability === 'paused') {
    await withdrawOffersOfBlockedRider(riderId, OFFER_WITHDRAWN_REASON.paused);
  }
  const view = await getRiderState(riderId);
  emitToRooms([REALTIME_MONITOR_ADMINS_ROOM], RIDER_STATE_EVENT, {
    id: riderId,
    state: view.state,
    availability: view.availability,
    reasons: view.reasons,
    timestamp: new Date().toISOString(),
  });
  return view;
};

/** Staff set the rider's vehicle type (capacity limits per type, CD-49). */
export const setRiderVehicleType = async (
  riderId: string,
  vehicleType: string | null,
) => {
  const updated = await prisma.user.updateMany({
    where: { id: riderId, role: 'rider', isDeleted: false },
    data: { vehicleType, riderStateChangedAt: new Date() },
  });
  if (updated.count !== 1) {
    throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  }
  return getRiderState(riderId);
};

/** The rider marks the vehicle full (or not full). Clears when a disposal trip completes. */
export const setVehicleFull = async (riderId: string, full: boolean) => {
  const updated = await prisma.user.updateMany({
    where: { id: riderId, role: 'rider', isDeleted: false },
    data: { vehicleFullAt: full ? new Date() : null, riderStateChangedAt: new Date() },
  });
  if (updated.count !== 1) {
    throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  }
  await announceVehicleFull(riderId, full);
  // E2E-89: a live offer ends at once (cancelled, not a decline) and the job is searched again.
  if (full) await withdrawOffersOfBlockedRider(riderId, OFFER_WITHDRAWN_REASON.vehicleFull);
  return getRiderState(riderId);
};

/** Event to the admin map room (also used when a disposal trip clears the flag). */
export const announceVehicleFull = async (riderId: string, full: boolean) => {
  const view = await getRiderState(riderId).catch(() => null);
  emitToRooms(
    [REALTIME_MONITOR_ADMINS_ROOM],
    full ? VEHICLE_FULL_EVENT : VEHICLE_FULL_CLEARED_EVENT,
    {
      id: riderId,
      state: view?.state ?? null,
      reasons: view?.reasons ?? [],
      timestamp: new Date().toISOString(),
    },
  );
};

/** Staff set the rider's vehicle ratings (null clears one). */
export const setRiderVehicleRatings = async (
  riderId: string,
  ratings: {
    vehicleRatedPayloadKg?: number | null;
    vehicleCargoVolumeL?: number | null;
    vehicleMaxBags?: number | null;
  },
) => {
  const updated = await prisma.user.updateMany({
    where: { id: riderId, role: 'rider', isDeleted: false },
    data: { ...ratings, riderStateChangedAt: new Date() },
  });
  if (updated.count !== 1) {
    throw new AppError(httpStatus.NOT_FOUND, 'Rider not found');
  }
  return getRiderState(riderId);
};

/** Operations: why each rider in the pickup's zone is or is not eligible. */
export const explainJobEligibility = async (bookingId: string) => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      jobNumber: true,
      status: true,
      riderId: true,
      pickupLocation: true,
      bagCount: true,
      binQuantity: true,
      paymentMethod: true,
      pricePesewas: true,
      subtotalPesewas: true,
      taxPesewas: true,
      quoteId: true,
      price: true,
    },
  });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  const result = await evaluateRidersForJob(booking);
  const pickupPoint = coordinatesOf(booking.pickupLocation);
  const pickupZones = pickupPoint
    ? (
        await prisma.zone.findMany({
          where: { isDeleted: false },
          select: { id: true, name: true, boundary: true },
        })
      )
        .filter(z => z.boundary && isPointInsideBoundary(pickupPoint, z.boundary))
        .map(z => ({ id: z.id, name: z.name }))
    : [];
  const liveOffers = result.riders.length
    ? await prisma.jobOffer.findMany({
        where: {
          riderId: { in: result.riders.map(r => r.riderId) },
          status: 'pending',
          expiresAt: { gt: new Date() },
        },
        select: { riderId: true, bookingId: true },
      })
    : [];
  return {
    bookingId: booking.id,
    jobNumber: booking.jobNumber,
    status: booking.status,
    assignedRiderId: booking.riderId,
    pickupZones,
    ...result,
    riders: result.riders.map(r => ({
      ...r,
      ...candidateChecks(r.reasons),
      etaMinutes: etaMinutesOf(r.distanceKm),
      hasLiveOffer: liveOffers.some(o => o.riderId === r.riderId),
      liveOfferForThisJob: liveOffers.some(
        o => o.riderId === r.riderId && o.bookingId === booking.id,
      ),
    })),
  };
};

export const dispatchServices = {
  evaluateRidersForJob,
  eligibleRiderIdsForJob,
  assertRiderCanTakeJob,
  recheckRiderInTransaction,
  getRiderState,
  setRiderAvailability,
  setRiderVehicleType,
  setRiderVehicleRatings,
  setVehicleFull,
  announceVehicleFull,
  explainJobEligibility,
};
