-- Sharing one document with other accounts.
--
-- Each account has a key pair (ECDH P-256). The public half is stored in the clear;
-- the private half is sealed with the account key on the device, so the server holds
-- it without being able to use it. To share a document its owner wraps the document
-- key for the member with a key both derive from their pairs, and stores the result
-- here. The server never sees a document key and cannot produce one.
--
-- What the server does decide is access: a member may read the change records, and
-- with the role 'edit' also append and compact. Renaming, deleting and sharing stay
-- with the owner. An id the caller has no access to answers NOT_FOUND, exactly as an
-- id that does not exist.

create table public.account_share_keys (
  owner_id uuid primary key references auth.users (id) on delete cascade,
  -- SubjectPublicKeyInfo of a P-256 key, base64: always 124 characters.
  public_key text not null check (public_key ~ '^[A-Za-z0-9+/]{122}==$'),
  enc_private_key text not null check (public.is_envelope(enc_private_key, 512)),
  created_at timestamptz not null default now()
);

create table public.doc_shares (
  doc_id uuid not null references public.docs (id) on delete cascade,
  member_id uuid not null references auth.users (id) on delete cascade,
  -- The document key, wrapped for this member only.
  enc_key text not null check (public.is_envelope(enc_key, 128)),
  role text not null check (role in ('view', 'edit')),
  created_at timestamptz not null default now(),
  primary key (doc_id, member_id)
);
create index doc_shares_member_idx on public.doc_shares (member_id, doc_id);

alter table public.account_share_keys enable row level security;
alter table public.doc_shares enable row level security;
revoke all on public.account_share_keys, public.doc_shares from public, anon, authenticated;

-- --- Key pairs -----------------------------------------------------------------

create function public.get_share_key()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := auth.uid(); result jsonb;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  select jsonb_build_object('public_key', k.public_key, 'enc_private_key', k.enc_private_key)
    into result from public.account_share_keys k where k.owner_id = actor;
  return result;
end;
$$;

-- Written once. Two devices may race; both then use whichever pair was stored first.
create function public.init_share_key(p_public_key text, p_enc_private_key text, p_expected_owner uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); result jsonb;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if p_expected_owner is distinct from actor then
    raise exception using errcode = '28000', message = 'ACCOUNT_CHANGED';
  end if;
  if p_public_key is null or p_public_key !~ '^[A-Za-z0-9+/]{122}==$'
     or not public.is_envelope(p_enc_private_key, 512) then
    raise exception using errcode = '22023', message = 'INVALID_SHARE_KEY';
  end if;
  insert into public.account_share_keys (owner_id, public_key, enc_private_key)
  values (actor, p_public_key, p_enc_private_key)
  on conflict (owner_id) do nothing;
  select jsonb_build_object('public_key', k.public_key, 'enc_private_key', k.enc_private_key)
    into result from public.account_share_keys k where k.owner_id = actor;
  return result;
end;
$$;

