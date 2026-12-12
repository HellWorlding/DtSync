-- pgTAP 테스트: PR-25 복구 뒤 탈퇴 다시 적용.
-- 가상 사용자 A/B와 가상 파일 메타데이터만 쓰고 트랜잭션을 되돌린다. "백업 복구"는 지운 계정의 행을 다시 넣어 흉내 낸다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(4);

select set_config('storage.allow_delete_query', 'true', true);

insert into auth.users (id, email) values
  ('25000000-0000-4000-8000-00000000000a', 'pr25-a@example.test'),
  ('25000000-0000-4000-8000-00000000000b', 'pr25-b@example.test');

create temp table t (name text primary key, id uuid, object_key text);
grant all on t to anon, authenticated, service_role;

create function pg_temp.expect_error(p_sql text, p_message text) returns void language plpgsql as $$
begin
  execute p_sql;
  raise exception 'expected % but it succeeded: %', p_message, p_sql;
exception when others then
  if sqlerrm not like p_message then
    raise exception 'expected % but got %: %', p_message, sqlerrm, p_sql;
  end if;
end;
$$;

create function pg_temp.as_user(p_user uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', p_user, 'role', 'authenticated',
    'amr', jsonb_build_array(jsonb_build_object('method', 'password', 'timestamp', floor(extract(epoch from now())))))::text, true);
end;
$$;

create function pg_temp.store(p_key text, p_owner uuid) returns void language sql as $$
  insert into storage.objects (bucket_id, name, owner_id, metadata)
  values ('inbox-files', p_key, p_owner::text, jsonb_build_object('size', 10));
$$;

-- 각 계정에 텍스트 하나와 파일 하나.
do $$
declare
  who uuid;
  r jsonb;
begin
  foreach who in array array['25000000-0000-4000-8000-00000000000a', '25000000-0000-4000-8000-00000000000b']::uuid[] loop
    perform pg_temp.as_user(who);
    perform public.send_text(gen_random_uuid(), null, '가상 메모');
    r := public.begin_file(gen_random_uuid(), null, '같은 이름.pdf', 10, null);
    insert into t values (who::text, (r->>'id')::uuid, r->>'object_key');
    perform pg_temp.store(r->>'object_key', who);
    perform public.finish_file((r->>'id')::uuid);
  end loop;
end;
$$;

-- "백업": 지우기 전 A의 계정·항목 행을 따로 둔다.
create temp table backup_user as select * from auth.users where id = '25000000-0000-4000-8000-00000000000a';
create temp table backup_items as select * from public.items where owner_id = '25000000-0000-4000-8000-00000000000a';

-- 1. A가 탈퇴하면 장부에 계정 ID 대신 해시 하나만 남는다.
select pg_temp.as_user('25000000-0000-4000-8000-00000000000a');
set local role authenticated;
select public.erase_my_account();
reset role;
set local role service_role;
create temp table ledger as select * from public.export_erasure_ledger();
reset role;
select ok(
  (select count(*) from ledger) = 1
    and (select subject_hash from ledger) ~ '^[0-9a-f]{64}$'
    and position('25000000' in (select subject_hash from ledger)) = 0
    and not exists (select 1 from information_schema.columns
      where table_schema = 'private' and table_name = 'erasure_ledger' and data_type = 'uuid')
    and not exists (select 1 from auth.users where id = '25000000-0000-4000-8000-00000000000a'),
  '탈퇴하면 장부에 계정 ID가 아닌 해시 하나만 남는다'
);

-- 2. 지우기 전 백업으로 되돌리면 A가 되살아난다. 장부를 다시 적용하면 A만 다시 지우고 원본을 대기열에 넣는다.
-- 복구한 DB에는 장부도 백업 시점(비어 있음)으로 돌아간다.
delete from private.erasure_ledger;
delete from private.erasure_objects;
delete from private.erasures;
insert into auth.users (id, email) select id, email from backup_user;
insert into public.items select * from backup_items;
set local role service_role;
create temp table replayed as select public.replay_erasures(array(select subject_hash from ledger)) as n;
reset role;
select ok(
  (select n from replayed) = 1
    and not exists (select 1 from auth.users where id = '25000000-0000-4000-8000-00000000000a')
    and not exists (select 1 from public.items where owner_id = '25000000-0000-4000-8000-00000000000a')
    and exists (select 1 from private.erasure_objects where object_key = (select object_key from t where name = '25000000-0000-4000-8000-00000000000a'))
    and (select count(*) from private.erasure_ledger) = 1
    and exists (select 1 from auth.users where id = '25000000-0000-4000-8000-00000000000b')
    and (select count(*) from public.items where owner_id = '25000000-0000-4000-8000-00000000000b') = 2
    and exists (select 1 from storage.objects where name = (select object_key from t where name = '25000000-0000-4000-8000-00000000000b')),
  '복구 뒤 장부를 적용하면 되살아난 A만 다시 지우고 원본을 대기열에 넣으며 B는 그대로다'
);

-- 3. 다시 적용해도 같고, 장부 형식이 틀리면 아무것도 하지 않는다.
set local role service_role;
create temp table again as select public.replay_erasures(array(select subject_hash from ledger)) as n;
select pg_temp.expect_error($q$select public.replay_erasures(array['not-a-hash'])$q$, 'INVALID_LEDGER');
select pg_temp.expect_error($q$select public.replay_erasures(array[null::text])$q$, 'INVALID_LEDGER');
reset role;
select ok(
  (select n from again) = 0 and exists (select 1 from auth.users where id = '25000000-0000-4000-8000-00000000000b'),
  '장부를 다시 적용해도 더 지우지 않고, 형식이 틀린 장부는 거절한다'
);

-- 4. 장부 내보내기·적용은 서비스 권한만 부른다.
select ok(
  not has_function_privilege('authenticated', 'public.export_erasure_ledger(timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'public.replay_erasures(text[])', 'execute')
    and not has_function_privilege('anon', 'public.replay_erasures(text[])', 'execute')
    and has_function_privilege('service_role', 'public.replay_erasures(text[])', 'execute')
    and not has_table_privilege('authenticated', 'private.erasure_ledger', 'select'),
  '장부는 서비스 권한으로만 내보내고 적용한다'
);

select * from finish();
rollback;
