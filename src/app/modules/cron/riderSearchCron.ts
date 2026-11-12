import cron, { ScheduledTask } from 'node-cron';
import { bookingServices } from '../bookings/booking.service';
import { describeError } from '../../utils/safeLog';
import { runWithContext } from '../../utils/requestContext';

let task: ScheduledTask | null = null;
let running: Promise<void> | null = null;

export const startRiderSearchJob = () => {
  if (task) return;

  // Poll each minute so persisted 15-minute deadlines are handled promptly.
  // The database lock in processDueRiderSearches makes this safe when the app
  // is deployed with more than one process.
  task = cron.schedule('* * * * *', async () => {
    if (running) return; // previous run still busy
    running = (async () => {
      try {
        // P1-FND-2: one correlation id per run for the job_events it writes.
        await runWithContext('cron', () =>
          bookingServices.processDueRiderSearches(),
        );
      } catch (error) {
        console.error('Rider search scheduler failed:', describeError(error));
      }
    })();
    try {
      await running;
    } finally {
      running = null;
    }
  });
};

/** P0-RT-6: stop scheduling and wait for a run in progress (graceful shutdown). */
export const stopRiderSearchJob = async () => {
  if (task) {
    await task.stop();
    task = null;
  }
  if (running) await running;
};
