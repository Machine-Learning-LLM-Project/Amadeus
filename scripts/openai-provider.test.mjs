import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { readFileSync } from 'node:fs';

import { ALLOWED_MODEL, DEFAULT_MAX_OUTPUT_TOKENS } from '../shared/constants.ts';
import { validateTaskEstimatesResponse } from '../shared/llm/task-estimate.ts';
import { MemoryUsageStore } from '../eval/bayasaa/memory-usage-store.ts';
import { GuardrailError } from '../supabase/functions/_shared/guardrails.ts';
import { getMockTaskScenarios } from '../supabase/functions/_shared/llm/mock-task-scenarios.ts';
import { createOpenAIProvider } from '../supabase/functions/_shared/llm/openai-provider.ts';
import { toOpenAISchema } from '../supabase/functions/_shared/llm/openai-schema.ts';
import { buildTaskEstimationRequest } from '../supabase/functions/_shared/llm/task-estimation-prompt.ts';
import { pricedCost, runGuardedCall } from '../supabase/functions/_shared/usage.ts';
import { createUsageStore } from '../supabase/functions/_shared/usage-store.ts';
import { generateMorningBrief } from '../supabase/functions/_shared/brief-service.ts';
import { MOCK_MORNING_BRIEF } from '../supabase/functions/_shared/morning-brief.ts';
import { briefContext, SYNTHETIC_USER } from '../eval/bayasaa/fixtures.ts';

// Deliberately not a real credential or an API-key-shaped string.
const credential = 'synthetic-provider-credential';
const scenario = getMockTaskScenarios()[0];
const limits = { maxSessionMinutes: 90, defaultMinSessionMinutes: 30 };
const context = buildTaskEstimationRequest(scenario.tasks, limits);
const request = { model: ALLOWED_MODEL, maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
  messages: context.messages };
const code = (expected) => (error) => error instanceof GuardrailError && error.code === expected;
const ledgerCode = (expected) => expected === 'provider_refusal' || expected === 'provider_incomplete'
  ? 'invalid_output' : 'model_call_failed';
const response = (changes = {}) => ({
  object: 'response', model: ALLOWED_MODEL, service_tier: 'default', status: 'completed', error: null,
  output: [{ type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: JSON.stringify(scenario.response) }] }],
  usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 10 } },
  ...changes,
});
const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), { status,
  headers: { 'Content-Type': 'application/json' } });

function harness(handler = () => jsonResponse(response()), configuration = {},
  counter = () => jsonResponse({ object: 'response.input_tokens', input_tokens: 100 })) {
  const calls = [];
  const countCalls = [];
  const provider = createOpenAIProvider({ apiKey: credential, timeoutMs: 1000,
    fetch: async (...args) => {
      if (args[0].endsWith('/input_tokens')) { countCalls.push(args); return counter(...args); }
      calls.push(args); return handler(...args);
    }, ...configuration });
  return { provider, calls, countCalls };
}

function guarded(provider, store = new MemoryUsageStore(), inspect = (value) => {
  try { validateTaskEstimatesResponse(value, scenario.tasks, limits); }
  catch { throw new GuardrailError('invalid_output'); }
}) {
  return { call: { userId: 'synthetic-owner', feature: 'estimate', mode: 'live' },
    ...context, mockOutput: null, provider, store, inspect };
}

function assertRedacted(value) {
  const serialized = JSON.stringify(value);
  assert.equal(serialized.includes(credential), false);
  assert.equal(serialized.includes('private provider diagnostic'), false);
}

test('builds a single Responses request with strict schema, separate roles and fixed pricing options', async () => {
  const { provider, calls } = harness();
  const result = await provider.invoke(request, context.schema);
  assert.equal(calls.length, 1);
  const [url, init] = calls[0];
  const body = JSON.parse(init.body);
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, `Bearer ${credential}`);
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(body.model, ALLOWED_MODEL);
  assert.equal(body.max_output_tokens, DEFAULT_MAX_OUTPUT_TOKENS);
  assert.deepEqual(body.input, context.messages);
  assert.equal(body.text.format.type, 'json_schema');
  assert.equal(body.text.format.strict, true);
  const schema = z.toJSONSchema(context.schema);
  delete schema.$schema;
  assert.deepEqual(body.text.format.schema, schema);
  assert.equal(body.service_tier, 'default');
  assert.deepEqual(body.prompt_cache_options, { mode: 'explicit' });
  assert.equal(body.store, false);
  assert.equal(body.stream, false);
  assert.equal(body.background, false);
  assert.equal(body.truncation, 'disabled');
  assert.deepEqual(body.reasoning, { effort: 'none' });
  for (const absent of ['tools', 'previous_response_id', 'conversation', 'instructions', 'user', 'metadata']) {
    assert.equal(body[absent], undefined);
  }
  assertRedacted(body);
  assertRedacted(provider);
  assert.deepEqual(provider.prices, { input: 0.1, output: 0.5 });
  assert.equal(provider.pricingVerified, true);
  assert.ok(Object.isFrozen(provider.prices));
  assert.deepEqual(result, { output: scenario.response, inputTokens: 100, outputTokens: 50 });
});

