import { COMMENT_GENERATION_MS, COMMENT_PREVIEW_KIND, CommentPostSnapshot, GeneratedCommentDraft } from '@seedingsys/contracts';
import { json } from '@seedingsys/db';
import { LlmBudgetExceededError, LlmRateLimitError, LlmRefusalError, LlmUnavailableError } from '@seedingsys/llm';
import type { CoreCtx } from '../ctx';
import { loadCommentPersonas } from './comment-personas';

export async function handleCommentScriptGeneration({ db, clock, llm, log }: CoreCtx, id: string, retryCount = 0) {
  if (retryCount) {
    await db.commentScriptGeneration.updateMany({ where: { id, status: 'RUNNING' },
      data: { status: 'FAILED', error: 'Lượt tạo bằng AI bị gián đoạn. Bạn có thể thử lại.' } });
  }
  const claimed = await db.commentScriptGeneration.updateMany({ where: { id, status: 'QUEUED' }, data: { status: 'RUNNING' } });
  if (!claimed.count) return;
  const finish = (data: { status: string; error?: string; result?: ReturnType<typeof json> }) =>
    db.commentScriptGeneration.updateMany({ where: { id, status: 'RUNNING' }, data });
  try {
    const generation = await db.commentScriptGeneration.findUniqueOrThrow({ where: { id }, include: { preview: true } });
    if (+clock.now() - +generation.createdAt >= COMMENT_GENERATION_MS) {
      await finish({ status: 'FAILED', error: 'Lượt tạo kịch bản đã hết thời gian.' });
      return;
    }
    const { preview, request } = generation;
    const post = CommentPostSnapshot.safeParse(preview.results).data;
    if (!post || preview.kind !== COMMENT_PREVIEW_KIND || preview.status !== 'DONE') {
      await finish({ status: 'FAILED', error: 'Hãy lấy lại nội dung bài Facebook.' });
      return;
    }
    const { targets, personas } = await loadCommentPersonas(db);
    if (!targets.length) {
      await finish({ status: 'FAILED', error: 'Cần ít nhất một hồ sơ B đang bật và đã cấu hình phiên Facebook.' });
      return;
    }
    const output = await llm.planComments({ request,
      post: { caption: post.caption, author: post.author, images: post.images }, personas }, id);
    const targetIds = new Map(targets.map(target => [target.code, target.id]));
    const draft = GeneratedCommentDraft.safeParse({ name: output.name,
      steps: output.steps.map(step => ({ targetId: targetIds.get(step.persona), text: step.text, replyTo: step.replyTo })) }).data;
    if (!draft || draft.steps.some((step, index) => step.replyTo !== null && step.replyTo >= index) ||
      new Set(draft.steps.map(step => step.text.normalize('NFC').replace(/\s+/g, ' ').toLowerCase())).size !== draft.steps.length) {
      await finish({ status: 'FAILED', error: 'AI trả về nhân vật, nội dung hoặc nhánh trả lời không hợp lệ. Hãy thử tạo lại.' });
      return;
    }
    await finish({ status: 'DONE', result: json(draft) });
  } catch (error) {
    const message = error instanceof LlmBudgetExceededError ? 'Đã hết ngân sách AI hôm nay.'
      : error instanceof LlmRefusalError ? 'AI từ chối yêu cầu này. Hãy điều chỉnh yêu cầu hoặc soạn thủ công.'
      : error instanceof LlmUnavailableError ? 'Worker-core chưa được cấu hình LLM thật.'
      : error instanceof LlmRateLimitError ? 'AI đang hết lượt gọi (key Cohere trial: 20 lượt/phút, 1.000 lượt/tháng). Thử lại sau ít phút.'
      : 'AI chưa tạo được bản nháp. Kiểm tra kết nối AI (Claude/Cohere) trên worker-core hoặc thử lại.';
    log.warn({ generationId: id, errorType: error instanceof Error ? error.name : 'Unknown' }, 'comment script generation failed');
    await finish({ status: 'FAILED', error: message });
  }
}
