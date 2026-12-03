import { generateScheduleExplanation } from './explanation-service.ts';
import { checkTasks } from './guardrails.ts';
import type { SchedulingDependencies } from './scheduling-service.ts';
import { planSchedulingWorkflow, type SchedulingWorkflowOptions } from './scheduling-workflow.ts';

/** Opt into explanation after candidate selection; the bounded workflow stays usable alone. */
export async function planAndExplainSchedule(options: SchedulingWorkflowOptions, dependencies: SchedulingDependencies = {}) {
  const snapshot = { ...options };
  try { snapshot.tasks = checkTasks(options.tasks, options.authenticatedUserId); }
  catch { /* The workflow returns the structured input failure. */ }
  const workflow = await planSchedulingWorkflow(snapshot, dependencies);
  const mode = workflow.status === 'complete' || workflow.status === 'partial' ? workflow.candidate.estimation.mode : snapshot.mode;
  const explanation = await generateScheduleExplanation({ ...snapshot, workflow, mode });
  return { workflow, explanation };
}
