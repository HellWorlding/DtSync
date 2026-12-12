-- pgTAP 테스트: PR-17 작업 예약과 단일 실행권. 시계를 고정해 임대 만료·제한 해제 시각을 직접 넘긴다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(9);

insert into auth.users (id, email) values
  ('17000000-0000-4000-8000-000000000001', 'pr17-a@example.test'),
  ('17000000-0000-4000-8000-000000000002', 'pr17-b@example.test');
insert into public.agent_devices (id, owner_id, name, secret_hash) values
  ('17000000-0000-4000-8000-00000000000a', '17000000-0000-4000-8000-000000000001', 'A 맥', sha256(convert_to('secret-a', 'UTF8'))),
  ('17000000-0000-4000-8000-00000000000b', '17000000-0000-4000-8000-000000000002', 'B 맥', sha256(convert_to('secret-b', 'UTF8')));
insert into public.agent_projects (id, owner_id, device_id, alias) values
  ('17000000-0000-4000-8000-0000000000a1', '17000000-0000-4000-8000-000000000001', '17000000-0000-4000-8000-00000000000a', 'site'),
  ('17000000-0000-4000-8000-0000000000a2', '17000000-0000-4000-8000-000000000001', '17000000-0000-4000-8000-00000000000a', 'old'),
  ('17000000-0000-4000-8000-0000000000b1', '17000000-0000-4000-8000-000000000002', '17000000-0000-4000-8000-00000000000b', 'b-site');

-- 고정 시계. 테스트가 끝나면 함께 되돌아간다.
create temp table test_clock (at timestamptz not null);
insert into test_clock values ('2026-12-12 05:00:00+00');
grant all on test_clock to anon, authenticated;
create or replace function private.agent_now() returns timestamptz language sql stable set search_path = '' as $$
  select at from pg_temp.test_clock
$$;
create function pg_temp.tick(p interval) returns void language sql as $$ update pg_temp.test_clock set at = at + p $$;

create temp table t (name text primary key, id uuid);
grant all on t to anon, authenticated;

-- 기대한 오류 메시지로 실패하는지 확인한다. 다른 오류나 성공은 그대로 실패시킨다.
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

-- 1. 권한과 예약 검사
set local role anon;
do $$
begin
  begin
    perform public.schedule_agent_job(gen_random_uuid(), '17000000-0000-4000-8000-00000000000a',
      '17000000-0000-4000-8000-0000000000a1', 'claude', 'x');
    raise exception 'anon scheduled a job';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.list_agent_jobs();
    raise exception 'anon listed jobs';
  exception when insufficient_privilege then null;
  end;
  perform pg_temp.expect_error($q$select public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'wrong')$q$, 'DEVICE_UNAUTHORIZED');
