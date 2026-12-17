import { randomUUID } from 'node:crypto';
import { BadRequestException, Body, ConflictException, Controller, Get, Inject, NotFoundException, Optional, Param, ParseUUIDPipe, Post, Query,
  ServiceUnavailableException, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { sniffMime } from '@seedingsys/connectors-manual';
import { GROUP_POST_ATTEMPT_MS, GROUP_POST_KIND, GROUP_POST_WAIT_MS, GroupPostConfirmation, GroupPostData, GroupPostInput, Q,
  GROUP_SEARCH_KIND, GROUP_SEARCH_WAIT_MS, GroupSearchData, GroupSearchInput, groupPostActive, groupPostNeedsVerification,
  groupPostStart, groupPostVerificationActive, GroupPostScheduleError, planGroupPostTimes, type GroupPostRun,
  dateToVnLocal, GROUP_POST_OUTCOMES, GROUP_POST_REPORT_MAX_DAYS, groupPostOutcome, GroupPostReportQuery, vnLocalToDate,
  GROUP_POST_HISTORY_PAGE_SIZE, GroupPostHistoryQuery, type GroupPostCounts, type GroupPostHistory, type GroupPostOutcome, type GroupPostReport,
  GROUP_POST_IMAGE_TYPES, GROUP_POST_MAX_IMAGE_BYTES, GROUP_POST_MAX_IMAGES, groupPostImageKey, type GroupPostImage, type GroupPostImageType,
  type GroupSearchRun } from '@seedingsys/contracts';
import { activeKillSwitch, audit, enqueue, json, refundToolQuota, tx, type Db, type Q as Queryable } from '@seedingsys/db';
import { facebookGroupPostLink, facebookGroupUrl, sha256, type Clock } from '@seedingsys/domain';
import type { ObjectStore } from '@seedingsys/storage';
import { AllowCustomerTools, chargeQuota, ownerScope, Roles, type Principal } from './auth';
import { CLOCK, DB, SHARED_STORE } from './tokens';
import { Actor, parse } from './util';

const expiredRun = (run: { status: string; createdAt: Date; scheduledAt: Date | null }, now: Date) => groupPostActive(run.status) &&
  +now >= +groupPostStart(run) + GROUP_POST_WAIT_MS + (run.status === 'QUEUED' ? 0 : GROUP_POST_ATTEMPT_MS);

type RunRow = { id: string; status: string; message: string | null; profileUrl: string | null; results: unknown;
  createdAt: Date; scheduledAt: Date | null; target: { code: string; name: string } };

/** A run as the pages show it: an expired run reads as failed (or to be checked), and one damaged row cannot break a list. */
function toRun(row: RunRow, now: Date): GroupPostRun {
  let { status, message } = row;
  const parsed = GroupPostData.safeParse(row.results);
  const data = parsed.success ? parsed.data : { text: '', permalink: undefined, verification: undefined, images: [] };
  if (expiredRun(row, now)) {
    message = status === 'COMMITTING' ? 'Mở group trên Facebook để kiểm tra kết quả trước khi gửi lại.' : 'Lượt đăng đã hết thời gian chờ.';
    status = status === 'COMMITTING' ? 'UNKNOWN' : 'FAILED';
  }
  const excerpt = data.text.length > 160 ? `${data.text.slice(0, 160)}…` : data.text;
  const checking = groupPostNeedsVerification(status) && groupPostVerificationActive(data.verification, now);
  return { id: row.id, groupUrl: row.profileUrl ?? '', status, message, permalink: data.permalink, excerpt, checking, images: data.images.length,
    createdAt: row.createdAt.toISOString(), scheduledAt: row.scheduledAt?.toISOString() ?? null, target: row.target };
}

const emptyCounts = (): GroupPostCounts => ({ total: 0, ...Object.fromEntries(GROUP_POST_OUTCOMES.map(o => [o, 0])) } as GroupPostCounts);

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
  constructor(@Inject(DB) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock,
    /** Cloudflare R2: photos are uploaded here and read by the Windows worker. */
    @Optional() @Inject(SHARED_STORE) private readonly images: ObjectStore | null = null) {}

  /** Store photos for a post. The same photo uploaded twice is kept once (named by its SHA-256). */
  @Post('images')
  @UseInterceptors(FilesInterceptor('images', GROUP_POST_MAX_IMAGES,
    { limits: { fileSize: GROUP_POST_MAX_IMAGE_BYTES, files: GROUP_POST_MAX_IMAGES, fields: 0 } }))
  async uploadImages(@UploadedFiles() files: Array<{ originalname: string; buffer: Buffer }> | undefined): Promise<GroupPostImage[]> {
    const store = this.imageStore();
    if (!files?.length) throw new BadRequestException('Chọn ít nhất một ảnh.');
    const images = files.map(file => {
      const mime = sniffMime(file.buffer);
      if (!mime || !(mime in GROUP_POST_IMAGE_TYPES)) {
        throw new BadRequestException(`Tệp “${file.originalname}” không phải ảnh JPG, PNG, WebP hoặc GIF.`);
      }
      const checksum = sha256(file.buffer);
      return { file, image: { key: groupPostImageKey(checksum, mime as GroupPostImageType), mime: mime as GroupPostImageType,
        size: file.buffer.length, checksum } };
    });
    for (const { file, image } of images) {
      try {
        if (!await store.exists(image.key)) await store.put(image.key, file.buffer, image.mime);
      } catch {
        throw new ServiceUnavailableException('Không tải được ảnh lên kho Cloudflare. Thử lại sau ít phút.');
      }
    }
    return images.map(({ image }) => image);
  }

  private imageStore() {
    if (!this.images) throw new ServiceUnavailableException('Máy chủ chưa cấu hình kho ảnh Cloudflare R2 nên chưa đăng được ảnh. Liên hệ quản trị viên.');
    return this.images;
  }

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
    const runs: GroupPostRun[] = rows.map(row => toRun(row, now));
    // Upcoming scheduled posts first (soonest at the top), then the history.
    const waiting = (run: GroupPostRun) => run.status === 'QUEUED' && !!run.scheduledAt && Date.parse(run.scheduledAt) > +now;
    runs.sort((a, b) => Number(waiting(b)) - Number(waiting(a))
      || (waiting(a) ? Date.parse(a.scheduledAt!) - Date.parse(b.scheduledAt!) : 0));
    return { targets, runs };
  }

  /** All group posts by outcome (the tabs of the history page), newest first, a page at a time. */
  @Get('history')
  async history(@Query() query: Record<string, string>, @Actor() actor?: Principal): Promise<GroupPostHistory> {
    const input = parse(GroupPostHistoryQuery, Object.fromEntries(Object.entries(query).filter(([, value]) => value !== '')));
    const owner = ownerScope(actor);
    const where = { kind: GROUP_POST_KIND, ...(owner && { userId: owner }), ...(input.targetId && { targetId: input.targetId }) };
    const [rows, targets] = await Promise.all([
      this.db.targetBrowserRun.findMany({ where, select: { id: true, status: true, createdAt: true, scheduledAt: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50_000 }),
      this.db.targetAccount.findMany({ where: { connector: 'fb-web', ...usableTargets(actor) },
        orderBy: { code: 'asc' }, select: { id: true, code: true, name: true } }),
    ]);
    const now = this.clock.now();
    const counts = emptyCounts();
    const matching: Array<{ id: string; outcome: GroupPostOutcome }> = [];
    for (const row of rows) {
      const outcome = groupPostOutcome(row, now);
      counts.total++;
      counts[outcome]++;
      if (!input.outcome || input.outcome === outcome) matching.push({ id: row.id, outcome });
    }
    const pages = Math.max(1, Math.ceil(matching.length / GROUP_POST_HISTORY_PAGE_SIZE));
    const page = Math.min(input.page, pages);
    const slice = matching.slice((page - 1) * GROUP_POST_HISTORY_PAGE_SIZE, page * GROUP_POST_HISTORY_PAGE_SIZE);
    const full = new Map((await this.db.targetBrowserRun.findMany({ where: { id: { in: slice.map(row => row.id) } },
      include: { target: { select: { code: true, name: true } } } })).map(row => [row.id, row]));
    const runs = slice.flatMap(({ id, outcome }) => {
      const row = full.get(id);
      return row ? [{ ...toRun(row, now), outcome }] : [];
    });
    return { counts, runs, page, pages, targets };
  }

  /** Results of group posts in a date range (Vietnam days, by scheduled time or else request time). */
  @Get('report')
  async report(@Query() query: Record<string, string>, @Actor() actor?: Principal): Promise<GroupPostReport> {
    const input = parse(GroupPostReportQuery, Object.fromEntries(Object.entries(query).filter(([, value]) => value !== '')));
    const start = vnLocalToDate(input.from);
    const end = new Date(+vnLocalToDate(input.to) + 86_400_000);
    if (+end <= +start) throw new BadRequestException('Ngày kết thúc phải từ ngày bắt đầu trở đi.');
    if (+end - +start > GROUP_POST_REPORT_MAX_DAYS * 86_400_000) {
      throw new BadRequestException(`Chỉ xem báo cáo tối đa ${GROUP_POST_REPORT_MAX_DAYS} ngày một lần.`);
    }
    const owner = ownerScope(actor);
    const range = { gte: start, lt: end };
    const [rows, targets, users] = await Promise.all([
      this.db.targetBrowserRun.findMany({
        where: { kind: GROUP_POST_KIND, OR: [{ scheduledAt: range }, { scheduledAt: null, createdAt: range }],
          ...(owner ? { userId: owner } : input.userId ? { userId: input.userId } : {}),
          ...(input.targetId && { targetId: input.targetId }) },
        select: { id: true, status: true, message: true, profileUrl: true, results: true, createdAt: true, scheduledAt: true,
          target: { select: { id: true, code: true, name: true } }, user: { select: { id: true, displayName: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20_000,
      }),
      this.db.targetAccount.findMany({ where: { archivedAt: null, connector: 'fb-web', ...usableTargets(actor) },
        orderBy: { code: 'asc' }, select: { id: true, code: true, name: true } }),
      owner ? Promise.resolve([]) : this.db.toolUser.findMany({ where: { role: 'USER' }, orderBy: { username: 'asc' },
        select: { id: true, displayName: true } }),
    ]);
    const now = this.clock.now();
    const empty = emptyCounts;
    const totals = empty();
    const groups = { day: new Map<string, GroupPostCounts>(), target: new Map<string, GroupPostCounts>(),
      group: new Map<string, GroupPostCounts>(), user: new Map<string, GroupPostCounts>() };
    const add = (map: Map<string, GroupPostCounts>, key: string, outcome: GroupPostOutcome) => {
      const counts = map.get(key) ?? empty();
      counts.total++;
      counts[outcome]++;
      map.set(key, counts);
    };
    const failures = new Map<string, number>();
    const posts: GroupPostReport['posts'] = [];
    for (const row of rows) {
      const outcome = groupPostOutcome(row, now);
      const at = groupPostStart(row);
      totals.total++;
      totals[outcome]++;
      add(groups.day, dateToVnLocal(at).slice(0, 10), outcome);
      add(groups.target, row.target.id, outcome);
      add(groups.group, row.profileUrl ?? '', outcome);
      add(groups.user, row.user?.id ?? '', outcome);
      if (outcome === 'FAILED' || outcome === 'UNKNOWN') {
        const message = (outcome === 'FAILED' && groupPostActive(row.status) ? 'Lượt đăng đã hết thời gian chờ.' : row.message) ?? 'Không rõ lý do';
        failures.set(message, (failures.get(message) ?? 0) + 1);
      }
      if ((!input.outcome || input.outcome === outcome) && posts.length < 500) {
        // One damaged row must not break the whole report.
        const data = row.results as { text?: unknown; permalink?: unknown } | null;
        const text = typeof data?.text === 'string' ? data.text : '';
        const permalink = typeof data?.permalink === 'string' ? data.permalink : undefined;
        posts.push({ id: row.id, groupUrl: row.profileUrl ?? '', excerpt: text.length > 120 ? `${text.slice(0, 120)}…` : text, outcome,
          message: row.message, permalink, at: at.toISOString(), scheduledAt: row.scheduledAt?.toISOString() ?? null,
          target: row.target.code, user: row.user?.displayName ?? null });
      }
    }
    const finished = totals.POSTED + totals.PENDING_APPROVAL + totals.FAILED + totals.UNKNOWN;
    const byTotal = <T extends { total: number }>(a: T, b: T) => b.total - a.total;
    const targetNames = new Map(rows.map(row => [row.target.id, row.target]));
    const userNames = new Map(rows.flatMap(row => row.user ? [[row.user.id, row.user.displayName] as const] : []));
    return {
      from: input.from, to: input.to, totals,
      successRate: finished ? totals.POSTED / finished : null,
      byDay: [...groups.day].map(([day, counts]) => ({ day, ...counts })).sort((a, b) => a.day.localeCompare(b.day)),
      byTarget: [...groups.target].map(([id, counts]) => ({ ...targetNames.get(id)!, ...counts })).sort(byTotal),
      byGroup: [...groups.group].map(([url, counts]) => ({ url, ...counts })).sort(byTotal).slice(0, 50),
      byUser: owner ? [] : [...groups.user].map(([id, counts]) => ({ id: id || null,
        name: id ? userNames.get(id) ?? id : 'Quản trị / mã truy cập', ...counts })).sort(byTotal),
      failures: [...failures].map(([message, count]) => ({ message, count })).sort((a, b) => b.count - a.count).slice(0, 10),
      posts,
      targets,
      users: users.map(user => ({ id: user.id, name: user.displayName })),
    };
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
    if (input.images.length) {
      const store = this.imageStore();
      const found = await Promise.all(input.images.map(image => store.exists(image.key).catch(() => false)));
      if (found.includes(false)) throw new BadRequestException('Có ảnh chưa tải lên xong. Chọn lại ảnh rồi gửi lại.');
    }
    const imageKeys = input.images.map(image => image.key).join(',');
    const contentType = input.images.length > 1 ? 'MULTI_PHOTO' : input.images.length ? 'SINGLE_PHOTO' : 'TEXT';
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM target_accounts WHERE id = ${input.targetId}::uuid FOR UPDATE`;
      const where = { targetId: input.targetId, kind: GROUP_POST_KIND };
      const previous = await t.targetBrowserRun.findMany({ where: { ...where,
        results: { path: ['requestId'], equals: input.requestId } },
        select: { id: true, profileUrl: true, results: true, scheduledAt: true }, orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }] });
      if (previous.length) {
        if (previous.length !== groupUrls.length || previous.some(row => !groupUrls.includes(row.profileUrl!) ||
          GroupPostData.parse(row.results).text !== input.text || GroupPostData.parse(row.results).images.map(image => image.key).join(',') !== imageKeys)) {
          throw new ConflictException('Mã yêu cầu đã được dùng cho nội dung hoặc danh sách group khác.');
        }
        return { count: previous.length, scheduledAt: previous.map(row => row.scheduledAt?.toISOString() ?? null) };
      }
      const target = await t.targetAccount.findFirst({ where: { id: input.targetId, archivedAt: null, ...usableTargets(actor) },
        include: { profile: true } });
      if (!target?.enabled || !target.profile || target.connector !== 'fb-web') {
        throw new BadRequestException('Chọn một hồ sơ B đang bật và đã cấu hình phiên Facebook.');
      }
      if (await activeKillSwitch(t, { targetId: target.id, connector: target.connector, contentType })) {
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
      const results = json({ requestId: input.requestId, text: input.text, targetExternalId: target.externalId,
        ...(input.images.length && { images: input.images }) });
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
