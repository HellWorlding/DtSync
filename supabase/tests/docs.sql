-- Synthetic envelopes only. Shared documents: ordering, compaction, isolation, limits.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(1);
insert into auth.users (id, email) values
  ('a0000000-0000-4000-8000-000000000001', 'docs-a@example.test'),
  ('a0000000-0000-4000-8000-000000000002', 'docs-b@example.test');
select set_config('request.jwt.claim.sub', 'a0000000-0000-4000-8000-000000000001', true);
set local role authenticated;
do $$
declare
  doc uuid := 'a1000000-0000-4000-8000-000000000001';
  wrapped text := repeat('K', 84);
  meta text := repeat('M', 40);
  created jsonb; loaded jsonb; n integer;
begin
  begin
    perform public.create_doc(doc, wrapped, meta, 'a0000000-0000-4000-8000-000000000002');
    raise exception 'account change accepted';
  exception when invalid_authorization_specification then if sqlerrm <> 'ACCOUNT_CHANGED' then raise; end if; end;
  begin
    perform public.create_doc(doc, 'not an envelope', meta, auth.uid());
    raise exception 'invalid key envelope accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ENVELOPE' then raise; end if; end;
  created := public.create_doc(doc, wrapped, meta, auth.uid());
  if created <> public.create_doc(doc, wrapped, meta, auth.uid()) then raise exception 'create is not idempotent'; end if;
  begin
    perform public.create_doc(doc, repeat('X', 84), meta, auth.uid());
    raise exception 'different key for the same id accepted';
  exception when unique_violation then if sqlerrm <> 'REQUEST_CONFLICT' then raise; end if; end;

  -- Changes get consecutive sequence numbers.
  for n in 1..5 loop
    if (public.append_doc_update(doc, repeat('A', 36) || lpad(n::text, 4, 'B'))->>'seq')::bigint <> n then
      raise exception 'sequence is not consecutive at %', n;
    end if;
  end loop;
  loaded := public.get_doc_updates(doc);
  if (loaded->>'head_seq')::bigint <> 5 or jsonb_array_length(loaded->'updates') <> 5
     or loaded->'updates'->0->>'seq' <> '1' or loaded->'updates'->4->>'seq' <> '5' then
    raise exception 'full read is wrong: %', loaded;
  end if;
  if jsonb_array_length(public.get_doc_updates(doc, 3)->'updates') <> 2 then raise exception 'incremental read is wrong'; end if;
  if (select head_seq from public.doc_versions where doc_id = doc) <> 5 then raise exception 'published version did not advance'; end if;

  -- Compaction replaces the covered changes and keeps later ones.
  begin
    perform public.compact_doc(doc, 6, repeat('S', 40));
    raise exception 'compaction beyond the head accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_SEQUENCE' then raise; end if; end;
  perform public.compact_doc(doc, 3, repeat('S', 40));
  loaded := public.get_doc_updates(doc);
  if jsonb_array_length(loaded->'updates') <> 3 or loaded->'updates'->0->>'kind' <> 'snapshot'
     or loaded->'updates'->0->>'seq' <> '3' or loaded->'updates'->1->>'seq' <> '4' or (loaded->>'head_seq')::bigint <> 5 then
    raise exception 'compaction result is wrong: %', loaded;
  end if;
  -- A snapshot below the newest one would only add stored bytes, so it is refused.
  begin
    perform public.compact_doc(doc, 2, repeat('S', 40));
    raise exception 'compaction below the newest snapshot accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_SEQUENCE' then raise; end if; end;
  perform public.compact_doc(doc, 3, repeat('T', 40));
  if (select count(*) from jsonb_array_elements(public.get_doc_updates(doc)->'updates') as u(row) where u.row->>'kind' = 'snapshot') <> 1 then
    raise exception 'more than one snapshot stored';
  end if;
  -- A device that had read up to 2 now receives the snapshot instead of change 3.
  if public.get_doc_updates(doc, 2)->'updates'->0->>'kind' <> 'snapshot' then raise exception 'late reader misses the snapshot'; end if;
  if (public.append_doc_update(doc, repeat('A', 40))->>'seq')::bigint <> 6 then raise exception 'sequence broke after compaction'; end if;

  begin
    perform public.append_doc_update(doc, repeat('A', 349532));
    raise exception 'oversized change accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'UPDATE_TOO_LARGE' then raise; end if; end;
  begin
    perform public.append_doc_update(doc, 'x');
    raise exception 'invalid change accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ENVELOPE' then raise; end if; end;
  begin
    insert into public.doc_updates (doc_id, seq, kind, enc_update) values (doc, 99, 'update', repeat('A', 40));
    raise exception 'direct write allowed';
  exception when insufficient_privilege then null; end;
  begin
    perform 1 from public.docs;
    raise exception 'direct read of documents allowed';
  exception when insufficient_privilege then null; end;
  -- Only the owner may use the document's live channel, and only by its exact name.
  if not public.can_use_doc_channel('doc:' || doc::text) then raise exception 'owner refused on the live channel'; end if;
  if public.can_use_doc_channel('doc:' || gen_random_uuid()::text) or public.can_use_doc_channel(doc::text)
     or public.can_use_doc_channel(null) then
    raise exception 'live channel open under another name';
  end if;
  perform public.rename_doc(doc, repeat('N', 40));
  if public.list_docs()->0->>'enc_meta' <> repeat('N', 40) then raise exception 'rename not stored'; end if;

  -- Another account can neither see nor touch the document, and cannot tell it exists.
  perform set_config('request.jwt.claim.sub', 'a0000000-0000-4000-8000-000000000002', true);
  if jsonb_array_length(public.list_docs()) <> 0 then raise exception 'cross-account list'; end if;
  if exists (select 1 from public.doc_versions) then raise exception 'cross-account version row visible'; end if;
  if public.can_use_doc_channel('doc:' || doc::text) then raise exception 'cross-account live channel'; end if;
  begin perform public.get_doc_updates(doc); raise exception 'cross-account read';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.append_doc_update(doc, repeat('A', 40)); raise exception 'cross-account append';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.compact_doc(doc, 1, repeat('A', 40)); raise exception 'cross-account compaction';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.delete_doc(doc); raise exception 'cross-account delete';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.create_doc(doc, wrapped, meta, auth.uid()); raise exception 'id takeover accepted';
  exception when unique_violation then if sqlerrm <> 'REQUEST_CONFLICT' then raise; end if; end;

  -- Deleting erases the key and every change, and is idempotent.
  perform set_config('request.jwt.claim.sub', 'a0000000-0000-4000-8000-000000000001', true);
  perform public.delete_doc(doc);
  perform public.delete_doc(doc);
  if jsonb_array_length(public.list_docs()) <> 0 then raise exception 'deleted document still listed'; end if;
  if public.can_use_doc_channel('doc:' || doc::text) then raise exception 'live channel survives deletion'; end if;
  begin perform public.get_doc_updates(doc); raise exception 'deleted document readable';
  exception when no_data_found then null; end;
