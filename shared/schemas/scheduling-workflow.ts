import { z } from 'zod';

import { MAX_LOOP_ATTEMPTS } from '../constants.ts';
import { CorrectionEstimateSchema, RequiredWorkSchema, type RequiredWork } from './correction-feedback.ts';
import { IsoDateTimeSchema } from './common.ts';
import {
  SchedulingAttemptResultSchema, SchedulingFailureCodeSchema, SchedulingFailureReasonSchema,
  WorkloadCoverageSchema, calculateWorkloadCoverage,
} from './planning.ts';
import { CheckResultSchema } from './schedule.ts';
import { LlmModeSchema } from './usage.ts';

const AttemptNumberSchema = z.number().int().min(1).max(MAX_LOOP_ATTEMPTS);
export const EstimateChangeSchema = z.object({
  taskId: RequiredWorkSchema.shape.taskId,
  previousMinutes: z.number().int().min(1),
  estimatedMinutes: z.number().int().min(1),
});

export const SchedulingAttemptHistorySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('checked'), attempt: AttemptNumberSchema, mode: LlmModeSchema,
    estimates: z.array(CorrectionEstimateSchema).max(100),
    requiredWork: z.array(RequiredWorkSchema).max(100),
    estimateChanges: z.array(EstimateChangeSchema).max(100),
    checkResult: CheckResultSchema, coverage: WorkloadCoverageSchema,
    proposalCount: z.number().int().nonnegative(),
  }).strict(),
  z.object({
    status: z.literal('failed'), attempt: AttemptNumberSchema,
    error: SchedulingFailureCodeSchema, reason: SchedulingFailureReasonSchema.nullable(),
  }).strict(),
]);

export const SchedulingTerminationSchema = z.enum([
  'acceptable', 'infeasible', 'not_correctable', 'unchanged_estimates',
  'repeated_candidate', 'estimate_reduction', 'estimate_increase', 'attempt_limit', 'failure',
]);

