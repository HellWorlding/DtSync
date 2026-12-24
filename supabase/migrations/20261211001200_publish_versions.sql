-- Realtime carries only the per-account revision number. Item rows, bodies and
-- file paths are never published; clients re-read the list over HTTP.
-- Subscribers still pass the owner-only SELECT policy on inbox_versions.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'inbox_versions'
     ) then
    alter publication supabase_realtime add table public.inbox_versions;
  end if;
end;
$$;
