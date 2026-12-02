// The scheduler: plain code, no LLM. It takes the student's tasks, classes, and commitments
// (plus the LLM's estimates and ranking, when there are any) and places work sessions in
// free time before each deadline. The same input always gives the same schedule.
//
// How it works:
//   1. Free time = each day's window (dayStart..dayEnd) minus classes, commitments, and
//      accepted sessions, with bufferMinutes kept clear on both sides of each.
//   2. Each task's minutes are cut into sessions (the LLM's split if it fits the session
//      limits, otherwise equal sessions between the minimum and maxSessionMinutes).
//   3. Tasks are placed one at a time, each session in the earliest free slot before the
//      deadline, on a day that has no other session of the same task if possible.
//      If a session doesn't fit and the task can be split, it's cut in half (never below
//      the minimum session length) and tried again.
//   4. Step 3 runs twice, once in priority order and once in deadline order, and keeps
//      whichever leaves less work unplaced (priority order wins ties).
import type { ClassMeeting } from '../schemas/class-meeting.ts';
import type { Commitment } from '../schemas/commitment.ts';
import type { UserPreferences } from '../schemas/preferences.ts';
import type { Schedule, ScheduleBlock } from '../schemas/schedule.ts';
import type { Task } from '../schemas/task.ts';
import type { TaskEstimate } from '../llm/task-estimate.ts';
import {
  addDays,
  classOccurrences,
  datesBetween,
  instantToIso,
  type Interval,
  localDate,
  MINUTE_MS,
  zonedTimeToInstant,
} from './time.ts';

/** Used when a task has no estimate from the user or the LLM. */
export const DEFAULT_TASK_MINUTES = 60;
/** Shortest session worth scheduling when a task has no minimum of its own. */
export const DEFAULT_MIN_SESSION_MINUTES = 30;
/** Sessions start on a 5-minute grid (10:00, 10:05, …). */
const SLOT_MS = 5 * MINUTE_MS;
/** How far ahead to plan. Work due later is placed only if it fits inside this window. */
export const PLANNING_WINDOW_DAYS = 56;
/** Sorts tasks the LLM didn't rank after the ones it did. */
const UNRANKED = Number.MAX_SAFE_INTEGER;

export type ScheduleInput = {
  tasks: readonly Task[];
  classes: readonly ClassMeeting[];
  commitments: readonly Commitment[];
  preferences: UserPreferences;
  /** Nothing is placed before this moment. */
  now: Date | string;
  /** LLM estimates and ranking. Leave out to schedule from the tasks' own estimates. */
  estimates?: readonly TaskEstimate[];
  /**
   * The user's current blocks. Accepted ones are kept and count as busy time and as work
   * already planned for their task. Rejected ones are never offered again for the same task.
   * Proposed ones are ignored, because this schedule replaces them.
   */
  existingBlocks?: readonly ScheduleBlock[];
};

export type UnplacedWork = {
  taskId: string;
  minutes: number;
  /** past_due: deadline already passed. no_time: didn't fit before the deadline.
   *  later: due after the planning window and didn't fit inside it yet. */
  reason: 'past_due' | 'no_time' | 'later';
};

/** New "session N of M" numbers for an accepted block, so they match the new schedule. */
export type Renumbered = Pick<ScheduleBlock, 'id' | 'sessionIndex' | 'sessionCount'>;

export type ScheduleResult = {
  schedule: Schedule;
  /** Work that couldn't be placed. The loop can send this back to the LLM. */
  unplaced: UnplacedWork[];
  /** Accepted blocks whose session numbers changed. Save these along with the new blocks. */
  renumbered: Renumbered[];
};

/** One task's work, ready to place. */
type Job = {
  task: Task;
  rank: number;
  due: number;
  sessions: number[];
  minSession: number;
  /** Times the user rejected for this task. */
  avoid: Interval[];
  /** This task's accepted sessions, already on the calendar. */
  accepted: ScheduleBlock[];
};

type Placement = {
  placed: Map<string, Interval[]>;
  unplacedMinutes: Map<string, number>;
  totalUnplaced: number;
};

