-- pgTAP 테스트: `supabase test db` 로 실행한다. 실패한 검사는 예외로 중단되어 계획한 개수를 채우지 못한다.
-- Test transaction rolls back all generated users and content.
begin;
create extension if not exists pgtap with schema extensions;
select plan(3);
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
set local role authenticated;

do $$
declare
  request uuid := '20000000-0000-4000-8000-0000000000aa';
  sent jsonb;
  resent jsonb;
  before_revision bigint;
  code text;
begin
  sent := public.send_text(request, null, '지울 가상 메모');
  perform public.delete_item((sent->>'id')::uuid);
  before_revision := (public.list_items()->>'revision')::bigint;
  resent := public.send_text(request, null, '지울 가상 메모');
  if resent->>'state' <> 'deleted' or resent->>'id' <> sent->>'id' then
    raise exception 'resend after delete revived the item: %', resent;
  end if;
  if (public.list_items()->>'revision')::bigint <> before_revision then
    raise exception 'resend after delete changed the revision';
  end if;
  if exists (select 1 from jsonb_array_elements(public.list_items('지울 가상')->'items')) then
    raise exception 'deleted item is listed after resend';
  end if;

  if jsonb_array_length(public.list_items(null, null, 100)->'items') > 100 then
    raise exception 'limit 100 returned too many rows';
  end if;
  foreach code in array array['0', '101'] loop
    begin
      perform public.list_items(null, null, code::integer);
      raise exception 'limit % was accepted', code;
    exception when invalid_parameter_value then
      if sqlerrm <> 'INVALID_LIMIT' then raise; end if;
    end;
  end loop;
  begin
    perform public.list_items(null, '{"ready_at":"어제","id":"x"}'::jsonb);
    raise exception 'malformed cursor was accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'INVALID_CURSOR' then raise; end if;
  end;
  begin
    perform public.list_items(null, '[]'::jsonb);
    raise exception 'array cursor was accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'INVALID_CURSOR' then raise; end if;
  end;
end;
$$;
reset role;
select pass('삭제한 요청 키로 다시 보내도 되살아나지 않고, 잘못된 limit·커서를 거절한다');

set local role anon;
do $$
begin
  begin
    perform public.list_items();
    raise exception 'anonymous list was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.get_item('ffffffff-ffff-4fff-8fff-ffffffffffff');
    raise exception 'anonymous read was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.delete_item('ffffffff-ffff-4fff-8fff-ffffffffffff');
    raise exception 'anonymous delete was allowed';
  exception when insufficient_privilege then null;
  end;
end;
$$;
reset role;
select pass('비인증 목록·상세·삭제는 거절된다');
select * from finish();
rollback;
