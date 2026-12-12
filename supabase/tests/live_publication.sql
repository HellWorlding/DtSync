-- pgTAP 테스트: PR-09 실시간 신호. revision 행만 내보내고 본문이 있는 items는 내보내지 않는다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(1);

do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
                 and schemaname = 'public' and tablename = 'inbox_versions') then
    raise exception 'inbox_versions is not published';
  end if;
  if exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime'
             and schemaname = 'public' and tablename = 'items') then
    raise exception 'items must not be published';
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'inbox_versions'
                 and policyname = 'inbox_versions_select_own' and cmd = 'SELECT') then
    raise exception 'owner select policy missing';
  end if;
end;
$$;
select pass('revision 행만 Realtime으로 내보내고, 구독자는 자기 행만 읽는 정책을 거친다');

select * from finish();
rollback;
