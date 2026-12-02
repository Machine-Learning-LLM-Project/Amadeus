import {
  TaskEstimateLimitsSchema, validateTaskEstimatesResponse,
} from '../../../shared/llm/task-estimate.ts';
import { LlmModeSchema } from '../../../shared/schemas/usage.ts';
import { DEFAULT_MIN_SESSION_MINUTES } from '../../../shared/scheduler/scheduler.ts';
import { checkTasks, checkText, GuardrailError } from './guardrails.ts';
import { buildApplicationMockEstimates } from './llm/application-mock-estimates.ts';
import { buildTaskEstimationRequest } from './llm/task-estimation-prompt.ts';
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
  /** Trusted server dependency, never supplied by client request data. */
  provider?: LiveProvider;
}) {
  const tasks = checkTasks(options.tasks, options.authenticatedUserId);
  const parsedLimits = TaskEstimateLimitsSchema.safeParse({
    maxSessionMinutes: options.maxSessionMinutes,
    defaultMinSessionMinutes: DEFAULT_MIN_SESSION_MINUTES,
  });
  if (!parsedLimits.success) throw new GuardrailError('invalid_estimation_limits');
  const limits = parsedLimits.data;
  const parsedMode = LlmModeSchema.safeParse(options.mode === undefined || options.mode === ''
    ? 'mock' : options.mode);
  if (!parsedMode.success) throw new GuardrailError('invalid_call_options');
  const mode = parsedMode.data;
  const request = buildTaskEstimationRequest(tasks, limits);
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
    provider: options.provider,
  });
  return {
    mode,
    aiGenerated: mode === 'live',
    source: mode === 'mock' ? 'deterministic_mock' as const : 'llm' as const,
    estimates: response.estimates,
  };
}
