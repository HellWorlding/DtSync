-- PR-08: 만료 업로드와 삭제 파일 정리.
-- DB 전이(만료·삭제 표식)와 Storage 객체 제거를 나눈다. 제거에 실패한 키는 행에 남아 다음 배치에서 다시 시도한다.
-- 정리 함수는 서비스 권한(service_role)만 실행한다.
alter table public.items
  add column deleted_at timestamptz,
  add column object_removed_at timestamptz,
  add column cleanup_attempts integer not null default 0,
  add column cleanup_next_at timestamptz,
  add column cleanup_error text;

update public.items set deleted_at = coalesce(deleted_at, now()), cleanup_next_at = now()
where state = 'deleted';

alter table public.items
  add constraint items_deleted_at check (state <> 'deleted' or deleted_at is not null);

create index items_pending_created on public.items (created_at) where state = 'pending';
create index items_cleanup_due on public.items (cleanup_next_at)
  where state = 'deleted' and kind = 'file' and object_removed_at is null;
create index items_deleted_markers on public.items (deleted_at) where state = 'deleted';

create or replace function public.delete_item(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid := auth.uid();
  v_state text;
begin
  if v_owner is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;

  select i.state into v_state
  from public.items i
  where i.id = p_id and i.owner_id = v_owner
  for update;

  if v_state is null then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;

  if v_state <> 'deleted' then
    update public.items
    set state = 'deleted', body = null, title = null, original_name = null,
        deleted_at = now(), cleanup_next_at = now()
    where id = p_id and owner_id = v_owner;

    if v_state = 'ready' then
      insert into public.inbox_versions (owner_id, revision)
      values (v_owner, 1)
      on conflict (owner_id) do update
        set revision = public.inbox_versions.revision + 1;
    end if;
  end if;
  return jsonb_build_object('id', p_id, 'state', 'deleted');
end;
$$;

-- 24시간 지난 pending을 만료한다. finish_file이 잡고 있는 행은 건너뛰고(SKIP LOCKED),
-- 먼저 잠근 쪽의 전이만 남는다. ready 행은 대상이 아니다.
create function public.cleanup_expire_pending(p_older_than interval default interval '24 hours', p_limit integer default 500)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  expired integer;
begin
  with picked as (
    select i.id from public.items i
    where i.state = 'pending' and i.created_at < now() - p_older_than
    order by i.created_at
    limit p_limit
    for update skip locked
  )
  update public.items i
  set state = 'deleted', original_name = null, title = null, deleted_at = now(), cleanup_next_at = now()
  from picked
  where i.id = picked.id and i.state = 'pending';
  get diagnostics expired = row_count;
  return expired;
end;
$$;

-- 제거할 삭제 파일을 소량씩 선점한다. 선점은 임대 시간 뒤 풀리므로 응답을 잃어도 다음 배치가 다시 가져간다.
-- 계속 실패하는 키는 시도 횟수에 따라 간격을 늘려(최대 1일) 다른 키를 막지 않는다.
create function public.cleanup_claim_deleted(p_limit integer default 50, p_lease interval default interval '10 minutes')
returns table (id uuid, object_key text, attempts integer)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  with picked as (
    select i.id from public.items i
    where i.state = 'deleted' and i.kind = 'file' and i.object_removed_at is null
      and coalesce(i.cleanup_next_at, '-infinity'::timestamptz) <= now()
    order by i.cleanup_next_at nulls first, i.id
    limit p_limit
    for update skip locked
  )
  update public.items i
  set cleanup_attempts = i.cleanup_attempts + 1,
      cleanup_next_at = now() + least(p_lease * power(2, least(i.cleanup_attempts, 8))::integer, interval '1 day')
  from picked
  where i.id = picked.id
  returning i.id, i.object_key, i.cleanup_attempts;
end;
$$;

-- Storage에서 실제로 사라진 키만 정리 완료로 표시한다.
create function public.cleanup_complete(p_keys text[])
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  completed integer;
begin
  update public.items i
  set object_removed_at = now(), cleanup_error = null
  where i.object_key = any(p_keys) and i.state = 'deleted' and i.object_removed_at is null
    and not exists (
      select 1 from storage.objects o where o.bucket_id = 'inbox-files' and o.name = i.object_key
    );
  get diagnostics completed = row_count;
  return completed;
end;
$$;

create function public.cleanup_fail(p_key text, p_error text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.items set cleanup_error = left(coalesce(p_error, 'unknown'), 500)
  where object_key = p_key and state = 'deleted' and object_removed_at is null;
$$;

-- 고아 객체 대조 위치. 사용자 역할에는 열지 않는다.
create table private.cleanup_cursor (
  name text primary key,
  position text not null default '',
  updated_at timestamptz not null default now()
);
revoke all on private.cleanup_cursor from public, anon, authenticated;

-- 버킷을 이름순으로 조금씩 훑어, 살아 있는 행이 없는 객체(늦게 끝난 업로드, 정리 뒤 다시 생긴 객체)를 돌려준다.
-- 유예 시간 안의 객체는 업로드 중일 수 있어 다음 바퀴에 다시 본다. 끝까지 훑으면 처음으로 돌아간다.
create function public.cleanup_scan_orphans(p_limit integer default 200, p_grace interval default interval '1 hour')
returns text[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  after_name text;
  last_name text;
  scanned integer;
  orphans text[];
begin
  insert into private.cleanup_cursor (name) values ('orphans') on conflict (name) do nothing;
  select position into after_name from private.cleanup_cursor where name = 'orphans' for update;

  with page as (
    select o.name, o.created_at from storage.objects o
    where o.bucket_id = 'inbox-files' and o.name > after_name
    order by o.name
    limit p_limit
  )
  select count(*), max(page.name),
         coalesce(array_agg(page.name order by page.name) filter (
           where page.created_at < now() - p_grace
             and not exists (
               select 1 from public.items i
               where i.object_key = page.name
                 and (i.state in ('pending', 'ready') or i.object_removed_at is null)
             )
         ), '{}')
  into scanned, last_name, orphans
  from page;

  update private.cleanup_cursor
  set position = case when scanned < p_limit then '' else last_name end, updated_at = now()
  where name = 'orphans';
  return orphans;
end;
$$;

-- 7일 지난 삭제 표식(요청 키 포함)을 지운다. 파일은 객체 제거가 끝난 경우에만 지운다.
create function public.cleanup_purge_markers(p_retention interval default interval '7 days', p_limit integer default 500)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  purged integer;
begin
  with picked as (
    select i.id from public.items i
    where i.state = 'deleted' and i.deleted_at < now() - p_retention
      and (i.kind = 'text' or i.object_removed_at is not null)
    order by i.deleted_at
    limit p_limit
    for update skip locked
  )
  delete from public.items i using picked where i.id = picked.id;
  get diagnostics purged = row_count;
  return purged;
end;
$$;

revoke all on function public.cleanup_expire_pending(interval, integer) from public, anon, authenticated;
revoke all on function public.cleanup_claim_deleted(integer, interval) from public, anon, authenticated;
revoke all on function public.cleanup_complete(text[]) from public, anon, authenticated;
revoke all on function public.cleanup_fail(text, text) from public, anon, authenticated;
revoke all on function public.cleanup_scan_orphans(integer, interval) from public, anon, authenticated;
revoke all on function public.cleanup_purge_markers(interval, integer) from public, anon, authenticated;
grant execute on function public.cleanup_expire_pending(interval, integer) to service_role;
grant execute on function public.cleanup_claim_deleted(integer, interval) to service_role;
grant execute on function public.cleanup_complete(text[]) to service_role;
grant execute on function public.cleanup_fail(text, text) to service_role;
grant execute on function public.cleanup_scan_orphans(integer, interval) to service_role;
grant execute on function public.cleanup_purge_markers(interval, integer) to service_role;
