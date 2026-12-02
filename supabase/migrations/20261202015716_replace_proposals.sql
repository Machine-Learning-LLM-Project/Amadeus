-- "Plan my week" replaces the user's proposed schedule blocks with a new set. Doing the
-- delete, insert, and renumbering in one transaction means a failure can't leave old and
-- new proposals side by side.
--
-- The app builds the plan from a snapshot of the user's blocks and passes the ids of the
-- proposals it saw. If any of them was accepted or rejected since, or another plan was
-- saved in the meantime, the function raises 'schedule_changed' and saves nothing. The app
-- then plans again from fresh data.
--
-- security invoker: runs as the signed-in user, so RLS still limits every statement to
-- their own rows, and user_id defaults to auth.uid() on insert.
create function public.replace_proposals(
  p_expected_ids uuid[],
  p_blocks jsonb,
  p_renumbered jsonb
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  deleted_count integer;
begin
  -- One plan at a time per user: a second call waits here until the first one commits.
  perform pg_advisory_xact_lock(hashtext('replace_proposals:' || auth.uid()::text));

  -- A proposal the app didn't see means another plan was saved after its snapshot.
  if exists (
    select 1 from public.schedule_blocks
    where status = 'proposed' and not (id = any (p_expected_ids))
  ) then
    raise exception 'schedule_changed';
  end if;

  delete from public.schedule_blocks
  where id = any (p_expected_ids) and status = 'proposed';
  get diagnostics deleted_count = row_count;
  -- Fewer rows than expected: one was accepted or rejected after the snapshot.
  if deleted_count <> coalesce(cardinality(p_expected_ids), 0) then
    raise exception 'schedule_changed';
  end if;

  -- New blocks are always saved as proposals. Only the user can accept them.
  insert into public.schedule_blocks
    (task_id, start_at, end_at, session_index, session_count, status, ai_generated)
  select b.task_id, b.start_at, b.end_at, b.session_index, b.session_count, 'proposed', b.ai_generated
  from jsonb_to_recordset(coalesce(p_blocks, '[]'::jsonb)) as b(
    task_id uuid, start_at timestamptz, end_at timestamptz,
    session_index integer, session_count integer, ai_generated boolean
  );

  -- Keep "session N of M" on accepted sessions in step with the new proposals.
  update public.schedule_blocks as s
  set session_index = r.session_index, session_count = r.session_count
  from jsonb_to_recordset(coalesce(p_renumbered, '[]'::jsonb)) as r(
    id uuid, session_index integer, session_count integer
  )
  where s.id = r.id and s.status = 'accepted';
end;
$$;

-- Signed-in users only. Supabase grants EXECUTE on new public functions to anon by default.
revoke all on function public.replace_proposals(uuid[], jsonb, jsonb) from public, anon;
grant execute on function public.replace_proposals(uuid[], jsonb, jsonb) to authenticated;
