import prisma from '../../shared/prisma';
import { getSetting } from '../settings/settings.service';
import { unset, unsetOr } from '../../utils/unset';
import { describeError } from '../../utils/safeLog';
import { runAfterResponse } from '../../utils/afterResponse';
import { liveOffersForRider, OFFER_STATUS } from './dispatch.offers.service';

// E2E-70: a job whose eligible riders all held a live offer is "waiting"
// (open, unassigned, no live offer of its own, next search a short time
// ahead). When a rider's offer ends, those jobs are searched again at once
// instead of at the next minute pass. The search itself decides who is
// eligible and claims the rider's offer slot inside its transaction, so this
// trigger adds no rule: it only runs the normal pass earlier.

/** Jobs whose next search is at most this far ahead count as waiting. */
export const WAITING_LOOKAHEAD_MS = 90_000;
/** Waiting jobs searched per freed rider, oldest first. */
export const WAITING_BATCH = 5;

type TRunSearch = (
  bookingId: string,
) => Promise<{ offered: number } | null | undefined>;

/** Open jobs without a live offer that wait for a rider, oldest first. */
export const waitingJobIds = async (now = new Date()) => {
  const jobs = await prisma.booking.findMany({
    where: {
      status: 'pending',
      riderSearchStatus: 'active',
      nextRiderSearchAt: {
        gt: now,
        lte: new Date(now.getTime() + WAITING_LOOKAHEAD_MS),
      },
      AND: [
        unset('riderId'),
        unsetOr('riderSearchLockUntil', { riderSearchLockUntil: { lt: now } }),
      ],
    },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
    take: WAITING_BATCH * 4,
  });
  if (jobs.length === 0) return [];
  const offered = await prisma.jobOffer.findMany({
    where: {
      bookingId: { in: jobs.map(j => j.id) },
      status: OFFER_STATUS.pending,
      expiresAt: { gt: now },
    },
    select: { bookingId: true },
  });
  const busy = new Set(offered.map(o => o.bookingId));
  return jobs
    .map(j => j.id)
    .filter(id => !busy.has(id))
    .slice(0, WAITING_BATCH);
};

/**
 * The rider's live offer ended (declined, expired, or the job was taken by
 * someone else): search the waiting jobs now. Stops as soon as the rider
 * holds the limit of live offers again. Returns the number of jobs searched.
 */
export const searchWaitingJobsForRider = async (
  riderId: string,
  runSearch: TRunSearch,
  now = new Date(),
) => {
  const maxLive = Math.max(
    1,
    Number(await getSetting('dispatch.maxLiveOffersPerRider')) || 1,
  );
  const riderIsFull = async () =>
    (await liveOffersForRider(riderId)).length >= maxLive;
  if (await riderIsFull()) return 0;
  let searched = 0;
  for (const bookingId of await waitingJobIds(now)) {
    try {
      const result = await runSearch(bookingId);
      searched += 1;
      if (result?.offered && (await riderIsFull())) break;
    } catch (error) {
      console.error(
        `Search of waiting job ${bookingId} failed:`,
        describeError(error),
      );
    }
  }
  return searched;
};

/** Runs the search of waiting jobs after the current step (never blocks it). */
export const searchWaitingJobsAfterResponse = (
  riderIds: string[],
  runSearch: TRunSearch,
) => {
  const unique = [...new Set(riderIds.filter(Boolean))];
  if (unique.length === 0) return;
  runAfterResponse('Search of waiting jobs', async () => {
    for (const riderId of unique) {
      await searchWaitingJobsForRider(riderId, runSearch);
    }
  });
};