end $$;
reset role;
do $$
begin
  if exists (select 1 from public.doc_updates) then raise exception 'changes survived deletion'; end if;
  if exists (select 1 from public.docs where enc_key is not null or enc_meta is not null) then raise exception 'key survived deletion'; end if;
  if (select count(*) from pg_policies where schemaname = 'realtime' and tablename = 'messages'
        and policyname in ('dtsync_doc_live_read', 'dtsync_doc_live_write')) <> 2 then
    raise exception 'live channel policies are missing';
  end if;
end $$;

-- A document that has grown past the stored limit refuses changes until compacted.
insert into public.docs (id, owner_id, enc_key, enc_meta, head_seq, stored_chars)
values ('a1000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', repeat('K', 84), repeat('M', 40), 1, 11184800);
insert into public.doc_updates (doc_id, seq, kind, enc_update) values ('a1000000-0000-4000-8000-000000000002', 1, 'update', repeat('A', 40));
insert into public.doc_versions (doc_id, owner_id, head_seq) values ('a1000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 1);
set local role authenticated;
do $$
begin
  begin
    perform public.append_doc_update('a1000000-0000-4000-8000-000000000002', repeat('A', 40));
    raise exception 'change beyond the stored limit accepted';
  exception when raise_exception then if sqlerrm <> 'COMPACTION_REQUIRED' then raise; end if; end;
  perform public.compact_doc('a1000000-0000-4000-8000-000000000002', 1, repeat('S', 40));
  perform public.append_doc_update('a1000000-0000-4000-8000-000000000002', repeat('A', 40));
end $$;
reset role;
select pass('shared document assertions passed');
select * from finish();
rollback;
