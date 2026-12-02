import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApplicationMockEstimates, MAX_MOCK_SESSIONS } from '../supabase/functions/_shared/llm/application-mock-estimates.ts';
import { getMockTaskScenarios } from '../supabase/functions/_shared/llm/mock-task-scenarios.ts';
import { GuardrailError } from '../supabase/functions/_shared/guardrails.ts';
import { validateTaskEstimatesResponse } from '../shared/llm/task-estimate.ts';
import { DEFAULT_MIN_SESSION_MINUTES } from '../shared/scheduler/scheduler.ts';

function task(changes = {}) {
  return { ...getMockTaskScenarios()[1].tasks[0], id: 'application-task-a',
    userId: 'synthetic-owner', title: 'Fictional assignment',
    description: 'Synthetic assignment details.', source: 'manual',
    createdAt: '2026-11-21T09:00:00-07:00', splittable: true, ...changes };
}

function estimate(tasks, maxSessionMinutes = 90) {
  const limits = { maxSessionMinutes, defaultMinSessionMinutes: DEFAULT_MIN_SESSION_MINUTES };
  return validateTaskEstimatesResponse(buildApplicationMockEstimates(tasks, limits), tasks, limits);
}

test('ordinary tasks accept different IDs, owners, metadata, descriptions and empty lists', () => {
  const tasks = [task({ id: 'new-task', userId: 'different-owner', description: 'Read synthetic notes.' })];
  const result = estimate(tasks);
  assert.equal(result.estimates[0].taskId, 'new-task');
  assert.deepEqual((estimate([])).estimates, []);
});

test('ranking uses deadline instants, stored priority and ID independently of input order', () => {
  const tasks = [task({ id: 'z', priority: 1 }), task({ id: 'b', priority: 5,
    dueAt: '2026-11-21T17:00:00Z' }), task({ id: 'a', priority: 5,
    dueAt: '2026-11-21T17:00:00Z' })];
  const before = structuredClone(tasks);
  const first = estimate(tasks);
  const second = estimate([...tasks].reverse());
  const ranks = (result) => Object.fromEntries(result.estimates.map((e) => [e.taskId, e.priorityRank]));
  assert.deepEqual(ranks(first), { z: 3, b: 2, a: 1 });
  assert.deepEqual(ranks(second), ranks(first));
  assert.deepEqual(tasks, before);
  assert.deepEqual(estimate(tasks), first);
});

test('splits conserve exact minutes, respect maximums and use scheduler or task minimums', () => {
  for (const [total, max, min, expected] of [
    [200, 90, null, [67, 67, 66]], [61, 60, null, [31, 30]],
    [40, 20, 20, [20, 20]], [20, 90, 120, [20]], [90, 90, null, [90]],
  ]) {
    const result = estimate([task({ estimatedMinutes: total, minSessionMinutes: min })], max);
    assert.deepEqual(result.estimates[0].sessionMinutes, expected);
    assert.equal(result.estimates[0].estimatedMinutes, total);
  }
});

test('adapted fixture splits get accurate mock rationales while unchanged estimates remain exact', () => {
  const scenario = getMockTaskScenarios()[0];
  const result = estimate(scenario.tasks, 45);
  const lab = result.estimates[1];
  assert.deepEqual(lab.sessionMinutes, [40, 40, 40]);
  assert.match(lab.rationale, /120 minutes in 3 session/);
  assert.match(lab.rationale, /No LLM was called/);
  assert.notEqual(lab.rationale, scenario.response.estimates[1].rationale);
  assert.deepEqual(result.estimates[0], scenario.response.estimates[0]);
  assert.deepEqual(estimate(scenario.tasks), scenario.response);
});

test('all unchanged fixtures retain exact values and responses remain independent', () => {
  for (const scenario of getMockTaskScenarios()) {
    assert.deepEqual(estimate(scenario.tasks), scenario.response);
    const changed = estimate(scenario.tasks);
    changed.estimates[0].sessionMinutes[0] = 999;
    assert.deepEqual(estimate(scenario.tasks), scenario.response);
  }
});

test('impossible constraints fail explicitly without changing task durations', () => {
  for (const changes of [
    { estimatedMinutes: 100, minSessionMinutes: 60 },
    { estimatedMinutes: 100, minSessionMinutes: 100 },
    { estimatedMinutes: 100, splittable: false },
  ]) {
    const tasks = [task(changes)];
    const before = structuredClone(tasks);
    assert.throws(() => estimate(tasks), (error) =>
      error instanceof GuardrailError && error.code === 'incompatible_duration_constraints');
    assert.deepEqual(tasks, before);
  }
});

test('session allocation accepts the exact cap and rejects excessive or enormous totals', () => {
  const atLimit = estimate([task({ estimatedMinutes: MAX_MOCK_SESSIONS * 90 })]);
  assert.equal(atLimit.estimates[0].sessionMinutes.length, MAX_MOCK_SESSIONS);
  for (const estimatedMinutes of [(MAX_MOCK_SESSIONS + 1) * 90, 2 ** 40]) {
    assert.throws(() => estimate([task({ estimatedMinutes })]), (error) =>
      error instanceof GuardrailError && error.code === 'too_many_mock_sessions');
  }
});

test('allocation cap applies to the entire response across multiple tasks', () => {
  const half = Math.floor(MAX_MOCK_SESSIONS / 2);
  const tasks = [task({ id: 'a', estimatedMinutes: half * 90 }),
    task({ id: 'b', estimatedMinutes: (MAX_MOCK_SESSIONS - half) * 90 })];
  assert.equal(estimate(tasks).estimates.reduce((sum, e) => sum + e.sessionMinutes.length, 0),
    MAX_MOCK_SESSIONS);
  tasks[1].estimatedMinutes += 90;
  assert.throws(() => estimate(tasks), (error) =>
    error instanceof GuardrailError && error.code === 'too_many_mock_sessions');
});
