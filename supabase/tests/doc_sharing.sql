-- Sharing one document with another account: who may read, write, share and remove.
-- Keys and envelopes are synthetic strings of the right shape, not key material.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(1);
insert into auth.users (id, email) values
  ('b0000000-0000-4000-8000-000000000001', 'Share-Owner@example.test'),
  ('b0000000-0000-4000-8000-000000000002', 'share-editor@example.test'),
  ('b0000000-0000-4000-8000-000000000003', 'share-viewer@example.test'),
  ('b0000000-0000-4000-8000-000000000004', 'share-outsider@example.test'),
  ('b0000000-0000-4000-8000-000000000005', 'share-nokey@example.test');

-- Every account but the last publishes a key pair. The first write wins.
do $$
declare
  n integer;
  account uuid;
  stored jsonb;
begin
  for n in 1..4 loop
    account := ('b0000000-0000-4000-8000-00000000000' || n)::uuid;
    perform set_config('request.jwt.claim.sub', account::text, true);
    set local role authenticated;
    if public.get_share_key() is not null then raise exception 'key pair exists before setup'; end if;
    begin
      perform public.init_share_key(repeat(chr(64 + n), 122) || '==', repeat('P', 224), 'b0000000-0000-4000-8000-000000000005');
      raise exception 'account change accepted';
    exception when invalid_authorization_specification then if sqlerrm <> 'ACCOUNT_CHANGED' then raise; end if; end;
    begin
      perform public.init_share_key('too short', repeat('P', 224), account);
      raise exception 'malformed public key accepted';
    exception when invalid_parameter_value then if sqlerrm <> 'INVALID_SHARE_KEY' then raise; end if; end;
    begin
      perform public.init_share_key(repeat('A', 122) || '==', 'x', account);
      raise exception 'malformed private envelope accepted';
    exception when invalid_parameter_value then if sqlerrm <> 'INVALID_SHARE_KEY' then raise; end if; end;
    stored := public.init_share_key(repeat(chr(64 + n), 122) || '==', repeat('P', 224), account);
    if stored <> public.init_share_key(repeat('Z', 122) || '==', repeat('Q', 224), account) then raise exception 'a second pair replaced the first'; end if;
    if public.get_share_key() <> stored or stored->>'public_key' <> repeat(chr(64 + n), 122) || '==' then raise exception 'stored pair is wrong'; end if;
    reset role;
  end loop;
end $$;

-- The owner creates a document and looks people up.
select set_config('request.jwt.claim.sub', 'b0000000-0000-4000-8000-000000000001', true);
set local role authenticated;
do $$
declare
  doc uuid := 'b1000000-0000-4000-8000-000000000001';
  editor uuid := 'b0000000-0000-4000-8000-000000000002';
  viewer uuid := 'b0000000-0000-4000-8000-000000000003';
  found jsonb;
begin
  perform public.create_doc(doc, repeat('K', 84), repeat('M', 40), auth.uid());
  perform public.append_doc_update(doc, repeat('A', 40));

  found := public.find_share_key('  SHARE-EDITOR@example.test ');
  if found->>'user_id' <> editor::text or found->>'public_key' <> repeat('B', 122) || '==' then raise exception 'lookup is wrong: %', found; end if;
  if found ? 'enc_private_key' then raise exception 'lookup exposes the private half'; end if;
  begin perform public.find_share_key('nobody@example.test'); raise exception 'unknown address found';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.find_share_key('share-nokey@example.test'); raise exception 'account without a pair found';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.find_share_key(null); raise exception 'null address found';
  exception when no_data_found then null; end;

  begin perform public.share_doc(doc, auth.uid(), repeat('W', 84), 'edit'); raise exception 'shared with self';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_SHARE' then raise; end if; end;
  begin perform public.share_doc(doc, editor, repeat('W', 84), 'own'); raise exception 'unknown role accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_SHARE' then raise; end if; end;
  begin perform public.share_doc(doc, editor, 'x', 'edit'); raise exception 'malformed key accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ENVELOPE' then raise; end if; end;
  begin perform public.share_doc(doc, 'b0000000-0000-4000-8000-000000000005', repeat('W', 84), 'edit'); raise exception 'shared with an account that has no pair';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.share_doc(gen_random_uuid(), editor, repeat('W', 84), 'edit'); raise exception 'shared a missing document';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;

  perform public.share_doc(doc, editor, repeat('W', 84), 'edit');
  perform public.share_doc(doc, editor, repeat('W', 84), 'edit');
  perform public.share_doc(doc, viewer, repeat('V', 84), 'view');
  if jsonb_array_length(public.list_doc_shares(doc)) <> 2 then raise exception 'unexpected member count'; end if;
  if public.list_doc_shares(doc)->0->>'email' <> 'share-editor@example.test' or public.list_doc_shares(doc)->0->>'role' <> 'edit'
     or public.list_doc_shares(doc)->0->>'public_key' <> repeat('B', 122) || '==' then
    raise exception 'member list is wrong: %', public.list_doc_shares(doc);
  end if;
  if public.list_doc_shares(doc)::text like '%' || repeat('W', 84) || '%' then raise exception 'member list exposes wrapped keys'; end if;
  if public.get_doc_updates(doc)->>'role' <> 'owner' or public.get_doc_updates(doc)->>'enc_key' <> repeat('K', 84)
     or public.get_doc_updates(doc)->>'owner_public_key' is not null then raise exception 'owner read is wrong'; end if;
  if public.list_docs()->0->>'role' <> 'owner' or public.list_docs()->0->>'owner_email' is not null then raise exception 'own listing is wrong'; end if;
  if not public.can_use_doc_channel('doc:' || doc) or not public.can_send_doc_channel('doc:' || doc) then raise exception 'owner shut out of the channel'; end if;
