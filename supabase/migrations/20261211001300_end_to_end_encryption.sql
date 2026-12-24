-- Item content is encrypted in the browser. The server keeps opaque envelopes and
-- can no longer read, title, preview or search any text, file name or media type.
-- Nothing is converted: plaintext rows written by earlier migrations must be
-- deleted by their owner first, so this migration never destroys content itself.
do $$
begin
  if exists (select 1 from public.items where state <> 'deleted') then
    raise exception 'PLAINTEXT_ITEMS_PRESENT'
      using hint = 'Delete or re-send existing items before enabling end-to-end encryption.';
  end if;
end;
$$;

drop function public.send_text(uuid, text, text, uuid);
drop function public.send_text_unchecked(uuid, text, text);
drop function public.begin_file(uuid, text, text, bigint, text, uuid);
drop function public.begin_file_unchecked(uuid, text, text, bigint, text);
drop function public.list_items(text, jsonb, integer);

-- Base64 of: version byte, 12-byte nonce, ciphertext, 16-byte tag (at least 29 bytes).
create function public.is_envelope(p_value text, p_max_chars integer)
returns boolean language sql immutable set search_path = '' as $$
  select p_value is not null and char_length(p_value) <= p_max_chars
    and p_value ~ '^[A-Za-z0-9+/]{38,}={0,2}$' and char_length(p_value) % 4 = 0;
$$;
revoke all on function public.is_envelope(text, integer) from public, anon, authenticated;

-- Dropping the plaintext columns also drops every constraint that mentions them.
alter table public.items
  drop column body,
  drop column title,
  drop column source_label,
  drop column original_name,
  drop column media_type,
  add column enc_meta text,
  add column enc_body text;

-- 174804 characters hold a 128 KiB body plus the 29-byte envelope overhead.
alter table public.items
  add constraint items_envelope_check check (
    (state = 'deleted' and enc_meta is null and enc_body is null)
    or (state <> 'deleted' and public.is_envelope(enc_meta, 8192)
        and ((kind = 'text' and public.is_envelope(enc_body, 174804))
          or (kind = 'file' and enc_body is null)))),
  add constraint items_kind_fields_check check (
    (kind = 'text' and object_key is null and expected_bytes is null and stored_bytes is null)
    or (kind = 'file' and object_key is not null
        and expected_bytes is not null and expected_bytes between 0 and 20971584
        and (state <> 'ready' or (stored_bytes is not null and stored_bytes = expected_bytes))));

-- A 20 MiB file grows by the envelope overhead once encrypted.
update storage.buckets set file_size_limit = 20971584 where id = 'inbox-files';

-- Every path to the deleted state erases the envelopes, not only delete_item.
create or replace function public.mark_item_deleted_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.state = 'deleted' and old.state <> 'deleted' then
    new.deleted_at := now();
    new.enc_meta := null;
    new.enc_body := null;
  end if;
  return new;
end;
$$;

-- The account key is random and only ever stored wrapped by a key derived from the
-- owner's passphrase. The first device creates it; it is never overwritten.
create table public.account_keys (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  salt text not null check (salt ~ '^[A-Za-z0-9+/]{22,44}={0,2}$'),
  iterations integer not null check (iterations between 100000 and 10000000),
  wrapped_key text not null check (public.is_envelope(wrapped_key, 128)),
  created_at timestamptz not null default now()
);
alter table public.account_keys enable row level security;
revoke all on public.account_keys from public, anon, authenticated;

create function public.get_account_key()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := auth.uid(); result jsonb;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  select jsonb_build_object('salt', k.salt, 'iterations', k.iterations, 'wrapped_key', k.wrapped_key)
    into result from public.account_keys k where k.owner_id = actor;
  return result;
end;
$$;

