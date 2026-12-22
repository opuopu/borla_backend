// AP-16a (BB-04): pure maths of the Rider and zone command screen.
// Every rule here is provisional (jobs-and-dispatch.md, "Rider and zone command").

const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;

/**
 * Seconds from the request to the rider's accept; null when not accepted. A
 * scheduled pickup counts from the start of its rider search, not from booking.
 */
export const responseSeconds = (job: {
  createdAt: Date;
  acceptedAt?: Date | null;
  isScheduled?: boolean | null;
  riderSearchStartedAt?: Date | null;
}): number | null => {
  if (!job.acceptedAt) return null;
  const from = (job.isScheduled && job.riderSearchStartedAt) || job.createdAt;
  const s = Math.round((job.acceptedAt.getTime() - from.getTime()) / 1000);
  return s >= 0 ? s : null;
};

export const average = (values: number[]): number | null =>
  values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;

/**
 * The past one-hour windows behind the forecast: for each of the next `hours`
 * full hours, the same weekday and hour in each of the last `weeks` weeks.
 * (Ghana is UTC, so UTC hours are local hours.)
 */
export const forecastWindows = (now: Date, hours: number, weeks: number) => {
  const firstHour = (Math.floor(now.getTime() / HOUR_MS) + 1) * HOUR_MS;
  const windows: { slot: number; from: Date; to: Date }[] = [];
  for (let slot = 0; slot < hours; slot++) {
    for (let week = 1; week <= weeks; week++) {
      const from = firstHour + slot * HOUR_MS - week * WEEK_MS;
      windows.push({ slot, from: new Date(from), to: new Date(from + HOUR_MS) });
    }
  }
  return windows;
};

/** Average demand per forecast hour, its total and its busiest hour. */
export const predictDemand = (
  requestedAt: Date[],
  windows: ReturnType<typeof forecastWindows>,
  hours: number,
  weeks: number,
) => {
  const counts = new Array<number>(hours).fill(0);
  for (const at of requestedAt) {
    const hit = windows.find(w => at >= w.from && at < w.to);
    if (hit) counts[hit.slot] += 1;
  }
  const hourly = counts.map(c => c / weeks);
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    total: round(hourly.reduce((a, b) => a + b, 0)),
    peakHourly: round(Math.max(0, ...hourly)),
  };
};

export const riderShortage = (openRequests: number, availableRiders: number) =>
  Math.max(0, openRequests - availableRiders);

export const recruitmentTarget = (
  peakHourly: number,
  jobsPerRiderPerHour: number,
  activeRiders: number,
) => Math.max(0, Math.ceil(peakHourly / jobsPerRiderPerHour) - activeRiders);

/** An ObjectId for `date`, so a time filter can use the `_id` index. */
export const objectIdAt = (date: Date) =>
  Math.floor(date.getTime() / 1000).toString(16).padStart(8, '0') + '0'.repeat(16);