export function buildSchedule(input: ScheduleInput): ScheduleResult {
  const { preferences } = input;
  const timeZone = preferences.timezone;
  const now = new Date(input.now).getTime();
  const existing = input.existingBlocks ?? [];
  const accepted = existing.filter((block) => block.status === 'accepted');
  const estimates = new Map((input.estimates ?? []).map((estimate) => [estimate.taskId, estimate]));
  const warnings: string[] = [];
  const unplaced: UnplacedWork[] = [];

  // 1. Turn each open task into a job.
  const jobs: Job[] = [];
  for (const task of input.tasks) {
    if (task.status === 'done' || task.status === 'dropped') continue;
    const estimate = estimates.get(task.id);
    let total = estimate?.estimatedMinutes ?? task.estimatedMinutes;
    if (total === null || total === undefined) {
      total = DEFAULT_TASK_MINUTES;
      warnings.push(`No time estimate for "${task.title}", so it was planned as ${total} minutes.`);
    }
    const taskAccepted = accepted.filter((block) => block.taskId === task.id);
    const remaining = total - sum(taskAccepted.map(blockMinutes));
    if (remaining <= 0) continue;

    const due = Date.parse(task.dueAt);
    if (due <= now) {
      unplaced.push({ taskId: task.id, minutes: remaining, reason: 'past_due' });
      warnings.push(`"${task.title}" is already past its deadline, so it wasn't scheduled.`);
      continue;
    }
    const minSession = task.minSessionMinutes ?? DEFAULT_MIN_SESSION_MINUTES;
    const limits = { min: minSession, max: preferences.maxSessionMinutes };
    // A small leftover next to accepted sessions still gets a full minimum-length session.
    const toPlan = taskAccepted.length > 0 ? Math.max(remaining, minSession) : remaining;
    const sessions = planSessions(task, toPlan, estimate, limits);
    const longest = Math.max(...sessions);
    if (longest > limits.max) {
      const why = task.splittable
        ? `shorter pieces would be under its ${limits.min}-minute minimum`
        : `it can't be split`;
      warnings.push(
        `"${task.title}" needs a ${longest}-minute session, longer than your ${limits.max}-minute maximum, because ${why}.`,
      );
    }
    jobs.push({
      task,
      rank: estimate?.priorityRank ?? UNRANKED,
      due,
      sessions,
      minSession,
      avoid: existing
        .filter((block) => block.status === 'rejected' && block.taskId === task.id)
        .map(toInterval),
      accepted: taskAccepted,
    });
  }

  // 2. Find free time from today until the last deadline, or the end of the planning window
  //    if that comes first. The window keeps a far-off (or mistyped) due date from making
  //    the scheduler walk through years of days.
  const windowEnd = now + PLANNING_WINDOW_DAYS * 24 * 60 * MINUTE_MS;
  let free: Interval[] = [];
  if (jobs.length > 0) {
    const lastDay = Math.min(Math.max(...jobs.map((job) => job.due)), windowEnd);
    // Start a day early in case yesterday's window runs past midnight into today.
    const dates = datesBetween(addDays(localDate(now, timeZone), -1), localDate(lastDay, timeZone));
    const busy = [
      ...classOccurrences(input.classes, dates, timeZone),
      ...input.commitments.map((commitment) => ({
        start: Date.parse(commitment.startAt),
        end: Date.parse(commitment.endAt),
      })),
      ...accepted.map(toInterval),
    ];
    free = freeTime(dates, preferences, busy).filter((gap) => gap.start < windowEnd);
  }

  // 3–4. Place in priority order and in deadline order; keep the better result.
  const byPriority = [...jobs].sort(
    (a, b) =>
      a.rank - b.rank ||
      (a.task.priority ?? 6) - (b.task.priority ?? 6) ||
      a.due - b.due ||
      a.task.id.localeCompare(b.task.id),
  );
  const byDeadline = [...jobs].sort(
    (a, b) => a.due - b.due || a.rank - b.rank || a.task.id.localeCompare(b.task.id),
  );
  const priorityResult = placeAll(byPriority, free, now, preferences);
  const deadlineResult = placeAll(byDeadline, free, now, preferences);
  let result = priorityResult;
  if (deadlineResult.totalUnplaced < priorityResult.totalUnplaced) {
    result = deadlineResult;
    warnings.push('Some tasks were moved ahead of their priority so that more work fits before its deadline.');
  }

  // 5. Turn placements into blocks. Number each task's accepted and new sessions together
  //    in time order, so "session 1" is always the earliest. Tasks with accepted sessions
  //    but nothing new (done, past due, fully covered) are renumbered too, because their
  //    old proposals are replaced by nothing.
  const aiGenerated = input.estimates !== undefined;
  const blocks: ScheduleBlock[] = [];
  const renumbered: Renumbered[] = [];
  const taskIds = new Set([...jobs.map((job) => job.task.id), ...accepted.map((block) => block.taskId)]);
  for (const taskId of taskIds) {
    const placed = result.placed.get(taskId) ?? [];
    const sessions = [
      ...accepted
        .filter((block) => block.taskId === taskId)
        .map((block) => ({ ...toInterval(block), accepted: block })),
      ...placed.map((interval) => ({ ...interval, accepted: null })),
    ].sort((a, b) => a.start - b.start);
    const sessionCount = sessions.length;
    sessions.forEach((session, index) => {
      const sessionIndex = index + 1;
      if (session.accepted) {
        const { id } = session.accepted;
        if (session.accepted.sessionIndex !== sessionIndex || session.accepted.sessionCount !== sessionCount) {
          renumbered.push({ id, sessionIndex, sessionCount });
        }
        return;
      }
      blocks.push({
        id: `${taskId}:${sessionIndex}`,
        taskId,
        start: instantToIso(session.start, timeZone),
        end: instantToIso(session.end, timeZone),
        sessionIndex,
        sessionCount,
        status: 'proposed',
        aiGenerated,
      });
    });

    const job = jobs.find((candidate) => candidate.task.id === taskId);
    const missing = result.unplacedMinutes.get(taskId) ?? 0;
    if (!job || missing === 0) continue;
    if (job.due > windowEnd) {
      unplaced.push({ taskId, minutes: missing, reason: 'later' });
      warnings.push(
        `"${job.task.title}" is due more than ${PLANNING_WINDOW_DAYS / 7} weeks from now. ${missing} of its ${sum(job.sessions)} minutes will be planned closer to the date.`,
      );
    } else {
      unplaced.push({ taskId, minutes: missing, reason: 'no_time' });
      warnings.push(
        `Not enough free time before "${job.task.title}" is due: ${missing} of ${sum(job.sessions)} minutes are unscheduled.`,
      );
    }
  }
  blocks.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));

  return {
    schedule: {
      userId: preferences.userId,
      generatedAt: instantToIso(now, timeZone),
      blocks,
      warnings,
    },
    unplaced,
    renumbered,
  };
}

