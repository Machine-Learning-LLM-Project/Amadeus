import { ALLOWED_MODEL } from '../../../../shared/constants.ts';
import { LlmModeSchema } from '../../../../shared/schemas/usage.ts';
import { GuardrailError } from '../guardrails.ts';
import type { LiveProvider } from '../usage.ts';
import { createOpenAIProvider } from './openai-provider.ts';

export type ProviderOptions = {
  mode?: string;
  provider?: LiveProvider;
  getEnv?: (name: 'LLM_MODE' | 'OPENAI_MODEL' | 'OPENAI_API_KEY') => string | undefined;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
};

function readEnv(options: ProviderOptions, name: Parameters<NonNullable<ProviderOptions['getEnv']>>[0]) {
  try { return options.getEnv?.(name); }
  catch { throw new GuardrailError('invalid_live_configuration'); }
}

export function resolveLlmMode(options: ProviderOptions) {
  const configured = options.mode === undefined ? readEnv(options, 'LLM_MODE') : options.mode;
  const mode = LlmModeSchema.safeParse(configured === undefined || configured === '' ? 'mock' : configured);
  if (!mode.success) throw new GuardrailError('invalid_call_options');
  return mode.data;
}

export function resolveLiveProvider(options: ProviderOptions): LiveProvider {
  if (options.provider !== undefined) return options.provider;
  const model = readEnv(options, 'OPENAI_MODEL');
  if (model !== undefined && model !== ALLOWED_MODEL) throw new GuardrailError('invalid_live_configuration');
  return createOpenAIProvider({ apiKey: readEnv(options, 'OPENAI_API_KEY'), fetch: options.fetch, timeoutMs: options.timeoutMs });
}
