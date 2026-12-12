-- PR-23: 계정별 저장·받기 한도와 사용량.
-- 저장량은 남은 텍스트 본문 + ready 파일의 실제 크기 + pending 파일의 예약 크기다. 지운 항목은 세지 않는다.
-- 예약은 items에 행을 넣는 순간 계정 잠금 아래에서 검사하므로 동시 요청이 함께 한도를 넘기지 못한다.
-- 받기는 authorize_download가 하루 바이트를 기록하고 짧은 허가를 만든 뒤에만 Storage 읽기 정책이 열린다.
-- 하루 경계는 설명 예산(PR-15)과 같은 date_trunc('day', now())다.

-- 기본 한도는 한 행. 운영에서 바꾸려면 SQL로 고친다.
create table private.usage_settings (
  singleton boolean primary key default true check (singleton),
  storage_bytes bigint not null default 1073741824 check (storage_bytes >= 0),
  daily_download_bytes bigint not null default 2147483648 check (daily_download_bytes >= 0),
  grant_seconds integer not null default 60 check (grant_seconds between 10 and 600)
);
insert into private.usage_settings default values;

-- 계정별 예외. 비워 둔 열은 기본값을 쓴다. 서비스 권한으로만 고친다.
create table private.usage_limits (
  owner_id uuid primary key references auth.users (id) on delete cascade,
  storage_bytes bigint check (storage_bytes is null or storage_bytes >= 0),
  daily_download_bytes bigint check (daily_download_bytes is null or daily_download_bytes >= 0)
);

-- 하루 받은 바이트. 허가를 만들 때 더한다.
create table private.download_usage (
  owner_id uuid not null references auth.users (id) on delete cascade,
  day_start timestamptz not null,
  bytes bigint not null default 0 check (bytes >= 0),
  primary key (owner_id, day_start)
);

-- 짧은 받기 허가. 있는 동안 같은 파일을 다시 받아도 다시 세지 않는다.
create table private.download_grants (
  owner_id uuid not null references auth.users (id) on delete cascade,
  item_id uuid not null references public.items (id) on delete cascade,
  expires_at timestamptz not null,
  primary key (owner_id, item_id)
);

revoke all on private.usage_settings, private.usage_limits, private.download_usage, private.download_grants
  from public, anon, authenticated;

create function private.usage_lock(p_owner uuid)
returns void
language sql
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended('dtsync-usage:' || p_owner::text, 0));
$$;

create function private.storage_used(p_owner uuid)
returns bigint
language sql
stable
set search_path = ''
as $$
  select coalesce(sum(case
      when i.kind = 'text' then octet_length(i.body)
      when i.state = 'ready' then i.stored_bytes
      else i.expected_bytes
    end), 0)::bigint
  from public.items i
  where i.owner_id = p_owner and i.state in ('pending', 'ready');
$$;

create function private.storage_limit(p_owner uuid)
returns bigint
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (select l.storage_bytes from private.usage_limits l where l.owner_id = p_owner),
    (select s.storage_bytes from private.usage_settings s));
$$;

create function private.daily_download_limit(p_owner uuid)
returns bigint
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (select l.daily_download_bytes from private.usage_limits l where l.owner_id = p_owner),
    (select s.daily_download_bytes from private.usage_settings s));
$$;

revoke all on function private.usage_lock(uuid), private.storage_used(uuid), private.storage_limit(uuid),
  private.daily_download_limit(uuid) from public, anon, authenticated;

-- 새 텍스트·파일 예약은 모두 이 검사를 지난다(send_text, begin_file, 이후 추가될 경로).
-- 같은 요청 키의 재시도는 새 공간을 쓰지 않으므로 한도를 넘었어도 기존 결과를 돌려받는다.
create function private.enforce_storage_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  incoming bigint;
  used bigint;
  allowed bigint;
begin
  if new.state = 'deleted' then
    return new;
  end if;
  perform private.usage_lock(new.owner_id);
  if exists (select 1 from public.items i where i.owner_id = new.owner_id and i.request_id = new.request_id) then
    return new;
  end if;
  incoming := case when new.kind = 'text' then coalesce(octet_length(new.body), 0)
    else coalesce(new.expected_bytes, 0) end;
  used := private.storage_used(new.owner_id);
  allowed := private.storage_limit(new.owner_id);
  if used + incoming > allowed then
    raise exception using errcode = 'P0001', message = 'STORAGE_LIMIT',
      detail = jsonb_build_object('used', used, 'limit', allowed, 'requested', incoming)::text;
  end if;
  return new;