/**
 * Session lengths for a task: the LLM's split when it's usable, otherwise equal sessions.
 * Equal sessions stay under the maximum when they can, but never go below the minimum:
 * if the two clash (100 minutes, min 60, max 90), the minimum wins and the session runs long.
 */
function planSessions(
  task: Task,
  minutes: number,
  estimate: TaskEstimate | undefined,
  limits: { min: number; max: number },
): number[] {
  const suggested = estimate?.sessionMinutes ?? [];
  // Split tasks: every piece within the max, and within the min too if there's more than one.
  const usable = task.splittable
    ? suggested.every((length) => length <= limits.max && (suggested.length === 1 || length >= limits.min))
    : suggested.length === 1;
  if (suggested.length > 0 && sum(suggested) === minutes && usable) {
    return [...suggested];
  }
  if (!task.splittable) return [minutes];
  const count = Math.max(1, Math.min(Math.ceil(minutes / limits.max), Math.floor(minutes / limits.min)));
  // e.g. 200 minutes, max 90 → 3 sessions of 67, 67, 66.
  return Array.from(
    { length: count },
    (_, index) => Math.floor(minutes / count) + (index < minutes % count ? 1 : 0),
  );
}

/** Each day's work window, minus busy times and the buffer around them. */
function freeTime(dates: readonly string[], preferences: UserPreferences, busy: readonly Interval[]): Interval[] {
  const { dayStart, dayEnd, timezone } = preferences;
  const buffer = preferences.bufferMinutes * MINUTE_MS;
  // A window like 09:00–01:00 runs past midnight and ends on the next date.
  const endsNextDay = dayEnd <= dayStart;
  let free = dates
    .map((date) => ({
      start: zonedTimeToInstant(date, dayStart, timezone),
      end: zonedTimeToInstant(endsNextDay ? addDays(date, 1) : date, dayEnd, timezone),
    }))
    .filter((window) => window.end > window.start);
  for (const event of busy) {
    free = subtract(free, { start: event.start - buffer, end: event.end + buffer });
  }
  return free;
}

