// Offline tests for the scheduler (shared/scheduler). Run: npm run test:scheduler
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import { ClassMeetingSchema } from '../shared/schemas/class-meeting.ts';
import { CommitmentSchema } from '../shared/schemas/commitment.ts';
import { UserPreferencesSchema } from '../shared/schemas/preferences.ts';
import { ScheduleSchema } from '../shared/schemas/schedule.ts';
import { TaskSchema } from '../shared/schemas/task.ts';
import { buildSchedule } from '../shared/scheduler/scheduler.ts';
import {
  addDays,
  classOccurrences,
  datesBetween,
  instantToIso,
  localDate,
  zonedTimeToInstant,
} from '../shared/scheduler/time.ts';

const MINUTE = 60_000;
const minutes = (block) => (Date.parse(block.end) - Date.parse(block.start)) / MINUTE;

function loadStudent(name) {
  const raw = JSON.parse(readFileSync(new URL(`../eval/fixtures/students/${name}.json`, import.meta.url), 'utf8'));
  return {
    tasks: raw.tasks.map((task) => TaskSchema.parse(task)),
    classes: raw.classMeetings.map((meeting) => ClassMeetingSchema.parse(meeting)),
    commitments: raw.commitments.map((commitment) => CommitmentSchema.parse(commitment)),
    preferences: UserPreferencesSchema.parse(raw.preferences),
  };
}

/** A small Monday–Friday world in Denver: one class at 09:00–09:50 every weekday. */
const TZ = 'America/Denver';
const preferences = UserPreferencesSchema.parse({ userId: 'u1', timezone: TZ });
const algebra = ClassMeetingSchema.parse({
  id: 'c1', userId: 'u1', name: 'Algebra', location: null, days: ['mon', 'tue', 'wed', 'thu', 'fri'],
  startTime: '09:00', endTime: '09:50', termStart: '2026-08-24', termEnd: '2026-12-11',
});
function task(id, fields) {
  return TaskSchema.parse({
    id, userId: 'u1', title: `Task ${id}`, description: null, course: null,
    dueAt: '2026-11-20T17:00:00-07:00', estimatedMinutes: 60, splittable: true, minSessionMinutes: null,
    priority: null, status: 'todo', source: 'synthetic', createdAt: '2026-11-16T08:00:00-07:00', ...fields,
  });
}
const monday8am = '2026-11-16T08:00:00-07:00';

/** Rule checks the scheduler must never break. Returns a list of problems (empty = good). */
function problems(input, result) {
  const found = [];
  const { blocks } = result.schedule;
  const { preferences: prefs } = input;
  const buffer = prefs.bufferMinutes * MINUTE;
  const now = Date.parse(input.now);
  const tasks = new Map(input.tasks.map((t) => [t.id, t]));
  const intervals = blocks.map((b) => ({ id: b.id, start: Date.parse(b.start), end: Date.parse(b.end) }));

  for (const block of intervals) {
    const owner = tasks.get(blocks.find((b) => b.id === block.id).taskId);
    if (block.start < now) found.push(`${block.id} starts before now`);
    if (block.end > Date.parse(owner.dueAt)) found.push(`${block.id} ends after its deadline`);
    for (const other of intervals) {
      if (other.id !== block.id && block.start < other.end + buffer && other.start < block.end + buffer) {
        found.push(`${block.id} overlaps ${other.id} (with buffer)`);
      }
    }
  }
  const dates = datesBetween(addDays(localDate(now, prefs.timezone), -1), addDays(localDate(now, prefs.timezone), 30));
  const busy = [
    ...classOccurrences(input.classes, dates, prefs.timezone).map((c) => ({ ...c, what: `class ${c.classId}` })),
    ...input.commitments.map((c) => ({ start: Date.parse(c.startAt), end: Date.parse(c.endAt), what: c.id })),
  ];
  for (const block of intervals) {
    for (const event of busy) {
      if (block.start < event.end + buffer && event.start < block.end + buffer) {
        found.push(`${block.id} conflicts with ${event.what}`);
      }
    }
    // Inside the work window of the day it starts on (or of the previous day, for windows past midnight).
    const inWindow = [-1, 0].some((shift) => {
      const date = addDays(localDate(block.start, prefs.timezone), shift);
      const open = zonedTimeToInstant(date, prefs.dayStart, prefs.timezone);
      const closeDate = prefs.dayEnd <= prefs.dayStart ? addDays(date, 1) : date;
      const close = zonedTimeToInstant(closeDate, prefs.dayEnd, prefs.timezone);
      return block.start >= open && block.end <= close;
    });
    if (!inWindow) found.push(`${block.id} is outside the work window`);
  }
  return found;
}

