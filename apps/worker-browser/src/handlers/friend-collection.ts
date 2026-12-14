import { FRIEND_COLLECTION_READ_MS, FRIEND_COLLECTION_STALL_MS, FriendCollectionResult } from '@seedingsys/contracts';
import { activeKillSwitch, assertLeaseHeld, json, type Lease } from '@seedingsys/db';
import type { BrowserCtx } from '../ctx';

export async function handleFriendCollection(ctx: BrowserCtx, run: {
  id: string; profileUrl: string | null; limit: number; results: unknown; createdAt: Date;
  target: { id: string; code: string; externalId: string; profile: { profileDir: string } | null };
}, lease: Lease) {
  const result = FriendCollectionResult.parse(run.results);
  const { target } = run;
  const reader = ctx.registry.reader('fb-session');
  if (!reader.collectFriendProfiles || !target.profile || !run.profileUrl) throw new Error('Thiếu phiên B hoặc liên kết Facebook để gom bạn bè.');
  const where = { id: run.id, status: 'RUNNING' };
  const deadline = Date.now() + Math.min(FRIEND_COLLECTION_READ_MS, +run.createdAt + FRIEND_COLLECTION_STALL_MS - +ctx.clock.now());
  const check = async () => {
    const now = ctx.clock.now();
    const state = await ctx.db.targetAccount.findUnique({ where: { id: target.id }, select: { enabled: true, externalId: true, connector: true,
      profile: { select: { profileDir: true } } } });
    if (!state?.enabled || state.connector !== 'fb-web' || state.externalId !== target.externalId || state.profile?.profileDir !== target.profile?.profileDir ||
      await activeKillSwitch(ctx.db, { targetId: target.id, connector: 'fb-web' })) throw new Error('Phiên B đã thay đổi hoặc đang bị tạm dừng.');
    if (Date.now() >= deadline || !await assertLeaseHeld(ctx.db, lease, now)) throw new Error('Lượt gom đã hết thời gian hoặc mất phiên B.');
  };
  const progress = async (message: string) => {
    const saved = await ctx.db.targetBrowserRun.updateMany({ where, data: { results: json(result), message } });
    if (!saved.count) throw new Error('Lượt gom đã dừng.');
  };
  try {
    await check();
    await reader.collectFriendProfiles({ id: run.id, code: target.code, externalRef: run.profileUrl, readAccount: {
      code: target.code, externalId: target.externalId, profileDir: target.profile.profileDir,
    } }, { profileLimit: run.limit, deadline }, {
      check,
      list: async (count, status) => {
        result.discovered = count;
        result.listStatus = status;
        await progress(count ? `Đang đọc tab Giới thiệu của ${count} hồ sơ.` : 'Đã kiểm tra danh sách bạn bè.');
      },
      profile: async profile => {
        await check();
        result.profiles.push(profile);
        await progress(`Đã xử lý ${result.profiles.length}/${result.discovered} hồ sơ.`);
      },
    });
    const incomplete = result.listStatus === 'PARTIAL' || result.profiles.length < result.discovered ||
      result.profiles.some(({ details }) => !details?.sections?.length || details.sections.some(section => section.status === 'UNAVAILABLE'));
    const status = result.listStatus === 'UNAVAILABLE' ? 'SKIPPED' : incomplete ? 'PARTIAL' : 'DONE';
    const message = status === 'SKIPPED' ? 'Phiên B không thấy danh sách tất cả bạn bè của hồ sơ này.'
      : status === 'PARTIAL' ? 'Đã lưu kết quả đọc được. Một phần dữ liệu chưa xác minh được.'
      : `Đã lưu kết quả của ${result.profiles.length} hồ sơ.`;
    await ctx.db.targetBrowserRun.updateMany({ where, data: { status, message, results: json(result) } });
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0].slice(0, 350) : 'Lượt gom bị gián đoạn.';
    await ctx.db.targetBrowserRun.updateMany({ where, data: { status: result.profiles.length ? 'PARTIAL' : 'FAILED', message, results: json(result) } });
  }
}
