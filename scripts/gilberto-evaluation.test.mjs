import assert from 'node:assert/strict';
import test from 'node:test';
import { assignedCases, demonstration } from '../eval/gilberto/fixtures.mjs';
import { evaluateCase, calendarViolations } from '../eval/gilberto/evaluate.mjs';

test.beforeEach(context => context.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected network')));
for (const spec of assignedCases()) test(`${spec.name}: original acceptance criteria remain explicit`, async () => {
  const before = structuredClone(spec.input);
  const result = await evaluateCase(spec);
  assert.equal(result.structured, true); assert.equal(result.checkerValid, true);
  assert.deepEqual(result.independentViolations, []); assert.equal(result.outstanding, 0);
  assert.equal(result.success, spec.name !== 'G2');
  if (spec.name === 'G2') { assert.equal(result.accuracy[0].relativeError, 0.5); assert.equal(result.accuracy[0].withinTolerance, false); }
  assert.equal(result.generations, 0); assert.equal(result.simulatedCostUsd, 0); assert.equal(result.reservations, 0);
  assert.deepEqual(spec.input, before);
});
test('scripted live G2 exercises guarded schema/accounting, not model quality', async () => {
  const result = await evaluateCase(assignedCases()[1], true);
  assert.equal(result.success, true); assert.equal(result.generations, 1); assert.equal(result.accountingRows, 1);
  assert.equal(result.reservations, 0); assert.equal(result.estimationSource, 'llm');
  assert.equal(result.explanationSource, 'deterministic_mock'); assert.equal(result.accuracy[0].relativeError, 0);
});
for (const name of ['busy-week', 'overloaded-week']) test(`${name}: coverage and validity are separate`, async () => {
  const result = await evaluateCase({ name, input: demonstration(name) });
  assert.equal(result.success, true); assert.equal(result.required, 1140); assert.equal(result.accepted, 60);
  assert.equal(result.outstanding, name === 'busy-week' ? 0 : 960);
  assert.equal(result.proposed, name === 'busy-week' ? 1080 : 120);
  assert.equal(result.checkerValid, true); assert.deepEqual(result.independentViolations, []);
});
test('independent calendar assertions detect Sunday-off work despite checker limitations', () => {
  const input = demonstration('busy-week');
  assert.ok(calendarViolations(input, [{ taskId: input.tasks[0].id,
    start: '2026-12-06T10:00:00-07:00', end: '2026-12-06T11:00:00-07:00' }]).includes('commitment'));
});
