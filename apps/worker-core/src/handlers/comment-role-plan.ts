import { COMMENT_ROLE_PLAN_MS, type CommentRoleAssignment, type CommentRoleResult, type PublishSnapshot } from '@seedingsys/contracts';
import { commentAuthorKey, isOriginalPostAuthor, json, readCommentRoleSource, type RoleSourceComment } from '@seedingsys/db';
import { CommentRoleSuggestionsSchema, LlmBudgetExceededError, LlmUnavailableError, type CommentRoleSuggestions } from '@seedingsys/llm';
import type { CoreCtx } from '../ctx';
import { loadCommentPersonas } from './comment-personas';

function orderedComments(comments: RoleSourceComment[]) {
  const byId = new Map(comments.map(comment => [comment.externalId, comment]));
  const time = (row: RoleSourceComment) => row.postedAtExact && row.postedAt ? +row.postedAt : Infinity;
  const byTime = [...comments].sort((a, b) => time(a) - time(b) || a.position - b.position);
  const seen = new Set<string>();
  const ordered: RoleSourceComment[] = [];
  for (const comment of byTime) {
    const chain: RoleSourceComment[] = [];
    const visiting = new Set<string>();
    let current: RoleSourceComment | undefined = comment;
    while (current && !seen.has(current.externalId) && !visiting.has(current.externalId)) {
      chain.push(current);
      visiting.add(current.externalId);
      const parent: RoleSourceComment | undefined = current.parentExternalId ? byId.get(current.parentExternalId) : undefined;
      current = parent && time(parent) === time(comment) ? parent : undefined;
    }
    for (const item of chain.reverse()) {
      seen.add(item.externalId);
      ordered.push(item);
    }
  }
  return ordered;
}

