import { z } from 'zod';

import { TaskEstimatesResponseSchema, type TaskEstimate } from '../llm/task-estimate.ts';
import { IdSchema, IsoDateTimeSchema } from './common.ts';
import { CheckResultSchema, ScheduleBlockSchema, ScheduleSchema, type ScheduleBlock } from './schedule.ts';

export const PlanningEstimationSchema = z.discriminatedUnion('mode', [
  TaskEstimatesResponseSchema.extend({
    mode: z.literal('mock'), source: z.literal('deterministic_mock'), aiGenerated: z.literal(false),
  }),
  TaskEstimatesResponseSchema.extend({
    mode: z.literal('live'), source: z.literal('llm'), aiGenerated: z.literal(true),
  }),
]);

export const UnplacedWorkSchema = z.object({
  taskId: IdSchema,
  minutes: z.number().positive(),
  reason: z.enum(['past_due', 'no_time', 'later']),
});

export const RenumberedBlockSchema = ScheduleBlockSchema.pick({
  id: true, sessionIndex: true, sessionCount: true,
});

export const WorkloadCoverageSchema = z.object({
  complete: z.boolean(),
  unplacedConsistent: z.boolean(),
  tasks: z.array(z.object({
    taskId: IdSchema,
    requiredMinutes: z.number().int().min(1),
    acceptedMinutes: z.number().nonnegative(),
    proposedMinutes: z.number().nonnegative(),
    missingMinutes: z.number().nonnegative(),
    excessMinutes: z.number().nonnegative(),
    reportedUnplacedMinutes: z.number().nonnegative(),
  })),
});

export const SchedulingFailureCodeSchema = z.enum([
  'invalid_input', 'estimation_failed', 'invalid_estimates',
  'scheduler_failed', 'invalid_schedule', 'checker_failed',
]);

export const SchedulingFailureReasonSchema = z.enum([
  'invalid_tasks', 'duplicate_task', 'foreign_user_data', 'instruction_attempt',
  'sensitive_input', 'input_too_long', 'invalid_call_options', 'invalid_estimation_limits',
  'invalid_live_configuration', 'invalid_provider_configuration', 'live_not_configured',
  'unsupported_response_schema', 'incompatible_duration_constraints', 'too_many_mock_sessions',
  'invalid_output', 'invalid_task_reference', 'budget_exceeded', 'usage_store_unavailable',
  'provider_usage_unknown', 'provider_token_bound_exceeded', 'provider_refusal',
  'provider_incomplete', 'provider_api_error', 'provider_authentication_failed',
  'provider_rate_limited', 'provider_network_error', 'provider_timeout', 'model_call_failed',
  'invalid_correction_feedback',
]);

export const SchedulingAttemptResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('checked'),
    planningTime: IsoDateTimeSchema,
    estimation: PlanningEstimationSchema,
    /** New proposals only, matching buildSchedule's return convention. */
    schedule: ScheduleSchema,
    acceptedBlocks: z.array(ScheduleBlockSchema.extend({ status: z.literal('accepted') })),
    expectedProposalIds: z.array(IdSchema),
    unplaced: z.array(UnplacedWorkSchema),
    renumbered: z.array(RenumberedBlockSchema),
    checkResult: CheckResultSchema,
    coverage: WorkloadCoverageSchema,
  }).strict(),
  z.object({
    status: z.literal('failed'),
    planningTime: IsoDateTimeSchema.nullable(),
    error: SchedulingFailureCodeSchema,
    reason: SchedulingFailureReasonSchema.nullable(),
  }).strict(),
]).superRefine((result, context) => {
  if (result.status === 'failed') return;
  const reject = (path: string, message: string) => context.addIssue({
    code: 'custom', path: [path], message,
  });
  let blocks: ScheduleBlock[];
  try {
    blocks = projectScheduleBlocks(result.schedule.blocks, result.acceptedBlocks, result.renumbered);
  } catch {
    reject('renumbered', 'Invalid projected sessions.');
    return;
  }
  const taskIds = new Set(result.estimation.estimates.map(estimate => estimate.taskId));
  const ranks = result.estimation.estimates.map(estimate => estimate.priorityRank);
  if (taskIds.size !== result.estimation.estimates.length || new Set(ranks).size !== ranks.length ||
    ranks.some(rank => rank > ranks.length) || result.estimation.estimates.some(estimate =>
      estimate.sessionMinutes.reduce((sum, minutes) => sum + minutes, 0) !== estimate.estimatedMinutes)) {
    reject('estimation', 'Invalid estimate coverage, ranks or session totals.');
  }
  if (result.schedule.blocks.some(block => !taskIds.has(block.taskId) ||
    block.aiGenerated !== result.estimation.aiGenerated)) {
    reject('schedule', 'Invalid proposal references or provenance.');
  }
  if (result.unplaced.some(work => !taskIds.has(work.taskId)) ||
    new Set(result.unplaced.map(work => work.taskId)).size !== result.unplaced.length) {
    reject('unplaced', 'Invalid unplaced task references.');
  }
  if (new Set(result.expectedProposalIds).size !== result.expectedProposalIds.length ||
    result.acceptedBlocks.some(block => result.expectedProposalIds.includes(block.id))) {
    reject('expectedProposalIds', 'Invalid proposal snapshot.');
  }
  if (Math.floor(Date.parse(result.schedule.generatedAt) / 1000) !==
    Math.floor(Date.parse(result.planningTime) / 1000)) {
    reject('planningTime', 'Schedule does not match the planning instant.');
  }
  const blockIds = new Set(blocks.map(block => block.id));
  if (result.checkResult.ok !== (result.checkResult.violations.length === 0) ||
    result.checkResult.violations.some(violation => violation.blockIds.some(id => !blockIds.has(id)))) {
    reject('checkResult', 'Invalid checker result.');
  }
  const expected = calculateWorkloadCoverage(
    result.estimation.estimates, result.acceptedBlocks, result.schedule.blocks, result.unplaced,
  );
  const coverageById = new Map(result.coverage.tasks.map(task => [task.taskId, task]));
  if (coverageById.size !== result.coverage.tasks.length || expected.tasks.length !== coverageById.size ||
    expected.complete !== result.coverage.complete || expected.unplacedConsistent !== result.coverage.unplacedConsistent ||
    expected.tasks.some(task => {
      const actual = coverageById.get(task.taskId);
      return !actual || Object.entries(task).some(([key, value]) => actual[key as keyof typeof actual] !== value);
    })) {
    reject('coverage', 'Coverage does not match the allocated work.');
  }
});