end;
$$;
reset role;
select pg_temp.as_user('17000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  first jsonb;
  again jsonb;
begin
  perform pg_temp.expect_error($q$select public.schedule_agent_job(gen_random_uuid(), '17000000-0000-4000-8000-00000000000b',
    '17000000-0000-4000-8000-0000000000b1', 'claude', 'x')$q$, 'DEVICE_NOT_FOUND');
  perform pg_temp.expect_error($q$select public.schedule_agent_job(gen_random_uuid(), '17000000-0000-4000-8000-00000000000a',
    '17000000-0000-4000-8000-0000000000b1', 'claude', 'x')$q$, 'PROJECT_NOT_FOUND');
  perform pg_temp.expect_error($q$select public.schedule_agent_job(gen_random_uuid(), '17000000-0000-4000-8000-00000000000a',
    '17000000-0000-4000-8000-0000000000a1', 'shell', 'x')$q$, 'INVALID_PROVIDER');
  perform pg_temp.expect_error($q$select public.schedule_agent_job(gen_random_uuid(), '17000000-0000-4000-8000-00000000000a',
    '17000000-0000-4000-8000-0000000000a1', 'claude', '   ')$q$, 'INVALID_PROMPT');
  perform pg_temp.expect_error($q$select public.schedule_agent_job(gen_random_uuid(), '17000000-0000-4000-8000-00000000000a',
    '17000000-0000-4000-8000-0000000000a1', 'claude', 'x', null, '../etc')$q$, 'INVALID_SESSION');

  first := public.schedule_agent_job('17000000-0000-4000-8000-0000000000f1', '17000000-0000-4000-8000-00000000000a',
    '17000000-0000-4000-8000-0000000000a1', 'claude', '테스트 결과 요약', '2026-12-12 06:00:00+00');
  again := public.schedule_agent_job('17000000-0000-4000-8000-0000000000f1', '17000000-0000-4000-8000-00000000000a',
    '17000000-0000-4000-8000-0000000000a1', 'claude', '다른 내용');
  if first->>'id' is distinct from again->>'id' or again->>'prompt' <> '테스트 결과 요약' or first->>'status' <> 'queued' then
    raise exception 'request_id did not dedupe: % / %', first, again;
  end if;
  insert into t values ('job1', (first->>'id')::uuid);
  if jsonb_array_length(public.list_agent_jobs()) <> 1 or public.list_agent_jobs()->0->>'project_alias' <> 'site' then
    raise exception 'list is wrong: %', public.list_agent_jobs();
  end if;
end;
$$;
reset role;
select pass('예약은 자기 기기·그 기기의 프로젝트만 받고, 같은 request_id는 같은 작업이며, 실행기 비밀이 틀리면 거절한다');

-- 2. 시각 전에는 받지 못하고, 다른 기기는 받거나 건드릴 수 없다. 한 기기는 한 작업만 붙든다.
-- 같은 시각의 작업을 하나 더 두어 두 번째 claim이 받을 거리가 있게 한다.
insert into public.agent_jobs (id, owner_id, request_id, device_id, project_id, provider, prompt, not_before, created_at)
values ('17000000-0000-4000-8000-0000000000e1', '17000000-0000-4000-8000-000000000001', gen_random_uuid(),
  '17000000-0000-4000-8000-00000000000a', '17000000-0000-4000-8000-0000000000a1', 'claude', '두 번째', '2026-12-12 06:00:00+00',
  '2026-12-12 05:30:00+00');
set local role anon;
do $$
declare
  claim jsonb;
begin
  if public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a') is not null then
    raise exception 'claimed before not_before';
  end if;
  perform pg_temp.tick(interval '1 hour');
  if public.agent_claim_job('17000000-0000-4000-8000-00000000000b', 'secret-b') is not null then
    raise exception 'other device claimed the job';
  end if;
  claim := public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a', 60);
  if claim->>'job_id' <> (select id::text from t where name = 'job1') or (claim->>'attempt_no')::int <> 1
     or claim->>'prompt' <> '테스트 결과 요약' then
    raise exception 'claim is wrong: %', claim;
  end if;
  insert into t values ('attempt1', (claim->>'attempt_id')::uuid);
  if public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a') is not null then
    raise exception 'device held two jobs';
  end if;
  perform pg_temp.expect_error(format($q$select public.agent_start_job('17000000-0000-4000-8000-00000000000b', 'secret-b', %L)$q$,
    claim->>'attempt_id'), 'ATTEMPT_NOT_FOUND');
end;
$$;
reset role;
delete from public.agent_jobs where id = '17000000-0000-4000-8000-0000000000e1';
select pass('지정 시각 전이나 다른 기기에서는 실행권을 받을 수 없고, 한 기기는 한 번에 한 작업만 붙든다');

-- 3. 시작 전에 임대가 끝나면 다시 배정되고, 앞 시도는 시작도 보고도 할 수 없다.
set local role anon;
do $$
declare
  claim jsonb;
  old uuid := (select id from t where name = 'attempt1');
begin
  perform pg_temp.tick(interval '61 seconds');
  perform pg_temp.expect_error(format($q$select public.agent_start_job('17000000-0000-4000-8000-00000000000a', 'secret-a', %L)$q$, old), 'STALE_ATTEMPT');
  claim := public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a', 60);
  if (claim->>'attempt_no')::int <> 2 or (claim->>'attempt_id')::uuid = old then
    raise exception 'expired lease was not reassigned: %', claim;
  end if;
  insert into t values ('attempt2', (claim->>'attempt_id')::uuid);
  perform pg_temp.expect_error(format($q$select public.agent_start_job('17000000-0000-4000-8000-00000000000a', 'secret-a', %L)$q$, old), 'STALE_ATTEMPT');
  perform pg_temp.expect_error(format($q$select public.agent_finish_job('17000000-0000-4000-8000-00000000000a', 'secret-a', %L, 'succeeded', 'late')$q$, old), 'STALE_ATTEMPT');
end;
$$;
reset role;
do $$
begin
  if not coalesce((select status from public.agent_job_attempts where id = (select id from t where name = 'attempt1')) = 'expired', false) then
    raise exception '앞 시도가 expired로 닫히지 않았다';
  end if;
end;
$$;
select pass('시작 전 임대 만료는 CLI를 부르지 않은 시도로 닫고 새 시도에 다시 배정한다');

-- 4. 시작 뒤 연락이 끊기면 needs_review로 두고 다시 배정하지 않는다. 늦게 온 결과는 받아 확정하고, 중복 결과는 무시한다.
set local role anon;
do $$
declare
  a uuid := (select id from t where name = 'attempt2');
  started jsonb;
  renewed jsonb;
  done jsonb;
begin
  started := public.agent_start_job('17000000-0000-4000-8000-00000000000a', 'secret-a', a, 60);
  perform pg_temp.tick(interval '30 seconds');
  renewed := public.agent_renew_job('17000000-0000-4000-8000-00000000000a', 'secret-a', a, 60);
  if (renewed->>'cancel_requested')::boolean or (renewed->>'lease_expires_at')::timestamptz <= (started->>'lease_expires_at')::timestamptz then
    raise exception 'renew is wrong: % / %', started, renewed;
  end if;
  perform pg_temp.tick(interval '2 minutes');
  perform pg_temp.expect_error(format($q$select public.agent_renew_job('17000000-0000-4000-8000-00000000000a', 'secret-a', %L)$q$, a), 'LEASE_EXPIRED');
  -- 다음 claim이 정리를 돌린다. 실행 여부가 불명확한 작업은 다시 나눠주지 않는다.
  if public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a') is not null then
    raise exception 'lost job was handed out again';
  end if;
  done := public.agent_finish_job('17000000-0000-4000-8000-00000000000a', 'secret-a', a, 'succeeded', '테스트 12개 통과');
  if done->>'status' <> 'succeeded' or done->>'result_summary' <> '테스트 12개 통과' then
    raise exception 'late result not accepted: %', done;
  end if;
  done := public.agent_finish_job('17000000-0000-4000-8000-00000000000a', 'secret-a', a, 'succeeded', '다른 요약');
  if done->>'result_summary' <> '테스트 12개 통과' then
    raise exception 'duplicate result changed the job: %', done;
  end if;
  perform pg_temp.expect_error(format($q$select public.agent_finish_job('17000000-0000-4000-8000-00000000000a', 'secret-a', %L, 'failed')$q$, a), 'ALREADY_FINISHED');
end;
$$;
reset role;
select pass('실행 중 연락이 끊긴 작업은 needs_review로 두고 다시 배정하지 않으며, 늦은 결과는 확정하고 중복 결과는 바꾸지 않는다');

-- 5. needs_review 상태 자체를 확인한다(위 과정을 정리 함수로 직접 다시 만든다).
do $$
declare
  job_id uuid;
  attempt_id uuid;
begin
  insert into public.agent_jobs (owner_id, request_id, device_id, project_id, provider, prompt, not_before)
  values ('17000000-0000-4000-8000-000000000002', gen_random_uuid(), '17000000-0000-4000-8000-00000000000b',
    '17000000-0000-4000-8000-0000000000b1', 'claude', 'b 작업', private.agent_now())
  returning id into job_id;
  insert into t values ('jobB', job_id);
end;
$$;
set local role anon;
do $$
declare
  claim jsonb := public.agent_claim_job('17000000-0000-4000-8000-00000000000b', 'secret-b', 60);
begin
  perform public.agent_start_job('17000000-0000-4000-8000-00000000000b', 'secret-b', (claim->>'attempt_id')::uuid, 60);
  insert into t values ('attemptB', (claim->>'attempt_id')::uuid);
  perform pg_temp.tick(interval '61 seconds');
end;
$$;
reset role;
select private.agent_recover_jobs();
do $$
begin
  if (select status || '/' || error_code from public.agent_jobs where id = (select id from t where name = 'jobB')) <> 'needs_review/LEASE_LOST'
     or (select status from public.agent_job_attempts where id = (select id from t where name = 'attemptB')) <> 'lost' then
    raise exception 'needs_review 전환이 틀렸다';
  end if;
end;
$$;
select pass('정리 작업은 실행 중 임대가 끝난 시도를 lost, 작업을 needs_review로 바꾼다');

-- 6. 취소와 시작의 경합: 먼저 잠근 쪽만 이긴다.
select pg_temp.as_user('17000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  j jsonb := public.schedule_agent_job(gen_random_uuid(), '17000000-0000-4000-8000-00000000000a',
    '17000000-0000-4000-8000-0000000000a1', 'claude', '취소 전 시작 안 됨');
begin
  insert into t values ('job2', (j->>'id')::uuid);
end;
$$;
reset role;
set local role anon;
do $$
declare
  claim jsonb := public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a', 60);
begin
  insert into t values ('attempt3', (claim->>'attempt_id')::uuid);
end;
$$;
reset role;
select pg_temp.as_user('17000000-0000-4000-8000-000000000001');
set local role authenticated;
select public.cancel_agent_job((select id from t where name = 'job2'));
reset role;
set local role anon;
do $$
declare
  a uuid := (select id from t where name = 'attempt3');
begin
  perform pg_temp.expect_error(format($q$select public.agent_start_job('17000000-0000-4000-8000-00000000000a', 'secret-a', %L)$q$, a), 'CANCELED');
  if public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a') is not null then
    raise exception 'canceled job was claimed';
  end if;
end;
$$;
reset role;
-- 시작이 먼저면 실행 중 취소 요청만 남고, 실행기가 갱신 때 알게 된다.
select pg_temp.as_user('17000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  j jsonb := public.schedule_agent_job(gen_random_uuid(), '17000000-0000-4000-8000-00000000000a',
    '17000000-0000-4000-8000-0000000000a1', 'claude', '실행 중 취소');
begin
  insert into t values ('job3', (j->>'id')::uuid);
end;
$$;
reset role;
set local role anon;
do $$
declare
  claim jsonb := public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a', 60);
begin
  perform public.agent_start_job('17000000-0000-4000-8000-00000000000a', 'secret-a', (claim->>'attempt_id')::uuid, 60);
  insert into t values ('attempt4', (claim->>'attempt_id')::uuid);
  perform pg_temp.expect_error(format($q$select public.agent_finish_job('17000000-0000-4000-8000-00000000000a', 'secret-a', %L, 'canceled')$q$,
    claim->>'attempt_id'), 'CANCEL_NOT_REQUESTED');
end;
$$;
reset role;
select pg_temp.as_user('17000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  j jsonb := public.cancel_agent_job((select id from t where name = 'job3'));
begin
  if j->>'status' <> 'running' or not (j->>'cancel_requested')::boolean then
    raise exception 'running cancel is wrong: %', j;
  end if;
end;
$$;
reset role;
set local role anon;
do $$
declare
  a uuid := (select id from t where name = 'attempt4');
  r jsonb := public.agent_renew_job('17000000-0000-4000-8000-00000000000a', 'secret-a', a);
  f jsonb;
begin
  if not (r->>'cancel_requested')::boolean then
    raise exception 'renew did not report cancel: %', r;
  end if;
  f := public.agent_finish_job('17000000-0000-4000-8000-00000000000a', 'secret-a', a, 'canceled');
  if f->>'status' <> 'canceled' then
    raise exception 'cancel finish is wrong: %', f;
  end if;
end;
$$;
reset role;
do $$
begin
  if not coalesce((select status from public.agent_jobs where id = (select id from t where name = 'job2')) = 'canceled'
    and (select status from public.agent_job_attempts where id = (select id from t where name = 'attempt3')) = 'canceled', false) then
    raise exception '취소 경합 결과가 틀렸다';
  end if;
end;
$$;
select pass('시작 전 취소는 시작을 막고, 실행 중 취소는 갱신으로 전달되어 canceled로 닫힌다');

-- 7. 제한 응답: 해제 시각을 알면 그 뒤에 한 번 더, 모르면 사용자 재개를 기다린다.
select pg_temp.as_user('17000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  j jsonb := public.schedule_agent_job(gen_random_uuid(), '17000000-0000-4000-8000-00000000000a',
    '17000000-0000-4000-8000-0000000000a1', 'claude', '제한 걸림');
begin
  insert into t values ('job4', (j->>'id')::uuid);
end;
$$;
reset role;
set local role anon;
do $$
declare
  claim jsonb;
  f jsonb;
  retry timestamptz := (select at from test_clock) + interval '3 hours';
begin
  claim := public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a', 60);
  perform pg_temp.expect_error(format($q$select public.agent_finish_job('17000000-0000-4000-8000-00000000000a', 'secret-a', %L, 'limited')$q$,
    claim->>'attempt_id'), 'NOT_STARTED');
  perform public.agent_start_job('17000000-0000-4000-8000-00000000000a', 'secret-a', (claim->>'attempt_id')::uuid, 60);
  f := public.agent_finish_job('17000000-0000-4000-8000-00000000000a', 'secret-a', (claim->>'attempt_id')::uuid,
    'limited', null, 'USAGE_LIMIT', retry);
  if f->>'status' <> 'waiting_limit' or (f->>'not_before')::timestamptz <> retry or f->>'error_code' <> 'USAGE_LIMIT' then
    raise exception 'limited is wrong: %', f;
  end if;
  perform pg_temp.tick(interval '2 hours');
  if public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a') is not null then
    raise exception 'claimed before the limit reset';
  end if;
  perform pg_temp.tick(interval '1 hour');
  claim := public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a', 60);
  if claim->>'job_id' <> (select id::text from t where name = 'job4') or (claim->>'attempt_no')::int <> 2 then
    raise exception 'not retried after reset: %', claim;
  end if;
  perform public.agent_start_job('17000000-0000-4000-8000-00000000000a', 'secret-a', (claim->>'attempt_id')::uuid, 60);
  f := public.agent_finish_job('17000000-0000-4000-8000-00000000000a', 'secret-a', (claim->>'attempt_id')::uuid, 'limited');
  if f->>'status' <> 'waiting_limit' or f->>'not_before' is not null then
    raise exception 'unknown reset time should wait for the user: %', f;
  end if;
  perform pg_temp.tick(interval '30 days');
  if public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a') is not null then
    raise exception 'unknown reset time was retried by itself';
  end if;
end;
$$;
reset role;
select pg_temp.as_user('17000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  j jsonb := public.resume_agent_job((select id from t where name = 'job4'));
begin
  if j->>'status' <> 'queued' or j->>'error_code' is not null then
    raise exception 'resume is wrong: %', j;
  end if;
  perform pg_temp.expect_error(format($q$select public.resume_agent_job(%L)$q$, (select id from t where name = 'job3')), 'NOT_RESUMABLE');
end;
$$;
reset role;
select pass('제한 해제 시각을 알면 그 뒤에 한 번 더 시도하고, 모르면 사용자가 재개할 때까지 다시 부르지 않는다');

-- 8. 실패는 자동으로 다시 돌지 않는다. 시작 전 실패(폴더 없음 등)는 보고할 수 있다.
set local role anon;
do $$
declare
  claim jsonb := public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a', 60);
  f jsonb;
begin
  f := public.agent_finish_job('17000000-0000-4000-8000-00000000000a', 'secret-a', (claim->>'attempt_id')::uuid,
    'failed', null, 'PROJECT_MISSING');
  if f->>'status' <> 'failed' or f->>'error_code' <> 'PROJECT_MISSING' then
    raise exception 'failed is wrong: %', f;
  end if;
  perform pg_temp.tick(interval '1 day');
  if public.agent_claim_job('17000000-0000-4000-8000-00000000000a', 'secret-a') is not null then
    raise exception 'failed job was retried by itself';
  end if;
end;
$$;
reset role;
select pass('실패한 작업은 사용자가 재개하기 전까지 다시 실행권을 받지 않는다');

-- 9. 프로젝트 등록을 지우거나 기기를 해지하면 대기 작업을 실패로 닫는다. 다른 계정은 남의 작업을 취소할 수 없다.
select pg_temp.as_user('17000000-0000-4000-8000-000000000001');
set local role authenticated;
do $$
declare
  j jsonb := public.schedule_agent_job(gen_random_uuid(), '17000000-0000-4000-8000-00000000000a',
    '17000000-0000-4000-8000-0000000000a2', 'claude', '지워질 프로젝트', (select at from test_clock) + interval '1 day');
begin
  insert into t values ('job5', (j->>'id')::uuid);
end;
$$;
reset role;
select pg_temp.as_user('17000000-0000-4000-8000-000000000002');
set local role authenticated;
select pg_temp.expect_error(format($q$select public.cancel_agent_job(%L)$q$, (select id from t where name = 'job5')), 'NOT_FOUND');
reset role;
delete from public.agent_projects where id = '17000000-0000-4000-8000-0000000000a2';
select private.agent_recover_jobs();
do $$
begin
  if not coalesce((select status || '/' || error_code from public.agent_jobs where id = (select id from t where name = 'job5')) = 'failed/PROJECT_REMOVED', false) then
    raise exception '프로젝트 삭제 정리가 틀렸다';
  end if;
end;
$$;
select pass('지워진 프로젝트의 대기 작업은 실패로 닫히고, 다른 계정은 남의 작업을 취소할 수 없다');

select * from finish();
rollback;