describe('time helpers', () => {
  test('converts local wall time to the right instant on both sides of DST', () => {
    assert.equal(instantToIso(zonedTimeToInstant('2026-11-16', '09:00', TZ), TZ), '2026-11-16T09:00:00-07:00');
    assert.equal(instantToIso(zonedTimeToInstant('2026-07-01', '09:00', TZ), TZ), '2026-07-01T09:00:00-06:00');
    assert.equal(new Date(zonedTimeToInstant('2026-11-16', '09:00', TZ)).toISOString(), '2026-11-16T16:00:00.000Z');
  });

  test('keeps a class at 09:00 local the day after DST ends', () => {
    // DST ended in Denver on Sunday 2026-11-01.
    const [before, after] = classOccurrences([algebra], ['2026-10-30', '2026-11-02'], TZ);
    assert.equal(instantToIso(before.start, TZ), '2026-10-30T09:00:00-06:00');
    assert.equal(instantToIso(after.start, TZ), '2026-11-02T09:00:00-07:00');
  });

  test('only lists class meetings on class days inside the term', () => {
    const dates = datesBetween('2026-12-10', '2026-12-14'); // Thu..Mon, term ends Fri the 11th
    const found = classOccurrences([algebra], dates, TZ).map((c) => localDate(c.start, TZ));
    assert.deepEqual(found, ['2026-12-10', '2026-12-11']);
  });
});

describe('scheduler on the synthetic students', () => {
  for (const name of ['student-01', 'student-02', 'student-03', 'student-04']) {
    test(`${name}: valid schedule with no rule breaks`, () => {
      const student = loadStudent(name);
      const earliest = Math.min(...student.tasks.map((t) => Date.parse(t.createdAt)));
      const input = { ...student, now: new Date(earliest).toISOString() };
      const result = buildSchedule(input);

      ScheduleSchema.parse(result.schedule);
      assert.deepEqual(problems(input, result), []);
      assert.ok(result.schedule.blocks.length > 0, 'expected some sessions');
      assert.deepEqual(buildSchedule(input), result, 'same input must give the same schedule');

      // Every minute of every task is either placed or reported as unplaced.
      for (const t of student.tasks) {
        const placed = result.schedule.blocks.filter((b) => b.taskId === t.id).reduce((s, b) => s + minutes(b), 0);
        const missing = result.unplaced.filter((u) => u.taskId === t.id).reduce((s, u) => s + u.minutes, 0);
        assert.equal(placed + missing, t.estimatedMinutes ?? 60, `minutes for ${t.id}`);
      }
    });
  }
});

