-- PR-20: 지정한 Chrome 설치 한 곳에 울리는 시간 알람과 발생 기록.
-- 알람 대상은 계정에 등록한 확장 설치다. 확장은 로그인한 사용자 세션으로 부르고, 설치마다 따로 만든 비밀을 함께 낸다.
-- 서버는 설치 비밀의 SHA-256만 둔다. 같은 계정의 다른 설치나 다른 계정은 발생 건을 보거나 소비할 수 없다.
--
-- 일정은 현지 시각(분 단위)·IANA 시간대·일회 날짜 또는 요일을 그대로 저장하고, 발생 건마다 UTC 시각과 고유 ID를 둔다.
-- 같은 현지 시각이 두 번 나타나면(서머타임 해제) 앞 시각을, 사라지는 시각(서머타임 시작)은 그날의 다음 유효 시각을 쓴다.
-- 한 알람에는 열린 발생 건이 하나뿐이다. 울릴 시각이 지났는데 더 새 발생 시각도 지났으면 앞의 것은 missed로 닫고
-- 가장 최근 것 하나만 열어 둔다(‘놓친 알람’ 한 건).
-- 완료·10분 연기는 발생 건의 fire_seq를 함께 내야 한다. 같은 fire_seq로 여러 번(동시에) 내도 한 동작만 확정된다.
-- 모든 시각 비교는 private.reminder_now()를 거친다. 테스트는 이 함수를 바꿔 시계를 고정한다.

create function private.reminder_now()
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select now();
$$;

create table public.reminder_targets (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 40 and name !~ '[[:cntrl:]]'),
  secret_hash bytea not null unique,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);
create index reminder_targets_owner_idx on public.reminder_targets (owner_id, created_at);

create table public.reminders (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  request_id uuid not null,
  target_id uuid not null references public.reminder_targets (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 80 and title !~ '[[:cntrl:]]'),
  kind text not null check (kind in ('once', 'weekly')),
  once_date date,
  -- 월요일=1 … 일요일=64 비트 묶음. 일회 알람은 0.
  weekdays smallint not null default 0,
  local_time time not null check (local_time = date_trunc('minute', local_time)),
  time_zone text not null check (char_length(time_zone) between 1 and 64),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (owner_id, request_id),
  check ((kind = 'once' and once_date is not null and weekdays = 0)
      or (kind = 'weekly' and once_date is null and weekdays between 1 and 127))
);
create index reminders_target_idx on public.reminders (target_id) where active;
create index reminders_owner_idx on public.reminders (owner_id, created_at);

create table public.reminder_occurrences (
  id uuid primary key default gen_random_uuid(),
  reminder_id uuid not null references public.reminders (id) on delete cascade,
  owner_id uuid not null references auth.users (id) on delete cascade,
  target_id uuid not null references public.reminder_targets (id) on delete cascade,
  -- 일정상 시각. 연기해도 바뀌지 않는다.
  scheduled_for timestamptz not null,
  -- 실제로 울릴 시각. 10분 연기하면 늦어진다.
  fire_at timestamptz not null,
  -- 울릴 때마다(처음·연기 뒤) 1씩 는다. 완료·연기는 지금 값과 같을 때만 확정된다.
  fire_seq integer not null default 1,
  status text not null default 'pending' check (status in ('pending', 'done', 'missed')),
  snooze_count integer not null default 0,
  acted_at timestamptz,
  created_at timestamptz not null default now(),
  unique (reminder_id, scheduled_for)
);
create unique index reminder_occurrences_open_idx on public.reminder_occurrences (reminder_id) where status = 'pending';
create index reminder_occurrences_target_idx on public.reminder_occurrences (target_id, fire_at) where status = 'pending';

-- 지운 알람의 request_id. 만들기 응답을 못 받고 늦게 다시 보낸 요청이 지운 알람을 되살리지 않게 남긴다.
create table public.reminder_deleted_requests (
  owner_id uuid not null references auth.users (id) on delete cascade,
  request_id uuid not null,
  deleted_at timestamptz not null default now(),
  primary key (owner_id, request_id)
);

