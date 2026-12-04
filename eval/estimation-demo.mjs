import { pathToFileURL } from 'node:url';

import { ALLOWED_MODEL } from '../shared/constants.ts';
import { TaskEstimatesResponseSchema, validateTaskEstimatesResponse } from '../shared/llm/task-estimate.ts';
import { DEFAULT_MIN_SESSION_MINUTES } from '../shared/scheduler/scheduler.ts';
import { estimateTasks } from '../supabase/functions/_shared/estimation-service.ts';
import { GuardrailError } from '../supabase/functions/_shared/guardrails.ts';
import { getMockTaskScenarios } from '../supabase/functions/_shared/llm/mock-task-scenarios.ts';
import { buildTaskEstimationRequest } from '../supabase/functions/_shared/llm/task-estimation-prompt.ts';
import { MemoryUsageStore } from './bayasaa/memory-usage-store.ts';

export const SMOKE_MAX_SPEND_USD = 0.002;

/** Evaluation only. A live caller must supply Bayasaa's persistent store, never a fresh memory store. */
export async function runEstimationDemo({ store, getEnv, fetch: transportFetch,
  transport = 'simulated_http', allowLive = false, mode }) {
  if (transport === 'openai' && !allowLive) throw new GuardrailError('live_not_authorized');
  if (transport !== 'openai' && typeof transportFetch !== 'function') {
    throw new GuardrailError('invalid_live_configuration');
  }
  const scenario = getMockTaskScenarios()[0];
  const now = Date.now();
  const tasks = scenario.tasks.map((task, index) => ({ ...task,
    description: index === 0 ? 'Read a short fictional chapter and summarize its main ideas.'
      : 'Analyze three synthetic measurements and write a short lab summary.',
    dueAt: new Date(now + (index === 0 ? 2 : 1) * 86_400_000).toISOString(),
    estimatedMinutes: index === 0 ? 45 : 120, priority: index === 0 ? 1 : 4,
  }));
  const metrics = { reservedUsd: 0, settledUsd: null, remainingHoldUsd: 0,
    actualUsageKnown: false, inputTokens: null, outputTokens: null, observedCostUsd: null,
    settlementPersisted: false, countAttempts: 0, generationAttempts: 0 };
  const trackedStore = {
    async reserve(entry, reservedUsd) {
      if (entry.mode === 'live' && reservedUsd > SMOKE_MAX_SPEND_USD) throw new GuardrailError('budget_exceeded');
      // Synthetic evaluation has no auth.users row; keep it in the existing team ledger as eval usage.
      await store.reserve({ ...entry, userId: null }, reservedUsd);
      metrics.reservedUsd = reservedUsd; metrics.remainingHoldUsd = reservedUsd;
    },
    async finish(entry, usageKnown) {
      metrics.actualUsageKnown = usageKnown;
      metrics.inputTokens = usageKnown ? entry.inputTokens : null;
      metrics.outputTokens = usageKnown ? entry.outputTokens : null;
      metrics.observedCostUsd = usageKnown ? entry.costUsd : null;
      await store.finish({ ...entry, userId: null }, usageKnown);
      metrics.settlementPersisted = true;
      metrics.settledUsd = usageKnown ? entry.costUsd : null;
      metrics.remainingHoldUsd = usageKnown ? 0 : metrics.reservedUsd;
    },
  };
  const fetch = async (url, init) => {
    if (url === 'https://api.openai.com/v1/responses/input_tokens') {
      if (++metrics.countAttempts > 1) throw new GuardrailError('invalid_call_options');
    } else if (url === 'https://api.openai.com/v1/responses') {
      if (++metrics.generationAttempts > 1) throw new GuardrailError('invalid_call_options');
    } else throw new GuardrailError('invalid_call_options');
    return (transportFetch ?? globalThis.fetch)(url, init);
  };
  let result = null;
  let error = null;
  try {
    result = await estimateTasks({ authenticatedUserId: tasks[0].userId, tasks,
      maxSessionMinutes: 90, store: trackedStore, getEnv, fetch, mode, attempt: 1 });
    TaskEstimatesResponseSchema.parse({ estimates: result.estimates });
    validateTaskEstimatesResponse(result, tasks, {
      maxSessionMinutes: 90, defaultMinSessionMinutes: DEFAULT_MIN_SESSION_MINUTES,
    });
  } catch (failure) {
    const safeCodes = new Set(['budget_exceeded', 'live_not_configured', 'invalid_live_configuration',
      'invalid_call_options', 'invalid_output', 'instruction_attempt', 'sensitive_input', 'input_too_long',
      'provider_usage_unknown', 'provider_token_bound_exceeded', 'provider_api_error', 'provider_refusal',
      'provider_incomplete', 'provider_timeout', 'provider_authentication_failed', 'provider_rate_limited',
      'provider_network_error', 'usage_store_unavailable']);
    error = failure instanceof GuardrailError && safeCodes.has(failure.code) ? failure.code : 'estimation_demo_failed';
    result = null;
  }
  const printable = buildTaskEstimationRequest(tasks, {
    maxSessionMinutes: 90, defaultMinSessionMinutes: DEFAULT_MIN_SESSION_MINUTES,
  });
  return { transport, syntheticTasks: JSON.parse(printable.messages[1].content).tasks,
    model: ALLOWED_MODEL, mode: result?.mode ?? mode ?? 'unresolved', maxSpendUsd: SMOKE_MAX_SPEND_USD,
    validation: result ? { schema: 'passed', semantic: 'passed', outputGuardrails: 'passed' } : 'failed',
    result, accounting: metrics, error };
}

/** Default executable demonstration: no environment access and every HTTP operation is simulated. */
export async function runSimulatedEstimationDemo() {
  const fakeFetch = async (url) => url.endsWith('/input_tokens')
    ? Response.json({ object: 'response.input_tokens', input_tokens: 800 })
    : Response.json({ object: 'response', model: ALLOWED_MODEL, service_tier: 'default',
      status: 'completed', error: null,
      output: [{ type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify(getMockTaskScenarios()[0].response) }] }],
      usage: { input_tokens: 800, output_tokens: 120, total_tokens: 920,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } } });
  return [
    await runEstimationDemo({ store: new MemoryUsageStore(), fetch: fakeFetch }),
    await runEstimationDemo({ store: new MemoryUsageStore(), fetch: fakeFetch,
      getEnv: (name) => ({ LLM_MODE: 'live', OPENAI_MODEL: ALLOWED_MODEL,
        OPENAI_API_KEY: 'synthetic-provider-credential' })[name] }),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 2) {
    console.error('This command supports simulated HTTP only. Use the separately authorized smoke-test command for live calls.');
    process.exitCode = 1;
  } else {
    const reports = await runSimulatedEstimationDemo();
    console.log(JSON.stringify(reports, null, 2));
    if (reports.some((report) => report.error)) process.exitCode = 1;
  }
}
