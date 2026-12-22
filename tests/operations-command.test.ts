import {
  average,
  forecastWindows,
  objectIdAt,
  predictDemand,
  recruitmentTarget,
  responseSeconds,
  riderShortage,
} from '../src/app/modules/operations/operations.command.calc';

const at = (iso: string) => new Date(iso);

describe('AP-16a command maths', () => {
  it('predicts the same weekday and hour over the past weeks', () => {
    const now = at('2026-12-22T10:20:00Z');
    const windows = forecastWindows(now, 3, 4);
    expect(windows).toHaveLength(12);
    expect(windows[0].from).toEqual(at('2026-12-15T11:00:00Z'));
    const demand = predictDemand(
      [
        at('2026-12-15T11:10:00Z'),
        at('2026-12-08T11:50:00Z'),
        at('2026-12-01T11:00:00Z'),
        at('2026-11-24T11:59:00Z'),
        at('2026-12-15T12:30:00Z'),
        at('2026-12-15T15:00:00Z'), // outside the forecast hours
        at('2026-11-17T11:30:00Z'), // older than 4 weeks
      ],
      windows,
      3,
      4,
    );
    expect(demand).toEqual({ total: 1.25, peakHourly: 1 });
  });

  it('computes shortage and recruitment target, never below zero', () => {
    expect(riderShortage(5, 2)).toBe(3);
    expect(riderShortage(1, 4)).toBe(0);
    expect(recruitmentTarget(7, 2, 1)).toBe(3);
    expect(recruitmentTarget(1, 2, 5)).toBe(0);
    expect(recruitmentTarget(0, 2, 0)).toBe(0);
  });

  it('measures the response from the request, or from the search for a scheduled job', () => {
    const createdAt = at('2026-12-20T08:00:00Z');
    const acceptedAt = at('2026-12-20T10:01:00Z');
    expect(responseSeconds({ createdAt, acceptedAt })).toBe(7260);
    expect(
      responseSeconds({
        createdAt,
        acceptedAt,
        isScheduled: true,
        riderSearchStartedAt: at('2026-12-20T10:00:00Z'),
      }),
    ).toBe(60);
    expect(responseSeconds({ createdAt })).toBeNull();
    expect(average([])).toBeNull();
    expect(average([60, 61])).toBe(61);
  });

  it('builds an ObjectId bound for a date', () => {
    expect(objectIdAt(at('2026-01-01T00:00:00Z'))).toBe('6955b9000000000000000000');
  });
});
