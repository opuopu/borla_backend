// P1-DSP-2: sequential offers (one rider at a time, nearest first), waiting
// while an offer is live, decliners skipped, timed-out riders retried only
// after the cool-down, idempotent expiry, and the accept guard.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    zone: { findMany: jest.fn() },
    user: { findMany: jest.fn(), updateMany: jest.fn() },
    booking: { findMany: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
    wallet: { findMany: jest.fn() },
    systemSetting: { findMany: jest.fn() },
    jobOffer: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    jobEvent: { create: jest.fn() },
    $transaction: jest.fn(),
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/dispatch/offerTimers', () => ({
  scheduleOfferTimeout: jest.fn(async () => undefined),
  registerOfferTimeoutHandler: jest.fn(),
}));
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn(async () => undefined) },
}));

import prisma from '@app/shared/prisma';
import {
  acceptOfferInTransaction,
  createOffersForJob,
  expireOffer,
  RE_OFFER_COOLDOWN_MS,
} from '@app/modules/dispatch/dispatch.offers.service';
import { scheduleOfferTimeout } from '@app/modules/dispatch/offerTimers';
import { clearSettingsCache } from '@app/modules/settings/settings.service';

const db = prisma as any;
const ZONE = '64b7f0c2a1b2c3d4e5f60900';
const BOOKING = '64b7f0c2a1b2c3d4e5f60742';
const boundary = {
  type: 'Polygon',
  coordinates: [[[-0.3, 5.5], [-0.1, 5.5], [-0.1, 5.7], [-0.3, 5.7], [-0.3, 5.5]]],
};
const point = (lng: number, lat: number) => ({ type: 'Point', coordinates: [lng, lat] });
const id = (n: number) => `64b7f0c2a1b2c3d4e5f607${String(n).padStart(2, '0')}`;
const rider = (n: number, lng: number) => ({
  id: id(n),
  name: `R${n}`,
  status: 'active',
  isDeleted: false,
  riderVerified: true,
  zoneId: ZONE,
  onlineStatus: 'online',
  riderAvailability: 'available',
  location: point(lng, 5.6),
  zone: { id: ZONE, name: 'Accra', isDeleted: false, boundary },
});
const job = {
  id: BOOKING,
  jobNumber: 'BB-261112-0007',
  pickupLocation: point(-0.2, 5.6),
  bagCount: 1,
  riderSearchCycle: 1,
  notifiedRiderIds: [] as string[],
};
const NOW = new Date('2026-11-12T10:00:00Z');

beforeEach(() => {
  jest.clearAllMocks();
  clearSettingsCache();
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db));
  db.systemSetting.findMany.mockResolvedValue([]);
  db.zone.findMany.mockResolvedValue([{ id: ZONE, boundary }]);
  db.booking.findMany.mockResolvedValue([]);
  db.booking.updateMany.mockResolvedValue({ count: 1 });
  db.booking.update.mockResolvedValue({ eventSeq: 1, jobNumber: job.jobNumber });
  db.jobEvent.create.mockResolvedValue({});
  db.user.updateMany.mockResolvedValue({ count: 1 });
  db.jobOffer.findMany.mockReset().mockResolvedValue([]);
  db.jobOffer.count.mockReset().mockResolvedValue(0);
  db.jobOffer.create.mockImplementation(async ({ data }: any) => ({
    id: `offer-${data.riderId.slice(-2)}`,
    riderId: data.riderId,
    expiresAt: data.expiresAt,
  }));
  // Nearest to the pickup (-0.2): rider 2, then 1, then 3.
  db.user.findMany.mockResolvedValue([rider(1, -0.22), rider(2, -0.201), rider(3, -0.28)]);
});

// createOffersForJob reads offers twice: overdue pending, then this cycle's.
const offersInDb = (prior: unknown[]) =>
  db.jobOffer.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(prior);