end;
$$;

revoke all on function private.enforce_storage_limit() from public, anon, authenticated;

create trigger items_storage_limit
before insert on public.items
for each row execute function private.enforce_storage_limit();

-- 업로드를 그만둘 때 예약을 돌려준다. pending만 지우고 ready·삭제는 그대로 둔다.
-- 지운 예약은 PR-08 정리가 남은 객체 조각까지 치운다.
create function public.cancel_file(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  item public.items%rowtype;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  select * into item from public.items
  where id = p_id and owner_id = actor and kind = 'file'
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  if item.state = 'pending' then
    update public.items
    set state = 'deleted', original_name = null, deleted_at = now(), cleanup_next_at = now()
    where id = item.id;
    return jsonb_build_object('id', item.id, 'state', 'deleted');
  end if;
  return jsonb_build_object('id', item.id, 'state', item.state);
end;
$$;

-- 받기 전에 부른다. 하루 한도를 넘으면 DOWNLOAD_LIMIT(상세에 다시 채워지는 시각)를 낸다.
create function public.authorize_download(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  item public.items%rowtype;
  day_begin timestamptz := date_trunc('day', now());
  used bigint;
  allowed bigint;
  until timestamptz;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  select * into item from public.items
  where id = p_id and owner_id = actor and kind = 'file' and state = 'ready';
  if not found then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;

  perform private.usage_lock(actor);
  delete from private.download_grants g where g.owner_id = actor and g.expires_at <= now();
  delete from private.download_usage u where u.owner_id = actor and u.day_start < day_begin - interval '7 days';

  select coalesce(u.bytes, 0) into used from private.download_usage u
  where u.owner_id = actor and u.day_start = day_begin;
  used := coalesce(used, 0);
  allowed := private.daily_download_limit(actor);

  select g.expires_at into until from private.download_grants g
  where g.owner_id = actor and g.item_id = item.id;
  if found then
    return jsonb_build_object('id', item.id, 'expires_at', until, 'used', used, 'limit', allowed, 'counted', false);
  end if;

  if used + item.stored_bytes > allowed then
    raise exception using errcode = 'P0001', message = 'DOWNLOAD_LIMIT',
      detail = jsonb_build_object('used', used, 'limit', allowed, 'requested', item.stored_bytes,
        'resets_at', day_begin + interval '1 day')::text;
  end if;

  insert into private.download_usage (owner_id, day_start, bytes) values (actor, day_begin, item.stored_bytes)
  on conflict (owner_id, day_start) do update set bytes = private.download_usage.bytes + excluded.bytes;
  until := now() + make_interval(secs => (select s.grant_seconds from private.usage_settings s));
  insert into private.download_grants (owner_id, item_id, expires_at) values (actor, item.id, until);
  return jsonb_build_object('id', item.id, 'expires_at', until, 'used', used + item.stored_bytes,
    'limit', allowed, 'counted', true);
end;
$$;

-- 사용량 확인은 한도를 다 써도 늘 된다.
create function public.get_usage()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  day_begin timestamptz := date_trunc('day', now());
  downloaded bigint;
  calls bigint;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  select u.bytes into downloaded from private.download_usage u
  where u.owner_id = actor and u.day_start = day_begin;
  select count(*) into calls from private.summary_calls c
  where c.owner_id = actor and c.started_at >= day_begin;
  return jsonb_build_object(
    'storage', jsonb_build_object('used', private.storage_used(actor), 'limit', private.storage_limit(actor)),
    'download', jsonb_build_object('used', coalesce(downloaded, 0), 'limit', private.daily_download_limit(actor),
      'resets_at', day_begin + interval '1 day'),
    'ai', jsonb_build_object('used', calls, 'limit', (select s.daily_calls from private.summary_settings s),
      'resets_at', day_begin + interval '1 day'));
end;
$$;

revoke all on function public.cancel_file(uuid), public.authorize_download(uuid), public.get_usage()
  from public, anon;
grant execute on function public.cancel_file(uuid), public.authorize_download(uuid), public.get_usage()
  to authenticated;

-- 직접 Storage 읽기도 허가가 있어야 열린다. 허가 없이 객체 키만으로 받는 우회 경로를 막는다.
create or replace function private.can_read_file_object(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.items i
    join private.download_grants g on g.item_id = i.id and g.owner_id = i.owner_id
    where i.object_key = p_name
      and i.owner_id = (select auth.uid())
      and i.kind = 'file'
      and i.state = 'ready'
      and g.expires_at > now()
  );
$$;
