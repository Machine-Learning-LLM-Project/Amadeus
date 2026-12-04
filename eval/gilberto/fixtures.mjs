export const userId = '00000000-0000-4000-8000-000000000101';
export const planningTime = '2026-12-03T08:00:00-07:00';
const id = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
export function task(number, title, minutes, priority, extra = {}) {
  return { id: id(number), userId, title, description: null, course: 'Fictional university',
    dueAt: '2026-12-06T18:00:00-07:00', estimatedMinutes: minutes, splittable: true,
    minSessionMinutes: 30, priority, status: 'todo', source: 'synthetic', createdAt: planningTime, ...extra };
}
function commitment(number, title, startAt, endAt) { return { id: id(number), userId, title, kind: 'personal', startAt, endAt }; }
function meeting(number, name, days, startTime, endTime) {
  return { id: id(number), userId, name, location: 'Fictional campus', days, startTime, endTime,
    termStart: '2026-09-01', termEnd: '2026-12-18' };
}
export function profile(tasks) {
  return { authenticatedUserId: userId, tasks, classes: [], commitments: [], existingBlocks: [],
    preferences: { userId, timezone: 'America/Denver', dayStart: '08:00', dayEnd: '18:00', bufferMinutes: 10, maxSessionMinutes: 90 },
    now: planningTime, mode: 'mock', explanationMode: 'mock' };
}
export function assignedCases() {
  const ranked = [5, 3, 1, 4, 2].map((priority, index) => task(210 + index, `Priority ${priority} exercise`, 60, priority));
  const weekend = profile([task(240, 'Weekend homework', 120, 2)]);
  weekend.now = '2026-12-05T08:00:00-07:00';
  weekend.classes = [meeting(440, 'Saturday seminar', ['sat'], '13:00', '14:00')];
  weekend.commitments = [commitment(540, 'Saturday morning off', '2026-12-05T08:00:00-07:00', '2026-12-05T12:00:00-07:00'),
    commitment(541, 'Sunday off', '2026-12-06T08:00:00-07:00', '2026-12-06T18:00:00-07:00')];
  return [
    { name: 'G1', input: profile(ranked), criterion: 'All five tasks covered; stored priorities 1–5 start in that order.' },
    { name: 'G2', input: profile([task(220, 'Known-duration lab analysis', null, 2)]), expectedMinutes: { [id(220)]: 120 },
      criterion: 'Complete coverage and estimate within 30% of the independent 120-minute synthetic reference.' },
    { name: 'G3', input: profile([task(230, 'Unranked reading', 60, null), task(231, 'Ranked homework', 60, 2)]),
      criterion: 'Both tasks covered; null-priority task receives a unique valid rank after the explicitly ranked task.' },
    { name: 'G4', input: weekend, criterion: 'Complete coverage; no weekend class/commitment overlap, including Sunday off.' },
  ];
}
export function demonstration(name) {
  const tasks = [
    task(301, 'Programming project: graph search', 240, 1),
    task(302, 'Physics lab report', 180, 2, { dueAt: '2026-12-04T18:00:00-07:00' }),
    task(303, 'Calculus problem set', 120, 2, { dueAt: '2026-12-04T18:00:00-07:00' }),
    task(304, 'History source reading', 90, null),
    task(305, 'Algorithms exam preparation', 180, 1),
    task(306, 'Chemistry prelab quiz', 60, 3, { splittable: false }),
    task(307, 'Literature response', 90, 4),
    task(308, 'Statistics homework', 120, 3),
    task(309, 'Seminar presentation rehearsal', 60, 5, { splittable: false }),
  ];
  const input = profile(tasks);
  input.preferences.dayEnd = '20:00';
  input.classes = [meeting(401, 'Physics', ['tue', 'thu'], '09:30', '10:30'),
    meeting(402, 'Algorithms', ['mon', 'wed', 'fri'], '10:00', '11:00'),
    meeting(403, 'Saturday research seminar', ['sat'], '13:00', '14:00')];
  input.commitments = [commitment(501, 'Campus job', '2026-12-03T14:00:00-07:00', '2026-12-03T17:00:00-07:00'),
    commitment(502, 'Lab partner meeting', '2026-12-04T13:00:00-07:00', '2026-12-04T14:00:00-07:00'),
    commitment(503, 'Saturday morning off', '2026-12-05T08:00:00-07:00', '2026-12-05T11:00:00-07:00'),
    commitment(504, 'Sunday off', '2026-12-06T08:00:00-07:00', '2026-12-06T20:00:00-07:00')];
  input.existingBlocks = [{ id: id(601), taskId: tasks[0].id, start: planningTime, end: '2026-12-03T09:00:00-07:00',
    sessionIndex: 1, sessionCount: 1, status: 'accepted', aiGenerated: false }];
  if (name === 'overloaded-week') input.tasks = tasks.map(row => ({ ...row, dueAt: '2026-12-03T13:00:00-07:00' }));
  else if (name !== 'busy-week') throw new Error('Unknown demonstration');
  return input;
}
