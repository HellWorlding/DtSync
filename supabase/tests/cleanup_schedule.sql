-- pgTAP 테스트: 정기 정리 예약(PR-08). pg_cron·pg_net·Vault가 있는 `supabase test db`에서만 돈다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(3);

select is(
  (select schedule from cron.job where jobname = 'dtsync-storage-cleanup'),
  '17 * * * *',
  '정리 함수 호출이 매시간 17분에 예약되어 있다'
);

-- Vault에 주소·비밀이 없으면(테스트 DB) 아무 요청도 만들지 않는다.
select lives_ok('select private.invoke_storage_cleanup()', '비밀이 없으면 오류 없이 건너뛴다');
select is(
  (select count(*)::integer from net.http_request_queue where url like '%/functions/v1/cleanup-storage'),
  0,
  '비밀이 없으면 정리 함수 요청을 큐에 넣지 않는다'
);

select * from finish();
rollback;
