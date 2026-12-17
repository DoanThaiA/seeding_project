import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '@seedingsys/config';
import { GROUP_POST_KIND, groupPostOutcome, Q } from '@seedingsys/contracts';
import { quotaPeriodStart } from '@seedingsys/db';
import { AuthGuard, type Principal } from '../../apps/api/src/auth';
import { AuthController } from '../../apps/api/src/auth.controller';
import { CommentScriptsController } from '../../apps/api/src/comment-scripts.controller';
import { GroupPostsController } from '../../apps/api/src/group-posts.controller';
import { ToolUsersController } from '../../apps/api/src/tool-users.controller';
import { handleGroupPost } from '../../apps/worker-browser/src/handlers/group-post';
import { createHarness, type Harness } from '../helpers/harness';

type Ctx = ConstructorParameters<typeof AuthGuard>;
// Same lookup as Nest's Reflector.getAllAndOverride: handler metadata wins over controller metadata.
const reflector = { getAllAndOverride: (key: unknown, targets: object[]) => {
  const meta = Reflect as unknown as { getMetadata(key: unknown, target: object): unknown };
  for (const target of targets) { const value = meta.getMetadata(key, target); if (value !== undefined) return value; }
  return undefined;
} } as unknown as Ctx[0];
const UNAUTHORIZED = { status: 401 };
const FORBIDDEN = { status: 403 };
const TOO_MANY = { status: 429 };
const config = { API_TOKENS: JSON.stringify({ 'admin-code': 'admin', 'posts-code': 'group-posts' }) } as AppConfig;
const staff: Principal = { role: 'admin', actor: 'api:admin#1' };
const groupUrl = (name: string) => `https://www.facebook.com/groups/${name}/`;
let request = 0;
const requestId = () => (++request).toString(16).padStart(32, '0');

function context(token: string | null, handler: (...args: never[]) => unknown, controller: object) {
  const req: { path: string; headers: Record<string, string>; principal?: Principal } = {
    path: '/api/x', headers: token ? { authorization: `Bearer ${token}` } : {} };
  return { req, ctx: { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => handler, getClass: () => controller } as unknown as Parameters<AuthGuard['canActivate']>[0] };
}

