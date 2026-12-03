import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';

import { createPlanningClient } from '../src/lib/planning-client.ts';
import { createPlanningActions } from '../src/lib/planning-actions.ts';
import { matchesSavedPlan, plannerFingerprint, planningMessage } from '../src/lib/planning-view.ts';
import { PlanningEndpointResponseSchema } from '../shared/schemas/planning-endpoint.ts';
import { projectScheduleBlocks } from '../shared/schemas/planning.ts';
import { entriesForDay } from '../src/components/day-agenda.ts';
import { MemoryUsageStore } from '../eval/bayasaa/memory-usage-store.ts';
import { planAndExplainSchedule } from '../supabase/functions/_shared/planning-service.ts';
import { GuardrailError } from '../supabase/functions/_shared/guardrails.ts';
import { estimateTasks } from '../supabase/functions/_shared/estimation-service.ts';

const userId = '00000000-0000-4000-8000-000000000101';
const taskId = '00000000-0000-4000-8000-000000000201';
const requestId = '00000000-0000-4000-8000-000000000401';
const now = '2026-12-03T08:00:00-07:00';
const task = { id: taskId, userId, title: 'Fictional reading', description: null, course: null,
  dueAt: '2026-12-05T18:00:00-07:00', estimatedMinutes: 120, splittable: true,
  minSessionMinutes: null, priority: 2, status: 'todo', source: 'synthetic', createdAt: now };
const options = { authenticatedUserId: userId, tasks: [task], classes: [], commitments: [],
  preferences: { userId, timezone: 'America/Denver', dayStart: '08:00', dayEnd: '22:00', bufferMinutes: 0, maxSessionMinutes: 90 },
  existingBlocks: [], now, mode: 'mock', explanationMode: 'mock' };

async function saved(changes = {}, dependencies = {}) {
  const result = await planAndExplainSchedule({ ...options, ...changes, store: new MemoryUsageStore() }, dependencies);
  return PlanningEndpointResponseSchema.parse({ status: 'saved', requestId, ...result, persistence: 'saved',
    savedProposalCount: result.workflow.candidate.schedule.blocks.length, reloadRequired: true, error: null, automaticRetryAllowed: false });
}
const complete = await saved();
const partial = await saved({ tasks: [{ ...task, dueAt: '2026-12-03T09:00:00-07:00' }] });
const failedResult = await planAndExplainSchedule({ ...options, store: new MemoryUsageStore() }, {
  estimateTasks: async () => { throw new GuardrailError('budget_exceeded', 'Private diagnostic'); },
});
const failed = PlanningEndpointResponseSchema.parse({ status: 'not_saved', requestId, ...failedResult,
  persistence: 'not_attempted', savedProposalCount: null, reloadRequired: false, error: 'planning_failed', automaticRetryAllowed: false });
const notSaved = (error, persistence = 'not_attempted') => PlanningEndpointResponseSchema.parse({
  ...complete, status: 'not_saved', error, persistence, savedProposalCount: null,
  reloadRequired: persistence !== 'not_attempted' || ['planning_in_progress', 'duplicate_request'].includes(error),
});
const early = error => PlanningEndpointResponseSchema.parse({ status: 'error', requestId: null,
  workflow: null, explanation: null, persistence: 'not_attempted', savedProposalCount: null,
  reloadRequired: ['planning_in_progress', 'duplicate_request'].includes(error), error, automaticRetryAllowed: false });