alter table public.reminder_targets enable row level security;
alter table public.reminders enable row level security;
alter table public.reminder_occurrences enable row level security;
alter table public.reminder_deleted_requests enable row level security;
-- 함수 안에서만 쓴다. 정책이 없어도 표를 직접 읽거나 지우지 못하게 권한도 거둔다.
revoke all on public.reminder_deleted_requests from public, anon, authenticated;
revoke all on public.reminder_targets, public.reminders, public.reminder_occurrences from public, anon, authenticated;

-- ── 시간 계산 ───────────────────────────────────────────────────────────────

-- 정확히 그 현지 시각을 가리키는 UTC 시각. 두 개면 앞의 것, 없으면(건너뛴 시각) null.
-- 전환은 하루보다 훨씬 드물게 일어나므로 앞뒤 하루의 오프셋만 보면 두 후보가 모두 나온다.
create function private.reminder_exact_utc(p_local timestamp, p_tz text)
returns timestamptz
language plpgsql
stable
set search_path = ''
as $$
declare
  base timestamptz := p_local at time zone 'UTC';
  probe timestamptz;
  candidate timestamptz;
  best timestamptz;
begin
  foreach probe in array array[base - interval '1 day', base, base + interval '1 day'] loop
    candidate := (p_local - ((probe at time zone p_tz) - (probe at time zone 'UTC'))) at time zone 'UTC';
    if (candidate at time zone p_tz) = p_local and (best is null or candidate < best) then
      best := candidate;
    end if;
  end loop;
  return best;
end;
$$;

create function private.reminder_local_to_utc(p_date date, p_time time, p_tz text)
returns timestamptz
language plpgsql
stable
set search_path = ''
as $$
declare
  found_at timestamptz;
begin
  found_at := private.reminder_exact_utc(p_date + p_time, p_tz);
  if found_at is not null then
    return found_at;
  end if;
  -- 건너뛴 시각: 1분씩 늘려 처음 존재하는 현지 시각(보통 전환 직후 정각)을 쓴다.
  for m in 1..240 loop
    found_at := private.reminder_exact_utc(p_date + p_time + make_interval(mins => m), p_tz);
    if found_at is not null then
      return found_at;
    end if;
  end loop;
  raise exception using errcode = '22023', message = 'INVALID_TIME';
end;
$$;

-- p_after 뒤(초과)의 첫 발생 시각. 일회 알람이 지났으면 null.
create function private.reminder_next_slot(p_reminder public.reminders, p_after timestamptz)
returns timestamptz
language plpgsql
stable
set search_path = ''
as $$
declare
  first_day date;
  day date;
  candidate timestamptz;
begin
  if p_reminder.kind = 'once' then
    candidate := private.reminder_local_to_utc(p_reminder.once_date, p_reminder.local_time, p_reminder.time_zone);
    return case when candidate > p_after then candidate end;
  end if;
  first_day := (p_after at time zone p_reminder.time_zone)::date - 1;
  for i in 0..9 loop
    day := first_day + i;
    if p_reminder.weekdays & (1 << (extract(isodow from day)::int - 1)) <> 0 then
      candidate := private.reminder_local_to_utc(day, p_reminder.local_time, p_reminder.time_zone);
      if candidate > p_after then
        return candidate;
      end if;
    end if;
  end loop;
  return null;
end;
$$;

-- p_at 이전(같은 시각 포함)의 마지막 발생 시각. 놓친 알람을 하나로 모을 때 쓴다.
create function private.reminder_latest_slot(p_reminder public.reminders, p_at timestamptz)
returns timestamptz
language plpgsql
stable
set search_path = ''
as $$
declare
  last_day date;
  day date;
  candidate timestamptz;
begin
  if p_reminder.kind = 'once' then
    candidate := private.reminder_local_to_utc(p_reminder.once_date, p_reminder.local_time, p_reminder.time_zone);
    return case when candidate <= p_at then candidate end;
  end if;
  last_day := (p_at at time zone p_reminder.time_zone)::date + 1;
  for i in 0..9 loop
    day := last_day - i;
    if p_reminder.weekdays & (1 << (extract(isodow from day)::int - 1)) <> 0 then
      candidate := private.reminder_local_to_utc(day, p_reminder.local_time, p_reminder.time_zone);
      if candidate <= p_at then
        return candidate;
      end if;
    end if;
  end loop;
  return null;
