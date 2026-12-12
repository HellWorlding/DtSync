-- pgTAP 테스트: PR-24 탈퇴와 사용자 데이터 삭제.
-- 가상 사용자 A/B와 가상 파일 메타데이터만 쓰고 트랜잭션을 되돌린다. Storage 객체는 storage.objects 행으로 흉내 낸다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(6);

-- Storage가 직접 DELETE를 막는 버전에서도 테스트 안에서는 행을 지울 수 있게 한다(cleanup.sql과 같다).
select set_config('storage.allow_delete_query', 'true', true);

insert into auth.users (id, email) values
  ('24000000-0000-4000-8000-00000000000a', 'pr24-a@example.test'),
  ('24000000-0000-4000-8000-00000000000b', 'pr24-b@example.test');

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

-- p_signed_in_ago가 null이면 로그인 시각(amr)이 없는 토큰이다.
create function pg_temp.as_user(p_user uuid, p_signed_in_ago interval default null) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', p_user, 'role', 'authenticated',
    'amr', case when p_signed_in_ago is null then '[]'::jsonb
      else jsonb_build_array(jsonb_build_object('method', 'password', 'timestamp', floor(extract(epoch from now() - p_signed_in_ago))))
    end)::text, true);
end;
$$;

create function pg_temp.store(p_key text, p_owner uuid) returns void language sql as $$
  insert into storage.objects (bucket_id, name, owner_id, metadata)
  values ('inbox-files', p_key, p_owner::text, jsonb_build_object('size', 10));
$$;

-- 계정 행이 몇 개 남았는지: owner_id 열이 있는 모든 public·private 표를 센다.
create function pg_temp.rows_of(p_owner uuid) returns bigint language plpgsql as $$
declare
  rec record;
  total bigint := 0;
  n bigint;
begin
  for rec in select c.table_schema, c.table_name from information_schema.columns c
    join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name and tb.table_type = 'BASE TABLE'
    where c.table_schema in ('public', 'private') and c.column_name = 'owner_id'
  loop
    execute format('select count(*) from %I.%I where owner_id = $1', rec.table_schema, rec.table_name) into n using p_owner;
    total := total + n;
  end loop;
  return total;
end;
$$;

-- 1. 계정 데이터를 가진 모든 표는 계정 삭제를 따라 지워진다(새 표가 빠지면 여기서 걸린다).
do $$
declare
  missing text[];
begin
  select array_agg(format('%s.%s', c.table_schema, c.table_name) order by 1) into missing
  from information_schema.columns c
  join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name and tb.table_type = 'BASE TABLE'
  where c.table_schema in ('public', 'private') and c.column_name = 'owner_id'
    and not exists (
      select 1 from pg_constraint k
      where k.conrelid = format('%I.%I', c.table_schema, c.table_name)::regclass
        and k.contype = 'f' and k.confrelid = 'auth.users'::regclass and k.confdeltype = 'c'
        and k.conkey = array[(select a.attnum from pg_attribute a
          where a.attrelid = k.conrelid and a.attname = 'owner_id')]
    );
  if missing is not null then
    raise exception 'tables whose owner_id does not cascade from auth.users: %', missing;
  end if;
end;
$$;
select pass('owner_id가 있는 모든 표는 auth.users 삭제를 연쇄로 따른다');

-- A와 B에 가상 데이터를 만든다. B에도 A와 같은 이름의 파일이 있다.
select pg_temp.as_user('24000000-0000-4000-8000-00000000000a', interval '1 hour');
set local role authenticated;
do $$
declare
  r jsonb;
begin
  perform public.send_text(gen_random_uuid(), null, '가상 메모');
  r := public.begin_file(gen_random_uuid(), null, '같은 이름.pdf', 10, null);
  insert into t values ('a_ready', (r->>'id')::uuid, r->>'object_key');
  r := public.begin_file(gen_random_uuid(), null, '올리는 중.pdf', 10, null);
  insert into t values ('a_pending', (r->>'id')::uuid, r->>'object_key');
  r := public.begin_file(gen_random_uuid(), null, '지운 파일.pdf', 10, null);
  insert into t values ('a_deleted', (r->>'id')::uuid, r->>'object_key');
  perform public.register_reminder_target('가상 Chrome', repeat('a', 64));
