-- pgTAP 테스트: `supabase test db` 로 실행한다. 실패한 검사는 예외로 중단되어 계획한 개수를 채우지 못한다.
-- PR-14 설명 요청: 중복 요청은 작업 한 건, 다른 계정·파일·삭제 항목은 거절.
begin;
create extension if not exists pgtap with schema extensions;
select plan(5);
insert into auth.users (id, email) values
  ('14000000-0000-4000-8000-000000000001', 'pr14-a@example.test'),
  ('14000000-0000-4000-8000-000000000002', 'pr14-b@example.test');
insert into public.items (id, owner_id, request_id, request_hash, kind, state, ready_at,
                          object_key, expected_bytes, stored_bytes, original_name, media_type)
values ('14000000-0000-4000-8000-0000000000f1', '14000000-0000-4000-8000-000000000001', gen_random_uuid(),
        '\x00', 'file', 'ready', now(), 'pr14/fake.txt', 3, 3, 'fake.txt', 'text/plain');

select set_config('request.jwt.claim.sub', '14000000-0000-4000-8000-000000000001', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
set local role authenticated;

create temp table t_ids (name text primary key, id uuid) on commit drop;

do $$
declare
  item uuid := (public.send_text(gen_random_uuid(), '맥북', '가짜 회의 메모입니다')->>'id')::uuid;
  first jsonb;
  second jsonb;
begin
  insert into t_ids values ('text', item);
  if public.get_summary(item) is not null then
    raise exception 'summary exists before any request';
  end if;
  first := public.request_summary(item);
  second := public.request_summary(item);
  if first->>'status' <> 'queued' or first->>'job_id' is distinct from second->>'job_id' then
    raise exception 'duplicate requests did not share one queued job';
  end if;
  if public.get_summary(item)->>'job_id' <> first->>'job_id' then
    raise exception 'get_summary does not return the job';
  end if;
  insert into t_ids values ('job', (first->>'job_id')::uuid);
end;
$$;
reset role;
do $$
begin
  if (select count(*) from public.summary_jobs where item_id = (select id from t_ids where name = 'text')) <> 1 then
    raise exception 'expected 1 summary job rows';
  end if;
end;
$$;
select pass('같은 원문을 두 번 요청하면 대기 중인 작업 한 건을 함께 쓴다');
set local role authenticated;

do $$
declare
  item uuid := (select id from t_ids where name = 'text');
  msg text;
begin
  begin
    perform public.request_summary('14000000-0000-4000-8000-0000000000f1');
    raise exception 'file summary accepted';
  exception when invalid_parameter_value then
    get stacked diagnostics msg = message_text;
  end;
  if msg <> 'SUMMARY_TEXT_ONLY' then
    raise exception 'unexpected file error %', msg;
  end if;

  perform set_config('request.jwt.claim.sub', '14000000-0000-4000-8000-000000000002', true);
  begin
    perform public.request_summary(item);
    raise exception 'other account request accepted';
  exception when no_data_found then
    get stacked diagnostics msg = message_text;
  end;
  if msg <> 'NOT_FOUND' then
    raise exception 'unexpected cross-account error %', msg;
  end if;
  if public.get_summary(item) is not null then
    raise exception 'other account read the summary';
  end if;
  begin
    perform public.request_summary('14000000-0000-4000-8000-0000000000f1');
    raise exception 'other account file request accepted';
  exception when no_data_found then
    null;
  end;
  perform set_config('request.jwt.claim.sub', '14000000-0000-4000-8000-000000000001', true);
end;
$$;
select pass('파일과 다른 계정의 항목은 같은 방식으로 거절하고 결과도 보여주지 않는다');

do $$
begin
  begin
    perform 1 from public.summary_jobs;
    raise exception 'authenticated can read summary_jobs directly';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform public.request_summary(null);
    raise exception 'null item accepted';
  exception when no_data_found then
    null;
  end;
end;
$$;
select pass('작업 표는 함수로만 접근한다');

-- 처리기(PR-15) 역할을 대신해 실패로 기록한 뒤 다시 요청하면 같은 작업을 대기열로 되돌린다.
reset role;
update public.summary_jobs set status = 'failed', error_code = 'FAKE_TIMEOUT', attempts = 1, finished_at = now()
where id = (select id from t_ids where name = 'job');
set local role authenticated;
do $$
declare
  item uuid := (select id from t_ids where name = 'text');
  failed jsonb := public.get_summary(item);
  retried jsonb;
begin
  if failed->>'status' <> 'failed' or failed->>'error_code' <> 'FAKE_TIMEOUT' then
    raise exception 'failure is not visible';
  end if;
  retried := public.request_summary(item);
  if retried->>'job_id' <> failed->>'job_id' or retried->>'status' <> 'queued' or retried->>'error_code' is not null then
    raise exception 'retry did not requeue the same job';
  end if;
end;
$$;
select pass('실패한 작업은 사용자가 다시 요청할 때 같은 작업으로 대기열에 돌아간다');

do $$
declare
  item uuid := (select id from t_ids where name = 'text');
begin
  perform public.delete_item(item);
end;
$$;
reset role;
do $$
begin
  if (select count(*) from public.summary_jobs where item_id = (select id from t_ids where name = 'text')) <> 0 then
    raise exception 'expected 0 summary job rows';
  end if;
end;
$$;
select pass('항목을 지우면 설명 작업도 지워지고 다시 요청할 수 없다');
set local role authenticated;
do $$
begin
  perform public.request_summary((select id from t_ids where name = 'text'));
  raise exception 'deleted item accepted';
exception when no_data_found then
  null;
end;
$$;

select * from finish();
rollback;