-- An unknown address and an account that has no key pair yet answer the same.
create function public.find_share_key(p_email text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := auth.uid(); result jsonb;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if p_email is null or char_length(p_email) > 254 then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  select jsonb_build_object('user_id', u.id, 'public_key', k.public_key) into result
  from auth.users u join public.account_share_keys k on k.owner_id = u.id
  where lower(u.email) = lower(btrim(p_email))
  order by u.created_at limit 1;
  if result is null then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  return result;
end;
$$;

-- --- Access --------------------------------------------------------------------

-- 'owner', 'edit', 'view', or null when the caller has no access to an active document.
create function public.doc_role(p_id uuid)
returns text language sql stable security definer set search_path = '' as $$
  select case when d.owner_id = auth.uid() then 'owner'
              else (select s.role from public.doc_shares s where s.doc_id = d.id and s.member_id = auth.uid()) end
  from public.docs d where d.id = p_id and d.state = 'active';
$$;

create or replace function public.can_use_doc_channel(p_topic text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.docs d
    where d.state = 'active' and p_topic = 'doc:' || d.id::text
      and (d.owner_id = auth.uid()
           or exists (select 1 from public.doc_shares s where s.doc_id = d.id and s.member_id = auth.uid()))
  );
$$;

-- Sending on the live channel is editing: a member who may only view cannot.
create function public.can_send_doc_channel(p_topic text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.docs d
    where d.state = 'active' and p_topic = 'doc:' || d.id::text
      and (d.owner_id = auth.uid()
           or exists (select 1 from public.doc_shares s
                      where s.doc_id = d.id and s.member_id = auth.uid() and s.role = 'edit'))
  );
$$;

create function public.is_doc_member(p_doc_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.doc_shares s join public.docs d on d.id = s.doc_id
    where s.doc_id = p_doc_id and s.member_id = auth.uid() and d.state = 'active'
  );
$$;

create policy doc_versions_select_member on public.doc_versions for select to authenticated
  using (public.is_doc_member(doc_id));

do $$
begin
  if to_regclass('realtime.messages') is null or to_regprocedure('realtime.topic()') is null then
    raise notice 'Realtime authorization tables are absent; live document channels stay closed.';
    return;
  end if;
  if exists (select 1 from pg_policies where schemaname = 'realtime' and tablename = 'messages' and policyname = 'dtsync_doc_live_write') then
    alter policy dtsync_doc_live_write on realtime.messages
      with check (public.can_send_doc_channel((select realtime.topic())));
  else
    create policy dtsync_doc_live_write on realtime.messages for insert to authenticated
      with check (public.can_send_doc_channel((select realtime.topic())));
  end if;
end;
$$;

-- --- Sharing -------------------------------------------------------------------

-- Sending the same member again replaces the wrapped key and the role, so a retry
-- after a lost response and a change of role are the same call.
create function public.share_doc(p_id uuid, p_member_id uuid, p_enc_key text, p_role text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid();
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if p_role is null or p_role not in ('view', 'edit') or p_member_id is null or p_member_id = actor then
    raise exception using errcode = '22023', message = 'INVALID_SHARE';
  end if;
  if not public.is_envelope(p_enc_key, 128) then
    raise exception using errcode = '22023', message = 'INVALID_ENVELOPE';
  end if;
  perform 1 from public.docs d where d.id = p_id and d.owner_id = actor and d.state = 'active' for update;
  if not found then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  -- Only an account that published a key pair can have a key wrapped for it.
  if not exists (select 1 from public.account_share_keys k where k.owner_id = p_member_id) then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  if not exists (select 1 from public.doc_shares s where s.doc_id = p_id and s.member_id = p_member_id)
     and (select count(*) from public.doc_shares s where s.doc_id = p_id) >= 20 then
    raise exception using errcode = 'P0001', message = 'QUOTA_EXCEEDED';
  end if;
  insert into public.doc_shares (doc_id, member_id, enc_key, role) values (p_id, p_member_id, p_enc_key, p_role)
  on conflict (doc_id, member_id) do update set enc_key = excluded.enc_key, role = excluded.role;
  return jsonb_build_object('id', p_id, 'member_id', p_member_id, 'role', p_role);
end;
$$;

-- The owner removes a member; a member removes itself. Removing what is not there
-- succeeds for the owner, so a retry is harmless.
create function public.unshare_doc(p_id uuid, p_member_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); doc_owner uuid;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  select d.owner_id into doc_owner from public.docs d where d.id = p_id and d.state = 'active' for update;
  if doc_owner is null or p_member_id is null
     or (doc_owner <> actor and (p_member_id <> actor
         or not exists (select 1 from public.doc_shares s where s.doc_id = p_id and s.member_id = actor))) then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  -- A device of the removed member that has the document open finds out at its
  -- next read or write, which answers NOT_FOUND from now on.
  delete from public.doc_shares s where s.doc_id = p_id and s.member_id = p_member_id;
  return jsonb_build_object('id', p_id, 'member_id', p_member_id);
end;
$$;

create function public.list_doc_shares(p_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := auth.uid();
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if not exists (select 1 from public.docs d where d.id = p_id and d.owner_id = actor and d.state = 'active') then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('member_id', s.member_id, 'email', u.email, 'role', s.role,
      'public_key', k.public_key) order by s.created_at, s.member_id)
    from public.doc_shares s
    join auth.users u on u.id = s.member_id
    left join public.account_share_keys k on k.owner_id = s.member_id
    where s.doc_id = p_id), '[]'::jsonb);
