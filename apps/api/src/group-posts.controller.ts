import { randomUUID } from 'node:crypto';
import { BadRequestException, Body, ConflictException, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { GROUP_POST_ATTEMPT_MS, GROUP_POST_KIND, GROUP_POST_WAIT_MS, GroupPostConfirmation, GroupPostData, GroupPostInput, Q,
  GROUP_SEARCH_KIND, GROUP_SEARCH_WAIT_MS, GroupSearchData, GroupSearchInput, groupPostActive, groupPostNeedsVerification,
  groupPostStart, groupPostVerificationActive, GroupPostScheduleError, planGroupPostTimes, type GroupPostRun,
  type GroupSearchRun } from '@seedingsys/contracts';
import { activeKillSwitch, audit, enqueue, json, refundToolQuota, tx, type Db, type Q as Queryable } from '@seedingsys/db';
import { facebookGroupPostLink, facebookGroupUrl, type Clock } from '@seedingsys/domain';
import { AllowCustomerTools, chargeQuota, ownerScope, Roles, type Principal } from './auth';
import { CLOCK, DB } from './tokens';
import { Actor, parse } from './util';

const expiredRun = (run: { status: string; createdAt: Date; scheduledAt: Date | null }, now: Date) => groupPostActive(run.status) &&
  +now >= +groupPostStart(run) + GROUP_POST_WAIT_MS + (run.status === 'QUEUED' ? 0 : GROUP_POST_ATTEMPT_MS);

/** B accounts a request may use: a user's own, or every account for staff. */
const usableTargets = (actor?: Principal) => {
  const owner = ownerScope(actor);
  return owner ? { ownerId: owner } : {};
};

/** Lock and load a run the caller may see (their own when signed in as a user). */
async function findRun(t: Queryable, id: string, kind: string, actor?: Principal) {
  const owner = ownerScope(actor);
  return t.targetBrowserRun.findFirst({ where: { id, kind, ...(owner && { userId: owner }) } });
}

@Controller('group-posts')
@AllowCustomerTools('group-posts')
@Roles('operator')
export class GroupPostsController {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock) {}

  @Get()
  async list(@Actor() actor?: Principal) {
    const owner = ownerScope(actor);
    const [targets, rows] = await Promise.all([
      this.db.targetAccount.findMany({ where: { connector: 'fb-web', enabled: true, archivedAt: null, profile: { isNot: null }, ...usableTargets(actor) },
        orderBy: { code: 'asc' }, select: { id: true, code: true, name: true } }),
      this.db.targetBrowserRun.findMany({ where: { kind: GROUP_POST_KIND, ...(owner && { userId: owner }) },
        include: { target: { select: { code: true, name: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 }),
    ]);
    const now = this.clock.now();
    const runs: GroupPostRun[] = rows.map(row => {
      let { status, message } = row;
      const { permalink, text, verification } = GroupPostData.parse(row.results);
      if (expiredRun(row, now)) {
        message = status === 'COMMITTING' ? 'Mở group trên Facebook để kiểm tra kết quả trước khi gửi lại.' : 'Lượt đăng đã hết thời gian chờ.';
        status = status === 'COMMITTING' ? 'UNKNOWN' : 'FAILED';
      }
      const excerpt = text.length > 160 ? `${text.slice(0, 160)}…` : text;
      const checking = groupPostNeedsVerification(status) && groupPostVerificationActive(verification, now);
      return { id: row.id, groupUrl: row.profileUrl!, status, message, permalink, excerpt, checking,
        createdAt: row.createdAt.toISOString(), scheduledAt: row.scheduledAt?.toISOString() ?? null, target: row.target };
    });
    // Upcoming scheduled posts first (soonest at the top), then the history.
    const waiting = (run: GroupPostRun) => run.status === 'QUEUED' && !!run.scheduledAt && Date.parse(run.scheduledAt) > +now;
    runs.sort((a, b) => Number(waiting(b)) - Number(waiting(a))
      || (waiting(a) ? Date.parse(a.scheduledAt!) - Date.parse(b.scheduledAt!) : 0));
    return { targets, runs };
  }

  @Post(':id/confirm')
  async confirm(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @Actor() actor: Principal) {
    const input = parse(GroupPostConfirmation, body);
    return tx(this.db, async t => {
      const where = { id, kind: GROUP_POST_KIND };
      const run = await findRun(t, id, GROUP_POST_KIND, actor);
      if (!run) throw new NotFoundException('Không tìm thấy lượt đăng.');
      const now = this.clock.now();
      const pending = run.status === 'PENDING_APPROVAL';
      const unknown = run.status === 'UNKNOWN' || (run.status === 'COMMITTING' && expiredRun(run, now));
      if (!unknown && (!pending || input.status === 'PENDING_APPROVAL')) {
        throw new ConflictException('Lượt đăng đã đổi trạng thái. Hãy tải lại để xem kết quả.');
      }
      const link = input.status === 'POSTED' ? facebookGroupPostLink(input.permalink) : null;
      if (input.status === 'POSTED' && (!link || link.group.href !== run.profileUrl)) {
        throw new BadRequestException('Dán liên kết trực tiếp của bài viết trong đúng group đã chọn.');
      }
      const { verification: _verification, ...results } = GroupPostData.parse(run.results);
      const message = input.status === 'FAILED' ? 'Đã kiểm tra trên Facebook và xác nhận bài chưa đăng.'
        : input.status === 'POSTED' ? 'Đã đối chiếu bài đăng trên Facebook.' : 'Đã xác nhận bài đang chờ quản trị viên duyệt.';
      const saved = await t.targetBrowserRun.updateMany({ where: { ...where, status: run.status }, data: {
        status: input.status, message, results: json({ ...results, ...(link ? { permalink: link.url.href } : {}) }),
      } });
      if (!saved.count) throw new ConflictException('Lượt đăng vừa đổi trạng thái. Hãy tải lại để xem kết quả.');
      await audit(t, { entityType: 'target', entityId: run.targetId, action: 'group_post_confirmed',
        actor: actor.actor, at: now, data: { runId: id, status: input.status, permalink: link?.url.href ?? null } });
      return { status: input.status };
    });
  }

  @Post(':id/verify')
  async verify(@Param('id', ParseUUIDPipe) id: string, @Actor() actor?: Principal) {
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM target_browser_runs WHERE id = ${id}::uuid FOR UPDATE`;
      const where = { id, kind: GROUP_POST_KIND };
      const owner = ownerScope(actor);
      const run = await t.targetBrowserRun.findFirst({ where: { ...where, ...(owner && { userId: owner }) },
        include: { target: { include: { profile: true } } } });
      if (!run) throw new NotFoundException('Không tìm thấy lượt đăng.');
      const now = this.clock.now();
      const interrupted = run.status === 'COMMITTING' && expiredRun(run, now);
      if (!groupPostNeedsVerification(run.status) && !interrupted) {
        throw new ConflictException('Lượt đăng này hiện không cần kiểm tra lại.');
      }
      const data = GroupPostData.parse(run.results);
      if (!run.target.enabled || !run.target.profile || run.target.connector !== 'fb-web' || data.targetExternalId !== run.target.externalId) {
        throw new ConflictException('Hồ sơ Facebook đã thay đổi hoặc đang tạm dừng.');
      }
      if (groupPostVerificationActive(data.verification, now)) return { checking: true };
      const verification = { id: randomUUID(), requestedAt: now.toISOString() };
      await t.targetBrowserRun.updateMany({ where, data: {
        status: interrupted ? 'UNKNOWN' : run.status,
        message: 'Đang chờ worker kiểm tra bài trên Facebook.',
        results: json({ ...data, verification }),
      } });
      await enqueue(t, Q.GroupPost, { runId: id, verificationId: verification.id });
      return { checking: true };
    });
  }

  @Post()
  async start(@Body() body: unknown, @Actor() actor: Principal) {
    const input = parse(GroupPostInput, body);
    const links = input.groupUrls.map((link, index) => {
      const url = facebookGroupUrl(link);
      if (!url) throw new BadRequestException(`Liên kết số ${index + 1} chưa đúng dạng facebook.com/groups/tên-hoặc-ID.`);
      return url.href;
    });
    const groupUrls = [...new Set(links)];
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM target_accounts WHERE id = ${input.targetId}::uuid FOR UPDATE`;
      const where = { targetId: input.targetId, kind: GROUP_POST_KIND };
      const previous = await t.targetBrowserRun.findMany({ where: { ...where,
        results: { path: ['requestId'], equals: input.requestId } },
        select: { id: true, profileUrl: true, results: true, scheduledAt: true }, orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }] });
      if (previous.length) {
        if (previous.length !== groupUrls.length || previous.some(row => !groupUrls.includes(row.profileUrl!) ||
          GroupPostData.parse(row.results).text !== input.text)) {
          throw new ConflictException('Mã yêu cầu đã được dùng cho nội dung hoặc danh sách group khác.');
        }
        return { count: previous.length, scheduledAt: previous.map(row => row.scheduledAt?.toISOString() ?? null) };
      }
      const target = await t.targetAccount.findFirst({ where: { id: input.targetId, archivedAt: null, ...usableTargets(actor) },
        include: { profile: true } });
      if (!target?.enabled || !target.profile || target.connector !== 'fb-web') {
        throw new BadRequestException('Chọn một hồ sơ B đang bật và đã cấu hình phiên Facebook.');
      }
      if (await activeKillSwitch(t, { targetId: target.id, connector: target.connector, contentType: 'TEXT' })) {
        throw new ConflictException('Đang bật công tắc dừng cho lượt đăng này.');
      }
      const now = this.clock.now();
      let times: Date[] | null;
      try {
        times = planGroupPostTimes(input.schedule, groupUrls.length, now);
      } catch (error) {
        if (error instanceof GroupPostScheduleError) throw new BadRequestException(error.message);
        throw error;
      }
      const results = json({ requestId: input.requestId, text: input.text, targetExternalId: target.externalId });
      const userId = actor?.userId ?? null;
      const runs = await t.targetBrowserRun.createManyAndReturn({ data: groupUrls.map((profileUrl, index) => ({
        ...where, profileUrl, results, createdAt: now, scheduledAt: times?.[index] ?? null, userId,
      })), select: { id: true, scheduledAt: true } });
      await chargeQuota(t, actor, 'group-posts', runs.map(run => run.id), now);
      for (const run of runs) await enqueue(t, Q.GroupPost, { runId: run.id }, run.scheduledAt ? { startAfter: run.scheduledAt } : {});
      await audit(t, { entityType: 'target', entityId: target.id, action: 'group_posts_requested',
        actor: actor.actor, at: now, data: { runIds: runs.map(run => run.id), schedule: input.schedule } });
      return { count: runs.length, scheduledAt: runs.map(run => run.scheduledAt?.toISOString() ?? null) };
    });
  }

  /** Cancel a post that has not started yet; its quota unit is given back. */
  @Post(':id/cancel')
  async cancel(@Param('id', ParseUUIDPipe) id: string, @Actor() actor: Principal) {
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM target_browser_runs WHERE id = ${id}::uuid FOR UPDATE`;
      const run = await findRun(t, id, GROUP_POST_KIND, actor);
      if (!run) throw new NotFoundException('Không tìm thấy lượt đăng.');
      if (run.status !== 'QUEUED') throw new ConflictException('Bài đã bắt đầu đăng hoặc đã có kết quả nên không huỷ được.');
      const now = this.clock.now();
      await t.targetBrowserRun.updateMany({ where: { id, status: 'QUEUED' }, data: { status: 'CANCELED', message: 'Đã huỷ trước giờ đăng.' } });
      await refundToolQuota(t, [id]);
      await audit(t, { entityType: 'target', entityId: run.targetId, action: 'group_post_canceled', actor: actor.actor, at: now, data: { runId: id } });
      return { status: 'CANCELED' };
    });
  }

  @Post('search')
  async search(@Body() body: unknown, @Actor() actor?: Principal) {
    const { targetId, keyword } = parse(GroupSearchInput, body);
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM target_accounts WHERE id = ${targetId}::uuid FOR UPDATE`;
      const target = await t.targetAccount.findFirst({ where: { id: targetId, archivedAt: null, ...usableTargets(actor) }, include: { profile: true } });
      if (!target?.enabled || !target.profile || target.connector !== 'fb-web') {
        throw new BadRequestException('Chọn hồ sơ B đang bật và đã cấu hình phiên Facebook để tìm group.');
      }
      if (await activeKillSwitch(t, { targetId, connector: target.connector })) {
        throw new ConflictException('Hồ sơ Facebook đang tạm dừng.');
      }
      const now = this.clock.now();
      const previous = await t.targetBrowserRun.findFirst({ where: { targetId, kind: GROUP_SEARCH_KIND,
        status: { in: ['QUEUED', 'RUNNING'] }, createdAt: { gt: new Date(+now - GROUP_SEARCH_WAIT_MS) },
        results: { path: ['keyword'], equals: keyword } }, select: { id: true } });
      if (previous) return { id: previous.id };

      const run = await t.targetBrowserRun.create({ data: { targetId, kind: GROUP_SEARCH_KIND, createdAt: now, userId: actor?.userId ?? null,
        results: json({ keyword, targetExternalId: target.externalId, groups: [] }) }, select: { id: true } });
      await enqueue(t, Q.TargetBrowser, { runId: run.id });
      return run;
    });
  }

  @Get('search/:id')
  async searchResult(@Param('id', ParseUUIDPipe) id: string, @Actor() actor?: Principal): Promise<GroupSearchRun> {
    const run = await findRun(this.db, id, GROUP_SEARCH_KIND, actor);
    if (!run) throw new NotFoundException('Không tìm thấy lượt tìm group.');
    if ((run.status === 'QUEUED' || run.status === 'RUNNING') && +this.clock.now() - +run.createdAt >= GROUP_SEARCH_WAIT_MS) {
      return { status: 'FAILED', message: 'Lượt tìm group đã hết thời gian chờ.', groups: [] };
    }
    return { status: run.status, message: run.message, groups: GroupSearchData.parse(run.results).groups };
  }
}
