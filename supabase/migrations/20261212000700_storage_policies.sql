-- PR-05: 비공개 버킷과 객체 정책.
-- 소유자는 자기 pending 항목의 예약 경로에만 새 객체를 만들 수 있고, ready 항목만 읽을 수 있다.
-- 갱신·삭제 정책이 없으므로 확정한 객체를 덮어쓰거나(upsert) 지울 수 없다. 정리는 PR-08에서 서비스 권한으로 한다.
insert into storage.buckets (id, name, public, file_size_limit)
values ('inbox-files', 'inbox-files', false, 20971520)
on conflict (id) do update
  set public = false, file_size_limit = excluded.file_size_limit;

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

-- RLS 정책 안에서 pending 행을 보려면 정의자 권한이 필요하다(items는 ready 행만 공개).
create function private.can_create_file_object(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.items i
    where i.object_key = p_name
      and i.owner_id = (select auth.uid())
      and i.kind = 'file'
      and i.state = 'pending'
  );
$$;

create function private.can_read_file_object(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.items i
    where i.object_key = p_name
      and i.owner_id = (select auth.uid())
      and i.kind = 'file'
      and i.state = 'ready'
  );
$$;

revoke all on function private.can_create_file_object(text) from public, anon;
revoke all on function private.can_read_file_object(text) from public, anon;
grant execute on function private.can_create_file_object(text) to authenticated;
grant execute on function private.can_read_file_object(text) to authenticated;

create policy inbox_files_insert_pending on storage.objects for insert to authenticated
  with check (
    bucket_id = 'inbox-files'
    and owner_id = (select auth.uid())::text
    and private.can_create_file_object(name)
  );

create policy inbox_files_select_ready on storage.objects for select to authenticated
  using (
    bucket_id = 'inbox-files'
    and private.can_read_file_object(name)
  );
