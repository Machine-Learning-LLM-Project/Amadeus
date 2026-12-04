import { z } from 'zod';

import { scheduleBlockToInsert } from '../../../shared/db.ts';
import { validateTaskEstimatesResponse } from '../../../shared/llm/task-estimate.ts';
import { PlanningResultSchema } from '../../../shared/schemas/planning-endpoint.ts';
import { DEFAULT_MIN_SESSION_MINUTES } from '../../../shared/scheduler/scheduler.ts';
import { checkText } from './guardrails.ts';
import { buildDeterministicExplanation, buildScheduleExplanationContext } from './llm/schedule-explanation-prompt.ts';
import { PlanningEndpointError, type PlanningRecords } from './planning-records.ts';
import type { planAndExplainSchedule } from './planning-service.ts';

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

export function prepareProposalReplacement(
  input: Awaited<ReturnType<typeof planAndExplainSchedule>>, records: PlanningRecords, userId: string, planningTime: string,
) {
  const { workflow, explanation } = PlanningResultSchema.parse(input);
  if (workflow.status === 'failed') throw new PlanningEndpointError('planning_failed', workflow.failure.error === 'invalid_input' ? 422 : 503);
  if (workflow.status === 'unresolved') throw new PlanningEndpointError('unresolved', 422);
  if (explanation.persistenceBlocked || explanation.explanation === null) {
    throw new PlanningEndpointError('explanation_blocked', 503);
  }
  const candidate = workflow.candidate;
  validateTaskEstimatesResponse(candidate.estimation, records.tasks.filter(task => task.status === 'todo' || task.status === 'scheduled'), {
    maxSessionMinutes: records.preferences.maxSessionMinutes, defaultMinSessionMinutes: DEFAULT_MIN_SESSION_MINUTES,
  });
  checkText(candidate.estimation.estimates.map(estimate => estimate.rationale).join('\n'));
  const accepted = records.existingBlocks.filter(block => block.status === 'accepted');
  const expected = records.existingBlocks.filter(block => block.status === 'proposed').map(block => block.id);
  if (workflow.planningTime !== planningTime || candidate.schedule.userId !== userId ||
    !same(candidate.acceptedBlocks, accepted) || !same([...candidate.expectedProposalIds].sort(), [...expected].sort())) {
    throw new PlanningEndpointError('invalid_planning_result', 503);
  }
  const context = buildScheduleExplanationContext({ authenticatedUserId: userId, tasks: records.tasks, workflow });
  if (!same(explanation.explanation, buildDeterministicExplanation(context))) {
    throw new PlanningEndpointError('invalid_planning_result', 503);
  }
  if (candidate.schedule.blocks.length === 0 && !workflow.coverage.complete) {
    throw new PlanningEndpointError('empty_incomplete', 422);
  }
  z.array(z.uuid()).parse([...expected, ...candidate.schedule.blocks.map(block => block.taskId),
    ...candidate.renumbered.map(block => block.id)]);
  return {
    p_expected_ids: expected,
    p_blocks: candidate.schedule.blocks.map(({ id: _id, ...block }) => scheduleBlockToInsert(block)),
    p_renumbered: candidate.renumbered.map(({ id, sessionIndex, sessionCount }) =>
      ({ id, session_index: sessionIndex, session_count: sessionCount })),
  };
}
