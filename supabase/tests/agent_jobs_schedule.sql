-- pgTAP 테스트: 작업 정리 정기 실행(PR-17). pg_cron이 있는 `supabase test db`에서만 돈다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(2);

select is(
  (select schedule from cron.job where jobname = 'dtsync-agent-jobs-recover'),
  '* * * * *',
  '작업 정리가 매분 예약되어 있다'
);
select lives_ok('select private.agent_recover_jobs()', '정리할 작업이 없으면 오류 없이 끝난다');

select * from finish();
rollback;
