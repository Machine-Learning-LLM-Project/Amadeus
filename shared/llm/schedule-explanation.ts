import { z } from 'zod';

import { MAX_LOOP_ATTEMPTS } from '../constants.ts';
import { IdSchema } from '../schemas/common.ts';
import { SchedulingFailureReasonSchema, UnplacedWorkSchema } from '../schemas/planning.ts';
import { ScheduleExplanationSchema } from './schedule-proposal.ts';

export const ExplainedTaskSchema = z.object({
  taskId: IdSchema,
  priorityRank: z.number().int().min(1),
  estimatedMinutes: z.number().int().min(1),
  requiredMinutes: z.number().int().min(1),
  acceptedMinutes: z.number().nonnegative(),
  proposedMinutes: z.number().nonnegative(),
  outstandingMinutes: z.number().nonnegative(),
  reportedUnplacedMinutes: z.number().nonnegative(),
  unplacedReason: UnplacedWorkSchema.shape.reason.nullable(),
  reason: z.string().min(1).max(300),
}).strict();

/** Explains existing decisions; changes are deliberately empty. */
export const GroundedScheduleExplanationSchema = ScheduleExplanationSchema.extend({
  summary: z.string().min(1).max(800),
  changes: ScheduleExplanationSchema.shape.changes.max(0),
  completion: z.enum(['complete', 'partial']),
  selectedAttempt: z.number().int().min(1).max(MAX_LOOP_ATTEMPTS),
  planningAttempts: z.number().int().min(1).max(MAX_LOOP_ATTEMPTS),
  correctionSummary: z.string().min(1).max(500),
  tasks: z.array(ExplainedTaskSchema).max(100),
}).strict();

export const ExplanationFailureSchema = z.object({
  reason: z.enum([...SchedulingFailureReasonSchema.options, 'invalid_explanation_context', 'unknown_failure']),
  accounting: z.enum(['not_started', 'settled', 'uncertain']),
}).strict();

export const ScheduleExplanationResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('available'), mode: z.enum(['mock', 'live']), source: z.enum(['deterministic_mock', 'llm']),
    aiGenerated: z.boolean(), explanation: GroundedScheduleExplanationSchema, failure: z.null(),
    persistenceBlocked: z.literal(false) }).strict(),
  z.object({ status: z.literal('fallback'), mode: z.literal('live'), source: z.literal('deterministic_fallback'),
    aiGenerated: z.literal(false), explanation: GroundedScheduleExplanationSchema, failure: ExplanationFailureSchema,
    persistenceBlocked: z.literal(false) }).strict(),
  z.object({ status: z.literal('unavailable'), mode: z.enum(['mock', 'live']).nullable(), source: z.null(),
    aiGenerated: z.literal(false), explanation: z.null(), failure: ExplanationFailureSchema,
    persistenceBlocked: z.literal(true) }).strict(),
  z.object({ status: z.literal('skipped'), mode: z.null(), source: z.null(),
    aiGenerated: z.literal(false), explanation: z.null(), failure: z.null(),
    persistenceBlocked: z.literal(true) }).strict(),
]).superRefine((result, context) => {
  if (result.status === 'available' && ((result.mode === 'live') !== result.aiGenerated ||
    (result.mode === 'live') !== (result.source === 'llm'))) {
    context.addIssue({ code: 'custom', message: 'Invalid explanation provenance.' });
  }
  if (result.status === 'fallback' && (result.failure.accounting !== 'settled' ||
    !['invalid_output', 'invalid_task_reference', 'provider_refusal', 'provider_incomplete', 'provider_api_error']
      .includes(result.failure.reason))) context.addIssue({ code: 'custom', message: 'Unsafe explanation fallback.' });
  if (result.status === 'unavailable' && ((result.mode !== 'live' && result.failure.accounting !== 'not_started') ||
    (result.failure.reason === 'provider_usage_unknown' && (result.mode !== 'live' || result.failure.accounting === 'settled')) ||
    (result.failure.reason === 'budget_exceeded' && result.failure.accounting !== 'not_started'))) {
    context.addIssue({ code: 'custom', message: 'Inconsistent explanation accounting.' });
  }
  if (result.explanation) {
    const explanation = result.explanation;
    if (explanation.selectedAttempt > explanation.planningAttempts ||
      new Set(explanation.tasks.map(task => task.taskId)).size !== explanation.tasks.length ||
      new Set(explanation.tasks.map(task => task.priorityRank)).size !== explanation.tasks.length ||
      explanation.tasks.some(task => task.priorityRank > explanation.tasks.length ||
        task.requiredMinutes < task.estimatedMinutes ||
        Math.abs(task.outstandingMinutes - Math.max(0, task.requiredMinutes - task.acceptedMinutes - task.proposedMinutes)) > 1e-8 ||
        (task.unplacedReason === null) !== (task.reportedUnplacedMinutes === 0)) ||
      (explanation.completion === 'complete') !== explanation.tasks.every(task =>
        task.outstandingMinutes === 0 && task.reportedUnplacedMinutes === 0)) {
      context.addIssue({ code: 'custom', message: 'Inconsistent explanation facts.' });
    }
  }
});

export type GroundedScheduleExplanation = z.infer<typeof GroundedScheduleExplanationSchema>;
export type ScheduleExplanationResult = z.infer<typeof ScheduleExplanationResultSchema>;
export type ExplanationFailure = z.infer<typeof ExplanationFailureSchema>;