end;
$$;

-- --- Document functions, now aware of members -----------------------------------

-- Own documents first as before; shared ones carry the key wrapped for the caller
-- and the owner's public key needed to unwrap it.
create or replace function public.list_docs()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := auth.uid();
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', r.id, 'enc_key', r.enc_key, 'enc_meta', r.enc_meta,
      'head_seq', r.head_seq, 'updated_at', r.updated_at, 'owner_id', r.owner_id, 'owner_email', r.owner_email,
      'role', r.role, 'owner_public_key', r.owner_public_key) order by r.updated_at desc, r.id desc)
    from (
      select d.id, d.enc_key, d.enc_meta, d.head_seq, d.updated_at, d.owner_id,
             null::text as owner_email, 'owner'::text as role, null::text as owner_public_key
      from public.docs d where d.owner_id = actor and d.state = 'active'
      union all
      (select d.id, s.enc_key, d.enc_meta, d.head_seq, d.updated_at, d.owner_id,
              u.email::text, s.role, k.public_key
       from public.doc_shares s
       join public.docs d on d.id = s.doc_id and d.state = 'active'
       join auth.users u on u.id = d.owner_id
       left join public.account_share_keys k on k.owner_id = d.owner_id
       where s.member_id = actor
       order by d.updated_at desc, d.id desc limit 500)
    ) r), '[]'::jsonb);
end;
$$;

create or replace function public.get_doc_updates(p_id uuid, p_after_seq bigint default 0)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := auth.uid(); result jsonb; access text;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  access := public.doc_role(p_id);
  if access is null then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  select jsonb_build_object(
    'id', d.id, 'enc_meta', d.enc_meta, 'head_seq', d.head_seq, 'owner_id', d.owner_id, 'role', access,
    'enc_key', case when access = 'owner' then d.enc_key
                    else (select s.enc_key from public.doc_shares s where s.doc_id = d.id and s.member_id = actor) end,
    'owner_public_key', case when access = 'owner' then null
                             else (select k.public_key from public.account_share_keys k where k.owner_id = d.owner_id) end,
    'updates', coalesce((
      select jsonb_agg(jsonb_build_object('seq', u.seq, 'kind', u.kind, 'enc_update', u.enc_update) order by u.seq)
      from public.doc_updates u where u.doc_id = d.id and u.seq > coalesce(p_after_seq, 0)), '[]'::jsonb))
    into result
  from public.docs d where d.id = p_id and d.state = 'active';
  if result is null or result->>'enc_key' is null then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  return result;
end;
$$;

create or replace function public.append_doc_update(p_id uuid, p_enc_update text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); doc public.docs%rowtype; next_seq bigint; access text;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if p_enc_update is not null and char_length(p_enc_update) > 349528 then
    raise exception using errcode = '22023', message = 'UPDATE_TOO_LARGE';
  end if;
  if not public.is_envelope(p_enc_update, 349528) then
    raise exception using errcode = '22023', message = 'INVALID_ENVELOPE';
  end if;
  select * into doc from public.docs d where d.id = p_id and d.state = 'active' for update;
  -- Read after the lock, so a member removed meanwhile cannot slip a change in.
  if found then access := public.doc_role(p_id); end if;
  if access = 'view' then raise exception using errcode = '42501', message = 'READ_ONLY'; end if;
  if access is null then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  if doc.stored_chars + char_length(p_enc_update) > 11184812 then
    raise exception using errcode = 'P0001', message = 'COMPACTION_REQUIRED';
  end if;
  next_seq := doc.head_seq + 1;
  insert into public.doc_updates (doc_id, seq, kind, enc_update) values (p_id, next_seq, 'update', p_enc_update);
  update public.docs d set head_seq = next_seq, stored_chars = doc.stored_chars + char_length(p_enc_update), updated_at = now()
  where d.id = p_id;
  update public.doc_versions v set head_seq = next_seq where v.doc_id = p_id;
  return jsonb_build_object('id', p_id, 'seq', next_seq);