// E2E-70 (provisional): one live offer per rider at a time
// (`dispatch.maxLiveOffersPerRider`, default 1).
describe('one live offer per rider', () => {
  const OTHER = '64b7f0c2a1b2c3d4e5f60743';
  const heldBy = (n: number, msLeft = 20_000) => ({
    riderId: id(n),
    expiresAt: new Date(NOW.getTime() + msLeft),
  });
  // Reads in order: overdue offers, this job's offers, live offers of the candidates.
  const offersThenHeld = (held: unknown[]) =>
    db.jobOffer.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(held);

  it('passes over a rider who holds a live offer for another job', async () => {
    offersThenHeld([heldBy(2)]);
    const out = await createOffersForJob(job, {}, NOW);
    expect(out.status).toBe('offered');
    expect(db.jobOffer.create).toHaveBeenCalledTimes(1);
    expect(db.jobOffer.create.mock.calls[0][0].data.riderId).toBe(id(1));
    const heldQuery = db.jobOffer.findMany.mock.calls[2][0].where;
    expect(heldQuery).toMatchObject({ status: 'pending', riderId: { in: [id(2), id(1), id(3)] } });
  });

  it('waits until the busy rider is free when nobody else is eligible', async () => {
    db.user.findMany.mockResolvedValue([rider(2, -0.201)]);
    offersThenHeld([heldBy(2, 12_000)]);
    const out = await createOffersForJob(job, {}, NOW);
    expect(out).toEqual({ status: 'waiting', nextCheckAt: new Date(NOW.getTime() + 12_000 + 3_000) });
    expect(db.jobOffer.create).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it('the guard runs inside the transaction: it writes the rider document, then counts', async () => {
    const order: string[] = [];
    db.user.updateMany.mockImplementation(async ({ where }: any) => {
      order.push(`touch:${where.id}`);
      return { count: 1 };
    });
    db.jobOffer.count.mockImplementation(async ({ where }: any) => {
      order.push(`count:${where.riderId}`);
      expect(where.status).toBe('pending');
      return 0;
    });
    db.jobOffer.create.mockImplementation(async ({ data }: any) => {
      order.push(`create:${data.riderId}`);
      return { id: 'offer-x', riderId: data.riderId, expiresAt: data.expiresAt };
    });
    await createOffersForJob(job, {}, NOW);
    expect(order).toEqual([`touch:${id(2)}`, `count:${id(2)}`, `create:${id(2)}`]);
    expect(db.user.updateMany.mock.calls[0][0].data.riderStateChangedAt).toBeInstanceOf(Date);
  });

  // Two searches run at the same moment: neither sees the other's offer in
  // its first read. In MongoDB both transactions write the same rider
  // document, so one is retried after the other commits; the serial
  // transaction mock stands for that. The count then sees the first offer.
  const raceTwoBookings = async () => {
    const rows: { riderId: string; bookingId: string }[] = [];
    let queue: Promise<unknown> = Promise.resolve();
    db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => {
      const run = queue.then(() => fn(db));
      queue = run.catch(() => undefined);
      return run;
    });
    db.jobOffer.count.mockImplementation(
      async ({ where }: any) => rows.filter(r => r.riderId === where.riderId).length,
    );
    db.jobOffer.create.mockImplementation(async ({ data }: any) => {
      rows.push({ riderId: data.riderId, bookingId: data.bookingId });
      return { id: `offer-${rows.length}`, riderId: data.riderId, expiresAt: data.expiresAt };
    });
    const outs = await Promise.all([
      createOffersForJob(job, {}, NOW),
      createOffersForJob({ ...job, id: OTHER, jobNumber: 'BB-261112-0008' }, {}, NOW),
    ]);
    return { rows, outs };
  };

  it('two bookings searched at once go to different riders', async () => {
    const { rows, outs } = await raceTwoBookings();
    expect(outs.map(o => o.status)).toEqual(['offered', 'offered']);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(r => r.riderId)).size).toBe(2);
    expect(new Set(rows.map(r => r.bookingId))).toEqual(new Set([BOOKING, OTHER]));
    expect(rows.map(r => r.riderId).sort()).toEqual([id(1), id(2)]);
  });

  it('two bookings searched at once with one rider: the second waits', async () => {
    db.user.findMany.mockResolvedValue([rider(2, -0.201)]);
    const { rows, outs } = await raceTwoBookings();
    expect(rows).toHaveLength(1);
    expect(outs.map(o => o.status).sort()).toEqual(['offered', 'waiting']);
    // The waiting job's rider list is put back (nobody was offered it).
    const fix = db.booking.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((c: any) => c.data.notifiedRiderIds && c.data.notifiedRiderIds.length === 0);
    expect(fix).toBeTruthy();
  });

  it('a limit of 2 lets a rider hold a second live offer', async () => {
    db.systemSetting.findMany.mockResolvedValue([
      {
        key: 'dispatch.maxLiveOffersPerRider',
        zoneKey: 'global',
        version: 1,
        value: 2,
        effectiveFrom: new Date(Date.now() - 3_600_000),
      },
    ]);
    offersThenHeld([heldBy(2)]);
    db.jobOffer.count.mockResolvedValue(1);
    await createOffersForJob(job, {}, NOW);
    expect(db.jobOffer.create.mock.calls[0][0].data.riderId).toBe(id(2));
  });
});

