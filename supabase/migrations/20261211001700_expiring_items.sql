-- Items may carry a lifetime chosen by the sender (10 minutes, 1 hour or 1 day),
-- for content such as credentials that should not stay in the inbox. The lifetime
-- is a timestamp the server can see; the content stays encrypted.
-- A scheduler must call expire_items() to erase what has run out (the cleanup
-- worker does so on every run). Until it runs, expired rows are hidden from every
-- read but their envelopes are still stored.
alter table public.items
  add column expires_in_seconds integer check (expires_in_seconds in (600, 3600, 86400)),
  add column expires_at timestamptz;

create index items_expiry on public.items (expires_at) where state = 'ready' and expires_at is not null;

drop function public.send_text(uuid, text, text, uuid);
drop function public.begin_file(uuid, text, bigint, uuid);

create function public.send_text(p_request_id uuid, p_enc_meta text, p_enc_body text, p_expected_owner uuid,
  p_expires_in_seconds integer default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  content_hash bytea;
  stored public.items%rowtype;
  current_revision bigint;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if p_expected_owner is distinct from actor then
    raise exception using errcode = '28000', message = 'ACCOUNT_CHANGED';
  end if;
  if p_request_id is null then
    raise exception using errcode = '22023', message = 'REQUEST_ID_REQUIRED';
  end if;
  if p_expires_in_seconds is not null and p_expires_in_seconds not in (600, 3600, 86400) then
    raise exception using errcode = '22023', message = 'INVALID_EXPIRY';
  end if;
  if p_enc_body is not null and char_length(p_enc_body) > 174804 then
    raise exception using errcode = '22023', message = 'BODY_TOO_LARGE';
  end if;
  if not public.is_envelope(p_enc_meta, 8192) or not public.is_envelope(p_enc_body, 174804) then
    raise exception using errcode = '22023', message = 'INVALID_ENVELOPE';
  end if;

  -- The lifetime is part of the request: a retry that changes it is a different request.
  content_hash := sha256(convert_to('text' || chr(31) || p_enc_meta || chr(31) || p_enc_body
    || chr(31) || coalesce(p_expires_in_seconds::text, ''), 'UTF8'));
  insert into public.items (owner_id, request_id, request_hash, kind, state, enc_meta, enc_body, ready_at,
    expires_in_seconds, expires_at)
  values (actor, p_request_id, content_hash, 'text', 'ready', p_enc_meta, p_enc_body, now(),
    p_expires_in_seconds, now() + make_interval(secs => p_expires_in_seconds))
  on conflict (owner_id, request_id) do nothing
  returning * into stored;

  if found then
    insert into public.inbox_versions (owner_id, revision) values (actor, 1)
    on conflict (owner_id) do update set revision = public.inbox_versions.revision + 1
    returning revision into current_revision;
    update public.items set created_revision = current_revision where id = stored.id;
    return jsonb_build_object('id', stored.id, 'state', stored.state, 'revision', current_revision);
  end if;

  select * into stored from public.items i where i.owner_id = actor and i.request_id = p_request_id;
  if stored.request_hash is distinct from content_hash then
    raise exception using errcode = '23505', message = 'REQUEST_CONFLICT';
  end if;
  return jsonb_build_object('id', stored.id, 'state', stored.state, 'revision', stored.created_revision);
end;
$$;

create function public.begin_file(p_request_id uuid, p_enc_meta text, p_expected_bytes bigint, p_expected_owner uuid,
  p_expires_in_seconds integer default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  file_id uuid := gen_random_uuid();
  content_hash bytea;
  stored public.items%rowtype;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if p_expected_owner is distinct from actor then
    raise exception using errcode = '28000', message = 'ACCOUNT_CHANGED';
  end if;
  if p_expires_in_seconds is not null and p_expires_in_seconds not in (600, 3600, 86400) then
    raise exception using errcode = '22023', message = 'INVALID_EXPIRY';
  end if;
  -- An encrypted object is never smaller than its 29-byte envelope overhead.
  if p_request_id is null or not public.is_envelope(p_enc_meta, 8192)
     or p_expected_bytes is null or p_expected_bytes < 29 or p_expected_bytes > 20971584 then
    raise exception using errcode = '22023', message = 'INVALID_FILE';
  end if;
  content_hash := sha256(convert_to('file' || chr(31) || p_enc_meta || chr(31) || p_expected_bytes::text
    || chr(31) || coalesce(p_expires_in_seconds::text, ''), 'UTF8'));
  -- The lifetime of a file starts when its upload is confirmed, not when it is reserved.
  insert into public.items (id, owner_id, request_id, request_hash, kind, state, enc_meta, object_key, expected_bytes,
    expires_in_seconds)
  values (file_id, actor, p_request_id, content_hash, 'file', 'pending', p_enc_meta, actor::text || '/' || file_id::text,
    p_expected_bytes, p_expires_in_seconds)
  on conflict (owner_id, request_id) do nothing returning * into stored;
  if not found then
    select * into stored from public.items i where i.owner_id = actor and i.request_id = p_request_id;
    if stored.request_hash is distinct from content_hash then
      raise exception using errcode = '23505', message = 'REQUEST_CONFLICT';
    end if;
  end if;
  return jsonb_build_object('id', stored.id, 'object_key', stored.object_key, 'state', stored.state);
end;
$$;

create or replace function public.finish_file(p_id uuid)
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
  update public.items set state = 'ready', stored_bytes = actual_size, ready_at = now(), created_revision = rev,
    expires_at = now() + make_interval(secs => item.expires_in_seconds)
  where id = item.id;
  return jsonb_build_object('id', item.id, 'state', 'ready', 'revision', rev);
end;
$$;

-- Rows and the revision come from one statement, so they share a snapshot.
-- Search happens on the device; p_with_body adds bodies small enough to scan there.
-- An item past its lifetime is never returned, whether or not it has been erased yet.
create or replace function public.list_items(p_cursor jsonb default null, p_limit integer default 30, p_with_body boolean default false)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_limit integer := coalesce(p_limit, 30);
  v_cursor_time timestamptz;
  v_cursor_id uuid;
  v_result jsonb;
begin
  if v_owner is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  if v_limit < 1 or v_limit > 100 then
    raise exception using errcode = '22023', message = 'INVALID_LIMIT';
  end if;
  if p_cursor is not null then
    if jsonb_typeof(p_cursor) <> 'object'
       or not (p_cursor ? 'ready_at' and p_cursor ? 'id')
       or p_cursor->>'ready_at' is null or p_cursor->>'id' is null then
      raise exception using errcode = '22023', message = 'INVALID_CURSOR';
    end if;
    begin
      v_cursor_time := (p_cursor->>'ready_at')::timestamptz;
      v_cursor_id := (p_cursor->>'id')::uuid;
    exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow then
      raise exception using errcode = '22023', message = 'INVALID_CURSOR';
    end;
  end if;

  with matched as materialized (
    select i.id, i.kind, i.request_id, i.enc_meta, i.stored_bytes, i.ready_at, i.expires_at,
           case when coalesce(p_with_body, false) and char_length(i.enc_body) <= 44000 then i.enc_body end as enc_body
    from public.items i
    where i.owner_id = v_owner
      and i.state = 'ready'
      and (i.expires_at is null or i.expires_at > now())
      and (v_cursor_time is null or (i.ready_at, i.id) < (v_cursor_time, v_cursor_id))
    order by i.ready_at desc, i.id desc
    limit v_limit + 1
  ),
  page as materialized (
    select * from matched order by ready_at desc, id desc limit v_limit
  )
  select jsonb_build_object(
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', id, 'kind', kind, 'request_id', request_id, 'enc_meta', enc_meta, 'enc_body', enc_body,
        'ready_at', ready_at, 'stored_bytes', stored_bytes, 'expires_at', expires_at
      ) order by ready_at desc, id desc) from page
    ), '[]'::jsonb),
    'next_cursor', case when (select count(*) from matched) > v_limit then (
      select jsonb_build_object('ready_at', ready_at, 'id', id)
      from page order by ready_at asc, id asc limit 1
    ) else null end,
    'revision', coalesce((select revision from public.inbox_versions where owner_id = v_owner), 0)
  ) into v_result;
  return v_result;