const common = {
  termination: SchedulingTerminationSchema,
  history: z.array(SchedulingAttemptHistorySchema).min(1).max(MAX_LOOP_ATTEMPTS),
  requiredWork: z.array(RequiredWorkSchema).max(100),
};
const checked = SchedulingAttemptResultSchema.options[0];
const failed = SchedulingAttemptResultSchema.options[1];
export const SchedulingWorkflowResultSchema = z.discriminatedUnion('status', [
  z.object({ ...common, status: z.literal('complete'), planningTime: IsoDateTimeSchema,
    candidate: checked, selectedAttempt: AttemptNumberSchema, coverage: WorkloadCoverageSchema, failure: z.null() }).strict(),
  z.object({ ...common, status: z.literal('partial'), planningTime: IsoDateTimeSchema,
    candidate: checked, selectedAttempt: AttemptNumberSchema, coverage: WorkloadCoverageSchema,
    failure: z.null() }).strict(),
  z.object({ ...common, status: z.literal('unresolved'), planningTime: IsoDateTimeSchema,
    candidate: z.null(), selectedAttempt: z.null(), coverage: z.null(), failure: z.null() }).strict(),
  z.object({ ...common, status: z.literal('failed'), planningTime: IsoDateTimeSchema.nullable(),
    candidate: checked.nullable(), selectedAttempt: AttemptNumberSchema.nullable(),
    coverage: WorkloadCoverageSchema.nullable(), failure: failed }).strict(),
]).superRefine((result, context) => {
  const reject = (message: string) => context.addIssue({ code: 'custom', message });
  const last = result.history[result.history.length - 1];
  if (!last) return;
  if (result.history.some((entry, index) => entry.attempt !== index + 1 ||
    (entry.status === 'failed' && index !== result.history.length - 1))) reject('Invalid attempt sequence.');
  if ((result.termination === 'failure') !== (last.status === 'failed') ||
    (result.status === 'failed') !== (last.status === 'failed')) reject('Invalid failure termination.');
  if ((result.candidate === null) !== (result.selectedAttempt === null) ||
    (result.candidate === null) !== (result.coverage === null)) reject('Incomplete candidate selection.');
  if (result.failure && (last.status !== 'failed' || last.error !== result.failure.error ||
    last.reason !== result.failure.reason || result.failure.planningTime !== result.planningTime)) reject('Invalid failure details.');
  if (result.termination === 'attempt_limit' && result.history.length !== MAX_LOOP_ATTEMPTS) reject('Invalid attempt limit.');
  if (result.termination === 'repeated_candidate' && result.history.length !== MAX_LOOP_ATTEMPTS) reject('Placement repetition stopped too early.');
  if (['unchanged_estimates', 'repeated_candidate'].includes(result.termination) && result.history.length < 2) {
    reject('Repetition needs a preceding attempt.');
  }
  const required = new Map(result.requiredWork.map(work => [work.taskId, work.minutes]));
  if (required.size !== result.requiredWork.length) reject('Duplicate workload requirements.');
  const checkedAttempts = result.history.filter(entry => entry.status === 'checked');
  let previous = new Map<string, number>();
  let previousEstimates = new Map<string, number>();
  for (const entry of checkedAttempts) {
    const floors = new Map(entry.requiredWork.map(work => [work.taskId, work.minutes]));
    const changes = new Map(entry.estimateChanges.map(change => [change.taskId, change]));
    const rows = new Map(entry.coverage.tasks.map(row => [row.taskId, row]));
    if (floors.size !== entry.requiredWork.length || floors.size !== required.size ||
      entry.estimates.length !== required.size || new Set(entry.estimates.map(e => e.taskId)).size !== required.size ||
      new Set(entry.estimates.map(e => e.priorityRank)).size !== entry.estimates.length ||
      entry.estimates.some(e => e.priorityRank > entry.estimates.length ||
        e.sessionMinutes.reduce((sum, minutes) => sum + minutes, 0) !== e.estimatedMinutes) ||
      entry.estimates.some(e => !floors.has(e.taskId)) ||
      [...floors].some(([id, minutes]) => required.get(id) !== minutes ||
        (previous.has(id) && previous.get(id) !== minutes)) ||
      entry.checkResult.ok !== (entry.checkResult.violations.length === 0) ||
      (entry.checkResult.ok && entry.coverage.complete && entry.attempt !== last.attempt) ||
      entry.mode !== checkedAttempts[0].mode) reject('Invalid attempt history.');
    if (rows.size !== required.size || rows.size !== entry.coverage.tasks.length ||
      changes.size !== entry.estimateChanges.length || entry.estimateChanges.some(change =>
        change.previousMinutes === change.estimatedMinutes ||
        entry.estimates.find(estimate => estimate.taskId === change.taskId)?.estimatedMinutes !== change.estimatedMinutes ||
        (previousEstimates.has(change.taskId) && previousEstimates.get(change.taskId) !== change.previousMinutes)) ||
      entry.estimates.some(estimate => {
        const before = previousEstimates.get(estimate.taskId);
        const change = changes.get(estimate.taskId);
        const row = rows.get(estimate.taskId);
        const floor = floors.get(estimate.taskId);
        return !row || row.requiredMinutes !== floor || floor !== (previous.get(estimate.taskId) ??
          Math.max(estimate.estimatedMinutes, change?.previousMinutes ?? estimate.estimatedMinutes)) ||
          (before !== undefined && (before !== estimate.estimatedMinutes) !== changes.has(estimate.taskId)) ||
          Math.abs(row.missingMinutes - Math.max(0, row.requiredMinutes - row.acceptedMinutes - row.proposedMinutes)) > 1e-8 ||
          Math.abs(row.excessMinutes - Math.max(0, row.acceptedMinutes + row.proposedMinutes - row.requiredMinutes)) > 1e-8;
      }) || entry.coverage.complete !== entry.coverage.tasks.every(row => row.missingMinutes === 0 && row.reportedUnplacedMinutes === 0) ||
      entry.coverage.unplacedConsistent !== entry.coverage.tasks.every(row =>
        Math.abs(row.missingMinutes - row.reportedUnplacedMinutes) < 1e-8) ||
      (entry.proposalCount === 0 && entry.coverage.tasks.some(row => row.proposedMinutes !== 0))) reject('Invalid coverage or estimate changes.');
    previous = floors;
    previousEstimates = new Map(entry.estimates.map(estimate => [estimate.taskId, estimate.estimatedMinutes]));
  }
  if (previous.size !== required.size || [...previous].some(([id, minutes]) => required.get(id) !== minutes)) {
    reject('Final workload differs from history.');
  }
  const initialEstimates = checkedAttempts[0]?.estimates ?? [];
  for (const entry of checkedAttempts.slice(1)) {
    if (entry.estimates.some(estimate => initialEstimates.find(initial => initial.taskId === estimate.taskId)
      ?.estimatedMinutes !== estimate.estimatedMinutes) && (entry.attempt !== last.attempt ||
        !['estimate_reduction', 'estimate_increase'].includes(result.termination))) reject('Duration changed during correction.');
  }
  if (result.termination === 'unchanged_estimates' && (last.status !== 'checked' ||
    !checkedAttempts.slice(0, -1).some(entry => estimateFingerprint(entry.estimates) === estimateFingerprint(last.estimates)))) {
    reject('Estimates did not repeat.');
  }
  if (['estimate_reduction', 'estimate_increase'].includes(result.termination) &&
    (last.status !== 'checked' || !last.estimates.some(estimate => result.termination === 'estimate_reduction'
      ? estimate.estimatedMinutes < required.get(estimate.taskId)!
      : estimate.estimatedMinutes > (initialEstimates.find(initial => initial.taskId === estimate.taskId)?.estimatedMinutes ?? Infinity)))) {
    reject('Invalid duration termination.');
  }
  const valid = checkedAttempts.filter(entry => isSelectableWorkflowAttempt(entry, initialEstimates))
    .sort((a, b) => compareWorkflowCandidates(a, b, result.requiredWork));
  if (result.candidate === null) {
    if (valid.length > 0 || result.termination === 'acceptable') reject('A valid candidate was lost.');
    return;
  }
  if (!SchedulingAttemptResultSchema.safeParse(result.candidate).success || !result.candidate.checkResult.ok ||
    result.candidate.planningTime !== result.planningTime) reject('Invalid selected candidate.');
  const selected = checkedAttempts.find(entry => entry.attempt === result.selectedAttempt);
  if (!selected || valid[0]?.attempt !== result.selectedAttempt || selected.mode !== result.candidate.estimation.mode ||
    JSON.stringify(selected.estimates) !== JSON.stringify(result.candidate.estimation.estimates.map(e => CorrectionEstimateSchema.parse(e))) ||
    JSON.stringify(selected.checkResult) !== JSON.stringify(result.candidate.checkResult) ||
    selected.proposalCount !== result.candidate.schedule.blocks.length) reject('Candidate does not match the selected attempt.');
  const expected = workflowCoverage(result.candidate, result.requiredWork);
  if (JSON.stringify(expected) !== JSON.stringify(result.coverage)) reject('Invalid protected coverage.');
  if (selected && JSON.stringify(workflowCoverage(result.candidate, selected.requiredWork)) !== JSON.stringify(selected.coverage)) {
    reject('Candidate differs from its history coverage.');
  }
  if ((result.status !== 'failed' && (result.status === 'complete') !== expected.complete) ||
    (result.termination === 'acceptable') !== (result.status === 'complete')) reject('Invalid completion state.');
  if (result.status === 'complete' && result.selectedAttempt !== last.attempt) reject('Complete workflow did not stop immediately.');
});

