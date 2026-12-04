import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

import { ALLOWED_MODEL, DEFAULT_MAX_OUTPUT_TOKENS } from '../shared/constants.ts';
import { MemoryUsageStore } from '../eval/bayasaa/memory-usage-store.ts';
import { GuardrailError } from '../supabase/functions/_shared/guardrails.ts';
import { createOpenAIProvider } from '../supabase/functions/_shared/llm/openai-provider.ts';
import { getMockTaskScenarios } from '../supabase/functions/_shared/llm/mock-task-scenarios.ts';
import { buildTaskEstimationRequest } from '../supabase/functions/_shared/llm/task-estimation-prompt.ts';
import { pricedCost, runGuardedCall } from '../supabase/functions/_shared/usage.ts';

const scenario = getMockTaskScenarios()[0];
const context = buildTaskEstimationRequest(scenario.tasks, { maxSessionMinutes: 90, defaultMinSessionMinutes: 30 });
const prices = { input: 0.1, output: 0.5 };
const oldBound = (cap = DEFAULT_MAX_OUTPUT_TOKENS) => 922_000 * 2 + cap * 3;
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const countResponse = (input_tokens = 800) => json({ object: 'response.input_tokens', input_tokens });
const code = (expected) => (error) => error instanceof GuardrailError && error.code === expected;
function generation(input = 800, output = 120, changes = {}) {
  return json({ object: 'response', model: ALLOWED_MODEL, service_tier: 'default',
    status: 'completed', error: null,
    output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: JSON.stringify(scenario.response) }] }],
    usage: { input_tokens: input, output_tokens: output, total_tokens: input + output,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } }, ...changes });
}
function setup({ count = () => countResponse(), generate = () => generation(), timeoutMs = 1000 } = {}) {
  const calls = [];
  const store = new MemoryUsageStore();
  const provider = createOpenAIProvider({ apiKey: 'synthetic-provider-credential', timeoutMs,
    fetch: async (url, init) => {
      const call = { url, init, body: JSON.parse(init.body), held: [...store.reservations.values()] };
      calls.push(call);
      if (url === 'https://api.openai.com/v1/responses/input_tokens') return count(call);
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.ok(store.reservations.size > 0, 'Generation must follow successful reservation');
      return generate(call);
    } });
  const options = { call: { userId: null, feature: 'estimate', mode: 'live' },
    ...context, messages: structuredClone(context.messages), inspect() {}, mockOutput: null, store, provider };
  return { calls, provider, store, options };
}

test('count includes schema, system instructions and task data before the exact generation input is reserved', async () => {
  const { calls, options, store } = setup();
  assert.deepEqual(await runGuardedCall(options), scenario.response);
  assert.equal(calls.length, 2);
  const [count, generated] = calls;
  assert.deepEqual(count.held, []);
  assert.deepEqual(generated.held, [pricedCost(800, DEFAULT_MAX_OUTPUT_TOKENS, prices)]);
  assert.deepEqual(Object.keys(count.body).sort(), ['model', 'input', 'text', 'reasoning', 'truncation', 'access_programs'].sort());
  for (const key of Object.keys(count.body)) assert.deepEqual(count.body[key], generated.body[key]);
  assert.deepEqual(count.body.input, context.messages);
  assert.equal(count.body.text.format.strict, true);
  assert.equal(count.body.text.format.schema.properties.estimates.items.additionalProperties, false);
  assert.deepEqual(count.body.access_programs, { cyber: 'standard' });
  assert.equal(generated.body.store, false);
  assert.equal(generated.body.service_tier, 'default');
  assert.deepEqual(generated.body.prompt_cache_options, { mode: 'explicit' });
  const [row] = store.rows.values();
  assert.equal(row.costUsd, pricedCost(800, 120, prices));
  assert.equal(row.inputTokens, 800);
  assert.equal(store.rows.size, 1, 'Free counting creates no paid-call ledger row');
  assert.equal(store.reservations.size, 0);
});