describe('createOffersForJob', () => {
  it('offers the job to the single nearest eligible rider for 30 s and schedules the timeout', async () => {
    offersInDb([]);
    const out = await createOffersForJob(job, { bookingId: BOOKING }, NOW);
    expect(out.status).toBe('offered');
    expect(db.jobOffer.create).toHaveBeenCalledTimes(1);
    const data = db.jobOffer.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ riderId: id(2), rank: 1, wave: 1, status: 'pending', timeoutSeconds: 30 });
    // E2E-36: the window is counted from the clock at the save and again at
    // the send, never from the (older) start of the step.
    expect(data.expiresAt.getTime() - data.offeredAt.getTime()).toBe(30_000);
    expect(data.offeredAt.getTime()).toBeGreaterThan(NOW.getTime());
    const restamp = db.jobOffer.updateMany.mock.calls[0][0];
    expect(restamp.where).toMatchObject({ id: { in: ['offer-02'] }, status: 'pending' });
    expect(restamp.data.expiresAt.getTime() - restamp.data.offeredAt.getTime()).toBe(30_000);
    expect(restamp.data.offeredAt.getTime()).toBeGreaterThanOrEqual(data.offeredAt.getTime());
    expect((out as any).offers[0].expiresAt).toEqual(restamp.data.expiresAt);
    expect(data.eligibility).toMatchObject({ considered: 3, eligible: 3 });
    expect(db.jobEvent.create.mock.calls[0][0].data).toMatchObject({ type: 'job.offer_created' });
    expect(scheduleOfferTimeout).toHaveBeenCalledWith('offer-02', expect.any(Number));
  });

  it('waits while an offer is still live (no second offer)', async () => {
    offersInDb([
      { riderId: id(2), status: 'pending', offeredAt: NOW, expiresAt: new Date(NOW.getTime() + 20_000), wave: 1 },
    ]);
    const out = await createOffersForJob(job, {}, NOW);
    expect(out.status).toBe('waiting');
    expect(db.jobOffer.create).not.toHaveBeenCalled();
  });

  it('skips riders who declined; a timed-out rider comes back only after the cool-down and after fresh riders', async () => {
    const earlier = new Date(NOW.getTime() - 60_000);
    offersInDb([
      { riderId: id(2), status: 'declined', offeredAt: earlier, expiresAt: earlier, wave: 2 },
      { riderId: id(1), status: 'expired', offeredAt: earlier, expiresAt: earlier, wave: 1 },
    ]);
    await createOffersForJob(job, {}, NOW);
    expect(db.jobOffer.create.mock.calls[0][0].data).toMatchObject({ riderId: id(3), wave: 3 });

    // Only the timed-out rider left, still inside the cool-down: nobody.
    db.user.findMany.mockResolvedValue([rider(1, -0.22), rider(2, -0.201)]);
    offersInDb([
      { riderId: id(2), status: 'declined', offeredAt: earlier, expiresAt: earlier, wave: 2 },
      { riderId: id(1), status: 'expired', offeredAt: earlier, expiresAt: earlier, wave: 1 },
    ]);
    expect((await createOffersForJob(job, {}, NOW)).status).toBe('no_candidates');

    // After the cool-down the timed-out rider is offered again.
    const later = new Date(earlier.getTime() + RE_OFFER_COOLDOWN_MS + 1);
    offersInDb([
      { riderId: id(2), status: 'declined', offeredAt: earlier, expiresAt: earlier, wave: 2 },
      { riderId: id(1), status: 'expired', offeredAt: earlier, expiresAt: earlier, wave: 1 },
    ]);
    await createOffersForJob(job, {}, later);
    expect(db.jobOffer.create.mock.calls.at(-1)[0].data).toMatchObject({ riderId: id(1) });
  });

  it('no eligible rider: retries in 60 s', async () => {
    db.user.findMany.mockResolvedValue([{ ...rider(1, -0.2), riderAvailability: 'paused' }]);
    offersInDb([]);
    const out = await createOffersForJob(job, {}, NOW);
    expect(out).toEqual({ status: 'no_candidates', nextCheckAt: new Date(NOW.getTime() + 60_000) });
  });

  it('aborts without offering when the job was taken meanwhile', async () => {
    offersInDb([]);
    db.booking.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await createOffersForJob(job, {}, NOW)).status).toBe('aborted');
    expect(db.jobOffer.create).not.toHaveBeenCalled();
  });
});

