import { setTimeout as wait } from 'node:timers/promises';
import { isConnectorError, type PublishSession } from '@seedingsys/connectors-core';
import { COMMENT_PUBLISH_RETRIES, COMMENT_QUEUE_MS, COMMENT_ROLE_PREPARE_MS, SUCCESS, type PublishSnapshot } from '@seedingsys/contracts';
import { accountResource, acquireLease, activeKillSwitch, advanceRoleCommentSchedule, assertLeaseHeld, audit, calendarForPublicationSlot,
  lockCommentPost, releaseLease, rolePlanKey, roleTimeUnavailable, tx, type Tx } from '@seedingsys/db';
import { commentReplayBody, facebookCommentId, facebookPostId, facebookPostLink, facebookUrl, RetryLaterError } from '@seedingsys/domain';
import type { BrowserCtx } from '../ctx';

export async function handleCommentPublish(ctx: BrowserCtx, { replayId, sendVersion, automatic }: { replayId: string; sendVersion: number; automatic?: boolean }, retryCount = 0) {
  const where = { id: replayId, sendVersion };
  const replay = await ctx.db.publicationComment.findFirst({ where: { ...where, status: 'QUEUED' }, include: {
    author: { include: { profile: { include: { workerNode: true } } } },
    source: { include: { post: true } },
  } });
  if (!replay) return;
  const { author, source, destinationId } = replay;
  const expiresAt = +replay.updatedAt + COMMENT_QUEUE_MS;
  const scheduledAt = replay.rolePlanId ? replay.scheduledAt : null;
  let session: PublishSession | undefined;
  let lease: Awaited<ReturnType<typeof acquireLease>> = null;
  let submittedAt: Date | undefined;
  try {
    if (+ctx.clock.now() >= expiresAt) throw new Error('Hết thời gian chờ worker. Có thể gửi lại.');
    if (replay.rolePlanId && (!scheduledAt || +scheduledAt - +ctx.clock.now() > COMMENT_ROLE_PREPARE_MS)) {
      throw new Error('Bình luận chưa đến giờ theo lịch đã duyệt.');
    }
    if (replay.rolePlanId && (!source.postedAt || !source.postedAtExact)) throw new Error(roleTimeUnavailable);
    if (author?.profile?.workerNode && author.profile.workerNode.name !== ctx.actor) {
      throw new RetryLaterError('Chờ worker quản lý hồ sơ bình luận.');
    }
    if (!author?.enabled || author.connector !== 'fb-web' || !author.profile || source.post.archivedAt) {
      throw new Error('Bài nguồn hoặc hồ sơ đăng bình luận hiện không khả dụng.');
    }
    if (replay.rolePlanId && replay.roleAuthorExternalId !== author.externalId) {
      throw new Error('Tài khoản Facebook đã thay đổi kể từ khi duyệt vai bình luận.');
    }
    const publication = await ctx.db.publication.findUnique({ where: { targetId_sourcePostId: { targetId: destinationId, sourcePostId: source.sourcePostId } },
      include: { target: true, variant: { select: { snapshot: true } } } });
    const destination = facebookPostLink(publication?.permalink);
    if (!destination || !publication || !SUCCESS.includes(publication.status) || !publication.target.enabled) {
      throw new Error('Bài đích chưa được xác nhận hoặc không còn khả dụng.');
    }
    if (automatic && (await calendarForPublicationSlot(ctx.db, publication.slotId))?.stoppedAt) {
      throw new Error('Lịch đăng đã dừng.');
    }
    const { url: post, id: postId } = destination;
    const snapshot = publication.variant.snapshot as PublishSnapshot | null;
    const audience = snapshot?.audience ?? publication.target.audience;
    if (author.id !== destinationId && (audience === 'ONLY_ME' || automatic && audience !== 'PUBLIC')) {
      throw new Error('Đối tượng xem của bài đích yêu cầu dùng hồ sơ đã đăng bài để bình luận.');
    }
    const parent = source.parentExternalId ? await ctx.db.publicationComment.findFirst({
      where: { destinationId, source: { externalId: source.parentExternalId, sourcePostId: source.sourcePostId } },
    }) : null;
    // Sent together with its parent: wait (through queue retries) until the parent is on the destination post.
    if (parent && (parent.status === 'QUEUED' || parent.status === 'SENDING')) throw new RetryLaterError('Chờ bình luận cha đăng xong.');
    if (source.parentExternalId && parent?.status !== 'POSTED') {
      throw new Error(parent?.status === 'OMITTED' ? 'Bình luận cha đã được bỏ qua trên bài đích nên phản hồi này không có chỗ để đăng.'
        : 'Bình luận cha chưa đăng được trên bài đích. Gửi lại bình luận cha trước.');
    }
    const parentUrl = parent ? facebookUrl(parent.permalink) : null;
    // A parent recorded from a pasted link may carry encoded ids; the connector's receipt uses digits.
    const parentId = facebookCommentId(parentUrl?.searchParams.get('reply_comment_id') ?? parentUrl?.searchParams.get('comment_id')) ?? undefined;
    const parentRootId = facebookCommentId(parentUrl?.searchParams.get('comment_id'));
    if (source.parentExternalId && (!parentId || !parentRootId || !parentUrl || facebookPostId(parentUrl) !== postId)) {
      throw new Error('Chờ bình luận cha được đăng và có liên kết trên bài đích.');
    }
    const paused = (db: Tx = ctx.db) => Promise.all([...new Set([author.id, destinationId])].map(targetId =>
      activeKillSwitch(db, { sourceId: source.post.sourceId, targetId, connector: 'fb-web' }))).then(results => results.some(Boolean));
    if (await paused()) throw new Error('Đang tạm dừng đăng trên hồ sơ Facebook.');
    lease = await acquireLease(ctx.db, { resource: accountResource(author.id), holder: ctx.workerId + ':comment-publish',
      ttlMs: 240_000, now: ctx.clock.now(), purpose: 'comment-publish' });
    if (!lease) throw new RetryLaterError('Hồ sơ đang bận. Bình luận sẽ chờ.');
    const connector = ctx.registry.publisher(author.connector);
    session = await connector.openSession({ ...author, profileDir: author.profile.profileDir });
    if (!session.postComment || await session.sessionState() !== 'OK' || !(await session.checkIdentity(author.externalId)).ok) {
      throw new Error('Hồ sơ Facebook chưa sẵn sàng hoặc đang đăng nhập sai tài khoản.');
    }
    if (parentRootId) {
      post.searchParams.set('comment_id', parentRootId);
      if (parentId && parentId !== parentRootId) post.searchParams.set('reply_comment_id', parentId);
    }
    const text = replay.rolePlanId ? replay.text : commentReplayBody(replay.text, source.text);
    if (!text.trim()) throw new Error('Bình luận trống.');
    const result = await session.postComment({ post, parentId, text }, async () => {
      const remaining = scheduledAt ? +scheduledAt - +ctx.clock.now() : 0;
      if (remaining > 0) await wait(Math.min(remaining, COMMENT_ROLE_PREPARE_MS));
      await tx(ctx.db, async t => {
        const calendar = automatic ? await calendarForPublicationSlot(t, publication.slotId) : null;
        if (calendar?.stoppedAt) throw new Error('Lịch đăng đã dừng.');
        const [current] = await t.$queryRaw<Array<{ archived_at: Date | null }>>`SELECT archived_at FROM source_posts WHERE id=${source.sourcePostId}::uuid FOR SHARE`;
        const now = ctx.clock.now();
        if (scheduledAt && +now < +scheduledAt) throw new RetryLaterError('Chờ đến giờ gửi bình luận theo lịch đã duyệt.');
        if (+now >= expiresAt || !current || current.archived_at || !await assertLeaseHeld(t, lease!, now, 30_000)) {
          throw new Error('Bài nguồn hoặc phiên đăng không còn hiệu lực.');
        }
        if (await paused(t)) throw new Error('Đăng bình luận vừa được tạm dừng.');
        if (automatic && await t.commentRolePlan.findUnique({
          where: rolePlanKey(source.sourcePostId, destinationId), select: { id: true },
        })) throw new Error('Bài đích đã chuyển sang lịch phân vai bình luận.');
        const valid = await t.publication.findFirst({ where: { id: publication.id, permalink: publication.permalink,
          ...(automatic && { slotId: publication.slotId }), status: { in: [...SUCCESS] }, target: { enabled: true } }, select: { id: true } });
        const authorReady = await t.targetAccount.findFirst({ where: { id: author.id, enabled: true, connector: author.connector,
          externalId: author.externalId, profile: { is: { id: author.profile!.id, profileDir: author.profile!.profileDir,
            workerNodeId: author.profile!.workerNodeId } } }, select: { id: true } });
        const autoSource = automatic ? await t.source.findFirst({ where: {
          id: source.post.sourceId, publishComments: true,
          mappings: { some: { targetId: destinationId, enabled: true } },
        }, select: { enabled: true } }) : null;
        let autoEnabled = !automatic || !!autoSource?.enabled;
        if (automatic && autoSource && !autoEnabled && calendar) {
          const scan = await t.commentScan.findFirst({ where: { sourcePostId: source.sourcePostId },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { status: true } });
          autoEnabled = scan?.status === 'COMPLETE';
        }
        if (!valid || !authorReady || !autoEnabled) throw new Error('Bài đích, hồ sơ đăng hoặc cấu hình vừa thay đổi.');
        const changed = await t.publicationComment.updateMany({ where: { ...where, status: 'QUEUED' }, data: {
          status: 'SENDING', text, updatedAt: now,
        } });
        if (!changed.count) throw new Error('Lượt gửi đã thay đổi.');
      });
      submittedAt = ctx.clock.now();
    });
    const receipt = facebookUrl(result?.permalink);
    const receiptRoot = facebookCommentId(receipt?.searchParams.get('comment_id'));
    const receiptReply = facebookCommentId(receipt?.searchParams.get('reply_comment_id'));
    const sentAt = submittedAt;
    if (!sentAt || !result || !receipt || facebookPostId(receipt) !== postId || !/^[A-Za-z0-9_:-]{1,150}$/.test(result.externalId) ||
      !receiptRoot || (receiptReply ?? receiptRoot) !== facebookCommentId(result.externalId) ||
      (parentRootId ? receiptRoot !== parentRootId || !receiptReply || receiptReply === parentId : !!receiptReply)) {
      throw new Error('Chưa xác minh được liên kết bình luận.');
    }
    await tx(ctx.db, async t => {
      if (replay.rolePlanId) await lockCommentPost(t, source.sourcePostId);
      const now = ctx.clock.now();
      const changed = await t.publicationComment.updateMany({ where: { ...where, status: 'SENDING' },
        data: { status: 'POSTED', ...result, sendDetail: null, updatedAt: now } });
      if (!changed.count) return;
      await audit(t, { entityType: 'source_post', entityId: source.sourcePostId, actor: ctx.actor,
        action: 'comment_published', at: now,
        data: { replayId, authorTargetId: author.id, destinationId, submittedAt: sentAt.toISOString() } });
      if (replay.rolePlanId) await advanceRoleCommentSchedule(t, { ...replay, rolePlanId: replay.rolePlanId }, sentAt, now);
    });
  } catch (err) {
    if (!submittedAt && err instanceof RetryLaterError && retryCount < COMMENT_PUBLISH_RETRIES) throw err;
    const uncertain = !!submittedAt || (isConnectorError(err) && err.sideEffectPossible);
    const detail = uncertain ? 'Chưa xác minh được kết quả. Mở bài đích để đối chiếu và ghi nhận liên kết.'
      : (err instanceof Error ? err.message : 'Không chuẩn bị được bình luận.').slice(0, 350);
    await ctx.db.publicationComment.updateMany({ where: { ...where, status: submittedAt ? 'SENDING' : 'QUEUED' },
      data: { status: uncertain ? 'UNKNOWN' : 'FAILED', sendDetail: detail, updatedAt: ctx.clock.now() } });
  } finally {
    try {
      await session?.close();
    } finally {
      if (lease) await releaseLease(ctx.db, lease, ctx.clock.now());
    }
  }
}
