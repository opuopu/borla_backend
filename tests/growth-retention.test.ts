import {
  AllocationRow,
  DAY_MS,
  activityBands,
  churnProxy,
  cohortHeatmap,
  matureRetention,
  rate,
  repeatCustomerRate,
  riderWeek4Retention,
  uniquePaidJobs,
  valueOf,
} from '@app/modules/growth/retention.calc';
import { canMoveStage } from '@app/modules/growth/bd.constants';
import { pipelineOf, weightedPesewas } from '@app/modules/growth/bd.service';

jest.mock('@app/shared/prisma', () => ({ __esModule: true, default: {} }));

const NOW = new Date('2026-12-01T12:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY_MS);

let seq = 0;
const alloc = (customerId: string, ago: number, over: Partial<AllocationRow> = {}): AllocationRow => ({
  bookingId: `b${(seq += 1)}`,
  customerId,
  riderId: 'r1',
  status: 'allocated',
  allocatedAt: daysAgo(ago),
  grossPesewas: 4000,
  netPesewas: 4000,
  commissionPesewas: 1000,
  ...over,
});

describe('paid jobs count once', () => {
  it('counts a booking once however many rows it has, and drops reversed (refunded) jobs', () => {
    const first = alloc('c1', 10, { bookingId: 'same' });
    const rows = [
      first,
      { ...first }, // duplicate webhook
      { ...first, allocatedAt: daysAgo(9) }, // retry
      alloc('c1', 5, { status: 'reversed' }), // refunded
      alloc('c2', 3, { bookingId: 'other' }),
    ];
    const jobs = uniquePaidJobs(rows);
    expect(jobs.map(j => j.bookingId).sort()).toEqual(['other', 'same']);
    expect(jobs.find(j => j.bookingId === 'same')?.paidAt).toEqual(daysAgo(10));
    const value = valueOf(jobs, daysAgo(30), NOW);
    expect(value).toEqual({ paidJobs: 2, paidServiceValuePesewas: 8000, earnedPlatformFeesPesewas: 2000 });
    // The refunded job does not make c1 a repeat customer.
    expect(repeatCustomerRate(jobs, daysAgo(30), NOW)).toMatchObject({ numerator: 0, denominator: 2, value: 0 });
  });
});

describe('rates', () => {
  it('gives null (N/A) for a zero denominator and flags small samples', () => {
    expect(rate(0, 0, 20)).toEqual({ value: null, numerator: 0, denominator: 0, smallSample: false });
    expect(rate(1, 4, 20)).toEqual({ value: 0.25, numerator: 1, denominator: 4, smallSample: true });
    expect(rate(10, 40, 20).smallSample).toBe(false);
    expect(repeatCustomerRate([], daysAgo(30), NOW).value).toBeNull();
    expect(churnProxy([], NOW).value).toBeNull();
    expect(matureRetention([], daysAgo(30), NOW, NOW).value).toBeNull();
    expect(riderWeek4Retention([], daysAgo(30), NOW, NOW).value).toBeNull();
  });

  it('repeat rate uses lifetime paid jobs of customers active in the period', () => {
    const jobs = uniquePaidJobs([
      alloc('c1', 200), // lifetime second job is old
      alloc('c1', 5),
      alloc('c2', 4),
      alloc('c3', 100), // not in the period
      alloc('c3', 90),
    ]);
    expect(repeatCustomerRate(jobs, daysAgo(30), NOW)).toMatchObject({ numerator: 1, denominator: 2, value: 0.5 });
  });
});

describe('30-day cohort retention', () => {
  it('excludes customers whose 30 days have not passed yet', () => {
    const jobs = uniquePaidJobs([
      alloc('mature-kept', 80),
      alloc('mature-kept', 60), // within 30 days of the first
      alloc('mature-lost', 70),
      alloc('mature-lost', 20), // 50 days later: not retained
      alloc('immature', 10),
      alloc('immature', 5), // would count, but the window is still open
    ]);
    const r = matureRetention(jobs, daysAgo(90), NOW, NOW);
    expect(r).toMatchObject({ numerator: 1, denominator: 2, value: 0.5, excludedImmature: 1, windowDays: 30 });
  });

  it('with only immature customers the rate is N/A, not 0', () => {
    const jobs = uniquePaidJobs([alloc('new1', 3), alloc('new2', 12)]);
    const r = matureRetention(jobs, daysAgo(30), NOW, NOW);
    expect(r.value).toBeNull();
    expect(r.excludedImmature).toBe(2);
  });

  it('heatmap leaves cells null until the whole period has passed', () => {
    // NOW is Tuesday 2026-12-01; the current week starts Monday 2026-11-30.
    const jobs = uniquePaidJobs([
      alloc('a', 15), // Mon 16 Nov cohort
      alloc('a', 8), // week +1 (23-29 Nov)
      alloc('b', 14),
    ]);
    const rows = cohortHeatmap(jobs, NOW, { period: 'week', cohorts: 3, offsets: 3, minSample: 5 });
    expect(rows.map(r => r.cohort)).toEqual(['2026-11-09', '2026-11-16', '2026-11-23']);
    const cohort = rows[1];
    expect(cohort.size).toBe(2);
    expect(cohort.smallSample).toBe(true);
    expect(cohort.offsets).toEqual([0.5, null, null]); // week +2 is the current, unfinished week
    expect(rows[0]).toMatchObject({ size: 0, offsets: [null, null, null] });
  });
});

describe('activity bands and churn proxy', () => {
  it('bands by days since the last paid job', () => {
    const jobs = uniquePaidJobs([
      alloc('active', 30),
      alloc('risk', 31),
      alloc('inactive', 61),
      alloc('inactive2', 90),
      alloc('dormant', 91),
      alloc('dormant', 400),
    ]);
    expect(activityBands(jobs, NOW)).toEqual({ active: 1, atRisk: 1, inactive: 2, dormant: 1 });
  });

  it('churn proxy uses the fixed prior 60-day cohort', () => {
    const jobs = uniquePaidJobs([
      alloc('stayed', 100),
      alloc('stayed', 10),
      alloc('gone', 90),
      alloc('older', 200), // before the cohort window: not counted
      alloc('new', 5), // not in the prior cohort
    ]);
    expect(churnProxy(jobs, NOW, 60)).toMatchObject({ numerator: 1, denominator: 2, value: 0.5, windowDays: 60 });
  });
});

describe('rider week-4 retention', () => {
  it('needs the full 4 weeks and a job in days 22-28', () => {
    const rider = (riderId: string, ago: number) => alloc(`c-${riderId}-${ago}`, ago, { riderId });
    const jobs = uniquePaidJobs([
      rider('kept', 60),
      rider('kept', 60 - 25),
      rider('lost', 60),
      rider('lost', 60 - 10), // week 2 only
      rider('young', 20),
      rider('young', 1),
    ]);
    expect(riderWeek4Retention(jobs, daysAgo(90), NOW, NOW)).toMatchObject({
      numerator: 1,
      denominator: 2,
      value: 0.5,
      excludedImmature: 1,
    });
  });
});

describe('business development pipeline', () => {
  const probabilities = { new: 10, qualified: 25, discovery: 40, proposal: 60, negotiation: 80 };
  const opp = (stage: string, value: number | null, nextAgo: number | null = null, stageAgo = 4) => ({
    stage,
    stageChangedAt: daysAgo(stageAgo),
    nextActionAt: nextAgo === null ? null : daysAgo(nextAgo),
    estimatedMonthlyValuePesewas: value,
  });

  it('weights open stages only, in whole pesewas, and keeps the forecast apart from wins', () => {
    expect(weightedPesewas(333, 25)).toBe(83); // 83.25
    expect(weightedPesewas(250, 25)).toBe(63); // 62.5 rounds up
    const p = pipelineOf(
      [
        opp('new', 400_000, 2),
        opp('proposal', 100_000, -3),
        opp('won', 900_000, 5),
        opp('active', 50_000),
        opp('lost', 70_000, 9),
      ],
      probabilities,
      NOW,
    );
    expect(p.pipelineCount).toBe(2);
    expect(p.pipelineValuePesewas).toBe(500_000);
    expect(p.weightedPipelinePesewas).toBe(40_000 + 60_000);
    expect(p.winRate).toMatchObject({ numerator: 2, denominator: 3 });
    expect(p.overdueFollowUps).toBe(1); // decided rows are never overdue
    expect(p.byStage.find(s => s.stage === 'new')?.averageDaysInStage).toBe(4);
  });

  it('win rate is N/A with nothing decided', () => {
    expect(pipelineOf([opp('new', 1000)], probabilities, NOW).winRate.value).toBeNull();
  });

  it('stage moves follow the pipeline order', () => {
    expect(canMoveStage('new', 'negotiation')).toBe(true);
    expect(canMoveStage('proposal', 'won')).toBe(true);
    expect(canMoveStage('new', 'active')).toBe(false);
    expect(canMoveStage('won', 'active')).toBe(false);
    expect(canMoveStage('won', 'onboarding')).toBe(true);
    expect(canMoveStage('onboarding', 'active')).toBe(true);
    expect(canMoveStage('active', 'new')).toBe(false);
    expect(canMoveStage('lost', 'new')).toBe(true);
  });
});