end;
$$;

create or replace function public.compact_doc(p_id uuid, p_upto_seq bigint, p_enc_snapshot text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); doc public.docs%rowtype; remaining bigint; access text;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if p_enc_snapshot is not null and char_length(p_enc_snapshot) > 2796204 then
    raise exception using errcode = '22023', message = 'UPDATE_TOO_LARGE';
  end if;
  if not public.is_envelope(p_enc_snapshot, 2796204) then
    raise exception using errcode = '22023', message = 'INVALID_ENVELOPE';
  end if;
  select * into doc from public.docs d where d.id = p_id and d.state = 'active' for update;
  if found then access := public.doc_role(p_id); end if;
  if access = 'view' then raise exception using errcode = '42501', message = 'READ_ONLY'; end if;
  if access is null then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  if p_upto_seq is null or p_upto_seq < 1 or p_upto_seq > doc.head_seq
     or exists (select 1 from public.doc_updates u where u.doc_id = p_id and u.kind = 'snapshot' and u.seq > p_upto_seq) then
    raise exception using errcode = '22023', message = 'INVALID_SEQUENCE';
  end if;
  delete from public.doc_updates u where u.doc_id = p_id and u.seq <= p_upto_seq;
  insert into public.doc_updates (doc_id, seq, kind, enc_update) values (p_id, p_upto_seq, 'snapshot', p_enc_snapshot);
  select coalesce(sum(char_length(u.enc_update)), 0) into remaining from public.doc_updates u where u.doc_id = p_id;
  update public.docs d set stored_chars = remaining where d.id = p_id;
  return jsonb_build_object('id', p_id, 'head_seq', doc.head_seq, 'stored_chars', remaining);
end;
$$;

-- Deleting a document also ends every share of it.
create or replace function public.delete_doc(p_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); current_state text;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  select d.state into current_state from public.docs d where d.id = p_id and d.owner_id = actor for update;
  if current_state is null then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  if current_state <> 'deleted' then
    delete from public.doc_updates u where u.doc_id = p_id;
    delete from public.doc_shares s where s.doc_id = p_id;
    update public.docs d set state = 'deleted', enc_key = null, enc_meta = null, stored_chars = 0,
      deleted_at = now(), updated_at = now() where d.id = p_id;
    update public.doc_versions v set head_seq = v.head_seq + 1 where v.doc_id = p_id;
  end if;
  return jsonb_build_object('id', p_id, 'state', 'deleted');
end;
$$;

revoke all on function public.get_share_key() from public, anon;
revoke all on function public.init_share_key(text, text, uuid) from public, anon;
revoke all on function public.find_share_key(text) from public, anon;
revoke all on function public.doc_role(uuid) from public, anon, authenticated;
revoke all on function public.can_send_doc_channel(text) from public, anon;
revoke all on function public.is_doc_member(uuid) from public, anon;
revoke all on function public.share_doc(uuid, uuid, text, text) from public, anon;
revoke all on function public.unshare_doc(uuid, uuid) from public, anon;
revoke all on function public.list_doc_shares(uuid) from public, anon;
grant execute on function public.get_share_key() to authenticated;
grant execute on function public.init_share_key(text, text, uuid) to authenticated;
grant execute on function public.find_share_key(text) to authenticated;
grant execute on function public.can_send_doc_channel(text) to authenticated;
grant execute on function public.is_doc_member(uuid) to authenticated;
grant execute on function public.share_doc(uuid, uuid, text, text) to authenticated;
grant execute on function public.unshare_doc(uuid, uuid) to authenticated;
grant execute on function public.list_doc_shares(uuid) to authenticated;
