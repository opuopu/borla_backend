import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import {
  EventSource,
  getRequestContext,
  newCorrelationId,
} from '../../utils/requestContext';
import {
  JOB_NUMBER_PREFIX,
  JobEventActorType,
  JobEventType,
} from './jobEvent.constants';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

export type JobEventInput = {
  bookingId: string;
  type: JobEventType;
  fromStatus?: string | null;
  toStatus?: string | null;
  actor: { type: JobEventActorType; id?: string | null };
  reason?: string | null;
  data?: Record<string, unknown>;
  source?: EventSource;
  correlationId?: string;
};

/**
 * Appends one job_event. Must run inside the transaction that makes the
 * change, so the change and its event commit together. The per-booking
 * sequence is incremented on the booking in the same transaction; two
 * concurrent transitions of one booking therefore conflict and one retries or
 * fails instead of writing the same seq.
 */
export const recordJobEvent = async (tx: Tx, input: JobEventInput) => {
  const ctx = getRequestContext();
  const booking = await tx.booking.update({
    where: { id: input.bookingId },
    data: { eventSeq: { increment: 1 } },
    select: { eventSeq: true, jobNumber: true },
  });
  return tx.jobEvent.create({
    data: {
      bookingId: input.bookingId,
      jobNumber: booking.jobNumber ?? null,
      seq: booking.eventSeq ?? 1,
      type: input.type,
      fromStatus: input.fromStatus ?? null,
      toStatus: input.toStatus ?? null,
      actorType: input.actor.type,
      actorId: input.actor.id ?? null,
      source: input.source ?? ctx?.source ?? 'system',
      correlationId:
        input.correlationId ?? ctx?.correlationId ?? newCorrelationId(),
      reason: input.reason ?? null,
      ...(input.data ? { data: input.data as object } : {}),
    },
  });
};

const MAX_TX_ATTEMPTS = 3;

/**
 * prisma.$transaction with a retry on write conflicts (P2034). Every booking
 * transition also bumps booking.eventSeq, so two writers on one booking
 * conflict; the loser re-runs its whole callback, which re-checks its
 * conditions inside the new transaction (a lost race then ends as 409/no-op,
 * never as a double write). The callback must not depend on state read
 * inside an earlier attempt.
 */
export const transactionWithRetry = async <T>(
  fn: (tx: Tx) => Promise<T>,
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(fn);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'P2034' && attempt < MAX_TX_ATTEMPTS) continue;
      if (code === 'P2034') {
        throw new AppError(
          httpStatus.CONFLICT,
          'The booking was changed at the same time; please try again',
        );
      }
      throw error;
    }
  }
};

/** Maps "the guarded update matched nothing" (P2025) to 409. */
export const staleToConflict = (error: unknown): never => {
  if ((error as { code?: string })?.code === 'P2025') {
    throw new AppError(
      httpStatus.CONFLICT,
      'The booking changed; refresh and try again',
    );
  }
  throw error;
};

/**
 * Conditional booking update plus its event, in one transaction. Returns the
 * number of bookings changed (0 = the condition no longer held; no event).
 */
export const updateBookingWithEvent = async (
  where: Parameters<Tx['booking']['updateMany']>[0]['where'],
  data: Parameters<Tx['booking']['updateMany']>[0]['data'],
  event: JobEventInput,
) =>
  transactionWithRetry(async tx => {
    const { count } = await tx.booking.updateMany({ where, data });
    if (count === 1) await recordJobEvent(tx, event);
    return count;
  });

// ---- Job ID ---------------------------------------------------------------

/** UTC date as YYMMDD. Ghana time is UTC all year (no DST). */
export const jobDay = (now: Date = new Date()) =>
  now.toISOString().slice(2, 10).replace(/-/g, '');

export const formatJobNumber = (day: string, seq: number) =>
  `${JOB_NUMBER_PREFIX}-${day}-${String(seq).padStart(4, '0')}`;

export const JOB_NUMBER_PATTERN = /^BB-\d{6}-\d{4,}$/;

/**
 * Next Job ID for today. The day counter is incremented atomically
 * (findAndModify with upsert), so two requests never get the same number. A
 * booking create that fails after this leaves a gap; numbers are unique, not
 * gapless.
 */
export const nextJobNumber = async (now: Date = new Date()) => {
  const day = jobDay(now);
  const result = (await prisma.$runCommandRaw({
    findAndModify: 'job_counters',
    query: { _id: day },
    update: { $inc: { seq: 1 } },
    upsert: true,
    new: true,
  })) as { value?: { seq?: number } };
  const seq = Number(result?.value?.seq);
  if (!Number.isInteger(seq) || seq < 1) {
    throw new AppError(
      httpStatus.INTERNAL_SERVER_ERROR,
      'Could not allocate a job number',
    );
  }
  return formatJobNumber(day, seq);
};

// ---- read API -------------------------------------------------------------

const OBJECT_ID = /^[a-f\d]{24}$/i;

/** Events of one job, oldest first. `ref` is a booking id or a Job ID. */
const getJobEvents = async (ref: string) => {
  let bookingId: string | null = null;
  let jobNumber: string | null = null;
  if (JOB_NUMBER_PATTERN.test(ref)) {
    jobNumber = ref;
  } else if (OBJECT_ID.test(ref)) {
    bookingId = ref;
  } else {
    throw new AppError(httpStatus.BAD_REQUEST, 'Use a booking id or a Job ID');
  }
  const events = await prisma.jobEvent.findMany({
    where: bookingId ? { bookingId } : { jobNumber },
    orderBy: [{ seq: 'asc' }],
    take: 500,
  });
  if (events.length === 0) {
    throw new AppError(httpStatus.NOT_FOUND, 'No events for this job');
  }
  return events;
};

export const jobEventServices = { getJobEvents };
