// BO-3 (CD-132): retention figures. Pure functions, no database access.
//
// A "paid job" is one payment allocation (id = booking id, status `allocated`).
// A job is counted once whatever the number of payment attempts or callbacks;
// a refunded job (allocation `reversed`) is not a paid job. Rates with a zero
// denominator are null (shown as N/A), never 0.

export const DAY_MS = 86_400_000;

export type AllocationRow = {
  bookingId: string;
  customerId: string;
  riderId: string | null;
  status: string;
  allocatedAt: Date;
  grossPesewas: number;
  netPesewas: number;
  commissionPesewas: number;
};

export type PaidJob = {
  bookingId: string;
  customerId: string;
  riderId: string | null;
  paidAt: Date;
  grossPesewas: number;
  /** Price before tax. */
  servicePesewas: number;
  commissionPesewas: number;
  zoneId?: string | null;
};

export type Rate = {
  /** Ratio 0..1 rounded to 4 places; null = no denominator (N/A). */
  value: number | null;
  numerator: number;
  denominator: number;
  /** Denominator below the minimum sample: the rate is shown with a warning. */
  smallSample: boolean;
};

export const rate = (numerator: number, denominator: number, minSample = 0): Rate => ({
  value: denominator > 0 ? Math.round((numerator / denominator) * 10_000) / 10_000 : null,
  numerator,
  denominator,
  smallSample: denominator > 0 && denominator < minSample,
});

/** One paid job per booking: `allocated` rows only, the earliest row of a booking wins. */
export const uniquePaidJobs = (rows: AllocationRow[]): PaidJob[] => {
  const byBooking = new Map<string, PaidJob>();
  for (const r of rows) {
    if (r.status !== 'allocated') continue;
    const seen = byBooking.get(r.bookingId);
    if (seen && seen.paidAt.getTime() <= r.allocatedAt.getTime()) continue;
    byBooking.set(r.bookingId, {
      bookingId: r.bookingId,
      customerId: r.customerId,
      riderId: r.riderId,
      paidAt: r.allocatedAt,
      grossPesewas: r.grossPesewas,
      servicePesewas: r.netPesewas,
      commissionPesewas: r.commissionPesewas,
    });
  }
  return [...byBooking.values()].sort((a, b) => a.paidAt.getTime() - b.paidAt.getTime());
};

const within = (d: Date, from: Date, to: Date) => d.getTime() >= from.getTime() && d.getTime() <= to.getTime();

const groupTimes = (jobs: PaidJob[], keyOf: (j: PaidJob) => string | null) => {
  const m = new Map<string, number[]>();
  for (const j of jobs) {
    const key = keyOf(j);
    if (!key) continue;
    const list = m.get(key);
    if (list) list.push(j.paidAt.getTime());
    else m.set(key, [j.paidAt.getTime()]);
  }
  for (const list of m.values()) list.sort((a, b) => a - b);
  return m;
};

const byCustomer = (jobs: PaidJob[]) => groupTimes(jobs, j => j.customerId);
const byRider = (jobs: PaidJob[]) => groupTimes(jobs, j => j.riderId);

/**
 * Customers with a paid job in the period who have 2 or more lifetime paid
 * jobs (up to the period end) / customers with a paid job in the period.
 */
export const repeatCustomerRate = (jobs: PaidJob[], from: Date, to: Date, minSample = 0): Rate => {
  let inPeriod = 0;
  let repeat = 0;
  for (const times of byCustomer(jobs).values()) {
    if (!times.some(t => t >= from.getTime() && t <= to.getTime())) continue;
    inPeriod += 1;
    if (times.filter(t => t <= to.getTime()).length >= 2) repeat += 1;
  }
  return rate(repeat, inPeriod, minSample);
};

/**
 * 30-day retention of the first-paid-pickup cohort: customers whose first paid
 * job is in the period and who had another paid job within `windowDays` after
 * it. Only mature customers count (the whole window after the first job has
 * passed); the others are reported as `excludedImmature`.
 */
export const matureRetention = (
  jobs: PaidJob[],
  from: Date,
  to: Date,
  now: Date,
  windowDays = 30,
  minSample = 0,
): Rate & { excludedImmature: number; windowDays: number } => {
  let size = 0;
  let retained = 0;
  let immature = 0;
  for (const times of byCustomer(jobs).values()) {
    const first = times[0];
    if (first < from.getTime() || first > to.getTime()) continue;
    const end = first + windowDays * DAY_MS;
    if (end > now.getTime()) {
      immature += 1;
      continue;
    }
    size += 1;
    if (times.some(t => t > first && t <= end)) retained += 1;
  }
  return { ...rate(retained, size, minSample), excludedImmature: immature, windowDays };
};

export type ActivityBands = {
  /** Paid job in the trailing 30 days. */
  active: number;
  /** Last paid job 31-60 days ago. */
  atRisk: number;
  /** Last paid job 61-90 days ago. */
  inactive: number;
  /** Last paid job more than 90 days ago. */
  dormant: number;
};

export const daysSince = (t: number, now: Date) => Math.floor((now.getTime() - t) / DAY_MS);

export const bandOf = (days: number): keyof ActivityBands =>
  days <= 30 ? 'active' : days <= 60 ? 'atRisk' : days <= 90 ? 'inactive' : 'dormant';

export const activityBands = (jobs: PaidJob[], now: Date): ActivityBands => {
  const out: ActivityBands = { active: 0, atRisk: 0, inactive: 0, dormant: 0 };
  for (const times of byCustomer(jobs).values()) {
    const past = times.filter(t => t <= now.getTime());
    if (!past.length) continue;
    out[bandOf(daysSince(past[past.length - 1], now))] += 1;
  }
  return out;
};

