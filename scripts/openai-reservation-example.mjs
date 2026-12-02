// Offline only: every HTTP request is replaced with a synthetic response.
import assert from 'node:assert/strict';
import { MemoryUsageStore } from '../eval/bayasaa/memory-usage-store.ts';
import { createOpenAIProvider } from '../supabase/functions/_shared/llm/openai-provider.ts';
import { getMockTaskScenarios } from '../supabase/functions/_shared/llm/mock-task-scenarios.ts';
import { buildTaskEstimationRequest } from '../supabase/functions/_shared/llm/task-estimation-prompt.ts';
import { runGuardedCall } from '../supabase/functions/_shared/usage.ts';

const scenario = getMockTaskScenarios()[0];
const context = buildTaskEstimationRequest(scenario.tasks, { maxSessionMinutes: 90, defaultMinSessionMinutes: 30 });
const rows = [];
for (const name of ['conservative fallback', 'counted success', 'counted incomplete', 'counted unknown usage']) {
  const store = new MemoryUsageStore();
  let reservedUsd;
  let countAttempts = 0;
  let generationAttempts = 0;
  const provider = createOpenAIProvider({ apiKey: 'synthetic-provider-credential',
    fetch: async (url) => {
      if (url === 'https://api.openai.com/v1/responses/input_tokens') {
        countAttempts++;
        return Response.json(name === 'conservative fallback' ? {} : {
          object: 'response.input_tokens', input_tokens: 800,
        });
      }
      assert.equal(url, 'https://api.openai.com/v1/responses');
      generationAttempts++;
      assert.equal(store.reservations.size, 1);
      [reservedUsd] = store.reservations.values();
      return Response.json({ object: 'response', model: 'gpt-6-luna', service_tier: 'default',
        status: name === 'counted incomplete' ? 'incomplete' : 'completed', error: null,
        output: [{ type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: JSON.stringify(scenario.response) }] }],
        usage: name === 'counted unknown usage' ? null : {
          input_tokens: 800, output_tokens: 120, total_tokens: 920,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        } });
    } });
  let result = 'success';
  try {
    await runGuardedCall({ call: { userId: null, feature: 'estimate', mode: 'live' },
      ...context, inspect() {}, mockOutput: null, provider, store });
  } catch (error) { result = error.code; }
  const [entry] = store.rows.values();
  assert.equal(countAttempts, 1);
  assert.equal(generationAttempts, 1);
  rows.push({ case: name, simulatedInputTokens: 800, maxOutputTokens: 1500,
    reservedUsd, settledUsd: entry.costUsd,
    remainingHoldUsd: [...store.reservations.values()].reduce((sum, amount) => sum + amount, 0),
    countAttempts, generationAttempts, result });
}
console.log(JSON.stringify(rows, null, 2));
