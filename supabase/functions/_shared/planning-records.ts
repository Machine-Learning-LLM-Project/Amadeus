import type { SupabaseClient } from '@supabase/supabase-js';

import {
  classMeetingFromRow, commitmentFromRow, preferencesFromRow, scheduleBlockFromRow, taskFromRow,
} from '../../../shared/db.ts';
import type { Database } from '../../../shared/database.types.ts';
import type { PlanningEndpointError as EndpointErrorCode } from '../../../shared/schemas/planning-endpoint.ts';

export type PlanningUserClient = Pick<SupabaseClient<Database>, 'auth' | 'from' | 'rpc'>;

export class PlanningEndpointError extends Error {
  constructor(readonly code: EndpointErrorCode, readonly httpStatus: number) { super(code); }
}

export async function loadPlanningRecords(client: PlanningUserClient, userId: string) {
  const [tasks, classes, commitments, blocks, preferences] = await Promise.all([
    client.from('tasks').select('*', { count: 'exact' }).order('id').limit(101),
    client.from('class_meetings').select('*', { count: 'exact' }).order('id').limit(201),
    client.from('commitments').select('*', { count: 'exact' }).order('id').limit(501),
    client.from('schedule_blocks').select('*', { count: 'exact' }).order('id').limit(501),
    client.from('user_preferences').select('*').maybeSingle(),
  ]);
  if ([tasks, classes, commitments, blocks, preferences].some(result => result.error)) {
    throw new PlanningEndpointError('database_unavailable', 503);
  }
  if (!preferences.data) throw new PlanningEndpointError('missing_preferences', 409);
  for (const [result, limit] of [[tasks, 100], [classes, 200], [commitments, 500], [blocks, 500]] as const) {
    if (!result.data || result.count === null) throw new PlanningEndpointError('database_unavailable', 503);
    if (result.count > limit) throw new PlanningEndpointError('record_limit', 422);
    if (result.data.length !== result.count || result.data.some(row => row.user_id !== userId)) {
      throw new PlanningEndpointError('invalid_records', 422);
    }
  }
  try {
    if (preferences.data.user_id !== userId) throw new Error('Invalid owner');
    return {
      tasks: tasks.data!.map(taskFromRow), classes: classes.data!.map(classMeetingFromRow),
      commitments: commitments.data!.map(commitmentFromRow), existingBlocks: blocks.data!.map(scheduleBlockFromRow),
      preferences: preferencesFromRow(preferences.data),
    };
  } catch { throw new PlanningEndpointError('invalid_records', 422); }
}

export type PlanningRecords = Awaited<ReturnType<typeof loadPlanningRecords>>;
