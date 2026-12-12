-- PR-09: 계정별 revision 행의 변경을 Realtime으로 내보낸다.
-- 내용은 보내지 않는다. 화면은 revision이 오르면 list_items로 첫 페이지를 다시 읽는다.
-- 구독자는 inbox_versions_select_own 정책(자기 행만 읽기)을 통과한 변경만 받는다.
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end;
$$;

alter publication supabase_realtime add table public.inbox_versions;