export async function handleCommentRolePlan({ db, clock, llm, log }: CoreCtx,
  { planId, requestedAt }: { planId: string; requestedAt: string }, retryCount = 0) {
  const where = { id: planId, createdAt: new Date(requestedAt) };
  if (retryCount) {
    await db.commentRolePlan.updateMany({ where: { ...where, status: 'RUNNING' },
      data: { status: 'FAILED', error: 'Lượt phân vai bị gián đoạn. Hãy phân vai lại.', updatedAt: clock.now() } });
  }
  const startedAt = clock.now();
  const claimed = await db.commentRolePlan.updateMany({ where: { ...where, status: 'QUEUED' },
    data: { status: 'RUNNING', updatedAt: startedAt } });
  if (!claimed.count) return;
  const finish = (data: { status: string; error?: string; sourceHash?: string; result?: ReturnType<typeof json> }) =>
    db.commentRolePlan.updateMany({ where: { ...where, status: 'RUNNING', updatedAt: startedAt },
      data: { ...data, updatedAt: clock.now() } });
  try {
    if (+startedAt - +where.createdAt >= COMMENT_ROLE_PLAN_MS) {
      await finish({ status: 'FAILED', error: 'Lượt phân vai đã hết thời gian chờ.' });
      return;
    }
    const plan = await db.commentRolePlan.findUniqueOrThrow({ where: { id: planId } });
    const { sourcePostId, destinationId } = plan;
    const [source, publication, destination] = await Promise.all([
      readCommentRoleSource(db, sourcePostId, destinationId),
      db.publication.findUnique({ where: { targetId_sourcePostId: { targetId: destinationId, sourcePostId } },
        select: { variant: { select: { snapshot: true } } } }),
      db.targetAccount.findUniqueOrThrow({ where: { id: destinationId }, select: { audience: true } }),
    ]);
    if (!source?.comments.length) {
      await finish({ status: 'FAILED', error: 'Chưa có bình luận đã lưu để phân vai.' });
      return;
    }
    const audience = (publication?.variant.snapshot as PublishSnapshot | null)?.audience ?? destination.audience;
    const all = orderedComments(source.comments);
    const owners = new Set(all.filter(row => isOriginalPostAuthor(row, source.post))
      .map(commentAuthorKey).filter(key => key.startsWith('profile:')));
    const ownerFor = (row: RoleSourceComment) => isOriginalPostAuthor(row, source.post) || owners.has(commentAuthorKey(row));
    const distinct = new Map<string, { key: string; name: string | null; examples: string[] }>();
    const prior = new Map<string, boolean>();
    const assignments: CommentRoleAssignment[] = [];
    const originalStart = all.find(row => row.postedAtExact && row.postedAt)?.postedAt;
    for (const row of all) {
      const [replay] = row.replays;
      const isPostAuthor = ownerFor(row);
      const authorKey = isPostAuthor ? 'post-author' : commentAuthorKey(row);
      const body = row.text;
      const parentAvailable = !row.parentExternalId || prior.get(row.parentExternalId) === true;
      const position = assignments.length;
      const assignment: CommentRoleAssignment = { commentId: row.id, authorKey, isPostAuthor,
        targetId: null, gender: 'UNKNOWN', position: null, delayMs: null, state: 'BLOCKED', reason: '' };
      if (replay?.status === 'POSTED' || replay?.status === 'OMITTED') {
        assignment.state = replay.status;
        assignment.targetId = replay.authorTargetId;
        assignment.reason = replay.status === 'POSTED' ? 'Đã có lượt đăng được ghi nhận.' : 'Đã bỏ qua ở lượt trước.';
      } else if (!body.trim()) {
        assignment.reason = 'Không có nội dung chữ để đăng bằng luồng này.';
      } else {
        assignment.position = position;
        if (!row.postedAtExact || !row.postedAt || !originalStart) {
          assignment.scheduleIssue = 'Chưa có thời điểm gốc chính xác. Hãy quét lại bình luận.';
        } else if (!parentAvailable) {
          assignment.scheduleIssue = 'Cần có bình luận cha với lịch hợp lệ hoặc đã xác minh trên bài đích.';
        } else {
          assignment.delayMs = +row.postedAt - +originalStart;
        }
        if (isPostAuthor) {
          assignment.targetId = destinationId;
          assignment.reason = 'Tác giả bài gốc được gán cho hồ sơ B đăng bài đích.';
          if (assignment.delayMs !== null) assignment.state = 'READY';
        } else {
          const group = distinct.get(authorKey) ?? { key: `g${distinct.size}`, name: row.authorName, examples: [] };
          group.name ??= row.authorName;
          if (group.examples.length < 5) group.examples.push(body.slice(0, 500));
          distinct.set(authorKey, group);
        }
      }
      prior.set(row.externalId, assignment.delayMs !== null || (replay?.status === 'POSTED' && !!replay.permalink));
      assignments.push(assignment);
    }

    const suggestions = new Map<string, CommentRoleSuggestions['assignments'][number]>();
    const groups = [...distinct.values()];
    const usable = groups.length && audience !== 'ONLY_ME' ? await loadCommentPersonas(db) : null;
    const personas = usable?.personas.filter(persona => usable.targets.some(target =>
      target.code === persona.code && target.id !== destinationId)) ?? [];
    const targetByCode = new Map(usable?.targets.map(target => [target.code, target.id]) ?? []);
    const candidateByCode = new Map(personas.map(persona => [persona.code, persona]));
    for (let i = 0; personas.length && i < groups.length; i += 12) {
      const commenters = groups.slice(i, i + 12);
      const validKeys = new Set(commenters.map(group => group.key));
      const output = CommentRoleSuggestionsSchema.parse(await llm.assignCommentRoles({ caption: source.caption.slice(0, 8000), commenters, personas }, planId));
      for (const suggestion of output.assignments) {
        if (!validKeys.delete(suggestion.key)) throw new Error('Unexpected commenter in role response');
        if (suggestion.targetCode && !candidateByCode.has(suggestion.targetCode)) throw new Error('Unexpected target in role response');
        suggestions.set(suggestion.key, suggestion);
      }
      if (validKeys.size) throw new Error('Incomplete role response');
    }
    for (const assignment of assignments) {
      if (assignment.isPostAuthor || assignment.position === null) continue;
      const group = distinct.get(assignment.authorKey);
      const suggestion = group && suggestions.get(group.key);
      const targetCode = suggestion?.targetCode;
      const profileGender = targetCode ? candidateByCode.get(targetCode)?.profile?.gender : null;
      const mismatch = profileGender && profileGender !== 'UNKNOWN' && suggestion && suggestion.gender !== 'UNKNOWN' && profileGender !== suggestion.gender;
      assignment.gender = suggestion?.gender ?? 'UNKNOWN';
      assignment.targetId = targetCode && !mismatch ? targetByCode.get(targetCode) ?? null : null;
      assignment.state = assignment.targetId && assignment.delayMs !== null ? 'READY' : 'BLOCKED';
      assignment.reason = mismatch ? 'Giới tính ước đoán chưa khớp với thông tin hồ sơ B.'
        : suggestion?.reason.trim().slice(0, 500) || (audience === 'ONLY_ME'
          ? 'Bài đích chỉ hiển thị cho tác giả.' : 'Cần thêm hồ sơ B phù hợp hoặc chọn vai thủ công.');
    }
    const result: CommentRoleResult = { assignments, model: suggestions.size ? llm.modelId : null };
    await finish({ status: 'READY', sourceHash: source.fingerprint, result: json(result) });
  } catch (error) {
    log.warn({ planId, errorType: error instanceof Error ? error.name : 'Unknown' }, 'comment role planning failed');
    await finish({ status: 'FAILED', error: error instanceof LlmBudgetExceededError ? 'Đã hết ngân sách AI hôm nay.'
      : error instanceof LlmUnavailableError ? 'Worker-core chưa được cấu hình LLM để phân vai.'
      : 'AI chưa trả được bản phân vai hợp lệ. Hãy thử lại.' });
  }
}
