import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import config from '../../config';

// P1-DSP-3: late-rider timers (CD-38): warn at ETA + 5 min, reassign at
// ETA + 10 min. Same design as offerTimers.ts: a BullMQ queue when REDIS_URL
// is set, an in-process timer otherwise. The handler is idempotent and checks
// the booking's current ETA (a changed ETA makes an old timer a no-op); the
// minute cron sweep covers lost timers.

const QUEUE = 'dispatch-late-rider';

export type TLateKind = 'eta' | 'warn' | 'reassign';
type THandler = (
  kind: TLateKind,
  bookingId: string,
  etaAtIso: string,
) => Promise<void>;

let handler: THandler = async () => undefined;
let queue: Queue | null = null;
let worker: Worker | null = null;
const connections: IORedis[] = [];

export const registerLateRiderHandler = (fn: THandler) => {
  handler = fn;
};

const connect = (url: string) => {
  const c = new IORedis(url, { maxRetriesPerRequest: null });
  let last = 0;
  c.on('error', (error: Error) => {
    if (Date.now() - last > 30_000) {
      console.error('Late-rider queue Redis error:', error?.name || 'Error');
      last = Date.now();
    }
  });
  connections.push(c);
  return c;
};

export const startLateRiderTimers = () => {
  const url = config.redis_url;
  if (!url || queue) return;
  queue = new Queue(QUEUE, { connection: connect(url) });
  worker = new Worker(
    QUEUE,
    async job =>
      handler(
        job.data.kind as TLateKind,
        String(job.data.bookingId),
        String(job.data.etaAt),
      ),
    { connection: connect(url), concurrency: 5 },
  );
  worker.on('failed', (_job, error) =>
    console.error('Late-rider job failed:', error?.name || 'Error'),
  );
};

export const stopLateRiderTimers = async () => {
  await worker?.close().catch(() => undefined);
  await queue?.close().catch(() => undefined);
  await Promise.all(connections.map(c => c.quit().catch(() => undefined)));
  connections.length = 0;
  worker = null;
  queue = null;
};

/** Runs the handler for `kind` after `delayMs`; keyed by the ETA it was set for. */
export const scheduleLateRiderTimer = async (
  kind: TLateKind,
  bookingId: string,
  etaAt: Date,
  delayMs: number,
) => {
  const delay = Math.max(0, Math.round(delayMs));
  const etaAtIso = etaAt.toISOString();
  if (queue) {
    await queue.add(
      kind,
      { kind, bookingId, etaAt: etaAtIso },
      {
        delay,
        // One timer per (job, kind, ETA); a new ETA gets new timers.
        jobId: `late-${kind}-${bookingId}-${etaAt.getTime()}`,
        removeOnComplete: true,
        removeOnFail: 100,
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
      },
    );
    return;
  }
  const timer = setTimeout(() => {
    handler(kind, bookingId, etaAtIso).catch(error =>
      console.error('Late-rider timer failed:', (error as Error)?.name),
    );
  }, delay);
  timer.unref?.();
};
