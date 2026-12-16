import { describe, expect, it } from 'vitest';
import { CohereEditor, cohereSchema } from './cohere';
import { COMMENT_PLAN_REMINDER } from './prompts';
import { createEditor } from './index';
import { CommentPlanSchema, LlmRateLimitError, type CommentPlanInput } from './types';

type Call = { url: string; body: Record<string, any>; auth: string | null };

function fakeCohere(replies: Array<{ status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get('authorization') });
    const reply = replies.shift() ?? { status: 500, body: { message: 'no reply queued' } };
    return new Response(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const answer = (value: unknown, finish = 'COMPLETE') => ({
  body: { finish_reason: finish, message: { role: 'assistant', content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] },
    usage: { billed_units: { input_tokens: 5, output_tokens: 40 }, tokens: { input_tokens: 120, output_tokens: 40 } } },
});

const plan = { name: 'Kịch bản thử', steps: [
  { persona: 'B1', text: 'Bài viết hay quá, cho mình hỏi thêm về giờ làm nhé.', replyTo: null },
  { persona: 'B2', text: 'Mình cũng đang quan tâm vị trí này.', replyTo: 0 },
] };

const input: CommentPlanInput = {
  request: 'Viết 2 bình luận hỏi thêm thông tin tuyển dụng',
  post: { caption: 'Tuyển quản đốc xưởng nhựa', author: 'Phan Mai Thi', images: [{ mime: 'image/png', data: 'AAAA' }] },
  personas: [{ code: 'B1', name: 'An', bio: null, intro: [], posts: [], profile: null },
    { code: 'B2', name: 'Bình', bio: null, intro: [], posts: [], profile: null }],
};

describe('CohereEditor', () => {
  it('asks Command A for schema-shaped JSON and returns the validated comment plan with usage', async () => {
    const api = fakeCohere([answer(plan)]);
    const editor = new CohereEditor('command-a-03-2025', { apiKey: 'trial-key', maxTokens: 8000, fetch: api.fetch });
    const { output, usage } = await editor.planComments(input);
    expect(output).toEqual(plan);
    expect(usage).toEqual([{ inputTokens: 120, outputTokens: 40, modelId: 'command-a-03-2025' }]);
    const [{ url, body, auth }] = api.calls;
    expect(url).toBe('https://api.cohere.com/v2/chat');
    expect(auth).toBe('Bearer trial-key');
    expect(body).toMatchObject({ model: 'command-a-03-2025', stream: false, max_tokens: 8000,
      response_format: { type: 'json_object', json_schema: { type: 'object', required: ['name', 'steps'] } } });
    expect(body.messages[0]).toMatchObject({ role: 'system' });
    expect(body.messages[0].content).toContain('Reply with one JSON object only');
    // A text-only model gets the caption and the image count, not the image itself.
    expect(typeof body.messages[1].content).toBe('string');
    const [json, reminder] = body.messages[1].content.split('\n\n');
    expect(JSON.parse(json).post).toEqual({ caption: input.post.caption, author: input.post.author, imageCount: 1 });
    // The no-invented-facts rule is restated after the data, where Command A follows it.
    expect(reminder).toBe(COMMENT_PLAN_REMINDER.split('\n\n')[0]);
  });

  it('sends the post photos to a vision model as data URLs', async () => {
    const api = fakeCohere([answer(plan)]);
    await new CohereEditor('command-a-plus-05-2026', { apiKey: 'k', maxTokens: 8000, fetch: api.fetch }).planComments(input);
    expect(api.calls[0].body.messages[1].content).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      { type: 'text', text: expect.stringContaining('"imageCount":1') },
    ]);
  });

  it('falls back to plain JSON mode when Cohere rejects the schema, and strips a code fence', async () => {
    const api = fakeCohere([{ status: 400, body: { message: 'invalid json_schema' } }, answer('```json\n' + JSON.stringify(plan) + '\n```')]);
    const { output } = await new CohereEditor('command-a-vision-07-2025', { apiKey: 'k', maxTokens: 8000, fetch: api.fetch }).planComments(input);
    expect(output).toEqual(plan);
    expect(api.calls.map(call => call.body.response_format)).toEqual([
      expect.objectContaining({ type: 'json_object', json_schema: expect.any(Object) }), { type: 'json_object' }]);
  });

  it('retries a busy trial key and then reports the rate limit', async () => {
    const busy = { status: 429, body: { message: 'trial key limit' } };
    const api = fakeCohere([busy, answer(plan)]);
    const editor = new CohereEditor('command-a-03-2025', { apiKey: 'k', maxTokens: 8000, fetch: api.fetch, retryDelayMs: 1 });
    expect((await editor.planComments(input)).output).toEqual(plan);
    const exhausted = fakeCohere([busy, busy, busy]);
    await expect(new CohereEditor('command-a-03-2025', { apiKey: 'k', maxTokens: 8000, fetch: exhausted.fetch, retryDelayMs: 1 })
      .planComments(input)).rejects.toBeInstanceOf(LlmRateLimitError);
    expect(exhausted.calls).toHaveLength(3);
  });

  it('rejects cut-off, non-JSON and off-schema answers instead of saving them', async () => {
    const run = (reply: ReturnType<typeof answer>) =>
      new CohereEditor('command-a-03-2025', { apiKey: 'k', maxTokens: 8000, fetch: fakeCohere([reply]).fetch }).planComments(input);
    await expect(run(answer(plan, 'MAX_TOKENS'))).rejects.toThrow(/MAX_TOKENS/);
    await expect(run(answer('Đây là kịch bản của bạn'))).rejects.toThrow(/not JSON/);
    await expect(run(answer({ name: 'x', steps: [{ persona: 'B1', text: 'hi' }] }))).rejects.toThrow(/schema/);
  });

  it('builds a Cohere-safe schema and is selected by LLM_MODE=cohere', () => {
    const schema = JSON.stringify(cohereSchema(CommentPlanSchema));
    for (const key of ['$schema', 'minimum', 'maximum', 'minItems', 'maxItems']) expect(schema).not.toContain(`"${key}"`);
    const cfg = { LLM_MODE: 'cohere' as const, LLM_EDITOR_MODEL: 'claude-opus-5-5', LLM_MAX_OUTPUT_TOKENS: 16000, LLM_EFFORT: 'medium' as const };
    expect(() => createEditor(cfg)).toThrow(/COHERE_API_KEY/);
    expect(createEditor({ ...cfg, COHERE_API_KEY: 'k', LLM_COHERE_MODEL: 'command-r-08-2024' }).modelId).toBe('command-r-08-2024');
  });
});
