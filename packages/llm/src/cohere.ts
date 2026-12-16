import * as z from 'zod/v4';
import { CAPTION_SYSTEM, COMMENT_PLAN_REMINDER, COMMENT_PLAN_SYSTEM, COMMENT_ROLE_SYSTEM, EXTRACT_SYSTEM, PERSONA_INSIGHT_SYSTEM, PROMPT_VERSION, renderSource } from './prompts';
import { CaptionSchema, CommentPlanSchema, CommentRoleSuggestionsSchema, FactsSchema, LlmRateLimitError, PersonaInsightSchema,
  type CommentPlanInput, type CommentRoleInput, type LlmEditor, type PersonaInsightInput, type RewriteInput, type RewriteOutput,
  type Usage } from './types';

export const COHERE_CHAT_URL = 'https://api.cohere.com/v2/chat';

/** Keywords Cohere's structured outputs reject (numeric/array/string bounds, composition) or do not need. */
const UNSUPPORTED = new Set(['$schema', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minItems', 'maxItems',
  'minLength', 'maxLength', 'uniqueItems', 'allOf', 'oneOf', 'not']);

/** JSON schema for Cohere's response_format: zod's schema without the keywords Cohere does not accept. */
export function cohereSchema(schema: z.ZodType): Record<string, unknown> {
  const strip = (value: unknown): unknown => Array.isArray(value) ? value.map(strip)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).filter(([key]) => !UNSUPPORTED.has(key)).map(([key, item]) => [key, strip(item)]))
      : value;
  return strip(z.toJSONSchema(schema)) as Record<string, unknown>;
}

type ContentBlock = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
type ChatResponse = {
  finish_reason?: string;
  message?: { content?: Array<{ type: string; text?: string }> };
  usage?: { tokens?: { input_tokens?: number; output_tokens?: number }; billed_units?: { input_tokens?: number; output_tokens?: number } };
};

class CohereHttpError extends Error {
  constructor(readonly status: number, detail: string) {
    super(`Cohere API ${status}: ${detail.slice(0, 300)}`);
  }
}

/**
 * Editor on Cohere's Chat API v2 (Command models), e.g. with a trial key.
 * - Asks for JSON matching the zod schema (structured outputs); if Cohere rejects the schema for this model,
 *   retries once in plain JSON mode. Every answer is still validated with zod.
 * - Post images are sent only to vision models (Command A+ / Command A Vision); others get the caption only.
 * - Trial keys allow 20 calls a minute and 1,000 a month: 429 is retried briefly, then reported as LlmRateLimitError.
 */
export class CohereEditor implements LlmEditor {
  private readonly vision: boolean;

  constructor(
    readonly modelId: string,
    private readonly opts: { apiKey: string; maxTokens: number; fetch?: typeof fetch; retryDelayMs?: number; url?: string },
  ) {
    this.vision = /vision|plus/i.test(modelId);
  }

  private async post(body: Record<string, unknown>): Promise<ChatResponse> {
    const send = this.opts.fetch ?? fetch;
    for (let attempt = 0; ; attempt++) {
      const res = await send(this.opts.url ?? COHERE_CHAT_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.opts.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json',
          'X-Client-Name': 'seedingsys' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
      if (res.ok) return await res.json() as ChatResponse;
      const detail = await res.text().catch(() => '');
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < 2) {
        await new Promise(done => setTimeout(done, (this.opts.retryDelayMs ?? 3000) * (attempt + 1)));
        continue;
      }
      if (res.status === 429) throw new LlmRateLimitError(`Cohere rate limit: ${detail.slice(0, 200)}`);
      throw new CohereHttpError(res.status, detail);
    }
  }

  private async call<T>(system: string, user: string, schema: z.ZodType<T>, images: string[] = []): Promise<{ parsed: T; usage: Usage }> {
    const jsonSchema = cohereSchema(schema);
    const content: ContentBlock[] = [...images.map(url => ({ type: 'image_url' as const, image_url: { url } })), { type: 'text', text: user }];
    const request = (format: Record<string, unknown>) => this.post({
      model: this.modelId,
      stream: false,
      max_tokens: this.opts.maxTokens,
      messages: [
        { role: 'system', content: `${system}\n\nReply with one JSON object only, matching this JSON schema:\n${JSON.stringify(jsonSchema)}` },
        { role: 'user', content: images.length ? content : user },
      ],
      response_format: format,
    });
    let res: ChatResponse;
    try {
      res = await request({ type: 'json_object', json_schema: jsonSchema });
    } catch (error) {
      // Some Command models (e.g. vision) do not take a schema: fall back to plain JSON mode.
      if (!(error instanceof CohereHttpError) || error.status !== 400) throw error;
      res = await request({ type: 'json_object' });
    }
    const tokens = res.usage?.tokens ?? res.usage?.billed_units ?? {};
    const usage: Usage = { inputTokens: tokens.input_tokens ?? 0, outputTokens: tokens.output_tokens ?? 0, modelId: this.modelId };
    if (res.finish_reason !== 'COMPLETE') throw new Error(`Cohere output incomplete (finish_reason=${res.finish_reason})`);
    const text = (res.message?.content ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('').trim();
    let value: unknown;
    try {
      value = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch {
      throw new Error('Cohere output is not JSON');
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Error(`Cohere output does not match the schema: ${parsed.error.issues[0]?.message ?? ''}`);
    return { parsed: parsed.data, usage };
  }

  async planComments(input: CommentPlanInput) {
    const { images = [], ...post } = input.post;
    const sent = this.vision ? images.map(image => `data:${image.mime};base64,${image.data}`) : [];
    const { parsed, usage } = await this.call(COMMENT_PLAN_SYSTEM,
      `${JSON.stringify({ ...input, post: { ...post, imageCount: images.length } })}\n\n${COMMENT_PLAN_REMINDER}`, CommentPlanSchema, sent);
    return { output: parsed, usage: [usage] };
  }

  async summarizePersona(input: PersonaInsightInput) {
    const { parsed, usage } = await this.call(PERSONA_INSIGHT_SYSTEM, JSON.stringify(input), PersonaInsightSchema);
    return { output: parsed, usage: [usage] };
  }

  async assignCommentRoles(input: CommentRoleInput) {
    const { parsed, usage } = await this.call(COMMENT_ROLE_SYSTEM, JSON.stringify(input), CommentRoleSuggestionsSchema);
    return { output: parsed, usage: [usage] };
  }

  async rewrite(input: RewriteInput): Promise<{ output: RewriteOutput; usage: Usage[] }> {
    const src = renderSource(input);
    const step1 = await this.call(EXTRACT_SYSTEM, src, FactsSchema);
    const step2 = await this.call(CAPTION_SYSTEM, [
      src,
      `<facts_to_preserve>${JSON.stringify(step1.parsed.facts_to_preserve)}</facts_to_preserve>`,
      `<attribution>${step1.parsed.attribution ?? ''}</attribution>`,
      `<is_quote>${step1.parsed.is_quote}</is_quote>`,
      `<target_style>${JSON.stringify(input.targetStyle)}</target_style>`,
    ].join('\n'), CaptionSchema);
    return {
      output: {
        caption: step2.parsed.caption,
        facts_to_preserve: step1.parsed.facts_to_preserve,
        attribution: step1.parsed.attribution,
        review_reasons: [...step1.parsed.review_reasons, ...step2.parsed.review_reasons],
        prompt_version: PROMPT_VERSION,
        model_id: this.modelId,
      },
      usage: [step1.usage, step2.usage],
    };
  }
}