export type SchedulingAttemptHistory = z.infer<typeof SchedulingAttemptHistorySchema>;
export type CheckedHistory = Extract<SchedulingAttemptHistory, { status: 'checked' }>;
export type CheckedSchedulingAttempt = z.infer<typeof checked>;
export type FailedSchedulingAttempt = z.infer<typeof failed>;
export type SchedulingTermination = z.infer<typeof SchedulingTerminationSchema>;
export type SchedulingWorkflowResult = z.infer<typeof SchedulingWorkflowResultSchema>;

export function workflowCoverage(candidate: CheckedSchedulingAttempt, requiredWork: readonly RequiredWork[]) {
  const required = new Map(requiredWork.map(work => [work.taskId, work.minutes]));
  return calculateWorkloadCoverage(candidate.estimation.estimates.map(estimate => ({ ...estimate,
    estimatedMinutes: required.get(estimate.taskId) ?? estimate.estimatedMinutes,
  })), candidate.acceptedBlocks, candidate.schedule.blocks, candidate.unplaced);
}

export function isSelectableWorkflowAttempt(entry: CheckedHistory, initialEstimates: CheckedHistory['estimates']) {
  return entry.checkResult.ok && entry.estimates.every(estimate =>
    initialEstimates.find(initial => initial.taskId === estimate.taskId)?.estimatedMinutes === estimate.estimatedMinutes);
}

function estimateFingerprint(estimates: CheckedHistory['estimates']) {
  return JSON.stringify([...estimates].sort((a, b) => a.taskId.localeCompare(b.taskId)));
}

export function compareWorkflowCandidates(a: CheckedHistory, b: CheckedHistory, requiredWork: readonly RequiredWork[]) {
  const score = (entry: CheckedHistory) => {
    const required = new Map(requiredWork.map(work => [work.taskId, work.minutes]));
    return [
      entry.coverage.tasks.reduce((sum, row) => sum + Math.max(0,
        required.get(row.taskId)! - row.acceptedMinutes - row.proposedMinutes), 0),
      entry.coverage.tasks.reduce((sum, row) => sum + row.reportedUnplacedMinutes, 0),
      entry.coverage.tasks.reduce((sum, row) => sum + Math.max(0,
        row.acceptedMinutes + row.proposedMinutes - required.get(row.taskId)!), 0),
      entry.attempt,
    ];
  };
  const left = score(a), right = score(b);
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return left[index] - right[index];
  return 0;
}
