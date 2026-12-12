-- pgTAP 테스트: PR-19 작업 실행 기록. 본인 작업의 시도만, 최근 시도부터 보인다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(4);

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

-- 4. 최근 작업이 50건을 넘게 쌓여도, 오래전에 예약해 기다리는 작업과 확인이 필요한 작업은 목록에 남는다.
insert into public.agent_jobs (id, owner_id, request_id, device_id, project_id, provider, prompt, status, not_before, created_at, updated_at)
values ('19000000-0000-4000-8000-0000000000d1', '19000000-0000-4000-8000-000000000001', gen_random_uuid(),
  '19000000-0000-4000-8000-00000000000a', '19000000-0000-4000-8000-0000000000a1', 'claude', '오래 기다리는 예약', 'queued',
  now() + interval '20 days', now() - interval '30 days', now() - interval '30 days');
update public.agent_jobs set created_at = now() - interval '20 days' where id = '19000000-0000-4000-8000-0000000000c1';
insert into public.agent_jobs (owner_id, request_id, device_id, project_id, provider, prompt, status, not_before, created_at, updated_at, finished_at)
select '19000000-0000-4000-8000-000000000001', gen_random_uuid(), '19000000-0000-4000-8000-00000000000a',
  '19000000-0000-4000-8000-0000000000a1', 'claude', '끝난 작업 ' || n, 'succeeded', now() - interval '1 day',
  now() - make_interval(mins => n), now() - make_interval(mins => n), now() - make_interval(mins => n)
from generate_series(1, 60) n;
set local role authenticated;
select pg_temp.as_user('19000000-0000-4000-8000-000000000001');
do $$
declare
  rows jsonb := public.list_agent_jobs();
  ids text[] := array(select value->>'id' from jsonb_array_elements(rows));
begin
  if jsonb_array_length(rows) <> 52
     or ids[51] <> '19000000-0000-4000-8000-0000000000c1' or ids[52] <> '19000000-0000-4000-8000-0000000000d1'
     or rows->0->>'prompt' <> '끝난 작업 1' or jsonb_array_length(public.list_agent_jobs(5)) <> 7 then
    raise exception 'outstanding jobs missing: % rows, last %', jsonb_array_length(rows), ids[50:52];
  end if;
end;
$$;
select pass('최근 50건 밖의 기다리는 작업과 확인 필요 작업도 목록에 남는다');
reset role;

select * from finish();
rollback;
