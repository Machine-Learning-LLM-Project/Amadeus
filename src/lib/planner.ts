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
  try {
    return await planOnce();
  } catch (error) {
    // The schedule changed while we were planning (e.g. accepted on another device).
    // Plan once more from fresh data.
    if (isScheduleChanged(error)) return planOnce();
    throw error;
  }
}

async function planOnce(): Promise<PlanResult> {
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

  // One transaction on the server: delete the old proposals, save the new ones, renumber
  // accepted sessions. It refuses if the proposals we read have changed since.
  await supabase.rpc('replace_proposals', {
    p_expected_ids: existingBlocks.filter(block => block.status === 'proposed').map(block => block.id),
    p_blocks: schedule.blocks.map(({ id: _id, ...block }) => scheduleBlockToInsert(block)),
    p_renumbered: renumbered.map(({ id, sessionIndex, sessionCount }) =>
      ({ id, session_index: sessionIndex, session_count: sessionCount })),
  }).throwOnError();
  return { added: schedule.blocks.length, warnings: schedule.warnings, unplaced };
}

/** The error replace_proposals raises when the user's proposals changed after we read them. */
function isScheduleChanged(error: unknown) {
  return error instanceof Error && error.message === 'schedule_changed';
}
