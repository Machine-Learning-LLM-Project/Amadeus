import type { TaskEstimateLimits, TaskEstimatesResponse } from '../../../../shared/llm/task-estimate.ts';
import type { Task } from '../../../../shared/schemas/task.ts';
import { DEFAULT_TASK_MINUTES } from '../../../../shared/scheduler/scheduler.ts';
import { GuardrailError } from '../guardrails.ts';
import { findMockTaskEstimates } from './mock-task-estimates.ts';

/** Resource bound across the whole response, independent of scheduling policy. */
export const MAX_MOCK_SESSIONS = 1000;

/** Offline scaffolding for already-validated tasks/limits, not a model prediction. */
export function buildApplicationMockEstimates(
  tasks: readonly Task[],
  limits: TaskEstimateLimits,
): TaskEstimatesResponse {
  const fixture = findMockTaskEstimates(tasks);
  // Compare instants (offsets can differ), then stored priority, then a stable ID tie-break.
  const ordered = [...tasks].sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt) ||
    (a.priority ?? 6) - (b.priority ?? 6) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ranks = new Map(ordered.map((task, index) => [task.id, index + 1]));
  let remainingSessions = MAX_MOCK_SESSIONS;
  return {
    estimates: tasks.map((task) => {
      const saved = fixture?.estimates.find((estimate) => estimate.taskId === task.id);
      const total = task.estimatedMinutes ?? saved?.estimatedMinutes ?? DEFAULT_TASK_MINUTES;
      const max = limits.maxSessionMinutes;
      const min = task.minSessionMinutes ?? limits.defaultMinSessionMinutes;
      const preserveFixture = saved && saved.sessionMinutes.every((minutes) => minutes <= max &&
        (saved.sessionMinutes.length === 1 || (min !== null && minutes >= min)));
      const count = preserveFixture ? saved.sessionMinutes.length : Math.ceil(total / max);
      // The minimum applies only when split, including when min exceeds max.
      if (count > 1 && (!task.splittable || min === null || Math.floor(total / count) < min)) {
        throw new GuardrailError('incompatible_duration_constraints');
      }
      // Check before allocating, including totals too large for a JavaScript array.
      if (count > remainingSessions) throw new GuardrailError('too_many_mock_sessions');
      remainingSessions -= count;
      const sessions = preserveFixture ? [...saved.sessionMinutes] : Array.from(
        { length: count }, (_, index) =>
          Math.floor(total / count) + (index < total % count ? 1 : 0),
      );
      return {
        taskId: task.id,
        estimatedMinutes: total,
        sessionMinutes: sessions,
        priorityRank: saved?.priorityRank ?? ranks.get(task.id)!,
        rationale: preserveFixture ? saved.rationale :
          `Deterministic mock: ${total} minutes in ${count} session(s). Uses stored or default durations and deterministic ranking. No LLM was called.`,
      };
    }),
  };
}
