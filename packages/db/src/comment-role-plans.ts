import { COMMENT_ROLE_PREPARE_MS, Q } from '@seedingsys/contracts';
import { facebookSourceUrl, hashObject } from '@seedingsys/domain';
import { enqueue } from './outbox';
import type { Q as Reader, Tx } from './index';

export const rolePlanKey = (sourcePostId: string, destinationId: string) =>
  ({ sourcePostId_destinationId: { sourcePostId, destinationId } });

export const roleTargetFilter = { enabled: true, connector: 'fb-web', profile: { isNot: null } } as const;
export const roleTargetFields = { id: true, code: true, name: true } as const;
export const activeReplayStatuses = ['QUEUED', 'SENDING', 'UNKNOWN'] as const;
export const roleTimeUnavailable = 'Chưa có thời điểm gốc chính xác. Hãy quét lại và phân vai lại.';

export async function lockCommentPost(t: Tx, postId: string) {
  await t.$queryRaw`SELECT id FROM source_posts WHERE id=${postId}::uuid FOR UPDATE`;
}

export async function readCommentRoleSource(db: Reader, postId: string, destinationId: string) {
  const post = await db.sourcePost.findUnique({ where: { id: postId }, select: {
    sourceId: true, archivedAt: true, latestRevisionId: true, isShared: true,
    source: { select: { externalRef: true } },
  } });
  if (!post || post.archivedAt) return null;
  const [revision, comments, scan] = await Promise.all([
    post.latestRevisionId ? db.sourcePostRevision.findUnique({ where: { id: post.latestRevisionId }, select: { text: true } }) : null,
    db.sourceComment.findMany({ where: { sourcePostId: postId }, orderBy: [{ position: 'asc' }, { id: 'asc' }],
      select: { id: true, externalId: true, parentExternalId: true, authorName: true, authorExternalId: true, authorProfileUrl: true,
        isPostAuthor: true, text: true, postedAt: true, postedAtExact: true, position: true,
        replays: { where: { destinationId }, select: { status: true, permalink: true, authorTargetId: true } } } }),
    db.commentScan.findFirst({ where: { sourcePostId: postId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, status: true, detail: true } }),
  ]);
  const snapshot = {
    revisionId: post.latestRevisionId, sourceRef: post.source.externalRef, isShared: post.isShared,
    comments: comments.map(({ postedAt, replays: [replay], ...comment }) => ({
      ...comment, postedAt: postedAt?.toISOString() ?? null,
      settled: replay?.status === 'POSTED' || replay?.status === 'OMITTED' ? replay : null,
    })),
  };
  return { post, caption: revision?.text ?? '', comments, scan, fingerprint: hashObject(snapshot),
    legacyFingerprint: hashObject({ ...snapshot, scan }) };
}

type RoleSource = NonNullable<Awaited<ReturnType<typeof readCommentRoleSource>>>;
export type RoleSourceComment = RoleSource['comments'][number];

function profileKey(value: string | null): string | null {
  if (!value) return null;
  if (/^\d+$/.test(value)) return value;
  const url = facebookSourceUrl(value);
  return url && (url.searchParams.get('id') ?? url.pathname.match(/\/people\/[^/]+\/(\d+)$/)?.[1] ?? url.pathname.toLowerCase());
}

export function isOriginalPostAuthor(comment: RoleSourceComment, post: RoleSource['post']) {
  if (comment.isPostAuthor !== null) return comment.isPostAuthor;
  const source = !post.isShared && profileKey(post.source.externalRef);
  return !!source && (source === profileKey(comment.authorExternalId) || source === profileKey(comment.authorProfileUrl));
}

export function commentAuthorKey(comment: RoleSourceComment) {
  const identity = profileKey(comment.authorExternalId) ?? profileKey(comment.authorProfileUrl);
  const name = comment.authorName?.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
  return identity ? `profile:${identity}` : name ? `name:${name}` : `comment:${comment.id}`;
}

/** Called with the source post locked. An unresolved predecessor always holds the rest of the plan. */
export async function queueNextRoleComment(t: Tx, rolePlanId: string, now: Date, mode: 'due' | 'schedule' | 'prepare' = 'due') {
  const plan = await t.commentRolePlan.findFirst({ where: { id: rolePlanId, status: 'APPROVED', source: { archivedAt: null } } });
  if (!plan) return false;
  const next = await t.publicationComment.findFirst({
    where: { rolePlanId, status: { notIn: ['POSTED', 'OMITTED'] } },
    orderBy: [{ rolePosition: 'asc' }, { id: 'asc' }],
    include: { source: { select: { parentExternalId: true, postedAt: true, postedAtExact: true } } },
  });
  if (!next) {
    await t.commentRolePlan.update({ where: { id: rolePlanId }, data: { status: 'DONE', updatedAt: now } });
    return false;
  }
  if (next.status !== 'APPROVED' || !next.scheduledAt) return false;
  if (!next.source.postedAt || !next.source.postedAtExact) {
    await t.publicationComment.updateMany({ where: { id: next.id, status: 'APPROVED' },
      data: { status: 'FAILED', sendDetail: roleTimeUnavailable, updatedAt: now } });
    return false;
  }
  if (+next.scheduledAt > +now) {
    const prepareAt = +next.scheduledAt - COMMENT_ROLE_PREPARE_MS;
    if (mode === 'schedule') {
      await enqueue(t, Q.CommentRoleDue, { planId: rolePlanId }, { startAfter: new Date(Math.max(+now, prepareAt)) });
    }
    if (mode !== 'prepare' || prepareAt > +now) return false;
  }
  if (next.source.parentExternalId) {
    const parent = await t.publicationComment.findFirst({ where: { destinationId: plan.destinationId, status: 'POSTED', permalink: { not: null },
      source: { sourcePostId: plan.sourcePostId, externalId: next.source.parentExternalId } }, select: { permalink: true } });
    if (!parent?.permalink) return false;
  }
  const changed = await t.publicationComment.updateMany({ where: { id: next.id, status: 'APPROVED', sendVersion: next.sendVersion },
    data: { status: 'QUEUED', sendVersion: { increment: 1 }, sendDetail: null, updatedAt: now } });
  if (!changed.count) return false;
  await enqueue(t, Q.CommentPublish, { replayId: next.id, sendVersion: next.sendVersion + 1 });
  return true;
}

/** Advance after a verified send. Shift the remaining list by the actual delay, once, under the same lock. */
export async function advanceRoleCommentSchedule(t: Tx, sent: {
  rolePlanId: string; rolePosition: number | null; scheduledAt: Date | null;
}, sentAt: Date, now: Date) {
  const delayMs = sent.scheduledAt ? +sentAt - +sent.scheduledAt : 0;
  if (delayMs > 0 && sent.rolePosition !== null) {
    await t.$executeRaw`
      UPDATE publication_comments
      SET scheduled_at=scheduled_at + (${delayMs}::double precision * interval '1 millisecond'), updated_at=${now}
      WHERE role_plan_id=${sent.rolePlanId}::uuid AND role_position>${sent.rolePosition}
      AND status='APPROVED' AND scheduled_at IS NOT NULL`;
  }
  await queueNextRoleComment(t, sent.rolePlanId, now, 'schedule');
}
