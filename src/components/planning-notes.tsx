import { Text, View } from 'react-native';

import type { Planner } from '@/lib/planner';
import type { PlanningEndpointResponse } from '@shared';
import { unplacedLabels } from '@/lib/planning-view';
import { s } from '@/components/record-list';

export function PlanningNotes({ response, data }: { response: PlanningEndpointResponse; data: Planner }) {
  if (response.status !== 'saved' || !response.workflow?.candidate || !response.explanation?.explanation) return null;
  const { workflow, explanation } = response;
  const candidate = workflow.candidate!;
  const notes = explanation.explanation!;
  return <View style={s.card}>
    <Text accessibilityRole="header" style={s.title}>{workflow.status === 'partial' ? 'Partial plan · outstanding work' : 'Complete plan'}</Text>
    <Text style={s.meta}>{candidate.estimation.mode === 'mock'
      ? 'Estimates: deterministic mock · new proposals use mock estimates'
      : 'Estimates: LLM · new proposals are AI-generated'}</Text>
    <Text style={s.meta}>Explanation: {explanation.source === 'llm' ? 'LLM-generated'
      : explanation.source === 'deterministic_fallback' ? 'deterministic fallback' : 'deterministic'}.</Text>
    <Text style={s.meta}>{notes.summary}</Text>
    <Text style={s.meta}>{notes.correctionSummary}</Text>
    {[...notes.tasks].sort((a, b) => b.outstandingMinutes - a.outstandingMinutes || a.priorityRank - b.priorityRank).map(task =>
      <View key={task.taskId} style={s.field}>
        <Text style={s.label}>{data.tasks.find(row => row.id === task.taskId)?.title ?? 'Task'} · Priority {task.priorityRank}</Text>
        <Text style={s.meta}>Estimated effort: {task.estimatedMinutes} min · Work to cover: {task.requiredMinutes} min</Text>
        <Text style={s.meta}>Accepted: {task.acceptedMinutes} min · Proposed: {task.proposedMinutes} min · Outstanding: {task.outstandingMinutes} min</Text>
        {task.reportedUnplacedMinutes > 0 && <Text style={s.meta}>Scheduler left {task.reportedUnplacedMinutes} min unplaced. {task.unplacedReason && unplacedLabels[task.unplacedReason]}</Text>}
        <Text style={s.meta}>{task.reason}</Text>
      </View>)}
    {candidate.schedule.warnings.map((warning, index) => <Text key={index} style={s.meta}>{warning}</Text>)}
    <Text style={s.meta}>Accepted time is reserved work, not completed work. New proposals need your acceptance.</Text>
  </View>;
}
