-- Synthetic metadata only; Storage contents are never removed by this SQL test.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(1);
insert into auth.users (id, email) values ('80000000-0000-4000-8000-000000000001', 'cleanup@example.test');
select set_config('request.jwt.claim.sub', '80000000-0000-4000-8000-000000000001', true);
set local role authenticated;
select public.begin_file('81000000-0000-4000-8000-000000000001', repeat('A', 40), 32, auth.uid());
select public.begin_file('81000000-0000-4000-8000-000000000002', repeat('A', 40), 32, auth.uid());
reset role;
update public.items set created_at = now() - interval '25 hours'
where request_id = '81000000-0000-4000-8000-000000000001';
set local role service_role;
do $$
declare task record; again record;
begin
  select * into task from public.claim_file_cleanup(10);
  if task.object_key is null or task.claim_id is null then raise exception 'expired item not claimed'; end if;
  if not public.finish_file_cleanup(task.object_key, task.claim_id, false) then raise exception 'retry not recorded'; end if;
  if exists (select 1 from public.claim_file_cleanup(10)) then raise exception 'failed task immediately reclaimed'; end if;
end $$;
reset role;
do $$
begin
  -- Expiry erases the metadata envelope just as an explicit delete does.
  if not exists (
    select 1 from public.items
    where request_id = '81000000-0000-4000-8000-000000000001' and state = 'deleted'
      and enc_meta is null and deleted_at is not null and object_key is not null
  ) then
    raise exception 'expired item kept its metadata envelope';
  end if;
  if not exists (
    select 1 from public.items
    where request_id = '81000000-0000-4000-8000-000000000002' and state = 'pending' and enc_meta is not null
  ) then
    raise exception 'a fresh reservation was expired';
  end if;
end $$;
update public.file_cleanup_tasks set next_attempt_at = now() - interval '1 second';
set local role service_role;
do $$
declare task record;
begin
  select * into task from public.claim_file_cleanup(10);
  if task.object_key is null then raise exception 'failed task not retried'; end if;
  if not public.finish_file_cleanup(task.object_key, task.claim_id, true) then raise exception 'completion failed'; end if;
end $$;
reset role;
do $$
begin
  if not exists (select 1 from public.items where request_id = '81000000-0000-4000-8000-000000000001' and state = 'deleted' and cleanup_completed_at is not null and enc_meta is null)
  then raise exception 'expired item not marked cleaned'; end if;
  if exists (
    select 1 from public.file_cleanup_tasks t join public.items i on i.object_key = t.object_key
    where i.request_id = '81000000-0000-4000-8000-000000000001'
  ) then raise exception 'completed task was not removed'; end if;
end $$;
select pass('file cleanup assertions passed');
select * from finish();
rollback;
