import { z } from 'zod';
import { MAX_LOOP_ATTEMPTS } from '../../../shared/constants.ts';

import type { validateSchedule } from '../../../eval/checker.ts';
import { validateTaskEstimatesResponse } from '../../../shared/llm/task-estimate.ts';
import { ClassMeetingSchema } from '../../../shared/schemas/class-meeting.ts';
import { CommitmentSchema } from '../../../shared/schemas/commitment.ts';
import { IdSchema, IsoDateTimeSchema } from '../../../shared/schemas/common.ts';
import {
  PlanningEstimationSchema, RenumberedBlockSchema, UnplacedWorkSchema,
  SchedulingAttemptResultSchema, SchedulingFailureReasonSchema,
  calculateWorkloadCoverage, projectScheduleBlocks,
  type SchedulingAttemptResult, type SchedulingFailureCode,
} from '../../../shared/schemas/planning.ts';
import { UserPreferencesSchema } from '../../../shared/schemas/preferences.ts';
import {
  CheckResultSchema, ScheduleBlockSchema, ScheduleSchema, type ScheduleBlock,
} from '../../../shared/schemas/schedule.ts';
import {
  buildSchedule, DEFAULT_MIN_SESSION_MINUTES, type ScheduleInput,
} from '../../../shared/scheduler/scheduler.ts';
import { estimateTasks } from './estimation-service.ts';
import { checkTasks, GuardrailError } from './guardrails.ts';

type EstimationOptions = Parameters<typeof estimateTasks>[0];

export type SchedulingOptions = Omit<EstimationOptions, 'tasks' | 'maxSessionMinutes' | 'attempt'> & {
  tasks: unknown;
  classes: unknown;
  commitments: unknown;
  preferences: unknown;
  existingBlocks?: unknown;
  now: Date | string;
  attempt?: number;
};

export type SchedulingDependencies = {
  estimateTasks?: (options: EstimationOptions) => Promise<unknown>;
  buildSchedule?: (input: ScheduleInput) => unknown | Promise<unknown>;
  validateSchedule?: (...args: Parameters<typeof validateSchedule>) => unknown | Promise<unknown>;
};

const SchedulerResultSchema = z.object({
  schedule: ScheduleSchema,
  unplaced: z.array(UnplacedWorkSchema),
  renumbered: z.array(RenumberedBlockSchema),
});