/** Place every job's sessions, in the given order, into a copy of the free time. */
function placeAll(
  jobs: readonly Job[],
  initialFree: readonly Interval[],
  now: number,
  preferences: UserPreferences,
): Placement {
  const buffer = preferences.bufferMinutes * MINUTE_MS;
  let free = [...initialFree];
  const placed = new Map<string, Interval[]>();
  const unplacedMinutes = new Map<string, number>();
  let totalUnplaced = 0;

  for (const job of jobs) {
    const sessions: Interval[] = [];
    const queue = [...job.sessions];
    // Local days that already have a session of this task.
    const usedDays = job.accepted.map((block) => localDay(Date.parse(block.start), preferences.timezone));
    let missing = 0;

    while (queue.length > 0) {
      const minutes = queue.shift() as number; // queue is non-empty inside this loop
      // Sessions of one task are interchangeable, so each takes the earliest slot that fits.
      // Spread them across days when possible; same day only if nothing else fits.
      const start =
        findSlot(free, minutes, now, job.due, [...job.avoid, ...usedDays]) ??
        findSlot(free, minutes, now, job.due, job.avoid);
      if (start !== null) {
        const end = start + minutes * MINUTE_MS;
        sessions.push({ start, end });
        usedDays.push(localDay(start, preferences.timezone));
        // Keep a buffer around this session before anything else starts.
        free = subtract(free, { start: start - buffer, end: end + buffer });
      } else if (job.task.splittable && minutes >= 2 * job.minSession) {
        const firstHalf = Math.ceil(minutes / 2);
        queue.unshift(firstHalf, minutes - firstHalf);
      } else {
        missing += minutes;
      }
    }

    // Number sessions in time order: session 1 is the earliest.
    placed.set(job.task.id, sessions.sort((a, b) => a.start - b.start));
    unplacedMinutes.set(job.task.id, missing);
    totalUnplaced += missing;
  }
  return { placed, unplacedMinutes, totalUnplaced };
}

/** Earliest start on the 5-minute grid where the session fits in free time and ends by the deadline. */
function findSlot(
  free: readonly Interval[],
  minutes: number,
  earliest: number,
  deadline: number,
  avoid: readonly Interval[],
): number | null {
  const length = minutes * MINUTE_MS;
  for (const gap of free) {
    const latestEnd = Math.min(gap.end, deadline);
    let start = roundUp(Math.max(gap.start, earliest));
    while (start + length <= latestEnd) {
      const end = start + length;
      const rejected = avoid.find((interval) => interval.start < end && interval.end > start);
      if (!rejected) return start;
      start = roundUp(rejected.end);
    }
    if (gap.start >= deadline) break;
  }
  return null;
}

/** Remove `cut` from a sorted list of free intervals. */
function subtract(free: readonly Interval[], cut: Interval): Interval[] {
  return free.flatMap((interval) => {
    if (cut.end <= interval.start || cut.start >= interval.end) return [interval];
    const pieces: Interval[] = [];
    if (cut.start > interval.start) pieces.push({ start: interval.start, end: cut.start });
    if (cut.end < interval.end) pieces.push({ start: cut.end, end: interval.end });
    return pieces;
  });
}

/** The whole local calendar day (midnight to midnight) that contains an instant. */
function localDay(instant: number, timeZone: string): Interval {
  const date = localDate(instant, timeZone);
  return {
    start: zonedTimeToInstant(date, '00:00', timeZone),
    end: zonedTimeToInstant(addDays(date, 1), '00:00', timeZone),
  };
}

function roundUp(instant: number): number {
  return Math.ceil(instant / SLOT_MS) * SLOT_MS;
}

function toInterval(block: ScheduleBlock): Interval {
  return { start: Date.parse(block.start), end: Date.parse(block.end) };
}

function blockMinutes(block: ScheduleBlock): number {
  return (Date.parse(block.end) - Date.parse(block.start)) / MINUTE_MS;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
