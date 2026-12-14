import { BadRequestException, Body, ConflictException, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { FRIEND_COLLECTION_KIND, FRIEND_COLLECTION_STALL_MS, FriendCollectionInput, FriendCollectionResult, Q } from '@seedingsys/contracts';
import { activeKillSwitch, audit, enqueue, json, tx, type Db } from '@seedingsys/db';
import { facebookSourceUrl, type Clock } from '@seedingsys/domain';
import { Roles, type Principal } from './auth';
import { CLOCK, DB } from './tokens';
import { Actor, parse } from './util';

const runFields = {
  id: true, profileUrl: true, limit: true, status: true, message: true, createdAt: true,
  target: { select: { code: true, name: true } },
} as const;

@Controller('friend-collections')
@Roles('admin')
export class FriendCollectionsController {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock) {}

  private view({ limit, ...run }: { limit: number; status: string; message: string | null; createdAt: Date;
    id: string; profileUrl: string | null; target: { code: string; name: string } }) {
    const expired = ['QUEUED', 'RUNNING'].includes(run.status) && +this.clock.now() - +run.createdAt >= FRIEND_COLLECTION_STALL_MS;
    return { ...run, profileLimit: limit, ...(expired && { status: 'FAILED', message: 'Lượt gom đã hết thời gian chờ.' }) };
  }

  @Get()
  async list() {
    const [targets, runs] = await Promise.all([
      this.db.targetAccount.findMany({ where: { connector: 'fb-web', enabled: true, profile: { isNot: null } },
        orderBy: { code: 'asc' }, select: { id: true, code: true, name: true } }),
      this.db.targetBrowserRun.findMany({ where: { kind: FRIEND_COLLECTION_KIND }, select: runFields,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 30 }),
    ]);
    return { targets, runs: runs.map(run => this.view(run)) };
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const run = await this.db.targetBrowserRun.findFirst({ where: { id, kind: FRIEND_COLLECTION_KIND },
      select: { ...runFields, results: true } });
    if (!run) throw new NotFoundException('Không tìm thấy lượt gom bạn bè.');
    const { results, ...summary } = run;
    return { run: this.view(summary), result: FriendCollectionResult.parse(results) };
  }

  @Post()
  async start(@Body() body: unknown, @Actor() actor: Principal) {
    const input = parse(FriendCollectionInput, body);
    const profile = facebookSourceUrl(input.profileUrl);
    if (!profile) throw new BadRequestException('Nhập liên kết trang cá nhân Facebook hợp lệ.');
    const now = this.clock.now();
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM target_accounts WHERE id=${input.targetId}::uuid FOR UPDATE`;
      const target = await t.targetAccount.findUnique({ where: { id: input.targetId }, include: { profile: true } });
      if (!target?.profile || !target.enabled || target.connector !== 'fb-web') {
        throw new BadRequestException('Chọn một hồ sơ B đang bật và đã đăng nhập Facebook.');
      }
      if (await activeKillSwitch(t, { targetId: target.id, connector: target.connector })) {
        throw new ConflictException('Phiên Facebook đang bị tạm dừng.');
      }
      const busy = await t.targetBrowserRun.findFirst({ where: { targetId: target.id,
        status: { in: ['QUEUED', 'RUNNING', 'OPEN'] }, createdAt: { gt: new Date(+now - FRIEND_COLLECTION_STALL_MS) } } });
      if (busy) throw new ConflictException('Hồ sơ B đang có yêu cầu trình duyệt chờ hoặc đang chạy.');
      const result: FriendCollectionResult = { discovered: 0, listStatus: 'PENDING', profiles: [] };
      const run = await t.targetBrowserRun.create({ data: { targetId: target.id, kind: FRIEND_COLLECTION_KIND,
        profileUrl: profile.href, limit: input.profileLimit, results: json(result), createdAt: now }, select: runFields });
      await enqueue(t, Q.FriendCollection, { runId: run.id });
      await audit(t, { entityType: 'target', entityId: target.id, action: 'friend_collection_requested', actor: actor.actor, at: now,
        data: { runId: run.id, profileLimit: input.profileLimit } });
      return { run: this.view(run), result };
    });
  }
}