end;
$$;

-- ── 발생 건 관리(알람 행을 잠근 채 부른다) ─────────────────────────────────────

-- 다음 발생 건을 연다. 더 없으면(지난 일회 알람) 알람을 끝낸다.
create function private.reminder_open_next(p_reminder public.reminders, p_after timestamptz, p_now timestamptz)
returns void
language plpgsql
set search_path = ''
as $$
declare
  slot timestamptz := private.reminder_next_slot(p_reminder, p_after);
begin
  if slot is null then
    update public.reminders set active = false, finished_at = p_now where id = p_reminder.id;
    return;
  end if;
  insert into public.reminder_occurrences (reminder_id, owner_id, target_id, scheduled_for, fire_at)
  values (p_reminder.id, p_reminder.owner_id, p_reminder.target_id, slot, slot)
  on conflict (reminder_id, scheduled_for) do nothing;
end;
$$;

-- 울릴 시각이 지난 열린 발생 건 뒤로 더 새 발생 시각이 지났으면 앞의 것을 missed로 닫고 가장 최근 것만 연다.
create function private.reminder_catch_up(p_reminder public.reminders, p_now timestamptz)
returns void
language plpgsql
set search_path = ''
as $$
declare
  occ public.reminder_occurrences%rowtype;
  latest timestamptz;
begin
  if not p_reminder.active then
    return;
  end if;
  select * into occ from public.reminder_occurrences
  where reminder_id = p_reminder.id and status = 'pending'
  for update;
  if not found then
    perform private.reminder_open_next(p_reminder, p_now, p_now);
    return;
  end if;
  if occ.fire_at > p_now then
    return;
  end if;
  latest := private.reminder_latest_slot(p_reminder, p_now);
  if latest is not null and latest > occ.scheduled_for then
    update public.reminder_occurrences set status = 'missed', acted_at = p_now where id = occ.id;
    insert into public.reminder_occurrences (reminder_id, owner_id, target_id, scheduled_for, fire_at)
    values (p_reminder.id, p_reminder.owner_id, p_reminder.target_id, latest, latest);
  end if;
end;
$$;

create function private.reminder_json(p_reminder public.reminders)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_reminder.id,
    'target_id', p_reminder.target_id,
    'title', p_reminder.title,
    'kind', p_reminder.kind,
    'once_date', p_reminder.once_date,
    'weekdays', (select coalesce(jsonb_agg(d order by d), '[]'::jsonb) from generate_series(1, 7) d
                 where p_reminder.weekdays & (1 << (d - 1)) <> 0),
    'local_time', to_char(p_reminder.local_time, 'HH24:MI'),
    'time_zone', p_reminder.time_zone,
    'active', p_reminder.active,
    'created_at', p_reminder.created_at,
    'finished_at', p_reminder.finished_at,
    'next', (select jsonb_build_object('occurrence_id', o.id, 'scheduled_for', o.scheduled_for, 'fire_at', o.fire_at)
             from public.reminder_occurrences o where o.reminder_id = p_reminder.id and o.status = 'pending'));
$$;

-- 설치 인증. 로그인한 사용자의 것이고, 비밀이 맞고, 해지되지 않은 설치만 통과한다. 모두 같은 오류로 거절한다.
create function private.reminder_target(p_target_id uuid, p_secret text)
returns public.reminder_targets
language plpgsql
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  target public.reminder_targets%rowtype;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  update public.reminder_targets set last_seen_at = private.reminder_now()
  where id = p_target_id and owner_id = actor and revoked_at is null
    and secret_hash = sha256(convert_to(coalesce(p_secret, ''), 'UTF8'))
  returning * into target;
  if not found then
    raise exception using errcode = '28000', message = 'TARGET_UNAUTHORIZED';
  end if;
  return target;
