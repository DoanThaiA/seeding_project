import { lockCommentPost, queueNextRoleComment, tx } from '@seedingsys/db';
import type { CoreCtx } from '../ctx';

export async function dispatchDueRoleComment({ db, clock }: CoreCtx, planId: string) {
  const plan = await db.commentRolePlan.findUnique({ where: { id: planId }, select: { sourcePostId: true } });
  if (!plan) return false;
  return tx(db, async t => {
    await lockCommentPost(t, plan.sourcePostId);
    return queueNextRoleComment(t, planId, clock.now(), 'prepare');
  });
}

export async function dispatchCommentRolePlans({ db, clock }: CoreCtx) {
  const now = clock.now();
  const candidates = await db.$queryRaw<Array<{ id: string; postId: string }>>`
    SELECT p.id, p.source_post_id AS "postId"
    FROM comment_role_plans p
    JOIN source_posts s ON s.id=p.source_post_id AND s.archived_at IS NULL
    LEFT JOIN LATERAL (
      SELECT status, scheduled_at FROM publication_comments
      WHERE role_plan_id=p.id AND status NOT IN ('POSTED','OMITTED')
      ORDER BY role_position, id LIMIT 1
    ) next ON true
    WHERE p.status='APPROVED' AND (next.status IS NULL OR (next.status='APPROVED' AND next.scheduled_at<=${now}))
    ORDER BY p.approved_at, p.id LIMIT 50`;
  let queued = 0;
  for (const plan of candidates) {
    if (await tx(db, async t => {
      await lockCommentPost(t, plan.postId);
      return queueNextRoleComment(t, plan.id, now);
    })) queued++;
  }
  return queued;
}