end;
$$;
reset role;
select pg_temp.store((select object_key from t where name = 'a_ready'), '24000000-0000-4000-8000-00000000000a');
select pg_temp.store((select object_key from t where name = 'a_deleted'), '24000000-0000-4000-8000-00000000000a');
-- 행이 없는 A 경로의 객체(늦게 끝난 업로드)
select pg_temp.store('24000000-0000-4000-8000-00000000000a/00000000-0000-4000-8000-0000000000ff', '24000000-0000-4000-8000-00000000000a');
insert into private.usage_limits (owner_id, storage_bytes) values ('24000000-0000-4000-8000-00000000000a', 5000);
select pg_temp.as_user('24000000-0000-4000-8000-00000000000a', interval '1 hour');
set local role authenticated;
do $$
begin
  perform public.finish_file((select id from t where name = 'a_ready'));
  perform public.delete_item((select id from t where name = 'a_deleted'));
end;
$$;
reset role;
select pg_temp.as_user('24000000-0000-4000-8000-00000000000b', interval '1 hour');
set local role authenticated;
do $$
declare
  r jsonb;
begin
  r := public.begin_file(gen_random_uuid(), null, '같은 이름.pdf', 10, null);
  insert into t values ('b_ready', (r->>'id')::uuid, r->>'object_key');
end;
$$;
reset role;
select pg_temp.store((select object_key from t where name = 'b_ready'), '24000000-0000-4000-8000-00000000000b');
select pg_temp.as_user('24000000-0000-4000-8000-00000000000b', interval '1 hour');
set local role authenticated;
select public.finish_file((select id from t where name = 'b_ready'));
reset role;

-- 2. 방금 다시 로그인한 세션이 아니면 지우지 않는다. 로그인하지 않았으면 UNAUTHENTICATED.
select pg_temp.as_user('24000000-0000-4000-8000-00000000000a', interval '1 hour');
set local role authenticated;
select pg_temp.expect_error('select public.erase_my_account()', 'REAUTH_REQUIRED');
select pg_temp.as_user('24000000-0000-4000-8000-00000000000a', null);
select pg_temp.expect_error('select public.erase_my_account()', 'REAUTH_REQUIRED');
select set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claims', '', true);
select pg_temp.expect_error('select public.erase_my_account()', 'UNAUTHENTICATED');
reset role;
select ok(
  exists (select 1 from auth.users where id = '24000000-0000-4000-8000-00000000000a')
    and pg_temp.rows_of('24000000-0000-4000-8000-00000000000a') > 0
    and not exists (select 1 from private.erasures),
  '최근 로그인이 없거나 로그인하지 않은 요청은 아무것도 지우지 않는다'
);

-- 3. 방금 로그인했으면 계정과 모든 행을 지우고, A의 Storage 키만 정리 대기열에 넣는다.
select pg_temp.as_user('24000000-0000-4000-8000-00000000000a', interval '2 minutes');
set local role authenticated;
create temp table erased as select public.erase_my_account() as result;
reset role;
select ok(
  (select (result->>'objects')::integer from erased) = 4
    and not exists (select 1 from auth.users where id = '24000000-0000-4000-8000-00000000000a')
    and pg_temp.rows_of('24000000-0000-4000-8000-00000000000a') = 0
    and (select array_agg(object_key order by object_key) from private.erasure_objects) = (
      select array_agg(k order by k) from unnest(array[
        (select object_key from t where name = 'a_deleted'), (select object_key from t where name = 'a_pending'),
        (select object_key from t where name = 'a_ready'), '24000000-0000-4000-8000-00000000000a/00000000-0000-4000-8000-0000000000ff'
      ]) k)
    and exists (select 1 from public.items where id = (select id from t where name = 'b_ready') and state = 'ready'),
  '계정과 모든 행을 지우고 A 경로의 키 넷(확정·예약·지운 파일·행 없는 객체)만 대기열에 넣으며 B의 같은 이름 파일은 그대로다'
);

-- 4. 열려 있던 세션(남은 액세스 토큰)은 아무것도 읽거나 만들지 못한다.
select pg_temp.as_user('24000000-0000-4000-8000-00000000000a', interval '3 minutes');
set local role authenticated;
do $$
begin
  if jsonb_array_length(public.list_items(null, null, 50)->'items') <> 0 then
    raise exception 'closed account still lists items';
  end if;
  if private.can_read_file_object((select object_key from t where name = 'a_ready')) then
    raise exception 'closed account can still read its object';
  end if;
  if private.can_create_file_object((select object_key from t where name = 'a_pending')) then
    raise exception 'closed account can still upload';
  end if;