end;
$$;

-- ── 계정 사용자가 부르는 함수 ───────────────────────────────────────────────

-- 확장이 처음 알람을 받을 때 자기 설치를 등록한다. 비밀은 확장이 만들어 로컬에만 두고, 같은 비밀로 다시 부르면 같은 설치를 돌려준다.
create function public.register_reminder_target(p_name text, p_secret text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  target public.reminder_targets%rowtype;
  v_name text := btrim(coalesce(p_name, ''));
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  if p_secret is null or p_secret !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'INVALID_SECRET';
  end if;
  if char_length(v_name) not between 1 and 40 or v_name ~ '[[:cntrl:]]' then
    raise exception using errcode = '22023', message = 'INVALID_NAME';
  end if;
  -- 같은 계정의 동시 등록을 차례로 세운다.
  perform pg_advisory_xact_lock(hashtextextended('reminder_targets:' || actor::text, 0));
  select * into target from public.reminder_targets where secret_hash = sha256(convert_to(p_secret, 'UTF8'));
  if found then
    if target.owner_id <> actor or target.revoked_at is not null then
      raise exception using errcode = '28000', message = 'TARGET_UNAUTHORIZED';
    end if;
    return jsonb_build_object('id', target.id, 'name', target.name);
  end if;
  if (select count(*) from public.reminder_targets where owner_id = actor and revoked_at is null) >= 10 then
    raise exception using errcode = '54000', message = 'TOO_MANY_TARGETS';
  end if;
  insert into public.reminder_targets (owner_id, name, secret_hash)
  values (actor, v_name, sha256(convert_to(p_secret, 'UTF8')))
  returning * into target;
  return jsonb_build_object('id', target.id, 'name', target.name);
end;
$$;

create function public.list_reminder_targets()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', t.id, 'name', t.name, 'created_at', t.created_at, 'last_seen_at', t.last_seen_at) order by t.created_at), '[]'::jsonb)
    from public.reminder_targets t where t.owner_id = actor and t.revoked_at is null);
end;
$$;

