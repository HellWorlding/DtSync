-- Only the revision counter may reach Realtime; item rows must stay unpublished.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(1);
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    raise exception 'supabase_realtime publication is missing';
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'inbox_versions'
  ) then
    raise exception 'inbox_versions is not published';
  end if;
  if exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename not in ('inbox_versions', 'doc_versions')
  ) or exists (select 1 from pg_publication where pubname = 'supabase_realtime' and puballtables) then
    raise exception 'tables with item content are published';
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'doc_versions' and cmd = 'SELECT'
      and qual like '%owner_id%' and qual like '%auth.uid()%'
  ) then
    raise exception 'document version rows are not restricted to their owner';
  end if;
  -- Neither published table may carry content, not even encrypted.
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name in ('inbox_versions', 'doc_versions')
      and column_name not in ('owner_id', 'revision', 'doc_id', 'head_seq')
  ) then
    raise exception 'a published table carries more than counters';
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'inbox_versions' and cmd = 'SELECT'
      and qual like '%owner_id%' and qual like '%auth.uid()%'
  ) then
    raise exception 'revision rows are not restricted to their owner';
  end if;
end $$;
select pass('only owner-scoped revision rows are published');
select * from finish();
rollback;
