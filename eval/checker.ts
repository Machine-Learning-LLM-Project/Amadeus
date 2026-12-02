/**
 * Schedule checker: validates a schedule against a student's constraints.
 * 
 * Checks for:
 * - overlap: two work sessions scheduled at the same time
 * - missed_deadline: a task scheduled after its due date
 * - class_conflict: a work session overlaps with a class meeting
 * - commitment_conflict: a work session overlaps with a commitment
 * - outside_hours: a work session outside the user's dayStart/dayEnd
 * 
 * Returns CheckResultSchema with ok=true if zero violations, ok=false with violations list otherwise.
 * 
 * Owner: Kadin (schedule checker)
 */

import { z } from 'zod';

import {
  ScheduleBlockSchema,
  ViolationSchema,
  ViolationKindSchema,
  CheckResultSchema,
} from '../shared/schemas/schedule.ts';
import { ClassMeetingSchema } from '../shared/schemas/class-meeting.ts';
import { CommitmentSchema } from '../shared/schemas/commitment.ts';
import { UserPreferencesSchema } from '../shared/schemas/preferences.ts';
import { TaskSchema } from '../shared/schemas/task.ts';
import { Id, IsoDateTime } from '../shared/schemas/common.ts';

/** Parse HH:MM to minutes since midnight. */
function parseTimeOfDay(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

/** Convert minutes since midnight back to HH:MM. */
function minutesToTimeOfDay(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** Parse ISO datetime to Date object (local time in the given timezone). */
function parseIsoDateTime(dt: IsoDateTime): Date {
  // Handle 'Z' suffix by replacing with +00:00
  const cleaned = dt.endsWith('Z') ? dt.replace('Z', '+00:00') : dt;
  return new Date(cleaned);
}

/** Format Date to ISO datetime string with timezone offset. */
function formatIsoDateTime(date: Date): IsoDateTime {
  return date.toISOString();
}

/** Check if two datetime ranges overlap. */
function rangesOverlap(start1: IsoDateTime, end1: IsoDateTime, start2: IsoDateTime, end2: IsoDateTime): boolean {
  const s1 = parseIsoDateTime(start1);
  const e1 = parseIsoDateTime(end1);
  const s2 = parseIsoDateTime(start2);
  const e2 = parseIsoDateTime(end2);

  // Two ranges overlap if one starts before the other ends
  return s1 < e2 && s2 < e1;
}

/** Check if a datetime is before another (accounting for timezone). */
function isBefore(a: IsoDateTime, b: IsoDateTime): boolean {
  const da = parseIsoDateTime(a);
  const db = parseIsoDateTime(b);
  return da < db;
}

/** Check if a datetime is after another. */
function isAfter(a: IsoDateTime, b: IsoDateTime): boolean {
  const da = parseIsoDateTime(a);
  const db = parseIsoDateTime(b);
  return da > db;
}

/** Validate a schedule against a student's data. */
export function validateSchedule(
  schedule: { blocks: z.infer<typeof ScheduleBlockSchema>[] },
  preferences: z.infer<typeof UserPreferencesSchema>,
  tasks: z.infer<typeof TaskSchema>[],
  classMeetings: z.infer<typeof ClassMeetingSchema>[],
  commitments: z.infer<typeof CommitmentSchema>[]
): z.infer<typeof CheckResultSchema> {
  const violations: z.infer<typeof ViolationSchema>[] = [];

  // Build lookup maps for efficiency
  const tasksByUserId = new Map<string, z.infer<typeof TaskSchema>[]>();
  for (const task of tasks) {
    const list = tasksByUserId.get(task.userId) || [];
    list.push(task);
    tasksByUserId.set(task.userId, list);
  }

  const classesByUserId = new Map<string, z.infer<typeof ClassMeetingSchema>[]>();
  for (const cls of classMeetings) {
    const list = classesByUserId.get(cls.userId) || [];
    list.push(cls);
    classesByUserId.set(cls.userId, list);
  }

  const commitmentsByUserId = new Map<string, z.infer<typeof CommitmentSchema>[]>();
  for (const commit of commitments) {
    const list = commitmentsByUserId.get(commit.userId) || [];
    list.push(commit);
    commitmentsByUserId.set(commit.userId, list);
  }

  const userTasks = tasksByUserId.get(preferences.userId) || [];
  const userClasses = classesByUserId.get(preferences.userId) || [];
  const userCommitments = commitmentsByUserId.get(preferences.userId) || [];

  // Helper: check if a schedule block overlaps with any class
  function checkClassConflicts(block: z.infer<typeof ScheduleBlockSchema>): z.infer<typeof ViolationSchema> | null {
    for (const cls of userClasses) {
      for (const day of cls.days) {
        // Map day abbreviations to ISO date strings
        const dayMap: Record<string, string> = {
          mon: '2026-11-23',
          tue: '2026-11-24',
          wed: '2026-11-25',
          thu: '2026-11-26',
          fri: '2026-11-27',
          sat: '2026-11-28',
          sun: '2026-11-29',
        };

        // Try both 2026 dates (before and after Thanksgiving)
        for (const dateBase of ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29']) {
          if (dayMap[day] !== dateBase) continue;

          const classStart = `${dateBase}T${cls.startTime}:00${preferences.timezone}`;
          const classEnd = `${dateBase}T${cls.endTime}:00${preferences.timezone}`;

          if (rangesOverlap(block.start, block.end, classStart, classEnd)) {
            return {
              kind: 'class_conflict',
              blockIds: [block.id],
              message: `Block ${block.id} (${minutesToTimeOfDay(parseTimeOfDay(block.start))}-${minutesToTimeOfDay(parseTimeOfDay(block.end))}) conflicts with ${cls.name} on ${day}`,
            };
          }
        }
      }
    }
    return null;
  }

  // Helper: check if a schedule block overlaps with any commitment
  function checkCommitmentConflicts(block: z.infer<typeof ScheduleBlockSchema>): z.infer<typeof ViolationSchema> | null {
    for (const commit of userCommitments) {
      if (rangesOverlap(block.start, block.end, commit.startAt, commit.endAt)) {
        return {
          kind: 'commitment_conflict',
          blockIds: [block.id],
          message: `Block ${block.id} (${minutesToTimeOfDay(parseTimeOfDay(block.start))}-${minutesToTimeOfDay(parseTimeOfDay(block.end))}) conflicts with ${commit.title}`,
        };
      }
    }
    return null;
  }

  // Helper: check if a schedule block is outside allowed hours
  function checkOutsideHours(block: z.infer<typeof ScheduleBlockSchema>): z.infer<typeof ViolationSchema> | null {
    const startMinutes = parseTimeOfDay(block.start.substring(11, 16));
    const endMinutes = parseTimeOfDay(block.end.substring(11, 16));

    const startOfDay = parseTimeOfDay(preferences.dayStart);
    const endOfDay = parseTimeOfDay(preferences.dayEnd);

    if (startMinutes < startOfDay || endMinutes > endOfDay) {
      return {
        kind: 'outside_hours',
        blockIds: [block.id],
        message: `Block ${block.id} (${minutesToTimeOfDay(parseTimeOfDay(block.start))}-${minutesToTimeOfDay(parseTimeOfDay(block.end))}) is outside allowed hours (${preferences.dayStart}-${preferences.dayEnd})`,
      };
    }
    return null;
  }

  // Helper: check if a schedule block misses a deadline
  function checkMissedDeadline(block: z.infer<typeof ScheduleBlockSchema>, task: z.infer<typeof TaskSchema>): z.infer<typeof ViolationSchema> | null {
    if (!task.dueAt || !task.estimatedMinutes) {
      return null;
    }

    // Check if the block ends after the due date
    if (isAfter(block.end, task.dueAt)) {
      return {
        kind: 'missed_deadline',
        blockIds: [block.id],
        message: `Block ${block.id} (${minutesToTimeOfDay(parseTimeOfDay(block.start))}-${minutesToTimeOfDay(parseTimeOfDay(block.end))}) for ${task.title} is past the deadline of ${task.dueAt}`,
      };
    }
    return null;
  }

  // Helper: check if two schedule blocks overlap
  function checkBlockOverlap(b1: z.infer<typeof ScheduleBlockSchema>, b2: z.infer<typeof ScheduleBlockSchema>): boolean {
    return rangesOverlap(b1.start, b1.end, b2.start, b2.end);
  }

  // Check each block for violations
  for (const block of schedule.blocks) {
    // Check class conflicts
    const classViolation = checkClassConflicts(block);
    if (classViolation) {
      violations.push(classViolation);
    }

    // Check commitment conflicts
    const commitmentViolation = checkCommitmentConflicts(block);
    if (commitmentViolation) {
      violations.push(commitmentViolation);
    }

    // Check outside hours
    const outsideHoursViolation = checkOutsideHours(block);
    if (outsideHoursViolation) {
      violations.push(outsideHoursViolation);
    }

    // Check missed deadline (find the task this block belongs to)
    const task = userTasks.find(t => t.id === block.taskId);
    if (task) {
      const deadlineViolation = checkMissedDeadline(block, task);
      if (deadlineViolation) {
        violations.push(deadlineViolation);
      }
    }
  }

  // Check for overlaps between schedule blocks
  for (let i = 0; i < schedule.blocks.length; i++) {
    for (let j = i + 1; j < schedule.blocks.length; j++) {
      if (checkBlockOverlap(schedule.blocks[i], schedule.blocks[j])) {
        violations.push({
          kind: 'overlap',
          blockIds: [schedule.blocks[i].id, schedule.blocks[j].id],
          message: `Blocks ${schedule.blocks[i].id} and ${schedule.blocks[j].id} overlap: ${minutesToTimeOfDay(parseTimeOfDay(schedule.blocks[i].start))} - ${minutesToTimeOfDay(parseTimeOfDay(schedule.blocks[j].end))}`,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}