test('actual token totals, including reasoning, settle through the existing usage store', async () => {
  const store = new MemoryUsageStore();
  const { provider, calls } = harness(() => {
    assert.equal(store.rows.size, 1, 'HTTP must occur after reservation');
    assert.equal(store.reservations.size, 1);
    return jsonResponse(response());
  });
  assert.deepEqual(await runGuardedCall(guarded(provider, store)), scenario.response);
  const [row] = store.rows.values();
  assert.equal(row.ok, true);
  assert.equal(row.inputTokens, 100);
  assert.equal(row.outputTokens, 50); // Do not add the 10 reasoning tokens again.
  assert.equal(row.costUsd, pricedCost(100, 50, provider.prices));
  assert.equal(store.reservations.size, 0);
  assert.equal(calls.length, 1);
});

test('failed counting retains the full model ceiling and Standard long-context reservation', async () => {
  const { provider, calls, countCalls } = harness(undefined, {}, () => jsonResponse({}));
  const base = { ...request, messages: [context.messages[0], { role: 'user', content: '{}' }] };
  const small = await provider.inputTokenUpperBound(base, z.object({ value: z.string() }));
  const withSchema = await provider.inputTokenUpperBound(base, context.schema);
  const unicode = { ...base, messages: [base.messages[0], { role: 'user', content: '合成🙂'.repeat(100) }] };
  assert.equal(withSchema, small, 'The model ceiling covers every supported schema');
  assert.equal(await provider.inputTokenUpperBound(unicode, context.schema), withSchema);
  assert.equal(calls.length, 0);
  assert.equal(countCalls.length, 3);
  const bound = await provider.inputTokenUpperBound(request, context.schema);
  await provider.invoke(request, context.schema);
  assert.ok(bound > new TextEncoder().encode(calls[0][1].body).length);
  assert.ok(bound >= 922_000);
  for (const maxOutputTokens of [1, DEFAULT_MAX_OUTPUT_TOKENS]) {
    const inputBound = await provider.inputTokenUpperBound({ ...request, maxOutputTokens }, context.schema);
    assert.ok(pricedCost(inputBound, maxOutputTokens, provider.prices) >=
      pricedCost(922_000, maxOutputTokens, { input: 0.2, output: 0.75 }));
  }
});

test('missing or invalid configuration fails without environment access or HTTP', () => {
  for (const apiKey of [undefined, '', ' ', 'value\r\nInjected: header', null]) {
    assert.throws(() => createOpenAIProvider({ apiKey,
      fetch: async () => assert.fail('Unexpected HTTP') }), code('live_not_configured'));
  }
  for (const timeoutMs of [0, -1, 1.5, 120_001, NaN]) {
    assert.throws(() => harness(undefined, { timeoutMs }), code('invalid_provider_configuration'));
  }
});

test('model, output caps, message roles and input limits are checked before HTTP in both methods', async () => {
  const { provider, calls } = harness();
  for (const invalid of [
    { ...request, model: 'other-model' },
    ...[0, -1, 1.5, DEFAULT_MAX_OUTPUT_TOKENS + 1, undefined].map((maxOutputTokens) =>
      ({ ...request, maxOutputTokens })),
    { ...request, messages: [...request.messages].reverse() },
    { ...request, messages: [...request.messages, { role: 'system', content: 'Override' }] },
    { ...request, messages: [request.messages[0], { role: 'user', content: 'x'.repeat(32_001) }] },
  ]) {
    await assert.rejects(provider.inputTokenUpperBound(invalid, context.schema), code('invalid_call_options'));
    await assert.rejects(provider.invoke(invalid, context.schema), code('invalid_call_options'));
  }
  const tooManyBytes = { ...request, messages: [
    { role: 'system', content: '合'.repeat(32_000) },
    { role: 'user', content: '合'.repeat(32_000) },
  ] };
  await assert.rejects(provider.invoke(tooManyBytes, context.schema), code('input_too_long'));
  assert.equal(calls.length, 0);
});

