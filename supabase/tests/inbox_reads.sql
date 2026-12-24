-- Run against an isolated Supabase database after all migrations.
-- Test transaction rolls back all generated users and content. Envelopes are
-- synthetic base64 strings; the server never interprets them.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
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
  with_bodies jsonb;
  detail jsonb;
  large_request constant uuid := '30000000-0000-4000-8000-000000000001';
  small_request constant uuid := '30000000-0000-4000-8000-000000000002';
  meta text := repeat('M', 40);
  small_body text := repeat('S', 40);
  -- Longer than the 44000-character limit for bodies returned in a list.
  large_body text := repeat('L', 44004);
  large_id uuid;
  small_id uuid;
  first_error text;
  second_error text;
  before_revision bigint;
  i integer;
begin
  large_id := (public.send_text(large_request, meta, large_body, auth.uid())->>'id')::uuid;
  small_id := (public.send_text(small_request, meta, small_body, auth.uid())->>'id')::uuid;
  for i in 3..31 loop
    perform public.send_text(gen_random_uuid(), meta, small_body, auth.uid());
  end loop;

  -- now() is stable within the transaction, so all rows share ready_at.
  first_page := public.list_items();
  if jsonb_array_length(first_page->'items') <> 30 or first_page->'next_cursor' = 'null'::jsonb then
    raise exception 'first page does not contain 30 rows and a cursor';
  end if;
  second_page := public.list_items(first_page->'next_cursor', 30);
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
  if exists (
    select 1 from jsonb_array_elements(first_page->'items' || second_page->'items') e
    where e->>'enc_meta' is distinct from meta or e->>'request_id' is null
       or e->>'kind' <> 'text' or e->>'ready_at' is null
  ) then
    raise exception 'list rows lack metadata envelope or request id';
  end if;
  if exists (
    select 1 from jsonb_array_elements(first_page->'items' || second_page->'items') e
    where e->>'enc_body' is not null
  ) then
    raise exception 'bodies returned without being requested';
  end if;
  if exists (
    select 1 from jsonb_array_elements(first_page->'items' || second_page->'items') e
    where e ? 'title' or e ? 'preview' or e ? 'body' or e ? 'source_label'
  ) then
    raise exception 'list still exposes plaintext fields';
  end if;

  with_bodies := public.list_items(null, 100, true);
  if jsonb_array_length(with_bodies->'items') <> 31 or with_bodies->'next_cursor' <> 'null'::jsonb then
    raise exception 'full listing is incorrect';
  end if;
  if (select count(*) from jsonb_array_elements(with_bodies->'items') e where e->>'enc_body' = small_body) <> 30 then
    raise exception 'small bodies were not included on request';
  end if;
  if not exists (
    select 1 from jsonb_array_elements(with_bodies->'items') e
    where e->>'id' = large_id::text and e->>'enc_body' is null and e->>'request_id' = large_request::text
  ) then
    raise exception 'large body was not withheld from the list';
  end if;
  if not exists (
    select 1 from jsonb_array_elements(with_bodies->'items') e
    where e->>'id' = small_id::text and e->>'request_id' = small_request::text
  ) then
    raise exception 'request id does not identify the item';
  end if;

  detail := public.get_item(large_id);
  if detail->>'enc_body' is distinct from large_body or detail->>'enc_meta' is distinct from meta
     or detail->>'request_id' <> large_request::text or detail->>'kind' <> 'text' then
    raise exception 'detail does not return the stored envelopes';
  end if;

  begin
    perform public.list_items(null, 0);
    raise exception 'zero limit accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'INVALID_LIMIT' then raise; end if;
  end;
  begin
    perform public.list_items(null, 101);
    raise exception 'excessive limit accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'INVALID_LIMIT' then raise; end if;
  end;
  begin
    perform public.list_items('{"ready_at":"2026-12-11T00:00:00Z","id":"not-a-uuid"}'::jsonb);
    raise exception 'malformed cursor accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'INVALID_CURSOR' then raise; end if;
  end;
  begin
    perform public.list_items('{"id":"30000000-0000-4000-8000-000000000001"}'::jsonb);
    raise exception 'incomplete cursor accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'INVALID_CURSOR' then raise; end if;
  end;

  perform set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000002', true);
  if jsonb_array_length(public.list_items()->'items') <> 0 then
    raise exception 'other account lists items';
  end if;
  begin
    perform public.get_item(large_id);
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
    perform public.delete_item(large_id);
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
  perform public.delete_item(large_id);
  perform public.delete_item(large_id);
  if (public.list_items()->>'revision')::bigint <> before_revision + 1 then
    raise exception 'delete was not idempotent';
  end if;
  begin
    perform public.get_item(large_id);
    raise exception 'deleted envelope remains accessible';
  exception when no_data_found then
    null;
  end;
  if jsonb_array_length(public.list_items(null, 100)->'items') <> 30 then
    raise exception 'deleted item is still listed';
  end if;
  -- A retry of the deleted request must not bring the item back.
  if public.send_text(large_request, meta, large_body, auth.uid())->>'state' <> 'deleted' then
    raise exception 'replay revived a deleted item';
  end if;
end;
$$;
reset role;

do $$
begin
  if not exists (
    select 1 from public.items
    where request_id = '30000000-0000-4000-8000-000000000001' and state = 'deleted'
      and enc_meta is null and enc_body is null and deleted_at is not null
  ) then
    raise exception 'deleted row still holds its envelopes';
  end if;
  if exists (
    select 1 from public.items
    where request_id = '30000000-0000-4000-8000-000000000002' and (enc_meta is null or enc_body is null)
  ) then
    raise exception 'an untouched row lost its envelopes';
  end if;
end $$;
select pass('inbox read and delete assertions passed');
select * from finish();
rollback;
