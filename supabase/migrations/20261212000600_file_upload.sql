-- PR-05: 파일 예약(begin_file)과 저장 확정(finish_file).
-- 객체 경로는 서버가 정한 owner_id/item_id 이고, 원래 이름은 표시·다운로드용이다.
create function public.begin_file(
  p_request_id uuid,
  p_source_label text,
  p_original_name text,
  p_expected_bytes bigint,
  p_media_type text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  normalized_label text := nullif(btrim(p_source_label), '');
  normalized_type text := nullif(btrim(p_media_type), '');
  content_hash bytea;
  new_id uuid := gen_random_uuid();
  stored public.items%rowtype;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  if p_request_id is null then
    raise exception using errcode = '22023', message = 'REQUEST_ID_REQUIRED';
  end if;
  if p_original_name is null or p_original_name !~ '[^[:space:]]' then
    raise exception using errcode = '22023', message = 'EMPTY_FILE_NAME';
  end if;
  if char_length(p_original_name) > 255 then
    raise exception using errcode = '22023', message = 'FILE_NAME_TOO_LONG';
  end if;
  if p_expected_bytes is null or p_expected_bytes < 0 then
    raise exception using errcode = '22023', message = 'INVALID_FILE_SIZE';
  end if;
  if p_expected_bytes > 20971520 then
    raise exception using errcode = '22023', message = 'FILE_TOO_LARGE';
  end if;
  if normalized_label is not null and char_length(normalized_label) > 80 then
    raise exception using errcode = '22023', message = 'SOURCE_LABEL_TOO_LONG';
  end if;
  if normalized_type is not null and char_length(normalized_type) > 255 then
    raise exception using errcode = '22023', message = 'INVALID_MEDIA_TYPE';
  end if;

  content_hash := sha256(convert_to(jsonb_build_array(
    'file', normalized_label, p_original_name, p_expected_bytes, normalized_type)::text, 'UTF8'));

  insert into public.items (
    id, owner_id, request_id, request_hash, kind, state, source_label,
    original_name, object_key, expected_bytes, media_type
  )
  values (
    new_id, actor, p_request_id, content_hash, 'file', 'pending', normalized_label,
    p_original_name, actor::text || '/' || new_id::text, p_expected_bytes, normalized_type
  )
  on conflict (owner_id, request_id) do nothing
  returning * into stored;

  if not found then
    select * into stored from public.items
    where owner_id = actor and request_id = p_request_id;
    if stored.request_hash is distinct from content_hash then
      raise exception using errcode = '23505', message = 'REQUEST_CONFLICT';
    end if;
  end if;

  return jsonb_build_object(
    'id', stored.id,
    'object_key', case when stored.state = 'deleted' then null else stored.object_key end,
    'state', stored.state
  );
end;
$$;

create function public.finish_file(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  item public.items%rowtype;
  object_size bigint;
  object_owner text;
  current_revision bigint;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;

  -- 확정·삭제·정리가 겹쳐도 먼저 잠근 전이 하나만 유효하다.
  select * into item from public.items
  where id = p_id and owner_id = actor and kind = 'file'
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  if item.state = 'ready' then
    return jsonb_build_object('id', item.id, 'state', item.state, 'revision', item.created_revision);
  end if;
  if item.state = 'deleted' then
    return jsonb_build_object('id', item.id, 'state', item.state, 'revision', null);
  end if;

  -- Storage가 기록한 버킷·경로·실제 크기를 본다. 객체가 없으면 pending을 유지한다.
  select (o.metadata->>'size')::bigint, o.owner_id
  into object_size, object_owner
  from storage.objects o
  where o.bucket_id = 'inbox-files' and o.name = item.object_key;

  if not found or object_size is null then
    return jsonb_build_object('id', item.id, 'state', 'pending', 'revision', null);
  end if;
  if object_owner is distinct from actor::text then
    raise exception using errcode = '42501', message = 'UPLOAD_OWNER_MISMATCH';
  end if;
  if object_size <> item.expected_bytes then
    raise exception using errcode = '22023', message = 'FILE_SIZE_MISMATCH';
  end if;

  insert into public.inbox_versions (owner_id, revision) values (actor, 1)
  on conflict (owner_id) do update set revision = public.inbox_versions.revision + 1
  returning revision into current_revision;

  update public.items
  set state = 'ready', ready_at = now(), stored_bytes = object_size, created_revision = current_revision
  where id = item.id;

  return jsonb_build_object('id', item.id, 'state', 'ready', 'revision', current_revision);
end;
$$;

revoke all on function public.begin_file(uuid, text, text, bigint, text) from public, anon;
revoke all on function public.finish_file(uuid) from public, anon;
grant execute on function public.begin_file(uuid, text, text, bigint, text) to authenticated;
grant execute on function public.finish_file(uuid) to authenticated;