end;
$$;

create or replace function public.get_item(p_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_owner uuid := auth.uid();
  v_item jsonb;
begin
  if v_owner is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  select jsonb_build_object(
    'id', i.id, 'kind', i.kind, 'request_id', i.request_id, 'enc_meta', i.enc_meta, 'enc_body', i.enc_body,
    'ready_at', i.ready_at, 'object_key', i.object_key, 'stored_bytes', i.stored_bytes, 'expires_at', i.expires_at
  ) into v_item
  from public.items i
  where i.id = p_id and i.owner_id = v_owner and i.state = 'ready'
    and (i.expires_at is null or i.expires_at > now());
  if v_item is null then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  return v_item;
end;
$$;

-- Direct table reads follow the same rule as the functions.
drop policy items_select_own_ready on public.items;
create policy items_select_own_ready on public.items for select to authenticated
  using (owner_id = (select auth.uid()) and state = 'ready' and (expires_at is null or expires_at > now()));

-- A file past its lifetime must stop being downloadable at once, like a deleted one.
drop policy inbox_files_read on storage.objects;
create policy inbox_files_read on storage.objects for select to authenticated
  using (bucket_id = 'inbox-files' and exists (
    select 1 from public.items i where i.owner_id = auth.uid() and i.kind = 'file'
      and i.state = 'ready' and i.object_key = name
      and (i.expires_at is null or i.expires_at > now())
  ));

-- Erases items whose lifetime has run out, exactly as an owner's delete would:
-- the trigger clears the envelopes, the revision tells open devices to re-read,
-- and a file's object is left for the storage cleanup queue.
create function public.expire_items(p_limit integer default 200)
returns integer language plpgsql security definer set search_path = '' as $$
declare affected integer;
begin
  if p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception using errcode = '22023', message = 'INVALID_LIMIT';
  end if;
  with due as (
    select i.id from public.items i
    where i.state = 'ready' and i.expires_at is not null and i.expires_at <= now()
    order by i.expires_at for update skip locked limit p_limit
  ),
  gone as (
    update public.items i set state = 'deleted'
    from due where i.id = due.id and i.state = 'ready'
    returning i.owner_id
  ),
  bumped as (
    insert into public.inbox_versions (owner_id, revision)
    select g.owner_id, 1 from (select distinct owner_id from gone) g
    on conflict (owner_id) do update set revision = public.inbox_versions.revision + 1
    returning 1
  )
  -- Data-modifying parts of a statement always run, whether or not they are read here.
  select count(*)::integer into affected from gone;
  return affected;
end;
$$;

revoke all on function public.send_text(uuid, text, text, uuid, integer) from public, anon;
revoke all on function public.begin_file(uuid, text, bigint, uuid, integer) from public, anon;
revoke all on function public.expire_items(integer) from public, anon, authenticated;
grant execute on function public.send_text(uuid, text, text, uuid, integer) to authenticated;
grant execute on function public.begin_file(uuid, text, bigint, uuid, integer) to authenticated;
grant execute on function public.expire_items(integer) to service_role;
