-- PR-21: 웹에서 알람을 고치고, 알림(시스템 알림)과 팝업(확장 창) 가운데 보여 줄 방식을 고른다.
-- 설치 이름을 바꿔 같은 계정의 여러 Chrome 설치를 구별한다.

alter table public.reminders
  add column delivery text not null default 'notification' check (delivery in ('notification', 'popup'));

create or replace function private.reminder_json(p_reminder public.reminders)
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
    'delivery', p_reminder.delivery,
    'active', p_reminder.active,
    'created_at', p_reminder.created_at,
    'finished_at', p_reminder.finished_at,
    'next', (select jsonb_build_object('occurrence_id', o.id, 'scheduled_for', o.scheduled_for, 'fire_at', o.fire_at)
             from public.reminder_occurrences o where o.reminder_id = p_reminder.id and o.status = 'pending'));
$$;

-- 만들기·고치기가 같이 쓰는 입력 검사. 잘못된 값은 만들 때와 같은 오류 코드로 거절한다.
create function private.reminder_check_input(
  p_title text, p_kind text, p_local_time text, p_time_zone text, p_once_date date, p_weekdays integer[], p_delivery text,
  out title text, out local_time time, out weekdays integer)
language plpgsql
immutable
set search_path = ''
as $$
declare
  d integer;
begin
  title := btrim(coalesce(p_title, ''));
  if char_length(title) not between 1 and 80 or title ~ '[[:cntrl:]]' then
    raise exception using errcode = '22023', message = 'INVALID_TITLE';
  end if;
  if p_local_time is null or p_local_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    raise exception using errcode = '22023', message = 'INVALID_TIME';
  end if;
  local_time := p_local_time::time;
  if p_delivery is null or p_delivery not in ('notification', 'popup') then
    raise exception using errcode = '22023', message = 'INVALID_DELIVERY';
  end if;
  weekdays := 0;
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
      weekdays := weekdays | (1 << (d - 1));
    end loop;
  else
    raise exception using errcode = '22023', message = 'INVALID_RULE';
  end if;
end;
$$;

create function private.reminder_check_time_zone(p_time_zone text)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if p_time_zone is null or p_time_zone !~ '^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+){0,2}$'
     or p_time_zone ~ '^(posix|right)/'
     or not exists (select 1 from pg_catalog.pg_timezone_names where name = p_time_zone) then
    raise exception using errcode = '22023', message = 'INVALID_TIME_ZONE';
  end if;
end;
$$;

drop function public.create_reminder(uuid, uuid, text, text, text, text, date, integer[]);

