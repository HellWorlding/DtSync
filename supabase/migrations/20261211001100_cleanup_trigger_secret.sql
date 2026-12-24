-- The scheduler must not hold the service role key: pg_net keeps request headers
-- in its queue until they are sent. It sends a dedicated trigger secret instead,
-- which the function compares with its own CLEANUP_TRIGGER_SECRET.
create or replace function public.enable_file_cleanup_schedule()
returns void language plpgsql security definer set search_path = '' as $function$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is null
     or to_regclass('vault.decrypted_secrets') is null
     or to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null then
    raise exception 'CLEANUP_PREREQUISITES_MISSING';
  end if;
  if not exists (select 1 from vault.decrypted_secrets where name = 'dtsync_project_url')
     or not exists (select 1 from vault.decrypted_secrets
                    where name = 'dtsync_cleanup_trigger_secret' and char_length(decrypted_secret) >= 32) then
    raise exception 'CLEANUP_VAULT_CONFIGURATION_MISSING';
  end if;
  perform cron.schedule('dtsync-file-cleanup', '*/15 * * * *', $job$
    select net.http_post(
      url := (select decrypted_secret from vault.decrypted_secrets where name = 'dtsync_project_url') || '/functions/v1/cleanup-storage',
      headers := jsonb_build_object('Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'dtsync_cleanup_trigger_secret')),
      body := '{}'::jsonb
    );
  $job$);
end;
$function$;
revoke all on function public.enable_file_cleanup_schedule() from public, anon, authenticated, service_role;