test('representative exact counts reserve input plus the entire output cap at verified rates', async () => {
  for (const input of [100, 800, 2000, 6000]) {
    for (const cap of [1, DEFAULT_MAX_OUTPUT_TOKENS]) {
      const actualOutput = Math.min(120, cap);
      const { options, calls, store } = setup({ count: () => countResponse(input),
        generate: () => generation(input, actualOutput) });
      options.call.maxOutputTokens = cap;
      await runGuardedCall(options);
      assert.deepEqual(calls[1].held, [pricedCost(input, cap, prices)]);
      assert.ok(calls[1].held[0] < pricedCost(oldBound(cap), cap, prices));
      assert.equal([...store.rows.values()][0].costUsd, pricedCost(input, actualOutput, prices));
    }
  }
});

test('counts at the short-context threshold use its rates; longer contexts retain the conservative ceiling', async () => {
  for (const input of [272_000, 272_001, 922_000]) {
    const { provider, calls } = setup({ count: () => countResponse(input) });
    const request = { model: ALLOWED_MODEL, maxOutputTokens: 1500, messages: context.messages };
    const bound = await provider.inputTokenUpperBound(request, context.schema);
    assert.equal(bound, input === 272_000 ? input : oldBound());
    if (input > 272_000) assert.ok(pricedCost(bound, 1500, prices) >=
      pricedCost(922_000, 1500, { input: 0.2, output: 0.75 }));
    assert.equal(calls.length, 1, 'Preflight must never generate');
  }
});

test('counting HTTP errors, malformed data and network failures fall back without retries', async () => {
  const failures = [
    () => json({ error: 'synthetic failure' }, 401), () => json({}, 429), () => json({}, 500),
    () => json({ object: 'response.input_tokens', input_tokens: 800 }, 503),
    () => new Response('not JSON'), () => json({}), () => json({ object: 'other', input_tokens: 800 }),
    ...[undefined, null, '800', -1, 0, 1.5, 922_001].map((input_tokens) => () =>
      json({ object: 'response.input_tokens', input_tokens })),
    () => { throw new Error('synthetic private counting diagnostic'); },
  ];
  for (const count of failures) {
    const { options, calls, store } = setup({ count });
    await runGuardedCall(options);
    assert.equal(calls.length, 2, 'One count attempt, one separately reserved generation attempt');
    assert.deepEqual(calls[1].held, [pricedCost(oldBound(), 1500, prices)]);
    assert.equal([...store.rows.values()][0].costUsd, pricedCost(800, 120, prices));
    assert.equal(store.reservations.size, 0);
  }
});

test('counting timeout covers HTTP and body reading and cannot abort the reserved generation', async () => {
  for (const count of [
    () => new Promise(() => {}),
    () => ({ ok: true, json: () => new Promise(() => {}) }),
  ]) {
    const { options, calls } = setup({ count, timeoutMs: 10 });
    await runGuardedCall(options);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].init.signal.aborted, true);
    assert.equal(calls[1].init.signal.aborted, false);
    assert.deepEqual(calls[1].held, [pricedCost(oldBound(), 1500, prices)]);
  }
});

test('budget or persistence refusal prevents generation after a free count', async () => {
  for (const failure of [new GuardrailError('budget_exceeded'), new Error('synthetic store unavailable')]) {
    const { options, calls, store } = setup();
    store.reserve = async () => { throw failure; };
    await assert.rejects(runGuardedCall(options), (error) => error === failure);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.endsWith('/input_tokens'));
    assert.equal(store.rows.size, 0);
  }
  const { options, calls, store } = setup();
  store.rows.set('synthetic-spent', { createdAt: new Date().toISOString(), costUsd: 8 });
  await assert.rejects(runGuardedCall(options), code('budget_exceeded'));
  assert.equal(calls.length, 1);
});

test('changed task text or schema cannot consume a reservation for different input', async () => {
  for (const change of [
    (options) => { options.messages[1].content = '{"tasks":[]}'; },
    (options) => { options.messages[1].content = 'x'.repeat(32_001); },
    (options) => { options.schema = z.object({ different: z.string() }); },
  ]) {
    const { options, calls, store } = setup();
    const reserve = store.reserve.bind(store);
    store.reserve = async (...args) => { await reserve(...args); change(options); };
    await assert.rejects(runGuardedCall(options), code('invalid_output'));
    assert.equal(calls.length, 1, 'Changed input must not generate');
    const [row] = store.rows.values();
    assert.equal(row.inputTokens + row.outputTokens, 0);
    assert.equal(row.costUsd, 0);
    assert.equal(store.reservations.size, 0);
  }
});