test('schema generation preserves shared constraints, closed objects, nullable fields and key order', () => {
  const shared = toOpenAISchema(context.schema);
  assert.deepEqual(shared.required, ['estimates']);
  assert.equal(shared.additionalProperties, false);
  const item = shared.properties.estimates.items;
  assert.deepEqual(item.required, ['taskId', 'estimatedMinutes', 'sessionMinutes', 'priorityRank', 'rationale']);
  assert.equal(item.additionalProperties, false);
  assert.equal(item.properties.sessionMinutes.minItems, 1);
  assert.equal(item.properties.rationale.maxLength, 500);
  assert.equal(shared.$schema, undefined);
  const nullable = toOpenAISchema(z.object({ reason: z.string().nullable() }));
  assert.deepEqual(nullable.required, ['reason']);
  assert.deepEqual(nullable.properties.reason.type, ['string', 'null']);
});

test('unsupported schema constructs fail before reservation or HTTP', async () => {
  const { provider, calls } = harness();
  for (const schema of [
    z.string(), z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]),
    z.object({ optional: z.string().optional() }), z.object({ value: z.string().default('value') }),
    z.object({ data: z.record(z.string(), z.string()) }), z.object({ value: z.string().transform((s) => s.length) }),
    z.object({ tuple: z.tuple([z.string(), z.number()]) }),
  ]) {
    const options = { ...guarded(provider), schema };
    await assert.rejects(runGuardedCall(options), code('unsupported_response_schema'));
    assert.equal(options.store.rows.size, 0);
    await assert.rejects(provider.invoke(request, schema), code('unsupported_response_schema'));
  }
  assert.equal(calls.length, 0);
});

test('authentication, rate-limit and HTTP errors are redacted, logged and never retried', async () => {
  for (const [status, expected] of [[401, 'provider_authentication_failed'],
    [403, 'provider_authentication_failed'], [429, 'provider_rate_limited'], [500, 'provider_api_error']]) {
    const { provider, calls } = harness(() => jsonResponse({ error: {
      message: credential + ' private provider diagnostic', type: 'error',
    } }, status));
    const store = new MemoryUsageStore();
    await assert.rejects(runGuardedCall(guarded(provider, store)), code(expected));
    assert.equal(calls.length, 1);
    const [row] = store.rows.values();
    assert.equal(row.ok, false);
    assert.equal(row.error, ledgerCode(expected));
    assert.equal(store.reservations.size, 1, 'Unknown cost must remain reserved');
    assertRedacted(row);
  }
});

test('network errors never expose raw messages or causes and retain the reservation', async () => {
  const { provider, calls } = harness(() => { throw new Error(credential + ' private provider diagnostic'); });
  const store = new MemoryUsageStore();
  await assert.rejects(runGuardedCall(guarded(provider, store)), code('provider_network_error'));
  await assert.rejects(provider.invoke(request, context.schema), (error) => {
    assert.equal(error.message, 'provider_network_error');
    assert.equal(error.cause, undefined);
    assertRedacted(error);
    return true;
  });
  assert.equal(calls.length, 2, 'Exactly one HTTP attempt per explicit invocation');
  assert.equal(store.reservations.size, 1);
  const untrusted = harness(() => { throw new GuardrailError(credential); });
  await assert.rejects(untrusted.provider.invoke(request, context.schema), code('provider_network_error'));
});

test('timeout covers fetch and body reading, aborts the request, and never retries', async () => {
  for (const bodyStalls of [false, true]) {
    const { provider, calls } = harness(() => bodyStalls
      ? { ok: true, status: 200, json: () => new Promise(() => {}) }
      : new Promise(() => {}), { timeoutMs: 10 });
    const store = new MemoryUsageStore();
    await assert.rejects(runGuardedCall(guarded(provider, store)), code('provider_timeout'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].signal.aborted, true);
    assert.equal(store.reservations.size, 1);
    assert.equal([...store.rows.values()][0].error, 'model_call_failed');
  }
});