create function public.init_account_key(p_salt text, p_iterations integer, p_wrapped_key text, p_expected_owner uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); result jsonb;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if p_expected_owner is distinct from actor then
    raise exception using errcode = '28000', message = 'ACCOUNT_CHANGED';
  end if;
  if p_salt is null or p_salt !~ '^[A-Za-z0-9+/]{22,44}={0,2}$'
     or p_iterations is null or p_iterations < 100000 or p_iterations > 10000000
     or not public.is_envelope(p_wrapped_key, 128) then
    raise exception using errcode = '22023', message = 'INVALID_ACCOUNT_KEY';
  end if;
  -- Two devices may race; both then use whichever row was stored first.
  insert into public.account_keys (owner_id, salt, iterations, wrapped_key)
  values (actor, p_salt, p_iterations, p_wrapped_key)
  on conflict (owner_id) do nothing;
  select jsonb_build_object('salt', k.salt, 'iterations', k.iterations, 'wrapped_key', k.wrapped_key)
    into result from public.account_keys k where k.owner_id = actor;
  return result;
end;
$$;

create function public.send_text(p_request_id uuid, p_enc_meta text, p_enc_body text, p_expected_owner uuid)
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
  if p_enc_body is not null and char_length(p_enc_body) > 174804 then
    raise exception using errcode = '22023', message = 'BODY_TOO_LARGE';
  end if;
  if not public.is_envelope(p_enc_meta, 8192) or not public.is_envelope(p_enc_body, 174804) then
    raise exception using errcode = '22023', message = 'INVALID_ENVELOPE';
  end if;

  content_hash := sha256(convert_to('text' || chr(31) || p_enc_meta || chr(31) || p_enc_body, 'UTF8'));
  insert into public.items (owner_id, request_id, request_hash, kind, state, enc_meta, enc_body, ready_at)
  values (actor, p_request_id, content_hash, 'text', 'ready', p_enc_meta, p_enc_body, now())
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

create function public.begin_file(p_request_id uuid, p_enc_meta text, p_expected_bytes bigint, p_expected_owner uuid)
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
  -- An encrypted object is never smaller than its 29-byte envelope overhead.
  if p_request_id is null or not public.is_envelope(p_enc_meta, 8192)
     or p_expected_bytes is null or p_expected_bytes < 29 or p_expected_bytes > 20971584 then
    raise exception using errcode = '22023', message = 'INVALID_FILE';
  end if;
  content_hash := sha256(convert_to('file' || chr(31) || p_enc_meta || chr(31) || p_expected_bytes::text, 'UTF8'));
  insert into public.items (id, owner_id, request_id, request_hash, kind, state, enc_meta, object_key, expected_bytes)
  values (file_id, actor, p_request_id, content_hash, 'file', 'pending', p_enc_meta, actor::text || '/' || file_id::text, p_expected_bytes)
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

-- Rows and the revision come from one statement, so they share a snapshot.
-- Search happens on the device; p_with_body adds bodies small enough to scan there.
create function public.list_items(p_cursor jsonb default null, p_limit integer default 30, p_with_body boolean default false)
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
    select i.id, i.kind, i.request_id, i.enc_meta, i.stored_bytes, i.ready_at,
           case when coalesce(p_with_body, false) and char_length(i.enc_body) <= 44000 then i.enc_body end as enc_body
    from public.items i
    where i.owner_id = v_owner
      and i.state = 'ready'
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
        'ready_at', ready_at, 'stored_bytes', stored_bytes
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
    'ready_at', i.ready_at, 'object_key', i.object_key, 'stored_bytes', i.stored_bytes
  ) into v_item
  from public.items i
  where i.id = p_id and i.owner_id = v_owner and i.state = 'ready';
  if v_item is null then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  return v_item;
end;
$$;