create function public.revoke_reminder_target(p_target_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  update public.reminder_targets set revoked_at = private.reminder_now()
  where id = p_target_id and owner_id = actor and revoked_at is null;
  if not found then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
end;
$$;

-- 알람을 만든다. p_weekdays는 ISO 요일(월=1 … 일=7). 같은 request_id로 다시 부르면 처음 만든 알람을 돌려준다.
create function public.create_reminder(
  p_request_id uuid,
  p_target_id uuid,
  p_title text,
  p_kind text,
  p_local_time text,
  p_time_zone text,
  p_once_date date default null,
  p_weekdays integer[] default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  v_now timestamptz := private.reminder_now();
  v_title text := btrim(coalesce(p_title, ''));
  v_time time;
  v_mask integer := 0;
  d integer;
  existing public.reminders%rowtype;
  created public.reminders%rowtype;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  if p_request_id is null then
    raise exception using errcode = '22023', message = 'INVALID_REQUEST';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('reminders:' || actor::text, 0));
  select * into existing from public.reminders where owner_id = actor and request_id = p_request_id;
  if found then
    return private.reminder_json(existing);
  end if;
  if exists (select 1 from public.reminder_deleted_requests where owner_id = actor and request_id = p_request_id) then
    raise exception using errcode = '55000', message = 'REMINDER_DELETED';
  end if;

  if char_length(v_title) not between 1 and 80 or v_title ~ '[[:cntrl:]]' then
    raise exception using errcode = '22023', message = 'INVALID_TITLE';
  end if;
  if p_local_time is null or p_local_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    raise exception using errcode = '22023', message = 'INVALID_TIME';
  end if;
  v_time := p_local_time::time;
  if p_time_zone is null or p_time_zone !~ '^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+){0,2}$'
     or p_time_zone ~ '^(posix|right)/'
     or not exists (select 1 from pg_catalog.pg_timezone_names where name = p_time_zone) then
    raise exception using errcode = '22023', message = 'INVALID_TIME_ZONE';
  end if;
  if p_kind = 'once' then
    if p_once_date is null or p_weekdays is not null then
      raise exception using errcode = '22023', message = 'INVALID_RULE';
    end if;
  elsif p_kind = 'weekly' then
    if p_once_date is not null or p_weekdays is null or cardinality(p_weekdays) = 0 then
      raise exception using errcode = '22023', message = 'INVALID_RULE';
    end if;
    foreach d in array p_weekdays loop
      if d is null or d not between 1 and 7 then
        raise exception using errcode = '22023', message = 'INVALID_RULE';
      end if;
      v_mask := v_mask | (1 << (d - 1));
    end loop;
  else
    raise exception using errcode = '22023', message = 'INVALID_RULE';
  end if;
  if not exists (select 1 from public.reminder_targets where id = p_target_id and owner_id = actor and revoked_at is null) then
    raise exception using errcode = 'P0002', message = 'TARGET_NOT_FOUND';
  end if;
  if (select count(*) from public.reminders where owner_id = actor and active) >= 100 then
    raise exception using errcode = '54000', message = 'TOO_MANY_REMINDERS';
  end if;
  if p_kind = 'once' and private.reminder_local_to_utc(p_once_date, v_time, p_time_zone) <= v_now then
    raise exception using errcode = '22023', message = 'PAST_TIME';
  end if;

  insert into public.reminders (owner_id, request_id, target_id, title, kind, once_date, weekdays, local_time, time_zone)
  values (actor, p_request_id, p_target_id, v_title, p_kind, p_once_date, v_mask, v_time, p_time_zone)
  returning * into created;
  perform private.reminder_open_next(created, v_now, v_now);
  select * into created from public.reminders where id = created.id;
  return private.reminder_json(created);
end;
$$;

create function public.list_reminders()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  return (select coalesce(jsonb_agg(private.reminder_json(r) order by r.created_at desc), '[]'::jsonb)
    from public.reminders r where r.owner_id = actor);
end;
$$;

create function public.delete_reminder(p_reminder_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  v_request_id uuid;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  -- 만들기와 같은 잠금으로 차례를 세워, 지우는 사이에 같은 request_id 만들기가 끼어들지 않게 한다.
  perform pg_advisory_xact_lock(hashtextextended('reminders:' || actor::text, 0));
  delete from public.reminders where id = p_reminder_id and owner_id = actor
  returning request_id into v_request_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  insert into public.reminder_deleted_requests (owner_id, request_id) values (actor, v_request_id)
  on conflict do nothing;
end;
$$;

-- ── 대상 설치가 부르는 함수 ─────────────────────────────────────────────────

-- 이 설치에 배정된 알람의 열린 발생 건 가운데 지금부터 p_horizon_minutes 안에 울릴 것(지난 것 포함).
create function public.reminder_target_due(p_target_id uuid, p_secret text, p_horizon_minutes integer default 1440)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target public.reminder_targets%rowtype;
  v_now timestamptz := private.reminder_now();
  r public.reminders%rowtype;
begin
  target := private.reminder_target(p_target_id, p_secret);
  if p_horizon_minutes is null or p_horizon_minutes not between 1 and 10080 then
    raise exception using errcode = '22023', message = 'INVALID_HORIZON';
  end if;
  for r in select * from public.reminders where target_id = target.id and active order by id for update loop
    perform private.reminder_catch_up(r, v_now);
  end loop;
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'occurrence_id', o.id, 'reminder_id', o.reminder_id, 'title', m.title,
      'scheduled_for', o.scheduled_for, 'fire_at', o.fire_at, 'fire_seq', o.fire_seq,
      'local_time', to_char(m.local_time, 'HH24:MI'), 'time_zone', m.time_zone,
      'overdue', o.fire_at <= v_now) order by o.fire_at), '[]'::jsonb)
    from public.reminder_occurrences o join public.reminders m on m.id = o.reminder_id
    where o.target_id = target.id and o.status = 'pending' and m.active
      and o.fire_at <= v_now + make_interval(mins => p_horizon_minutes));
end;
$$;