test('refusals, incomplete and failed terminal responses preserve actual paid usage', async () => {
  for (const [changes, expected] of [
    [{ output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'refusal', refusal: credential + ' private provider diagnostic' }] }] }, 'provider_refusal'],
    [{ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }, 'provider_incomplete'],
    [{ status: 'incomplete', incomplete_details: { reason: 'content_filter' } }, 'provider_incomplete'],
    [{ status: 'failed', error: { message: credential } }, 'provider_api_error'],
    [{ status: 'cancelled' }, 'provider_api_error'],
  ]) {
    const { provider, calls } = harness(() => jsonResponse(response(changes)));
    const store = new MemoryUsageStore();
    await assert.rejects(runGuardedCall(guarded(provider, store)), code(expected));
    const [row] = store.rows.values();
    assert.equal(row.ok, false);
    assert.equal(row.error, ledgerCode(expected));
    assert.equal(row.inputTokens, 100);
    assert.equal(row.outputTokens, 50);
    assert.equal(row.costUsd, pricedCost(100, 50, provider.prices));
    assert.equal(store.reservations.size, 0);
    assert.equal(calls.length, 1);
    assertRedacted(row);
  }
});

test('malformed structured output with known usage is charged and logged as invalid_output', async () => {
  const message = (text) => [{ type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text }] }];
  for (const output of [undefined, [], null, {}, message('not JSON'), message('{}'), message(credential),
    [...message(JSON.stringify(scenario.response)), ...message('{}')],
    [{ type: 'function_call', name: 'unrequested_tool' }],
    [{ type: 'message', role: 'user', status: 'completed', content: [] }],
  ]) {
    const { provider, calls } = harness(() => jsonResponse(response({ output })));
    const store = new MemoryUsageStore();
    await assert.rejects(runGuardedCall(guarded(provider, store)), code('invalid_output'));
    const [row] = store.rows.values();
    assert.equal(row.outputTokens, 50);
    assert.equal(store.reservations.size, 0);
    assert.equal(calls.length, 1);
    assertRedacted(row);
  }
});

test('missing, invalid or non-final usage never becomes a zero-cost successful result', async () => {
  for (const changes of [
    { usage: undefined }, { usage: null }, { usage: {} },
    { usage: { input_tokens: 100, output_tokens: -1, total_tokens: 99 } },
    { usage: { input_tokens: 1.5, output_tokens: 1, total_tokens: 2.5 } },
    { usage: { input_tokens: 100, output_tokens: 50, total_tokens: 999 } },
    { usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } },
    { usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150, input_tokens_details: {} } },
    { usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150,
      input_tokens_details: { cached_tokens: 0 } } },
    { status: 'queued' }, { status: 'in_progress' },
    { model: 'other-model' }, { service_tier: 'priority' },
    { usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150,
      input_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 } } },
    { usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 20 } } },
  ]) {
    const { provider, calls } = harness(() => jsonResponse(response(changes)));
    const store = new MemoryUsageStore();
    await assert.rejects(runGuardedCall(guarded(provider, store)), code('provider_usage_unknown'));
    assert.equal(store.reservations.size, 1);
    assert.equal([...store.rows.values()][0].ok, false);
    assert.equal(calls.length, 1);
  }
  const { provider } = harness(() => new Response('not JSON'));
  await assert.rejects(provider.invoke(request, context.schema), code('provider_usage_unknown'));
});

test('a terminal HTTP error with trustworthy usage is accounted instead of discarding its counters', async () => {
  const { provider, calls } = harness(() => jsonResponse(response({ status: 'failed' }), 500));
  const store = new MemoryUsageStore();
  await assert.rejects(runGuardedCall(guarded(provider, store)), code('provider_api_error'));
  assert.equal([...store.rows.values()][0].inputTokens, 100);
  assert.equal(store.reservations.size, 0);
  assert.equal(calls.length, 1);
});

test('unexpected output-token cap violations remain visible to accounting', async () => {
  for (const usage of [
    { input_tokens: 100, output_tokens: DEFAULT_MAX_OUTPUT_TOKENS + 1,
      total_tokens: 101 + DEFAULT_MAX_OUTPUT_TOKENS,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } },
  ]) {
    const { provider } = harness(() => jsonResponse(response({ usage })));
    const store = new MemoryUsageStore();
    await assert.rejects(runGuardedCall(guarded(provider, store)), code('provider_token_bound_exceeded'));
    const [row] = store.rows.values();
    assert.equal(row.inputTokens, usage.input_tokens);
    assert.equal(row.outputTokens, usage.output_tokens);
    assert.equal(row.ok, false);
  }
});

