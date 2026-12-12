-- pgTAP 테스트: PR-21 알람 편집. 시각·설치를 바꾸면 열린 발생 건이 새 규칙으로 바뀌고, 예전 발생 ID로는 되살릴 수 없다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(7);

insert into auth.users (id, email) values
  ('21000000-0000-4000-8000-000000000001', 'pr21-a@example.test'),
  ('21000000-0000-4000-8000-000000000002', 'pr21-b@example.test');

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

-- 준비: A 계정의 두 설치(회사 맥 Chrome, 집 Windows Chrome)와 B 계정의 설치 하나.
select pg_temp.as_user('21000000-0000-4000-8000-000000000001');
set local role authenticated;
insert into t values ('t1', (public.register_reminder_target('Chrome', repeat('a', 64))->>'id')::uuid);
insert into t values ('t2', (public.register_reminder_target('Chrome', repeat('b', 64))->>'id')::uuid);
reset role;
select pg_temp.as_user('21000000-0000-4000-8000-000000000002');
set local role authenticated;
insert into t values ('b1', (public.register_reminder_target('B Chrome', repeat('c', 64))->>'id')::uuid);
reset role;

-- 1. 같은 이름의 두 설치를 이름으로 구별할 수 있게 바꾼다. 남의 설치는 바꿀 수 없다.
select pg_temp.as_user('21000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  t1 uuid := (select id from t where name = 't1');
  renamed jsonb;
begin
  renamed := public.rename_reminder_target(t1, '  회사 맥 Chrome ');
  if renamed->>'name' <> '회사 맥 Chrome' then raise exception 'rename: %', renamed; end if;
  perform public.rename_reminder_target((select id from t where name = 't2'), '집 Windows Chrome');
  if (select array_agg(value->>'name' order by value->>'name') from jsonb_array_elements(public.list_reminder_targets()))
     <> array['집 Windows Chrome', '회사 맥 Chrome'] then
    raise exception 'targets: %', public.list_reminder_targets();
  end if;
  perform pg_temp.expect_error(format($q$select public.rename_reminder_target(%L, '')$q$, t1), 'INVALID_NAME');
  perform pg_temp.expect_error(format($q$select public.rename_reminder_target(%L, 'x')$q$, (select id from t where name = 'b1')), 'NOT_FOUND');
end;
$$;
reset role;
select pass('설치 이름을 바꿔 같은 계정의 여러 Chrome을 구별하고, 남의 설치 이름은 바꿀 수 없다');

-- 2. 표시 방식(알림/팝업)을 저장하고 설치의 예정 목록에도 싣는다.
select pg_temp.as_user('21000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  t1 uuid := (select id from t where name = 't1');
  created jsonb;
  due jsonb;
begin
  perform pg_temp.expect_error(format($q$select public.create_reminder(gen_random_uuid(), %L, '약', 'once', '09:00', 'Asia/Seoul', '2026-12-12', null, 'sound')$q$, t1), 'INVALID_DELIVERY');
  created := public.create_reminder(gen_random_uuid(), t1, '약', 'once', '09:00', 'Asia/Seoul', '2026-12-12', null, 'popup');
  if created->>'delivery' <> 'popup' or (created->'next'->>'fire_at')::timestamptz <> '2026-12-12 00:00:00+00' then
    raise exception 'created: %', created;
  end if;
  insert into t values ('once', (created->>'id')::uuid);
  created := public.create_reminder(gen_random_uuid(), t1, '스탠드업', 'weekly', '14:00', 'Asia/Seoul', null, array[1,2,3,4,5]);
  if created->>'delivery' <> 'notification' or (created->'next'->>'fire_at')::timestamptz <> '2026-12-14 05:00:00+00' then
    raise exception 'weekly default: %', created;
  end if;
  insert into t values ('weekly', (created->>'id')::uuid);
  insert into t values ('weekly_occ1', (created->'next'->>'occurrence_id')::uuid);
  due := public.reminder_target_due(t1, repeat('a', 64), 10080);
  if jsonb_array_length(due) <> 2 or due->0->>'delivery' <> 'popup' or due->1->>'delivery' <> 'notification' then
    raise exception 'due: %', due;
  end if;
end;
$$;
reset role;
select pass('알림/팝업 선택을 저장하고 설치의 예정 목록에 함께 보낸다');

-- 3. 시간을 바꾸면 다음 발생이 바뀌고, 예전 발생 ID로는 완료할 수 없다.
select pg_temp.as_user('21000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  t1 uuid := (select id from t where name = 't1');
  w uuid := (select id from t where name = 'weekly');
  old_occ uuid := (select id from t where name = 'weekly_occ1');
  updated jsonb;
begin
  updated := public.update_reminder(w, t1, '스탠드업', 'weekly', '09:00', 'Asia/Seoul', null, array[1,2,3,4,5]);
  if (updated->'next'->>'fire_at')::timestamptz <> '2026-12-14 00:00:00+00' or (updated->'next'->>'occurrence_id')::uuid = old_occ then
    raise exception 'time change: %', updated;
  end if;
  insert into t values ('weekly_occ2', (updated->'next'->>'occurrence_id')::uuid);
  perform pg_temp.expect_error(format($q$select public.reminder_act(%L, %L, %L, 1, 'done')$q$, t1, repeat('a', 64), old_occ), 'NOT_FOUND');
  -- 같은 규칙으로 요일만 바꿔도 새 규칙을 따른다(월 → 수).
  updated := public.update_reminder(w, t1, '스탠드업', 'weekly', '09:00', 'Asia/Seoul', null, array[3]);
  if (updated->'next'->>'fire_at')::timestamptz <> '2026-12-16 00:00:00+00' or updated->'weekdays' <> '[3]'::jsonb then
    raise exception 'weekday change: %', updated;
  end if;
  updated := public.update_reminder(w, t1, '스탠드업', 'weekly', '09:00', 'Asia/Seoul', null, array[1,2,3,4,5]);
  delete from t where name = 'weekly_occ2';
  insert into t values ('weekly_occ2', (updated->'next'->>'occurrence_id')::uuid);
end;
$$;
reset role;
select pass('시각·요일을 바꾸면 다음 발생이 새 규칙으로 바뀌고, 예전 발생 ID로는 완료할 수 없다');

-- 4. 제목·표시 방식만 바꾸면 연기한 발생 건을 그대로 둔다.
select pg_temp.set_clock('2026-12-14 00:00:30+00');
select pg_temp.as_user('21000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  t1 uuid := (select id from t where name = 't1');
  w uuid := (select id from t where name = 'weekly');
  occ uuid := (select id from t where name = 'weekly_occ2');
  res jsonb;
  updated jsonb;
begin
  res := public.reminder_act(t1, repeat('a', 64), occ, 1, 'snooze');
  if (res->>'applied')::boolean is not true then raise exception 'snooze: %', res; end if;
  updated := public.update_reminder(w, t1, '데일리 스탠드업', 'weekly', '09:00', 'Asia/Seoul', null, array[5,4,3,2,1], 'popup');
  if (updated->'next'->>'occurrence_id')::uuid <> occ or (updated->'next'->>'fire_at')::timestamptz <> '2026-12-14 00:10:30+00'
     or updated->>'title' <> '데일리 스탠드업' or updated->>'delivery' <> 'popup' then
    raise exception 'title-only update reset the snooze: %', updated;
  end if;
end;
$$;
reset role;
select pass('제목·표시 방식만 바꾸면 연기한 발생 건과 시각을 그대로 둔다');

-- 5. 지정 설치를 바꾸면 이전 설치의 예정 목록에서 빠지고, 이미 울린 건은 missed로 닫혀 이전 설치에서 완료해도 되살아나지 않는다.
select pg_temp.set_clock('2026-12-14 00:11:00+00');
select pg_temp.as_user('21000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  t1 uuid := (select id from t where name = 't1');
  t2 uuid := (select id from t where name = 't2');
  w uuid := (select id from t where name = 'weekly');
  occ uuid := (select id from t where name = 'weekly_occ2');
  updated jsonb;
  res jsonb;
  due1 jsonb;
  due2 jsonb;
begin
  updated := public.update_reminder(w, t2, '데일리 스탠드업', 'weekly', '09:00', 'Asia/Seoul', null, array[1,2,3,4,5], 'popup');
  if (updated->>'target_id')::uuid <> t2 or (updated->'next'->>'fire_at')::timestamptz <> '2026-12-15 00:00:00+00' then
    raise exception 'target change: %', updated;
  end if;
  res := public.reminder_act(t1, repeat('a', 64), occ, 2, 'done');
  if (res->>'applied')::boolean or res->'occurrence'->>'status' <> 'missed' or res->'next' <> 'null'::jsonb then
    raise exception 'old target revived it: %', res;
  end if;
  due1 := public.reminder_target_due(t1, repeat('a', 64), 10080);
  due2 := public.reminder_target_due(t2, repeat('b', 64), 10080);
  if exists (select 1 from jsonb_array_elements(due1) e where (e->>'reminder_id')::uuid = w)
     or not exists (select 1 from jsonb_array_elements(due2) e where (e->>'reminder_id')::uuid = w and e->>'delivery' = 'popup') then
    raise exception 'due lists: % / %', due1, due2;
  end if;
  -- 남의 설치로는 옮길 수 없다.
  perform pg_temp.expect_error(format($q$select public.update_reminder(%L, %L, 'x', 'weekly', '09:00', 'Asia/Seoul', null, array[1])$q$,
    w, (select id from t where name = 'b1')), 'TARGET_NOT_FOUND');
end;
$$;
reset role;
select pass('지정 설치를 바꾸면 이전 설치의 예정 목록에서 빠지고, 이전 설치에서 완료해도 되살아나지 않는다');

-- 6. 끝난 일회 알람은 새 날짜로 고쳐 다시 켜고, 지난 시각은 거절한다. 삭제한 알람의 발생 ID로는 완료할 수 없다.
select pg_temp.as_user('21000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  t1 uuid := (select id from t where name = 't1');
  t2 uuid := (select id from t where name = 't2');
  once_id uuid := (select id from t where name = 'once');
  w uuid := (select id from t where name = 'weekly');
  r jsonb;
  occ uuid;
  res jsonb;
begin
  -- 12일 09:00 일회 알람은 놓친 채 지났다. 설치가 목록을 읽으면 그 건이 열려 있다가 완료하면 끝난다.
  r := (select e from jsonb_array_elements(public.list_reminders()) e where (e->>'id')::uuid = once_id);
  occ := (r->'next'->>'occurrence_id')::uuid;
  res := public.reminder_act(t1, repeat('a', 64), occ, 1, 'done');
  r := (select e from jsonb_array_elements(public.list_reminders()) e where (e->>'id')::uuid = once_id);
  if (r->>'active')::boolean or r->'next' <> 'null'::jsonb then raise exception 'once not finished: %', r; end if;
  perform pg_temp.expect_error(format($q$select public.update_reminder(%L, %L, '약', 'once', '09:00', 'Asia/Seoul', '2026-12-13', null)$q$, once_id, t1), 'PAST_TIME');
  r := public.update_reminder(once_id, t1, '약', 'once', '21:00', 'Asia/Seoul', '2026-12-20', null, 'popup');
  if not (r->>'active')::boolean or r->>'finished_at' is not null or (r->'next'->>'fire_at')::timestamptz <> '2026-12-20 12:00:00+00' then
    raise exception 'reopen: %', r;
  end if;

  occ := ((select e from jsonb_array_elements(public.list_reminders()) e where (e->>'id')::uuid = w)->'next'->>'occurrence_id')::uuid;
  perform public.delete_reminder(w);
  perform pg_temp.expect_error(format($q$select public.reminder_act(%L, %L, %L, 1, 'done')$q$, t2, repeat('b', 64), occ), 'NOT_FOUND');
  if exists (select 1 from jsonb_array_elements(public.list_reminders()) e where (e->>'id')::uuid = w) then
    raise exception 'deleted reminder came back';
  end if;
  perform pg_temp.expect_error(format($q$select public.update_reminder(%L, %L, 'x', 'weekly', '09:00', 'Asia/Seoul', null, array[1])$q$, w, t2), 'NOT_FOUND');
end;
$$;
reset role;
select pass('끝난 일회 알람은 새 날짜로 다시 켜고, 삭제한 알람의 오래된 발생 ID로 완료해도 되살아나지 않는다');

-- 7. 다른 계정은 남의 알람을 고칠 수 없고, anon은 편집 함수를 부를 수 없다.
select pg_temp.as_user('21000000-0000-4000-8000-000000000002');
set local role authenticated;
do $$
begin
  perform pg_temp.expect_error(format($q$select public.update_reminder(%L, %L, 'x', 'weekly', '09:00', 'Asia/Seoul', null, array[1])$q$,
    (select id from t where name = 'once'), (select id from t where name = 'b1')), 'NOT_FOUND');
end;
$$;
reset role;
set local role anon;
do $$
begin
  perform public.update_reminder(gen_random_uuid(), gen_random_uuid(), 'x', 'weekly', '09:00', 'Asia/Seoul', null, array[1]);
  raise exception 'anon could update';
exception when insufficient_privilege then
  null;
end;
$$;
reset role;
select pass('다른 계정은 남의 알람을 고칠 수 없고, anon은 편집 함수를 부를 수 없다');

select * from finish();
rollback;
