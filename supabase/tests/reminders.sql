-- pgTAP 테스트: PR-20 지정 설치 알람과 발생 기록. 시계를 고정해 요일·서머타임·놓친 알람·완료/연기를 직접 넘긴다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(8);

insert into auth.users (id, email) values
  ('20000000-0000-4000-8000-000000000001', 'pr20-a@example.test'),
  ('20000000-0000-4000-8000-000000000002', 'pr20-b@example.test');

-- 고정 시계: 2026-12-11 금요일 15:00 서울.
create temp table test_clock (at timestamptz not null);
insert into test_clock values ('2026-12-11 06:00:00+00');
grant all on test_clock to anon, authenticated;
create or replace function private.reminder_now() returns timestamptz language sql stable set search_path = '' as $$
  select at from pg_temp.test_clock
$$;
create function pg_temp.set_clock(p timestamptz) returns void language sql as $$ update pg_temp.test_clock set at = p $$;

create temp table t (name text primary key, id uuid);
grant all on t to anon, authenticated;

create function pg_temp.expect_error(p_sql text, p_message text) returns void language plpgsql as $$
begin
  execute p_sql;
  raise exception 'expected % but it succeeded: %', p_message, p_sql;
exception when others then
  if sqlerrm <> p_message then
    raise exception 'expected % but got %: %', p_message, sqlerrm, p_sql;
  end if;
end;
$$;

