import { z } from 'zod';

import { ALLOWED_MODEL, DEFAULT_MAX_OUTPUT_TOKENS } from '../../../../shared/constants.ts';
import { GuardrailError } from '../guardrails.ts';
import type { LiveProvider, ModelRequest, ProviderResult } from '../usage.ts';
import { toOpenAISchema } from './openai-schema.ts';

// Verified 2026-12-01: Standard, short-context, uncached USD per 1M tokens.
// https://developers.openai.com/api/docs/models/gpt-6-luna
// Explicit-only caching without breakpoints avoids cache-write premiums.
const PRICES = Object.freeze({ input: 0.1, output: 0.5 });
const MODEL_MAX_INPUT_TOKENS = 922_000;
const ENDPOINT = 'https://api.openai.com/v1/responses';
const RequestSchema = z.object({
  model: z.literal(ALLOWED_MODEL),
  maxOutputTokens: z.number().int().min(1).max(DEFAULT_MAX_OUTPUT_TOKENS),
  messages: z.tuple([
    z.object({ role: z.literal('system'), content: z.string().min(1).max(32_000) }).strict(),
    z.object({ role: z.literal('user'), content: z.string().max(32_000) }).strict(),
  ]),
}).strict();
const TokensSchema = z.number().int().nonnegative();
const UsageSchema = z.object({
  input_tokens: TokensSchema,
  output_tokens: TokensSchema,
  total_tokens: TokensSchema,
  input_tokens_details: z.object({
    cached_tokens: TokensSchema, cache_write_tokens: TokensSchema,
  }),
});
const TerminalResponseSchema = z.object({
  object: z.literal('response'), model: z.literal(ALLOWED_MODEL),
  service_tier: z.literal('default'),
  status: z.enum(['completed', 'incomplete', 'failed', 'cancelled']),
  usage: UsageSchema,
  output: z.unknown().optional(), error: z.unknown().optional(),
});
const MessageSchema = z.object({
  type: z.literal('message'), role: z.literal('assistant'), status: z.literal('completed'),
  content: z.array(z.union([
    z.object({ type: z.literal('output_text'), text: z.string() }),
    z.object({ type: z.literal('refusal'), refusal: z.string() }),
  ])).min(1),
});

/** Server/eval only. Pass a secret supplied by the server; no environment access.
 * Invoke only through runGuardedCall so budget reservation precedes HTTP.
 * Inject fetch for offline tests. Neither the key nor raw diagnostics are exposed.
 */
