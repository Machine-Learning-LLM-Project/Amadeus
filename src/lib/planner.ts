import {
  buildSchedule,
  commitmentFromRow,
  preferencesFromRow,
  scheduleBlockFromRow,
  scheduleBlockToInsert,
  UserPreferencesSchema,
  type UnplacedWork,
} from '@shared';
import { listClassMeetings, listTasks } from '@/lib/data';
import { supabase } from '@/lib/supabase';

export async function readPlanner() {
  const [tasks, classes, commitments, blocks, preferences] = await Promise.all([
    listTasks(), listClassMeetings(),
    supabase.from('commitments').select('*').throwOnError(),
    supabase.from('schedule_blocks').select('*').neq('status', 'rejected').throwOnError(),
    supabase.from('user_preferences').select('timezone').maybeSingle().throwOnError(),
  ]);
  const timezone = preferences.data?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = Date.now();
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(now);
  return { tasks, classes, commitments: commitments.data.map(commitmentFromRow),
    blocks: blocks.data.map(scheduleBlockFromRow), timezone, today, now };
}

export type Planner = Awaited<ReturnType<typeof readPlanner>>;

export async function decideBlock(id: string, status: 'accepted' | 'rejected') {
  // Only the first decision wins if the same proposal is open on two devices.
  const { data, error } = await supabase.from('schedule_blocks').update({ status })
    .eq('id', id).eq('status', 'proposed').select('id').maybeSingle();
  if (error) throw error;
  return data !== null;
}

export type PlanResult = { added: number; warnings: string[]; unplaced: UnplacedWork[] };

/**
 * Run the scheduler on the user's current data and save its sessions as proposals.
 * Accepted sessions stay as they are; old proposals are replaced; rejected times are not
 * offered again. Nothing is accepted for the user: each new session waits for accept/reject.
 */
export async function planSchedule(): Promise<PlanResult> {
  const [tasks, classes, commitments, blocks, preferences, session] = await Promise.all([
    listTasks(), listClassMeetings(),
    supabase.from('commitments').select('*').throwOnError(),
    supabase.from('schedule_blocks').select('*').throwOnError(),
    supabase.from('user_preferences').select('*').maybeSingle().throwOnError(),
    supabase.auth.getSession(),
  ]);
  const userId = session.data.session?.user.id;
  if (!userId) throw new Error('Sign in to plan your schedule.');
  const existingBlocks = blocks.data.map(scheduleBlockFromRow);

  const { schedule, unplaced, renumbered } = buildSchedule({
    tasks,
    classes,
    commitments: commitments.data.map(commitmentFromRow),
    preferences: preferences.data
      ? preferencesFromRow(preferences.data)
      : UserPreferencesSchema.parse({ userId, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    existingBlocks,
    now: new Date(),
  });

  // Save the new proposals first, then remove the old ones, so a failed save loses nothing.
  if (schedule.blocks.length > 0) {
    await supabase.from('schedule_blocks')
      .insert(schedule.blocks.map(({ id: _id, ...block }) => scheduleBlockToInsert(block)))
      .throwOnError();
  }
  const oldProposals = existingBlocks.filter(block => block.status === 'proposed').map(block => block.id);
  if (oldProposals.length > 0) {
    // Only rows still proposed: one accepted meanwhile on another device is kept.
    await supabase.from('schedule_blocks').delete()
      .in('id', oldProposals).eq('status', 'proposed').throwOnError();
  }
  // Keep "session N of M" labels on accepted sessions in step with the new proposals.
  await Promise.all(renumbered.map(({ id, sessionIndex, sessionCount }) =>
    supabase.from('schedule_blocks')
      .update({ session_index: sessionIndex, session_count: sessionCount })
      .eq('id', id).throwOnError()));
  return { added: schedule.blocks.length, warnings: schedule.warnings, unplaced };
}
