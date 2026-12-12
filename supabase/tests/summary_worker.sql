-- pgTAP 테스트: PR-15 설명 처리기의 DB 계약. 처리기(service_role)만 선점·완료·실패를 기록한다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(7);
insert into auth.users (id, email) values
  ('15000000-0000-4000-8000-000000000001', 'pr15-a@example.test'),
  ('15000000-0000-4000-8000-000000000002', 'pr15-b@example.test');

select set_config('request.jwt.claim.sub', '15000000-0000-4000-8000-000000000001', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
create temp table t (name text primary key, id uuid, extra text) on commit drop;
grant all on t to authenticated, service_role;
set local role authenticated;
do $$
declare
  memo uuid := (public.send_text(gen_random_uuid(), '맥북', '가짜 회의 메모: 금요일까지 초안 공유')->>'id')::uuid;
  code uuid := (public.send_text(gen_random_uuid(), '맥북', E'npm run dev\nnpm test')->>'id')::uuid;
begin
  insert into t values ('memo', memo, null), ('code', code, null);
  insert into t values ('memo_job', (public.request_summary(memo)->>'job_id')::uuid, null);
  begin
    perform public.claim_summary_jobs(5, 120);
    raise exception 'authenticated claimed jobs';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.complete_summary_job(gen_random_uuid(), gen_random_uuid(), '00', 'fake', 't', 's', '{}', 1, 1, 1);
    raise exception 'authenticated completed a job';
  exception when insufficient_privilege then null;
  end;
end;
$$;
select pass('사용자는 작업을 선점하거나 결과를 기록할 수 없다');

reset role;
set local role service_role;
do $$
declare
  claimed record;
  n integer := 0;
begin
  for claimed in select * from public.claim_summary_jobs(5, 120) loop
    n := n + 1;
    if claimed.job_id <> (select id from t where name = 'memo_job') or claimed.body <> '가짜 회의 메모: 금요일까지 초안 공유'
       or claimed.input_hash <> encode(sha256(convert_to(claimed.body, 'UTF8')), 'hex') then
      raise exception 'claimed row is wrong';
    end if;
    insert into t values ('memo_call', claimed.call_id, claimed.input_hash);
  end loop;
  if n <> 1 or exists (select 1 from public.claim_summary_jobs(5, 120)) then
    raise exception 'claim count is wrong or job claimed twice';
  end if;
  begin
    perform public.complete_summary_job((select id from t where name = 'memo_job'), (select id from t where name = 'memo_call'),
      (select extra from t where name = 'memo_call'), 'fake-model', E'두 줄\n제목', '설명', '{}', 1, 1, 1);
    raise exception 'multi-line title accepted';
  exception when invalid_parameter_value then null;
  end;
  if not public.complete_summary_job((select id from t where name = 'memo_job'), (select id from t where name = 'memo_call'),
      (select extra from t where name = 'memo_call'), 'fake-model', '금요일 초안 공유', '회의 메모입니다. 금요일까지 초안을 공유합니다.',
      array['회의', '일정'], 120, 40, 900) then
    raise exception 'completion not recorded';
  end if;
  if public.complete_summary_job((select id from t where name = 'memo_job'), (select id from t where name = 'memo_call'),
      (select extra from t where name = 'memo_call'), 'fake-model', '다른 제목', '다른 설명', '{}', 1, 1, 1) then
    raise exception 'second completion recorded';
  end if;
end;
$$;
reset role;
do $$
begin
  if (select row(outcome, model_id, input_tokens, output_tokens, latency_ms)::text from private.summary_calls
      where id = (select id from t where name = 'memo_call')) <> '(succeeded,fake-model,120,40,900)' then
    raise exception 'call usage not recorded';
  end if;
end;
$$;
set local role authenticated;
do $$
declare
  shown jsonb := public.get_summary((select id from t where name = 'memo'));
begin
  if shown->>'status' <> 'succeeded' or shown->>'title' <> '금요일 초안 공유' or shown->'tags' <> '["회의","일정"]'::jsonb
     or shown->>'model_id' <> 'fake-model' then
    raise exception 'result not visible: %', shown;
  end if;
end;
$$;
select pass('선점한 작업 하나에 결과와 모델·사용량을 기록하고, 같은 호출의 두 번째 기록은 무시한다');

-- 선점 뒤 항목을 지우면 늦게 온 응답은 기록되지 않고 호출은 discarded로 남는다.
do $$
begin
  insert into t values ('code_job', (public.request_summary((select id from t where name = 'code'))->>'job_id')::uuid, null);
end;
$$;
reset role;
set local role service_role;
do $$
declare
  claimed record;
begin
  select * into claimed from public.claim_summary_jobs(5, 120);
  insert into t values ('code_call', claimed.call_id, claimed.input_hash);
end;
$$;
reset role;
set local role authenticated;
select public.delete_item((select id from t where name = 'code'));
reset role;
set local role service_role;
do $$
begin
  if public.complete_summary_job((select id from t where name = 'code_job'), (select id from t where name = 'code_call'),
      (select extra from t where name = 'code_call'), 'fake-model', '개발 서버 실행', '명령 두 줄입니다.', '{}', 50, 20, 700) then
    raise exception 'result recorded for deleted item';
  end if;
end;
$$;
reset role;
do $$
begin
  if exists (select 1 from public.summary_jobs where item_id = (select id from t where name = 'code'))
     or (select outcome from private.summary_calls where id = (select id from t where name = 'code_call')) <> 'discarded' then
    raise exception 'deleted item handling is wrong';
  end if;
end;
$$;
select pass('항목을 지운 뒤 온 응답은 기록하지 않고 호출은 버린 것으로 남긴다');

-- 작업자 재시작: 임대가 끝난 running은 다음 선점 때 WORKER_LOST로 실패시키고 자동 재호출하지 않는다.
set local role authenticated;
do $$
declare
  third uuid := (public.send_text(gen_random_uuid(), '맥북', '세 번째 가상 메모')->>'id')::uuid;
begin
  insert into t values ('third', third, null), ('third_job', (public.request_summary(third)->>'job_id')::uuid, null);
end;
$$;
reset role;
set local role service_role;
do $$
declare
  claimed record;
begin
  select * into claimed from public.claim_summary_jobs(5, 120);
  insert into t values ('third_call', claimed.call_id, claimed.input_hash);
end;
$$;
reset role;
update public.summary_jobs set lease_until = now() - interval '1 second' where id = (select id from t where name = 'third_job');
set local role service_role;
do $$
begin
  if exists (select 1 from public.claim_summary_jobs(5, 120)) then
    raise exception 'lost job was claimed again';
  end if;
  if public.complete_summary_job((select id from t where name = 'third_job'), (select id from t where name = 'third_call'),
      (select extra from t where name = 'third_call'), 'fake-model', '늦은 제목', '늦은 설명', '{}', 1, 1, 1) then
    raise exception 'late completion after lease recorded';
  end if;
end;
$$;
reset role;
do $$
begin
  if (select row(status, error_code)::text from public.summary_jobs where id = (select id from t where name = 'third_job'))
     <> '(failed,WORKER_LOST)'
     or (select outcome from private.summary_calls where id = (select id from t where name = 'third_call')) <> 'lost' then
    raise exception 'lost lease not recorded';
  end if;
end;
$$;
select pass('임대가 끝난 작업은 다시 부르지 않고 WORKER_LOST로 실패시키며 늦은 응답도 버린다');

-- 사용자가 다시 요청하면 같은 작업이 자동 재시도 횟수 0으로 대기열에 돌아간다.
set local role authenticated;
do $$
declare
  again jsonb := public.request_summary((select id from t where name = 'third'));
begin
  if again->>'status' <> 'queued' or again->>'job_id' <> (select id::text from t where name = 'third_job') then
    raise exception 'user retry did not requeue';
  end if;
end;
$$;
reset role;
do $$
begin
  if (select attempts from public.summary_jobs where id = (select id from t where name = 'third_job')) <> 0 then
    raise exception 'attempts not reset';
  end if;
end;
$$;
-- 다시 선점된 작업에는 임대가 끝난 이전 호출의 응답을 기록하지 않는다.
set local role service_role;
do $$
declare
  claimed record;
begin
  select * into claimed from public.claim_summary_jobs(5, 120);
  if claimed.job_id <> (select id from t where name = 'third_job') or claimed.call_id = (select id from t where name = 'third_call') then
    raise exception 'requeued job not claimed with a new call';
  end if;
  if public.complete_summary_job(claimed.job_id, (select id from t where name = 'third_call'), claimed.input_hash,
      'fake-model', '이전 호출 제목', '이전 호출 설명', '{}', 1, 1, 1) then
    raise exception 'old call completed the reclaimed job';
  end if;
  if public.fail_summary_job(claimed.job_id, (select id from t where name = 'third_call'), 'TIMEOUT', false, null, null, null, null)
     <> 'ignored' then
    raise exception 'old call failed the reclaimed job';
  end if;
  if public.fail_summary_job(claimed.job_id, claimed.call_id, 'UNCERTAIN', false, 'fake-model', null, null, 60000) <> 'failed' then
    raise exception 'uncertain failure not recorded';
  end if;
end;
$$;
reset role;
set local role authenticated;
select public.request_summary((select id from t where name = 'third'));
reset role;
select pass('실패 뒤 사용자가 다시 요청하면 같은 작업을 처음부터 대기시킨다');

-- 공급자가 처리하지 않았다고 분명히 알린 실패만 자동으로 다시 대기시키고, 상한에서 멈춘다.
reset role;
update private.summary_settings set max_auto_attempts = 2;
set local role service_role;
do $$
declare
  claimed record;
  result text;
begin
  select * into claimed from public.claim_summary_jobs(5, 120);
  result := public.fail_summary_job(claimed.job_id, claimed.call_id, 'PROVIDER_BUSY', true, 'fake-model', null, null, 300);
  if result <> 'queued' then raise exception 'first busy failure not requeued: %', result; end if;
  select * into claimed from public.claim_summary_jobs(5, 120);
  result := public.fail_summary_job(claimed.job_id, claimed.call_id, 'PROVIDER_BUSY', true, 'fake-model', null, null, 300);
  if result <> 'failed' then raise exception 'requeue cap ignored: %', result; end if;
  if public.fail_summary_job(claimed.job_id, claimed.call_id, 'PROVIDER_BUSY', true, null, null, null, null) <> 'ignored' then
    raise exception 'stale failure changed the job';
  end if;
  begin
    perform public.fail_summary_job(claimed.job_id, claimed.call_id, 'bad code', false, null, null, null, null);
    raise exception 'invalid error code accepted';
  exception when invalid_parameter_value then null;
  end;
end;
$$;
select pass('과부하 실패는 상한까지만 다시 대기시키고 오래된 호출의 실패는 무시한다');

-- 하루 호출 예산을 넘으면 공급자를 부르지 않고 BUDGET_EXHAUSTED로 실패시킨다. 다른 계정은 영향이 없다.
reset role;
update private.summary_settings set daily_calls = 5;
select set_config('request.jwt.claim.sub', '15000000-0000-4000-8000-000000000002', true);
set local role authenticated;
do $$
declare
  other uuid := (public.send_text(gen_random_uuid(), '윈도우', '다른 계정의 가상 메모')->>'id')::uuid;
begin
  insert into t values ('other_job', (public.request_summary(other)->>'job_id')::uuid, null);
end;
$$;
select set_config('request.jwt.claim.sub', '15000000-0000-4000-8000-000000000001', true);
do $$
declare
  fourth uuid := (public.send_text(gen_random_uuid(), '맥북', '예산을 넘는 가상 메모')->>'id')::uuid;
begin
  insert into t values ('fourth_job', (public.request_summary(fourth)->>'job_id')::uuid, null);
end;
$$;
reset role;
set local role service_role;
do $$
declare
  claimed uuid[];
begin
  select array_agg(job_id) into claimed from public.claim_summary_jobs(5, 120);
  if claimed is distinct from array[(select id from t where name = 'other_job')] then
    raise exception 'budget not applied per account: %', claimed;
  end if;
end;
$$;
reset role;
do $$
begin
  if (select row(status, error_code)::text from public.summary_jobs where id = (select id from t where name = 'fourth_job'))
     <> '(failed,BUDGET_EXHAUSTED)' then
    raise exception 'budget failure not recorded';
  end if;
end;
$$;
select pass('계정의 하루 호출 예산을 넘으면 공급자를 부르지 않고 실패로 알린다');

select * from finish();
rollback;
