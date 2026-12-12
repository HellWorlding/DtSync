-- pgTAP 테스트: PR-16 실행기 등록. 코드는 한 번만 바뀌고, 기기 비밀이 맞고 해지되지 않은 기기만 프로젝트를 다룬다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(6);
insert into auth.users (id, email) values
  ('16000000-0000-4000-8000-000000000001', 'pr16-a@example.test'),
  ('16000000-0000-4000-8000-000000000002', 'pr16-b@example.test');
create temp table t (name text primary key, id uuid, extra text) on commit drop;
grant all on t to anon, authenticated;

select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'anon', true);
set local role anon;
do $$
begin
  begin
    perform public.create_agent_pairing_code();
    raise exception 'anon created a pairing code';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.list_agent_devices();
    raise exception 'anon listed devices';
  exception when insufficient_privilege then null;
  end;
end;
$$;
reset role;

select set_config('request.jwt.claim.sub', '16000000-0000-4000-8000-000000000001', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
set local role authenticated;
do $$
declare
  first jsonb := public.create_agent_pairing_code();
begin
  if first->>'code' !~ '^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$'
     or (first->>'expires_at')::timestamptz > now() + interval '10 minutes' then
    raise exception 'code shape is wrong: %', first;
  end if;
  insert into t values ('code1', null, first->>'code');
  insert into t values ('code2', null, public.create_agent_pairing_code()->>'code');
  insert into t values ('code3', null, public.create_agent_pairing_code()->>'code');
  begin
    perform public.create_agent_pairing_code();
    raise exception 'fourth active code was created';
  exception when program_limit_exceeded then null;
  end;
end;
$$;
select pass('사용자만 등록 코드를 만들고, 쓰지 않은 코드는 셋까지다');

reset role;
-- 만료된 코드를 하나 만든다.
update public.agent_pairing_codes set expires_at = now() - interval '1 second'
where code_hash = private.agent_code_digest((select extra from t where name = 'code3'));
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'anon', true);
set local role anon;
do $$
declare
  code text := (select extra from t where name = 'code1');
  paired jsonb;
begin
  begin
    perform public.exchange_agent_pairing_code(code, E'두 줄\n이름');
    raise exception 'invalid name accepted';
  exception when invalid_parameter_value then null;
  end;
  -- 이름이 틀려 실패한 교환은 코드를 소모하지 않는다. 소문자·공백·하이픈 없는 입력도 같은 코드다.
  paired := public.exchange_agent_pairing_code(lower(replace(code, '-', ' ')), '가짜 맥북');
  if paired->>'device_secret' !~ '^[0-9a-f]{64}$' then
    raise exception 'secret shape is wrong';
  end if;
  insert into t values ('device', (paired->>'device_id')::uuid, paired->>'device_secret');
  begin
    perform public.exchange_agent_pairing_code(code, '두 번째 맥북');
    raise exception 'code exchanged twice';
  exception when invalid_authorization_specification then null;
  end;
  begin
    perform public.exchange_agent_pairing_code((select extra from t where name = 'code3'), '만료 맥북');
    raise exception 'expired code exchanged';
  exception when invalid_authorization_specification then null;
  end;
  begin
    perform public.exchange_agent_pairing_code('0000-0000-0000', '추측 맥북');
    raise exception 'guessed code exchanged';
  exception when invalid_authorization_specification then null;
  end;
end;
$$;
reset role;
do $$
begin
  if (select count(*) from public.agent_devices where owner_id = '16000000-0000-4000-8000-000000000001') <> 1 then
    raise exception 'device count is wrong';
  end if;
end;
$$;
select pass('코드 한 개로 기기 한 대만 등록되고, 만료·추측 코드는 바뀌지 않는다');

set local role anon;
do $$
declare
  device uuid := (select id from t where name = 'device');
  secret text := (select extra from t where name = 'device');
  me jsonb := public.agent_whoami(device, secret);
