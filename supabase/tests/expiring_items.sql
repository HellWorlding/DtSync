-- Synthetic envelopes only. Items with a lifetime: validation, hiding, erasing.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(1);
insert into auth.users (id, email) values
  ('b0000000-0000-4000-8000-000000000001', 'expiry-a@example.test'),
  ('b0000000-0000-4000-8000-000000000002', 'expiry-b@example.test');

select set_config('request.jwt.claim.sub', 'b0000000-0000-4000-8000-000000000001', true);
set local role authenticated;
do $$
declare
  meta text := repeat('M', 40);
  body text := repeat('B', 40);
  first jsonb; file jsonb; listed jsonb; seconds integer;
begin
  -- Only the offered lifetimes are accepted.
  foreach seconds in array array[0, 1, 599, 601, 7200, 86401, -600] loop
    begin
      perform public.send_text(gen_random_uuid(), meta, body, auth.uid(), seconds);
      raise exception 'lifetime % accepted for text', seconds;
    exception when invalid_parameter_value then if sqlerrm <> 'INVALID_EXPIRY' then raise; end if; end;
    begin
      perform public.begin_file(gen_random_uuid(), meta, 32, auth.uid(), seconds);
      raise exception 'lifetime % accepted for a file', seconds;
    exception when invalid_parameter_value then if sqlerrm <> 'INVALID_EXPIRY' then raise; end if; end;
  end loop;

  -- A retry with the same lifetime is the same request; a different lifetime is not.
  first := public.send_text('b1000000-0000-4000-8000-000000000001', meta, body, auth.uid(), 600);
  if first <> public.send_text('b1000000-0000-4000-8000-000000000001', meta, body, auth.uid(), 600) then
    raise exception 'retry with the same lifetime changed its answer';
  end if;
  begin
    perform public.send_text('b1000000-0000-4000-8000-000000000001', meta, body, auth.uid(), 3600);
    raise exception 'changed lifetime accepted as a retry';
  exception when unique_violation then if sqlerrm <> 'REQUEST_CONFLICT' then raise; end if; end;
  begin
    perform public.send_text('b1000000-0000-4000-8000-000000000001', meta, body, auth.uid());
    raise exception 'dropped lifetime accepted as a retry';
  exception when unique_violation then if sqlerrm <> 'REQUEST_CONFLICT' then raise; end if; end;

  perform public.send_text('b1000000-0000-4000-8000-000000000002', meta, body, auth.uid(), 86400);
  perform public.send_text('b1000000-0000-4000-8000-000000000003', meta, body, auth.uid());

  -- A file's lifetime is recorded at reservation and starts when the upload is confirmed.
  file := public.begin_file('b1000000-0000-4000-8000-000000000004', meta, 32, auth.uid(), 3600);
  if file <> public.begin_file('b1000000-0000-4000-8000-000000000004', meta, 32, auth.uid(), 3600) then
    raise exception 'file retry with the same lifetime changed its answer';
  end if;
  begin
    perform public.begin_file('b1000000-0000-4000-8000-000000000004', meta, 32, auth.uid(), 600);
    raise exception 'changed file lifetime accepted as a retry';
  exception when unique_violation then if sqlerrm <> 'REQUEST_CONFLICT' then raise; end if; end;
  insert into storage.objects (bucket_id, name, metadata) values ('inbox-files', file->>'object_key', '{"size":32}'::jsonb);
  perform public.finish_file((file->>'id')::uuid);

  listed := public.list_items();
  if jsonb_array_length(listed->'items') <> 4 then raise exception 'expected four live items: %', listed; end if;
  if not exists (select 1 from jsonb_array_elements(listed->'items') e where e->>'expires_at' is null)
     or (select count(*) from jsonb_array_elements(listed->'items') e where e->>'expires_at' is not null) <> 3 then
    raise exception 'list rows do not carry the expiry time';
  end if;
  if public.get_item((first->>'id')::uuid)->>'expires_at' is null then raise exception 'detail does not carry the expiry time'; end if;
  if not exists (select 1 from storage.objects where bucket_id = 'inbox-files' and name = file->>'object_key') then
    raise exception 'live file is not readable';
  end if;
  begin
    perform public.expire_items(10);
    raise exception 'an ordinary account may run the sweeper';
  exception when insufficient_privilege then null; end;
end $$;

select set_config('request.jwt.claim.sub', 'b0000000-0000-4000-8000-000000000002', true);
select public.send_text('b2000000-0000-4000-8000-000000000001', repeat('M', 40), repeat('B', 40), auth.uid(), 600);
reset role;

