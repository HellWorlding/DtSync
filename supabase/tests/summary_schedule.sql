-- pgTAP 테스트: 설명 처리기 정기 호출(PR-15). pg_cron·pg_net·Vault가 있는 `supabase test db`에서만 돈다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(3);

select is(
  (select schedule from cron.job where jobname = 'dtsync-summary-worker'),
  '* * * * *',
  '설명 처리기 호출이 매분 예약되어 있다'
);
select lives_ok('select private.invoke_summary_worker()', '대기 작업이나 비밀이 없으면 오류 없이 건너뛴다');
select is(
  (select count(*)::integer from net.http_request_queue where url like '%/functions/v1/process-summary'),
  0,
  '비밀이 없으면 처리기 요청을 큐에 넣지 않는다'
);

select * from finish();
rollback;
