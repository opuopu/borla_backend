// E2E-54: work the caller does not need in its answer (stored notifications,
// push, socket fan-out) runs right after the current step instead of holding
// the HTTP response. A failure is logged, never thrown. Never put a ledger
// write, a claim or a status change in here: those stay in their transaction.
import { describeError } from './safeLog';

const pending = new Set<Promise<void>>();

export const runAfterResponse = (label: string, work: () => Promise<unknown> | unknown) => {
  const task: Promise<void> = new Promise<void>(resolve => setImmediate(resolve))
    .then(() => work())
    .then(
      () => undefined,
      error => console.error(`${label} failed:`, describeError(error)),
    )
    .finally(() => pending.delete(task));
  pending.add(task);
};

/** Waits for the deferred work started so far (tests and shutdown). */
export const flushAfterResponse = async () => {
  while (pending.size) await Promise.all([...pending]);
};

/** One timing line per call: `[timing] accept total=812ms read=40ms tx=600ms`. */
export const stepTimer = (label: string) => {
  const started = Date.now();
  let last = started;
  const steps: string[] = [];
  return {
    mark(step: string) {
      const now = Date.now();
      steps.push(`${step}=${now - last}ms`);
      last = now;
    },
    done() {
      console.log(`[timing] ${label} total=${Date.now() - started}ms ${steps.join(' ')}`);
    },
  };
};
