-- PR-25: 복구한 뒤에도 탈퇴가 다시 적용되게 하는 삭제 장부.
-- 백업을 되돌리면 그 뒤에 지운 계정이 되살아난다. 그래서 탈퇴할 때 계정 ID의 해시만 장부에 남기고,
-- 복구한 뒤 운영자가 장부를 다시 적용(replay_erasures)하면 되살아난 계정을 같은 방식으로 다시 지운다.
-- 장부는 계정 ID 자체를 두지 않는다. 해시는 복구한 DB에 그 계정이 있을 때만 다시 짝지을 수 있다.
-- 장부도 DB 안에 있으므로, 운영자는 export_erasure_ledger 결과를 백업과 따로 보관한다(ops/restore-check.md).

create table private.erasure_ledger (
  subject_hash text primary key check (subject_hash ~ '^[0-9a-f]{64}$'),
  requested_at timestamptz not null default now()
);
revoke all on private.erasure_ledger from public, anon, authenticated;

create function private.erasure_subject(p_user uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select encode(sha256(convert_to('dtsync-erasure:' || p_user::text, 'UTF8')), 'hex');
$$;
revoke all on function private.erasure_subject(uuid) from public, anon, authenticated;

-- 계정 하나를 지운다. 원본 키를 대기열에 넣고 auth.users를 지워 모든 행을 연쇄로 지운다. 지운 원본 수를 돌려준다.
create function private.erase_account(p_user uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_count integer;
begin
  -- 업로드 예약(begin_file)과 받기 허가는 같은 잠금을 잡는다. 키를 모으는 동안 새 파일 행이 생기지 않는다.
  perform private.usage_lock(p_user);
  insert into private.erasures default values returning id into v_id;
  insert into private.erasure_objects (object_key, erasure_id)
  select keys.object_key, v_id
  from (
    select i.object_key from public.items i
    where i.owner_id = p_user and i.object_key is not null and i.object_removed_at is null
    union
    -- 행이 없는 이 계정 경로의 객체(늦게 끝난 업로드 등)도 함께 지운다.
    select o.name from storage.objects o
    where o.bucket_id = 'inbox-files' and starts_with(o.name, p_user::text || '/')
  ) keys
  on conflict (object_key) do nothing;
  get diagnostics v_count = row_count;
  update private.erasures
  set object_count = v_count, finished_at = case when v_count = 0 then now() end
  where id = v_id;

  insert into private.erasure_ledger (subject_hash) values (private.erasure_subject(p_user))
  on conflict (subject_hash) do nothing;
  delete from auth.users where id = p_user;
  return v_count;
end;
$$;
revoke all on function private.erase_account(uuid) from public, anon, authenticated;

create or replace function public.erase_my_account()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  v_count integer;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  -- 다른 세션에서 이미 지운 계정이다(남은 액세스 토큰).
  if not exists (select 1 from auth.users where id = actor) then
    raise exception using errcode = '28000', message = 'ACCOUNT_CLOSED';
  end if;
  if not private.signed_in_within(interval '10 minutes') then
    raise exception using errcode = '42501', message = 'REAUTH_REQUIRED';
  end if;
  v_count := private.erase_account(actor);
  return jsonb_build_object('objects', v_count, 'requested_at', now());
end;
$$;

-- 장부를 내보낸다. 운영자가 백업과 다른 곳에 보관한다.
create function public.export_erasure_ledger(p_since timestamptz default '-infinity')
returns table (subject_hash text, requested_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select l.subject_hash, l.requested_at from private.erasure_ledger l
  where l.requested_at >= p_since
  order by l.requested_at, l.subject_hash;
$$;

-- 복구한 뒤 장부를 다시 적용한다. 되살아난 계정을 지우고, 받은 해시는 장부에 다시 적는다.
-- 이미 없는 계정은 건너뛰므로 여러 번 불러도 같다. 다시 지운 계정 수를 돌려준다.
create function public.replay_erasures(p_subject_hashes text[])
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
  v_count integer := 0;
begin
  if exists (select 1 from unnest(coalesce(p_subject_hashes, '{}')) h where h is null or h !~ '^[0-9a-f]{64}$') then
    raise exception using errcode = '22023', message = 'INVALID_LEDGER';
  end if;
  insert into private.erasure_ledger (subject_hash)
  select distinct h from unnest(p_subject_hashes) h
  on conflict (subject_hash) do nothing;
  for v_user in
    select u.id from auth.users u
    where private.erasure_subject(u.id) = any (p_subject_hashes)
    order by u.id
  loop
    perform private.erase_account(v_user);
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

revoke all on function public.export_erasure_ledger(timestamptz) from public, anon, authenticated;
revoke all on function public.replay_erasures(text[]) from public, anon, authenticated;
grant execute on function public.export_erasure_ledger(timestamptz) to service_role;
grant execute on function public.replay_erasures(text[]) to service_role;
