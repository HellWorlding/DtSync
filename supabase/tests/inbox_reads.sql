-- pgTAP 테스트: `supabase test db` 로 실행한다. 실패한 검사는 예외로 중단되어 계획한 개수를 채우지 못한다.
-- Test transaction rolls back all generated users and content.
begin;
create extension if not exists pgtap with schema extensions;
select plan(1);
insert into auth.users (id, email) values
  ('10000000-0000-4000-8000-000000000001', 'pr03-a@example.test'),
  ('10000000-0000-4000-8000-000000000002', 'pr03-b@example.test');

select set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
set local role authenticated;

do $$
declare
  first_page jsonb;
  second_page jsonb;
  filtered jsonb;
  item_id uuid;
  first_error text;
  second_error text;
  before_revision bigint;
  i integer;
begin
  for i in 1..31 loop
    perform public.send_text(gen_random_uuid(), '맥북',
      case when i = 1 then '한글 100%_문자 ' || repeat('x', 250)
           else '메모 ' || i::text end);
  end loop;

  -- now() is stable within the transaction, so all rows share ready_at.
  first_page := public.list_items();
  if jsonb_array_length(first_page->'items') <> 30 or first_page->'next_cursor' = 'null'::jsonb then
    raise exception 'first page does not contain 30 rows and a cursor';
  end if;
  second_page := public.list_items(null, first_page->'next_cursor', 30);
  if jsonb_array_length(second_page->'items') <> 1 or second_page->'next_cursor' <> 'null'::jsonb then
    raise exception 'second page is incorrect';
  end if;
  if exists (
    select 1 from jsonb_array_elements(first_page->'items') a,
                  jsonb_array_elements(second_page->'items') b
    where a->>'id' = b->>'id'
  ) then
    raise exception 'pagination duplicated a row';
  end if;
  if (first_page->>'revision')::bigint <> 31 or (second_page->>'revision')::bigint <> 31 then
    raise exception 'incorrect revision';
  end if;

  filtered := public.list_items('100%_문자');
  if jsonb_array_length(filtered->'items') <> 1 then
    raise exception 'literal substring search failed';
  end if;
  item_id := (filtered->'items'->0->>'id')::uuid;
  if length(filtered->'items'->0->>'preview') <> 200 then
    raise exception 'preview is not truncated';
  end if;
  if length(public.get_item(item_id)->>'body') <= 200 then
    raise exception 'detail does not contain full body';
  end if;

  perform set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000002', true);
  begin
    perform public.get_item(item_id);
    raise exception 'other account read succeeded';
  exception when no_data_found then
    get stacked diagnostics first_error = message_text;
  end;
  begin
    perform public.get_item('ffffffff-ffff-4fff-8fff-ffffffffffff');
    raise exception 'missing item read succeeded';
  exception when no_data_found then
    get stacked diagnostics second_error = message_text;
  end;
  if first_error <> second_error then
    raise exception 'cross-account existence disclosed';
  end if;
  begin
    perform public.delete_item(item_id);
    raise exception 'other account delete succeeded';
  exception when no_data_found then
    get stacked diagnostics first_error = message_text;
  end;
  begin
    perform public.delete_item('ffffffff-ffff-4fff-8fff-ffffffffffff');
    raise exception 'missing item delete succeeded';
  exception when no_data_found then
    get stacked diagnostics second_error = message_text;
  end;
  if first_error <> second_error then
    raise exception 'cross-account existence disclosed by delete';
  end if;

  perform set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', true);
  before_revision := (public.list_items()->>'revision')::bigint;
  perform public.delete_item(item_id);
  perform public.delete_item(item_id);
  if (public.list_items()->>'revision')::bigint <> before_revision + 1 then
    raise exception 'delete was not idempotent';
  end if;
  begin
    perform public.get_item(item_id);
    raise exception 'deleted body remains accessible';
  exception when no_data_found then
    null;
  end;
end;
$$;
reset role;
select pass('페이지 이동·검색·상세·계정 격리·삭제 멱등');
select * from finish();
rollback;
