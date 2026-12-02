/**
 * Baseline schedule generator: generates a schedule without any scheduler code.
 * 
 * The LLM receives the student's tasks, classes, and commitments, and must generate
 * a complete schedule in one shot. No validation happens here - the checker runs
 * separately to find rule breaks.
 * 
 * This is the "baseline" to compare against our system (LLM + scheduler + checker loop).
 * 
 * Owner: Kadin (baseline)
 */

import { z } from 'zod';

import {
  ScheduleBlockSchema,
  ScheduleSchema,
} from '../shared/schemas/schedule.ts';
import { ClassMeetingSchema } from '../shared/schemas/class-meeting.ts';
import { CommitmentSchema } from '../shared/schemas/commitment.ts';
import { UserPreferencesSchema } from '../shared/schemas/preferences.ts';
import { TaskSchema } from '../shared/schemas/task.ts';
import {
  addDays,
  instantToIso,
  localDate,
  weekdayOf,
  zonedTimeToInstant,
} from '../shared/scheduler/time.ts';

/** Generate a baseline schedule from student data.
 * 
 * This function simulates what the LLM would output - it's a naive implementation
 * that the LLM should ideally do better. The actual LLM call goes through Gilberto's
 * edge function, but this baseline shows what "no scheduler" means.
 * 
 * For the baseline, we use a simple greedy approach:
 * - Sort tasks by priority (lower number = higher priority), then by due date
 * - Place each task in the first available slot before its deadline
 * - Don't split tasks (treat each as one session)
 * 
 * This is intentionally naive - the LLM is supposed to do better than this.
 */
export function generateBaselineSchedule(
  preferences: z.infer<typeof UserPreferencesSchema>,
  tasks: z.infer<typeof TaskSchema>[],
  classMeetings: z.infer<typeof ClassMeetingSchema>[],
  commitments: z.infer<typeof CommitmentSchema>[]
): z.infer<typeof ScheduleSchema> {
  // Sort tasks by priority (lower = higher priority), then by due date
  const sortedTasks = [...tasks].sort((a, b) => {
    const priorityDiff = (a.priority ?? 5) - (b.priority ?? 5);
    if (priorityDiff !== 0) return priorityDiff;
    return new Date(a.dueAt!).getTime() - new Date(b.dueAt!).getTime();
  });

  const occupiedSlots: { start: number; end: number }[] = [];

  // Helper: get occupied intervals for a given day
  function getOccupiedIntervalsForDay(dateStr: string): { start: number; end: number }[] {
    const dayStart = zonedTimeToInstant(dateStr, preferences.dayStart, preferences.timezone);
    const dayEnd = zonedTimeToInstant(dateStr, preferences.dayEnd, preferences.timezone);
    const intervals: { start: number; end: number }[] = [];

    // Add commitments for this day
    for (const commit of commitments) {
      const start = Date.parse(commit.startAt);
      const end = Date.parse(commit.endAt);
      if (start < dayEnd && end > dayStart) {
        intervals.push({
          start: Math.max(start, dayStart),
          end: Math.min(end, dayEnd),
        });
      }
    }

    // Add classes for this day
    for (const cls of classMeetings) {
      if (dateStr >= cls.termStart && dateStr <= cls.termEnd && cls.days.includes(weekdayOf(dateStr))) {
        intervals.push({
          start: zonedTimeToInstant(dateStr, cls.startTime, preferences.timezone),
          end: zonedTimeToInstant(dateStr, cls.endTime, preferences.timezone),
        });
      }
    }

    // Add existing schedule blocks
    for (const slot of occupiedSlots) {
      if (slot.start < dayEnd && slot.end > dayStart) {
        intervals.push({
          start: Math.max(slot.start, dayStart),
          end: Math.min(slot.end, dayEnd),
        });
      }
    }

    // Sort intervals by start time
    return intervals.sort((a, b) => a.start - b.start);
  }

  // Helper: find the first gap long enough for a task on a day.
  function findFreeSlot(
    dateStr: string,
    earliest: number,
    latest: number,
    durationMinutes: number
  ): { start: number; end: number } | null {
    const intervals = getOccupiedIntervalsForDay(dateStr);
    const bufferMs = preferences.bufferMinutes * 60_000;
    const durationMs = durationMinutes * 60_000;
    let cursor = earliest;

    for (const interval of intervals) {
      const intervalStart = interval.start - bufferMs;
      const intervalEnd = interval.end + bufferMs;

      if (cursor + durationMs <= Math.min(intervalStart, latest)) {
        return { start: cursor, end: cursor + durationMs };
      }

      cursor = Math.max(cursor, intervalEnd);
    }

    if (cursor + durationMs <= latest) {
      return { start: cursor, end: cursor + durationMs };
    }

    return null;
  }

  // Generate schedule blocks
  const blocks: z.infer<typeof ScheduleBlockSchema>[] = [];

  for (const task of sortedTasks) {
    if (!task.dueAt || !task.estimatedMinutes) {
      // Skip tasks without deadline or estimate
      continue;
    }

    const durationMinutes = task.estimatedMinutes;
    const createdAt = Date.parse(task.createdAt);
    const dueAt = Date.parse(task.dueAt);
    const firstDate = localDate(createdAt, preferences.timezone);
    const lastDate = localDate(dueAt, preferences.timezone);
    let date = firstDate;
    let placed = false;

    while (!placed && date <= lastDate) {
      const dayStart = zonedTimeToInstant(date, preferences.dayStart, preferences.timezone);
      const dayEnd = zonedTimeToInstant(date, preferences.dayEnd, preferences.timezone);
      const earliest = Math.max(dayStart, createdAt);
      const latest = Math.min(dayEnd, dueAt);
      const slot = findFreeSlot(date, earliest, latest, durationMinutes);

      if (slot) {
        blocks.push({
          id: `baseline-${task.id}`,
          taskId: task.id,
          start: instantToIso(slot.start, preferences.timezone),
          end: instantToIso(slot.end, preferences.timezone),
          sessionIndex: 1,
          sessionCount: 1,
          status: 'proposed',
          aiGenerated: true,
        });
        occupiedSlots.push(slot);
        placed = true;
      }

      date = addDays(date, 1);
    }
  }

  // Sort blocks by start time
  blocks.sort((a, b) => {
    return Date.parse(a.start) - Date.parse(b.start);
  });

  return {
    userId: preferences.userId,
    generatedAt: new Date().toISOString(),
    blocks,
    warnings: [
      'This is a naive baseline - the LLM should do better by considering task dependencies and splitting large tasks.',
    ],
  };
}
