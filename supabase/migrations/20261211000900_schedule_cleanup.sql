-- A database administrator must configure Vault and explicitly enable the job.
-- Never hard-code credentials or silently schedule a destructive worker.
create function public.enable_file_cleanup_schedule()
returns void language plpgsql security definer set search_path = '' as $function$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is null
     or to_regclass('vault.decrypted_secrets') is null
     or to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null then
    raise exception 'CLEANUP_PREREQUISITES_MISSING';
  end if;
  if not exists (select 1 from vault.decrypted_secrets where name = 'dtsync_project_url')
     or not exists (select 1 from vault.decrypted_secrets where name = 'dtsync_cleanup_service_key') then
    raise exception 'CLEANUP_VAULT_CONFIGURATION_MISSING';
  end if;
  perform cron.schedule('dtsync-file-cleanup', '*/15 * * * *', $job$
    select net.http_post(
      url := (select decrypted_secret from vault.decrypted_secrets where name = 'dtsync_project_url') || '/functions/v1/cleanup-storage',
      headers := jsonb_build_object('Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'dtsync_cleanup_service_key')),
      body := '{}'::jsonb
    );
  $job$);
end;
$function$;
revoke all on function public.enable_file_cleanup_schedule() from public, anon, authenticated, service_role;
