import { z } from 'zod';

/** Times are entered and shown in Vietnam time (UTC+7, no daylight saving). */
export const VN_OFFSET_MS = 7 * 3600_000;
/** pg-boss keeps unstarted jobs for 14 days, so posts are scheduled at most this far ahead. */
export const GROUP_POST_MAX_SCHEDULE_DAYS = 13;
export const GROUP_POST_MAX_SLOTS = 24;

const localDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Chọn ngày giờ hợp lệ.');
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Giờ có dạng HH:MM.');
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Chọn ngày hợp lệ.');

const ScheduleModes = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('now') }),
  /** Random times between `from` and `to`, each post minGap–maxGap minutes after the previous one. */
  z.object({ mode: z.literal('random'), from: localDateTime, to: localDateTime,
    minGapMinutes: z.number().int().min(1).max(24 * 60), maxGapMinutes: z.number().int().min(1).max(24 * 60) }),
  /** Fixed times of day starting on `date`: one post per slot, in order, continuing on the next days. */
  z.object({ mode: z.literal('slots'), date: localDate, times: z.array(clock).min(1, 'Thêm ít nhất một khung giờ.').max(GROUP_POST_MAX_SLOTS) }),
]);
export const GroupPostSchedule = ScheduleModes.refine(s => s.mode !== 'random' || s.maxGapMinutes >= s.minGapMinutes,
  { message: 'Giãn cách tối đa phải lớn hơn hoặc bằng tối thiểu.', path: ['maxGapMinutes'] });
export type GroupPostSchedule = z.infer<typeof GroupPostSchedule>;

/** "2026-12-16T08:30" in Vietnam time → Date. */
export function vnLocalToDate(value: string): Date {
  const [date, time = '00:00'] = value.split('T');
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm) - VN_OFFSET_MS);
}

/** Date → "2026-12-16T08:30" in Vietnam time. */
export function dateToVnLocal(at: Date): string {
  return new Date(+at + VN_OFFSET_MS).toISOString().slice(0, 16);
}

export class GroupPostScheduleError extends Error {}

/**
 * When each of `count` posts should start. Returns null for "post now".
 * Throws GroupPostScheduleError (Vietnamese message) when the plan cannot fit.
 */
export function planGroupPostTimes(schedule: GroupPostSchedule, count: number, now: Date, random: () => number = Math.random): Date[] | null {
  if (schedule.mode === 'now') return null;
  const horizon = +now + GROUP_POST_MAX_SCHEDULE_DAYS * 86_400_000;
  let times: number[];
  if (schedule.mode === 'random') {
    const minGap = schedule.minGapMinutes * 60_000;
    const maxGap = schedule.maxGapMinutes * 60_000;
    const start = Math.max(+vnLocalToDate(schedule.from), +now);
    const end = +vnLocalToDate(schedule.to);
    if (end <= start) throw new GroupPostScheduleError('Giờ kết thúc phải sau giờ bắt đầu và sau thời điểm hiện tại.');
    if (start + (count - 1) * minGap > end) {
      throw new GroupPostScheduleError(`Khoảng thời gian không đủ cho ${count} bài với giãn cách tối thiểu ${schedule.minGapMinutes} phút.`);
    }
    // Whole minutes after `low`, never past `high`.
    const pick = (low: number, high: number) => low + Math.floor(random() * (Math.floor(Math.max(high - low, 0) / 60_000) + 1)) * 60_000;
    times = [];
    let at = start;
    for (let i = 0; i < count; i++) {
      // Leave room for the posts still to come at the minimum gap.
      const latest = end - (count - 1 - i) * minGap;
      at = i === 0 ? pick(start, Math.min(start + maxGap, latest)) : pick(at + minGap, Math.min(at + maxGap, latest));
      times.push(at);
    }
  } else {
    const slots = [...new Set(schedule.times)].sort();
    times = [];
    for (let day = 0; times.length < count && day <= GROUP_POST_MAX_SCHEDULE_DAYS + 1; day++) {
      const base = +vnLocalToDate(schedule.date) + day * 86_400_000;
      for (const slot of slots) {
        const [hh, mm] = slot.split(':').map(Number);
        const at = base + (hh * 60 + mm) * 60_000;
        if (at >= +now && times.length < count) times.push(at);
      }
    }
    if (!times.length) throw new GroupPostScheduleError('Các khung giờ đã qua. Chọn ngày hoặc giờ khác.');
  }
  if (times.length < count || times[times.length - 1] > horizon) {
    throw new GroupPostScheduleError(`Chỉ hẹn giờ được trong vòng ${GROUP_POST_MAX_SCHEDULE_DAYS} ngày tới. Thêm khung giờ hoặc bớt group.`);
  }
  return times.map(at => new Date(at));
}