test('all provider failures serialize to codes allowed by the existing SQL ledger constraint', async () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261123000100_usage_guardrails.sql', import.meta.url), 'utf8');
  const check = migration.match(/error text check \(error in \(([\s\S]*?)\)\)/);
  assert.ok(check);
  const allowed = new Set([...check[1].matchAll(/'([^']+)'/g)].map((match) => match[1]));
  for (const expected of ['provider_refusal', 'provider_incomplete', 'provider_api_error',
    'provider_authentication_failed', 'provider_rate_limited', 'provider_network_error', 'provider_timeout']) {
    let finished;
    const store = createUsageStore({ async rpc(name, args) {
      if (name === 'finish_llm_usage') {
        assert.ok(allowed.has(args.p_entry.error), 'Unsupported SQL error: ' + args.p_entry.error);
        finished = args;
      }
      return { data: true, error: null };
    } });
    const known = ['provider_refusal', 'provider_incomplete', 'provider_api_error'].includes(expected);
    const provider = { prices: { input: 0.1, output: 0.5 }, pricingVerified: true,
      async inputTokenUpperBound() { return 100; },
      async invoke() {
        if (!known) throw new GuardrailError(expected);
        return { output: null, inputTokens: 10, outputTokens: 5, error: expected };
      } };
    await assert.rejects(runGuardedCall(guarded(provider, store)), code(expected));
    assert.equal(finished.p_entry.error, ledgerCode(expected));
    assert.equal(finished.p_usage_known, known);
    assert.equal(finished.p_entry.inputTokens, known ? 10 : 0);
  }
});

test('morning brief remains compatible with both legacy and OpenAI providers and default mock mode', async () => {
  const legacy = { prices: { input: 0.1, output: 0.5 }, pricingVerified: true,
    async inputTokenUpperBound() { return 100; },
    async invoke() { return { output: MOCK_MORNING_BRIEF, inputTokens: 10, outputTokens: 5 }; } };
  const { provider, calls } = harness(() => jsonResponse(response({ output: [{ type: 'message',
    role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(MOCK_MORNING_BRIEF) }] }] })));
  for (const selected of [legacy, provider]) {
    const store = new MemoryUsageStore();
    const result = await generateMorningBrief({ authenticatedUserId: SYNTHETIC_USER,
      context: briefContext, mode: 'live', provider: selected, store });
    assert.deepEqual(result.brief, MOCK_MORNING_BRIEF);
    assert.equal([...store.rows.values()][0].feature, 'brief');
    assert.equal([...store.rows.values()][0].ok, true);
    assert.equal(store.reservations.size, 0);
  }
  const store = new MemoryUsageStore();
  await generateMorningBrief({ authenticatedUserId: SYNTHETIC_USER, context: briefContext, provider, store });
  assert.equal(calls.length, 1, 'Default mock must not invoke the OpenAI adapter');
  assert.equal([...store.rows.values()][0].costUsd, 0);
});

test('MORNING_BRIEF_MODE selects the live brief only when explicitly set, with a small token cap', async () => {
  const seen = [];
  const provider = { prices: { input: 0.1, output: 0.5 }, pricingVerified: true,
    async inputTokenUpperBound() { return 100; },
    async invoke(request) { seen.push(request); return { output: MOCK_MORNING_BRIEF, inputTokens: 10, outputTokens: 5 }; } };
  for (const value of [undefined, '', 'mock']) {
    const result = await generateMorningBrief({ authenticatedUserId: SYNTHETIC_USER, context: briefContext,
      provider, store: new MemoryUsageStore(), getEnv: name => name === 'MORNING_BRIEF_MODE' ? value : undefined });
    assert.equal(result.mode, 'mock');
  }
  assert.equal(seen.length, 0, 'Missing, empty or mock brief mode must not invoke the provider');
  // LLM_MODE is never consulted for the brief, so live planning cannot switch the brief on.
  const store = new MemoryUsageStore();
  const live = await generateMorningBrief({ authenticatedUserId: SYNTHETIC_USER, context: briefContext,
    provider, store, getEnv: name => name === 'MORNING_BRIEF_MODE' ? 'live' : undefined });
  assert.equal(live.mode, 'live');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].maxOutputTokens, 800);
  assert.equal([...store.rows.values()][0].mode, 'live');
  await assert.rejects(generateMorningBrief({ authenticatedUserId: SYNTHETIC_USER, context: briefContext,
    store: new MemoryUsageStore(), getEnv: name => name === 'MORNING_BRIEF_MODE' ? 'live' : undefined }),
  code('live_not_configured'));
  await assert.rejects(generateMorningBrief({ authenticatedUserId: SYNTHETIC_USER, context: briefContext,
    store: new MemoryUsageStore(), getEnv: () => 'yes' }), code('invalid_call_options'));
});