describe('scheduler rules', () => {
  const base = { classes: [algebra], commitments: [], preferences, now: monday8am };

  test('splits long tasks into equal sessions no longer than maxSessionMinutes', () => {
    const input = { ...base, tasks: [task('a', { estimatedMinutes: 200 })] };
    const { schedule } = buildSchedule(input);
    assert.deepEqual(schedule.blocks.map(minutes), [67, 67, 66]);
    assert.deepEqual(schedule.blocks.map((b) => [b.sessionIndex, b.sessionCount]), [[1, 3], [2, 3], [3, 3]]);
    assert.deepEqual(problems(input, { schedule }), []);
  });

  test('starts right after the class plus buffer, on the 5-minute grid', () => {
    const input = { ...base, now: '2026-11-16T09:12:00-07:00', tasks: [task('a', {})] };
    const [block] = buildSchedule(input).schedule.blocks;
    assert.equal(block.start, '2026-11-16T10:00:00-07:00'); // class ends 09:50 + 10 min buffer
  });

  test('uses the LLM split and ranking, and labels blocks as AI-generated', () => {
    const tasks = [task('a', { estimatedMinutes: 30 }), task('b', { estimatedMinutes: 30 })];
    const estimates = [
      { taskId: 'a', estimatedMinutes: 90, sessionMinutes: [45, 45], priorityRank: 2, rationale: 'x' },
      { taskId: 'b', estimatedMinutes: 60, sessionMinutes: [60], priorityRank: 1, rationale: 'x' },
    ];
    const { schedule } = buildSchedule({ ...base, now: '2026-11-16T10:00:00-07:00', tasks, estimates });
    // b is ranked first, so it gets the first slot. a's two 45s go on different days.
    assert.deepEqual(schedule.blocks.map((b) => [b.taskId, b.start.slice(5, 16), minutes(b)]),
      [['b', '11-16T10:00', 60], ['a', '11-16T11:10', 45], ['a', '11-17T08:00', 45]]);
    assert.ok(schedule.blocks.every((b) => b.aiGenerated && b.status === 'proposed'));
    assert.ok(buildSchedule({ ...base, tasks }).schedule.blocks.every((b) => !b.aiGenerated));
  });

  test('switches to deadline order when priority order would miss a deadline', () => {
    // Only Monday 08:00–09:00 is free before "urgent" is due, and "big" is ranked first.
    const tasks = [
      task('big', { estimatedMinutes: 50, splittable: false, dueAt: '2026-11-20T17:00:00-07:00' }),
      task('urgent', { estimatedMinutes: 50, splittable: false, dueAt: '2026-11-16T09:00:00-07:00' }),
    ];
    const estimates = [
      { taskId: 'big', estimatedMinutes: 50, sessionMinutes: [50], priorityRank: 1, rationale: 'x' },
      { taskId: 'urgent', estimatedMinutes: 50, sessionMinutes: [50], priorityRank: 2, rationale: 'x' },
    ];
    const result = buildSchedule({ ...base, tasks, estimates });
    assert.equal(result.unplaced.length, 0);
    assert.equal(result.schedule.blocks[0].taskId, 'urgent');
    assert.match(result.schedule.warnings.join('\n'), /moved ahead of their priority/);
  });

  test('cuts a session in half when it does not fit, but never below the minimum', () => {
    // Before Monday noon, free time is 08:00–08:50 and 10:00–12:00 (class 09:00–09:50, 10 min buffers).
    const due = '2026-11-16T12:00:00-07:00';
    // 160 → 80 + 80. One 80 fits at 10:00; the other is cut to 40 + 40.
    // One 40 fits at 08:00; the last 40 doesn't fit anywhere (11:30–12:00 is only 30).
    const fits = buildSchedule({ ...base, tasks: [task('a', { estimatedMinutes: 160, minSessionMinutes: 40, dueAt: due })] });
    assert.deepEqual(fits.schedule.blocks.map((b) => [b.start.slice(11, 16), minutes(b), b.sessionIndex]),
      [['08:00', 40, 1], ['10:00', 80, 2]]);
    assert.deepEqual(fits.unplaced, [{ taskId: 'a', minutes: 40, reason: 'no_time' }]);

    // With a 60-minute minimum, the second 80 can't be cut (40 < 60), so it stays unplaced.
    const strict = buildSchedule({ ...base, tasks: [task('a', { estimatedMinutes: 160, minSessionMinutes: 60, dueAt: due })] });
    assert.deepEqual(strict.schedule.blocks.map(minutes), [80]);
    assert.deepEqual(strict.unplaced, [{ taskId: 'a', minutes: 80, reason: 'no_time' }]);
  });

  test('reports past-due and unfittable work instead of breaking a rule', () => {
    const tasks = [
      task('late', { dueAt: '2026-11-15T17:00:00-07:00' }),
      // Longer than the 14-hour work day, and it can't be split.
      task('huge', { estimatedMinutes: 900, splittable: false }),
      task('done', { status: 'done' }),
    ];
    const result = buildSchedule({ ...base, tasks });
    assert.deepEqual(result.schedule.blocks, []);
    assert.deepEqual(result.unplaced, [
      { taskId: 'late', minutes: 60, reason: 'past_due' },
      { taskId: 'huge', minutes: 900, reason: 'no_time' },
    ]);
    assert.equal(result.schedule.warnings.length, 3); // past due, over max session, didn't fit
  });

  test('warns when a task that cannot be split is longer than the maximum session', () => {
    const { schedule } = buildSchedule({ ...base, tasks: [task('a', { estimatedMinutes: 150, splittable: false })] });
    assert.deepEqual(schedule.blocks.map(minutes), [150]);
    assert.match(schedule.warnings[0], /can't be split/);
  });

  test('assumes 60 minutes for a task with no estimate, and says so', () => {
    const { schedule } = buildSchedule({ ...base, tasks: [task('a', { estimatedMinutes: null })] });
    assert.equal(minutes(schedule.blocks[0]), 60);
    assert.match(schedule.warnings[0], /No time estimate/);
  });

  test('works around commitments', () => {
    const lunch = CommitmentSchema.parse({
      id: 'lunch', userId: 'u1', title: 'Lunch', kind: 'meal',
      startAt: '2026-11-16T08:00:00-07:00', endAt: '2026-11-16T08:45:00-07:00',
    });
    const input = { ...base, commitments: [lunch], tasks: [task('a', {})] };
    const result = buildSchedule(input);
    assert.equal(result.schedule.blocks[0].start, '2026-11-16T10:00:00-07:00');
    assert.deepEqual(problems(input, result), []);
  });

  test('keeps accepted sessions and never re-offers a rejected time', () => {
    const accepted = {
      id: 'acc', taskId: 'a', start: '2026-11-16T10:00:00-07:00', end: '2026-11-16T11:00:00-07:00',
      sessionIndex: 1, sessionCount: 2, status: 'accepted', aiGenerated: true,
    };
    // The user rejected b at Monday 08:00–08:45.
    const rejected = { ...accepted, id: 'rej', taskId: 'b', start: '2026-11-16T08:00:00-07:00', end: '2026-11-16T08:45:00-07:00', status: 'rejected' };
    // a needs 105 - 60 accepted = 45 more minutes.
    const tasks = [task('a', { estimatedMinutes: 105 }), task('b', { estimatedMinutes: 45 }), task('c', { estimatedMinutes: 45 })];
    const { schedule } = buildSchedule({ ...base, tasks, existingBlocks: [accepted, rejected] });
    const startOf = (id) => schedule.blocks.filter((block) => block.taskId === id).map((block) => block.start.slice(5, 16));

    const a = schedule.blocks.filter((block) => block.taskId === 'a');
    assert.deepEqual(a.map((block) => [block.sessionIndex, block.sessionCount, minutes(block)]), [[2, 2, 45]]);
    assert.deepEqual(startOf('a'), ['11-17T08:00']); // Monday already has a's accepted session
    assert.deepEqual(startOf('b'), ['11-16T11:10']); // not its rejected 08:00, and clear of the accepted block
    assert.deepEqual(startOf('c'), ['11-16T08:00']); // another task may still use that time
  });

  test('never splits below the minimum session length', () => {
    // 100 minutes with a 60-minute minimum: two 50s would break the minimum, so one 100 it is.
    const clash = buildSchedule({ ...base, tasks: [task('a', { estimatedMinutes: 100, minSessionMinutes: 60 })] });
    assert.deepEqual(clash.schedule.blocks.map(minutes), [100]);
    assert.match(clash.schedule.warnings[0], /shorter pieces would be under its 60-minute minimum/);

    const fine = buildSchedule({ ...base, tasks: [task('a', { estimatedMinutes: 200, minSessionMinutes: 60 })] });
    assert.deepEqual(fine.schedule.blocks.map(minutes), [67, 67, 66]);
  });

  test('plans a small leftover next to accepted work as a minimum-length session', () => {
    const accepted = {
      id: 'acc', taskId: 'a', start: '2026-11-16T10:00:00-07:00', end: '2026-11-16T11:50:00-07:00',
      sessionIndex: 1, sessionCount: 1, status: 'accepted', aiGenerated: false,
    };
    // 120 - 110 accepted = 10 left, below the default 30-minute minimum.
    const { schedule } = buildSchedule({ ...base, tasks: [task('a', { estimatedMinutes: 120 })], existingBlocks: [accepted] });
    assert.deepEqual(schedule.blocks.map(minutes), [30]);
  });

  test('numbers accepted and new sessions together in time order', () => {
    // The accepted session was "2 of 3" in an older plan and sits on Thursday.
    const accepted = {
      id: 'acc', taskId: 'a', start: '2026-11-19T10:00:00-07:00', end: '2026-11-19T11:00:00-07:00',
      sessionIndex: 2, sessionCount: 3, status: 'accepted', aiGenerated: false,
    };
    const result = buildSchedule({ ...base, tasks: [task('a', { estimatedMinutes: 180 })], existingBlocks: [accepted] });
    // 120 minutes left → two new 60s, on Monday and Tuesday, before the accepted Thursday one.
    assert.deepEqual(result.schedule.blocks.map((b) => [b.start.slice(5, 16), b.sessionIndex, b.sessionCount]),
      [['11-16T10:00', 1, 3], ['11-17T10:00', 2, 3]]);
    assert.deepEqual(result.renumbered, [{ id: 'acc', sessionIndex: 3, sessionCount: 3 }]);
  });

  test('ignores an LLM split that breaks the session limits', () => {
    const tasks = [task('a', { estimatedMinutes: 150 }), task('b', { estimatedMinutes: 120 })];
    const estimates = [
      // One piece over the 90-minute maximum, for a task that can be split.
      { taskId: 'a', estimatedMinutes: 150, sessionMinutes: [150], priorityRank: 1, rationale: 'x' },
      // A 20-minute piece, under the 30-minute default minimum.
      { taskId: 'b', estimatedMinutes: 120, sessionMinutes: [100, 20], priorityRank: 2, rationale: 'x' },
    ];
    const { schedule } = buildSchedule({ ...base, tasks, estimates });
    const lengths = (id) => schedule.blocks.filter((b) => b.taskId === id).map(minutes);
    assert.deepEqual(lengths('a'), [75, 75]);
    assert.deepEqual(lengths('b'), [60, 60]);
    assert.deepEqual(schedule.warnings, []);
  });

  test('plans only inside the planning window, so a far-off due date stays fast', () => {
    const tasks = [
      task('far', { dueAt: '2099-12-31T17:00:00-07:00' }),
      // Can't be split and longer than any work day, so it never fits.
      task('huge', { estimatedMinutes: 900, splittable: false, dueAt: '2099-12-31T17:00:00-07:00' }),
    ];
    const started = performance.now();
    const result = buildSchedule({ ...base, tasks });
    assert.ok(performance.now() - started < 1000, 'planning took too long');

    assert.deepEqual(result.schedule.blocks.map((b) => [b.taskId, b.start]), [['far', '2026-11-16T10:00:00-07:00']]);
    assert.deepEqual(result.unplaced, [{ taskId: 'huge', minutes: 900, reason: 'later' }]);
    assert.match(result.schedule.warnings.join('\n'), /due more than 8 weeks from now/);
  });

  test('renumbers accepted sessions of tasks that get nothing new', () => {
    const acceptedBlock = (id, taskId) => ({
      id, taskId, start: '2026-11-16T10:00:00-07:00', end: '2026-11-16T11:00:00-07:00',
      sessionIndex: 1, sessionCount: 2, status: 'accepted', aiGenerated: false,
    });
    const tasks = [
      task('done', { status: 'done' }),
      task('covered', { estimatedMinutes: 60 }), // the accepted hour covers it
    ];
    const result = buildSchedule({
      ...base, tasks, existingBlocks: [acceptedBlock('acc-done', 'done'), acceptedBlock('acc-covered', 'covered')],
    });
    assert.deepEqual(result.schedule.blocks, []);
    assert.deepEqual(result.renumbered, [
      { id: 'acc-done', sessionIndex: 1, sessionCount: 1 },
      { id: 'acc-covered', sessionIndex: 1, sessionCount: 1 },
    ]);
  });

  test('handles a work window that runs past midnight', () => {
    const owl = UserPreferencesSchema.parse({ userId: 'u1', timezone: TZ, dayStart: '20:00', dayEnd: '01:00' });
    const input = { ...base, preferences: owl, now: '2026-11-16T23:30:00-07:00',
      tasks: [task('a', { estimatedMinutes: 90, splittable: false })] };
    const result = buildSchedule(input);
    // 23:30–01:00 tonight is exactly 90 minutes.
    assert.equal(result.schedule.blocks[0].start, '2026-11-16T23:30:00-07:00');
    assert.equal(result.schedule.blocks[0].end, '2026-11-17T01:00:00-07:00');
    assert.deepEqual(problems(input, result), []);
  });
});