export function createOpenAIProvider(options: {
  apiKey?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
} = {}): LiveProvider {
  const apiKey = options.apiKey;
  if (typeof apiKey !== 'string' || !/^\S+$/.test(apiKey)) throw new GuardrailError('live_not_configured');
  const timeoutMs = options.timeoutMs ?? 20_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new GuardrailError('invalid_provider_configuration');
  }
  // Pin verified pricing to this model, even if the project's allowed model changes later.
  if (String(ALLOWED_MODEL) !== 'gpt-6-luna') throw new GuardrailError('live_not_configured');
  const fetchResponse = options.fetch ?? globalThis.fetch;

  function buildBody(request: ModelRequest, schema: z.ZodType) {
    const parsed = RequestSchema.safeParse(request);
    if (!parsed.success) throw new GuardrailError('invalid_call_options');
    const body = JSON.stringify({
      model: parsed.data.model,
      input: parsed.data.messages,
      max_output_tokens: parsed.data.maxOutputTokens,
      text: { format: { type: 'json_schema', name: 'structured_response', strict: true,
        schema: toOpenAISchema(schema) } },
      service_tier: 'default', prompt_cache_options: { mode: 'explicit' },
      store: false, stream: false, background: false, truncation: 'disabled',
      reasoning: { effort: 'none' },
    });
    if (body.includes(JSON.stringify(apiKey).slice(1, -1))) throw new GuardrailError('sensitive_input');
    const bytes = new TextEncoder().encode(body).length;
    if (bytes > 128_000) throw new GuardrailError('input_too_long');
    // Use the documented model ceiling, including provider framing and schemas.
    // Inflate the bound so the existing two-rate reservation also covers Standard
    // long-context rates ($0.20/$0.75) if unexpectedly reported. At $0.10 input,
    // 3 extra reserved input tokens cover the $0.25/M output premium per output token.
    // Accepted short-context responses still settle at their actual $0.10/$0.50 rates.
    return { body, inputBound: MODEL_MAX_INPUT_TOKENS * 2 + parsed.data.maxOutputTokens * 3 };
  }

  async function invoke(request: ModelRequest, schema: z.ZodType): Promise<ProviderResult> {
    const { body } = buildBody(request, schema);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new GuardrailError('provider_timeout'));
      }, timeoutMs);
    });
    try {
      return await Promise.race([timeout, (async () => {
        const response = await fetchResponse(ENDPOINT, {
          method: 'POST', redirect: 'error', signal: controller.signal,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body,
        });
        let raw: unknown;
        try { raw = await response.json(); } catch { /* Missing/invalid JSON leaves usage unknown. */ }
        const parsed = TerminalResponseSchema.safeParse(raw);
        if (!parsed.success) {
          if (response.status === 401 || response.status === 403) throw new GuardrailError('provider_authentication_failed');
          if (response.status === 429) throw new GuardrailError('provider_rate_limited');
          if (!response.ok) throw new GuardrailError('provider_api_error');
          throw new GuardrailError('provider_usage_unknown');
        }
        const value = parsed.data;
        const usage = value.usage;
        // Unknown tariff or inconsistent counters cannot safely release the reservation.
        if (usage.total_tokens !== usage.input_tokens + usage.output_tokens || usage.input_tokens > 272_000 ||
          usage.input_tokens_details.cached_tokens !== 0 ||
          usage.input_tokens_details.cache_write_tokens !== 0) {
          throw new GuardrailError('provider_usage_unknown');
        }
        const counts = { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens };
        const failure = (error: NonNullable<ProviderResult['error']>): ProviderResult =>
          ({ ...counts, output: null, error });
        if (!response.ok || value.error != null || value.status === 'failed' || value.status === 'cancelled') {
          return failure('provider_api_error');
        }
        if (value.status === 'incomplete') return failure('provider_incomplete');
        if (!Array.isArray(value.output)) return failure('invalid_output');
        // Reasoning items may precede the assistant message; no tools are configured or executed.
        const messages = value.output.filter((item: unknown) =>
          !item || typeof item !== 'object' || !('type' in item) || item.type !== 'reasoning');
        if (messages.length !== 1) return failure('invalid_output');
        const message = MessageSchema.safeParse(messages[0]);
        if (!message.success) return failure('invalid_output');
        if (message.data.content.some((part) => part.type === 'refusal')) return failure('provider_refusal');
        if (message.data.content.length !== 1 || message.data.content[0].type !== 'output_text') {
          return failure('invalid_output');
        }
        const text = message.data.content[0].text;
        if (text.includes(apiKey!)) return failure('invalid_output');
        try {
          const output = schema.safeParse(JSON.parse(text));
          // Check decoded values too: a credential can be hidden in JSON Unicode escapes.
          if (!output.success || JSON.stringify(output.data).includes(JSON.stringify(apiKey).slice(1, -1))) {
            return failure('invalid_output');
          }
          return { ...counts, output: output.data };
        } catch {
          return failure('invalid_output');
        }
      })()]);
    } catch (error) {
      if (controller.signal.aborted) throw new GuardrailError('provider_timeout');
      if (error instanceof GuardrailError && [
        'provider_authentication_failed', 'provider_rate_limited', 'provider_api_error',
        'provider_usage_unknown', 'provider_timeout',
      ].includes(error.code)) throw new GuardrailError(error.code);
      // Do not propagate fetch errors, response bodies, headers, or credential-bearing causes.
      throw new GuardrailError('provider_network_error');
    } finally {
      clearTimeout(timer);
    }
  }
  return Object.freeze({ prices: PRICES, pricingVerified: true,
    async inputTokenUpperBound(request, schema) { return buildBody(request, schema).inputBound; }, invoke });
}
