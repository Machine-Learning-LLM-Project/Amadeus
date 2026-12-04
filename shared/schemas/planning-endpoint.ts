import { z } from 'zod';

import { ScheduleExplanationResultSchema } from '../llm/schedule-explanation.ts';
import { SchedulingWorkflowResultSchema } from './scheduling-workflow.ts';

export const PlanningRequestSchema = z.object({ requestId: z.uuid() }).strict();

export const PlanningEndpointErrorSchema = z.enum([
  'authentication_required', 'authentication_unavailable', 'method_not_allowed', 'invalid_request',
  'invalid_configuration', 'missing_preferences', 'database_unavailable', 'invalid_records', 'record_limit',
  'planning_in_progress', 'duplicate_request', 'coordinator_full', 'planning_failed', 'unresolved',
  'explanation_blocked', 'empty_incomplete', 'invalid_planning_result', 'inputs_changed', 'schedule_changed',
  'persistence_unknown', 'persistence_rejected',
]);

export const PlanningResultSchema = z.object({
  workflow: SchedulingWorkflowResultSchema, explanation: ScheduleExplanationResultSchema,
}).strict().superRefine(({ workflow, explanation }, context) => {
  const reject = () => context.addIssue({ code: 'custom', message: 'Explanation differs from workflow.' });
  if (workflow.status === 'failed' || workflow.status === 'unresolved') {
    if (explanation.status !== 'skipped') reject();
    return;
  }
  if (explanation.status === 'skipped') { reject(); return; }
  if (explanation.explanation === null) return;
  const text = explanation.explanation;
  if (text.completion !== workflow.status || text.selectedAttempt !== workflow.selectedAttempt ||
    text.planningAttempts !== workflow.history.length || text.tasks.length !== workflow.coverage.tasks.length ||
    text.tasks.some(task => {
      const row = workflow.coverage.tasks.find(row => row.taskId === task.taskId);
      const estimate = workflow.candidate.estimation.estimates.find(estimate => estimate.taskId === task.taskId);
      return !row || !estimate || task.estimatedMinutes !== estimate.estimatedMinutes ||
        task.priorityRank !== estimate.priorityRank || task.requiredMinutes !== row.requiredMinutes ||
        task.acceptedMinutes !== row.acceptedMinutes || task.proposedMinutes !== row.proposedMinutes ||
        task.outstandingMinutes !== row.missingMinutes || task.reportedUnplacedMinutes !== row.reportedUnplacedMinutes ||
        task.unplacedReason !== (workflow.candidate.unplaced.find(work => work.taskId === task.taskId)?.reason ?? null);
    })) reject();
});

export const PlanningEndpointResponseSchema = z.object({
  status: z.enum(['saved', 'not_saved', 'error']),
  requestId: z.uuid().nullable(),
  workflow: SchedulingWorkflowResultSchema.nullable(),
  explanation: ScheduleExplanationResultSchema.nullable(),
  persistence: z.enum(['not_attempted', 'saved', 'conflict', 'unknown', 'rejected']),
  savedProposalCount: z.number().int().nonnegative().nullable(),
  reloadRequired: z.boolean(),
  error: PlanningEndpointErrorSchema.nullable(),
  automaticRetryAllowed: z.literal(false),
}).strict().superRefine((result, context) => {
  const reject = () => context.addIssue({ code: 'custom', message: 'Inconsistent planning response.' });
  if (result.reloadRequired !== (result.persistence !== 'not_attempted' ||
    result.error === 'duplicate_request' || result.error === 'planning_in_progress')) reject();
  if ((result.persistence === 'unknown') !== (result.error === 'persistence_unknown') ||
    (result.persistence === 'rejected') !== (result.error === 'persistence_rejected') ||
    (result.persistence === 'conflict') !== ['schedule_changed', 'inputs_changed'].includes(result.error ?? '')) reject();
  if (result.status === 'error') {
    if (!result.error || result.workflow !== null || result.explanation !== null || result.persistence !== 'not_attempted' ||
      result.savedProposalCount !== null) reject();
    return;
  }
  if (!result.requestId || !result.workflow || !result.explanation) { reject(); return; }
  if (!PlanningResultSchema.safeParse({ workflow: result.workflow, explanation: result.explanation }).success) reject();
  const eligible = (result.workflow.status === 'complete' || result.workflow.status === 'partial') &&
    !result.explanation.persistenceBlocked;
  if (result.persistence !== 'not_attempted' && !eligible) reject();
  if ((result.error === 'planning_failed' && result.workflow.status !== 'failed') ||
    (result.error === 'unresolved' && result.workflow.status !== 'unresolved') ||
    (result.error === 'explanation_blocked' && !result.explanation.persistenceBlocked) ||
    (result.error === 'empty_incomplete' && (result.workflow.status !== 'partial' ||
      result.workflow.candidate.schedule.blocks.length !== 0)) || result.error === 'invalid_planning_result') reject();
  if (result.status === 'saved') {
    if (result.error !== null || result.persistence !== 'saved' ||
      (result.workflow.status !== 'complete' && result.workflow.status !== 'partial') ||
      result.explanation.persistenceBlocked || result.explanation.explanation === null ||
      result.savedProposalCount !== result.workflow.candidate?.schedule.blocks.length ||
      (result.savedProposalCount === 0 && result.workflow.coverage?.complete !== true)) reject();
  } else if (!result.error || result.persistence === 'saved' || result.savedProposalCount !== null) reject();
});

export type PlanningEndpointResponse = z.infer<typeof PlanningEndpointResponseSchema>;
export type PlanningEndpointError = z.infer<typeof PlanningEndpointErrorSchema>;
