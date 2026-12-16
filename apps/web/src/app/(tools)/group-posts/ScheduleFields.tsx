'use client';

import { dateToVnLocal, GROUP_POST_MAX_SCHEDULE_DAYS, GroupPostScheduleError, planGroupPostTimes, type GroupPostSchedule } from '@seedingsys/contracts';
import { fmtTime } from '@/lib/format';

export type ScheduleMode = GroupPostSchedule['mode'];
export interface ScheduleDraft {
  mode: ScheduleMode;
  from: string;
  to: string;
  minGap: string;
  maxGap: string;
  date: string;
  times: string;
}

export function defaultScheduleDraft(now = new Date()): ScheduleDraft {
  const start = dateToVnLocal(new Date(+now + 10 * 60_000));
  return { mode: 'now', from: start, to: dateToVnLocal(new Date(+now + 4 * 3600_000)), minGap: '15', maxGap: '45',
    date: start.slice(0, 10), times: '08:00, 11:30, 15:00, 20:00' };
}

/** Draft → API value, or a Vietnamese error. */
export function readSchedule(draft: ScheduleDraft): { schedule: GroupPostSchedule } | { error: string } {
  if (draft.mode === 'now') return { schedule: { mode: 'now' } };
  if (draft.mode === 'random') {
    const minGapMinutes = Number(draft.minGap);
    const maxGapMinutes = Number(draft.maxGap);
    if (!draft.from || !draft.to) return { error: 'Chọn giờ bắt đầu và giờ kết thúc.' };
    if (!Number.isInteger(minGapMinutes) || !Number.isInteger(maxGapMinutes) || minGapMinutes < 1 || maxGapMinutes < minGapMinutes) {
      return { error: 'Giãn cách là số phút nguyên, tối đa lớn hơn hoặc bằng tối thiểu.' };
    }
    return { schedule: { mode: 'random', from: draft.from, to: draft.to, minGapMinutes, maxGapMinutes } };
  }
  const times = draft.times.split(/[\s,;]+/).filter(Boolean).map(time => time.length === 4 ? `0${time}` : time);
  if (!times.length || times.some(time => !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) return { error: 'Nhập các khung giờ dạng HH:MM, cách nhau bằng dấu phẩy.' };
  if (!draft.date) return { error: 'Chọn ngày bắt đầu.' };
  return { schedule: { mode: 'slots', date: draft.date, times } };
}

export function ScheduleFields({ draft, setDraft, count, disabled }: {
  draft: ScheduleDraft; setDraft: (draft: ScheduleDraft) => void; count: number; disabled: boolean;
}) {
  const set = (patch: Partial<ScheduleDraft>) => setDraft({ ...draft, ...patch });
  const read = readSchedule(draft);
  let preview: Date[] | null = null;
  let problem = 'error' in read ? read.error : null;
  if ('schedule' in read && count > 0) {
    try {
      // Random times are drawn again on the server; this shows one possible plan.
      preview = planGroupPostTimes(read.schedule, count, new Date());
    } catch (error) {
      problem = error instanceof GroupPostScheduleError ? error.message : 'Lịch đăng chưa hợp lệ.';
    }
  }

  return <fieldset className="field" disabled={disabled}>
    <legend>Thời gian đăng</legend>
    <div className="choice-row" role="radiogroup" aria-label="Cách hẹn giờ">
      {([['now', 'Đăng ngay'], ['random', 'Ngẫu nhiên trong khoảng'], ['slots', 'Theo khung giờ cố định']] as const).map(([mode, label]) =>
        <label key={mode}><input type="radio" name="scheduleMode" value={mode} checked={draft.mode === mode} onChange={() => set({ mode })} /> {label}</label>)}
    </div>
    {draft.mode === 'random' && <div className="row">
      <label className="field">Từ<input type="datetime-local" value={draft.from} onChange={e => set({ from: e.target.value })} required /></label>
      <label className="field">Đến<input type="datetime-local" value={draft.to} onChange={e => set({ to: e.target.value })} required /></label>
      <label className="field">Giãn cách tối thiểu (phút)<input type="number" min={1} max={1440} value={draft.minGap} onChange={e => set({ minGap: e.target.value })} required /></label>
      <label className="field">Giãn cách tối đa (phút)<input type="number" min={1} max={1440} value={draft.maxGap} onChange={e => set({ maxGap: e.target.value })} required /></label>
    </div>}
    {draft.mode === 'slots' && <div className="row">
      <label className="field">Bắt đầu từ ngày<input type="date" value={draft.date} onChange={e => set({ date: e.target.value })} required /></label>
      <label className="field" style={{ flexGrow: 3 }}>Khung giờ trong ngày
        <input value={draft.times} onChange={e => set({ times: e.target.value })} placeholder="08:00, 12:30, 20:00" required /></label>
    </div>}
    {draft.mode !== 'now' && <>
      <small className="muted">Giờ Việt Nam. {draft.mode === 'random'
        ? 'Mỗi bài cách bài trước một khoảng ngẫu nhiên; giờ chính xác được chọn khi gửi.'
        : 'Mỗi group một khung giờ theo thứ tự; hết khung trong ngày thì sang ngày hôm sau.'} Hẹn tối đa {GROUP_POST_MAX_SCHEDULE_DAYS} ngày.</small>
      {problem && count > 0 && <p className="err" role="alert">{problem}</p>}
      {preview && <>
        <div className="muted" style={{ marginTop: 6 }}>{draft.mode === 'random' ? 'Ví dụ giờ đăng:' : 'Giờ đăng dự kiến:'}</div>
        <ol className="schedule-times">{preview.map((at, index) => <li key={index}>Bài {index + 1}: {fmtTime(at)}</li>)}</ol>
      </>}
    </>}
  </fieldset>;
}
