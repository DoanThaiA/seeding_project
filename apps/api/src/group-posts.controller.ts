import { randomUUID } from 'node:crypto';
import { BadRequestException, Body, ConflictException, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { GROUP_POST_ATTEMPT_MS, GROUP_POST_KIND, GROUP_POST_WAIT_MS, GroupPostConfirmation, GroupPostData, GroupPostInput, Q,
  GROUP_SEARCH_KIND, GROUP_SEARCH_WAIT_MS, GroupSearchData, GroupSearchInput, groupPostActive, groupPostNeedsVerification,
  groupPostVerificationActive, type GroupPostRun,
  type GroupSearchRun } from '@seedingsys/contracts';
import { activeKillSwitch, audit, enqueue, json, tx, type Db } from '@seedingsys/db';
import { facebookGroupPostLink, facebookGroupUrl, type Clock } from '@seedingsys/domain';
import { AllowCustomerTools, Roles, type Principal } from './auth';
import { CLOCK, DB } from './tokens';
import { Actor, parse } from './util';

const expiredRun = (run: { status: string; createdAt: Date }, now: Date) => groupPostActive(run.status) &&
  +now >= +run.createdAt + GROUP_POST_WAIT_MS + (run.status === 'QUEUED' ? 0 : GROUP_POST_ATTEMPT_MS);

@Controller('group-posts')
@AllowCustomerTools('group-posts')
@Roles('operator')
export class GroupPostsController {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock) {}

  @Get()
  async list() {
    const [targets, rows] = await Promise.all([
      this.db.targetAccount.findMany({ where: { connector: 'fb-web', enabled: true, profile: { isNot: null } },
        orderBy: { code: 'asc' }, select: { id: true, code: true, name: true } }),
      this.db.targetBrowserRun.findMany({ where: { kind: GROUP_POST_KIND },
        include: { target: { select: { code: true, name: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 60 }),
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
        createdAt: row.createdAt.toISOString(), target: row.target };
    });
    return { targets, runs };
  }

  @Post(':id/confirm')
  async confirm(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @Actor() actor: Principal) {
    const input = parse(GroupPostConfirmation, body);
    return tx(this.db, async t => {
      const where = { id, kind: GROUP_POST_KIND };
      const run = await t.targetBrowserRun.findFirst({ where });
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
  async verify(@Param('id', ParseUUIDPipe) id: string) {
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM target_browser_runs WHERE id = ${id}::uuid FOR UPDATE`;
      const where = { id, kind: GROUP_POST_KIND };
      const run = await t.targetBrowserRun.findFirst({ where, include: { target: { include: { profile: true } } } });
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
        select: { id: true, profileUrl: true, results: true } });
      if (previous.length) {
        if (previous.length !== groupUrls.length || previous.some(row => !groupUrls.includes(row.profileUrl!) ||
          GroupPostData.parse(row.results).text !== input.text)) {
          throw new ConflictException('Mã yêu cầu đã được dùng cho nội dung hoặc danh sách group khác.');
        }
        return { count: previous.length };
      }
      const target = await t.targetAccount.findUnique({ where: { id: input.targetId }, include: { profile: true } });
      if (!target?.enabled || !target.profile || target.connector !== 'fb-web') {
        throw new BadRequestException('Chọn một hồ sơ B đang bật và đã cấu hình phiên Facebook.');
      }
      if (await activeKillSwitch(t, { targetId: target.id, connector: target.connector, contentType: 'TEXT' })) {
        throw new ConflictException('Đang bật công tắc dừng cho lượt đăng này.');
      }
      const now = this.clock.now();
      const results = json({ requestId: input.requestId, text: input.text, targetExternalId: target.externalId });
      const runs = await t.targetBrowserRun.createManyAndReturn({ data: groupUrls.map(profileUrl => ({
        ...where, profileUrl, results, createdAt: now,
      })), select: { id: true } });
      for (const { id } of runs) await enqueue(t, Q.GroupPost, { runId: id });
      await audit(t, { entityType: 'target', entityId: target.id, action: 'group_posts_requested',
        actor: actor.actor, at: now, data: { runIds: runs.map(run => run.id) } });
      return { count: runs.length };
    });
  }

  @Post('search')
  async search(@Body() body: unknown) {
    const { targetId, keyword } = parse(GroupSearchInput, body);
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM target_accounts WHERE id = ${targetId}::uuid FOR UPDATE`;
      const target = await t.targetAccount.findUnique({ where: { id: targetId }, include: { profile: true } });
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

      const run = await t.targetBrowserRun.create({ data: { targetId, kind: GROUP_SEARCH_KIND, createdAt: now,
        results: json({ keyword, targetExternalId: target.externalId, groups: [] }) }, select: { id: true } });
      await enqueue(t, Q.TargetBrowser, { runId: run.id });
      return run;
    });
  }

  @Get('search/:id')
  async searchResult(@Param('id', ParseUUIDPipe) id: string): Promise<GroupSearchRun> {
    const run = await this.db.targetBrowserRun.findFirst({ where: { id, kind: GROUP_SEARCH_KIND } });
    if (!run) throw new NotFoundException('Không tìm thấy lượt tìm group.');
    if ((run.status === 'QUEUED' || run.status === 'RUNNING') && +this.clock.now() - +run.createdAt >= GROUP_SEARCH_WAIT_MS) {
      return { status: 'FAILED', message: 'Lượt tìm group đã hết thời gian chờ.', groups: [] };
    }
    return { status: run.status, message: run.message, groups: GroupSearchData.parse(run.results).groups };
  }
}
