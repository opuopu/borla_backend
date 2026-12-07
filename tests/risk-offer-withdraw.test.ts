// P2-RSK-2 follow-up: when a rider is restricted or frozen, the rider's live
// offers end at once (reason code, job event, `offer.cancelled` socket event)
// and each job is searched again. Accepted jobs are not touched. A failure is
// logged and never undoes the measure.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    jobOffer: { findMany: jest.fn(), updateMany: jest.fn() },
    booking: { update: jest.fn(), updateMany: jest.fn() },
    jobEvent: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/utils/socket', () => ({ emitToUser: jest.fn() }));

import prisma from '@app/shared/prisma';
import { emitToUser } from '@app/utils/socket';
import { flushAfterResponse } from '@app/utils/afterResponse';
import {
  OFFER_WITHDRAWN_REASON,
  withdrawOffersOfBlockedRider,
  withdrawRiderOffers,
} from '@app/modules/dispatch/dispatch.withdraw';

const db = prisma as any;
const RIDER = '64b7f0c2a1b2c3d4e5f60701';
const JOB_A = '64b7f0c2a1b2c3d4e5f60742';
const JOB_B = '64b7f0c2a1b2c3d4e5f60743';

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.booking.update.mockResolvedValue({ eventSeq: 3, jobNumber: 'BB-261206-0001' });
  db.jobEvent.create.mockResolvedValue({});
  db.jobOffer.updateMany.mockResolvedValue({ count: 1 });
  db.jobOffer.findMany.mockResolvedValue([
    { id: 'offer-a', bookingId: JOB_A, wave: 1 },
    { id: 'offer-b', bookingId: JOB_B, wave: 2 },
  ]);
});

describe('withdrawRiderOffers', () => {
  it('ends each pending offer with the reason, writes the event and tells the rider', async () => {
    const out = await withdrawRiderOffers(RIDER, OFFER_WITHDRAWN_REASON.riskRestricted);

    expect(out).toEqual([
      { id: 'offer-a', bookingId: JOB_A },
      { id: 'offer-b', bookingId: JOB_B },
    ]);
    expect(db.jobOffer.findMany.mock.calls[0][0].where).toEqual({
      riderId: RIDER,
      status: 'pending',
    });
    expect(db.jobOffer.updateMany).toHaveBeenCalledWith({
      where: { id: 'offer-a', status: 'pending' },
      data: expect.objectContaining({ status: 'cancelled', reason: 'RISK_RESTRICTED' }),
    });
    const events = db.jobEvent.create.mock.calls.map((c: any) => c[0].data);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: 'job.offer_withdrawn', reason: 'RISK_RESTRICTED' });
    expect(emitToUser).toHaveBeenCalledWith(RIDER, 'offer.cancelled', {
      offerId: 'offer-a',
      bookingId: JOB_A,
      reason: 'RISK_RESTRICTED',
    });
  });

  it('a rider who pauses has live offers ended with the reason PAUSED (E2E-89)', async () => {
    await withdrawRiderOffers(RIDER, OFFER_WITHDRAWN_REASON.paused);
    expect(db.jobOffer.updateMany).toHaveBeenCalledWith({
      where: { id: 'offer-a', status: 'pending' },
      data: expect.objectContaining({ status: 'cancelled', reason: 'PAUSED' }),
    });
    expect(emitToUser).toHaveBeenCalledWith(RIDER, 'offer.cancelled', {
      offerId: 'offer-b',
      bookingId: JOB_B,
      reason: 'PAUSED',
    });
  });

  it('never touches accepted jobs (no booking status write, only pending offers)', async () => {
    await withdrawRiderOffers(RIDER, OFFER_WITHDRAWN_REASON.riskFrozen);
    // The only booking write is the event counter; no status / rider change.
    expect(db.booking.updateMany).not.toHaveBeenCalled();
    for (const [arg] of db.booking.update.mock.calls) {
      expect(arg.data).toEqual({ eventSeq: { increment: 1 } });
    }
    for (const [arg] of db.jobOffer.updateMany.mock.calls) {
      expect(arg.where.status).toBe('pending');
    }
  });

  it('skips an offer that was accepted, declined or expired meanwhile', async () => {
    db.jobOffer.updateMany.mockResolvedValueOnce({ count: 0 });
    const out = await withdrawRiderOffers(RIDER, OFFER_WITHDRAWN_REASON.riskRestricted);
    expect(out).toEqual([{ id: 'offer-b', bookingId: JOB_B }]);
    expect(db.jobEvent.create).toHaveBeenCalledTimes(1);
    expect(emitToUser).toHaveBeenCalledTimes(1);
  });
});

describe('withdrawOffersOfBlockedRider', () => {
  it('searches each affected job again after the step', async () => {
    const runSearch = jest.fn(async () => ({ offered: 1 }));
    const n = await withdrawOffersOfBlockedRider(
      RIDER,
      OFFER_WITHDRAWN_REASON.riskRestricted,
      runSearch,
    );
    expect(n).toBe(2);
    expect(runSearch).not.toHaveBeenCalled(); // deferred, never in the measure step
    await flushAfterResponse();
    expect(runSearch.mock.calls.map(c => (c as unknown[])[0])).toEqual([JOB_A, JOB_B]);
  });

  it('does not search when no offer was live', async () => {
    db.jobOffer.findMany.mockResolvedValue([]);
    const runSearch = jest.fn();
    expect(
      await withdrawOffersOfBlockedRider(RIDER, OFFER_WITHDRAWN_REASON.riskFrozen, runSearch),
    ).toBe(0);
    await flushAfterResponse();
    expect(runSearch).not.toHaveBeenCalled();
  });

  it('logs and returns 0 on failure (the measure stays)', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    db.jobOffer.findMany.mockRejectedValue(new Error('db down'));
    const runSearch = jest.fn();
    await expect(
      withdrawOffersOfBlockedRider(RIDER, OFFER_WITHDRAWN_REASON.riskRestricted, runSearch),
    ).resolves.toBe(0);
    expect(spy).toHaveBeenCalled();
    expect(runSearch).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
