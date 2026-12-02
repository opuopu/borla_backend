// E2E-70: when a rider's live offer ends, jobs that waited for a busy rider
// are searched at once (not at the next minute pass).
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    booking: { findMany: jest.fn() },
    jobOffer: { findMany: jest.fn() },
    systemSetting: { findMany: jest.fn() },
  };
  return { __esModule: true, default: db };
});

import prisma from '@app/shared/prisma';
import {
  searchWaitingJobsAfterResponse,
  searchWaitingJobsForRider,
  WAITING_LOOKAHEAD_MS,
} from '@app/modules/dispatch/dispatch.waiting';
import { clearSettingsCache } from '@app/modules/settings/settings.service';
import { flushAfterResponse } from '@app/utils/afterResponse';

const db = prisma as any;
const RIDER = '64b7f0c2a1b2c3d4e5f60702';
const NOW = new Date('2026-12-02T10:00:00Z');
const jobs = (...ids: string[]) => ids.map(id => ({ id }));

// jobOffer.findMany answers two questions: the rider's own live offers
// (where.riderId is a string) and the live offers of the waiting jobs.
const offers = (state: { riderLive: unknown[]; jobLive: { bookingId: string }[] }) =>
  db.jobOffer.findMany.mockImplementation(async ({ where }: any) =>
    typeof where.riderId === 'string' ? state.riderLive : state.jobLive,
  );

beforeEach(() => {
  jest.clearAllMocks();
  clearSettingsCache();
  db.systemSetting.findMany.mockResolvedValue([]);
  db.booking.findMany.mockResolvedValue([]);
});

describe('searchWaitingJobsForRider', () => {
  it('searches the waiting jobs oldest first and stops once the rider holds an offer again', async () => {
    const state = { riderLive: [] as unknown[], jobLive: [] as { bookingId: string }[] };
    offers(state);
    db.booking.findMany.mockResolvedValue(jobs('job-a', 'job-b', 'job-c'));
    const runSearch = jest.fn(async (bookingId: string) => {
      if (bookingId === 'job-a') return { offered: 0 }; // nobody eligible for it
      state.riderLive = [{ id: 'offer-1' }]; // job-b is offered to the freed rider
      return { offered: 1 };
    });
    const searched = await searchWaitingJobsForRider(RIDER, runSearch, NOW);
    expect(runSearch.mock.calls.map(c => c[0])).toEqual(['job-a', 'job-b']);
    expect(searched).toBe(2);

    const where = db.booking.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ status: 'pending', riderSearchStatus: 'active' });
    expect(where.nextRiderSearchAt).toEqual({
      gt: NOW,
      lte: new Date(NOW.getTime() + WAITING_LOOKAHEAD_MS),
    });
    // Unassigned and not locked by a running search: null or missing both match.
    expect(JSON.stringify(where.AND)).toContain('"riderId":{"isSet":false}');
    expect(JSON.stringify(where.AND)).toContain('"riderSearchLockUntil":{"isSet":false}');
  });

  it('skips a job that has a live offer of its own', async () => {
    offers({ riderLive: [], jobLive: [{ bookingId: 'job-a' }] });
    db.booking.findMany.mockResolvedValue(jobs('job-a', 'job-b'));
    const runSearch = jest.fn(async (_bookingId: string) => ({ offered: 0 }));
    await searchWaitingJobsForRider(RIDER, runSearch, NOW);
    expect(runSearch.mock.calls.map(c => c[0])).toEqual(['job-b']);
  });

  it('does nothing while the rider still holds a live offer', async () => {
    offers({ riderLive: [{ id: 'offer-9' }], jobLive: [] });
    db.booking.findMany.mockResolvedValue(jobs('job-a'));
    const runSearch = jest.fn();
    expect(await searchWaitingJobsForRider(RIDER, runSearch, NOW)).toBe(0);
    expect(runSearch).not.toHaveBeenCalled();
    expect(db.booking.findMany).not.toHaveBeenCalled();
  });

  it('a failed search of one job does not stop the next', async () => {
    offers({ riderLive: [], jobLive: [] });
    db.booking.findMany.mockResolvedValue(jobs('job-a', 'job-b'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const runSearch = jest
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ offered: 0 });
    await searchWaitingJobsForRider(RIDER, runSearch, NOW);
    expect(runSearch).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});

describe('searchWaitingJobsAfterResponse', () => {
  it('runs after the current step, once per rider', async () => {
    offers({ riderLive: [], jobLive: [] });
    db.booking.findMany.mockResolvedValue(jobs('job-a'));
    const runSearch = jest.fn(async (_bookingId: string) => ({ offered: 0 }));
    searchWaitingJobsAfterResponse([RIDER, RIDER], runSearch);
    expect(runSearch).not.toHaveBeenCalled(); // deferred
    await flushAfterResponse();
    expect(runSearch).toHaveBeenCalledTimes(1);
    expect(runSearch).toHaveBeenCalledWith('job-a');
  });
});
