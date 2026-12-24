-- Synthetic data only. Run against an isolated local Supabase after migrations.
-- Metadata envelopes are synthetic base64 strings; object rows carry sizes only.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(1);
insert into auth.users (id, email) values
  ('70000000-0000-4000-8000-000000000001', 'file-a@example.test'),
  ('70000000-0000-4000-8000-000000000002', 'file-b@example.test');
select set_config('request.jwt.claim.sub', '70000000-0000-4000-8000-000000000001', true);
set local role authenticated;
do $$
declare
  first jsonb; replay jsonb; second jsonb; finished jsonb; detail jsonb; listed jsonb;
  key text; item_id uuid;
  meta text := repeat('Ab+/', 10) || 'AA==';
  other_meta text := repeat('B', 40);
begin
  begin
    perform public.begin_file(gen_random_uuid(), meta, 32, '70000000-0000-4000-8000-000000000002');
    raise exception 'account change accepted';
  exception when invalid_authorization_specification then
    if sqlerrm <> 'ACCOUNT_CHANGED' then raise; end if;
  end;
  if to_regprocedure('public.begin_file_unchecked(uuid,text,text,bigint,text)') is not null
     or to_regprocedure('public.begin_file(uuid,text,text,bigint,text,uuid)') is not null then
    raise exception 'plaintext reservation function still exists';
  end if;

  first := public.begin_file('71000000-0000-4000-8000-000000000001', meta, 32, auth.uid());
  replay := public.begin_file('71000000-0000-4000-8000-000000000001', meta, 32, auth.uid());
  if first <> replay then raise exception 'begin is not idempotent'; end if;
  if first->>'state' <> 'pending' or first->>'object_key' <> auth.uid()::text || '/' || (first->>'id') then
    raise exception 'unexpected reservation: %', first;
  end if;
  -- Identical metadata and size under a new request is a separate file.
  second := public.begin_file('71000000-0000-4000-8000-000000000002', meta, 32, auth.uid());
  if first->>'object_key' = second->>'object_key' then raise exception 'keys must differ'; end if;
  begin
    perform public.begin_file('71000000-0000-4000-8000-000000000001', other_meta, 32, auth.uid());
    raise exception 'request conflict accepted';
  exception when unique_violation then if sqlerrm <> 'REQUEST_CONFLICT' then raise; end if; end;
  begin
    perform public.begin_file('71000000-0000-4000-8000-000000000001', meta, 33, auth.uid());
    raise exception 'size conflict accepted';
  exception when unique_violation then if sqlerrm <> 'REQUEST_CONFLICT' then raise; end if; end;

  -- 20 MiB plus envelope allowance is the ceiling; 29 bytes is an encrypted empty file.
  begin
    perform public.begin_file(gen_random_uuid(), meta, 20971585, auth.uid());
    raise exception 'oversized file accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_FILE' then raise; end if; end;
  begin
    perform public.begin_file(gen_random_uuid(), meta, 28, auth.uid());
    raise exception 'file smaller than an envelope accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_FILE' then raise; end if; end;
  begin
    perform public.begin_file(gen_random_uuid(), '가상.txt', 32, auth.uid());
    raise exception 'plaintext name accepted as metadata';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_FILE' then raise; end if; end;
  begin
    perform public.begin_file(gen_random_uuid(), null, 32, auth.uid());
    raise exception 'missing metadata accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_FILE' then raise; end if; end;
  begin
    perform public.begin_file(null, meta, 32, auth.uid());
    raise exception 'missing request id accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_FILE' then raise; end if; end;
  perform public.begin_file('71000000-0000-4000-8000-000000000003', meta, 20971584, auth.uid());
  perform public.begin_file('71000000-0000-4000-8000-000000000004', meta, 29, auth.uid());

  insert into storage.objects (bucket_id, name, metadata) values ('inbox-files', second->>'object_key', '{"size":31}'::jsonb);
  begin
    perform public.finish_file((second->>'id')::uuid); raise exception 'mismatched size accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'SIZE_MISMATCH' then raise; end if; end;
  item_id := (first->>'id')::uuid; key := first->>'object_key';
  begin
    perform public.finish_file(item_id);
    raise exception 'finish without object accepted';
  exception when no_data_found then if sqlerrm <> 'UPLOAD_INCOMPLETE' then raise; end if; end;
  begin
    insert into storage.objects (bucket_id, name, metadata) values ('inbox-files', 'other/invalid', '{"size":32}'::jsonb);
    raise exception 'invalid path accepted';
  exception when insufficient_privilege then null; end;
  insert into storage.objects (bucket_id, name, metadata) values ('inbox-files', key, '{"size":32}'::jsonb);
  if exists (select 1 from storage.objects where bucket_id='inbox-files' and name=key) then
    raise exception 'pending object readable';
  end if;
  if exists (select 1 from jsonb_array_elements(public.list_items(null, 100)->'items')) then
    raise exception 'pending reservation is listed';
  end if;
  finished := public.finish_file(item_id);
  if finished <> public.finish_file(item_id) then raise exception 'finish retry changed'; end if;
  if finished->>'state' <> 'ready' or (finished->>'revision')::bigint <> 1 then
    raise exception 'unexpected finish result: %', finished;
  end if;
  if not exists (select 1 from storage.objects where bucket_id='inbox-files' and name=key) then raise exception 'ready object not readable'; end if;
  begin
    insert into storage.objects (bucket_id, name, metadata) values ('inbox-files', key || '-again', '{"size":32}'::jsonb);
    raise exception 'upload beside a confirmed object accepted';
  exception when insufficient_privilege then null; end;

  detail := public.get_item(item_id);
  if detail->>'enc_meta' is distinct from meta or detail->>'object_key' <> key or detail->>'kind' <> 'file'
     or detail->>'request_id' <> '71000000-0000-4000-8000-000000000001'
     or (detail->>'stored_bytes')::bigint <> 32 or detail->>'enc_body' is not null then
    raise exception 'file details missing: %', detail;
  end if;
  if detail ? 'original_name' or detail ? 'media_type' then raise exception 'detail exposes plaintext fields'; end if;
  listed := public.list_items(null, 100, true);
  if jsonb_array_length(listed->'items') <> 1 or listed->'items'->0->>'id' <> item_id::text
     or listed->'items'->0->>'enc_meta' is distinct from meta
     or (listed->'items'->0->>'stored_bytes')::bigint <> 32 then
    raise exception 'confirmed file is not listed correctly: %', listed;
  end if;

  perform set_config('request.jwt.claim.sub', '70000000-0000-4000-8000-000000000002', true);
  if exists (select 1 from storage.objects where bucket_id='inbox-files' and name=key) then raise exception 'cross-account read'; end if;
  begin
    perform public.finish_file(item_id); raise exception 'cross-account finish accepted';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin
    perform public.get_item(item_id); raise exception 'cross-account detail accepted';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  perform set_config('request.jwt.claim.sub', '70000000-0000-4000-8000-000000000001', true);
  perform public.delete_item(item_id);
  if exists (select 1 from storage.objects where bucket_id='inbox-files' and name=key) then raise exception 'deleted object readable'; end if;
  begin
    perform public.finish_file(item_id); raise exception 'deleted file finished';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
end $$;
reset role;
do $$
begin
  -- The object key stays for cleanup; the metadata envelope does not.
  if not exists (
    select 1 from public.items
    where request_id = '71000000-0000-4000-8000-000000000001' and state = 'deleted'
      and enc_meta is null and object_key is not null
  ) then
    raise exception 'deleted file kept its metadata or lost its key';
  end if;
  if (select file_size_limit from storage.buckets where id = 'inbox-files') <> 20971584 then
    raise exception 'bucket limit does not allow an encrypted 20 MiB file';
  end if;
end $$;
select pass('file access assertions passed');
select * from finish();
rollback;
