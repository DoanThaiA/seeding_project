/**
 * Facebook shows post times as relative text in the viewer's locale ("Vừa xong", "5 phút",
 * "Hôm qua lúc 21:04", "20 tháng 11 lúc 09:15"). We parse the common vi-VN and English forms into an
 * approximate instant plus a tolerance (how coarse the text is). Anything unrecognised → null,
 * and callers must then treat the post as "cannot be dated" — never as a match.
 */
export interface ApproxTime {
  at: Date;
  tolMs: number;
}

const VN_OFFSET_MS = 7 * 3600_000;
const MIN = 60_000;
const HOUR = 3600_000;
const DAY = 24 * HOUR;

const EN_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Rewrite "Yesterday at 9:04 PM" / "November 18, 2026 at 9:15 AM" / "18 November at 09:15" in the Vietnamese order read below. */
function fromEnglish(t: string): string {
  const s = t
    .replace(/^(?:mon|tues|wednes|thurs|fri|satur|sun)day,\s*/, '')
    .replace(/(\d{1,2}):(\d{2})\s*([ap])\.?m\.?(?!\p{L})/u, (_, h, min, half) => `${(Number(h) % 12) + (half === 'p' ? 12 : 0)}:${min}`)
    .replace(/^yesterday at /, 'hôm qua lúc ').replace(/^today at /, 'hôm nay lúc ');
  const m = s.match(/^(?:([a-z]{3,9})\.? (\d{1,2})|(\d{1,2}) ([a-z]{3,9})\.?)(?:,? (\d{4}))?(?:,? at (\d{1,2}:\d{2})| (\d{1,2}:\d{2}))?$/);
  const month = m ? EN_MONTHS.findIndex(name => new RegExp(`^${name}(?:[a-z]*)$`).test(m[1] ?? m[4])) + 1 : 0;
  if (!m || !month) return s;
  const time = m[6] ?? m[7];
  return `${m[2] ?? m[3]} tháng ${month}${m[5] ? `, ${m[5]}` : ''}${time ? ` lúc ${time}` : ''}`;
}

/** Build an instant from a wall-clock time in Vietnam (UTC+7, no DST). */
function vnWallClock(y: number, month: number, d: number, hh: number, mm: number): Date {
  return new Date(Date.UTC(y, month - 1, d, hh, mm) - VN_OFFSET_MS);
}

export function parseViTime(text: string, now: Date): ApproxTime | null {
  const t = fromEnglish(text.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ')
    .replace(/^(?:chủ nhật|thứ [\p{L}\d]+),\s*/u, ''));
  if (!t) return null;
  if (t === 'vừa xong' || t === 'bây giờ' || t === 'just now') return { at: now, tolMs: MIN };

  // `\b` is ASCII-only in JS and misses the boundary after "giờ": use a Unicode-aware lookahead.
  const unit = (u: string) => new RegExp(`^(\\d+)\\s*(?:${u})(?![\\p{L}\\p{N}])`, 'u');
  let m = t.match(unit('giây|seconds?|s'));
  if (m) return { at: new Date(now.getTime() - Number(m[1]) * 1000), tolMs: MIN };
  m = t.match(unit('phút|minutes?|mins?|p|m'));
  if (m) return { at: new Date(now.getTime() - Number(m[1]) * MIN), tolMs: MIN };
  m = t.match(unit('giờ|hours?|h'));
  if (m) return { at: new Date(now.getTime() - Number(m[1]) * HOUR), tolMs: HOUR };
  m = t.match(unit('ngày|days?|d'));
  if (m) return { at: new Date(now.getTime() - Number(m[1]) * DAY), tolMs: DAY };
  m = t.match(unit('tuần|weeks?|w'));
  if (m) return { at: new Date(now.getTime() - Number(m[1]) * 7 * DAY), tolMs: 7 * DAY };

  const vnNow = new Date(now.getTime() + VN_OFFSET_MS);
  const y = vnNow.getUTCFullYear();
  m = t.match(/^hôm qua lúc (\d{1,2}):(\d{2})/);
  if (m) {
    const yesterday = new Date(vnNow.getTime() - DAY);
    return { at: vnWallClock(yesterday.getUTCFullYear(), yesterday.getUTCMonth() + 1, yesterday.getUTCDate(), Number(m[1]), Number(m[2])), tolMs: 2 * MIN };
  }
  m = t.match(/^hôm nay lúc (\d{1,2}):(\d{2})/);
  if (m) return { at: vnWallClock(y, vnNow.getUTCMonth() + 1, vnNow.getUTCDate(), Number(m[1]), Number(m[2])), tolMs: 2 * MIN };
  m = t.match(/^(\d{1,2}) tháng (\d{1,2})(?:,? (\d{4}))? lúc (\d{1,2}):(\d{2})/);
  if (m) {
    let at = vnWallClock(m[3] ? Number(m[3]) : y, Number(m[2]), Number(m[1]), Number(m[4]), Number(m[5]));
    if (!m[3] && at.getTime() > now.getTime() + DAY) at = vnWallClock(y - 1, Number(m[2]), Number(m[1]), Number(m[4]), Number(m[5]));
    return { at, tolMs: 2 * MIN };
  }
  m = t.match(/^(\d{1,2}) tháng (\d{1,2})(?:,? (\d{4}))?$/);
  if (m) {
    let at = vnWallClock(m[3] ? Number(m[3]) : y, Number(m[2]), Number(m[1]), 12, 0);
    if (!m[3] && at.getTime() > now.getTime() + DAY) at = vnWallClock(y - 1, Number(m[2]), Number(m[1]), 12, 0);
    return { at, tolMs: DAY / 2 + MIN };
  }
  m = t.match(unit('tháng|thg|months?|mo'));
  if (m) return { at: new Date(now.getTime() - Number(m[1]) * 30 * DAY), tolMs: 30 * DAY };
  m = t.match(unit('năm|years?|yr|y'));
  if (m) return { at: new Date(now.getTime() - Number(m[1]) * 365 * DAY), tolMs: 365 * DAY };
  return null;
}