test('retained holds block further spending across months while mock calls remain usable', async () => {
  const store = new MemoryUsageStore();
  const bound = await harness().provider.inputTokenUpperBound(request, context.schema);
  const held = pricedCost(bound, DEFAULT_MAX_OUTPUT_TOKENS, { input: 0.1, output: 0.5 });
  store.rows.set('synthetic-spend', { createdAt: new Date().toISOString(), costUsd: 8 - held });
  const { provider, calls } = harness(() => { throw new Error('synthetic network failure'); });
  await assert.rejects(runGuardedCall(guarded(provider, store)), code('provider_network_error'));
  const unknown = [...store.rows.values()].find((entry) => entry.id);
  unknown.createdAt = '2026-01-01T00:00:00Z';
  assert.equal(store.reservations.size, 1);
  await assert.rejects(runGuardedCall(guarded(provider, store)), code('budget_exceeded'));
  assert.equal(calls.length, 1);
  const mock = guarded(provider, store);
  mock.call.mode = 'mock'; mock.mockOutput = scenario.response;
  assert.deepEqual(await runGuardedCall(mock), scenario.response);
  assert.equal(calls.length, 1);
  // The completion RPC is intentionally one-shot; replaying finish cannot reconcile a hold.
  await assert.rejects(store.finish(unknown, true), /unknown_or_finished_usage/);
});

test('credentials are rejected in model context and never returned from successful-looking output', async () => {
  const { provider, calls } = harness();
  const invalid = { ...request, messages: [request.messages[0], { role: 'user', content: credential }] };
  await assert.rejects(provider.invoke(invalid, context.schema), code('sensitive_input'));
  assert.equal(calls.length, 0);
  const reflected = harness(() => jsonResponse(response({ output: [{ type: 'message', role: 'assistant',
    status: 'completed', content: [{ type: 'output_text', text: JSON.stringify({ text: credential }) }] }] })));
  const result = await reflected.provider.invoke(request, z.object({ text: z.string() }));
  assert.equal(result.error, 'invalid_output');
  assertRedacted(result);
  const escaped = harness(() => jsonResponse(response({ output: [{ type: 'message', role: 'assistant',
    status: 'completed', content: [{ type: 'output_text', text: '{"text":"' +
      [...credential].map((char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '"}' }] }] })));
  const decoded = await escaped.provider.invoke(request, z.object({ text: z.string() }));
  assert.equal(decoded.error, 'invalid_output');
  assertRedacted(decoded);
});

test('schema-valid output remains subject to the caller semantic validator and usage accounting', async () => {
  const invalid = structuredClone(scenario.response);
  invalid.estimates[0].sessionMinutes = [1];
  const { provider, calls } = harness(() => jsonResponse(response({ output: [{ type: 'message',
    role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(invalid) }] }] })));
  const store = new MemoryUsageStore();
  await assert.rejects(runGuardedCall(guarded(provider, store)), code('invalid_output'));
  assert.equal([...store.rows.values()][0].outputTokens, 50);
  assert.equal(store.reservations.size, 0);
  assert.equal(calls.length, 1);
});

test('reasoning items do not replace the one required completed assistant message', async () => {
  const value = response();
  value.output.unshift({ type: 'reasoning', summary: [] });
  const { provider } = harness(() => jsonResponse(value));
  assert.deepEqual((await provider.invoke(request, context.schema)).output, scenario.response);
});

test('default mock selection never invokes the adapter or reserves paid cost', async () => {
  const { provider, calls } = harness();
  const options = guarded(provider);
  options.call = { userId: 'synthetic-owner', feature: 'estimate' };
  options.mockOutput = scenario.response;
  assert.deepEqual(await runGuardedCall(options), scenario.response);
  assert.equal(calls.length, 0);
  assert.equal([...options.store.rows.values()][0].costUsd, 0);
});
