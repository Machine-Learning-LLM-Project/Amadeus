-- Run against a LOCAL Supabase database after applying the migrations:
--   docker exec -i supabase_db_Amadeus psql -U postgres -v ON_ERROR_STOP=1 < supabase/tests/replace_proposals.sql
-- Synthetic users only. Everything is rolled back.
begin;
insert into auth.users(id) values
  ('00000000-0000-4000-8000-000000000101'),
  ('00000000-0000-4000-8000-000000000102');
insert into public.tasks(id, user_id, title, due_at, source) values
  ('00000000-0000-4000-8000-000000000201', '00000000-0000-4000-8000-000000000101',
   'Synthetic essay', now() + interval '5 days', 'synthetic'),
  ('00000000-0000-4000-8000-000000000202', '00000000-0000-4000-8000-000000000102',
   'Synthetic quiz', now() + interval '5 days', 'synthetic');
insert into public.schedule_blocks(id, user_id, task_id, start_at, end_at, session_index, session_count, status) values
  -- user A: two proposals
  ('00000000-0000-4000-8000-000000000301', '00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000201',
   now() + interval '1 day', now() + interval '1 day 1 hour', 1, 2, 'proposed'),
  ('00000000-0000-4000-8000-000000000302', '00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000201',
   now() + interval '2 days', now() + interval '2 days 1 hour', 2, 2, 'proposed'),
  -- user B: one proposal
  ('00000000-0000-4000-8000-000000000303', '00000000-0000-4000-8000-000000000102', '00000000-0000-4000-8000-000000000202',
   now() + interval '1 day', now() + interval '1 day 1 hour', 1, 1, 'proposed');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000101', true);
do $$
declare
  a_task constant uuid := '00000000-0000-4000-8000-000000000201';
  p1 constant uuid := '00000000-0000-4000-8000-000000000301';
  p2 constant uuid := '00000000-0000-4000-8000-000000000302';
  b_proposal constant uuid := '00000000-0000-4000-8000-000000000303';
  -- The caller asks for 'accepted'; the function must save it as 'proposed' anyway.
  one_block jsonb := jsonb_build_array(jsonb_build_object(
    'task_id', a_task, 'start_at', now() + interval '3 days', 'end_at', now() + interval '3 days 1 hour',
    'session_index', 1, 'session_count', 1, 'ai_generated', false, 'status', 'accepted'));
  new_id uuid;
begin
  -- 1. Stale snapshot: the app saw only p1, but p2 exists too. Refused, nothing changes.
  begin
    perform public.replace_proposals(array[p1], one_block, '[]');
    raise exception 'test: stale snapshot was saved';
  exception when raise_exception then
    if sqlerrm <> 'schedule_changed' then raise; end if;
  end;
  if (select count(*) from public.schedule_blocks where status = 'proposed') <> 2 then
    raise exception 'test: a refused call changed data';
  end if;

  -- 2. Normal replace: both old proposals go, the new one is saved as proposed.
  perform public.replace_proposals(array[p1, p2], one_block, '[]');
  if exists (select 1 from public.schedule_blocks where id in (p1, p2)) then
    raise exception 'test: old proposals were not deleted';
  end if;
  select id into new_id from public.schedule_blocks where status = 'proposed';
  if new_id is null or (select count(*) from public.schedule_blocks) <> 1 then
    raise exception 'test: expected exactly one new proposal';
  end if;

  -- 3. Accepted in the meantime: the snapshot still lists it as a proposal. Refused.
  update public.schedule_blocks set status = 'accepted' where id = new_id;
  begin
    perform public.replace_proposals(array[new_id], one_block, '[]');
    raise exception 'test: plan saved over a newly accepted session';
  exception when raise_exception then
    if sqlerrm <> 'schedule_changed' then raise; end if;
  end;

  -- 4. Renumbering: the accepted session becomes 2 of 2 next to a new proposal.
  perform public.replace_proposals('{}', one_block,
    jsonb_build_array(jsonb_build_object('id', new_id, 'session_index', 2, 'session_count', 2)));
  if (select (session_index, session_count) from public.schedule_blocks where id = new_id) <> (2, 2) then
    raise exception 'test: accepted session was not renumbered';
  end if;

  -- 5. Privacy: A can't delete B's proposal (it's invisible, so the count check refuses)...
  begin
    perform public.replace_proposals(array[b_proposal], '[]', '[]');
    raise exception 'test: replaced another user''s proposal';
  exception when raise_exception then
    if sqlerrm <> 'schedule_changed' then raise; end if;
  end;
  -- ...and can't add a block to B's task.
  begin
    perform public.replace_proposals(
      (select array_agg(id) from public.schedule_blocks where status = 'proposed'),
      jsonb_build_array(jsonb_build_object(
        'task_id', '00000000-0000-4000-8000-000000000202', 'start_at', now() + interval '4 days',
        'end_at', now() + interval '4 days 1 hour', 'session_index', 1, 'session_count', 1, 'ai_generated', false)),
      '[]');
    raise exception 'test: added a block to another user''s task';
  exception when foreign_key_violation or insufficient_privilege then null;
  end;
end;
$$;

reset role;
do $$
begin
  if not exists (select 1 from public.schedule_blocks where id = '00000000-0000-4000-8000-000000000303') then
    raise exception 'test: user B''s proposal is gone';
  end if;
  if has_function_privilege('anon', 'public.replace_proposals(uuid[],jsonb,jsonb)', 'execute') then
    raise exception 'test: signed-out users can call replace_proposals';
  end if;
  if not has_function_privilege('authenticated', 'public.replace_proposals(uuid[],jsonb,jsonb)', 'execute') then
    raise exception 'test: signed-in users cannot call replace_proposals';
  end if;
end;
$$;

select 'replace_proposals: all checks passed' as result;
rollback;