function planner(response = complete) {
  const candidate = response.workflow.candidate;
  return { tasks: [structuredClone(task)], classes: [], commitments: [], timezone: 'America/Denver',
    today: '2026-12-03', now: Date.parse(now), blocks: projectScheduleBlocks(candidate.schedule.blocks,
      candidate.acceptedBlocks, candidate.renumbered).map(block => ({ ...block, id: randomUUID() })) };
}
function transport({ payload = complete, status = 200, throws = false, identity = userId,
  sessionError = null, uuid = () => requestId, delay = null, malformed = false } = {}) {
  const calls = [];
  const client = createClient('https://synthetic.invalid', 'synthetic-public-key', {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      if (delay) await delay;
      if (throws) throw new Error('Private transport details');
      return malformed ? new Response('<html>unavailable</html>', { status, headers: { 'content-type': 'text/html' } })
        : Response.json(payload, { status });
    } },
  });
  const request = createPlanningClient({ functions: client.functions, randomUUID: uuid,
    auth: { getSession: async () => ({ data: { session: identity ? { user: { id: identity }, access_token: 'synthetic-session' } : null }, error: sessionError }) } });
  return { request, calls };
}
function actions(reply = { kind: 'response', response: complete }, data = planner()) {
  const state = { calls: 0, reads: 0, decisions: [], published: [], data, reply, delay: null,
    readThrows: false, decisionThrows: false, snapshot: planner() };
  const controller = createPlanningActions({ request: async () => { state.calls++; if (state.delay) await state.delay; return state.reply; },
    reload: async () => { state.reads++; if (state.readThrows) throw new Error('Private read'); return state.data; },
    decide: async (id, status) => { state.decisions.push([id, status]); if (state.decisionThrows) throw new Error('Private decision'); return true; },
    publish: value => state.published.push(value) });
  return { controller: { ...controller, plan: () => controller.plan(state.snapshot) }, state, last: () => state.published.at(-1) };
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

test.beforeEach(context => { context.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected network')); });

test('actual Supabase SDK sends one authenticated POST containing only a valid request UUID', async () => {
  const { request, calls } = transport();
  assert.equal((await request(userId)).kind, 'response');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://synthetic.invalid/functions/v1/plan-week');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(new Headers(calls[0].init.headers).get('authorization'), 'Bearer synthetic-session');
  assert.deepEqual(JSON.parse(calls[0].init.body), { requestId });
});

test('every explicit request gets a fresh UUID and malformed UUIDs never reach the endpoint', async () => {
  const { request, calls } = transport({ payload: early('missing_preferences'), uuid: randomUUID });
  await request(userId); await request(userId);
  assert.notEqual(JSON.parse(calls[0].init.body).requestId, JSON.parse(calls[1].init.body).requestId);
  const invalid = transport({ uuid: () => 'not-a-uuid' });
  await invalid.request(userId); assert.equal(invalid.calls.length, 0);
});

test('missing, changed and errored sessions cannot invoke planning', async () => {
  for (const config of [{ identity: null }, { identity: 'another-account' }, { sessionError: new Error('Private') }]) {
    const { request, calls } = transport(config);
    assert.equal((await request(userId)).kind, 'authentication'); assert.equal(calls.length, 0);
  }
});

test('HTTP errors preserve schema-validated structured bodies through FunctionsHttpError', async () => {
  for (const [status, payload] of [[401, early('authentication_required')], [409, notSaved('schedule_changed', 'conflict')],
    [503, notSaved('persistence_unknown', 'unknown')], [503, failed]]) {
    const { request, calls } = transport({ status, payload });
    const result = await request(userId);
    assert.equal(result.kind, 'response'); assert.deepEqual(result.response, payload); assert.equal(calls.length, 1);
  }
});

test('malformed, mismatched and contradictory response bodies are rejected', async () => {
  for (const payload of [{}, { ...complete, requestId: randomUUID() }, { ...complete, automaticRetryAllowed: true },
    { ...complete, savedProposalCount: 999 }, { ...complete, workflow: null }]) {
    const { request } = transport({ payload }); assert.equal((await request(userId)).kind, 'invalid_response');
  }
  for (const status of [200, 404, 500]) {
    const { request } = transport({ malformed: true, status }); assert.equal((await request(userId)).kind, 'invalid_response');
  }
  assert.equal((await transport({ payload: complete, status: 500 }).request(userId)).kind, 'invalid_response');
});

test('network failure performs exactly one SDK request and exposes no transport diagnostics', async () => {
  const { request, calls } = transport({ throws: true }); const result = await request(userId);
  assert.deepEqual(result, { kind: 'unavailable' }); assert.equal(calls.length, 1);
});

test('transport lock blocks overlapping requests across consumers and releases after failure', async () => {
  const gate = deferred(); const { request, calls } = transport({ delay: gate.promise, throws: true });
  const first = request(userId); assert.equal((await request(userId)).kind, 'busy');
  gate.resolve(); await first; await request(userId); assert.equal(calls.length, 2);
});

test('successful complete result reloads persistent IDs and shows its matching explanation', async () => {
  const { controller, state, last } = actions(); const original = structuredClone(state.data);
  await controller.plan(); assert.equal(state.calls, 1); assert.equal(state.reads, 1);
  assert.match(last().message, /Complete plan saved/); assert.equal(last().saved.response.status, 'saved');
  assert.equal(last().saved.fingerprint, plannerFingerprint(state.data)); assert.deepEqual(state.data, original);
  assert.ok(state.data.blocks.every(block => !complete.workflow.candidate.schedule.blocks.some(old => old.id === block.id)));
  assert.equal(last().busy, null);
});

test('partial result retains outstanding per-task work and heuristic unplaced reasons', async () => {
  assert.equal(partial.workflow.status, 'partial');
  const { controller, state, last } = actions({ kind: 'response', response: partial }, planner(partial));
  state.snapshot.tasks[0].dueAt = '2026-12-03T09:00:00-07:00'; state.data.tasks = structuredClone(state.snapshot.tasks);
  await controller.plan(); assert.match(last().message, /Partial plan.*outstanding/);
  assert.ok(last().saved.response.explanation.explanation.tasks[0].outstandingMinutes > 0);
  assert.equal(last().saved.response.explanation.explanation.tasks[0].unplacedReason, 'no_time');
});

test('mock estimates and deterministic explanation retain separate provenance', async () => {
  assert.equal(complete.workflow.candidate.estimation.aiGenerated, false);
  assert.ok(complete.workflow.candidate.schedule.blocks.every(block => !block.aiGenerated));
  assert.equal(complete.explanation.source, 'deterministic_mock'); assert.equal(complete.explanation.aiGenerated, false);
});

test('simulated live estimates keep AI proposal provenance with a deterministic explanation', async () => {
  let generations = 0;
  const live = await saved({ mode: 'live', provider: { prices: { input: 0.1, output: 0.5 }, pricingVerified: true,
    inputTokenUpperBound: async () => 100, invoke: async () => {
      generations++;
      return { output: { estimates: [{ taskId, estimatedMinutes: 120, sessionMinutes: [60, 60], priorityRank: 1,
        rationale: 'Synthetic live estimate.' }] }, inputTokens: 50, outputTokens: 50 };
    } } });
  const { controller, last } = actions({ kind: 'response', response: live }, planner(live));
  await controller.plan();
  assert.ok(last().saved.response.workflow.candidate.schedule.blocks.every(block => block.aiGenerated));
  assert.equal(last().saved.response.explanation.source, 'deterministic_mock');
  assert.equal(generations, 1);
});

test('warnings and accepted records survive the real backend composition and persistent-ID reload', async () => {
  const accepted = { id: randomUUID(), taskId, start: now, end: '2026-12-03T08:30:00-07:00',
    sessionIndex: 1, sessionCount: 1, status: 'accepted', aiGenerated: true };
  const response = await saved({ existingBlocks: [accepted], tasks: [{ ...task, dueAt: '2026-12-03T09:30:00-07:00' }] });
  assert.deepEqual(response.workflow.candidate.acceptedBlocks, [accepted]);
  assert.ok(response.workflow.candidate.schedule.warnings.length > 0);
  assert.equal(response.explanation.explanation.tasks[0].acceptedMinutes, 30);
  const loaded = planner(response); loaded.tasks[0].dueAt = '2026-12-03T09:30:00-07:00';
  const { controller, state, last } = actions({ kind: 'response', response }, loaded); state.snapshot = structuredClone(loaded);
  await controller.plan(); assert.ok(last().saved);
});

test('rapid clicks are locked before the first await without scheduling an automatic retry', async () => {
  const { controller, state } = actions(); const gate = deferred(); state.delay = gate.promise;
  const first = controller.plan(); await controller.plan(); await controller.plan();
  assert.equal(state.calls, 1); gate.resolve(); await first; assert.equal(state.calls, 1);
});

test('budget failure does not reload, display diagnostics or replace existing work', async () => {
  const { controller, state, last } = actions({ kind: 'response', response: failed }); const original = structuredClone(state.data);
  await controller.plan(); assert.equal(state.calls, 1); assert.equal(state.reads, 0); assert.equal(last().saved, null);
  assert.match(last().message, /budget/); assert.doesNotMatch(last().message, /Private/); assert.deepEqual(state.data, original);
});

test('conflict, uncertain save and rejection reload exactly once without another planning call', async () => {
  for (const [error, persistence] of [['schedule_changed', 'conflict'], ['inputs_changed', 'conflict'],
    ['persistence_unknown', 'unknown'], ['persistence_rejected', 'rejected']]) {
    const { controller, state, last } = actions({ kind: 'response', response: notSaved(error, persistence) });
    await controller.plan(); assert.equal(state.calls, 1); assert.equal(state.reads, 1); assert.equal(last().saved, null);
    assert.doesNotMatch(last().message, /Complete plan saved/);
  }
});

test('unknown transport and invalid responses refresh for possible persistence, with no retry', async () => {
  for (const kind of ['unavailable', 'invalid_response', 'busy']) {
    const { controller, state, last } = actions({ kind }); await controller.plan();
    assert.equal(state.calls, 1); assert.equal(state.reads, 1); assert.equal(last().saved, null);
  }
});

test('refresh failure after acknowledged persistence remains a saved outcome', async () => {
  const { controller, state, last } = actions(); state.readThrows = true;
  await controller.plan(); assert.match(last().message, /save was acknowledged.*could not be refreshed/);
  assert.equal(state.calls, 1); assert.equal(last().saved, null); assert.equal(last().busy, null);
});

test('uncertainty plus failed reload remains uncertain and preserves loaded data', async () => {
  const { controller, state, last } = actions({ kind: 'response', response: notSaved('persistence_unknown', 'unknown') });
  const before = structuredClone(state.data); state.readThrows = true; await controller.plan();
  assert.match(last().message, /save could not be confirmed/); assert.equal(last().saved, null); assert.deepEqual(state.data, before);
});

test('different saved blocks suppress stale explanations instead of replacing the refreshed schedule', async () => {
  const { controller, state, last } = actions(); state.data.blocks[0].status = 'accepted';
  await controller.plan(); assert.equal(last().saved, null); assert.match(last().message, /since changed/);
});

test('task edits while planning suppress explanations even when saved blocks still match', async () => {
  const { controller, state, last } = actions(); state.data.tasks[0].title = 'Changed fictional task';
  await controller.plan(); assert.equal(last().saved, null);
});

test('fingerprints ignore time and row ordering but detect accepted decisions and changed inputs', () => {
  const data = planner(); const copy = structuredClone(data); copy.now++; copy.today = '2026-12-04'; copy.blocks.reverse();
  assert.equal(plannerFingerprint(data), plannerFingerprint(copy));
  copy.blocks[0].status = 'accepted'; assert.notEqual(plannerFingerprint(data), plannerFingerprint(copy));
  assert.equal(matchesSavedPlan(complete, data), true); assert.equal(matchesSavedPlan(complete, copy), false);
});

test('blur, unmount and account invalidation discard an old asynchronous response without retrying', async () => {
  const { controller, state, last } = actions(); const gate = deferred(); state.delay = gate.promise;
  const pending = controller.plan(); controller.invalidate(); gate.resolve(); await pending;
  assert.equal(state.calls, 1); assert.equal(state.reads, 0); assert.equal(last().saved, null); assert.equal(last().message, '');
});

test('invalidation during reload discards an explanation from the old view', async () => {
  const gate = deferred(); const published = [];
  const controller = createPlanningActions({ request: async () => ({ kind: 'response', response: complete }),
    reload: () => gate.promise, decide: async () => true, publish: state => published.push(state) });
  const pending = controller.plan(planner()); await Promise.resolve(); controller.invalidate(); gate.resolve(planner()); await pending;
  assert.equal(published.at(-1).saved, null); assert.equal(published.at(-1).message, '');
});

test('accept and reject use persistent IDs, clear explanations and refresh without planning', async () => {
  for (const decision of ['accepted', 'rejected']) {
    const { controller, state, last } = actions(); await controller.plan();
    const id = state.data.blocks[0].id; await controller.decide(id, decision);
    assert.deepEqual(state.decisions, [[id, decision]]); assert.equal(last().saved, null);
    assert.equal(state.calls, 1); assert.equal(state.reads, 2); assert.match(last().message, /Session/);
    const records = { ...state.data, blocks: [{ ...state.data.blocks[0], status: decision }] };
    const entries = entriesForDay('2026-12-03', records);
    assert.equal(entries.length, decision === 'rejected' ? 0 : 1);
    if (decision === 'accepted') assert.equal(entries[0].proposalId, undefined);
  }
});

test('failed decisions keep loaded records and release the action lock', async () => {
  const { controller, state, last } = actions(); state.decisionThrows = true; state.readThrows = true;
  await controller.decide(state.data.blocks[0].id, 'accepted'); assert.equal(last().busy, null);
  assert.equal(last().saved, null); assert.match(last().message, /could not be confirmed/); assert.equal(state.calls, 0);
});

test('all endpoint errors have understandable messages without exposing internal metadata', () => {
  for (const error of ['missing_preferences', 'invalid_request', 'invalid_configuration', 'authentication_required',
    'database_unavailable', 'record_limit', 'planning_in_progress', 'duplicate_request', 'coordinator_full']) {
    assert.ok(planningMessage(early(error)).length > 15);
    assert.equal(planningMessage(early(error)).includes(error), false);
  }
});

test('unresolved planning never exposes diagnostic notes or changes a saved schedule', async () => {
  const result = await planAndExplainSchedule({ ...options, store: new MemoryUsageStore() }, {
    validateSchedule: schedule => ({ ok: false, violations: [{ kind: 'outside_hours',
      blockIds: [schedule.blocks[0].id], message: 'Synthetic checker rejection.' }] }),
  });
  assert.equal(result.workflow.status, 'unresolved');
  const response = PlanningEndpointResponseSchema.parse({ ...failed, ...result, error: 'unresolved' });
  const { controller, state, last } = actions({ kind: 'response', response }); const before = structuredClone(state.data);
  await controller.plan(); assert.equal(last().saved, null); assert.equal(state.reads, 0); assert.deepEqual(state.data, before);
});

test('guarded accounting and guardrail failures remain visible without another frontend call', async () => {
  for (const reason of ['usage_store_unavailable', 'provider_usage_unknown', 'instruction_attempt', 'invalid_live_configuration']) {
    const result = await planAndExplainSchedule({ ...options, store: new MemoryUsageStore() }, {
      estimateTasks: async () => { throw new GuardrailError(reason, 'Private accounting or provider diagnostic'); },
    });
    const response = PlanningEndpointResponseSchema.parse({ ...failed, ...result });
    const { controller, state, last } = actions({ kind: 'response', response }); await controller.plan();
    assert.equal(state.calls, 1); assert.equal(state.reads, 0); assert.equal(last().saved, null);
    assert.doesNotMatch(last().message, /Private/);
    if (['usage_store_unavailable', 'provider_usage_unknown'].includes(reason)) assert.match(last().message, /accounting/);
  }
});

test('disabled and unauthenticated actions make no refresh or follow-up planning request', async () => {
  for (const kind of ['disabled', 'authentication']) {
    const { controller, state, last } = actions({ kind }); await controller.plan();
    assert.equal(state.calls, 1); assert.equal(state.reads, 0); assert.equal(last().saved, null);
  }
});

test('navigating away during a session decision cannot reload or publish old account records', async () => {
  const gate = deferred(); const published = []; let reads = 0;
  const controller = createPlanningActions({ request: async () => assert.fail('Unexpected planning'),
    reload: async () => { reads++; return planner(); }, decide: () => gate.promise, publish: value => published.push(value) });
  const pending = controller.decide(randomUUID(), 'accepted'); controller.invalidate(); gate.resolve(true); await pending;
  assert.equal(reads, 0); assert.equal(published.at(-1).message, ''); assert.equal(published.at(-1).busy, null);
});

test('returning to Schedule during planning reloads the completed save without another request', async () => {
  const { controller, state, last } = actions(); const gate = deferred(); state.delay = gate.promise;
  const pending = controller.plan(); controller.blur(); controller.focus();
  assert.equal(last().busy, 'plan'); gate.resolve(); await pending;
  assert.equal(state.calls, 1); assert.equal(state.reads, 1);
  assert.equal(last().saved.response.status, 'saved'); assert.match(last().message, /Complete plan saved/);
  assert.equal(last().busy, null);
});

test('returning during planning still exposes accounting failure without retrying', async () => {
  const { controller, state, last } = actions({ kind: 'response', response: failed }); const gate = deferred(); state.delay = gate.promise;
  const pending = controller.plan(); controller.blur(); controller.focus(); gate.resolve(); await pending;
  assert.equal(state.calls, 1); assert.equal(state.reads, 0); assert.equal(last().saved, null); assert.match(last().message, /budget/);
});

test('a retained partial diagnostic candidate after an accounting failure cannot become saved notes', async () => {
  let calls = 0;
  const result = await planAndExplainSchedule({ ...options, mode: 'live', store: new MemoryUsageStore(),
    tasks: [{ ...task, estimatedMinutes: 140, minSessionMinutes: 40, dueAt: '2026-12-03T11:00:00-07:00' }],
    commitments: [{ id: 'synthetic-commitment', userId, title: 'Fictional appointment', kind: 'other',
      startAt: '2026-12-03T09:20:00-07:00', endAt: '2026-12-03T10:00:00-07:00' }],
    provider: { prices: { input: 0.1, output: 0.5 }, pricingVerified: true, inputTokenUpperBound: async () => 100,
      invoke: async () => ({ output: { estimates: [{ taskId, estimatedMinutes: 140, sessionMinutes: [60, 80],
        priorityRank: 1, rationale: 'Synthetic live estimate.' }] }, inputTokens: 50, outputTokens: 50 }) },
  }, { estimateTasks: async args => {
    calls++; if (calls === 2) throw new GuardrailError('usage_store_unavailable', 'Private settlement diagnostic');
    return estimateTasks(args);
  } });
  assert.equal(result.workflow.status, 'failed'); assert.ok(result.workflow.candidate);
  assert.equal(result.workflow.candidate.checkResult.ok, true); assert.equal(calls, 2);
  const response = PlanningEndpointResponseSchema.parse({ ...failed, ...result });
  const { controller, state, last } = actions({ kind: 'response', response }); await controller.plan();
  assert.equal(last().saved, null); assert.match(last().message, /accounting/); assert.equal(state.calls, 1); assert.equal(state.reads, 0);
});

test('a response that finishes after leaving the view does not reload or publish private records', async () => {
  const { controller, state, last } = actions(); const gate = deferred(); state.delay = gate.promise;
  const pending = controller.plan(); controller.blur(); gate.resolve(); await pending;
  assert.equal(state.reads, 0); assert.equal(state.calls, 1); assert.equal(last().saved, null); assert.equal(last().message, '');
  controller.focus(); assert.equal(last().saved, null); assert.equal(last().busy, null);
});

test('returning while a save refresh is pending discards that stale read and clears the lock', async () => {
  const gate = deferred(); const published = [];
  const controller = createPlanningActions({ request: async () => ({ kind: 'response', response: complete }),
    reload: () => gate.promise, decide: async () => true, publish: value => published.push(value) });
  const pending = controller.plan(planner()); await Promise.resolve(); controller.blur(); controller.focus();
  gate.resolve(null); await pending;
  assert.equal(published.at(-1).saved, null); assert.match(published.at(-1).message, /save was acknowledged/);
  assert.equal(published.at(-1).busy, null);
});

test('an empty complete plan does not suggest there are new sessions awaiting acceptance', async () => {
  const response = await saved({ tasks: [] });
  const { controller, state, last } = actions({ kind: 'response', response }, { ...planner(response), tasks: [] });
  state.snapshot.tasks = []; await controller.plan();
  assert.equal(response.savedProposalCount, 0); assert.match(last().message, /No new sessions were proposed/);
  assert.doesNotMatch(last().message, /need your acceptance/); assert.ok(last().saved);
});

test('a response belonging to another account is rejected even when its contracts are valid', async () => {
  const other = structuredClone(complete); other.workflow.candidate.schedule.userId = 'another-account';
  PlanningEndpointResponseSchema.parse(other);
  assert.equal((await transport({ payload: other }).request(userId)).kind, 'invalid_response');
});

test('frontend source has no server imports, direct proposal writes or obsolete local planning path', () => {
  function walk(folder) { return readdirSync(folder, { withFileTypes: true }).flatMap(item => item.isDirectory()
    ? walk(`${folder}/${item.name}`) : /\.tsx?$/.test(item.name) ? [`${folder}/${item.name}`] : []); }
  for (const path of walk('src')) {
    const source = readFileSync(path, 'utf8');
    assert.doesNotMatch(source, /(?:from\s*|import\s*\()["'][^"']*(?:supabase\/functions|eval\/|_shared\/)/, path);
  }
  const source = readFileSync('src/lib/planner.ts', 'utf8');
  assert.doesNotMatch(source, /buildSchedule|replace_proposals|planOnce/);
  assert.match(source, /eq\('status', 'proposed'\)/);
  assert.match(readFileSync('src/lib/planning-config.ts', 'utf8'), /planningEndpointEnabled = false/);
});