test('known failed usage settles while unknown usage retains only the request-specific hold', async () => {
  for (const [changes, error, known] of [
    [{ status: 'incomplete' }, 'provider_incomplete', true],
    [{ status: 'failed', error: { message: 'synthetic failure' } }, 'provider_api_error', true],
    [{ usage: undefined }, 'provider_usage_unknown', false],
    [{ service_tier: 'priority' }, 'provider_usage_unknown', false],
    [{ usage: { input_tokens: 800, output_tokens: 120, total_tokens: 920,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 800 } } }, 'provider_usage_unknown', false],
  ]) {
    const { options, store, calls } = setup({ generate: () => generation(800, 120, changes) });
    await assert.rejects(runGuardedCall(options), code(error));
    assert.equal(calls.length, 2);
    const [row] = store.rows.values();
    assert.equal(row.ok, false);
    assert.equal(row.costUsd, known ? pricedCost(800, 120, prices) : 0);
    assert.deepEqual([...store.reservations.values()], known ? [] : [pricedCost(800, 1500, prices)]);
  }
});

test('actual input exceeding its exact count is rejected with actual paid usage recorded', async () => {
  const { options, store, calls } = setup({ generate: () => generation(801, 120) });
  await assert.rejects(runGuardedCall(options), code('provider_token_bound_exceeded'));
  const [row] = store.rows.values();
  assert.equal(row.inputTokens, 801);
  assert.equal(row.outputTokens, 120);
  assert.equal(row.costUsd, pricedCost(801, 120, prices));
  assert.equal(store.reservations.size, 0);
  assert.equal(calls.length, 2);
});

test('existing synchronous and asynchronous bounds still work without count HTTP requests', async () => {
  for (const asynchronous of [false, true]) {
    const { options, store, calls } = setup();
    options.provider = { prices, pricingVerified: true,
      inputTokenUpperBound() { return asynchronous ? Promise.resolve(800) : 800; },
      async invoke() { return { output: scenario.response, inputTokens: 800, outputTokens: 120 }; } };
    assert.deepEqual(await runGuardedCall(options), scenario.response);
    assert.equal(calls.length, 0);
    assert.equal([...store.rows.values()][0].costUsd, pricedCost(800, 120, prices));
  }
});

test('per-call snapshots and counts remain paired when concurrent preflights finish out of order', async () => {
  let releaseFirst;
  const { provider, options, calls, store } = setup({
    count: ({ body }) => {
      if (body.input[1].content.endsWith('  ')) { releaseFirst(); return countResponse(200); }
      return new Promise((resolve) => { releaseFirst = () => resolve(countResponse(100)); });
    },
    generate: ({ body }) => generation(body.input[1].content.endsWith('  ') ? 200 : 100),
  });
  const second = { ...options, provider, messages: structuredClone(options.messages) };
  options.messages[1].content += ' ';
  second.messages[1].content += '  ';
  await Promise.all([runGuardedCall(options), runGuardedCall(second)]);
  assert.equal(calls.length, 4);
  assert.deepEqual([...store.rows.values()].map((row) => row.inputTokens).sort((a, b) => a - b), [100, 200]);
  assert.equal(store.reservations.size, 0);
});

test('a small remaining balance permits an accurately reserved request but never bypasses retained holds', async () => {
  const { options, calls, store } = setup({ generate: () => generation(800, 120, { usage: null }) });
  const reserve = pricedCost(800, 1500, prices);
  store.rows.set('synthetic-spent', { createdAt: new Date().toISOString(), costUsd: 8 - reserve });
  assert.ok(reserve < pricedCost(oldBound(), 1500, prices));
  await assert.rejects(runGuardedCall(options), code('provider_usage_unknown'));
  assert.deepEqual([...store.reservations.values()], [reserve]);
  await assert.rejects(runGuardedCall(options), code('budget_exceeded'));
  assert.equal(calls.filter((call) => !call.url.endsWith('/input_tokens')).length, 1);
  assert.equal(calls.filter((call) => call.url.endsWith('/input_tokens')).length, 2);
});
