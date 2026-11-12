import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import config from '../../config';

// P1-DSP-2: second-level offer timeouts (jobs-and-dispatch section 4:
// "BullMQ delayed jobs; the minute cron remains a safety sweep").
// With REDIS_URL: a BullMQ queue shared by all pods; each delayed job is
// processed once by any pod's worker. Without Redis (local development,
// tests): an in-process timer. Either way the handler is idempotent (the
// offer only expires if it is still pending), and the minute cron expires
// any offer whose timer was lost (pod restart).

const QUEUE = 'dispatch-offers';

type THandler = (offerId: string) => Promise<void>;

let handler: THandler = async () => undefined;
let queue: Queue | null = null;
let worker: Worker | null = null;
const connections: IORedis[] = [];

export const registerOfferTimeoutHandler = (fn: THandler) => {
  handler = fn;
};

const connect = (url: string) => {
  // BullMQ requires maxRetriesPerRequest: null for blocking worker commands.
  const c = new IORedis(url, { maxRetriesPerRequest: null });
  let last = 0;
  c.on('error', (error: Error) => {
    if (Date.now() - last > 30_000) {
      console.error('Offer queue Redis error:', error?.name || 'Error');
      last = Date.now();
    }
  });
  connections.push(c);
  return c;
};

/** Starts the queue and this pod's worker (no-op without REDIS_URL). */
export const startOfferTimers = () => {
  const url = config.redis_url;
  if (!url || queue) return;
  queue = new Queue(QUEUE, { connection: connect(url) });
  worker = new Worker(
    QUEUE,
    async job => handler(String(job.data.offerId)),
    { connection: connect(url), concurrency: 5 },
  );
  worker.on('failed', (_job, error) =>
    console.error('Offer timeout job failed:', error?.name || 'Error'),
  );
};

export const stopOfferTimers = async () => {
  await worker?.close().catch(() => undefined);
  await queue?.close().catch(() => undefined);
  await Promise.all(connections.map(c => c.quit().catch(() => undefined)));
  connections.length = 0;
  worker = null;
  queue = null;
};

/** Runs the timeout handler for this offer after `delayMs`. */
export const scheduleOfferTimeout = async (offerId: string, delayMs: number) => {
  const delay = Math.max(0, Math.round(delayMs));
  if (queue) {
    await queue.add(
      'expire',
      { offerId },
      {
        delay,
        jobId: `offer-${offerId}`,
        removeOnComplete: true,
        removeOnFail: 100,
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
      },
    );
    return;
  }
  const timer = setTimeout(() => {
    handler(offerId).catch(error =>
      console.error('Offer timeout failed:', (error as Error)?.name),
    );
  }, delay);
  timer.unref?.();
};