create or replace function public.delete_item(p_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_owner uuid := auth.uid(); v_state text;
begin
  if v_owner is null then raise exception using errcode = '28000', message = 'UNAUTHENTICATED'; end if;
  select i.state into v_state from public.items i where i.id = p_id and i.owner_id = v_owner for update;
  if v_state is null then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  if v_state <> 'deleted' then
    update public.items set state = 'deleted' where id = p_id and owner_id = v_owner;
    if v_state = 'ready' then
      insert into public.inbox_versions (owner_id, revision) values (v_owner, 1)
      on conflict (owner_id) do update set revision = public.inbox_versions.revision + 1;
    end if;
  end if;
  return jsonb_build_object('id', p_id, 'state', 'deleted');
end;
$$;

-- Same claim logic as before; expiry no longer names the dropped plaintext columns.
create or replace function public.claim_file_cleanup(p_limit integer default 50)
returns table(object_key text, claim_id uuid)
language plpgsql security definer set search_path = '' as $$
begin
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception using errcode = '22023', message = 'INVALID_LIMIT';
  end if;

  -- The same row lock serializes expiry with finish_file's pending-to-ready transition.
  with expired as (
    select i.id from public.items i
    where i.kind = 'file' and i.state = 'pending'
      and i.created_at < now() - interval '24 hours'
    order by i.created_at for update skip locked limit p_limit
  )
  update public.items i set state = 'deleted'
  from expired where i.id = expired.id and i.state = 'pending';

  -- A late object upload after a previous successful removal is queued again.
  insert into public.file_cleanup_tasks (object_key)
  select i.object_key from public.items i
  where i.kind = 'file' and i.state = 'deleted' and i.object_key is not null
    and not exists (select 1 from public.file_cleanup_tasks t where t.object_key = i.object_key)
    and (i.cleanup_completed_at is null or exists (
      select 1 from storage.objects o where o.bucket_id = 'inbox-files' and o.name = i.object_key
    ))
  order by i.deleted_at, i.id limit p_limit
  on conflict on constraint file_cleanup_tasks_pkey do nothing;

  -- Objects without any reservation become eligible only after a grace period.
  insert into public.file_cleanup_tasks (object_key)
  select o.name from storage.objects o
  where o.bucket_id = 'inbox-files' and o.created_at < now() - interval '24 hours'
    and not exists (select 1 from public.items i where i.object_key = o.name)
    and not exists (select 1 from public.file_cleanup_tasks t where t.object_key = o.name)
  order by o.created_at, o.name limit p_limit
  on conflict on constraint file_cleanup_tasks_pkey do nothing;

  -- Retain idempotency tombstones for at least seven days after deletion.
  with removable as (
    select i.id from public.items i
    where i.state = 'deleted' and i.deleted_at < now() - interval '7 days'
      and (i.kind = 'text' or (i.cleanup_completed_at is not null
        and not exists (select 1 from storage.objects o where o.bucket_id = 'inbox-files' and o.name = i.object_key)
        and not exists (select 1 from public.file_cleanup_tasks t where t.object_key = i.object_key)))
    order by i.deleted_at for update skip locked limit p_limit
  )
  delete from public.items i using removable r where i.id = r.id;

  return query
  with candidates as (
    select t.object_key from public.file_cleanup_tasks t
    where t.next_attempt_at <= now() and (t.claim_until is null or t.claim_until < now())
    order by t.next_attempt_at, t.object_key for update skip locked limit p_limit
  )
  update public.file_cleanup_tasks t
  set claim_id = gen_random_uuid(), claim_until = now() + interval '5 minutes'
  from candidates c where t.object_key = c.object_key
  returning t.object_key, t.claim_id;
end;
$$;

revoke all on function public.get_account_key() from public, anon;
revoke all on function public.init_account_key(text, integer, text, uuid) from public, anon;
revoke all on function public.send_text(uuid, text, text, uuid) from public, anon;
revoke all on function public.begin_file(uuid, text, bigint, uuid) from public, anon;
revoke all on function public.list_items(jsonb, integer, boolean) from public, anon;
grant execute on function public.get_account_key() to authenticated;
grant execute on function public.init_account_key(text, integer, text, uuid) to authenticated;
grant execute on function public.send_text(uuid, text, text, uuid) to authenticated;
grant execute on function public.begin_file(uuid, text, bigint, uuid) to authenticated;
grant execute on function public.list_items(jsonb, integer, boolean) to authenticated;
