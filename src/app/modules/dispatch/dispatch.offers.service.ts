import httpStatus from 'http-status';
import { moneyPostings } from '../ledger/ledger.postings';
import prisma from '../../shared/prisma';
import AppError from '../../error/AppError';
import { getSetting } from '../settings/settings.service';
import { emitToUser } from '../../utils/socket';
import { sendPushToUser } from '../../utils/push';
import { notificationService } from '../notifications/notification.service';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';
import {
  recordJobEvent,
  transactionWithRetry,
} from '../jobEvents/jobEvent.service';
import { evaluateRidersForJob, TJobForDispatch } from './dispatch.service';
import { scheduleOfferTimeout } from './offerTimers';
import { unset } from '../../utils/unset';
import {
  afterJobExpiredUnassigned,
  announceReassignmentPaused,
  countDroppedRiders,
  SEARCH_PAUSED,
} from './dispatch.late.service';
import { ReleaseReasonCode, releaseReasonFor } from './dispatch.releaseReason';

// P1-DSP-2: sequential offers (jobs-and-dispatch "Dispatch" sections 2, 4, 5).
// One job is offered to the best eligible rider(s) for
// `dispatch.offerTimeoutSeconds` (30 s, per zone); `dispatch.offersPerWave`
// riders at a time (1 = sequential). Decline or timeout affects only the
// offer and moves to the next rider. Only a rider holding a live offer can
// accept. A rider who cancels an accepted job, or whom Operations releases,
// is removed and the job is re-matched with the same Job ID and the original
// expiry. Commission reservation/release on accept/release arrives with
// P1-MON-4.

export const OFFER_STATUS = {
  pending: 'pending',
  accepted: 'accepted',
  declined: 'declined',
  expired: 'expired',
  cancelled: 'cancelled',
  released: 'released',
} as const;

/** Network latency allowance: an accept up to this late still counts. */
export const OFFER_ACCEPT_GRACE_MS = 3_000;
/** No eligible rider: look again after this long (until the job expires). */
export const NO_CANDIDATE_RETRY_MS = 60_000;
/** A rider whose offer timed out is not offered the same job again sooner. */
export const RE_OFFER_COOLDOWN_MS = 5 * 60_000;
const ELIGIBILITY_SNAPSHOT_LIMIT = 50;

/** Pending offer that can still be accepted. */
const liveOfferWhere = (now: Date) => ({
  status: OFFER_STATUS.pending,
  expiresAt: { gt: new Date(now.getTime() - OFFER_ACCEPT_GRACE_MS) },
});

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** E2E-70: candidates walked inside one offer transaction, at most. */
const OFFER_WALK_LIMIT = 6;
/** E2E-70: every candidate is busy and no end time is known: look again. */
export const BUSY_RIDER_RETRY_MS = 5_000;

/**
 * E2E-70 (provisional rule): a rider holds at most
 * `dispatch.maxLiveOffersPerRider` live offers. Called inside the offer
 * transaction before the offer row is written. The write to the rider
 * document makes two searches that pick the same rider conflict; the loser
 * is retried and then counts the winner's offer. Also serialises against an
 * accept by the same rider (which touches the same field).
 */
export const claimRiderOfferSlot = async (
  tx: Tx,
  riderId: string,
  maxLive: number,
) => {
  await tx.user.updateMany({
    where: { id: riderId },
    data: { riderStateChangedAt: new Date() },
  });
  const live = await tx.jobOffer.count({
    where: { riderId, ...liveOfferWhere(new Date()) },
  });
  return live < maxLive;
};

export type TDispatchJob = TJobForDispatch & {
  jobNumber?: string | null;
  riderSearchCycle: number;
  notifiedRiderIds: string[];
};

export type TOfferOutcome =
  | {
      status: 'offered';
      offers: { id: string; riderId: string; expiresAt: Date }[];
      /** E2E-49: the search lock was released with the offer send. */
      lockReleased: boolean;
    }
  | { status: 'waiting'; nextCheckAt: Date }
  | { status: 'no_candidates'; nextCheckAt: Date }
  | { status: 'aborted' }
  /** AP-15d: a manual offer that was not allowed; `reasons` are codes. */
  | { status: 'refused'; reasons: string[] };

