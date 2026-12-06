// P1-FND-2: Job ID allocation, job_event recording and the staff read API.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn() },
    booking: { update: jest.fn() },
    jobEvent: { create: jest.fn(), findMany: jest.fn() },
    $runCommandRaw: jest.fn(),
    $transaction: jest.fn(),
  },
}));

import prisma from '@app/shared/prisma';
import {
  formatJobNumber,
  jobDay,
  nextJobNumber,
  recordJobEvent,
  staleToConflict,
  transactionWithRetry,
} from '@app/modules/jobEvents/jobEvent.service';
import { runWithContext } from '@app/utils/requestContext';
import app from '../src/app';

const db = prisma as unknown as {
  user: { findFirst: jest.Mock };
  booking: { update: jest.Mock };
  jobEvent: { create: jest.Mock; findMany: jest.Mock };
  $runCommandRaw: jest.Mock;
  $transaction: jest.Mock;
};
const STAFF = '64b7f0c2a1b2c3d4e5f60718';
const BOOKING = '64b7f0c2a1b2c3d4e5f60710';

function signedInAs(role: string) {
  db.user.findFirst.mockResolvedValue({
    id: STAFF,
    role,
    status: 'active',
    isDeleted: false,
    verification: { status: true },
  });
  return `Bearer ${jwt.sign({ userId: STAFF, role }, process.env.JWT_ACCESS_SECRET!)}`;
}

beforeEach(() => jest.clearAllMocks());

describe('Job ID', () => {
  it('formats BB-YYMMDD-NNNN in UTC', () => {
    expect(jobDay(new Date('2026-11-12T23:59:59Z'))).toBe('261112');
    expect(formatJobNumber('261112', 42)).toBe('BB-261112-0042');
    expect(formatJobNumber('261112', 12345)).toBe('BB-261112-12345');
  });

  it('takes the next number from an atomic per-day counter', async () => {
    db.$runCommandRaw.mockResolvedValue({ value: { _id: '261112', seq: 7 } });
    await expect(nextJobNumber(new Date('2026-11-12T10:00:00Z'))).resolves.toBe('BB-261112-0007');
    expect(db.$runCommandRaw).toHaveBeenCalledWith({
      findAndModify: 'job_counters',
      query: { _id: '261112' },
      update: { $inc: { seq: 1 } },
      upsert: true,
      new: true,
    });
  });

  it('fails instead of inventing a number when the counter returns nothing', async () => {
    db.$runCommandRaw.mockResolvedValue({ value: null });
    await expect(nextJobNumber()).rejects.toThrow('Could not allocate a job number');
  });
});

describe('recordJobEvent', () => {
  it('uses the booking sequence, Job ID and the current correlation id', async () => {
    db.booking.update.mockResolvedValue({ eventSeq: 3, jobNumber: 'BB-261112-0007' });
    db.jobEvent.create.mockImplementation(async ({ data }) => data);
    const tx = prisma as any;
    const event = await runWithContext(
      'cron',
      () =>
        recordJobEvent(tx, {
          bookingId: BOOKING,
          type: 'job.search_expired',
          fromStatus: 'pending',
          toStatus: 'pending',
          actor: { type: 'system' },
        }),
      'corr-12345678',
    );
    expect(db.booking.update).toHaveBeenCalledWith({
      where: { id: BOOKING },
      data: { eventSeq: { increment: 1 } },
      select: { eventSeq: true, jobNumber: true },
    });
    expect(event).toMatchObject({
      bookingId: BOOKING,
      jobNumber: 'BB-261112-0007',
      seq: 3,
      type: 'job.search_expired',
      actorType: 'system',
      actorId: null,
      source: 'cron',
      correlationId: 'corr-12345678',
    });
  });
});

describe('transactionWithRetry', () => {
  const conflict = () => Object.assign(new Error('write conflict'), { code: 'P2034' });

  it('re-runs the whole transaction after a write conflict', async () => {
    db.$transaction.mockRejectedValueOnce(conflict()).mockImplementationOnce(fn => fn(prisma));
    const fn = jest.fn(async () => 'ok');
    await expect(transactionWithRetry(fn)).resolves.toBe('ok');
    expect(db.$transaction).toHaveBeenCalledTimes(2);
  });

  it('gives up with 409 after five conflicts, waiting between attempts', async () => {
    db.$transaction.mockRejectedValue(conflict());
    await expect(transactionWithRetry(async () => 'x')).rejects.toMatchObject({ statusCode: 409 });
    expect(db.$transaction).toHaveBeenCalledTimes(5);
  });

  it('does not retry other errors', async () => {
    db.$transaction.mockRejectedValue(Object.assign(new Error('gone'), { code: 'P2025' }));
    await expect(transactionWithRetry(async () => 'x')).rejects.toMatchObject({ code: 'P2025' });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it('maps a guarded update that matched nothing to 409', () => {
    expect(() => staleToConflict(Object.assign(new Error('nf'), { code: 'P2025' }))).toThrow(
      expect.objectContaining({ statusCode: 409 }),
    );
  });
});

describe('GET /api/v1/job-events/:ref', () => {
  it('returns the events of a job by Job ID for staff, oldest first', async () => {
    db.jobEvent.findMany.mockResolvedValue([{ seq: 1, type: 'job.created' }]);
    const res = await request(app)
      .get('/api/v1/job-events/BB-261112-0007')
      .set('Authorization', signedInAs('sub_admin'));
    expect(res.status).toBe(200);
    expect(db.jobEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { jobNumber: 'BB-261112-0007' }, orderBy: [{ seq: 'asc' }] }),
    );
  });

  it('rejects a reference that is neither a booking id nor a Job ID', async () => {
    const res = await request(app)
      .get('/api/v1/job-events/anything')
      .set('Authorization', signedInAs('admin'));
    expect(res.status).toBe(400);
  });

  it('is not readable by customers or riders', async () => {
    for (const role of ['user', 'rider']) {
      const res = await request(app)
        .get(`/api/v1/job-events/${BOOKING}`)
        .set('Authorization', signedInAs(role));
      expect(res.status).toBe(401);
    }
  });

  it('echoes a valid X-Correlation-Id and replaces an invalid one', async () => {
    db.jobEvent.findMany.mockResolvedValue([{ seq: 1 }]);
    const ok = await request(app)
      .get(`/api/v1/job-events/${BOOKING}`)
      .set('X-Correlation-Id', 'client-req-0001')
      .set('Authorization', signedInAs('admin'));
    expect(ok.headers['x-correlation-id']).toBe('client-req-0001');
    const bad = await request(app)
      .get(`/api/v1/job-events/${BOOKING}`)
      .set('X-Correlation-Id', 'has spaces <script>')
      .set('Authorization', signedInAs('admin'));
    expect(bad.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});
