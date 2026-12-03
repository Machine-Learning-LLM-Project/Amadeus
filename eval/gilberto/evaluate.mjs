import { PlanningResultSchema } from '../../shared/schemas/planning-endpoint.ts';
import { projectScheduleBlocks } from '../../shared/schemas/planning.ts';
import { MemoryUsageStore } from '../bayasaa/memory-usage-store.ts';
import { planAndExplainSchedule } from '../../supabase/functions/_shared/planning-service.ts';

/** Independent calendar assertions use fixed Denver fixtures, outside DST transitions. */
export function calendarViolations(input, blocks) {
  const errors = [];
  const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const overlap = (a, b, c, d) => Date.parse(a) < Date.parse(d) && Date.parse(c) < Date.parse(b);
  const local = value => new Intl.DateTimeFormat('sv-SE', { timeZone: input.preferences.timezone,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value));
  for (const block of blocks) {
    const from = local(block.start), until = local(block.end), date = from.slice(0, 10);
    if (from.slice(0, 10) !== until.slice(0, 10) || from.slice(11) < input.preferences.dayStart || until.slice(11) > input.preferences.dayEnd) errors.push('hours');
    const task = input.tasks.find(task => task.id === block.taskId);
    const minutes = (Date.parse(block.end) - Date.parse(block.start)) / 60000;
    if (!task || Date.parse(block.end) > Date.parse(task.dueAt)) errors.push('deadline/reference');
    if (minutes > input.preferences.maxSessionMinutes || minutes < (task?.minSessionMinutes ?? 25)) errors.push('session length');
    if (Date.parse(block.start) < Date.parse(input.now)) errors.push('past placement');
    for (const commitment of input.commitments) if (overlap(block.start, block.end, commitment.startAt, commitment.endAt)) errors.push('commitment');
    const weekday = weekdays[new Date(date + 'T12:00:00Z').getUTCDay()];
    for (const meeting of input.classes) if (meeting.termStart <= date && date <= meeting.termEnd && meeting.days.includes(weekday) &&
      overlap(block.start, block.end, `${date}T${meeting.startTime}:00-07:00`, `${date}T${meeting.endTime}:00-07:00`)) errors.push('class');
  }
  blocks.forEach((block, index) => blocks.slice(index + 1).forEach(other => {
    if (overlap(block.start, block.end, other.start, other.end)) errors.push('overlap');
  }));
  return errors;
}

export async function evaluateCase(spec, simulated = false) {
  if (simulated && spec.name !== 'G2') throw new Error('Scripted provider is defined only for G2');
  const store = new MemoryUsageStore();
  let generations = 0;
  const provider = simulated ? { prices: { input: 0.1, output: 0.5 }, pricingVerified: true,
    inputTokenUpperBound: async () => 100, invoke: async () => {
      generations++;
      return { inputTokens: 50, outputTokens: 50, output: { estimates: spec.input.tasks.map((task, index) => ({
        taskId: task.id, estimatedMinutes: spec.expectedMinutes?.[task.id] ?? task.estimatedMinutes ?? 60,
        sessionMinutes: [60, 60], priorityRank: index + 1,
        rationale: 'Scripted synthetic output, not an accuracy prediction.',
      })) } };
    } } : undefined;
  const result = await planAndExplainSchedule({ ...structuredClone(spec.input), mode: simulated ? 'live' : 'mock',
    explanationMode: 'mock', store, provider });
  const structured = PlanningResultSchema.safeParse(result).success;
  const workflow = result.workflow, candidate = workflow.candidate;
  const rows = workflow.coverage?.tasks ?? [];
  const sum = field => rows.reduce((total, row) => total + row[field], 0);
  const required = sum('requiredMinutes'), outstanding = sum('missingMinutes');
  const blocks = candidate ? projectScheduleBlocks(candidate.schedule.blocks, candidate.acceptedBlocks, candidate.renumbered) : [];
  const independent = calendarViolations(spec.input, blocks);
  const accuracy = Object.entries(spec.expectedMinutes ?? {}).map(([id, expected]) => {
    const estimate = candidate?.estimation.estimates.find(row => row.taskId === id)?.estimatedMinutes ?? null;
    return { taskId: id, expected, estimate, relativeError: estimate === null ? null : Math.abs(estimate - expected) / expected,
      withinTolerance: estimate !== null && Math.abs(estimate - expected) / expected <= 0.3 };
  });
  let condition = true;
  if (spec.name === 'G1') {
    const order = [...spec.input.tasks].sort((a, b) => a.priority - b.priority);
    const starts = order.map(task => Math.min(...blocks.filter(block => block.taskId === task.id).map(block => Date.parse(block.start))));
    condition = starts.every((start, index) => Number.isFinite(start) && (index === 0 || starts[index - 1] < start));
  }
  if (spec.name === 'G3') {
    const nullTask = spec.input.tasks.find(task => task.priority === null);
    condition = (candidate?.estimation.estimates.find(row => row.taskId === nullTask.id)?.priorityRank ?? 0) === 2;
  }
  const partialExpected = spec.name === 'overloaded-week';
  const acceptedPreserved = candidate ? JSON.stringify(candidate.acceptedBlocks) ===
    JSON.stringify(spec.input.existingBlocks.filter(block => block.status === 'accepted')) : false;
  const success = structured && candidate?.checkResult.ok === true && independent.length === 0 &&
    acceptedPreserved && accuracy.every(row => row.withinTolerance) && condition &&
    (partialExpected ? workflow.status === 'partial' && outstanding > 0 && sum('proposedMinutes') > 0 : workflow.status === 'complete' && outstanding === 0 && workflow.coverage.complete);
  return { name: spec.name, evaluation: simulated ? 'simulated live provider' : 'deterministic mock', criterion: spec.criterion,
    success, structured, status: workflow.status, checkerValid: candidate?.checkResult.ok ?? false,
    checkerViolations: candidate?.checkResult.violations ?? [], independentViolations: independent,
    required, accepted: sum('acceptedMinutes'), proposed: sum('proposedMinutes'), outstanding,
    coverage: rows, scheduleBlocks: blocks, unplaced: candidate?.unplaced ?? [], warnings: candidate?.schedule.warnings ?? [],
    coveragePercent: required ? 100 * (required - outstanding) / required : 0,
    reportedUnplaced: sum('reportedUnplacedMinutes'), accuracy, attempts: workflow.history.length,
    termination: workflow.termination, selectedAttempt: workflow.selectedAttempt,
    estimates: candidate?.estimation.estimates ?? [], proposalCount: candidate?.schedule.blocks.length ?? 0,
    estimationSource: candidate?.estimation.source ?? null, explanationSource: result.explanation.source,
    acceptedPreserved, corrections: workflow.history.map(entry => ({ attempt: entry.attempt, status: entry.status,
      outstanding: entry.status === 'checked' ? entry.coverage.tasks.reduce((sum, row) => sum + row.missingMinutes, 0) : null })),
    generations, accountingRows: store.rows.size, reservations: store.reservations.size,
    simulatedCostUsd: [...store.rows.values()].reduce((sum, row) => sum + row.costUsd, 0) };
}