/** AP-15d: Operations picks one rider for this job (CD-127, provisional). */
export type TManualOffer = { riderId: string; staffId: string; reason: string };

/**
 * Expires one pending offer whose time is up. Idempotent: returns the
 * booking id when this call expired it, null otherwise.
 */
export const expireOffer = async (offerId: string, now = new Date()) => {
  const offer = await prisma.jobOffer.findUnique({ where: { id: offerId } });
  if (!offer || offer.status !== OFFER_STATUS.pending) return null;
  if (offer.expiresAt.getTime() + OFFER_ACCEPT_GRACE_MS > now.getTime()) {
    return null; // not due yet (early timer); the cron or a later timer handles it
  }
  const expired = await transactionWithRetry(async tx => {
    const { count } = await tx.jobOffer.updateMany({
      where: { id: offerId, status: OFFER_STATUS.pending },
      data: { status: OFFER_STATUS.expired, respondedAt: now },
    });
    if (count !== 1) return false;
    await recordJobEvent(tx, {
      bookingId: offer.bookingId,
      type: JOB_EVENT.offerExpired,
      actor: { type: 'system' },
      data: { offerId, riderId: offer.riderId, wave: offer.wave },
    });
    return true;
  });
  if (!expired) return null;
  emitToUser(offer.riderId, 'offer.expired', {
    offerId,
    bookingId: offer.bookingId,
    reason: 'timeout',
  });
  return offer.bookingId;
};

/** Pending offers past their time (lost timers); used by the minute sweep. */
export const expireOverdueOffers = async (now = new Date()) => {
  const overdue = await prisma.jobOffer.findMany({
    where: {
      status: OFFER_STATUS.pending,
      expiresAt: { lte: new Date(now.getTime() - OFFER_ACCEPT_GRACE_MS) },
    },
    select: { id: true },
    take: 200,
  });
  const bookingIds = new Set<string>();
  for (const { id } of overdue) {
    const bookingId = await expireOffer(id, now);
    if (bookingId) bookingIds.add(bookingId);
  }
  return [...bookingIds];
};

/**
 * One dispatch step for an open job (caller holds the booking's search lock):
 * expire overdue offers, keep `offersPerWave` live offers, and offer the job
 * to the next eligible riders. `riderPayload` is the job data sent to riders.
 */
