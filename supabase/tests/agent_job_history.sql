-- pgTAP 테스트: PR-19 작업 실행 기록. 본인 작업의 시도만, 최근 시도부터 보인다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(3);

insert into auth.users (id, email) values
  ('19000000-0000-4000-8000-000000000001', 'pr19-a@example.test'),
  ('19000000-0000-4000-8000-000000000002', 'pr19-b@example.test');
insert into public.agent_devices (id, owner_id, name, secret_hash) values
  ('19000000-0000-4000-8000-00000000000a', '19000000-0000-4000-8000-000000000001', 'A 맥', sha256(convert_to('secret-a', 'UTF8')));
insert into public.agent_projects (id, owner_id, device_id, alias) values
  ('19000000-0000-4000-8000-0000000000a1', '19000000-0000-4000-8000-000000000001', '19000000-0000-4000-8000-00000000000a', 'site');
insert into public.agent_jobs (id, owner_id, request_id, device_id, project_id, provider, prompt, status, error_code, attempt_count, not_before)
values ('19000000-0000-4000-8000-0000000000c1', '19000000-0000-4000-8000-000000000001', gen_random_uuid(),
  '19000000-0000-4000-8000-00000000000a', '19000000-0000-4000-8000-0000000000a1', 'claude', '가짜 프롬프트', 'needs_review', 'LEASE_LOST', 2, now());
insert into public.agent_job_attempts (job_id, device_id, attempt_no, status, leased_at, started_at, finished_at, error_code) values
  ('19000000-0000-4000-8000-0000000000c1', '19000000-0000-4000-8000-00000000000a', 1, 'expired', '2026-12-12 05:00:00+00', null, '2026-12-12 05:02:00+00', null),
  ('19000000-0000-4000-8000-0000000000c1', '19000000-0000-4000-8000-00000000000a', 2, 'lost', '2026-12-12 05:03:00+00', '2026-12-12 05:03:05+00', '2026-12-12 05:06:00+00', 'LEASE_LOST');

create function pg_temp.as_user(p_user uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;

-- 1. 본인은 최근 시도부터 상태·시각·이유를 본다. 프롬프트는 담지 않는다.
set local role authenticated;
select pg_temp.as_user('19000000-0000-4000-8000-000000000001');
do $$
declare
  rows jsonb := public.list_agent_job_attempts('19000000-0000-4000-8000-0000000000c1');
begin
  if jsonb_array_length(rows) <> 2 or (rows->0->>'attempt_no')::int <> 2 or rows->0->>'status' <> 'lost'
     or rows->0->>'error_code' <> 'LEASE_LOST' or rows->0->>'device_name' <> 'A 맥' or rows->1->>'status' <> 'expired'
     or rows::text like '%가짜 프롬프트%' then
    raise exception 'unexpected history: %', rows;
  end if;
end;
$$;
select pass('본인 작업의 실행 기록을 최근 시도부터 본다');

-- 2. 다른 계정은 같은 작업 ID로도 기록을 볼 수 없다.
select pg_temp.as_user('19000000-0000-4000-8000-000000000002');
do $$
begin
  perform public.list_agent_job_attempts('19000000-0000-4000-8000-0000000000c1');
  raise exception 'other user read history';
exception when others then
  if sqlerrm <> 'NOT_FOUND' then raise; end if;
end;
$$;
select pass('다른 계정은 NOT_FOUND');

-- 3. 로그인하지 않은 호출과 실행기 공개 키(anon)는 부를 수 없다.
reset role;
set local role anon;
do $$
begin
  perform public.list_agent_job_attempts('19000000-0000-4000-8000-0000000000c1');
  raise exception 'anon read history';
exception when insufficient_privilege then
  null;
end;
$$;
select pass('anon은 실행 권한이 없다');
reset role;

select * from finish();
rollback;
