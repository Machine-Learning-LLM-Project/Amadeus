import { z } from 'zod';

import { MAX_LOOP_ATTEMPTS } from '../../../shared/constants.ts';
import {
  CorrectionEstimateSchema, validateCorrectionFeedback, type CorrectionFeedback, type RequiredWork,
} from '../../../shared/schemas/correction-feedback.ts';
import { IsoDateTimeSchema } from '../../../shared/schemas/common.ts';
import { SchedulingFailureReasonSchema, projectScheduleBlocks } from '../../../shared/schemas/planning.ts';
import { UserPreferencesSchema } from '../../../shared/schemas/preferences.ts';
import { ClassMeetingSchema } from '../../../shared/schemas/class-meeting.ts';
import { CommitmentSchema } from '../../../shared/schemas/commitment.ts';
import { ScheduleBlockSchema } from '../../../shared/schemas/schedule.ts';
import {
  SchedulingWorkflowResultSchema, compareWorkflowCandidates, isSelectableWorkflowAttempt, workflowCoverage,
  type CheckedHistory, type CheckedSchedulingAttempt, type FailedSchedulingAttempt,
  type SchedulingAttemptHistory, type SchedulingTermination, type SchedulingWorkflowResult,
} from '../../../shared/schemas/scheduling-workflow.ts';
import { DEFAULT_MIN_SESSION_MINUTES, PLANNING_WINDOW_DAYS } from '../../../shared/scheduler/scheduler.ts';
import { addDays, classOccurrences, datesBetween, localDate, zonedTimeToInstant } from '../../../shared/scheduler/time.ts';
import { checkTasks, checkText, GuardrailError } from './guardrails.ts';
import { planSchedulingAttempt, type SchedulingDependencies, type SchedulingOptions } from './scheduling-service.ts';

export type SchedulingWorkflowOptions = Omit<SchedulingOptions, 'attempt' | 'correctionFeedback'>;