export const createOffersForJob = async (
  job: TDispatchJob,
  riderPayload: Record<string, unknown>,
  now = new Date(),
  manual?: TManualOffer,
): Promise<TOfferOutcome> => {
  // E2E-36: the rider evaluation does not depend on the offer rows, so both
  // run together (a timed-out offer chains to the next rider sooner).
  const readPrior = async () => {
    const overdue = await prisma.jobOffer.findMany({
      where: {
        bookingId: job.id,
        status: OFFER_STATUS.pending,
        expiresAt: { lte: new Date(now.getTime() - OFFER_ACCEPT_GRACE_MS) },
      },
      select: { id: true },
    });
    for (const { id } of overdue) await expireOffer(id, now);
    return prisma.jobOffer.findMany({
      where: { bookingId: job.id, searchCycle: job.riderSearchCycle },
      select: { riderId: true, status: true, offeredAt: true, expiresAt: true, wave: true },
      orderBy: { offeredAt: 'desc' },
    });
  };
  const [prior, evaluation] = await Promise.all([
    readPrior(),
    evaluateRidersForJob(job),
  ]);
  const live = prior.filter(
    o =>
      o.status === OFFER_STATUS.pending &&
      o.expiresAt.getTime() + OFFER_ACCEPT_GRACE_MS > now.getTime(),
  );

  const eligible = evaluation.riders.filter(r => r.eligible);
  // AP-15d: a manual offer goes to the chosen rider only, and only when the
  // same pipeline that matching uses says the rider is eligible.
  const target = manual
    ? evaluation.riders.find(r => r.riderId === manual.riderId)
    : undefined;
  if (manual) {
    if (!target) return { status: 'refused', reasons: ['OUT_OF_POOL'] };
    if (!target.eligible) return { status: 'refused', reasons: target.reasons };
    if (live.length > 0) return { status: 'refused', reasons: ['LIVE_OFFER_EXISTS'] };
  }
  const zoneId =
    eligible[0]?.zoneId ?? evaluation.riders[0]?.zoneId ?? undefined;
  const [waveSize, timeoutSeconds, maxLiveSetting] = await Promise.all([
    getSetting('dispatch.offersPerWave', zoneId ?? undefined),
    getSetting('dispatch.offerTimeoutSeconds', zoneId ?? undefined),
    getSetting('dispatch.maxLiveOffersPerRider'),
  ]);
  const maxLive = Math.max(1, Number(maxLiveSetting) || 1);

  const slots = manual ? 1 : Number(waveSize) - live.length;
  if (slots <= 0) {
    const earliest = Math.min(...live.map(o => o.expiresAt.getTime()));
    return {
      status: 'waiting',
      nextCheckAt: new Date(earliest + OFFER_ACCEPT_GRACE_MS),
    };
  }

  // Never again in this search: riders who declined, were released, or hold
  // a live/accepted offer. Riders whose offer timed out: only after everyone
  // else, and not within the cool-down.
  const blocked = new Set(
    prior
      .filter(o => o.status !== OFFER_STATUS.expired && o.status !== OFFER_STATUS.cancelled)
      .map(o => o.riderId),
  );
  const lastExpired = new Map<string, number>();
  for (const o of prior) {
    if (o.status === OFFER_STATUS.expired && !lastExpired.has(o.riderId)) {
      lastExpired.set(o.riderId, o.offeredAt.getTime());
    }
  }
  const fresh = eligible.filter(
    r => !blocked.has(r.riderId) && !lastExpired.has(r.riderId),
  );
  const retry = eligible
    .filter(
      r =>
        !blocked.has(r.riderId) &&
        lastExpired.has(r.riderId) &&
        now.getTime() - lastExpired.get(r.riderId)! >= RE_OFFER_COOLDOWN_MS,
    )
    .sort((a, b) => lastExpired.get(a.riderId)! - lastExpired.get(b.riderId)!);
  const wanted = target ? [target] : [...fresh, ...retry];

  // E2E-70: riders already holding their limit of live offers (any job) are
  // passed over, so the job goes to the next eligible rider. This read only
  // orders the candidates; the guard inside the transaction decides.
  const heldElsewhere = wanted.length
    ? await prisma.jobOffer.findMany({
        where: { riderId: { in: wanted.map(r => r.riderId) }, ...liveOfferWhere(now) },
        select: { riderId: true, expiresAt: true },
      })
    : [];
  const heldCount = new Map<string, number>();
  for (const o of heldElsewhere) {
    heldCount.set(o.riderId, (heldCount.get(o.riderId) ?? 0) + 1);
  }
  const candidates = wanted.filter(r => (heldCount.get(r.riderId) ?? 0) < maxLive);
  const picked = candidates.slice(0, slots);
  /** Every remaining candidate is busy with another job's offer. */
  const waitForBusyRider = (): TOfferOutcome => {
    const ends = [...live, ...heldElsewhere].map(o => o.expiresAt.getTime());
    return {
      status: 'waiting',
      nextCheckAt: new Date(
        ends.length
          ? Math.min(...ends) + OFFER_ACCEPT_GRACE_MS
          : Date.now() + BUSY_RIDER_RETRY_MS,
      ),
    };
  };

  if (picked.length === 0) {
    if (manual) return { status: 'refused', reasons: ['RIDER_BUSY'] };
    if (live.length > 0 || heldElsewhere.length > 0) return waitForBusyRider();
    return {
      status: 'no_candidates',
      nextCheckAt: new Date(now.getTime() + NO_CANDIDATE_RETRY_MS),
    };
  }

  const wave = (prior[0]?.wave ?? 0) + 1;
  // E2E-36: `now` was read before the rider evaluation (seconds ago), so the
  // window is not counted from it. The rows are saved with a provisional
  // window from the clock here and re-stamped at the moment of sending below.
  const timeoutMs = Number(timeoutSeconds) * 1000;
  const savedAt = new Date();
  const provisionalExpiresAt = new Date(savedAt.getTime() + timeoutMs);
  const eligibility = {
    considered: evaluation.riders.length,
    eligible: eligible.length,
    capacityBags: evaluation.capacityBags,
    walletGateEnabled: evaluation.walletGateEnabled,
    excluded: evaluation.riders
      .filter(r => !r.eligible)
      .slice(0, ELIGIBILITY_SNAPSHOT_LIMIT)
      .map(r => ({ riderId: r.riderId, reasons: r.reasons })),
  };

  const created = await transactionWithRetry(async tx => {
    // Still open and unassigned; also bumps the safety re-check time.
    const { count } = await tx.booking.updateMany({
      where: {
        id: job.id,
        status: 'pending',
        riderSearchStatus: 'active',
        AND: [unset('riderId')],
      },
      data: {
        lastRiderSearchAt: now,
        nextRiderSearchAt: new Date(
          provisionalExpiresAt.getTime() + OFFER_ACCEPT_GRACE_MS,
        ),
        notifiedRiderIds: [
          ...job.notifiedRiderIds,
          ...picked.map(r => r.riderId).filter(id => !job.notifiedRiderIds.includes(id)),
        ],
      },
    });
    if (count !== 1) return null;
    if (manual) {
      // Same transaction as the offer: the job is still open and unassigned.
      await recordJobEvent(tx, {
        bookingId: job.id,
        type: JOB_EVENT.manualOfferSent,
        actor: { type: 'staff', id: manual.staffId },
        reason: manual.reason,
        data: { riderId: manual.riderId },
      });
    }
    const offers: { id: string; riderId: string; expiresAt: Date }[] = [];
    for (const r of candidates.slice(0, OFFER_WALK_LIMIT)) {
      if (offers.length >= slots) break;
      // E2E-70: atomic per-rider limit; a busy rider is passed over.
      if (!(await claimRiderOfferSlot(tx, r.riderId, maxLive))) continue;
      const i = offers.length;
      const offer = await tx.jobOffer.create({
        data: {
          bookingId: job.id,
          jobNumber: job.jobNumber ?? null,
          riderId: r.riderId,
          zoneId: r.zoneId ?? null,
          searchCycle: job.riderSearchCycle,
          wave,
          rank: i + 1,
          status: OFFER_STATUS.pending,
          distanceKm: r.distanceKm,
          loadBags: r.loadBags,
          timeoutSeconds: Number(timeoutSeconds),
          offeredAt: savedAt,
          expiresAt: provisionalExpiresAt,
          eligibility: manual
            ? { ...eligibility, manual: { staffId: manual.staffId, reason: manual.reason } }
            : eligibility,
        },
        select: { id: true, riderId: true, expiresAt: true },
      });
      await recordJobEvent(tx, {
        bookingId: job.id,
        type: JOB_EVENT.offerCreated,
        actor: { type: 'system' },
        data: {
          offerId: offer.id,
          riderId: r.riderId,
          wave,
          rank: i + 1,
          distanceKm: r.distanceKm,
          expiresAt: provisionalExpiresAt.toISOString(),
          eligibleRiders: eligible.length,
        },
      });
      offers.push(offer);
    }
    // The first write listed the planned riders; if the guard passed over
    // one of them, store the riders who were really offered the job.
    const offered = offers.map(o => o.riderId);
    if (
      offered.length !== picked.length ||
      offered.some((riderId, i) => riderId !== picked[i].riderId)
    ) {
      await tx.booking.updateMany({
        where: { id: job.id, status: 'pending', AND: [unset('riderId')] },
        data: {
          notifiedRiderIds: [
            ...job.notifiedRiderIds,
            ...offered.filter(riderId => !job.notifiedRiderIds.includes(riderId)),
          ],
        },
      });
    }
    return offers;
  });
  if (!created) return { status: 'aborted' };
  if (manual && created.length === 0) {
    return { status: 'refused', reasons: ['RIDER_BUSY'] };
  }
  // E2E-70: another search offered these riders a job first; this job waits
  // for the next pass (the caller stores the re-check time and frees the lock).
  if (created.length === 0) {
    return {
      status: 'waiting',
      nextCheckAt: new Date(Date.now() + BUSY_RIDER_RETRY_MS),
    };
  }

  // E2E-36: the 30 s (zone setting) count from the send, not from the start
  // of this step. The stamp is taken here, the riders are told at once, and
  // the rows are moved to the same window; an accept is judged against the row.
  // If that write fails the rows keep the provisional window, which ends a
  // moment earlier (inside the accept grace).
  const sentAt = new Date();
  const expiresAt = new Date(sentAt.getTime() + timeoutMs);
  const createdIds = created.map(o => o.id);
  const restamp = Promise.all([
    prisma.jobOffer.updateMany({
      where: { id: { in: createdIds }, status: OFFER_STATUS.pending },
      data: { offeredAt: sentAt, expiresAt },
    }),
    prisma.booking.updateMany({
      where: {
        id: job.id,
        status: 'pending',
        riderSearchStatus: 'active',
        OR: [{ riderId: null }, { riderId: { isSet: false } }],
      },
      data: {
        nextRiderSearchAt: new Date(expiresAt.getTime() + OFFER_ACCEPT_GRACE_MS),
        // E2E-49: the search step's lock ends here, at the send. Nothing
        // after this point writes the booking, so an accept that arrives
        // while the timers and notices below are still being stored does not
        // meet a write conflict on it.
        riderSearchLockUntil: null,
      },
    }),
  ]).then(
    () => true,
    error => {
      console.error('Offer window not re-stamped:', (error as Error)?.name);
      return false;
    },
  );

  for (const offer of created) {
    const offerData = {
      offerId: offer.id,
      offerExpiresAt: expiresAt.toISOString(),
      offerTimeoutSeconds: Number(timeoutSeconds),
      // E2E-62: every offer names its job, a repeated one too (the caller's
      // payload did not always carry it).
      jobNumber: job.jobNumber ?? null,
    };
    emitToUser(offer.riderId, 'offer.created', {
      ...riderPayload,
      ...offerData,
      jobId: job.id,
    });
    // Legacy app alias (the Flutter app listens to booking:new).
    emitToUser(offer.riderId, 'booking:new', {
      ...riderPayload,
      ...offerData,
      message: 'A new booking is offered to you.',
    });
    // P0-RT-5: high-priority push (always sent; the socket-ack check waits for R1).
    sendPushToUser(offer.riderId, {
      channel: 'offers',
      type: 'offer.created',
      title: 'New Booking Offer',
      body: 'A booking is offered to you. Open the app to respond.',
      data: {
        offerId: offer.id,
        jobId: job.id,
        ...(job.jobNumber ? { jobNumber: job.jobNumber } : {}),
        deepLink: `borla://job/${job.id}`,
      },
    });
  }
  const restamped = await restamp;
  const offers = restamped ? created.map(o => ({ ...o, expiresAt })) : created;
  for (const offer of offers) {
    await scheduleOfferTimeout(
      offer.id,
      offer.expiresAt.getTime() + OFFER_ACCEPT_GRACE_MS - Date.now(),
    ).catch(error =>
      // The minute sweep still expires it.
      console.error('Offer timer not scheduled:', (error as Error)?.name),
    );
  }
  await notificationService
    .createNotificationForUsers(
      created.map(o => o.riderId),
      {
        type: 'new_booking_available',
        title: 'New Booking Offer',
        message: `A booking is offered to you. Accept within ${Number(timeoutSeconds)} seconds.`,
        data: { ...riderPayload, offerExpiresAt: expiresAt.toISOString() },
      },
    )
    .catch(error =>
      console.error('Offer notification failed:', (error as Error)?.name),
    );

  return { status: 'offered', offers, lockReleased: restamped };
};

