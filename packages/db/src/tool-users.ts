import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { TOOL_METERS, VN_OFFSET_MS, type QuotaPeriod, type QuotaUsage, type ToolMeter } from '@seedingsys/contracts';
import type { Q, Tx } from './index';

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

/** scrypt$N$r$p$saltB64$hashB64 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password.normalize('NFC'), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024 });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scrypt(password.normalize('NFC'), Buffer.from(salt, 'base64'), expected.length,
    { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** A hash to compare against when the username does not exist, so both paths take the same time. */
let dummyHash: Promise<string> | undefined;
export const unknownUserHash = () => (dummyHash ??= hashPassword(randomBytes(12).toString('hex')));

export const SESSION_PREFIX = 'tu_';
export const SESSION_TTL_MS = 12 * 3600_000;
export const newSessionToken = () => SESSION_PREFIX + randomBytes(32).toString('base64url');
export const sessionTokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

/** Start of the quota period containing `now` (calendar of Asia/Ho_Chi_Minh). */
export function quotaPeriodStart(period: QuotaPeriod, now: Date): Date | null {
  if (period === 'TOTAL') return null;
  const local = new Date(+now + VN_OFFSET_MS);
  const start = period === 'DAY'
    ? Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate())
    : Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1);
  return new Date(start - VN_OFFSET_MS);
}

const PERIOD_WORDS: Record<QuotaPeriod, string> = { DAY: 'hôm nay', MONTH: 'tháng này', TOTAL: 'tổng cộng' };

export class QuotaExceededError extends Error {
  constructor(readonly meter: ToolMeter, readonly limit: number, readonly used: number, period: QuotaPeriod) {
    const m = TOOL_METERS[meter];
    super(limit === 0
      ? `Tài khoản của bạn chưa được cấp lượt cho “${m.label}”. Liên hệ quản trị viên để được cấp thêm.`
      : `Bạn đã dùng ${used}/${limit} ${m.unit} cho “${m.label}” (${PERIOD_WORDS[period]}). `
        + `${used >= limit ? 'Đã hết lượt' : `Chỉ còn ${limit - used} ${m.unit}`}. Liên hệ quản trị viên để tăng hạn mức.`);
  }
}

async function used(q: Q, userId: string, meter: ToolMeter, period: QuotaPeriod, now: Date) {
  const since = quotaPeriodStart(period, now);
  return q.toolUsage.count({ where: { userId, meter, ...(since && { at: { gte: since } }) } });
}

/**
 * Take `refs.length` units of `meter` for a user, one usage row per ref. Locks the user row so two
 * requests cannot both pass the check. Throws QuotaExceededError when the limit would be exceeded.
 */
export async function consumeToolQuota(t: Tx, userId: string, meter: ToolMeter, refs: (string | null)[], now: Date): Promise<void> {
  if (!refs.length) return;
  await t.$queryRaw`SELECT id FROM tool_users WHERE id = ${userId}::uuid FOR UPDATE`;
  const quota = await t.toolQuota.findUnique({ where: { userId_meter: { userId, meter } } });
  if (quota) {
    const period = quota.period as QuotaPeriod;
    const count = await used(t, userId, meter, period, now);
    if (count + refs.length > quota.limit) throw new QuotaExceededError(meter, quota.limit, count, period);
  }
  await t.toolUsage.createMany({ data: refs.map(ref => ({ userId, meter, ref, at: now })) });
}

/**
 * Count found items against a quota after the fact (e.g. hot posts: the number is only known once the scan ends).
 * Locks the user row, keeps at most what is left of the limit and records one usage row per kept item.
 * Returns how many of `refs` were kept and the limit when some were dropped.
 */
export async function takeToolQuotaUpTo(t: Tx, userId: string, meter: ToolMeter, refs: string[], now: Date) {
  await t.$queryRaw`SELECT id FROM tool_users WHERE id = ${userId}::uuid FOR UPDATE`;
  const quota = await t.toolQuota.findUnique({ where: { userId_meter: { userId, meter } } });
  const left = quota ? Math.max(0, quota.limit - await used(t, userId, meter, quota.period as QuotaPeriod, now)) : refs.length;
  const kept = refs.slice(0, left);
  if (kept.length) await t.toolUsage.createMany({ data: kept.map(ref => ({ userId, meter, ref, at: now })) });
  return { kept: kept.length, limit: quota?.limit ?? null, period: (quota?.period ?? null) as QuotaPeriod | null };
}

/** How much of a meter's limit is left for a user now; null when the user has no limit for it. */
export async function toolQuotaLeft(q: Q, userId: string, meter: ToolMeter, now: Date): Promise<number | null> {
  const quota = await q.toolQuota.findUnique({ where: { userId_meter: { userId, meter } } });
  return quota ? Math.max(0, quota.limit - await used(q, userId, meter, quota.period as QuotaPeriod, now)) : null;
}

/** Give units back (e.g. a scheduled post cancelled before it ran). */
export async function refundToolQuota(q: Q, refs: string[]): Promise<number> {
  if (!refs.length) return 0;
  return (await q.toolUsage.deleteMany({ where: { ref: { in: refs } } })).count;
}

/** Limit and current use of every meter for one user. */
export async function toolUsageSummary(q: Q, userId: string, now: Date): Promise<QuotaUsage[]> {
  const quotas = await q.toolQuota.findMany({ where: { userId } });
  return Promise.all((Object.keys(TOOL_METERS) as ToolMeter[]).map(async meter => {
    const quota = quotas.find(row => row.meter === meter);
    const period = (quota?.period ?? 'MONTH') as QuotaPeriod;
    const { label, unit } = TOOL_METERS[meter];
    return { meter, label, unit, period: quota ? period : null, limit: quota?.limit ?? null,
      used: await used(q, userId, meter, period, now) };
  }));
}
