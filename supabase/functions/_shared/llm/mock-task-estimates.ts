import type { TaskEstimatesResponse } from '../../../../shared/llm/task-estimate.ts';
import { TaskSchema, type Task } from '../../../../shared/schemas/task.ts';

import { getMockTaskScenarios } from './mock-task-scenarios.ts';

/** Server-side fixture lookup. No model call or task updates are performed. */
export function getMockTaskEstimates(tasks: readonly Task[]): TaskEstimatesResponse {
  const parsedTasks = TaskSchema.array().parse(tasks);
  const response = findMockTaskEstimates(parsedTasks);
  if (!response) {
    throw new Error('Unsupported mock task inputs. Supply a complete, unchanged task set from getMockTaskScenarios().');
  }
  return response;
}

/** Exact fixture match for already-validated tasks; undefined allows a general mock fallback. */
export function findMockTaskEstimates(tasks: readonly Task[]): TaskEstimatesResponse | undefined {
  const taskFields = Object.keys(TaskSchema.shape) as (keyof Task)[];
  const scenario = getMockTaskScenarios().find((candidate) => (
    candidate.tasks.length === tasks.length &&
    candidate.tasks.every((expected) => tasks.some((task) => (
      taskFields.every((field) => task[field] === expected[field])
    )))
  ));

  return scenario?.response;
}