/**
 * Churn proxy (not confirmed churn): customers with a paid job in the prior
 * window [now - 2w, now - w) who have no paid job in the trailing window
 * [now - w, now] / customers in the prior window. The cohort is fixed.
 */
export const churnProxy = (
  jobs: PaidJob[],
  now: Date,
  windowDays = 60,
  minSample = 0,
): Rate & { windowDays: number; cohortFrom: string; cohortTo: string } => {
  const cut = now.getTime() - windowDays * DAY_MS;
  const start = cut - windowDays * DAY_MS;
  let cohort = 0;
  let lost = 0;
  for (const times of byCustomer(jobs).values()) {
    if (!times.some(t => t >= start && t < cut)) continue;
    cohort += 1;
    if (!times.some(t => t >= cut && t <= now.getTime())) lost += 1;
  }
  return {
    ...rate(lost, cohort, minSample),
    windowDays,
    cohortFrom: new Date(start).toISOString(),
    cohortTo: new Date(cut).toISOString(),
  };
};

/**
 * Rider week-4 retention: riders whose activation (first completed paid job,
 * provisional) is in the period and who completed a job in days 22-28 after
 * it / riders in the cohort with the full 4 weeks observed.
 */
export const riderWeek4Retention = (
  jobs: PaidJob[],
  from: Date,
  to: Date,
  now: Date,
  minSample = 0,
): Rate & { excludedImmature: number } => {
  let size = 0;
  let retained = 0;
  let immature = 0;
  for (const times of byRider(jobs).values()) {
    const first = times[0];
    if (first < from.getTime() || first > to.getTime()) continue;
    const weekStart = first + 21 * DAY_MS;
    const weekEnd = first + 28 * DAY_MS;
    if (weekEnd > now.getTime()) {
      immature += 1;
      continue;
    }
    size += 1;
    if (times.some(t => t >= weekStart && t < weekEnd)) retained += 1;
  }
  return { ...rate(retained, size, minSample), excludedImmature: immature };
};

/** Riders with a completed paid job in the trailing 30 days. */
export const activeRiders = (jobs: PaidJob[], now: Date) => {
  let n = 0;
  for (const times of byRider(jobs).values()) {
    if (times.some(t => t <= now.getTime() && daysSince(t, now) <= 30)) n += 1;
  }
  return n;
};

/** Median days from a customer's first to second paid job; null when nobody has two. */
export const medianDaysToSecondJob = (jobs: PaidJob[]): { days: number | null; sample: number } => {
  const gaps: number[] = [];
  for (const times of byCustomer(jobs).values()) {
    if (times.length >= 2) gaps.push((times[1] - times[0]) / DAY_MS);
  }
  if (!gaps.length) return { days: null, sample: 0 };
  gaps.sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  const median = gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
  return { days: Math.round(median * 10) / 10, sample: gaps.length };
};

export const valueOf = (jobs: PaidJob[], from: Date, to: Date) => {
  let paidJobs = 0;
  let service = 0;
  let fees = 0;
  for (const j of jobs) {
    if (!within(j.paidAt, from, to)) continue;
    paidJobs += 1;
    service += j.servicePesewas;
    fees += j.commissionPesewas;
  }
  return { paidJobs, paidServiceValuePesewas: service, earnedPlatformFeesPesewas: fees };
};

// ---- cohort heatmap ---------------------------------------------------------

export type CohortPeriod = 'week' | 'month';

const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** Start (UTC) of the week (Monday) or month a date falls in. */
export const periodStart = (d: Date, period: CohortPeriod): Date => {
  if (period === 'month') return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const day = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
};

export const addPeriods = (start: Date, n: number, period: CohortPeriod): Date =>
  period === 'month'
    ? new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + n, 1))
    : new Date(start.getTime() + n * 7 * DAY_MS);

export type CohortRow = {
  cohort: string;
  size: number;
  smallSample: boolean;
  /** offsets[k-1] = share of the cohort with a paid job in period k after the first; null = not fully observed yet or empty cohort. */
  offsets: (number | null)[];
  /** Customers behind each offset (same positions). */
  counts: (number | null)[];
};

/**
 * First-paid-pickup cohorts by week or month. Offset k is filled only when the
 * whole period k has passed (immature cells are null).
 */
export const cohortHeatmap = (
  jobs: PaidJob[],
  now: Date,
  opts: { period: CohortPeriod; cohorts: number; offsets: number; minSample?: number },
): CohortRow[] => {
  const { period, cohorts, offsets } = opts;
  const current = periodStart(now, period);
  const starts: Date[] = [];
  for (let i = cohorts; i >= 1; i -= 1) starts.push(addPeriods(current, -i, period));
  const rows = new Map(
    starts.map(s => [ymd(s), { start: s, customers: [] as number[][] }]),
  );
  for (const times of byCustomer(jobs).values()) {
    const key = ymd(periodStart(new Date(times[0]), period));
    rows.get(key)?.customers.push(times);
  }
  return [...rows.entries()].map(([key, row]) => {
    const size = row.customers.length;
    const cells: (number | null)[] = [];
    const counts: (number | null)[] = [];
    for (let k = 1; k <= offsets; k += 1) {
      const from = addPeriods(row.start, k, period).getTime();
      const to = addPeriods(row.start, k + 1, period).getTime();
      if (to > now.getTime() || size === 0) {
        cells.push(null);
        counts.push(null);
        continue;
      }
      const n = row.customers.filter(times => times.some(t => t >= from && t < to)).length;
      counts.push(n);
      cells.push(Math.round((n / size) * 10_000) / 10_000);
    }
    return {
      cohort: period === 'month' ? key.slice(0, 7) : key,
      size,
      smallSample: size > 0 && size < (opts.minSample ?? 0),
      offsets: cells,
      counts,
    };
  });
};
