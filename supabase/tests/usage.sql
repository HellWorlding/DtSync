-- pgTAP 테스트: PR-23 계정별 저장·받기 한도와 사용량.
-- 가상 사용자 A/B와 가상 파일 메타데이터만 쓰고 트랜잭션을 되돌린다. Storage 업로드는 storage.objects 행으로 흉내 낸다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(7);

insert into auth.users (id, email) values
  ('23000000-0000-4000-8000-00000000000a', 'pr23-a@example.test'),
  ('23000000-0000-4000-8000-00000000000b', 'pr23-b@example.test');

create temp table t (name text primary key, id uuid, object_key text);
grant all on t to anon, authenticated;

create function pg_temp.expect_error(p_sql text, p_message text) returns text language plpgsql as $$
declare
  detail text;
begin
  execute p_sql;
  raise exception 'expected % but it succeeded: %', p_message, p_sql;
exception when others then
  if sqlerrm <> p_message then
    raise exception 'expected % but got %: %', p_message, sqlerrm, p_sql;
  end if;
  get stacked diagnostics detail = pg_exception_detail;
  return detail;
end;
$$;

create function pg_temp.as_user(p_user uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;

-- 서비스 권한으로 Storage 업로드를 흉내 내고 확정한다.
create function pg_temp.upload(p_name text, p_size bigint) returns void language plpgsql as $$
declare
  key text := (select object_key from t where name = p_name);
  owner uuid := (select owner_id from public.items where id = (select id from t where name = p_name));
begin
  insert into storage.objects (bucket_id, name, owner_id, metadata)
  values ('inbox-files', key, owner::text, jsonb_build_object('size', p_size));
end;
$$;

-- 1. 저장량은 텍스트 본문 + ready 실제 크기 + pending 예약 크기다. 지운 항목은 세지 않는다.
select pg_temp.as_user('23000000-0000-4000-8000-00000000000a');
set local role authenticated;
do $$
declare
  usage jsonb := public.get_usage();
  r jsonb;
begin
  if (usage->'storage'->>'used')::bigint <> 0 or (usage->'storage'->>'limit')::bigint <> 1073741824
     or (usage->'download'->>'limit')::bigint <> 2147483648 or (usage->'download'->>'used')::bigint <> 0
     or usage->'download'->>'resets_at' is null or usage->'ai'->>'limit' is null then
    raise exception 'unexpected default usage: %', usage;
  end if;
  r := public.send_text(gen_random_uuid(), null, '가상 메모 열 글자');
  insert into t values ('memo', (r->>'id')::uuid, null);
  r := public.begin_file('23000000-0000-4000-8000-000000000101', null, '가상 보고서.pdf', 40, null);
  insert into t values ('report', (r->>'id')::uuid, r->>'object_key');
  r := public.begin_file(gen_random_uuid(), null, '가상 사진.png', 30, 'image/png');
  insert into t values ('photo', (r->>'id')::uuid, r->>'object_key');
  usage := public.get_usage();
  if (usage->'storage'->>'used')::bigint <> octet_length('가상 메모 열 글자') + 40 + 30 then
    raise exception 'storage used does not count text and reservations: %', usage;
  end if;
  perform public.delete_item((select id from t where name = 'memo'));
  if (public.get_usage()->'storage'->>'used')::bigint <> 70 then
    raise exception 'deleted text still counted: %', public.get_usage();
  end if;
end;
$$;
reset role;
select pg_temp.upload('report', 40);
select pg_temp.as_user('23000000-0000-4000-8000-00000000000a');
set local role authenticated;
do $$
begin
  if public.finish_file((select id from t where name = 'report'))->>'state' <> 'ready' then
    raise exception 'report not ready';
  end if;
  if (public.get_usage()->'storage'->>'used')::bigint <> 70 then
    raise exception 'finish changed the counted size: %', public.get_usage();
  end if;
end;
$$;
select pass('저장량은 텍스트와 확정·예약 파일 크기를 더하고 지운 항목은 빼며 확정 때 변하지 않는다');

-- 2. 계정 한도를 넘는 예약·텍스트는 STORAGE_LIMIT. 경계값까지는 받고 같은 요청 재시도는 기존 결과를 준다.
reset role;
insert into private.usage_limits (owner_id, storage_bytes) values ('23000000-0000-4000-8000-00000000000a', 100);
select pg_temp.as_user('23000000-0000-4000-8000-00000000000a');
set local role authenticated;
do $$
declare
  detail jsonb;
  r jsonb;
begin
  detail := pg_temp.expect_error(
    $q$select public.begin_file(gen_random_uuid(), null, '넘침.bin', 31, null)$q$, 'STORAGE_LIMIT')::jsonb;
  if detail <> '{"used": 70, "limit": 100, "requested": 31}'::jsonb then
    raise exception 'unexpected STORAGE_LIMIT detail: %', detail;
  end if;
  perform pg_temp.expect_error($q$select public.send_text(gen_random_uuid(), null, repeat('x', 31))$q$, 'STORAGE_LIMIT');
  r := public.begin_file(gen_random_uuid(), null, '경계.bin', 30, null);
  insert into t values ('edge', (r->>'id')::uuid, r->>'object_key');
  -- 이미 예약한 요청의 재시도는 한도와 무관하게 같은 항목을 돌려준다.
  r := public.begin_file('23000000-0000-4000-8000-000000000101', null, '가상 보고서.pdf', 40, null);
  if (r->>'id')::uuid <> (select id from t where name = 'report') then
    raise exception 'retry of an existing request was rejected or duplicated: %', r;
  end if;
  if (public.get_usage()->'storage') <> '{"used": 100, "limit": 100}'::jsonb then
    raise exception 'usage after the edge reservation: %', public.get_usage();
  end if;
end;
$$;
select pass('한도를 넘는 파일 예약과 텍스트는 STORAGE_LIMIT이고 경계값과 기존 요청 재시도는 받는다');

-- 3. 업로드를 그만두면 예약을 돌려받는다. ready는 그대로이고 남의 항목은 없는 것과 같다.
do $$
declare
  r jsonb;
begin
  r := public.cancel_file((select id from t where name = 'photo'));
  if r->>'state' <> 'deleted' then raise exception 'cancel did not delete the reservation: %', r; end if;
  if (public.get_usage()->'storage'->>'used')::bigint <> 70 then
    raise exception 'cancelled reservation still counted: %', public.get_usage();
  end if;
  if private.can_create_file_object((select object_key from t where name = 'photo')) then
    raise exception 'cancelled reservation still accepts an upload';
  end if;
  if public.cancel_file((select id from t where name = 'report'))->>'state' <> 'ready' then
    raise exception 'cancel changed a ready file';
  end if;
  if public.cancel_file((select id from t where name = 'photo'))->>'state' <> 'deleted' then
    raise exception 'second cancel did not report deleted';
  end if;
  r := public.begin_file(gen_random_uuid(), null, '다시.bin', 30, null);
  if r->>'state' <> 'pending' then raise exception 'space was not returned: %', r; end if;
  perform public.cancel_file((r->>'id')::uuid);
  perform pg_temp.as_user('23000000-0000-4000-8000-00000000000b');
  perform pg_temp.expect_error(format('select public.cancel_file(%L)', (select id from t where name = 'edge')), 'NOT_FOUND');
  perform pg_temp.as_user('23000000-0000-4000-8000-00000000000a');
  if (select count(*) from public.items) <> 1 then
    raise exception 'pending reservations became visible';
  end if;
end;
$$;
reset role;
do $$
begin
  if not exists (select 1 from public.items where id = (select id from t where name = 'photo')
                 and deleted_at is not null and cleanup_next_at is not null and original_name is null) then
    raise exception 'cancelled reservation is not queued for cleanup';
  end if;
  if (select state from public.items where id = (select id from t where name = 'edge')) <> 'pending' then
    raise exception 'another account cancelled the reservation';
  end if;
end;
$$;
select pass('cancel_file은 pending 예약만 지워 공간을 돌려주고 정리 대상으로 남기며 ready·남의 항목은 바꾸지 않는다');

-- 4. 받기 허가 없이는 소유자도 읽지 못한다. 허가는 하루 바이트를 한 번만 세고, 만료되면 다시 센다.
select pg_temp.as_user('23000000-0000-4000-8000-00000000000a');
set local role authenticated;
do $$
declare
  report uuid := (select id from t where name = 'report');
  report_key text := (select object_key from t where name = 'report');
  first jsonb;
  second jsonb;
begin
  if exists (select 1 from storage.objects where name = report_key) then
    raise exception 'owner can read without a grant';
  end if;
  first := public.authorize_download(report);
  second := public.authorize_download(report);
  if (first->>'counted')::boolean is not true or (first->>'used')::bigint <> 40
     or (second->>'counted')::boolean or (second->>'used')::bigint <> 40 then
    raise exception 'grant reuse counted twice: % / %', first, second;
  end if;
  if not exists (select 1 from storage.objects where name = report_key) then
    raise exception 'owner cannot read with a grant';
  end if;
  perform pg_temp.expect_error(format('select public.authorize_download(%L)', (select id from t where name = 'edge')), 'NOT_FOUND');
  perform pg_temp.as_user('23000000-0000-4000-8000-00000000000b');
  if exists (select 1 from storage.objects where name = report_key) then
    raise exception 'another account reads with the owner''s grant';
  end if;
  perform pg_temp.expect_error(format('select public.authorize_download(%L)', report), 'NOT_FOUND');
  perform pg_temp.as_user('23000000-0000-4000-8000-00000000000a');
end;
$$;
reset role;
update private.download_grants set expires_at = now() - interval '1 second'
where owner_id = '23000000-0000-4000-8000-00000000000a';
select pg_temp.as_user('23000000-0000-4000-8000-00000000000a');
set local role authenticated;
do $$
declare
  report uuid := (select id from t where name = 'report');
  again jsonb;
begin
  if exists (select 1 from storage.objects where name = (select object_key from t where name = 'report')) then
    raise exception 'expired grant still reads';
  end if;
  again := public.authorize_download(report);
  if (again->>'counted')::boolean is not true or (again->>'used')::bigint <> 80 then
    raise exception 'expired grant was not counted again: %', again;
  end if;
  if (public.get_usage()->'download'->>'used')::bigint <> 80 then
    raise exception 'usage does not show downloads: %', public.get_usage();
  end if;
end;
$$;
select pass('받기 허가가 있을 때만 읽고 같은 허가 안의 반복은 한 번만 세며 만료 뒤에는 다시 센다');

-- 5. 하루 받기 한도를 넘으면 DOWNLOAD_LIMIT과 다시 채워지는 시각. 텍스트 읽기·삭제·사용량 확인은 된다.
reset role;
update private.usage_limits set daily_download_bytes = 100 where owner_id = '23000000-0000-4000-8000-00000000000a';
update private.download_grants set expires_at = now() - interval '1 second'
where owner_id = '23000000-0000-4000-8000-00000000000a';
select pg_temp.as_user('23000000-0000-4000-8000-00000000000a');
set local role authenticated;
do $$
declare
  detail jsonb;
  memo uuid;
begin
  detail := pg_temp.expect_error(format('select public.authorize_download(%L)', (select id from t where name = 'report')),
    'DOWNLOAD_LIMIT')::jsonb;
  if (detail->>'used')::bigint <> 80 or (detail->>'limit')::bigint <> 100 or (detail->>'requested')::bigint <> 40
     or (detail->>'resets_at')::timestamptz <> date_trunc('day', now()) + interval '1 day' then
    raise exception 'unexpected DOWNLOAD_LIMIT detail: %', detail;
  end if;
  if exists (select 1 from storage.objects where name = (select object_key from t where name = 'report')) then
    raise exception 'refused download still reads';
  end if;
  if (public.get_usage()->'download'->>'used')::bigint <> 80 then
    raise exception 'refused download was counted';
  end if;
  memo := (public.send_text(gen_random_uuid(), null, '한도 뒤 메모')->>'id')::uuid;
  if public.get_item(memo)->>'body' <> '한도 뒤 메모' then raise exception 'text read failed after the limit'; end if;
  perform public.delete_item((select id from t where name = 'report'));
  if (public.get_usage()->'storage'->>'used')::bigint <> 30 + octet_length('한도 뒤 메모') then
    raise exception 'delete did not free space: %', public.get_usage();
  end if;
end;
$$;
select pass('받기 한도를 넘으면 이유와 다시 채워지는 시각을 주고 텍스트 읽기·삭제·사용량 확인은 그대로 된다');

-- 6. AI 설명 사용량은 PR-15 하루 예산과 같은 기록을 센다.
reset role;
insert into private.summary_calls (owner_id) values
  ('23000000-0000-4000-8000-00000000000a'), ('23000000-0000-4000-8000-00000000000a'),
  ('23000000-0000-4000-8000-00000000000b');
insert into private.summary_calls (owner_id, started_at) values
  ('23000000-0000-4000-8000-00000000000a', date_trunc('day', now()) - interval '1 second');
insert into t select 'ai_limit', null, daily_calls::text from private.summary_settings;
select pg_temp.as_user('23000000-0000-4000-8000-00000000000a');
set local role authenticated;
do $$
declare
  ai jsonb := public.get_usage()->'ai';
begin
  if (ai->>'used')::int <> 2 or ai->>'limit' <> (select object_key from t where name = 'ai_limit')
     or (ai->>'resets_at')::timestamptz <> date_trunc('day', now()) + interval '1 day' then
    raise exception 'unexpected ai usage: %', ai;
  end if;
end;
$$;
select pass('AI 설명 사용량은 오늘 이 계정의 호출만 세고 설명 예산 설정을 한도로 보여 준다');

-- 7. 한도와 사용량은 계정마다 따로다. 로그인하지 않으면 부를 수 없다.
do $$
declare
  usage jsonb;
begin
  perform pg_temp.as_user('23000000-0000-4000-8000-00000000000b');
  usage := public.get_usage();
  if (usage->'storage') <> '{"used": 0, "limit": 1073741824}'::jsonb
     or (usage->'download'->>'used')::bigint <> 0 or (usage->'ai'->>'used')::int <> 1 then
    raise exception 'B sees A''s usage or limits: %', usage;
  end if;
  perform public.begin_file(gen_random_uuid(), null, 'B 파일.bin', 1000, null);
  perform set_config('request.jwt.claim.sub', '', true);
  perform pg_temp.expect_error('select public.get_usage()', 'UNAUTHENTICATED');
  perform pg_temp.expect_error(format('select public.cancel_file(%L)', gen_random_uuid()), 'UNAUTHENTICATED');
  perform pg_temp.expect_error(format('select public.authorize_download(%L)', gen_random_uuid()), 'UNAUTHENTICATED');
end;
$$;
reset role;
do $$
begin
  if has_table_privilege('authenticated', 'private.usage_limits', 'select')
     or has_table_privilege('authenticated', 'private.download_grants', 'insert')
     or has_function_privilege('anon', 'public.get_usage()', 'execute') then
    raise exception 'usage tables or functions are exposed';
  end if;
end;
$$;
select pass('한도·사용량은 계정마다 따로이고 로그인 없이 부를 수 없으며 한도 표는 서비스 권한 전용이다');

select * from finish();
rollback;