/** Server/eval only. Replaces no records and never accepts a suggestion. */
export async function planSchedulingWorkflow(
  options: SchedulingWorkflowOptions, dependencies: SchedulingDependencies = {},
): Promise<SchedulingWorkflowResult> {
  let planningTime: string | null = null;
  const history: SchedulingAttemptHistory[] = [];
  const candidates = new Map<number, CheckedSchedulingAttempt>();
  const floors = new Map<string, number>();
  const requiredWork = (): RequiredWork[] => [...floors].map(([taskId, minutes]) => ({ taskId, minutes }));

  function finish(termination: SchedulingTermination, failure: FailedSchedulingAttempt | null = null) {
    const initial = history.find((entry): entry is CheckedHistory => entry.status === 'checked');
    const valid = history.filter((entry): entry is CheckedHistory => entry.status === 'checked' &&
      isSelectableWorkflowAttempt(entry, initial!.estimates))
      .sort((a, b) => compareWorkflowCandidates(a, b, requiredWork()));
    const selectedAttempt = valid[0]?.attempt ?? null;
    const candidate = selectedAttempt === null ? null : candidates.get(selectedAttempt)!;
    const coverage = candidate ? workflowCoverage(candidate, requiredWork()) : null;
    return SchedulingWorkflowResultSchema.parse({
      status: failure ? 'failed' : candidate ? coverage!.complete ? 'complete' : 'partial' : 'unresolved',
      termination, planningTime, history, requiredWork: requiredWork(), candidate, selectedAttempt, coverage, failure,
    });
  }

  let snapshot;
  try {
    const now = options.now instanceof Date ? options.now : IsoDateTimeSchema.parse(options.now);
    planningTime = IsoDateTimeSchema.parse(new Date(now).toISOString());
    snapshot = { ...options, now: planningTime,
      tasks: checkTasks(options.tasks, options.authenticatedUserId),
      classes: z.array(ClassMeetingSchema).parse(options.classes),
      commitments: z.array(CommitmentSchema).parse(options.commitments),
      preferences: UserPreferencesSchema.parse(options.preferences),
      existingBlocks: z.array(ScheduleBlockSchema).parse(options.existingBlocks ?? []),
    };
  } catch (error) {
    const reason = error instanceof GuardrailError ? SchedulingFailureReasonSchema.safeParse(error.code) : null;
    const failure: FailedSchedulingAttempt = { status: 'failed', planningTime, error: 'invalid_input',
      reason: reason?.success ? reason.data : null };
    history.push({ status: 'failed', attempt: 1, error: failure.error, reason: failure.reason });
    return finish('failure', failure);
  }
  const components = { ...dependencies };
  const seenEstimates = new Set<string>();
  const seenSchedules = new Set<string>();
  let feedback: CorrectionFeedback | undefined;
  let previousEstimates = new Map(snapshot.tasks.filter(task => task.status === 'todo' || task.status === 'scheduled')
    .filter(task => task.estimatedMinutes !== null).map(task => [task.id, task.estimatedMinutes!]));

  for (let attempt = 1; attempt <= MAX_LOOP_ATTEMPTS; attempt++) {
    const result = await planSchedulingAttempt({ ...snapshot,
      ...structuredClone({ tasks: snapshot.tasks, classes: snapshot.classes, commitments: snapshot.commitments,
        preferences: snapshot.preferences, existingBlocks: snapshot.existingBlocks }),
      attempt, correctionFeedback: feedback,
    }, components);
    if (result.status === 'failed') {
      history.push({ status: 'failed', attempt, error: result.error, reason: result.reason });
      return finish('failure', result);
    }
    snapshot.mode = result.estimation.mode;
    const estimateChanges: CheckedHistory['estimateChanges'] = [];
    let reduced = false, increased = false;
    for (const estimate of result.estimation.estimates) {
      const previous = previousEstimates.get(estimate.taskId);
      if (previous !== undefined && previous !== estimate.estimatedMinutes) {
        estimateChanges.push({ taskId: estimate.taskId, previousMinutes: previous, estimatedMinutes: estimate.estimatedMinutes });
      }
      const floor = floors.get(estimate.taskId) ?? Math.max(previous ?? 0, estimate.estimatedMinutes);
      if (estimate.estimatedMinutes < floor) reduced = true;
      if (attempt > 1 && previous !== undefined && estimate.estimatedMinutes > previous) increased = true;
      floors.set(estimate.taskId, floor);
    }
    const coverage = workflowCoverage(result, requiredWork());
    history.push({ status: 'checked', attempt, mode: result.estimation.mode,
      estimates: result.estimation.estimates.map(estimate => CorrectionEstimateSchema.parse(estimate)),
      requiredWork: requiredWork(), estimateChanges, checkResult: result.checkResult, coverage,
      proposalCount: result.schedule.blocks.length });
    candidates.set(attempt, result);
    if (attempt > 1 && reduced) return finish('estimate_reduction');
    if (increased) return finish('estimate_increase');
    if (result.checkResult.ok && coverage.complete) return finish('acceptable');
    if (reduced) return finish('estimate_reduction');
    const estimateKey = JSON.stringify(result.estimation.estimates.map(estimate => CorrectionEstimateSchema.parse(estimate))
      .sort((a, b) => a.taskId.localeCompare(b.taskId)));
    const scheduleKey = JSON.stringify(result.schedule.blocks.map(block => [block.taskId, Date.parse(block.start), Date.parse(block.end)])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    if (seenEstimates.has(estimateKey)) return finish('unchanged_estimates');
    if (seenSchedules.has(scheduleKey) && attempt === MAX_LOOP_ATTEMPTS) return finish('repeated_candidate');
    seenEstimates.add(estimateKey);
    seenSchedules.add(scheduleKey);
    // Continuous free time is optimistic: buffers, grids and indivisible sessions can only reduce it.
    const now = Date.parse(planningTime);
    const end = now + PLANNING_WINDOW_DAYS * 86_400_000;
    const movable = coverage.tasks.filter(row => {
      const due = Date.parse(snapshot.tasks.find(task => task.id === row.taskId)!.dueAt);
      return due > now && due <= end && row.requiredMinutes > row.acceptedMinutes;
    });
    const accepted = result.acceptedBlocks.map(block => ({ start: Date.parse(block.start), end: Date.parse(block.end) }));
    const hasHeadroom = (taskId: string) => {
      const deadline = Date.parse(snapshot.tasks.find(task => task.id === taskId)!.dueAt);
      const dates = datesBetween(addDays(localDate(now, snapshot.preferences.timezone), -1),
        localDate(Math.max(now, deadline), snapshot.preferences.timezone));
      const windows = dates.map(date => ({
        start: Math.max(now, zonedTimeToInstant(date, snapshot.preferences.dayStart, snapshot.preferences.timezone)),
        end: Math.min(deadline, zonedTimeToInstant(snapshot.preferences.dayEnd <= snapshot.preferences.dayStart
          ? addDays(date, 1) : date, snapshot.preferences.dayEnd, snapshot.preferences.timezone)),
      })).filter(interval => interval.end > interval.start);
      const busy = [...classOccurrences(snapshot.classes, dates, snapshot.preferences.timezone), ...accepted,
        ...snapshot.commitments.map(commitment => ({ start: Date.parse(commitment.startAt), end: Date.parse(commitment.endAt) }))];
      const occupied = windows.flatMap(window => busy.map(interval => ({
        start: Math.max(window.start, interval.start), end: Math.min(window.end, interval.end),
      })).filter(interval => interval.end > interval.start));
      const placedMinutes = coverage.tasks.reduce((sum, row) => {
        if (Date.parse(snapshot.tasks.find(task => task.id === row.taskId)!.dueAt) > deadline) return sum;
        const intervals = result.schedule.blocks.filter(block => block.taskId === row.taskId)
          .map(block => ({ start: Math.max(now, Date.parse(block.start)), end: Math.min(deadline, Date.parse(block.end)) }))
          .filter(interval => interval.end > interval.start);
        return sum + Math.min(Math.max(0, row.requiredMinutes - row.acceptedMinutes), unionMilliseconds(intervals) / 60_000);
      }, 0);
      return (unionMilliseconds(windows) - unionMilliseconds(occupied)) / 60_000 > placedMinutes + 1e-8;
    };
    const missing = movable.filter(row => row.missingMinutes > 0);
    if (result.checkResult.ok && !missing.some(row => hasHeadroom(row.taskId))) return finish('infeasible');
    const affectedBlocks = projectScheduleBlocks(result.schedule.blocks, result.acceptedBlocks, result.renumbered);
    const hasChoice = (taskId: string) => {
      const task = snapshot.tasks.find(task => task.id === taskId)!;
      const row = coverage.tasks.find(row => row.taskId === taskId);
      return movable.some(row => row.taskId === taskId) && (movable.length > 1 || (task.splittable && row !== undefined &&
        row.requiredMinutes - row.acceptedMinutes >= 2 * (task.minSessionMinutes ?? DEFAULT_MIN_SESSION_MINUTES) &&
        snapshot.preferences.maxSessionMinutes > (task.minSessionMinutes ?? DEFAULT_MIN_SESSION_MINUTES)));
    };
    const violationsCorrectable = result.checkResult.violations.every(violation =>
      ['overlap', 'missed_deadline'].includes(violation.kind) && violation.blockIds.length > 0 &&
      violation.blockIds.every(id => {
        const block = affectedBlocks.find(block => block.id === id)!;
        return block?.status === 'proposed' && hasChoice(block.taskId);
      }));
    if (!violationsCorrectable || (result.checkResult.ok &&
      !coverage.tasks.some(row => row.missingMinutes > 0 && hasChoice(row.taskId)))) return finish('not_correctable');
    if (attempt === MAX_LOOP_ATTEMPTS) return finish('attempt_limit');
    try {
      const checkedViolations = result.checkResult.violations.map(violation => {
        let message = violation.message;
        for (const id of violation.blockIds) {
          const parts = id.split(':');
          const uuidReference = z.uuid().safeParse(id).success || (parts.length === 2 &&
            z.uuid().safeParse(parts[0]).success && /^[1-9]\d*$/.test(parts[1]));
          if (uuidReference) message = message.replaceAll(id, (reference: string, position: number, text: string) => {
            const before = text[position - 1] ?? ' ';
            const after = text[position + reference.length] ?? ' ';
            const next = text[position + reference.length + 1];
            const wholeReference = /[\s([{'",;]/.test(before) && (/[\s)\]}'",;!?]/.test(after) ||
              (after === '.' && (next === undefined || /\s/.test(next))));
            return wholeReference ? '[block]' : reference;
          });
        }
        checkText(message);
        return { ...violation, message };
      });
      const violations = checkedViolations.slice(0, 20);
      const referenced = new Set(violations.flatMap(violation => violation.blockIds));
      const affectedIds = new Set([...affectedBlocks.filter(block => referenced.has(block.id)).map(block => block.taskId),
        ...result.unplaced.map(work => work.taskId),
        ...coverage.tasks.filter(row => row.missingMinutes > 0 || row.reportedUnplacedMinutes !== row.missingMinutes).map(row => row.taskId)]);
      const blocks = [...affectedBlocks.filter(block => referenced.has(block.id)),
        ...affectedBlocks.filter(block => !referenced.has(block.id) && affectedIds.has(block.taskId))].slice(0, 40)
        .map(({ id, taskId, start, end: blockEnd, status }) => ({ id, taskId, start, end: blockEnd, status }));
      feedback = validateCorrectionFeedback({ previousAttempt: attempt,
        previousEstimates: result.estimation.estimates.map(estimate => CorrectionEstimateSchema.parse(estimate)),
        requiredWork: requiredWork(), affectedTaskIds: [...affectedIds], violations,
        omittedViolations: result.checkResult.violations.length - violations.length, blocks,
        unplaced: result.unplaced, coverage,
      }, snapshot.tasks.filter(task => task.status === 'todo' || task.status === 'scheduled'), {
        maxSessionMinutes: snapshot.preferences.maxSessionMinutes, defaultMinSessionMinutes: DEFAULT_MIN_SESSION_MINUTES,
      });
    } catch (error) {
      const reason = error instanceof GuardrailError ? SchedulingFailureReasonSchema.safeParse(error.code) : null;
      const failure: FailedSchedulingAttempt = { status: 'failed', planningTime,
        error: 'invalid_input', reason: reason?.success ? reason.data : 'invalid_correction_feedback' };
      history.push({ status: 'failed', attempt: attempt + 1, error: failure.error, reason: failure.reason });
      return finish('failure', failure);
    }
    previousEstimates = new Map(result.estimation.estimates.map(estimate => [estimate.taskId, estimate.estimatedMinutes]));
  }
  return finish('attempt_limit');
}

function unionMilliseconds(intervals: { start: number; end: number }[]) {
  let end = -Infinity, total = 0;
  for (const interval of [...intervals].sort((a, b) => a.start - b.start)) {
    total += Math.max(0, interval.end - Math.max(end, interval.start));
    end = Math.max(end, interval.end);
  }
  return total;
}