end $$;
reset role;

-- A member who may edit.
select set_config('request.jwt.claim.sub', 'b0000000-0000-4000-8000-000000000002', true);
set local role authenticated;
do $$
declare
  doc uuid := 'b1000000-0000-4000-8000-000000000001';
  loaded jsonb;
  listed jsonb;
begin
  loaded := public.get_doc_updates(doc);
  if loaded->>'role' <> 'edit' or loaded->>'enc_key' <> repeat('W', 84) or loaded->>'owner_id' <> 'b0000000-0000-4000-8000-000000000001'
     or loaded->>'owner_public_key' <> repeat('A', 122) || '==' or jsonb_array_length(loaded->'updates') <> 1 then
    raise exception 'member read is wrong: %', loaded;
  end if;
  if loaded::text like '%' || repeat('K', 84) || '%' then raise exception 'member received the owner''s wrapped key'; end if;
  listed := public.list_docs();
  if jsonb_array_length(listed) <> 1 or listed->0->>'role' <> 'edit' or listed->0->>'owner_email' <> 'Share-Owner@example.test'
     or listed->0->>'enc_key' <> repeat('W', 84) or listed->0->>'owner_public_key' <> repeat('A', 122) || '==' then
    raise exception 'member listing is wrong: %', listed;
  end if;
  if (public.append_doc_update(doc, repeat('B', 40))->>'seq')::bigint <> 2 then raise exception 'member append got a wrong sequence'; end if;
  perform public.compact_doc(doc, 2, repeat('S', 40));
  if (select count(*) from public.doc_versions where doc_id = doc) <> 1 then raise exception 'member cannot see the version row'; end if;
  if not public.can_use_doc_channel('doc:' || doc) or not public.can_send_doc_channel('doc:' || doc) then raise exception 'editor shut out of the channel'; end if;

  -- Owner-only operations answer as if the document were not there.
  begin perform public.rename_doc(doc, repeat('N', 40)); raise exception 'member renamed';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.delete_doc(doc); raise exception 'member deleted';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.list_doc_shares(doc); raise exception 'member listed members';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.share_doc(doc, 'b0000000-0000-4000-8000-000000000004', repeat('W', 84), 'edit'); raise exception 'member shared';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.unshare_doc(doc, 'b0000000-0000-4000-8000-000000000003'); raise exception 'member removed another member';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform 1 from public.doc_shares; raise exception 'member read the share table';
  exception when insufficient_privilege then null; end;
  begin perform 1 from public.account_share_keys; raise exception 'member read the key table';
  exception when insufficient_privilege then null; end;
  begin perform public.doc_role(doc); raise exception 'internal role function is callable';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

-- A member who may only view.
select set_config('request.jwt.claim.sub', 'b0000000-0000-4000-8000-000000000003', true);
set local role authenticated;
do $$
declare doc uuid := 'b1000000-0000-4000-8000-000000000001';
begin
  if public.get_doc_updates(doc)->>'role' <> 'view' or public.get_doc_updates(doc)->>'enc_key' <> repeat('V', 84) then raise exception 'viewer read is wrong'; end if;
  begin perform public.append_doc_update(doc, repeat('C', 40)); raise exception 'viewer appended';
  exception when insufficient_privilege then if sqlerrm <> 'READ_ONLY' then raise; end if; end;
  begin perform public.compact_doc(doc, 2, repeat('S', 40)); raise exception 'viewer compacted';
  exception when insufficient_privilege then if sqlerrm <> 'READ_ONLY' then raise; end if; end;
  if not public.can_use_doc_channel('doc:' || doc) then raise exception 'viewer cannot listen'; end if;
  if public.can_send_doc_channel('doc:' || doc) then raise exception 'viewer can send on the channel'; end if;
  if (select count(*) from public.doc_versions where doc_id = doc) <> 1 then raise exception 'viewer cannot see the version row'; end if;
end $$;
reset role;