do $$
begin
  -- now() is fixed inside this transaction, so the stored times are exact.
  if exists (select 1 from public.items where request_id = 'b1000000-0000-4000-8000-000000000001'
             and (expires_in_seconds <> 600 or expires_at <> ready_at + interval '10 minutes')) then
    raise exception 'text expiry time is wrong';
  end if;
  if exists (select 1 from public.items where request_id = 'b1000000-0000-4000-8000-000000000004'
             and (state <> 'ready' or expires_at is distinct from ready_at + interval '1 hour')) then
    raise exception 'file expiry does not start at confirmation';
  end if;
  if exists (select 1 from public.items where request_id = 'b1000000-0000-4000-8000-000000000003' and expires_at is not null) then
    raise exception 'an item without a lifetime received one';
  end if;
end $$;

-- Time passes for one text and the file of account A, and for the item of account B.
update public.items set expires_at = now() - interval '1 second'
where request_id in ('b1000000-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-000000000004',
                     'b2000000-0000-4000-8000-000000000001');
create temporary table revisions_before on commit drop as
  select owner_id, revision from public.inbox_versions where owner_id::text like 'b0000000-%';

-- Before the sweeper runs, nothing expired can be read any more.
select set_config('request.jwt.claim.sub', 'b0000000-0000-4000-8000-000000000001', true);
set local role authenticated;
do $$
declare listed jsonb := public.list_items(null, 30, true);
begin
  if jsonb_array_length(listed->'items') <> 2 then raise exception 'expired rows are still listed: %', listed; end if;
  if (select count(*) from public.items) <> 2 then raise exception 'expired rows are visible to direct reads'; end if;
end $$;
reset role;
do $$
declare text_id uuid; file_id uuid; key text;
begin
  select id into text_id from public.items where request_id = 'b1000000-0000-4000-8000-000000000001';
  select id, object_key into file_id, key from public.items where request_id = 'b1000000-0000-4000-8000-000000000004';
  perform set_config('test.expired_text', text_id::text, true);
  perform set_config('test.expired_file', file_id::text, true);
  perform set_config('test.expired_key', key, true);
end $$;
set local role authenticated;
do $$
begin
  begin
    perform public.get_item(current_setting('test.expired_text')::uuid);
    raise exception 'expired text is still readable';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin
    perform public.get_item(current_setting('test.expired_file')::uuid);
    raise exception 'expired file is still readable';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  if exists (select 1 from storage.objects where bucket_id = 'inbox-files' and name = current_setting('test.expired_key')) then
    raise exception 'expired file object is still downloadable';
  end if;
end $$;
reset role;

set local role service_role;
do $$
begin
  begin
    perform public.expire_items(0);
    raise exception 'invalid sweep size accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_LIMIT' then raise; end if; end;
  if public.expire_items(200) <> 3 then raise exception 'sweeper did not erase exactly the three expired items'; end if;
  if public.expire_items(200) <> 0 then raise exception 'second sweep found something to erase'; end if;
end $$;
reset role;

do $$
begin
  if (select count(*) from public.items
      where request_id in ('b1000000-0000-4000-8000-000000000001', 'b1000000-0000-4000-8000-000000000004',
                           'b2000000-0000-4000-8000-000000000001')
        and state = 'deleted' and enc_meta is null and enc_body is null and deleted_at is not null) <> 3 then
    raise exception 'expired items were not erased like deleted ones';
  end if;
  if not exists (select 1 from public.items where request_id = 'b1000000-0000-4000-8000-000000000004' and object_key is not null) then
    raise exception 'expired file lost the object key the storage cleanup needs';
  end if;
  if (select count(*) from public.items
      where request_id in ('b1000000-0000-4000-8000-000000000002', 'b1000000-0000-4000-8000-000000000003')
        and state = 'ready' and enc_meta is not null and enc_body is not null) <> 2 then
    raise exception 'items that had not expired were touched';
  end if;
  -- Two items of one account expired together: its devices are told once.
  if exists (
    select 1 from public.inbox_versions v join revisions_before b using (owner_id)
    where v.revision <> b.revision + 1
  ) or (select count(*) from revisions_before) <> 2 then
    raise exception 'revision was not advanced exactly once per account';
  end if;
end $$;

-- The expired file is now queued for removal from storage like any deleted file.
set local role service_role;
do $$
begin
  if not exists (select 1 from public.claim_file_cleanup(10) c where c.object_key = current_setting('test.expired_key')) then
    raise exception 'expired file was not queued for storage cleanup';
  end if;
end $$;
reset role;
select pass('expiring item assertions passed');
select * from finish();
rollback;