/** Server/eval only. The caller authenticates and supplies records and usage accounting. */
export async function planSchedulingAttempt(
  options: SchedulingOptions,
  dependencies: SchedulingDependencies = {},
): Promise<SchedulingAttemptResult> {
  let planningTime: string | null = null;
  let failure: SchedulingFailureCode = 'invalid_input';
  try {
    const now = options.now instanceof Date ? options.now : IsoDateTimeSchema.parse(options.now);
    planningTime = IsoDateTimeSchema.parse(new Date(now).toISOString());
    const attempt = z.number().int().min(1).max(MAX_LOOP_ATTEMPTS).parse(options.attempt ?? 1);
    const userId = IdSchema.parse(options.authenticatedUserId);
    const tasks = checkTasks(options.tasks, userId);
    const classes = z.array(ClassMeetingSchema).parse(options.classes);
    const commitments = z.array(CommitmentSchema).parse(options.commitments);
    const preferences = UserPreferencesSchema.parse(options.preferences);
    const existingBlocks = z.array(ScheduleBlockSchema).parse(options.existingBlocks ?? []);
    new Intl.DateTimeFormat('en-US', { timeZone: preferences.timezone });
    if (preferences.userId !== userId || [...classes, ...commitments].some(row => row.userId !== userId)) {
      throw new Error('Invalid ownership');
    }
    if (classes.some(row => row.endTime <= row.startTime || row.termEnd < row.termStart) ||
      commitments.some(row => Date.parse(row.endAt) <= Date.parse(row.startAt))) {
      throw new Error('Invalid interval');
    }
    const taskIds = new Set(tasks.map(task => task.id));
    validateBlocks(existingBlocks, taskIds);
    const acceptedBlocks = existingBlocks.filter(block => block.status === 'accepted');
    const acceptedIds = new Set(acceptedBlocks.map(block => block.id));
    const activeTasks = tasks.filter(task => task.status === 'todo' || task.status === 'scheduled');
    const activeIds = new Set(activeTasks.map(task => task.id));

    failure = 'estimation_failed';
    const rawEstimation = await (dependencies.estimateTasks ?? estimateTasks)({
      authenticatedUserId: userId, tasks: structuredClone(activeTasks),
      maxSessionMinutes: preferences.maxSessionMinutes, store: options.store,
      mode: options.mode, provider: options.provider, getEnv: options.getEnv,
      fetch: options.fetch, timeoutMs: options.timeoutMs, attempt,
      correctionFeedback: options.correctionFeedback,
    });
    failure = 'invalid_estimates';
    const estimation = PlanningEstimationSchema.parse(rawEstimation);
    if ((options.mode === 'mock' || options.mode === 'live') && estimation.mode !== options.mode) {
      throw new Error('Invalid estimation mode');
    }
    validateTaskEstimatesResponse(estimation, activeTasks, {
      maxSessionMinutes: preferences.maxSessionMinutes,
      defaultMinSessionMinutes: DEFAULT_MIN_SESSION_MINUTES,
    });

    failure = 'scheduler_failed';
    const rawResult = await (dependencies.buildSchedule ?? buildSchedule)(structuredClone({
      tasks, classes, commitments, preferences, now: planningTime,
      estimates: estimation.estimates, existingBlocks,
    }));
    failure = 'invalid_schedule';
    const result = SchedulerResultSchema.parse(rawResult);
    if (result.schedule.userId !== userId ||
      Math.floor(Date.parse(result.schedule.generatedAt) / 1000) !== Math.floor(Date.parse(planningTime) / 1000)) {
      throw new Error('Invalid schedule context');
    }
    validateBlocks(result.schedule.blocks, activeIds);
    if (result.schedule.blocks.some(block => block.status !== 'proposed' || acceptedIds.has(block.id)) ||
      result.unplaced.some(work => !activeIds.has(work.taskId)) ||
      result.renumbered.some(row => !acceptedIds.has(row.id) || row.sessionIndex > row.sessionCount) ||
      new Set(result.unplaced.map(work => work.taskId)).size !== result.unplaced.length ||
      new Set(result.renumbered.map(row => row.id)).size !== result.renumbered.length) {
      throw new Error('Invalid schedule references');
    }
    const schedule = {
      ...result.schedule,
      blocks: result.schedule.blocks.map(block => ({ ...block, aiGenerated: estimation.aiGenerated })),
    };
    const combinedBlocks = projectScheduleBlocks(schedule.blocks, acceptedBlocks, result.renumbered);
    const estimatesById = new Map(estimation.estimates.map(estimate => [estimate.taskId, estimate]));
    const coverage = calculateWorkloadCoverage(estimation.estimates, acceptedBlocks, schedule.blocks, result.unplaced);
    const expectedProposalIds = existingBlocks.filter(block => block.status === 'proposed').map(block => block.id);

    failure = 'checker_failed';
    // Give the checker the current estimates without changing the stored tasks.
    const checkerTasks = tasks.map(task => ({ ...task,
      estimatedMinutes: estimatesById.get(task.id)?.estimatedMinutes ?? task.estimatedMinutes,
    }));
    const checker = dependencies.validateSchedule ?? (await import('../../../eval/checker.ts')).validateSchedule;
    const rawCheck = await checker(
      structuredClone({ blocks: combinedBlocks }), structuredClone(preferences),
      checkerTasks, structuredClone(classes), structuredClone(commitments),
    );
    const checkResult = CheckResultSchema.parse(rawCheck);
    const checkedIds = new Set(combinedBlocks.map(block => block.id));
    if (checkResult.ok !== (checkResult.violations.length === 0) ||
      checkResult.violations.some(violation => violation.blockIds.some(id => !checkedIds.has(id)))) {
      throw new Error('Invalid checker result');
    }
    failure = 'invalid_schedule';
    return SchedulingAttemptResultSchema.parse({ status: 'checked', planningTime, estimation, schedule, acceptedBlocks,
      expectedProposalIds, unplaced: result.unplaced, renumbered: result.renumbered, checkResult, coverage });
  } catch (error) {
    const reason = error instanceof GuardrailError ? SchedulingFailureReasonSchema.safeParse(error.code) : null;
    return { status: 'failed', planningTime, error: failure, reason: reason?.success ? reason.data : null };
  }
}

function validateBlocks(blocks: ScheduleBlock[], taskIds: ReadonlySet<string>) {
  if (new Set(blocks.map(block => block.id)).size !== blocks.length || blocks.some(block =>
    !taskIds.has(block.taskId) || Date.parse(block.end) <= Date.parse(block.start) ||
    block.sessionIndex > block.sessionCount)) {
    throw new Error('Invalid blocks');
  }
}
