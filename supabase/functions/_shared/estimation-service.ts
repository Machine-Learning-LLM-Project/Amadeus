import { ALLOWED_MODEL } from '../../../shared/constants.ts';
import {
  TaskEstimateLimitsSchema, validateTaskEstimatesResponse,
} from '../../../shared/llm/task-estimate.ts';
import { LlmModeSchema } from '../../../shared/schemas/usage.ts';
import { validateCorrectionFeedback } from '../../../shared/schemas/correction-feedback.ts';
import { DEFAULT_MIN_SESSION_MINUTES } from '../../../shared/scheduler/scheduler.ts';
import { checkTasks, checkText, GuardrailError } from './guardrails.ts';
import { buildApplicationMockEstimates } from './llm/application-mock-estimates.ts';
import { buildTaskEstimationRequest } from './llm/task-estimation-prompt.ts';
import { createOpenAIProvider } from './llm/openai-provider.ts';
import { runGuardedCall, type LiveProvider, type UsageStore } from './usage.ts';

/** Server/eval only. Authenticate first; pass a database-backed store in production.
 * Returns suggestions without writing tasks, priorities, or schedule blocks.
 */
export async function estimateTasks(options: {
  authenticatedUserId: string;
  tasks: unknown;
  maxSessionMinutes: number;
  store: UsageStore;
  mode?: string;
  attempt?: number;
  correctionFeedback?: unknown;
  /** Trusted server dependency, never supplied by client request data. */
  provider?: LiveProvider;
  /** Server runtime only (for example, name => Deno.env.get(name)). No ambient env/file access. */
  getEnv?: (name: 'LLM_MODE' | 'OPENAI_MODEL' | 'OPENAI_API_KEY') => string | undefined;
  /** Trusted transport/configuration overrides for offline tests and server callers. */
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}) {
  const tasks = checkTasks(options.tasks, options.authenticatedUserId);
  const parsedLimits = TaskEstimateLimitsSchema.safeParse({
    maxSessionMinutes: options.maxSessionMinutes,
    defaultMinSessionMinutes: DEFAULT_MIN_SESSION_MINUTES,
  });
  if (!parsedLimits.success) throw new GuardrailError('invalid_estimation_limits');
  const limits = parsedLimits.data;
  let correctionFeedback;
  if (options.correctionFeedback !== undefined) {
    try {
      correctionFeedback = validateCorrectionFeedback(options.correctionFeedback, tasks, limits);
      if (correctionFeedback.previousAttempt + 1 !== (options.attempt ?? 1)) throw new Error('Invalid attempt');
    } catch {
      throw new GuardrailError('invalid_correction_feedback');
    }
    correctionFeedback.violations.forEach(violation => checkText(violation.message));
  }
  function readEnv(name: 'LLM_MODE' | 'OPENAI_MODEL' | 'OPENAI_API_KEY') {
    try { return options.getEnv?.(name); }
    catch { throw new GuardrailError('invalid_live_configuration'); }
  }
  const configuredMode = options.mode === undefined ? readEnv('LLM_MODE') : options.mode;
  const parsedMode = LlmModeSchema.safeParse(configuredMode === undefined || configuredMode === ''
    ? 'mock' : configuredMode);
  if (!parsedMode.success) throw new GuardrailError('invalid_call_options');
  const mode = parsedMode.data;
  const request = buildTaskEstimationRequest(tasks, limits, correctionFeedback);
  let provider = options.provider;
  if (mode === 'live' && provider === undefined) {
    const model = readEnv('OPENAI_MODEL');
    if (model !== undefined && model !== ALLOWED_MODEL) throw new GuardrailError('invalid_live_configuration');
    provider = createOpenAIProvider({ apiKey: readEnv('OPENAI_API_KEY'),
      fetch: options.fetch, timeoutMs: options.timeoutMs });
  }
  const response = await runGuardedCall({
    call: {
      userId: options.authenticatedUserId, feature: 'estimate', mode,
      attempt: options.attempt ?? 1,
    },
    ...request,
    inspect(value) {
      // Translate raw Zod failures so runGuardedCall reports/logs invalid_output, not model_call_failed.
      try {
        validateTaskEstimatesResponse(value, tasks, limits);
      } catch {
        throw new GuardrailError('invalid_output');
      }
      checkText(value.estimates.map((estimate) => estimate.rationale).join('\n'));
    },
    mockOutput: mode === 'mock' ? buildApplicationMockEstimates(tasks, limits) : null,
    store: options.store,
    provider: mode === 'live' ? provider : undefined,
  });
  return {
    mode,
    aiGenerated: mode === 'live',
    source: mode === 'mock' ? 'deterministic_mock' as const : 'llm' as const,
    estimates: response.estimates,
  };
}
