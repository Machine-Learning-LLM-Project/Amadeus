import { buildMorningBrief, MOCK_MORNING_BRIEF } from './morning-brief.ts';
import { resolveLiveProvider, resolveLlmMode } from './llm/provider-config.ts';
import { runGuardedCall, type LiveProvider, type UsageStore } from './usage.ts';

/** A brief is short; this cap also bounds the reserved cost of each live call. */
export const BRIEF_MAX_OUTPUT_TOKENS = 800;

/** Call only after authentication. No schedule mutation is performed here. */
export async function generateMorningBrief(options: {
  authenticatedUserId: string;
  context: unknown;
  store: UsageStore;
  /** Explicit mode wins. Otherwise server MORNING_BRIEF_MODE; missing/empty means mock. */
  mode?: 'mock' | 'live';
  provider?: LiveProvider;
  /** Trusted server settings only, never request data. */
  getEnv?: (name: 'MORNING_BRIEF_MODE' | 'OPENAI_MODEL' | 'OPENAI_API_KEY') => string | undefined;
}) {
  const context = buildMorningBrief(options.context, options.authenticatedUserId);
  // Separate from LLM_MODE so the brief can go live while planning estimates stay mock.
  const mode = resolveLlmMode({ mode: options.mode ?? options.getEnv?.('MORNING_BRIEF_MODE') ?? '' });
  const provider = mode === 'live'
    ? resolveLiveProvider({
      provider: options.provider,
      getEnv: name => name === 'LLM_MODE' ? undefined : options.getEnv?.(name),
    })
    : undefined;
  const brief = await runGuardedCall({
    call: {
      userId: options.authenticatedUserId, feature: 'brief', mode,
      maxOutputTokens: BRIEF_MAX_OUTPUT_TOKENS,
    },
    ...context,
    mockOutput: MOCK_MORNING_BRIEF,
    store: options.store,
    provider,
  });
  return { aiGenerated: true as const, mode, brief };
}