/**
 * Inside the accept transaction: the rider must hold a live offer for this
 * job. Marks it accepted and cancels the job's other pending offers. Returns
 * the riders whose offers were cancelled (to notify after commit).
 */
export const acceptOfferInTransaction = async (
  tx: Tx,
  bookingId: string,
  riderId: string,
  now = new Date(),
) => {
  const { count } = await tx.jobOffer.updateMany({
    where: { bookingId, riderId, ...liveOfferWhere(now) },
    data: { status: OFFER_STATUS.accepted, respondedAt: now },
  });
  if (count !== 1) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This job is not offered to you or the offer has expired (NO_LIVE_OFFER)',
    );
  }
  const others = await tx.jobOffer.findMany({
    where: { bookingId, status: OFFER_STATUS.pending },
    select: { id: true, riderId: true },
  });
  if (others.length) {
    await tx.jobOffer.updateMany({
      where: { bookingId, status: OFFER_STATUS.pending },
      data: { status: OFFER_STATUS.cancelled, respondedAt: now, reason: 'taken' },
    });
  }
  return others;
};

/** Rider declines an offer: only the offer ends; the next rider is tried. */
export const declineOffer = async (
  bookingId: string,
  riderId: string,
  reason?: string,
) => {
  const now = new Date();
  const declined = await transactionWithRetry(async tx => {
    const offer = await tx.jobOffer.findFirst({
      where: { bookingId, riderId, ...liveOfferWhere(now) },
      select: { id: true },
    });
    if (!offer) return null;
    const { count } = await tx.jobOffer.updateMany({
      where: { id: offer.id, status: OFFER_STATUS.pending },
      data: {
        status: OFFER_STATUS.declined,
        respondedAt: now,
        reason: reason?.slice(0, 500) ?? null,
      },
    });
    if (count !== 1) return null;
    await recordJobEvent(tx, {
      bookingId,
      type: JOB_EVENT.offerDeclined,
      actor: { type: 'rider', id: riderId },
      reason: reason?.slice(0, 500) ?? null,
      data: { offerId: offer.id },
    });
    return offer.id;
  });
  if (!declined) {
    throw new AppError(httpStatus.CONFLICT, 'You have no open offer for this job');
  }
  return declined;
};

