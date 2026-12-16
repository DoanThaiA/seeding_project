import { BadRequestException, Body, ConflictException, Controller, Get, HttpException, HttpStatus, Inject, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { HOT_POSTS_KIND, HOT_POSTS_WAIT_MS, HotPostQuery, HotPostRun, Q } from '@seedingsys/contracts';
import type { QuotaPeriod } from '@seedingsys/contracts';
import { activeKillSwitch, enqueue, json, QuotaExceededError, toolQuotaLeft, tx, type Db } from '@seedingsys/db';
import { facebookPostSearchSource, type Clock } from '@seedingsys/domain';
import { z } from 'zod';
import { AllowCustomerTools, ownerScope, Roles, type Principal } from './auth';
import { CLOCK, DB } from './tokens';
import { Actor, parse } from './util';

@Controller('comment-scripts/hot-posts')
@AllowCustomerTools('comment-scripts')
@Roles('operator')
export class HotPostsController {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock) {}

  @Post()
  async create(@Body() body: unknown, @Actor() actor?: Principal) {
    const owner = ownerScope(actor);
    const { targetId, query } = parse(z.object({ targetId: z.string().uuid(), query: HotPostQuery }), body);
    if (query.action === 'posts') {
      const sources = query.sources.map(facebookPostSearchSource);
      if (sources.some(source => !source)) throw new BadRequestException('Chọn liên kết đến fanpage hoặc nhóm Facebook.');
      query.sources = [...new Set(sources.map(source => source!.url.href))].sort();
    }
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM target_accounts WHERE id = ${targetId}::uuid FOR UPDATE`;
      const target = await t.targetAccount.findFirst({ where: { id: targetId, archivedAt: null, enabled: true,
        connector: 'fb-web', profile: { isNot: null }, ...(owner && { ownerId: owner }) } });
      if (!target) throw new ConflictException('Chọn tài khoản B đang bật và đã cấu hình phiên Facebook.');
      if (await activeKillSwitch(t, { targetId, connector: target.connector })) throw new ConflictException('Tài khoản B đang tạm dừng.');
      const now = this.clock.now();
      const active = await t.targetBrowserRun.findFirst({ where: { targetId, kind: HOT_POSTS_KIND,
        status: { in: ['QUEUED', 'RUNNING'] }, createdAt: { gt: new Date(+now - HOT_POSTS_WAIT_MS) } } });
      if (active) {
        const saved = HotPostRun.parse(active.results);
        if (saved.targetExternalId === target.externalId && active.userId === (actor?.userId ?? null)
          && JSON.stringify(saved.query) === JSON.stringify(query)) return { id: active.id };
        throw new ConflictException('Tài khoản B này đang tìm bài hoặc nguồn. Hãy đợi lượt hiện tại hoàn tất.');
      }
      // Found posts count against the user's 'hot-posts' quota when the scan ends; refuse a scan with nothing left.
      const metered = query.action === 'posts' && owner ? owner : undefined;
      if (metered && await toolQuotaLeft(t, metered, 'hot-posts', now) === 0) {
        const quota = await t.toolQuota.findUniqueOrThrow({ where: { userId_meter: { userId: metered, meter: 'hot-posts' } } });
        throw new HttpException(new QuotaExceededError('hot-posts', quota.limit, quota.limit, quota.period as QuotaPeriod).message, HttpStatus.TOO_MANY_REQUESTS);
      }
      const run = await t.targetBrowserRun.create({ data: { targetId, kind: HOT_POSTS_KIND, createdAt: now, userId: actor?.userId ?? null,
        results: json({ query, targetExternalId: target.externalId, ...(metered && { quotaUserId: metered }) }) }, select: { id: true } });
      await enqueue(t, Q.TargetBrowser, { runId: run.id });
      return run;
    });
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string, @Actor() actor?: Principal) {
    const owner = ownerScope(actor);
    const run = await this.db.targetBrowserRun.findFirst({ where: { id, kind: HOT_POSTS_KIND, ...(owner && { userId: owner }) } });
    if (!run) throw new NotFoundException('Không tìm thấy lượt tìm bài hoặc nguồn.');
    const result = HotPostRun.safeParse(run.results).data?.result;
    if (run.status === 'DONE' && result) return { status: 'DONE', result };
    if (run.status === 'DONE' || run.status === 'FAILED' || +this.clock.now() - +run.createdAt >= HOT_POSTS_WAIT_MS) {
      return { status: 'FAILED', error: run.message ?? 'Lượt tìm đã hết thời gian hoặc chưa có kết quả.' };
    }
    return { status: run.status };
  }
}