end;
$$;
select pg_temp.expect_error($q$select public.send_text(gen_random_uuid(), null, '되살리기')$q$, '%foreign key%');
select pg_temp.expect_error($q$select public.begin_file(gen_random_uuid(), null, 'x.bin', 1, null)$q$, '%foreign key%');
select pg_temp.expect_error('select public.erase_my_account()', 'ACCOUNT_CLOSED');
reset role;
select ok(pg_temp.rows_of('24000000-0000-4000-8000-00000000000a') = 0,
  '지운 계정의 남은 토큰으로는 목록·파일 읽기·업로드·새 항목을 모두 거절하고 다시 지우면 ACCOUNT_CLOSED다');

-- 5. 정리 작업: 중간에 끊겨도 다시 돌리면 남은 키만 지우고, 이미 없는 키는 완료로 본다. B의 객체는 건드리지 않는다.
set local role service_role;
create temp table claimed as select * from public.cleanup_claim_erased(2);
reset role;
-- 첫 묶음 중 하나만 지우고 끊겼다.
delete from storage.objects where bucket_id = 'inbox-files'
  and name = (select object_key from claimed order by object_key limit 1);
set local role service_role;
do $$
declare
  done integer;
  again integer;
  rest text[];
begin
  if (select count(*) from claimed) <> 2 then raise exception 'first claim size'; end if;
  -- 선점한 키는 임대 동안 다시 나가지 않는다.
  if exists (select 1 from public.cleanup_claim_erased(10) c where c.object_key in (select object_key from claimed)) then
    raise exception 'leased keys were claimed again';
  end if;
  done := public.cleanup_complete_erased(array(select object_key from claimed));
  -- 예약만 한 키는 객체가 없으므로 지운 것과 같다. 둘 중 무엇이 a_pending인지에 따라 1~2개다.
  if done < 1 then raise exception 'nothing completed'; end if;
  perform public.cleanup_fail_erased('24000000-0000-4000-8000-00000000000a/x', 'ignored');
end;
$$;
reset role;
-- 임대가 끝났다고 치고 남은 키를 모두 다시 가져가 지운다.
update private.erasure_objects set next_at = now() - interval '1 second';
set local role service_role;
create temp table claimed2 as select * from public.cleanup_claim_erased(10);
reset role;
delete from storage.objects where bucket_id = 'inbox-files' and name in (select object_key from claimed2);
set local role service_role;
do $$
begin
  perform public.cleanup_complete_erased(array(select object_key from claimed2));
  -- 같은 키로 다시 불러도 오류 없이 0이다.
  if public.cleanup_complete_erased(array(select object_key from claimed2)) <> 0 then
    raise exception 'second completion was not a no-op';
  end if;
end;
$$;
reset role;
select ok(
  not exists (select 1 from private.erasure_objects)
    and (select finished_at is not null and object_count = 4 from private.erasures)
    and not exists (select 1 from storage.objects where starts_with(name, '24000000-0000-4000-8000-00000000000a/'))
    and exists (select 1 from storage.objects where name = (select object_key from t where name = 'b_ready')),
  '정리는 끊겨도 남은 키만 다시 지우고 끝나면 의뢰를 끝내며 B의 객체는 남긴다'
);

-- 6. 30일 지난 의뢰 기록은 지운다. 정리 함수는 서비스 권한만, 계정 삭제는 로그인한 사용자만 부른다.
update private.erasures set finished_at = now() - interval '31 days';
set local role service_role;
create temp table purged as select public.cleanup_purge_erasures() as n;
reset role;
select ok(
  (select n from purged) = 1 and not exists (select 1 from private.erasures)
    and not has_function_privilege('authenticated', 'public.cleanup_claim_erased(integer, interval)', 'execute')
    and not has_function_privilege('authenticated', 'public.cleanup_complete_erased(text[])', 'execute')
    and not has_function_privilege('authenticated', 'public.cleanup_purge_erasures(interval)', 'execute')
    and not has_function_privilege('anon', 'public.erase_my_account()', 'execute')
    and has_function_privilege('authenticated', 'public.erase_my_account()', 'execute')
    and not has_table_privilege('authenticated', 'private.erasure_objects', 'select'),
  '끝난 지 30일 지난 의뢰를 지우고 정리 함수와 대기열은 사용자에게 열지 않는다'
);

select * from finish();
rollback;