-- 발생 건 하나를 완료하거나 10분 미룬다. p_fire_seq가 지금 값과 다르거나 이미 닫힌 건이면 아무것도 바꾸지 않고 applied=false로 지금 상태를 알린다.
create function public.reminder_act(p_target_id uuid, p_secret text, p_occurrence_id uuid, p_fire_seq integer, p_action text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target public.reminder_targets%rowtype;
  v_now timestamptz := private.reminder_now();
  v_reminder_id uuid;
  r public.reminders%rowtype;
  occ public.reminder_occurrences%rowtype;
  applied boolean := false;
begin
  target := private.reminder_target(p_target_id, p_secret);
  if p_action is null or p_action not in ('done', 'snooze') then
    raise exception using errcode = '22023', message = 'INVALID_ACTION';
  end if;
  select reminder_id into v_reminder_id from public.reminder_occurrences
  where id = p_occurrence_id and owner_id = target.owner_id and target_id = target.id;
  if not found then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  -- 알람 행 → 발생 행 순서로 잠가 목록 갱신(reminder_target_due)과도 차례를 맞춘다.
  select * into r from public.reminders where id = v_reminder_id for update;
  select * into occ from public.reminder_occurrences where id = p_occurrence_id for update;

  if occ.status = 'pending' and occ.fire_seq = p_fire_seq then
    -- 울릴 시각 전에는 받지 않는다. 연기한 건을 다시 울리기 전에 끝내 버리지 않게 여유 시간도 두지 않는다.
    if occ.fire_at > v_now then
      raise exception using errcode = '55000', message = 'NOT_DUE';
    end if;
    if p_action = 'done' then
      update public.reminder_occurrences set status = 'done', acted_at = v_now where id = occ.id returning * into occ;
      perform private.reminder_open_next(r, greatest(occ.scheduled_for, v_now), v_now);
    else
      update public.reminder_occurrences
      set fire_at = v_now + interval '10 minutes', fire_seq = fire_seq + 1, snooze_count = snooze_count + 1, acted_at = v_now
      where id = occ.id returning * into occ;
    end if;
    applied := true;
  end if;

  return jsonb_build_object(
    'applied', applied,
    'occurrence', jsonb_build_object('id', occ.id, 'status', occ.status, 'fire_at', occ.fire_at, 'fire_seq', occ.fire_seq),
    'next', (select jsonb_build_object('occurrence_id', o.id, 'fire_at', o.fire_at, 'fire_seq', o.fire_seq)
             from public.reminder_occurrences o where o.reminder_id = occ.reminder_id and o.status = 'pending'));
end;
$$;

-- Supabase는 새 함수에 기본 실행 권한을 주므로 모두 거둔 뒤 필요한 것만 준다.
revoke execute on function
  private.reminder_now(), private.reminder_exact_utc(timestamp, text), private.reminder_local_to_utc(date, time, text),
  private.reminder_next_slot(public.reminders, timestamptz), private.reminder_latest_slot(public.reminders, timestamptz),
  private.reminder_open_next(public.reminders, timestamptz, timestamptz), private.reminder_catch_up(public.reminders, timestamptz),
  private.reminder_json(public.reminders), private.reminder_target(uuid, text)
  from public, anon, authenticated, service_role;
revoke execute on function
  public.register_reminder_target(text, text), public.list_reminder_targets(), public.revoke_reminder_target(uuid),
  public.create_reminder(uuid, uuid, text, text, text, text, date, integer[]), public.list_reminders(),
  public.delete_reminder(uuid), public.reminder_target_due(uuid, text, integer),
  public.reminder_act(uuid, text, uuid, integer, text)
  from public, anon, authenticated, service_role;
grant execute on function
  public.register_reminder_target(text, text), public.list_reminder_targets(), public.revoke_reminder_target(uuid),
  public.create_reminder(uuid, uuid, text, text, text, text, date, integer[]), public.list_reminders(),
  public.delete_reminder(uuid), public.reminder_target_due(uuid, text, integer),
  public.reminder_act(uuid, text, uuid, integer, text)
  to authenticated;
