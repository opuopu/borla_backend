// P1-FIX-NULLMATCH: on MongoDB, Prisma's `{ field: null }` matches a stored
// null only. A field that was never written is "missing" and is skipped, so
// every "still empty" guard has to accept both. These tests run against the
// in-memory fake in strict mode, which copies that behaviour.
jest.mock('@app/shared/prisma', () => ({ __esModule: true, default: {} }));

import { unset, unsetOr } from '@app/utils/unset';
import { recordJobEvent } from '@app/modules/jobEvents/jobEvent.service';
import { createFakePrisma } from './helpers/fakePrisma';

const strictDb = () => createFakePrisma({ strictNull: true });

describe('unset / unsetOr', () => {
  it('builds a filter for null and for missing', () => {
    expect(unset('riderId')).toEqual({ OR: [{ riderId: null }, { riderId: { isSet: false } }] });
    expect(unsetOr('lockUntil', { lockUntil: { lt: 5 } })).toEqual({
      OR: [{ lockUntil: null }, { lockUntil: { isSet: false } }, { lockUntil: { lt: 5 } }],
    });
  });

  it('matches a missing field and a stored null, and nothing else', async () => {
    const db = strictDb();
    await db.booking.create({ data: { id: 'missing' } });
    await db.booking.create({ data: { id: 'null', riderId: null } });
    await db.booking.create({ data: { id: 'set', riderId: 'r1' } });

    // The defect: a plain null filter never sees the new (missing) row.
    const plain = await db.booking.findMany({ where: { riderId: null } });
    expect(plain.map((b: { id: string }) => b.id)).toEqual(['null']);

    const fixed = await db.booking.findMany({ where: { AND: [unset('riderId')] } });
    expect(fixed.map((b: { id: string }) => b.id)).toEqual(['missing', 'null']);
  });
});

describe('site A: rider-search lock on a new booking', () => {
  const claim = (db: any, now: Date, lockUntil: Date) =>
    db.booking.updateMany({
      where: {
        id: 'b1',
        status: 'pending',
        AND: [unset('riderId')],
        riderSearchStatus: 'active',
        OR: [
          { riderSearchLockUntil: null },
          { riderSearchLockUntil: { isSet: false } },
          { riderSearchLockUntil: { lt: now } },
        ],
      },
      data: { riderSearchLockUntil: lockUntil },
    });

  it('locks a booking created without riderId and lock fields, once', async () => {
    const db = strictDb();
    await db.booking.create({ data: { id: 'b1', status: 'pending', riderSearchStatus: 'active' } });
    const now = new Date('2026-12-01T10:00:00Z');
    const until = new Date('2026-12-01T10:00:30Z');

    expect((await claim(db, now, until)).count).toBe(1);
    expect((await claim(db, now, until)).count).toBe(0); // held by the first run
    // A lock that ran out is free again.
    expect((await claim(db, new Date('2026-12-01T10:01:00Z'), until)).count).toBe(1);
  });

  it('does not lock a booking that has a rider', async () => {
    const db = strictDb();
    await db.booking.create({
      data: { id: 'b1', status: 'pending', riderSearchStatus: 'active', riderId: 'r1' },
    });
    expect((await claim(db, new Date(), new Date())).count).toBe(0);
  });
});

describe('site B: job event sequence', () => {
  const event = (bookingId: string) => ({
    bookingId,
    type: 'job.created' as never,
    actor: { type: 'system' as never },
  });

  it('numbers the events of a new booking 1, 2, 3', async () => {
    const db = strictDb();
    await db.booking.create({ data: { id: 'b1', jobNumber: 'BB-261201-0001' } });

    const seqs: number[] = [];
    for (let i = 0; i < 3; i++) seqs.push((await recordJobEvent(db, event('b1'))).seq);

    expect(seqs).toEqual([1, 2, 3]);
    expect((await db.booking.findUnique({ where: { id: 'b1' } })).eventSeq).toBe(3);
  });

  it('continues after the events an older booking already has', async () => {
    const db = strictDb();
    // Written before the fix: one event at seq 1, counter left null.
    await db.booking.create({ data: { id: 'old', eventSeq: null } });
    await db.jobEvent.create({ data: { bookingId: 'old', seq: 1 } });

    expect((await recordJobEvent(db, event('old'))).seq).toBe(2);
    expect((await recordJobEvent(db, event('old'))).seq).toBe(3);
  });

  it('keeps counting on a booking whose counter is already set', async () => {
    const db = strictDb();
    await db.booking.create({ data: { id: 'b2', eventSeq: 7 } });
    expect((await recordJobEvent(db, event('b2'))).seq).toBe(8);
  });
});

describe('site C: approval execution claim', () => {
  const claim = (db: any, stale: Date) =>
    db.approvalRequest.updateMany({
      where: {
        id: 'a1',
        status: 'APPROVED',
        OR: [
          { executionClaimedAt: null },
          { executionClaimedAt: { isSet: false } },
          { executionClaimedAt: { lt: stale } },
        ],
      },
      data: { executionClaimedAt: new Date('2026-12-01T10:00:00Z') },
    });

  it('claims an approved request that was never claimed, at most once', async () => {
    const db = strictDb();
    await db.approvalRequest.create({ data: { id: 'a1', status: 'APPROVED' } });
    const stale = new Date('2026-12-01T09:50:00Z');

    expect((await claim(db, stale)).count).toBe(1);
    expect((await claim(db, stale)).count).toBe(0);
    // A claim older than the stale limit can be taken over.
    expect((await claim(db, new Date('2026-12-01T10:30:00Z'))).count).toBe(1);
  });

  it('claims a request released by a failed run (stored null)', async () => {
    const db = strictDb();
    await db.approvalRequest.create({ data: { id: 'a1', status: 'APPROVED', executionClaimedAt: null } });
    expect((await claim(db, new Date())).count).toBe(1);
  });

  it('never claims a request that is not approved', async () => {
    const db = strictDb();
    await db.approvalRequest.create({ data: { id: 'a1', status: 'PENDING' } });
    expect((await claim(db, new Date())).count).toBe(0);
  });
});

describe('site D: linking a refund to its approval request', () => {
  const link = (db: any, approvalRequestId: string, replaceable: string | null) =>
    db.refund.updateMany({
      where: {
        id: 'rf1',
        status: 'pending_approval',
        ...(replaceable ? { approvalRequestId: replaceable } : unset('approvalRequestId')),
      },
      data: { approvalRequestId },
    });

  it('links a new refund (field never written) to one request only', async () => {
    const db = strictDb();
    await db.refund.create({ data: { id: 'rf1', status: 'pending_approval' } });

    expect((await link(db, 'req1', null)).count).toBe(1);
    expect((await link(db, 'req2', null)).count).toBe(0);
    expect((await db.refund.findUnique({ where: { id: 'rf1' } })).approvalRequestId).toBe('req1');
  });

  it('replaces only the closed request it was told about', async () => {
    const db = strictDb();
    await db.refund.create({ data: { id: 'rf1', status: 'pending_approval', approvalRequestId: 'req1' } });

    expect((await link(db, 'req3', 'other')).count).toBe(0);
    expect((await link(db, 'req3', 'req1')).count).toBe(1);
  });
});