create function pg_temp.as_user(p_user uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;

-- 1. 현지 시각 → UTC: 서머타임으로 두 번 나오는 시각은 앞의 것, 사라지는 시각은 그날의 다음 유효 시각.
do $$
declare
  got timestamptz;
  cases text[][] := array[
    ['2027-03-14', '02:30', 'America/New_York', '2027-03-14 07:00:00+00'],   -- 사라짐 → 03:00 EDT
    ['2027-03-14', '03:00', 'America/New_York', '2027-03-14 07:00:00+00'],
    ['2027-11-07', '01:30', 'America/New_York', '2027-11-07 05:30:00+00'],   -- 두 번 → 앞(EDT)
    ['2027-11-07', '02:00', 'America/New_York', '2027-11-07 07:00:00+00'],
    ['2027-03-28', '02:30', 'Europe/Berlin',    '2027-03-28 01:00:00+00'],   -- 사라짐 → 03:00 CEST
    ['2027-10-31', '02:30', 'Europe/Berlin',    '2027-10-31 00:30:00+00'],   -- 두 번 → 앞(CEST)
    ['2027-10-03', '02:15', 'Australia/Lord_Howe', '2027-10-02 15:30:00+00'], -- 30분 전환
    ['2026-12-14', '14:00', 'Asia/Seoul',       '2026-12-14 05:00:00+00']];
begin
  for i in 1..array_length(cases, 1) loop
    got := private.reminder_local_to_utc(cases[i][1]::date, cases[i][2]::time, cases[i][3]);
    if got <> cases[i][4]::timestamptz then
      raise exception '% % % → % (expected %)', cases[i][1], cases[i][2], cases[i][3], got, cases[i][4];
    end if;
  end loop;
end;
$$;
select pass('현지 시각을 UTC로 바꿀 때 서머타임 중복 시각은 앞의 것, 사라진 시각은 다음 유효 시각을 쓴다');

-- 2. 권한과 설치 등록
set local role anon;
do $$
begin
  begin
    perform public.register_reminder_target('A PC', repeat('a', 64));
    raise exception 'anon registered a target';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.reminder_target_due(gen_random_uuid(), repeat('a', 64));
    raise exception 'anon read due reminders';
  exception when insufficient_privilege then null;
  end;
end;
$$;
reset role;
select pg_temp.as_user('20000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  a1 jsonb;
  again jsonb;
begin
  perform pg_temp.expect_error($q$select public.register_reminder_target('A PC', 'short')$q$, 'INVALID_SECRET');
  perform pg_temp.expect_error($q$select public.register_reminder_target('   ', repeat('a', 64))$q$, 'INVALID_NAME');
  a1 := public.register_reminder_target('집 PC', repeat('a', 64));
  again := public.register_reminder_target('다른 이름', repeat('a', 64));
  if a1->>'id' is distinct from again->>'id' or again->>'name' <> '집 PC' then
    raise exception 'same secret should return the same target: % / %', a1, again;
  end if;
  insert into t values ('a1', (a1->>'id')::uuid);
  insert into t values ('a2', (public.register_reminder_target('회사 PC', repeat('b', 64))->>'id')::uuid);
  if jsonb_array_length(public.list_reminder_targets()) <> 2 then
    raise exception 'targets: %', public.list_reminder_targets();
  end if;
end;
$$;
reset role;
select pg_temp.as_user('20000000-0000-4000-8000-000000000002');
set local role authenticated;
do $$
begin
  -- 다른 계정은 같은 비밀로 남의 설치를 가로챌 수 없다.
  perform pg_temp.expect_error($q$select public.register_reminder_target('B', repeat('a', 64))$q$, 'TARGET_UNAUTHORIZED');
  insert into t values ('b1', (public.register_reminder_target('B PC', repeat('c', 64))->>'id')::uuid);
end;
$$;
reset role;
select pass('설치 등록은 로그인한 사용자만 하고, 같은 비밀은 같은 설치이며, 남의 설치 비밀로는 등록할 수 없다');

-- 3. 서울 평일 14시 알람 만들기
select pg_temp.as_user('20000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  a1 uuid := (select id from t where name = 'a1');
  created jsonb;
  again jsonb;
  listed jsonb;
begin
  perform pg_temp.expect_error(format($q$select public.create_reminder(gen_random_uuid(), %L, '영어', 'weekly', '14:00', 'Mars/Base', null, array[1])$q$, a1), 'INVALID_TIME_ZONE');
  perform pg_temp.expect_error(format($q$select public.create_reminder(gen_random_uuid(), %L, '영어', 'weekly', '14:00', 'posix/Asia/Seoul', null, array[1])$q$, a1), 'INVALID_TIME_ZONE');
  perform pg_temp.expect_error(format($q$select public.create_reminder(gen_random_uuid(), %L, '영어', 'weekly', '24:00', 'Asia/Seoul', null, array[1])$q$, a1), 'INVALID_TIME');
  perform pg_temp.expect_error(format($q$select public.create_reminder(gen_random_uuid(), %L, '영어', 'weekly', '14:00', 'Asia/Seoul', null, array[8])$q$, a1), 'INVALID_RULE');
  perform pg_temp.expect_error(format($q$select public.create_reminder(gen_random_uuid(), %L, '영어', 'once', '14:00', 'Asia/Seoul', '2026-12-11', null)$q$, a1), 'PAST_TIME');
  perform pg_temp.expect_error(format($q$select public.create_reminder(gen_random_uuid(), %L, '영어', 'weekly', '14:00', 'Asia/Seoul', null, array[1])$q$,
    (select id from t where name = 'b1')), 'TARGET_NOT_FOUND');

  created := public.create_reminder('20000000-0000-4000-8000-0000000000f1', a1, '영어 공부', 'weekly', '14:00', 'Asia/Seoul', null, array[5, 1, 2, 3, 4]);
  again := public.create_reminder('20000000-0000-4000-8000-0000000000f1', a1, '다른 제목', 'once', '09:00', 'UTC', '2027-01-01', null);
  if created->>'id' is distinct from again->>'id' or again->>'title' <> '영어 공부' then
    raise exception 'request_id did not dedupe: % / %', created, again;
  end if;
  insert into t values ('weekly', (created->>'id')::uuid);
  -- 금요일 15:00(서울)에 만들었으니 다음은 월요일 14:00 서울 = 05:00 UTC. 원래 현지 기준 값이 그대로 나온다.
  listed := public.list_reminders()->0;
  if listed->>'local_time' <> '14:00' or listed->>'time_zone' <> 'Asia/Seoul' or listed->'weekdays' <> '[1, 2, 3, 4, 5]'::jsonb
     or (listed->'next'->>'fire_at')::timestamptz <> '2026-12-14 05:00:00+00' then
    raise exception 'weekly reminder: %', listed;
  end if;
end;
$$;
reset role;
select pass('알람은 자기 설치에만 만들고, 현지 시각·시간대·요일을 그대로 두며 다음 발생을 원래 지역 기준으로 계산한다');

-- 4. 대상 설치만 발생 건을 본다
select pg_temp.set_clock('2026-12-14 05:00:30+00');
select pg_temp.as_user('20000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  due jsonb;
begin
  due := public.reminder_target_due((select id from t where name = 'a1'), repeat('a', 64), 60);
  if jsonb_array_length(due) <> 1 or due->0->>'title' <> '영어 공부' or (due->0->>'overdue')::boolean is not true
     or (due->0->>'fire_seq')::int <> 1 then
    raise exception 'due on a1: %', due;
  end if;
  insert into t values ('occ1', (due->0->>'occurrence_id')::uuid);
  if public.reminder_target_due((select id from t where name = 'a2'), repeat('b', 64), 60) <> '[]'::jsonb then
    raise exception 'a2 saw a1 reminder';
  end if;
  perform pg_temp.expect_error(format($q$select public.reminder_target_due(%L, %L)$q$, (select id from t where name = 'a1'), repeat('b', 64)), 'TARGET_UNAUTHORIZED');
end;
$$;
reset role;
select pg_temp.as_user('20000000-0000-4000-8000-000000000002');
set local role authenticated;
do $$
begin
  perform pg_temp.expect_error(format($q$select public.reminder_target_due(%L, %L)$q$, (select id from t where name = 'a1'), repeat('a', 64)), 'TARGET_UNAUTHORIZED');
  perform pg_temp.expect_error(format($q$select public.reminder_act(%L, %L, %L, 1, 'done')$q$,
    (select id from t where name = 'a1'), repeat('a', 64), (select id from t where name = 'occ1')), 'TARGET_UNAUTHORIZED');
  perform pg_temp.expect_error(format($q$select public.reminder_act(%L, %L, %L, 1, 'done')$q$,
    (select id from t where name = 'b1'), repeat('c', 64), (select id from t where name = 'occ1')), 'NOT_FOUND');
end;
$$;
reset role;
select pass('발생 건은 배정된 설치만 보고, 다른 설치·다른 계정은 비밀을 알아도 보거나 소비할 수 없다');

-- 5. 완료·연기는 같은 fire_seq로 여러 번 내도 한 동작만 확정된다
select pg_temp.as_user('20000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  a1 uuid := (select id from t where name = 'a1');
  occ uuid := (select id from t where name = 'occ1');
  res jsonb;
begin
  perform pg_temp.expect_error(format($q$select public.reminder_act(%L, %L, %L, 1, 'done')$q$,
    (select id from t where name = 'a2'), repeat('b', 64), occ), 'NOT_FOUND');
  perform pg_temp.expect_error(format($q$select public.reminder_act(%L, %L, %L, 1, 'later')$q$, a1, repeat('a', 64), occ), 'INVALID_ACTION');

  res := public.reminder_act(a1, repeat('a', 64), occ, 1, 'snooze');
  if (res->>'applied')::boolean is not true or (res->'occurrence'->>'fire_seq')::int <> 2
     or (res->'occurrence'->>'fire_at')::timestamptz <> '2026-12-14 05:10:30+00' then
    raise exception 'snooze: %', res;
  end if;
  -- 같은 화면에서 한 번 더 누르거나(연기), 다른 버튼(완료)을 눌러도 이미 확정된 연기만 남는다.
  res := public.reminder_act(a1, repeat('a', 64), occ, 1, 'snooze');
  if (res->>'applied')::boolean or (res->'occurrence'->>'fire_seq')::int <> 2 then
    raise exception 'second snooze applied: %', res;
  end if;
  res := public.reminder_act(a1, repeat('a', 64), occ, 1, 'done');
  if (res->>'applied')::boolean or res->'occurrence'->>'status' <> 'pending' then
    raise exception 'stale done applied: %', res;
  end if;
  -- 연기한 시각 전에는 완료할 수 없다.
  perform pg_temp.expect_error(format($q$select public.reminder_act(%L, %L, %L, 2, 'done')$q$, a1, repeat('a', 64), occ), 'NOT_DUE');
  -- 연기한 시각 1초 전에도 완료·연기를 받지 않는다(다시 울리기 전에 끝내 버리지 않게).
  perform pg_temp.set_clock('2026-12-14 05:10:29+00');
  perform pg_temp.expect_error(format($q$select public.reminder_act(%L, %L, %L, 2, 'done')$q$, a1, repeat('a', 64), occ), 'NOT_DUE');
  perform pg_temp.expect_error(format($q$select public.reminder_act(%L, %L, %L, 2, 'snooze')$q$, a1, repeat('a', 64), occ), 'NOT_DUE');
  perform pg_temp.set_clock('2026-12-14 05:10:30+00');
  res := public.reminder_act(a1, repeat('a', 64), occ, 2, 'done');
  if (res->>'applied')::boolean is not true or res->'occurrence'->>'status' <> 'done'
     or (res->'next'->>'fire_at')::timestamptz <> '2026-12-15 05:00:00+00' then
    raise exception 'done: %', res;
  end if;
  res := public.reminder_act(a1, repeat('a', 64), occ, 2, 'done');
  if (res->>'applied')::boolean or (res->'next'->>'fire_at')::timestamptz <> '2026-12-15 05:00:00+00' then
    raise exception 'second done applied: %', res;
  end if;
end;
$$;
reset role;
select pass('같은 발생 건의 완료·10분 연기는 fire_seq가 맞는 첫 요청만 확정되고, 연기한 시각 전에는 완료할 수 없다');

-- 6. 며칠 놓치면 가장 최근 한 건만 열어 둔다
select pg_temp.set_clock('2026-12-17 06:00:00+00');
select pg_temp.as_user('20000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  due jsonb;
begin
  due := public.reminder_target_due((select id from t where name = 'a1'), repeat('a', 64), 60);
  if jsonb_array_length(due) <> 1 or (due->0->>'scheduled_for')::timestamptz <> '2026-12-17 05:00:00+00'
     or (due->0->>'overdue')::boolean is not true then
    raise exception 'catch-up: %', due;
  end if;
end;
$$;
reset role;
do $$
declare
  got text[] := (select array_agg(status || ' ' || to_char(scheduled_for at time zone 'UTC', 'MM-DD') order by scheduled_for)
    from public.reminder_occurrences where reminder_id = (select id from t where name = 'weekly'));
begin
  if got <> array['done 12-14', 'missed 12-15', 'pending 12-17'] then
    raise exception 'occurrences: %', got;
  end if;
end;
$$;
select pass('며칠 놓치면 앞의 것은 missed로 닫고 가장 최근(목요일) 한 건만 열어 둔다');

-- 7. 일회 알람은 완료하면 끝나고, 해지한 설치는 더 받지 못한다
select pg_temp.as_user('20000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  a1 uuid := (select id from t where name = 'a1');
  once jsonb;
  due jsonb;
  res jsonb;
begin
  once := public.create_reminder(gen_random_uuid(), a1, '병원 예약', 'once', '15:30', 'Asia/Seoul', '2026-12-17', null);
  perform pg_temp.set_clock('2026-12-17 06:30:00+00');
  due := public.reminder_target_due(a1, repeat('a', 64), 60);
  select x into due from jsonb_array_elements(due) x where x->>'reminder_id' = once->>'id';
  res := public.reminder_act(a1, repeat('a', 64), (due->>'occurrence_id')::uuid, 1, 'done');
  if (res->>'applied')::boolean is not true or res->'next' <> 'null'::jsonb then
    raise exception 'once done: %', res;
  end if;
  if (select x->>'active' from jsonb_array_elements(public.list_reminders()) x where x->>'id' = once->>'id') <> 'false' then
    raise exception 'once reminder still active';
  end if;
  perform public.revoke_reminder_target(a1);
  perform pg_temp.expect_error(format($q$select public.reminder_target_due(%L, %L)$q$, a1, repeat('a', 64)), 'TARGET_UNAUTHORIZED');
end;
$$;
reset role;
select pass('일회 알람은 완료하면 끝나고, 해지한 설치는 발생 건을 더 받지 못한다');

-- 8. 지운 알람의 request_id로 늦게 다시 만들기를 보내도 되살아나지 않는다
select pg_temp.as_user('20000000-0000-4000-8000-000000000002');
set local role authenticated;
do $$
declare
  b1 uuid := (select id from t where name = 'b1');
  req uuid := gen_random_uuid();
  created jsonb;
begin
  created := public.create_reminder(req, b1, '지울 알람', 'weekly', '09:00', 'Asia/Seoul', null, array[1, 2, 3, 4, 5]);
  -- 지우기 전 재시도는 같은 알람.
  if public.create_reminder(req, b1, '지울 알람', 'weekly', '09:00', 'Asia/Seoul', null, array[1, 2, 3, 4, 5])->>'id' <> created->>'id' then
    raise exception 'retry before delete returned another reminder';
  end if;
  perform public.delete_reminder((created->>'id')::uuid);
  perform pg_temp.expect_error(format($q$select public.create_reminder(%L, %L, '지울 알람', 'weekly', '09:00', 'Asia/Seoul', null, array[1, 2, 3, 4, 5])$q$,
    req, b1), 'REMINDER_DELETED');
  if exists (select 1 from jsonb_array_elements(public.list_reminders()) x where x->>'title' = '지울 알람') then
    raise exception 'deleted reminder came back';
  end if;
  if public.reminder_target_due(b1, repeat('c', 64), 10080) <> '[]'::jsonb then
    raise exception 'deleted reminder still due: %', public.reminder_target_due(b1, repeat('c', 64), 10080);
  end if;
  perform pg_temp.expect_error(format('select public.delete_reminder(%L)', created->>'id'), 'NOT_FOUND');
  -- 새 request_id는 새 알람을 만든다.
  if public.create_reminder(gen_random_uuid(), b1, '지울 알람', 'weekly', '09:00', 'Asia/Seoul', null, array[1, 2, 3, 4, 5])->>'id' = created->>'id' then
    raise exception 'new request reused deleted id';
  end if;
  -- 지운 표시는 직접 읽거나 지울 수 없다.
  perform pg_temp.expect_error('select count(*) from public.reminder_deleted_requests', 'permission denied for table reminder_deleted_requests');
end;
$$;
reset role;
select pass('지운 알람의 request_id로 늦게 다시 만들어도 되살아나지 않고 REMINDER_DELETED를 준다');

select * from finish();
rollback;
