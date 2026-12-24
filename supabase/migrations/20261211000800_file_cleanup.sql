-- Cleanup only claims deleted or expired objects. It never removes storage rows directly.
alter table public.items
  add column deleted_at timestamptz,
  add column cleanup_completed_at timestamptz;

update public.items set deleted_at = now() where state = 'deleted';

create function public.mark_item_deleted_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.state = 'deleted' and old.state <> 'deleted' then
    new.deleted_at := now();
  end if;
  return new;
end;
$$;
create trigger mark_item_deleted_at before update of state on public.items
  for each row execute function public.mark_item_deleted_at();
revoke all on function public.mark_item_deleted_at() from public, anon, authenticated;

create table public.file_cleanup_tasks (
  object_key text primary key,
  claim_id uuid,
  claim_until timestamptz,
  next_attempt_at timestamptz not null default now(),
  attempts integer not null default 0
);
alter table public.file_cleanup_tasks enable row level security;
revoke all on public.file_cleanup_tasks from public, anon, authenticated;

create function public.claim_file_cleanup(p_limit integer default 50)
returns table(object_key text, claim_id uuid)
language plpgsql security definer set search_path = '' as $$
begin
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception using errcode = '22023', message = 'INVALID_LIMIT';
  end if;

  -- The same row lock serializes expiry with finish_file's pending-to-ready transition.
  with expired as (
    select i.id from public.items i
    where i.kind = 'file' and i.state = 'pending'
      and i.created_at < now() - interval '24 hours'
    order by i.created_at for update skip locked limit p_limit
  )
  update public.items i set state = 'deleted', original_name = null, title = null
  from expired where i.id = expired.id and i.state = 'pending';

  -- A late object upload after a previous successful removal is queued again.
  insert into public.file_cleanup_tasks (object_key)
  select i.object_key from public.items i
  where i.kind = 'file' and i.state = 'deleted' and i.object_key is not null
    and not exists (select 1 from public.file_cleanup_tasks t where t.object_key = i.object_key)
    and (i.cleanup_completed_at is null or exists (
      select 1 from storage.objects o where o.bucket_id = 'inbox-files' and o.name = i.object_key
    ))
  order by i.deleted_at, i.id limit p_limit
  on conflict on constraint file_cleanup_tasks_pkey do nothing;

  -- Objects without any reservation become eligible only after a grace period.
  insert into public.file_cleanup_tasks (object_key)
  select o.name from storage.objects o
  where o.bucket_id = 'inbox-files' and o.created_at < now() - interval '24 hours'
    and not exists (select 1 from public.items i where i.object_key = o.name)
    and not exists (select 1 from public.file_cleanup_tasks t where t.object_key = o.name)
  order by o.created_at, o.name limit p_limit
  on conflict on constraint file_cleanup_tasks_pkey do nothing;

  -- Retain idempotency tombstones for at least seven days after deletion.
  with removable as (
    select i.id from public.items i
    where i.state = 'deleted' and i.deleted_at < now() - interval '7 days'
      and (i.kind = 'text' or (i.cleanup_completed_at is not null
        and not exists (select 1 from storage.objects o where o.bucket_id = 'inbox-files' and o.name = i.object_key)
        and not exists (select 1 from public.file_cleanup_tasks t where t.object_key = i.object_key)))
    order by i.deleted_at for update skip locked limit p_limit
  )
  delete from public.items i using removable r where i.id = r.id;

  return query
  with candidates as (
    select t.object_key from public.file_cleanup_tasks t
    where t.next_attempt_at <= now() and (t.claim_until is null or t.claim_until < now())
    order by t.next_attempt_at, t.object_key for update skip locked limit p_limit
  )
  update public.file_cleanup_tasks t
  set claim_id = gen_random_uuid(), claim_until = now() + interval '5 minutes'
  from candidates c where t.object_key = c.object_key
  returning t.object_key, t.claim_id;
end;
$$;

create function public.finish_file_cleanup(p_object_key text, p_claim_id uuid, p_success boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_object_key is null or p_claim_id is null or p_success is null then
    raise exception using errcode = '22023', message = 'INVALID_CLEANUP_RESULT';
  end if;
  perform 1 from public.file_cleanup_tasks t
  where t.object_key = p_object_key and t.claim_id = p_claim_id
  for update;
  if not found then return false; end if;
  if p_success then
    update public.items i set cleanup_completed_at = now()
    where i.kind = 'file' and i.state = 'deleted' and i.object_key = p_object_key;
    delete from public.file_cleanup_tasks t where t.object_key = p_object_key;
  else
    update public.file_cleanup_tasks t
    set claim_id = null, claim_until = null, attempts = attempts + 1,
        next_attempt_at = now() + make_interval(secs => least(3600, 60 * (attempts + 1)))
    where t.object_key = p_object_key;
  end if;
  return true;
end;
$$;

revoke all on function public.claim_file_cleanup(integer) from public, anon, authenticated;
revoke all on function public.finish_file_cleanup(text, uuid, boolean) from public, anon, authenticated;
grant execute on function public.claim_file_cleanup(integer) to service_role;
grant execute on function public.finish_file_cleanup(text, uuid, boolean) to service_role;
