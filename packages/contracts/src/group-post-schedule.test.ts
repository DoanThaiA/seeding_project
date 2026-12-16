import { describe, expect, it } from 'vitest';
import { dateToVnLocal, GroupPostSchedule, GroupPostScheduleError, planGroupPostTimes, vnLocalToDate } from './group-post-schedule';

const now = new Date('2026-12-16T01:00:00Z'); // 08:00 in Vietnam
const local = (dates: Date[] | null) => dates?.map(dateToVnLocal);

describe('group post schedule', () => {
  it('reads and writes Vietnam local times', () => {
    expect(vnLocalToDate('2026-12-16T08:30').toISOString()).toBe('2026-12-16T01:30:00.000Z');
    expect(dateToVnLocal(new Date('2026-12-16T18:05:00Z'))).toBe('2026-12-17T01:05');
  });

  it('posts now when asked', () => {
    expect(planGroupPostTimes({ mode: 'now' }, 3, now)).toBeNull();
  });

  it('spreads random times inside the window with gaps between the limits', () => {
    for (const seed of [0, 0.5, 0.999]) {
      const times = planGroupPostTimes({ mode: 'random', from: '2026-12-16T09:00', to: '2026-12-16T12:00', minGapMinutes: 20, maxGapMinutes: 40 },
        5, now, () => seed)!;
      expect(times).toHaveLength(5);
      expect(+times[0]).toBeGreaterThanOrEqual(+vnLocalToDate('2026-12-16T09:00'));
      expect(+times[4]).toBeLessThanOrEqual(+vnLocalToDate('2026-12-16T12:00'));
      for (let i = 1; i < times.length; i++) {
        const gap = (+times[i] - +times[i - 1]) / 60_000;
        expect(gap).toBeGreaterThanOrEqual(20);
        expect(gap).toBeLessThanOrEqual(40);
      }
    }
  });

  it('squeezes random gaps to fit the window and refuses a window that is too short', () => {
    const times = planGroupPostTimes({ mode: 'random', from: '2026-12-16T09:00', to: '2026-12-16T10:00', minGapMinutes: 20, maxGapMinutes: 60 },
      4, now, () => 0.999)!;
    expect(local(times)).toEqual(['2026-12-16T09:00', '2026-12-16T09:20', '2026-12-16T09:40', '2026-12-16T10:00']);
    expect(() => planGroupPostTimes({ mode: 'random', from: '2026-12-16T09:00', to: '2026-12-16T10:00', minGapMinutes: 30, maxGapMinutes: 60 },
      4, now)).toThrow(GroupPostScheduleError);
  });

  it('starts a random window that already began at the current time', () => {
    const times = planGroupPostTimes({ mode: 'random', from: '2026-12-16T07:00', to: '2026-12-16T09:00', minGapMinutes: 5, maxGapMinutes: 5 },
      2, now, () => 0)!;
    expect(local(times)).toEqual(['2026-12-16T08:00', '2026-12-16T08:05']);
  });

  it('fills fixed slots in order, skips past ones and continues the next day', () => {
    const times = planGroupPostTimes({ mode: 'slots', date: '2026-12-16', times: ['20:00', '07:30', '12:00'] }, 4, now);
    expect(local(times)).toEqual(['2026-12-16T12:00', '2026-12-16T20:00', '2026-12-17T07:30', '2026-12-17T12:00']);
  });

  it('refuses plans past the scheduling horizon', () => {
    expect(() => planGroupPostTimes({ mode: 'slots', date: '2026-12-16', times: ['09:00'] }, 20, now)).toThrow(/13 ngày/);
    expect(() => planGroupPostTimes({ mode: 'random', from: '2027-01-10T09:00', to: '2027-01-10T12:00', minGapMinutes: 5, maxGapMinutes: 10 }, 1, now))
      .toThrow(/13 ngày/);
  });

  it('validates input', () => {
    expect(GroupPostSchedule.safeParse({ mode: 'random', from: '2026-12-16T09:00', to: '2026-12-16T10:00', minGapMinutes: 30, maxGapMinutes: 10 }).success).toBe(false);
    expect(GroupPostSchedule.safeParse({ mode: 'slots', date: '2026-12-16', times: ['25:00'] }).success).toBe(false);
    expect(GroupPostSchedule.safeParse({ mode: 'slots', date: '2026-12-16', times: [] }).success).toBe(false);
  });
});
