import { z } from 'zod';

import { MAX_LOOP_ATTEMPTS } from '../constants.ts';
import { TaskEstimateSchema, validateTaskEstimatesResponse, type TaskEstimateLimits } from '../llm/task-estimate.ts';
import { IdSchema } from './common.ts';
import { UnplacedWorkSchema, WorkloadCoverageSchema } from './planning.ts';
import { ScheduleBlockSchema, ViolationSchema } from './schedule.ts';
import type { Task } from './task.ts';

export const CorrectionEstimateSchema = TaskEstimateSchema.omit({ rationale: true });
export const RequiredWorkSchema = z.object({ taskId: IdSchema, minutes: z.number().int().min(1) });

export const CorrectionFeedbackSchema = z.object({
  previousAttempt: z.number().int().min(1).max(MAX_LOOP_ATTEMPTS - 1),
  previousEstimates: z.array(CorrectionEstimateSchema).max(100),
  requiredWork: z.array(RequiredWorkSchema).max(100),
  affectedTaskIds: z.array(IdSchema).max(100),
  violations: z.array(ViolationSchema.extend({ message: z.string().max(500) })).max(20),
  omittedViolations: z.number().int().nonnegative(),
  blocks: z.array(ScheduleBlockSchema.pick({ id: true, taskId: true, start: true, end: true, status: true })).max(40),
  unplaced: z.array(UnplacedWorkSchema).max(100),
  coverage: WorkloadCoverageSchema,
}).strict();

export type CorrectionFeedback = z.infer<typeof CorrectionFeedbackSchema>;
export type RequiredWork = z.infer<typeof RequiredWorkSchema>;

export function validateCorrectionFeedback(input: unknown, tasks: readonly Task[], limits: TaskEstimateLimits): CorrectionFeedback {
  const feedback = CorrectionFeedbackSchema.parse(input);
  validateTaskEstimatesResponse({ estimates: feedback.previousEstimates.map(estimate => ({ ...estimate, rationale: '' })) },
    tasks, limits);
  const ids = new Set(tasks.map(task => task.id));
  const tasksById = new Map(tasks.map(task => [task.id, task]));
  const required = new Map(feedback.requiredWork.map(work => [work.taskId, work.minutes]));
  const covered = new Map(feedback.coverage.tasks.map(task => [task.taskId, task]));
  const blockIds = new Set(feedback.blocks.map(block => block.id));
  if (required.size !== tasks.length || feedback.requiredWork.length !== tasks.length ||
    covered.size !== tasks.length || feedback.coverage.tasks.length !== tasks.length ||
    feedback.previousEstimates.some(estimate => !required.has(estimate.taskId) ||
      required.get(estimate.taskId)! < estimate.estimatedMinutes) ||
    feedback.requiredWork.some(work => work.minutes < (tasksById.get(work.taskId)?.estimatedMinutes ?? 0)) ||
    feedback.affectedTaskIds.some(id => !ids.has(id)) ||
    new Set(feedback.affectedTaskIds).size !== feedback.affectedTaskIds.length ||
    feedback.blocks.some(block => !ids.has(block.taskId) || block.status === 'rejected' ||
      Date.parse(block.end) <= Date.parse(block.start)) || blockIds.size !== feedback.blocks.length ||
    feedback.violations.some(violation => violation.blockIds.some(id => !blockIds.has(id))) ||
    feedback.unplaced.some(work => !ids.has(work.taskId)) ||
    new Set(feedback.unplaced.map(work => work.taskId)).size !== feedback.unplaced.length) {
    throw new Error('Invalid correction references');
  }
  for (const task of tasks) {
    const row = covered.get(task.id);
    if (!row || row.requiredMinutes !== required.get(task.id) ||
      Math.abs(row.missingMinutes - Math.max(0, row.requiredMinutes - row.acceptedMinutes - row.proposedMinutes)) > 1e-8 ||
      Math.abs(row.excessMinutes - Math.max(0, row.acceptedMinutes + row.proposedMinutes - row.requiredMinutes)) > 1e-8 ||
      row.reportedUnplacedMinutes !== (feedback.unplaced.find(work => work.taskId === task.id)?.minutes ?? 0)) {
      throw new Error('Invalid correction coverage');
    }
  }
  if (feedback.coverage.complete !== (feedback.coverage.tasks.every(row => row.missingMinutes === 0) &&
    feedback.unplaced.length === 0) || feedback.coverage.unplacedConsistent !==
    feedback.coverage.tasks.every(row => Math.abs(row.missingMinutes - row.reportedUnplacedMinutes) < 1e-8)) {
    throw new Error('Invalid correction coverage');
  }
  const affected = new Set([...feedback.blocks.map(block => block.taskId), ...feedback.unplaced.map(work => work.taskId),
    ...feedback.coverage.tasks.filter(row => row.missingMinutes > 0 || row.reportedUnplacedMinutes !== row.missingMinutes)
      .map(row => row.taskId)]);
  if (affected.size !== feedback.affectedTaskIds.length || feedback.affectedTaskIds.some(id => !affected.has(id))) {
    throw new Error('Invalid affected tasks');
  }
  return feedback;
}