describe('expireOffer', () => {
  const offer = {
    id: 'offer-02',
    bookingId: BOOKING,
    riderId: id(2),
    status: 'pending',
    wave: 1,
    expiresAt: new Date(NOW.getTime() - 5_000),
  };

  it('expires a due pending offer once and records the event', async () => {
    db.jobOffer.findUnique.mockResolvedValue(offer);
    db.jobOffer.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await expect(expireOffer('offer-02', NOW)).resolves.toBe(BOOKING);
    expect(db.jobEvent.create.mock.calls[0][0].data).toMatchObject({ type: 'job.offer_expired' });
    await expect(expireOffer('offer-02', NOW)).resolves.toBeNull();
  });

  it('does nothing before the time is up (accept grace)', async () => {
    db.jobOffer.findUnique.mockResolvedValue({ ...offer, expiresAt: new Date(NOW.getTime() - 1_000) });
    await expect(expireOffer('offer-02', NOW)).resolves.toBeNull();
    expect(db.jobOffer.updateMany).not.toHaveBeenCalled();
  });
});

describe('acceptOfferInTransaction', () => {
  it('refuses a rider without a live offer', async () => {
    db.jobOffer.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(acceptOfferInTransaction(db, BOOKING, id(1), NOW)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('accepts the live offer and cancels the other pending offers', async () => {
    db.jobOffer.updateMany.mockResolvedValue({ count: 1 });
    db.jobOffer.findMany.mockResolvedValueOnce([{ id: 'offer-03', riderId: id(3) }]);
    await expect(acceptOfferInTransaction(db, BOOKING, id(2), NOW)).resolves.toEqual([
      { id: 'offer-03', riderId: id(3) },
    ]);
    expect(db.jobOffer.updateMany.mock.calls[0][0]).toMatchObject({
      where: { bookingId: BOOKING, riderId: id(2), status: 'pending' },
      data: { status: 'accepted' },
    });
    expect(db.jobOffer.updateMany.mock.calls[1][0]).toMatchObject({
      where: { bookingId: BOOKING, status: 'pending' },
      data: { status: 'cancelled', reason: 'taken' },
    });
  });
});