-- 알람을 만든다. p_weekdays는 ISO 요일(월=1 … 일=7). 같은 request_id로 다시 부르면 처음 만든 알람을 돌려준다.
create function public.create_reminder(
  p_request_id uuid,
  p_target_id uuid,
  p_title text,
  p_kind text,
  p_local_time text,
  p_time_zone text,
  p_once_date date default null,
  p_weekdays integer[] default null,
  p_delivery text default 'notification'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  v_now timestamptz := private.reminder_now();
  v record;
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
  -- PR-20과 같이, 지운 알람의 request_id로는 다시 만들지 않는다.
  if exists (select 1 from public.reminder_deleted_requests where owner_id = actor and request_id = p_request_id) then
    raise exception using errcode = '55000', message = 'REMINDER_DELETED';
  end if;

  v := private.reminder_check_input(p_title, p_kind, p_local_time, p_time_zone, p_once_date, p_weekdays, p_delivery);
  perform private.reminder_check_time_zone(p_time_zone);
  if not exists (select 1 from public.reminder_targets where id = p_target_id and owner_id = actor and revoked_at is null) then
    raise exception using errcode = 'P0002', message = 'TARGET_NOT_FOUND';
  end if;
  if (select count(*) from public.reminders where owner_id = actor and active) >= 100 then
    raise exception using errcode = '54000', message = 'TOO_MANY_REMINDERS';
  end if;
  if p_kind = 'once' and private.reminder_local_to_utc(p_once_date, v.local_time, p_time_zone) <= v_now then
    raise exception using errcode = '22023', message = 'PAST_TIME';
  end if;

  insert into public.reminders (owner_id, request_id, target_id, title, kind, once_date, weekdays, local_time, time_zone, delivery)
  values (actor, p_request_id, p_target_id, v.title, p_kind, p_once_date, v.weekdays, v.local_time, p_time_zone, p_delivery)
  returning * into created;
  perform private.reminder_open_next(created, v_now, v_now);
  select * into created from public.reminders where id = created.id;
  return private.reminder_json(created);
end;
$$;

-- 알람을 고친다. 제목·표시 방식만 바뀌면 열린 발생 건(연기 포함)을 그대로 둔다.
-- 시각·규칙·시간대·설치가 바뀌면 열린 발생 건을 닫고(이미 울린 것은 missed, 아직이면 지움) 새 규칙으로 다음 건을 연다.
-- 그래서 이전 설치는 예정 목록에서 빠지고, 예전 발생 ID로 완료해도 새 일정에 닿지 않는다. 끝난 일회 알람은 새 날짜로 다시 켠다.
create function public.update_reminder(
  p_reminder_id uuid,
  p_target_id uuid,
  p_title text,
  p_kind text,
  p_local_time text,
  p_time_zone text,
  p_once_date date default null,
  p_weekdays integer[] default null,
  p_delivery text default 'notification'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  v_now timestamptz := private.reminder_now();
  v record;
  r public.reminders%rowtype;
  occ public.reminder_occurrences%rowtype;
  rule_changed boolean;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  v := private.reminder_check_input(p_title, p_kind, p_local_time, p_time_zone, p_once_date, p_weekdays, p_delivery);
  perform private.reminder_check_time_zone(p_time_zone);
  perform pg_advisory_xact_lock(hashtextextended('reminders:' || actor::text, 0));
  select * into r from public.reminders where id = p_reminder_id and owner_id = actor for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  if not exists (select 1 from public.reminder_targets where id = p_target_id and owner_id = actor and revoked_at is null) then
    raise exception using errcode = 'P0002', message = 'TARGET_NOT_FOUND';
  end if;

  rule_changed := not r.active or r.target_id <> p_target_id or r.kind <> p_kind
    or r.once_date is distinct from p_once_date or r.weekdays <> v.weekdays
    or r.local_time <> v.local_time or r.time_zone <> p_time_zone;

  if not rule_changed then
    update public.reminders set title = v.title, delivery = p_delivery where id = r.id returning * into r;
    return private.reminder_json(r);
  end if;

  if not r.active and (select count(*) from public.reminders where owner_id = actor and active) >= 100 then
    raise exception using errcode = '54000', message = 'TOO_MANY_REMINDERS';
  end if;
  if p_kind = 'once' and private.reminder_local_to_utc(p_once_date, v.local_time, p_time_zone) <= v_now then
    raise exception using errcode = '22023', message = 'PAST_TIME';
  end if;

  select * into occ from public.reminder_occurrences where reminder_id = r.id and status = 'pending' for update;
  if found then
    if occ.fire_at <= v_now then
      update public.reminder_occurrences set status = 'missed', acted_at = v_now where id = occ.id;
    else
      delete from public.reminder_occurrences where id = occ.id;
    end if;
  end if;

  update public.reminders
  set target_id = p_target_id, title = v.title, kind = p_kind, once_date = p_once_date, weekdays = v.weekdays,
      local_time = v.local_time, time_zone = p_time_zone, delivery = p_delivery, active = true, finished_at = null
  where id = r.id
  returning * into r;
  perform private.reminder_open_next(r, v_now, v_now);
  select * into r from public.reminders where id = r.id;
  return private.reminder_json(r);
end;
$$;

-- 설치 이름을 바꾼다(예: '회사 맥 Chrome', '집 Windows Chrome').
create function public.rename_reminder_target(p_target_id uuid, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  v_name text := btrim(coalesce(p_name, ''));
  target public.reminder_targets%rowtype;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  if char_length(v_name) not between 1 and 40 or v_name ~ '[[:cntrl:]]' then
    raise exception using errcode = '22023', message = 'INVALID_NAME';
  end if;
  update public.reminder_targets set name = v_name
  where id = p_target_id and owner_id = actor and revoked_at is null
  returning * into target;
  if not found then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  return jsonb_build_object('id', target.id, 'name', target.name, 'created_at', target.created_at, 'last_seen_at', target.last_seen_at);
end;
$$;

-- 설치가 읽는 예정 목록에 표시 방식을 더한다(PR-22가 알림과 팝업을 나눠 띄운다).
create or replace function public.reminder_target_due(p_target_id uuid, p_secret text, p_horizon_minutes integer default 1440)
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
      'local_time', to_char(m.local_time, 'HH24:MI'), 'time_zone', m.time_zone, 'delivery', m.delivery,
      'overdue', o.fire_at <= v_now) order by o.fire_at), '[]'::jsonb)
    from public.reminder_occurrences o join public.reminders m on m.id = o.reminder_id
    where o.target_id = target.id and o.status = 'pending' and m.active
      and o.fire_at <= v_now + make_interval(mins => p_horizon_minutes));
end;
$$;

-- 알람을 다른 설치로 옮긴 뒤 이전 설치가 예전 발생 건에 응답하면, 새 설치의 다음 발생은 알려 주지 않는다.
create or replace function public.reminder_act(p_target_id uuid, p_secret text, p_occurrence_id uuid, p_fire_seq integer, p_action text)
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
             from public.reminder_occurrences o
             where o.reminder_id = occ.reminder_id and o.status = 'pending' and o.target_id = target.id));
end;
$$;

revoke execute on function
  private.reminder_check_input(text, text, text, text, date, integer[], text), private.reminder_check_time_zone(text)
  from public, anon, authenticated, service_role;
revoke execute on function
  public.create_reminder(uuid, uuid, text, text, text, text, date, integer[], text),
  public.update_reminder(uuid, uuid, text, text, text, text, date, integer[], text),
  public.rename_reminder_target(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function
  public.create_reminder(uuid, uuid, text, text, text, text, date, integer[], text),
  public.update_reminder(uuid, uuid, text, text, text, text, date, integer[], text),
  public.rename_reminder_target(uuid, text)
  to authenticated;
