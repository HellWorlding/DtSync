-- PR-24: 탈퇴와 사용자 데이터 삭제.
-- 본인이 방금 다시 로그인한 세션에서만 계정을 지운다. 한 트랜잭션에서 지울 Storage 키를 따로 적어 두고
-- auth.users 행을 지워, 계정의 모든 행(항목·기기·작업·알람·확장 연결·설명·사용량)을 연쇄로 지운다.
-- 이미 열려 있던 다른 세션의 액세스 토큰은 만료 전까지 남지만, 읽을 행이 없고 새 행은 계정 외래 키에 막힌다.
-- Storage 원본은 정리 작업(cleanup-storage)이 적어 둔 키를 지우고, 이미 없는 키는 완료로 본다.

-- 삭제 의뢰. 누구의 의뢰인지는 남기지 않는다(키에 계정 ID가 들어 있지만 객체를 지우면 키 행도 지운다).
create table private.erasures (
  id uuid primary key default gen_random_uuid(),
  requested_at timestamptz not null default now(),
  object_count integer not null default 0,
  finished_at timestamptz
);

-- 지울 Storage 객체. 지운 것을 확인한 키는 행을 지운다.
create table private.erasure_objects (
  object_key text primary key,
  erasure_id uuid not null references private.erasures (id) on delete cascade,
  attempts integer not null default 0,
  next_at timestamptz not null default now(),
  error text
);
create index erasure_objects_due on private.erasure_objects (next_at);
create index erasure_objects_erasure on private.erasure_objects (erasure_id);

revoke all on private.erasures, private.erasure_objects from public, anon, authenticated;

-- 이 요청의 토큰이 p_max_age 안에 로그인(비밀번호 등)으로 만든 세션인지. 토큰을 새로 고쳐도 amr 시각은 그대로다.
create function private.signed_in_within(p_max_age interval)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce((
    select max((m ->> 'timestamp')::double precision)
    from jsonb_array_elements(case when jsonb_typeof(c -> 'amr') = 'array' then c -> 'amr' else '[]'::jsonb end) m
    where jsonb_typeof(m -> 'timestamp') = 'number'
  ) >= extract(epoch from now() - p_max_age), false)
  from (select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb as c) claims;
$$;
revoke all on function private.signed_in_within(interval) from public, anon, authenticated;

create function public.erase_my_account()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  v_id uuid;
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
  -- 업로드 예약(begin_file)과 받기 허가는 같은 잠금을 잡는다. 키를 모으는 동안 새 파일 행이 생기지 않는다.
  perform private.usage_lock(actor);

  insert into private.erasures default values returning id into v_id;
  insert into private.erasure_objects (object_key, erasure_id)
  select keys.object_key, v_id
  from (
    select i.object_key from public.items i
    where i.owner_id = actor and i.object_key is not null and i.object_removed_at is null
    union
    -- 행이 없는 이 계정 경로의 객체(늦게 끝난 업로드 등)도 함께 지운다.
    select o.name from storage.objects o
    where o.bucket_id = 'inbox-files' and starts_with(o.name, actor::text || '/')
  ) keys
  on conflict (object_key) do nothing;
  get diagnostics v_count = row_count;
  update private.erasures
  set object_count = v_count, finished_at = case when v_count = 0 then now() end
  where id = v_id;

  delete from auth.users where id = actor;
  return jsonb_build_object('objects', v_count, 'requested_at', now());
end;
$$;

revoke all on function public.erase_my_account() from public, anon;
grant execute on function public.erase_my_account() to authenticated;

-- 정리 작업: 지울 키를 소량씩 선점한다. 선점은 임대 시간 뒤 풀리고, 실패가 이어지면 간격을 늘린다(최대 1일).
create function public.cleanup_claim_erased(p_limit integer default 50, p_lease interval default interval '10 minutes')
returns table (object_key text, attempts integer)
language sql
security definer
set search_path = ''
as $$
  with picked as (
    select e.object_key as key from private.erasure_objects e
    where e.next_at <= now()
    order by e.next_at, e.object_key
    limit p_limit
    for update skip locked
  )
  update private.erasure_objects e
  set attempts = e.attempts + 1,
      next_at = now() + least(p_lease * power(2, least(e.attempts, 8))::integer, interval '1 day')
  from picked
  where e.object_key = picked.key
  returning e.object_key, e.attempts;
$$;

-- Storage에서 사라진 것을 확인한 키만 지우고, 남은 키가 없는 의뢰는 끝난 것으로 표시한다.
create function public.cleanup_complete_erased(p_keys text[])
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  completed integer;
begin
  delete from private.erasure_objects e
  where e.object_key = any(p_keys)
    and not exists (select 1 from storage.objects o where o.bucket_id = 'inbox-files' and o.name = e.object_key);
  get diagnostics completed = row_count;
  update private.erasures r set finished_at = now()
  where r.finished_at is null
    and not exists (select 1 from private.erasure_objects e where e.erasure_id = r.id);
  return completed;
end;
$$;

create function public.cleanup_fail_erased(p_key text, p_error text)
returns void
language sql
security definer
set search_path = ''
as $$
  update private.erasure_objects set error = left(coalesce(p_error, 'unknown'), 500) where object_key = p_key;
$$;

-- 끝난 지 30일 지난 의뢰 기록을 지운다.
create function public.cleanup_purge_erasures(p_retention interval default interval '30 days')
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  purged integer;
begin
  delete from private.erasures where finished_at < now() - p_retention;
  get diagnostics purged = row_count;
  return purged;
end;
$$;

revoke all on function public.cleanup_claim_erased(integer, interval) from public, anon, authenticated;
revoke all on function public.cleanup_complete_erased(text[]) from public, anon, authenticated;
revoke all on function public.cleanup_fail_erased(text, text) from public, anon, authenticated;
revoke all on function public.cleanup_purge_erasures(interval) from public, anon, authenticated;
grant execute on function public.cleanup_claim_erased(integer, interval) to service_role;
grant execute on function public.cleanup_complete_erased(text[]) to service_role;
grant execute on function public.cleanup_fail_erased(text, text) to service_role;
grant execute on function public.cleanup_purge_erasures(interval) to service_role;