/**
 * Removes the assigned rider from an accepted job (rider cancel before
 * arrival, or Operations release) and reopens matching with the same Job ID
 * and the original expiry (CD-14). The caller then runs a dispatch pass.
 */
export const releaseRider = async (input: {
  bookingId: string;
  riderId?: string;
  actor: { type: 'rider' | 'staff' | 'system'; id?: string };
  reason: string;
  /** MA-6c0: customer-facing code; defaults from the actor. */
  releaseCode?: ReleaseReasonCode;
}) => {
  const now = new Date();
  const releaseCode =
    input.releaseCode ?? releaseReasonFor(input.actor.type, input.reason);
  const booking = await prisma.booking.findUnique({
    where: { id: input.bookingId },
    select: {
      id: true,
      userId: true,
      jobNumber: true,
      riderId: true,
      status: true,
      riderSearchExpiresAt: true,
      reassignmentReviewedAt: true,
    },
  });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  const riderId = input.riderId ?? booking.riderId;
  if (!riderId || booking.riderId !== riderId) {
    throw new AppError(httpStatus.CONFLICT, 'This rider is not assigned to the job');
  }
  if (booking.status !== 'accepted') {
    throw new AppError(
      httpStatus.CONFLICT,
      'The rider can only be released before arriving at the pickup; contact operations',
    );
  }
  const stillValid =
    !booking.riderSearchExpiresAt || booking.riderSearchExpiresAt > now;

  // CD-57: this rider plus the different riders who already dropped the job
  // since the last staff review. At the threshold, pause automatic matching.
  const droppers = await countDroppedRiders(
    booking.id,
    booking.reassignmentReviewedAt,
  );
  droppers.add(riderId);
  const pauseAfter = Number(
    await getSetting('dispatch.reassignmentPauseAfterRiders'),
  );
  const pause = stillValid && droppers.size >= pauseAfter;

  const released = await transactionWithRetry(async tx => {
    const { count } = await tx.booking.updateMany({
      where: { id: booking.id, status: 'accepted', riderId },
      data: {
        riderId: null,
        status: 'pending',
        acceptedAt: null,
        estimatedDistance: null,
        estimatedTime: null,
        riderSearchStatus: !stillValid ? 'expired' : pause ? SEARCH_PAUSED : 'active',
        nextRiderSearchAt: stillValid && !pause ? now : null,
        riderSearchLockUntil: null,
        ...(pause
          ? {
              reassignmentPausedAt: now,
              reassignmentPauseReason: `${droppers.size} different riders dropped this job`,
              // P1-DSP-7: append-only pause log (completed by resume or cancel).
              pauseHistory: {
                push: {
                  pausedAt: now.toISOString(),
                  reason: `${droppers.size} different riders dropped this job`,
                  droppedRiderIds: [...droppers],
                },
              },
            }
          : {}),
      },
    });
    if (count !== 1) return false;
    await tx.jobOffer.updateMany({
      where: { bookingId: booking.id, riderId, status: OFFER_STATUS.accepted },
      data: { status: OFFER_STATUS.released, respondedAt: now, reason: input.reason.slice(0, 500) },
    });
    // P1-MON-4: the released rider's cash commission reservation goes back.
    await moneyPostings.releaseReservations(tx, booking.id, 'rider_released');
    await recordJobEvent(tx, {
      bookingId: booking.id,
      type: JOB_EVENT.riderReleased,
      fromStatus: 'accepted',
      toStatus: 'pending',
      actor: input.actor,
      reason: input.reason.slice(0, 500),
      data: { riderId, searchStillValid: stillValid, releaseReason: releaseCode },
    });
    if (pause) {
      await recordJobEvent(tx, {
        bookingId: booking.id,
        type: JOB_EVENT.reassignmentPaused,
        fromStatus: 'pending',
        toStatus: 'pending',
        actor: { type: 'system' },
        data: { droppedRiders: droppers.size, riderIds: [...droppers] },
      });
    }
    if (!stillValid) {
      await recordJobEvent(tx, {
        bookingId: booking.id,
        type: JOB_EVENT.searchExpired,
        fromStatus: 'pending',
        toStatus: 'pending',
        actor: { type: 'system' },
        data: { afterRelease: true },
      });
    }
    return true;
  });
  if (!released) {
    throw new AppError(httpStatus.CONFLICT, 'The job changed; refresh and try again');
  }

  // MA-6c0: reason code, pause flag and Job ID for C40/C41 (never the rider).
  emitToUser(booking.userId, 'booking:rider-released', {
    bookingId: booking.id,
    jobNumber: booking.jobNumber ?? null,
    reason: releaseCode,
    paused: pause,
    searching: stillValid && !pause,
    message: pause
      ? 'Your pickup is delayed. Our team is looking into it and will arrange a rider shortly.'
      : stillValid
      ? 'Your rider is no longer available. We are finding another rider.'
      : 'Your rider is no longer available and the search time has ended. You can request again.',
  });
  if (input.actor.type === 'staff') {
    // E2E-35 (R18): the rider is told on the socket and in the notification
    // list (which also sends the push), never silently dropped from the job.
    const riderMessage =
      'Operations removed you from this job. It is being given to another rider.';
    emitToUser(riderId, 'booking:released', {
      bookingId: booking.id,
      jobNumber: booking.jobNumber ?? null,
      reason: releaseCode,
      message: riderMessage,
    });
    await notificationService
      .createNotificationForUsers([riderId], {
        type: 'booking_released',
        title: 'Job Reassigned',
        message: riderMessage,
        data: {
          bookingId: booking.id,
          jobNumber: booking.jobNumber ?? null,
          reason: releaseCode,
        },
      } as never)
      .catch(error =>
        console.error('Release notification failed:', (error as Error)?.name),
      );
  }
  if (pause) await announceReassignmentPaused(booking.id, droppers.size);
  if (!stillValid) await afterJobExpiredUnassigned(booking.id);
  return { bookingId: booking.id, searching: stillValid && !pause, paused: pause };
};

/** Staff: offers of a job, newest first. */
export const listOffers = (bookingId: string) =>
  prisma.jobOffer.findMany({
    where: { bookingId },
    orderBy: { offeredAt: 'desc' },
    take: 200,
  });

/** Live offers of one rider (open-jobs list). */
export const liveOffersForRider = (riderId: string, now = new Date()) =>
  prisma.jobOffer.findMany({
    where: { riderId, ...liveOfferWhere(now) },
    select: { id: true, bookingId: true, expiresAt: true, timeoutSeconds: true },
  });