begin
  if me->>'name' <> '가짜 맥북' or jsonb_array_length(me->'projects') <> 0 then
    raise exception 'whoami is wrong: %', me;
  end if;
  begin
    perform public.agent_whoami(device, repeat('0', 64));
    raise exception 'wrong secret accepted';
  exception when invalid_authorization_specification then null;
  end;
  begin
    perform public.agent_whoami(gen_random_uuid(), secret);
    raise exception 'secret worked for another device id';
  exception when invalid_authorization_specification then null;
  end;
end;
$$;
select pass('기기 비밀이 맞는 기기만 자기 정보를 읽는다');

do $$
declare
  device uuid := (select id from t where name = 'device');
  secret text := (select extra from t where name = 'device');
  project jsonb := public.agent_add_project(device, secret, '  dtsync 저장소 ');
  bad text;
begin
  if project->>'alias' <> 'dtsync 저장소' then
    raise exception 'alias not trimmed: %', project;
  end if;
  insert into t values ('project', (project->>'id')::uuid, null);
  begin
    perform public.agent_add_project(device, secret, 'dtsync 저장소');
    raise exception 'duplicate alias accepted';
  exception when unique_violation then null;
  end;
  foreach bad in array array['/Users/fake/project', '../secret', 'a\b', '.ssh', '', E'줄\n바꿈'] loop
    begin
      perform public.agent_add_project(device, secret, bad);
      raise exception 'path-like alias accepted: %', bad;
    exception when invalid_parameter_value then null;
    end;
  end loop;
  if public.agent_whoami(device, secret)->'projects'->0 ?| array['path', 'local_path'] then
    raise exception 'server returned a path field';
  end if;
  if not public.agent_remove_project(device, secret, (project->>'id')::uuid)
     or public.agent_remove_project(device, secret, (project->>'id')::uuid) then
    raise exception 'remove result is wrong';
  end if;
  insert into t values ('project2', (public.agent_add_project(device, secret, 'notes')->>'id')::uuid, null);
end;
$$;
reset role;
select pass('프로젝트는 별칭으로만 등록되고 경로 모양 별칭은 거절된다');

select set_config('request.jwt.claim.sub', '16000000-0000-4000-8000-000000000002', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
set local role authenticated;
do $$
begin
  if jsonb_array_length(public.list_agent_devices()) <> 0 then
    raise exception 'other account sees devices';
  end if;
  begin
    perform public.revoke_agent_device((select id from t where name = 'device'));
    raise exception 'other account revoked a device';
  exception when no_data_found then null;
  end;
end;
$$;
reset role;
select set_config('request.jwt.claim.sub', '16000000-0000-4000-8000-000000000001', true);
set local role authenticated;
do $$
declare
  device uuid := (select id from t where name = 'device');
  listed jsonb := public.list_agent_devices();
  first jsonb;
begin
  if jsonb_array_length(listed) <> 1 or listed->0->'projects'->0->>'alias' <> 'notes' then
    raise exception 'owner list is wrong: %', listed;
  end if;
  first := public.revoke_agent_device(device);
  if first->>'revoked_at' is null or public.revoke_agent_device(device)->>'revoked_at' <> first->>'revoked_at' then
    raise exception 'revoke is not idempotent';
  end if;
end;
$$;
reset role;
select pass('다른 계정은 기기를 보거나 해지할 수 없고, 해지는 여러 번 해도 같다');

set local role anon;
do $$
declare
  device uuid := (select id from t where name = 'device');
  secret text := (select extra from t where name = 'device');
begin
  begin
    perform public.agent_whoami(device, secret);
    raise exception 'revoked device read itself';
  exception when invalid_authorization_specification then null;
  end;
  begin
    perform public.agent_add_project(device, secret, 'after-revoke');
    raise exception 'revoked device added a project';
  exception when invalid_authorization_specification then null;
  end;
  begin
    perform public.agent_remove_project(device, secret, (select id from t where name = 'project2'));
    raise exception 'revoked device removed a project';
  exception when invalid_authorization_specification then null;
  end;
end;
$$;
reset role;
select pass('해지된 기기의 비밀은 더 쓸 수 없다');

select * from finish();
rollback;