describe('tool users: sign-in, tool permissions, quotas, scoped data and scheduled group posts', () => {
  let harness: Harness;
  let users: ToolUsersController;
  let auth: AuthController;
  let guard: AuthGuard;
  let posts: GroupPostsController;

  beforeEach(async () => {
    harness = await createHarness({ codes: [1, 2, 3], start: '2026-12-16T01:00:00Z' }); // 08:00 in Vietnam
    users = new ToolUsersController(harness.db, harness.clock);
    auth = new AuthController(harness.db, harness.clock);
    guard = new AuthGuard(reflector, config, harness.db, harness.clock);
    posts = new GroupPostsController(harness.db, harness.clock);
    for (const code of ['B1', 'B2', 'B3']) {
      await harness.db.targetAccount.update({ where: { id: harness.ids.targets[code] }, data: { connector: 'fb-web' } });
    }
  });
  afterEach(async () => harness?.close());

  async function signIn(username: string, password = 'mat-khau-1') {
    const { token } = await auth.login({ username, password });
    const { req, ctx } = context(token, GroupPostsController.prototype.list, GroupPostsController);
    await guard.canActivate(ctx);
    return { token, principal: req.principal! };
  }

  async function check(token: string | null, handler: (...args: never[]) => unknown, controller: object) {
    const { req, ctx } = context(token, handler, controller);
    await guard.canActivate(ctx);
    return req.principal!;
  }

  it('signs in with a username and password, locks out guessing and ends sessions', async () => {
    const { id } = await users.create({ username: ' Lan.Nguyen ', password: 'mat-khau-1', displayName: 'Lan', role: 'USER', tools: ['group-posts'] }, staff);
    await expect(users.create({ username: 'lan.nguyen', password: 'mat-khau-2', displayName: 'Lan 2', role: 'USER', tools: [] }, staff))
      .rejects.toThrow('Tên đăng nhập đã tồn tại.');
    const stored = await harness.db.toolUser.findUniqueOrThrow({ where: { id } });
    expect(stored.passwordHash).toMatch(/^scrypt\$/);
    expect(stored.passwordHash).not.toContain('mat-khau-1');

    const { token, principal } = await signIn('LAN.NGUYEN');
    expect(principal).toMatchObject({ role: 'operator', userId: id, username: 'lan.nguyen', tools: ['group-posts'] });

    await expect(auth.login({ username: 'lan.nguyen', password: 'sai-mat-khau' })).rejects.toMatchObject(UNAUTHORIZED);
    await expect(auth.login({ username: 'khong-co', password: 'sai-mat-khau' })).rejects.toThrow('Tên đăng nhập hoặc mật khẩu không đúng.');
    for (let i = 0; i < 4; i++) await auth.login({ username: 'lan.nguyen', password: 'sai' }).catch(() => undefined);
    await expect(auth.login({ username: 'lan.nguyen', password: 'mat-khau-1' })).rejects.toThrow(/quá nhiều lần/);
    harness.advance(11 * 60_000);
    const second = await signIn('lan.nguyen');

    await auth.logout(principal);
    await expect(check(token, GroupPostsController.prototype.list, GroupPostsController)).rejects.toMatchObject(UNAUTHORIZED);
    await check(second.token, GroupPostsController.prototype.list, GroupPostsController);

    // Locking the user or resetting the password signs them out.
    await users.update(id, { disabled: true }, staff);
    await expect(check(second.token, GroupPostsController.prototype.list, GroupPostsController)).rejects.toMatchObject(UNAUTHORIZED);
    await expect(auth.login({ username: 'lan.nguyen', password: 'mat-khau-1' })).rejects.toThrow(/khoá/);
    await users.update(id, { disabled: false, password: 'mat-khau-moi' }, staff);
    await expect(auth.login({ username: 'lan.nguyen', password: 'mat-khau-1' })).rejects.toMatchObject(UNAUTHORIZED);
    const third = await signIn('lan.nguyen', 'mat-khau-moi');

    // Sessions expire after 12 hours.
    harness.advance(12 * 3600_000 + 1);
    await expect(check(third.token, GroupPostsController.prototype.list, GroupPostsController)).rejects.toMatchObject(UNAUTHORIZED);
    await expect(check(null, GroupPostsController.prototype.list, GroupPostsController)).rejects.toMatchObject(UNAUTHORIZED);

    // Deleting removes the account; an admin cannot delete or lock themself.
    const admin = await users.create({ username: 'quan-tri', password: 'mat-khau-1', displayName: 'Quản trị', role: 'ADMIN', tools: [] }, staff);
    const adminPrincipal = (await signIn('quan-tri')).principal;
    expect(adminPrincipal).toMatchObject({ role: 'admin' });
    expect(adminPrincipal.tools).toBeUndefined();
    await expect(users.remove(admin.id, adminPrincipal)).rejects.toThrow(/Không thể tự xoá/);
    await expect(users.update(admin.id, { disabled: true }, adminPrincipal)).rejects.toThrow(/Không thể tự khoá/);
    await users.remove(id, adminPrincipal);
    expect(await harness.db.toolUser.count({ where: { id } })).toBe(0);
  });

  it('keeps legacy access codes working and lets users open only the tools they were given', async () => {
    expect(await check('admin-code', ToolUsersController.prototype.list, ToolUsersController)).toMatchObject({ role: 'admin' });
    await expect(check('posts-code', ToolUsersController.prototype.list, ToolUsersController)).rejects.toMatchObject(FORBIDDEN);
    expect(await check('posts-code', GroupPostsController.prototype.list, GroupPostsController)).toMatchObject({ tools: ['group-posts'] });
    await expect(check('wrong-code', GroupPostsController.prototype.list, GroupPostsController)).rejects.toMatchObject(UNAUTHORIZED);

    await users.create({ username: 'chi-dang-bai', password: 'mat-khau-1', displayName: 'Chỉ đăng bài', role: 'USER', tools: ['group-posts'] }, staff);
    const { token } = await signIn('chi-dang-bai');
    await check(token, GroupPostsController.prototype.start, GroupPostsController);
    await expect(check(token, CommentScriptsController.prototype.list, CommentScriptsController)).rejects.toThrow('chưa được cấp quyền');
    await expect(check(token, ToolUsersController.prototype.list, ToolUsersController)).rejects.toMatchObject(FORBIDDEN);
  });

  it('shows each user only their own B accounts and posts, and charges and refunds quota on the server', async () => {
    const lan = await users.create({ username: 'lan', password: 'mat-khau-1', displayName: 'Lan', role: 'USER', tools: ['group-posts'],
      quotas: [{ meter: 'group-posts', period: 'DAY', limit: 3 }] }, staff);
    const minh = await users.create({ username: 'minh', password: 'mat-khau-1', displayName: 'Minh', role: 'USER', tools: ['group-posts'] }, staff);
    const { B1, B2, B3 } = harness.ids.targets;
    await users.setOwner(B1, { userId: lan.id }, staff);
    await users.setOwner(B2, { userId: minh.id }, staff);
    const asLan = (await signIn('lan')).principal;
    const asMinh = (await signIn('minh')).principal;

    expect((await posts.list(asLan)).targets.map(t => t.code)).toEqual(['B1']);
    expect((await posts.list(asMinh)).targets.map(t => t.code)).toEqual(['B2']);
    expect((await posts.list(staff)).targets.map(t => t.code)).toEqual(['B1', 'B2', 'B3']);
    await expect(posts.start({ targetId: B2, requestId: requestId(), text: 'Xin chào', groupUrls: [groupUrl('a')] }, asLan))
      .rejects.toThrow(/Chọn một hồ sơ B/);
    await expect(posts.start({ targetId: B3, requestId: requestId(), text: 'Xin chào', groupUrls: [groupUrl('a')] }, asLan))
      .rejects.toThrow(/Chọn một hồ sơ B/);

    await posts.start({ targetId: B1, requestId: requestId(), text: 'Bài 1', groupUrls: [groupUrl('a'), groupUrl('b')] }, asLan);
    await posts.start({ targetId: B2, requestId: requestId(), text: 'Bài của Minh', groupUrls: [groupUrl('c')] }, asMinh);
    expect((await posts.list(asLan)).runs.map(run => run.groupUrl).sort()).toEqual([groupUrl('a'), groupUrl('b')]);
    expect((await posts.list(asMinh)).runs.map(run => run.groupUrl)).toEqual([groupUrl('c')]);
    expect((await posts.list(staff)).runs).toHaveLength(3);
    const minhRun = (await posts.list(asMinh)).runs[0];
    await expect(posts.cancel(minhRun.id, asLan)).rejects.toThrow('Không tìm thấy lượt đăng.');

    // 2 of 3 used: two more groups would go over the daily limit, and nothing is created.
    const over = posts.start({ targetId: B1, requestId: requestId(), text: 'Bài 2', groupUrls: [groupUrl('d'), groupUrl('e')] }, asLan);
    await expect(over).rejects.toMatchObject(TOO_MANY);
    await expect(over).rejects.toThrow('Bạn đã dùng 2/3 bài cho “Bài đăng vào group” (hôm nay). Chỉ còn 1 bài.');
    expect(await harness.db.targetBrowserRun.count({ where: { kind: GROUP_POST_KIND, userId: lan.id } })).toBe(2);

    // Cancelling a post that has not started gives its unit back.
    const [first] = (await posts.list(asLan)).runs;
    await posts.cancel(first.id, asLan);
    await expect(posts.cancel(first.id, asLan)).rejects.toThrow(/không huỷ được/);
    await posts.start({ targetId: B1, requestId: requestId(), text: 'Bài 2', groupUrls: [groupUrl('d'), groupUrl('e')] }, asLan);
    await expect(posts.start({ targetId: B1, requestId: requestId(), text: 'Bài 3', groupUrls: [groupUrl('f')] }, asLan))
      .rejects.toThrow('Đã hết lượt');

    const listed = await users.list();
    expect(listed.users.find(user => user.id === lan.id)?.usage.find(row => row.meter === 'group-posts'))
      .toMatchObject({ period: 'DAY', limit: 3, used: 3 });
    expect(listed.users.find(user => user.id === lan.id)?.targets.map(t => t.code)).toEqual(['B1']);
    expect(await auth.usage(asLan)).toEqual([expect.objectContaining({ meter: 'group-posts', used: 3, limit: 3 })]);

    // A new Vietnam day (00:00 UTC+7 = 17:00Z) resets the daily limit; staff are never metered.
    harness.setTime('2026-12-16T17:00:00Z');
    await posts.start({ targetId: B1, requestId: requestId(), text: 'Ngày mới', groupUrls: [groupUrl('g')] }, asLan);
    await posts.start({ targetId: B1, requestId: requestId(), text: 'Nhân viên', groupUrls: [groupUrl('h'), groupUrl('i'), groupUrl('j'), groupUrl('k')] }, staff);

    // Limit 0 blocks the tool entirely.
    await users.update(minh.id, { quotas: [{ meter: 'group-posts', period: 'TOTAL', limit: 0 }] }, staff);
    await expect(posts.start({ targetId: B2, requestId: requestId(), text: 'Bị chặn', groupUrls: [groupUrl('z')] }, asMinh))
      .rejects.toThrow(/chưa được cấp lượt/);
  });

  it('computes quota periods on the Vietnam calendar', () => {
    expect(quotaPeriodStart('DAY', new Date('2026-12-16T16:59:00Z'))?.toISOString()).toBe('2026-12-15T17:00:00.000Z');
    expect(quotaPeriodStart('DAY', new Date('2026-12-16T17:00:00Z'))?.toISOString()).toBe('2026-12-16T17:00:00.000Z');
    expect(quotaPeriodStart('MONTH', new Date('2026-12-31T18:00:00Z'))?.toISOString()).toBe('2026-12-31T17:00:00.000Z');
    expect(quotaPeriodStart('TOTAL', new Date())).toBeNull();
  });

  it('schedules group posts with a delayed job and waits for the time in the worker', async () => {
    const targetId = harness.ids.targets.B1;
    const result = await posts.start({ targetId, requestId: requestId(), text: 'Hẹn giờ', groupUrls: [groupUrl('a'), groupUrl('b'), groupUrl('c')],
      schedule: { mode: 'slots', date: '2026-12-16', times: ['07:00', '09:30', '21:15'] } }, staff);
    expect(result.scheduledAt).toEqual(['2026-12-16T02:30:00.000Z', '2026-12-16T14:15:00.000Z', '2026-12-17T00:00:00.000Z']);
    const runs = await harness.db.targetBrowserRun.findMany({ where: { kind: GROUP_POST_KIND }, orderBy: { scheduledAt: 'asc' } });
    const events = await harness.db.outboxEvent.findMany({ where: { queue: Q.GroupPost } });
    expect(events.map(event => [(event.payload as { runId: string }).runId, event.startAfter?.toISOString()]).sort())
      .toEqual(runs.map(run => [run.id, run.scheduledAt?.toISOString()]).sort());

    // The list shows upcoming posts first, soonest at the top, with their times.
    const listed = (await posts.list(staff)).runs;
    expect(listed.map(run => run.scheduledAt)).toEqual(result.scheduledAt);

    // A job that reaches the worker early is put back for its time and the run is untouched.
    const nodeId = (await harness.db.workerNode.findFirstOrThrow()).id;
    await handleGroupPost(harness.browser, runs[0].id, nodeId, 0);
    expect(await harness.db.targetBrowserRun.findUniqueOrThrow({ where: { id: runs[0].id } })).toMatchObject({ status: 'QUEUED', message: null });
    expect(await harness.db.outboxEvent.count({ where: { queue: Q.GroupPost } })).toBe(4);

    // Its waiting time counts from the scheduled time, not from when it was requested (over 30 minutes ago).
    harness.setTime('2026-12-16T02:35:00Z');
    await handleGroupPost(harness.browser, runs[0].id, nodeId, 0);
    const ran = await harness.db.targetBrowserRun.findUniqueOrThrow({ where: { id: runs[0].id } });
    expect(ran.message).not.toBe('Lượt đăng đã hết thời gian chờ.');
    expect(ran.status).not.toBe('QUEUED');

    // Random windows produce times inside the window, and a plan that cannot fit is refused.
    const random = await posts.start({ targetId, requestId: requestId(), text: 'Ngẫu nhiên', groupUrls: [groupUrl('d'), groupUrl('e')],
      schedule: { mode: 'random', from: '2026-12-16T10:00', to: '2026-12-16T11:00', minGapMinutes: 10, maxGapMinutes: 20 } }, staff);
    const [d, e] = random.scheduledAt.map(at => Date.parse(at!));
    expect(d).toBeGreaterThanOrEqual(Date.parse('2026-12-16T03:00:00Z'));
    expect(e).toBeLessThanOrEqual(Date.parse('2026-12-16T04:00:00Z'));
    expect((e - d) / 60_000).toBeGreaterThanOrEqual(10);
    await expect(posts.start({ targetId, requestId: requestId(), text: 'Không vừa', groupUrls: [groupUrl('f'), groupUrl('g'), groupUrl('h')],
      schedule: { mode: 'random', from: '2026-12-16T10:00', to: '2026-12-16T10:30', minGapMinutes: 20, maxGapMinutes: 30 } }, staff))
      .rejects.toThrow(/Khoảng thời gian không đủ/);
  });

  it('classifies post outcomes, including timeouts and scheduled posts', () => {
    const now = new Date('2026-12-16T05:00:00Z');
    const at = (iso: string) => new Date(iso);
    expect(groupPostOutcome({ status: 'QUEUED', createdAt: at('2026-12-16T04:00:00Z'), scheduledAt: at('2026-12-16T09:00:00Z') }, now)).toBe('SCHEDULED');
    expect(groupPostOutcome({ status: 'QUEUED', createdAt: at('2026-12-16T04:50:00Z') }, now)).toBe('IN_PROGRESS');
    expect(groupPostOutcome({ status: 'QUEUED', createdAt: at('2026-12-16T04:00:00Z') }, now)).toBe('FAILED');
    expect(groupPostOutcome({ status: 'COMMITTING', createdAt: at('2026-12-16T04:00:00Z') }, now)).toBe('UNKNOWN');
    expect(groupPostOutcome({ status: 'QUEUED', createdAt: at('2026-12-16T01:00:00Z'), scheduledAt: at('2026-12-16T04:45:00Z') }, now)).toBe('IN_PROGRESS');
    for (const status of ['POSTED', 'PENDING_APPROVAL', 'FAILED', 'UNKNOWN', 'CANCELED'] as const) {
      expect(groupPostOutcome({ status, createdAt: at('2026-12-10T00:00:00Z') }, now)).toBe(status);
    }
  });

  it('reports and lists posted, pending, scheduled and failed posts by day, account, group and user, limited to the viewer', async () => {
    const lan = await users.create({ username: 'lan', password: 'mat-khau-1', displayName: 'Lan', role: 'USER', tools: ['group-posts'] }, staff);
    const { B1, B2 } = harness.ids.targets;
    await users.setOwner(B1, { userId: lan.id }, staff);
    const asLan = (await signIn('lan')).principal;
    // Yesterday (Vietnam time): three posts by Lan with different results.
    harness.setTime('2026-12-15T02:00:00Z');
    await posts.start({ targetId: B1, requestId: requestId(), text: 'Hôm qua', groupUrls: [groupUrl('a'), groupUrl('b'), groupUrl('c')] }, asLan);
    const [ra, rb, rc] = await harness.db.targetBrowserRun.findMany({ where: { kind: GROUP_POST_KIND }, orderBy: { profileUrl: 'asc' } });
    await harness.db.targetBrowserRun.update({ where: { id: ra.id }, data: { status: 'POSTED', results: { ...(ra.results as object), permalink: groupUrl('a') + 'posts/1/' } } });
    await harness.db.targetBrowserRun.update({ where: { id: rb.id }, data: { status: 'PENDING_APPROVAL', message: 'Facebook báo bài đang chờ quản trị viên duyệt.' } });
    await harness.db.targetBrowserRun.update({ where: { id: rc.id }, data: { status: 'FAILED', message: 'Group yêu cầu trả lời câu hỏi.' } });
    // Today: one staff post that never ran (timed out) and one of Lan's posts scheduled for tonight.
    harness.setTime('2026-12-16T01:00:00Z');
    await posts.start({ targetId: B2, requestId: requestId(), text: 'Nhân viên', groupUrls: [groupUrl('a')] }, staff);
    await posts.start({ targetId: B1, requestId: requestId(), text: 'Tối nay', groupUrls: [groupUrl('d')],
      schedule: { mode: 'slots', date: '2026-12-16', times: ['20:00'] } }, asLan);
    harness.setTime('2026-12-16T03:00:00Z');

    const all = await posts.report({ from: '2026-12-15', to: '2026-12-16' }, staff);
    expect(all.totals).toMatchObject({ total: 5, POSTED: 1, PENDING_APPROVAL: 1, FAILED: 2, SCHEDULED: 1, UNKNOWN: 0 });
    expect(all.successRate).toBe(0.25);
    expect(all.byDay.map(day => [day.day, day.total])).toEqual([['2026-12-15', 3], ['2026-12-16', 2]]);
    expect(all.byTarget.map(t => [t.code, t.total])).toEqual([['B1', 4], ['B2', 1]]);
    expect(all.byGroup[0]).toMatchObject({ url: groupUrl('a'), total: 2, POSTED: 1, FAILED: 1 });
    expect(all.byUser.map(u => [u.name, u.total])).toEqual([['Lan', 4], ['Quản trị / mã truy cập', 1]]);
    expect(all.failures).toEqual(expect.arrayContaining([{ message: 'Lượt đăng đã hết thời gian chờ.', count: 1 },
      { message: 'Group yêu cầu trả lời câu hỏi.', count: 1 }]));
    expect(all.posts.find(p => p.outcome === 'POSTED')?.permalink).toBe(groupUrl('a') + 'posts/1/');

    const failed = await posts.report({ from: '2026-12-15', to: '2026-12-16', outcome: 'FAILED' }, staff);
    expect(failed.posts.map(p => p.outcome)).toEqual(['FAILED', 'FAILED']);
    expect(failed.totals.total).toBe(5);
    expect((await posts.report({ from: '2026-12-16', to: '2026-12-16', userId: lan.id }, staff)).totals).toMatchObject({ total: 1, SCHEDULED: 1 });

    // Lan sees only her own posts and accounts, even when asking for someone else's.
    const mine = await posts.report({ from: '2026-12-15', to: '2026-12-16', userId: '00000000-0000-0000-0000-000000000000', targetId: B2 }, asLan);
    expect(mine.totals.total).toBe(0);
    const own = await posts.report({ from: '2026-12-15', to: '2026-12-16' }, asLan);
    expect(own.totals).toMatchObject({ total: 4, POSTED: 1, PENDING_APPROVAL: 1, FAILED: 1, SCHEDULED: 1 });
    expect(own.targets.map(t => t.code)).toEqual(['B1']);
    expect(own.byUser).toEqual([]);
    expect(own.users).toEqual([]);

    // History: every post with counts per status, filtered by status and account, a page at a time, limited to the viewer.
    const history = await posts.history({}, staff);
    expect(history.counts).toMatchObject({ total: 5, POSTED: 1, PENDING_APPROVAL: 1, FAILED: 2, SCHEDULED: 1 });
    expect(history).toMatchObject({ page: 1, pages: 1 });
    expect(history.runs.map(run => run.createdAt)).toEqual([...history.runs.map(run => run.createdAt)].sort().reverse());
    const posted = await posts.history({ outcome: 'POSTED' }, staff);
    expect(posted.runs).toMatchObject([{ outcome: 'POSTED', permalink: groupUrl('a') + 'posts/1/', target: { code: 'B1' } }]);
    expect(posted.counts.total).toBe(5);
    const timedOut = await posts.history({ outcome: 'FAILED', targetId: B2 }, staff);
    expect(timedOut.runs).toMatchObject([{ outcome: 'FAILED', status: 'FAILED', message: 'Lượt đăng đã hết thời gian chờ.' }]);
    expect((await posts.history({ outcome: 'SCHEDULED' }, asLan)).runs.map(run => run.groupUrl)).toEqual([groupUrl('d')]);
    expect((await posts.history({}, asLan)).counts.total).toBe(4);
    expect((await posts.history({ targetId: B2 }, asLan)).counts.total).toBe(0);
    expect((await posts.history({ page: '9' }, staff))).toMatchObject({ page: 1, pages: 1 });
    await expect(posts.history({ outcome: 'DONE' }, staff)).rejects.toThrow();

    await expect(posts.report({ from: '2026-12-16', to: '2026-12-15' }, staff)).rejects.toThrow(/Ngày kết thúc/);
    await expect(posts.report({ from: '2026-01-01', to: '2026-12-16' }, staff)).rejects.toThrow(/tối đa 92 ngày/);
  });
});
