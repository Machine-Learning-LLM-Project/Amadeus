import {
  ExplanationFailureSchema, ScheduleExplanationResultSchema,
  type ExplanationFailure, type ScheduleExplanationResult,
} from '../../../shared/llm/schedule-explanation.ts';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../../../shared/constants.ts';
import { SchedulingWorkflowResultSchema } from '../../../shared/schemas/scheduling-workflow.ts';
import { GuardrailError } from './guardrails.ts';
import { buildDeterministicExplanation, buildScheduleExplanationContext, buildScheduleExplanationRequest } from './llm/schedule-explanation-prompt.ts';
import { resolveLlmMode, resolveLiveProvider, type ProviderOptions } from './llm/provider-config.ts';
import { runGuardedCall, type UsageStore } from './usage.ts';

export type ExplanationOptions = ProviderOptions & {
  authenticatedUserId: string;
  tasks: unknown;
  workflow: unknown;
  store: UsageStore;
};

/** Server/eval only. Explains a selected proposal without changing it. */
export async function generateScheduleExplanation(options: ExplanationOptions): Promise<ScheduleExplanationResult> {
  let mode: 'mock' | 'live' | null = null;
  const observed: { accounting: ExplanationFailure['accounting'] } = { accounting: 'not_started' };
  let context: ReturnType<typeof buildScheduleExplanationContext> | undefined;
  let deterministic: ReturnType<typeof buildDeterministicExplanation> | undefined;
  try {
    const workflow = SchedulingWorkflowResultSchema.safeParse(options.workflow);
    if (!workflow.success) throw new GuardrailError('invalid_explanation_context');
    if (workflow.data.status === 'failed' || workflow.data.status === 'unresolved') {
      return { status: 'skipped', mode: null, source: null, aiGenerated: false,
        explanation: null, failure: null, persistenceBlocked: true };
    }
    context = buildScheduleExplanationContext({ ...options, workflow: workflow.data });
    deterministic = buildDeterministicExplanation(context);
    mode = resolveLlmMode(options);
    if (mode === 'mock') {
      return ScheduleExplanationResultSchema.parse({ status: 'available', mode, source: 'deterministic_mock',
        aiGenerated: false, explanation: deterministic, failure: null, persistenceBlocked: false });
    }
    const request = buildScheduleExplanationRequest(context);
    const provider = resolveLiveProvider(options);
    const store: UsageStore = {
      async reserve(entry, cost) {
        observed.accounting = 'uncertain';
        try { await options.store.reserve(entry, cost); }
        catch (error) {
          if (error instanceof GuardrailError && error.code === 'budget_exceeded') {
            observed.accounting = 'not_started';
            throw error;
          }
          throw new GuardrailError('usage_store_unavailable');
        }
      },
      async finish(entry, usageKnown) {
        try { await options.store.finish(entry, usageKnown); }
        catch { throw new GuardrailError('usage_store_unavailable'); }
        observed.accounting = usageKnown ? 'settled' : 'uncertain';
      },
    };
    await runGuardedCall({
      call: { userId: options.authenticatedUserId, feature: 'explain', mode: 'live', attempt: 1, maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS },
      ...request, store, provider, mockOutput: null,
    });
    return ScheduleExplanationResultSchema.parse({ status: 'available', mode, source: 'llm', aiGenerated: true,
      explanation: deterministic, failure: null, persistenceBlocked: false });
  } catch (error) {
    const parsed = ExplanationFailureSchema.shape.reason.safeParse(error instanceof GuardrailError ? error.code : null);
    const failure: ExplanationFailure = { reason: parsed.success ? parsed.data : 'unknown_failure', accounting: observed.accounting };
    const ordinary = ['invalid_output', 'invalid_task_reference', 'provider_refusal', 'provider_incomplete', 'provider_api_error'];
    if (deterministic && mode === 'live' && observed.accounting === 'settled' && ordinary.includes(failure.reason)) {
      return ScheduleExplanationResultSchema.parse({ status: 'fallback', mode, source: 'deterministic_fallback',
        aiGenerated: false, explanation: deterministic, failure, persistenceBlocked: false });
    }
    return { status: 'unavailable', mode, source: null, aiGenerated: false,
      explanation: null, failure, persistenceBlocked: true };
  }
}
