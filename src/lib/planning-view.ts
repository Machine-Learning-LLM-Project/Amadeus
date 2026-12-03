import type { PlanningEndpointError, PlanningEndpointResponse } from '../../shared/schemas/planning-endpoint.ts';
import { projectScheduleBlocks } from '../../shared/schemas/planning.ts';
import type { ScheduleBlock } from '../../shared/schemas/schedule.ts';
import type { Planner } from './planner.ts';

const messages: Record<PlanningEndpointError, string> = {
  authentication_required: 'Sign in again to plan your week.',
  authentication_unavailable: 'Sign-in verification is unavailable. No plan was saved.',
  method_not_allowed: 'Weekly planning is unavailable in this app version.',
  invalid_request: 'The planning request was not accepted.',
  invalid_configuration: 'Weekly planning is not configured yet.',
  missing_preferences: 'Your planning preferences are missing. Ask the team to set up this test account.',
  database_unavailable: 'Your planning records could not be loaded.',
  invalid_records: 'Some planning records need attention before planning can continue.',
  record_limit: 'There are too many records for this planning request.',
  planning_in_progress: 'Another planning request is still running. Refresh your schedule before planning again.',
  duplicate_request: 'This request has already been submitted. Refresh your schedule to check its outcome.',
  coordinator_full: 'Weekly planning is busy. No new plan was saved.',
  planning_failed: 'Planning stopped. No new plan was saved.',
  unresolved: 'A valid plan could not be found. Your existing schedule was kept.',
  explanation_blocked: 'Planning stopped while preparing the explanation. No new plan was saved.',
  empty_incomplete: 'No new sessions could be placed. Your existing schedule was kept.',
  invalid_planning_result: 'The plan could not be verified. No new plan was saved.',
  inputs_changed: 'Your records changed during planning. Review the refreshed schedule.',
  schedule_changed: 'Your schedule changed during planning. Review the refreshed schedule.',
  persistence_rejected: 'The new proposals could not be saved. Your existing schedule was kept.',
  persistence_unknown: 'The save could not be confirmed. Check the refreshed schedule before starting another plan.',
};

export function planningMessage(response: PlanningEndpointResponse): string {
  if (response.status === 'saved' && response.savedProposalCount === 0) return 'Complete plan saved. No new sessions were proposed.';
  if (response.status === 'saved') return response.workflow?.status === 'partial'
    ? 'Partial plan saved. Some work remains outstanding. Accept or reject each proposed session below.'
    : 'Complete plan saved. Proposed sessions still need your acceptance.';
  const reason = response.workflow?.failure?.reason ?? response.explanation?.failure?.reason;
  if (reason === 'budget_exceeded') return 'The usage budget has been reached. No new plan was saved.';
  if (reason === 'provider_usage_unknown' || reason === 'usage_store_unavailable' ||
    response.explanation?.failure?.accounting === 'uncertain') {
    return 'Planning stopped because usage accounting could not be confirmed. No new plan was saved. Ask the team to review usage before planning again.';
  }
  return response.error ? messages[response.error] : 'Planning is unavailable.';
}

export function plannerFingerprint(data: Planner): string {
  const sorted = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
  return JSON.stringify([sorted(data.tasks), sorted(data.classes), sorted(data.commitments), sorted(data.blocks), data.timezone]);
}

export function plannerInputFingerprint(data: Planner): string {
  return plannerFingerprint({ ...data, blocks: [] });
}

/** Database IDs differ from candidate IDs; match the projected records before showing their explanation. */
export function matchesSavedPlan(response: PlanningEndpointResponse, data: Planner): boolean {
  if (response.status !== 'saved' || !response.workflow?.candidate) return false;
  const candidate = response.workflow.candidate;
  const signature = (blocks: ScheduleBlock[]) => blocks.filter(block => block.status !== 'rejected').map(block =>
    JSON.stringify([block.taskId, Date.parse(block.start), Date.parse(block.end),
      block.status, block.aiGenerated, block.sessionIndex, block.sessionCount])).sort().join('\n');
  return signature(projectScheduleBlocks(candidate.schedule.blocks, candidate.acceptedBlocks, candidate.renumbered)) ===
    signature(data.blocks) && response.workflow.coverage?.tasks.every(row => data.tasks.some(task => task.id === row.taskId)) === true;
}

export const unplacedLabels = {
  past_due: 'The deadline has passed.', no_time: 'The scheduler did not find room before the deadline.',
  later: 'Outside the current planning window.',
};