-- An account the document was not shared with: everything reads as missing.
select set_config('request.jwt.claim.sub', 'b0000000-0000-4000-8000-000000000004', true);
set local role authenticated;
do $$
declare doc uuid := 'b1000000-0000-4000-8000-000000000001';
begin
  begin perform public.get_doc_updates(doc); raise exception 'outsider read';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.append_doc_update(doc, repeat('C', 40)); raise exception 'outsider appended';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.compact_doc(doc, 2, repeat('S', 40)); raise exception 'outsider compacted';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  begin perform public.unshare_doc(doc, auth.uid()); raise exception 'outsider left';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  if jsonb_array_length(public.list_docs()) <> 0 then raise exception 'outsider lists the document'; end if;
  if public.can_use_doc_channel('doc:' || doc) or public.can_send_doc_channel('doc:' || doc) then raise exception 'outsider admitted to the channel'; end if;
  if (select count(*) from public.doc_versions where doc_id = doc) <> 0 then raise exception 'outsider sees the version row'; end if;
end $$;
reset role;

-- The owner changes a role and removes a member; a member leaves by itself.
select set_config('request.jwt.claim.sub', 'b0000000-0000-4000-8000-000000000001', true);
set local role authenticated;
do $$
declare doc uuid := 'b1000000-0000-4000-8000-000000000001';
begin
  perform public.share_doc(doc, 'b0000000-0000-4000-8000-000000000002', repeat('X', 84), 'view');
  if jsonb_array_length(public.list_doc_shares(doc)) <> 2 or public.list_doc_shares(doc)->0->>'role' <> 'view' then raise exception 'role change is wrong'; end if;
  perform public.unshare_doc(doc, 'b0000000-0000-4000-8000-000000000003');
  perform public.unshare_doc(doc, 'b0000000-0000-4000-8000-000000000003');
  if jsonb_array_length(public.list_doc_shares(doc)) <> 1 then raise exception 'removal is wrong'; end if;
end $$;
reset role;
select set_config('request.jwt.claim.sub', 'b0000000-0000-4000-8000-000000000003', true);
set local role authenticated;
do $$
declare doc uuid := 'b1000000-0000-4000-8000-000000000001';
begin
  begin perform public.get_doc_updates(doc); raise exception 'removed member still reads';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  if public.can_use_doc_channel('doc:' || doc) then raise exception 'removed member still listens'; end if;
end $$;
reset role;
select set_config('request.jwt.claim.sub', 'b0000000-0000-4000-8000-000000000002', true);
set local role authenticated;
do $$
declare doc uuid := 'b1000000-0000-4000-8000-000000000001';
begin
  begin perform public.append_doc_update(doc, repeat('C', 40)); raise exception 'reduced member appended';
  exception when insufficient_privilege then if sqlerrm <> 'READ_ONLY' then raise; end if; end;
  perform public.unshare_doc(doc, auth.uid());
  begin perform public.get_doc_updates(doc); raise exception 'member reads after leaving';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  if jsonb_array_length(public.list_docs()) <> 0 then raise exception 'left document still listed'; end if;
end $$;
reset role;

-- At most 20 members; deleting the document ends its shares.
do $$
declare
  doc uuid := 'b1000000-0000-4000-8000-000000000001';
  n integer;
  account uuid;
begin
  for n in 10..30 loop
    account := ('b0000000-0000-4000-8000-0000000001' || n)::uuid;
    insert into auth.users (id, email) values (account, 'share-crowd-' || n || '@example.test');
    insert into public.account_share_keys (owner_id, public_key, enc_private_key) values (account, repeat('C', 122) || '==', repeat('P', 224));
  end loop;
  perform set_config('request.jwt.claim.sub', 'b0000000-0000-4000-8000-000000000001', true);
  set local role authenticated;
  for n in 10..29 loop
    perform public.share_doc(doc, ('b0000000-0000-4000-8000-0000000001' || n)::uuid, repeat('W', 84), 'view');
  end loop;
  begin
    perform public.share_doc(doc, 'b0000000-0000-4000-8000-000000000130', repeat('W', 84), 'view');
    raise exception 'a twenty-first member was accepted';
  exception when raise_exception then if sqlerrm <> 'QUOTA_EXCEEDED' then raise; end if; end;
  -- An existing member can still have its role changed at the limit.
  perform public.share_doc(doc, 'b0000000-0000-4000-8000-000000000110', repeat('W', 84), 'edit');
  perform public.delete_doc(doc);
  reset role;
  if (select count(*) from public.doc_shares where doc_id = doc) <> 0 then raise exception 'shares outlived the document'; end if;
end $$;

-- Signed out: nothing is reachable.
set local role anon;
do $$
begin
  begin perform public.get_share_key(); raise exception 'anonymous key read allowed';
  exception when insufficient_privilege then null; end;
  begin perform public.find_share_key('share-editor@example.test'); raise exception 'anonymous lookup allowed';
  exception when insufficient_privilege then null; end;
  begin perform public.share_doc(gen_random_uuid(), gen_random_uuid(), repeat('W', 84), 'edit'); raise exception 'anonymous share allowed';
  exception when insufficient_privilege then null; end;
  begin perform public.list_doc_shares(gen_random_uuid()); raise exception 'anonymous member list allowed';
  exception when insufficient_privilege then null; end;
  begin perform public.can_send_doc_channel('doc:x'); raise exception 'anonymous channel check allowed';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
select pass('document sharing assertions passed');
select * from finish();
rollback;
