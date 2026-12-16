export * from './types';
export * from './prompts';
export * from './gateway';
export * from './fake';
export { ClaudeEditor } from './claude';
export { CohereEditor, cohereSchema } from './cohere';

import { ClaudeEditor } from './claude';
import { CohereEditor } from './cohere';
import { FakeEditor } from './fake';
import type { LlmEditor } from './types';

export function createEditor(cfg: {
  LLM_MODE: 'fake' | 'claude' | 'cohere';
  ANTHROPIC_API_KEY?: string;
  COHERE_API_KEY?: string;
  LLM_COHERE_MODEL?: string;
  LLM_EDITOR_MODEL: string;
  LLM_MAX_OUTPUT_TOKENS: number;
  LLM_EFFORT: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}): LlmEditor {
  if (cfg.LLM_MODE === 'fake') return new FakeEditor();
  if (cfg.LLM_MODE === 'cohere') {
    if (!cfg.COHERE_API_KEY) throw new Error('LLM_MODE=cohere requires COHERE_API_KEY');
    return new CohereEditor(cfg.LLM_COHERE_MODEL ?? 'command-a-03-2025', { apiKey: cfg.COHERE_API_KEY, maxTokens: Math.min(cfg.LLM_MAX_OUTPUT_TOKENS, 8000) });
  }
  return new ClaudeEditor(cfg.LLM_EDITOR_MODEL, { apiKey: cfg.ANTHROPIC_API_KEY, maxTokens: cfg.LLM_MAX_OUTPUT_TOKENS, effort: cfg.LLM_EFFORT });
}