export type WorkloadCoverage = z.infer<typeof WorkloadCoverageSchema>;
export type SchedulingFailureCode = z.infer<typeof SchedulingFailureCodeSchema>;
export type SchedulingAttemptResult = z.infer<typeof SchedulingAttemptResultSchema>;

/** Apply numbering to copies so checking matches the proposed final records. */
export function projectScheduleBlocks(
  proposed: readonly ScheduleBlock[], accepted: readonly ScheduleBlock[],
  renumbered: readonly z.infer<typeof RenumberedBlockSchema>[],
): ScheduleBlock[] {
  const acceptedIds = new Set(accepted.map(block => block.id));
  if (renumbered.some(row => !acceptedIds.has(row.id)) ||
    new Set(renumbered.map(row => row.id)).size !== renumbered.length) {
    throw new Error('Invalid renumbering references');
  }
  const numbering = new Map(renumbered.map(row => [row.id, row]));
  const blocks = [...accepted.map(block => ({ ...block, ...numbering.get(block.id) })),
    ...proposed.map(block => ({ ...block }))];
  if (accepted.some(block => block.status !== 'accepted') || proposed.some(block => block.status !== 'proposed') ||
    new Set(blocks.map(block => block.id)).size !== blocks.length || blocks.some(block =>
      Date.parse(block.end) <= Date.parse(block.start))) {
    throw new Error('Invalid projected blocks');
  }
  for (const taskId of new Set(blocks.map(block => block.taskId))) {
    const sessions = blocks.filter(block => block.taskId === taskId)
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    if (sessions.some((block, index) => block.sessionIndex !== index + 1 || block.sessionCount !== sessions.length)) {
      throw new Error('Invalid projected numbering');
    }
  }
  return blocks;
}

export function calculateWorkloadCoverage(
  estimates: readonly TaskEstimate[], accepted: readonly ScheduleBlock[], proposed: readonly ScheduleBlock[],
  unplaced: readonly z.infer<typeof UnplacedWorkSchema>[],
): WorkloadCoverage {
  const tasks = estimates.map(estimate => {
    const acceptedMs = coveredMilliseconds(accepted, estimate.taskId);
    const totalMs = coveredMilliseconds([...accepted, ...proposed], estimate.taskId);
    const delta = (estimate.estimatedMinutes * 60_000 - totalMs) / 60_000;
    return { taskId: estimate.taskId, requiredMinutes: estimate.estimatedMinutes,
      acceptedMinutes: acceptedMs / 60_000, proposedMinutes: (totalMs - acceptedMs) / 60_000,
      missingMinutes: Math.max(0, delta), excessMinutes: Math.max(0, -delta),
      reportedUnplacedMinutes: unplaced.find(work => work.taskId === estimate.taskId)?.minutes ?? 0 };
  });
  return { complete: tasks.every(task => task.missingMinutes === 0) && unplaced.length === 0,
    unplacedConsistent: tasks.every(task => Math.abs(task.missingMinutes - task.reportedUnplacedMinutes) < 1e-8), tasks };
}

function coveredMilliseconds(blocks: readonly ScheduleBlock[], taskId: string) {
  const intervals = blocks.filter(block => block.taskId === taskId)
    .map(block => ({ start: Date.parse(block.start), end: Date.parse(block.end) }))
    .sort((a, b) => a.start - b.start);
  let end = -Infinity;
  let total = 0;
  for (const interval of intervals) {
    total += Math.max(0, interval.end - Math.max(interval.start, end));
    end = Math.max(end, interval.end);
  }
  return total;
}
