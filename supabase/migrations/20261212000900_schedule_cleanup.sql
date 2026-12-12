-- PR-08: 정리 함수(cleanup-storage)를 매시간 서버에서 부른다.
-- 프로젝트 주소와 호출 비밀은 코드에 두지 않고 Vault에서 읽는다. 둘 중 하나라도 없으면 아무것도 하지 않는다.
-- 운영에서 켜려면 소유자가 Vault에 dtsync_project_url, dtsync_cleanup_secret을 넣고
-- 같은 비밀을 함수 비밀 CLEANUP_SECRET으로 설정한다(DOCS/HANDOFF.md 참고).
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create function private.invoke_storage_cleanup()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  base_url text;
  secret text;
begin
  select decrypted_secret into base_url from vault.decrypted_secrets where name = 'dtsync_project_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'dtsync_cleanup_secret';
  if base_url is null or secret is null then
    return;
  end if;
  perform net.http_post(
    url := rtrim(base_url, '/') || '/functions/v1/cleanup-storage',
    headers := jsonb_build_object('authorization', 'Bearer ' || secret, 'content-type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
end;
$$;

revoke all on function private.invoke_storage_cleanup() from public, anon, authenticated;

select cron.schedule('dtsync-storage-cleanup', '17 * * * *', 'select private.invoke_storage_cleanup()');
