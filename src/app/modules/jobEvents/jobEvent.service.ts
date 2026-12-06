import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { unsetOr } from '../../utils/unset';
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
 * First numbered event of a booking whose `eventSeq` was never written. A
 * booking is created without the field, and an increment of a missing (or
 * null) number stays null, so the counter is started here: one above the
 * highest seq already stored (1 for a new booking; older bookings may hold an
 * event from before the counter worked). The write is conditional on the
 * counter still being empty, and it runs in the caller's transaction, so two
 * concurrent first events cannot both take the same seq; the unique index on
 * (bookingId, seq) is the last guard.
 */
const startEventSeq = async (tx: Tx, bookingId: string): Promise<number> => {
  const last = await tx.jobEvent.findFirst({
    where: { bookingId },
    orderBy: { seq: 'desc' },
    select: { seq: true },
  });
  const next = (last?.seq ?? 0) + 1;
  const { count } = await tx.booking.updateMany({
    where: { id: bookingId, ...unsetOr('eventSeq', { eventSeq: { lt: 1 } }) },
    data: { eventSeq: next },
  });
  if (count === 1) return next;
  // Another writer started the counter in between: take the next number.
  const again = await tx.booking.update({
    where: { id: bookingId },
    data: { eventSeq: { increment: 1 } },
    select: { eventSeq: true },
  });
  if (again.eventSeq == null) {
    throw new AppError(httpStatus.CONFLICT, 'Could not number the job event; try again');
  }
  return again.eventSeq;
};

/**
 * Appends one job_event. Must run inside the transaction that makes the
 * change, so the change and its event commit together. The per-booking
 * sequence is incremented on the booking in the same transaction; two
 * concurrent transitions of one booking therefore conflict and one retries or
 * fails instead of writing the same seq.
 */
const eventRow = (input: JobEventInput, seq: number, jobNumber: string | null | undefined) => {
  const ctx = getRequestContext();
  return {
    bookingId: input.bookingId,
    jobNumber: jobNumber ?? null,
    seq,
    type: input.type,
    fromStatus: input.fromStatus ?? null,
    toStatus: input.toStatus ?? null,
    actorType: input.actor.type,
    actorId: input.actor.id ?? null,
    source: input.source ?? ctx?.source ?? 'system',
    correlationId: input.correlationId ?? ctx?.correlationId ?? newCorrelationId(),
    reason: input.reason ?? null,
    ...(input.data ? { data: input.data as object } : {}),
  };
};

export const recordJobEvent = async (tx: Tx, input: JobEventInput) => {
  const booking = await tx.booking.update({
    where: { id: input.bookingId },
    data: { eventSeq: { increment: 1 } },
    select: { eventSeq: true, jobNumber: true },
  });
  const seq = booking.eventSeq ?? (await startEventSeq(tx, input.bookingId));
  return tx.jobEvent.create({ data: eventRow(input, seq, booking.jobNumber) });
};

/** The booking fields a numbered event needs, as read back after the caller's own write. */
export type NumberedBooking = { id: string; eventSeq?: number | null; jobNumber?: string | null };

/**
 * E2E-54/E2E-60: events for a caller whose own guarded booking write, in this
 * transaction, already raised `eventSeq` by the number of events of that
 * booking (`eventSeq: { increment: n }` in the same update that changes the
 * job). `bookings` are the rows as read back after that write. One
 * `createMany` for every event instead of two writes per event. The booking
 * document is still written in the transaction, so two concurrent transitions
 * of one booking conflict as before. A booking whose counter was never started
 * (the increment left it empty) takes the single-event path.
 */
export const recordNumberedJobEvents = async (
  tx: Tx,
  bookings: NumberedBooking[],
  events: JobEventInput[],
) => {
  const byId = new Map(bookings.map(b => [b.id, b]));
  const perBooking = new Map<string, JobEventInput[]>();
  for (const e of events) {
    perBooking.set(e.bookingId, [...(perBooking.get(e.bookingId) ?? []), e]);
  }
  const rows: ReturnType<typeof eventRow>[] = [];
  for (const [bookingId, list] of perBooking) {
    const booking = byId.get(bookingId);
    if (!booking) throw new Error(`No booking row for the job events of ${bookingId}`);
    if (typeof booking.eventSeq !== 'number') {
      for (const e of list) await recordJobEvent(tx, e);
      continue;
    }
    const first = booking.eventSeq - list.length + 1;
    list.forEach((e, i) => rows.push(eventRow(e, first + i, booking.jobNumber)));
  }
  if (rows.length === 1) await tx.jobEvent.create({ data: rows[0] });
  else if (rows.length > 1) await tx.jobEvent.createMany({ data: rows });
};

// E2E-49: a conflicting writer is often still open when the loser retries, so
// an immediate retry meets the same conflict. Each retry waits a little
// longer (with jitter) first: about 1 s in total before the 409.
const MAX_TX_ATTEMPTS = 5;
export const TX_MAX_WAIT_MS = 10_000;
export const TX_TIMEOUT_MS = 20_000;
/** For a transaction over several jobs (disposal trip steps). */
export const LONG_TX_TIMEOUT_MS = 45_000;
const TX_RETRY_BASE_MS = 60;

/** Pure: the wait before attempt `attempt + 1` (60, 120, 240, 480 ms, plus up to 50%). */
export const txRetryDelayMs = (attempt: number, random = Math.random()) => {
  const base = TX_RETRY_BASE_MS * 2 ** (attempt - 1);
  return Math.round(base + base * 0.5 * random);
};

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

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
  options: { maxWait?: number; timeout?: number } = {},
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      // E2E-60: explicit limits (the client default is 10 s); a long step
      // passes its own. A step that still runs out ends as P2028, which the
      // error handler answers with a clear message.
      return await prisma.$transaction(fn, {
        maxWait: options.maxWait ?? TX_MAX_WAIT_MS,
        timeout: options.timeout ?? TX_TIMEOUT_MS,
      });
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'P2034' && attempt < MAX_TX_ATTEMPTS) {
        await wait(txRetryDelayMs(attempt));
        continue;
      }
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
    // E2E-54: the event number is raised by the same write that changes the
    // job (one read back instead of a second update).
    const { count } = await tx.booking.updateMany({
      where,
      data: { ...(data as Record<string, unknown>), eventSeq: { increment: 1 } } as typeof data,
    });
    if (count === 1) {
      const row = await tx.booking.findUnique({
        where: { id: event.bookingId },
        select: { id: true, eventSeq: true, jobNumber: true },
      });
      if (row) await recordNumberedJobEvents(tx, [row], [event]);
      else await recordJobEvent(tx, event);
    }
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
