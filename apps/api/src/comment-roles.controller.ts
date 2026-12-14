import { Body, ConflictException, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { COMMENT_ROLE_PLAN_MS, CommentRoleResult, Q, SUCCESS, type PublishSnapshot } from '@seedingsys/contracts';
import { activeReplayStatuses, audit, enqueue, json, lockCommentPost, Prisma, queueNextRoleComment,
  readCommentRoleSource, rolePlanKey, roleTargetFields, roleTargetFilter, tx, type Db } from '@seedingsys/db';
import { facebookPostLink, type Clock } from '@seedingsys/domain';
import { z } from 'zod';
import { Roles, type Principal } from './auth';
import { CLOCK, DB } from './tokens';
import { Actor, parse } from './util';

const approval = z.object({
  requestedAt: z.string().datetime(),
  allowPartial: z.boolean().default(false),
  overrides: z.array(z.object({ authorKey: z.string(), targetId: z.string().uuid() })).default([]),
});

@Controller('library/posts/:postId/destinations/:targetId/comment-roles')
export class CommentRolesController {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock) {}

  @Get()
  async read(@Param('postId', ParseUUIDPipe) postId: string, @Param('targetId', ParseUUIDPipe) targetId: string) {
    const [plan, targets, scan, publication] = await Promise.all([
      this.db.commentRolePlan.findUnique({ where: rolePlanKey(postId, targetId),
        include: { replays: { orderBy: [{ rolePosition: 'asc' }, { id: 'asc' }],
          select: { sourceCommentId: true, status: true, scheduledAt: true, sendDetail: true, updatedAt: true, text: true } } } }),
      this.db.targetAccount.findMany({ where: roleTargetFilter, select: roleTargetFields, orderBy: { code: 'asc' } }),
      this.db.commentScan.findFirst({ where: { sourcePostId: postId },
        select: { status: true, detail: true, readCount: true, expectedCount: true, updatedAt: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
      this.db.publication.findUnique({ where: { targetId_sourcePostId: { targetId, sourcePostId: postId } },
        select: { status: true, permalink: true, variant: { select: { snapshot: true } }, target: { select: { audience: true } } } }),
    ]);
    const expired = plan && ['QUEUED', 'RUNNING'].includes(plan.status) && +this.clock.now() - +plan.updatedAt >= COMMENT_ROLE_PLAN_MS;
    const ready = Boolean(publication && targets.some(target => target.id === targetId) &&
      (SUCCESS as readonly string[]).includes(publication.status) && facebookPostLink(publication.permalink));
    const audience = (publication?.variant.snapshot as PublishSnapshot | null)?.audience ?? publication?.target.audience;
    const source = plan?.status === 'READY' ? await readCommentRoleSource(this.db, postId, targetId) : null;
    const stale = plan?.status === 'READY' && (!source || (plan.sourceHash !== source.fingerprint && plan.sourceHash !== source.legacyFingerprint));
    return { plan: plan && { id: plan.id, requestedAt: plan.createdAt, approvedAt: plan.approvedAt,
      status: expired ? 'FAILED' : plan.status, error: expired ? 'Lượt phân vai đã hết thời gian chờ.' : plan.error,
      stale, result: CommentRoleResult.safeParse(plan.result).data ?? null, replays: plan.replays },
    targets, scan, ready, onlyOwner: audience === 'ONLY_ME' };
  }

  @Post()
  @Roles('operator', 'reviewer')
  async start(@Param('postId', ParseUUIDPipe) postId: string, @Param('targetId', ParseUUIDPipe) targetId: string,
    @Actor() actor: Principal) {
    const now = this.clock.now();
    return tx(this.db, async t => {
      await lockCommentPost(t, postId);
      const [source, existing, target, publication] = await Promise.all([
        readCommentRoleSource(t, postId, targetId),
        t.commentRolePlan.findUnique({ where: rolePlanKey(postId, targetId) }),
        t.targetAccount.findFirst({ where: { id: targetId, ...roleTargetFilter }, select: { id: true } }),
        t.publication.findUnique({ where: { targetId_sourcePostId: { targetId, sourcePostId: postId } }, select: { id: true } }),
      ]);
      if (!source) throw new NotFoundException('Không tìm thấy bài nguồn đang hiển thị.');
      const mapping = await t.sourceTargetMapping.findUnique({ where: { sourceId_targetId: { sourceId: source.post.sourceId, targetId } },
        select: { enabled: true } });
      if (!target || (!publication && !mapping?.enabled)) throw new ConflictException('Chọn hồ sơ B đã cấu hình cho bài nguồn.');
      if (!source.comments.length) throw new ConflictException('Cần quét bình luận của bài trước.');
      if (existing?.status === 'APPROVED') throw new ConflictException('Lịch đã duyệt vẫn đang được xử lý.');
      if (source.comments.some(row => row.replays.some(replay => (activeReplayStatuses as readonly string[]).includes(replay.status)))) {
        throw new ConflictException('Cần xử lý các lượt đăng đang chạy hoặc chưa xác minh trước khi phân vai.');
      }
      if (existing && ['QUEUED', 'RUNNING'].includes(existing.status) && +now - +existing.updatedAt < COMMENT_ROLE_PLAN_MS) {
        return { planId: existing.id, requestedAt: existing.createdAt };
      }
      const requestedAt = new Date(Math.max(+now, existing ? +existing.createdAt + 1 : 0));
      const data = { status: 'QUEUED', createdAt: requestedAt, updatedAt: now, sourceHash: null, result: Prisma.DbNull,
        approvedAt: null, error: null };
      const plan = await t.commentRolePlan.upsert({ where: rolePlanKey(postId, targetId),
        update: data, create: { ...data, sourcePostId: postId, destinationId: targetId } });
      await enqueue(t, Q.CommentRolePlan, { planId: plan.id, requestedAt: requestedAt.toISOString() });
      await audit(t, { entityType: 'source_post', entityId: postId, action: 'comment_roles_requested', actor: actor.actor,
        at: now, data: { targetId, planId: plan.id } });
      return { planId: plan.id, requestedAt };
    });
  }

  @Post('approve')
  @Roles('operator')
  async approve(@Param('postId', ParseUUIDPipe) postId: string, @Param('targetId', ParseUUIDPipe) targetId: string,
    @Body() body: unknown, @Actor() actor: Principal) {
    const input = parse(approval, body);
    const now = this.clock.now();
    return tx(this.db, async t => {
      await lockCommentPost(t, postId);
      const [plan, source, publication, targets] = await Promise.all([
        t.commentRolePlan.findUnique({ where: rolePlanKey(postId, targetId) }),
        readCommentRoleSource(t, postId, targetId),
        t.publication.findUnique({ where: { targetId_sourcePostId: { targetId, sourcePostId: postId } },
          include: { variant: { select: { snapshot: true } }, target: { select: { audience: true } } } }),
        t.targetAccount.findMany({ where: roleTargetFilter, select: { id: true, externalId: true } }),
      ]);
      if (!plan || plan.createdAt.toISOString() !== input.requestedAt) throw new ConflictException('Bản phân vai đã thay đổi. Hãy tải lại.');
      if (plan.approvedAt && ['APPROVED', 'DONE'].includes(plan.status)) return { planId: plan.id, approvedAt: plan.approvedAt };
      const result = CommentRoleResult.safeParse(plan.result).data;
      if (!source || !result || plan.status !== 'READY' ||
          (plan.sourceHash !== source.fingerprint && plan.sourceHash !== source.legacyFingerprint)) {
        throw new ConflictException('Dữ liệu nguồn đã thay đổi hoặc chưa có bản phân vai. Hãy phân vai lại.');
      }
      if (['QUEUED', 'RUNNING'].includes(source.scan?.status ?? '')) {
        throw new ConflictException('Có thể chọn vai trong lúc quét. Hãy chờ lượt quét hoàn tất trước khi duyệt lịch.');
      }
      const eligible = new Map(targets.map(target => [target.id, target.externalId]));
      if (!publication || !(SUCCESS as readonly string[]).includes(publication.status) ||
          !facebookPostLink(publication.permalink) || !eligible.has(targetId)) {
        throw new ConflictException('Bài đích cần được xác minh trên hồ sơ B đang hoạt động.');
      }
      const audience = (publication.variant.snapshot as PublishSnapshot | null)?.audience ?? publication.target.audience;
      const selectable = new Set(result.assignments.filter(row => !row.isPostAuthor && row.position !== null).map(row => row.authorKey));
      const overrides = new Map(input.overrides.map(row => [row.authorKey, row.targetId]));
      if (overrides.size !== input.overrides.length || input.overrides.some(row => !selectable.has(row.authorKey) ||
        row.targetId === targetId || !eligible.has(row.targetId) || audience === 'ONLY_ME')) {
        throw new ConflictException('Có vai được chọn không hợp lệ với hồ sơ hoặc quyền xem bài đích.');
      }
      const comments = new Map(source.comments.map(row => [row.id, row]));
      const exactStart = source.comments.reduce((start, row) => row.postedAtExact && row.postedAt
        ? Math.min(start, +row.postedAt) : start, Infinity);
      const parents = new Set(source.comments.filter(row => row.replays.some(replay => replay.status === 'POSTED' && replay.permalink))
        .map(row => row.externalId));
      const assignments = result.assignments.map(row => {
        const comment = comments.get(row.commentId);
        if (!comment) throw new ConflictException('Danh sách bình luận đã thay đổi. Hãy phân vai lại.');
        if (row.delayMs !== null && (!comment.postedAtExact || !comment.postedAt || row.delayMs !== +comment.postedAt - exactStart)) {
          throw new ConflictException('Bản phân vai cần được cập nhật theo thời điểm gốc. Hãy phân vai lại.');
        }
        const author = row.isPostAuthor ? targetId : overrides.get(row.authorKey) ?? row.targetId;
        const parentReady = !comment.parentExternalId || parents.has(comment.parentExternalId);
        const ready = row.position !== null && row.delayMs !== null && author && eligible.has(author) &&
          (row.isPostAuthor || (audience !== 'ONLY_ME' && author !== targetId)) && parentReady;
        if (ready) parents.add(comment.externalId);
        if (row.position === null && ['POSTED', 'OMITTED'].includes(row.state)) return row;
        const scheduleIssue = row.scheduleIssue ?? (row.delayMs !== null && !parentReady ? 'Bình luận cha chưa có vai để đăng.' : undefined);
        return { ...row, targetId: author, state: ready ? 'READY' as const : 'BLOCKED' as const,
          reason: overrides.has(row.authorKey) ? 'Vai do người duyệt chọn.' : row.reason,
          ...(scheduleIssue && { scheduleIssue }) };
      });
      const send = assignments.filter(row => row.state === 'READY');
      const requiresPartialApproval = assignments.some(row => row.state === 'BLOCKED') || source.scan?.status !== 'COMPLETE';
      if (!send.length || (requiresPartialApproval && !input.allowPartial)) {
        throw new ConflictException(!send.length ? 'Chưa có bình luận nào có thể lên lịch.' : 'Cần xác nhận các mục chưa thể đăng hoặc lượt quét chưa đầy đủ.');
      }
      for (const row of send) {
        const text = comments.get(row.commentId)!.text;
        const data = { rolePlanId: plan.id, rolePosition: row.position, scheduledAt: new Date(+now + row.delayMs!),
          authorTargetId: row.targetId, roleAuthorExternalId: eligible.get(row.targetId!), text,
          status: 'APPROVED' as const, autoAuthor: false, sendDetail: null, updatedAt: now };
        await t.publicationComment.upsert({
          where: { destinationId_sourceCommentId: { destinationId: targetId, sourceCommentId: row.commentId } },
          create: { ...data, destinationId: targetId, sourceCommentId: row.commentId }, update: data,
        });
      }
      await t.commentRolePlan.update({ where: { id: plan.id }, data: { status: 'APPROVED', approvedAt: now, updatedAt: now,
        result: json({ ...result, assignments }) } });
      await queueNextRoleComment(t, plan.id, now, 'schedule');
      await audit(t, { entityType: 'source_post', entityId: postId, action: 'comment_roles_approved', actor: actor.actor,
        at: now, data: { targetId, planId: plan.id, scheduled: send.length, blocked: assignments.filter(row => row.state === 'BLOCKED').length } });
      return { planId: plan.id, approvedAt: now, scheduled: send.length };
    }, 30_000);
  }

  @Post('stop')
  @Roles('operator')
  async stop(@Param('postId', ParseUUIDPipe) postId: string, @Param('targetId', ParseUUIDPipe) targetId: string,
    @Actor() actor: Principal) {
    return tx(this.db, async t => {
      await lockCommentPost(t, postId);
      const plan = await t.commentRolePlan.findUnique({ where: rolePlanKey(postId, targetId) });
      if (plan?.status !== 'APPROVED') throw new ConflictException('Không có lịch đã duyệt đang xử lý.');
      if (await t.publicationComment.findFirst({ where: { rolePlanId: plan.id, status: { in: [...activeReplayStatuses] } },
        select: { id: true } })) throw new ConflictException('Hãy hoàn tất hoặc đối chiếu lượt gửi đang xử lý rồi dừng lịch.');
      const now = this.clock.now();
      await t.publicationComment.updateMany({ where: { rolePlanId: plan.id, status: { in: ['APPROVED', 'FAILED'] } },
        data: { rolePlanId: null, rolePosition: null, roleAuthorExternalId: null, scheduledAt: null, status: 'DRAFT',
          sendDetail: null, updatedAt: now } });
      await t.commentRolePlan.update({ where: { id: plan.id }, data: { status: 'STOPPED', updatedAt: now } });
      await audit(t, { entityType: 'source_post', entityId: postId, action: 'comment_roles_stopped', actor: actor.actor,
        at: now, data: { targetId, planId: plan.id } });
      return { ok: true };
    });
  }
}
