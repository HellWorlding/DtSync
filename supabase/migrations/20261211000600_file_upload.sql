create function public.begin_file(p_request_id uuid, p_source_label text, p_original_name text, p_expected_bytes bigint, p_media_type text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  label text := nullif(btrim(p_source_label), '');
  file_id uuid := gen_random_uuid();
  content_hash bytea;
  stored public.items%rowtype;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if p_request_id is null or p_original_name is null or btrim(p_original_name) = ''
     or char_length(p_original_name) > 255 or p_original_name ~ E'[/\\\\]' or p_original_name ~ '[[:cntrl:]]'
     or p_expected_bytes is null or p_expected_bytes < 0 or p_expected_bytes > 20971520
     or (label is not null and char_length(label) > 80)
     or (p_media_type is not null and char_length(p_media_type) > 255) then
    raise exception using errcode = '22023', message = 'INVALID_FILE';
  end if;
  content_hash := sha256(convert_to(jsonb_build_array('file', label, p_original_name, p_expected_bytes, p_media_type)::text, 'UTF8'));
  insert into public.items (id, owner_id, request_id, request_hash, kind, state, source_label, original_name, object_key, expected_bytes, media_type)
  values (file_id, actor, p_request_id, content_hash, 'file', 'pending', label, p_original_name, actor::text || '/' || file_id::text, p_expected_bytes, p_media_type)
  on conflict (owner_id, request_id) do nothing returning * into stored;
  if not found then
    select * into stored from public.items where owner_id = actor and request_id = p_request_id;
    if stored.request_hash is distinct from content_hash then
      raise exception using errcode = '23505', message = 'REQUEST_CONFLICT';
    end if;
  end if;
  return jsonb_build_object('id', stored.id, 'object_key', stored.object_key, 'state', stored.state);
end;
$$;

create function public.finish_file(p_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); item public.items%rowtype; actual_size bigint; rev bigint;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  select * into item from public.items where id = p_id and owner_id = actor and kind = 'file' for update;
  if not found or item.state = 'deleted' then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  if item.state = 'ready' then return jsonb_build_object('id', item.id, 'state', item.state, 'revision', item.created_revision); end if;
  select (metadata->>'size')::bigint into actual_size from storage.objects where bucket_id = 'inbox-files' and name = item.object_key;
  if not found then raise exception using errcode = 'P0002', message = 'UPLOAD_INCOMPLETE'; end if;
  if actual_size is distinct from item.expected_bytes then raise exception using errcode = '22023', message = 'SIZE_MISMATCH'; end if;
  insert into public.inbox_versions (owner_id, revision) values (actor, 1)
  on conflict (owner_id) do update set revision = public.inbox_versions.revision + 1 returning revision into rev;
  update public.items set state = 'ready', stored_bytes = actual_size, ready_at = now(), created_revision = rev where id = item.id;
  return jsonb_build_object('id', item.id, 'state', 'ready', 'revision', rev);
end;
$$;
revoke all on function public.begin_file(uuid,text,text,bigint,text) from public, anon;
revoke all on function public.finish_file(uuid) from public, anon;
grant execute on function public.begin_file(uuid,text,text,bigint,text) to authenticated;
grant execute on function public.finish_file(uuid) to authenticated;
