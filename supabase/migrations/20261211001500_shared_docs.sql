-- Documents that several devices edit at once. Each device merges changes itself
-- (a CRDT); the server only stores and relays encrypted change records in order.
-- It cannot read, merge or validate them, so it bounds their size and count.
create table public.docs (
  id uuid primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  -- The document's own key, wrapped by the account key. A separate key per
  -- document lets a document be shared later without exposing the whole inbox.
  enc_key text,
  enc_meta text,
  state text not null default 'active' check (state in ('active', 'deleted')),
  head_seq bigint not null default 0 check (head_seq >= 0),
  stored_chars bigint not null default 0 check (stored_chars >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  check ((state = 'deleted' and enc_key is null and enc_meta is null)
      or (state = 'active' and public.is_envelope(enc_key, 128) and public.is_envelope(enc_meta, 8192)))
);
create index docs_owner_updated on public.docs (owner_id, updated_at desc, id desc) where state = 'active';

create table public.doc_updates (
  doc_id uuid not null references public.docs(id) on delete cascade,
  seq bigint not null check (seq > 0),
  -- A snapshot is the merged state of every change up to and including its seq.
  kind text not null check (kind in ('update', 'snapshot')),
  enc_update text not null check (public.is_envelope(enc_update, 2796204)),
  created_at timestamptz not null default now(),
  primary key (doc_id, seq)
);

-- The only document data that reaches Realtime: which document advanced, and how far.
create table public.doc_versions (
  doc_id uuid primary key references public.docs(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  head_seq bigint not null default 0
);

alter table public.docs enable row level security;
alter table public.doc_updates enable row level security;
alter table public.doc_versions enable row level security;
revoke all on public.docs, public.doc_updates, public.doc_versions from public, anon, authenticated;
grant select on public.doc_versions to authenticated;
create policy doc_versions_select_own on public.doc_versions for select to authenticated
  using (owner_id = (select auth.uid()));

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.doc_versions;
  end if;
end;
$$;

-- The device chooses the id so it can bind the wrapped key to it before sending.
create function public.create_doc(p_id uuid, p_enc_key text, p_enc_meta text, p_expected_owner uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); stored public.docs%rowtype;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if p_expected_owner is distinct from actor then
    raise exception using errcode = '28000', message = 'ACCOUNT_CHANGED';
  end if;
  if p_id is null or not public.is_envelope(p_enc_key, 128) or not public.is_envelope(p_enc_meta, 8192) then
    raise exception using errcode = '22023', message = 'INVALID_ENVELOPE';
  end if;
  perform 1 from public.inbox_versions v where v.owner_id = actor for update;
  select * into stored from public.docs d where d.id = p_id;
  if found then
    -- A retry returns the stored document; anything else with this id is a conflict.
    if stored.owner_id <> actor or stored.state <> 'active' or stored.enc_key <> p_enc_key then
      raise exception using errcode = '23505', message = 'REQUEST_CONFLICT';
    end if;
    return jsonb_build_object('id', stored.id, 'head_seq', stored.head_seq);
  end if;
  if (select count(*) from public.docs d where d.owner_id = actor and d.state = 'active') >= 500 then
    raise exception using errcode = 'P0001', message = 'QUOTA_EXCEEDED';
  end if;
  insert into public.docs (id, owner_id, enc_key, enc_meta) values (p_id, actor, p_enc_key, p_enc_meta);
  insert into public.doc_versions (doc_id, owner_id) values (p_id, actor);
  return jsonb_build_object('id', p_id, 'head_seq', 0);
end;
$$;

create function public.list_docs()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := auth.uid();
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', d.id, 'enc_key', d.enc_key, 'enc_meta', d.enc_meta,
      'head_seq', d.head_seq, 'updated_at', d.updated_at) order by d.updated_at desc, d.id desc)
    from public.docs d where d.owner_id = actor and d.state = 'active'), '[]'::jsonb);
end;
$$;

create function public.rename_doc(p_id uuid, p_enc_meta text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid();
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if not public.is_envelope(p_enc_meta, 8192) then
    raise exception using errcode = '22023', message = 'INVALID_ENVELOPE';
  end if;
  update public.docs d set enc_meta = p_enc_meta, updated_at = now()
  where d.id = p_id and d.owner_id = actor and d.state = 'active';
  if not found then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  return jsonb_build_object('id', p_id);
end;
$$;

-- Appends one change. The row lock on the document gives changes a single order.
create function public.append_doc_update(p_id uuid, p_enc_update text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); doc public.docs%rowtype; next_seq bigint;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  -- 349528 characters hold a 256 KiB change plus the envelope.
  if p_enc_update is not null and char_length(p_enc_update) > 349528 then
    raise exception using errcode = '22023', message = 'UPDATE_TOO_LARGE';
  end if;
  if not public.is_envelope(p_enc_update, 349528) then
    raise exception using errcode = '22023', message = 'INVALID_ENVELOPE';
  end if;
  select * into doc from public.docs d where d.id = p_id and d.owner_id = actor and d.state = 'active' for update;
  if not found then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  -- Past this size a device must merge the history into a snapshot first.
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

create function public.get_doc_updates(p_id uuid, p_after_seq bigint default 0)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := auth.uid(); result jsonb;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  select jsonb_build_object(
    'id', d.id, 'enc_key', d.enc_key, 'enc_meta', d.enc_meta, 'head_seq', d.head_seq,
    'updates', coalesce((
      select jsonb_agg(jsonb_build_object('seq', u.seq, 'kind', u.kind, 'enc_update', u.enc_update) order by u.seq)
      from public.doc_updates u where u.doc_id = d.id and u.seq > coalesce(p_after_seq, 0)), '[]'::jsonb))
    into result
  from public.docs d where d.id = p_id and d.owner_id = actor and d.state = 'active';
  if result is null then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  return result;
end;
$$;

-- Replaces every change up to p_upto_seq with one snapshot stored at that seq.
-- Changes appended meanwhile have a higher seq and are kept. The server cannot
-- check the snapshot, so a device may only compact what it has itself applied.
create function public.compact_doc(p_id uuid, p_upto_seq bigint, p_enc_snapshot text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); doc public.docs%rowtype; remaining bigint;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  -- 2796204 characters hold a 2 MiB snapshot plus the envelope.
  if p_enc_snapshot is not null and char_length(p_enc_snapshot) > 2796204 then
    raise exception using errcode = '22023', message = 'UPDATE_TOO_LARGE';
  end if;
  if not public.is_envelope(p_enc_snapshot, 2796204) then
    raise exception using errcode = '22023', message = 'INVALID_ENVELOPE';
  end if;
  select * into doc from public.docs d where d.id = p_id and d.owner_id = actor and d.state = 'active' for update;
  if not found then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  if p_upto_seq is null or p_upto_seq < 1 or p_upto_seq > doc.head_seq then
    raise exception using errcode = '22023', message = 'INVALID_SEQUENCE';
  end if;
  delete from public.doc_updates u where u.doc_id = p_id and u.seq <= p_upto_seq;
  insert into public.doc_updates (doc_id, seq, kind, enc_update) values (p_id, p_upto_seq, 'snapshot', p_enc_snapshot);
  select coalesce(sum(char_length(u.enc_update)), 0) into remaining from public.doc_updates u where u.doc_id = p_id;
  update public.docs d set stored_chars = remaining where d.id = p_id;
  return jsonb_build_object('id', p_id, 'head_seq', doc.head_seq, 'stored_chars', remaining);
end;
$$;

create function public.delete_doc(p_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); current_state text;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  select d.state into current_state from public.docs d where d.id = p_id and d.owner_id = actor for update;
  if current_state is null then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  if current_state <> 'deleted' then
    -- The key and every change are erased at once; only an empty marker remains.
    delete from public.doc_updates u where u.doc_id = p_id;
    update public.docs d set state = 'deleted', enc_key = null, enc_meta = null, stored_chars = 0,
      deleted_at = now(), updated_at = now() where d.id = p_id;
    update public.doc_versions v set head_seq = v.head_seq + 1 where v.doc_id = p_id;
  end if;
  return jsonb_build_object('id', p_id, 'state', 'deleted');
end;
$$;

revoke all on function public.create_doc(uuid, text, text, uuid) from public, anon;
revoke all on function public.list_docs() from public, anon;
revoke all on function public.rename_doc(uuid, text) from public, anon;
revoke all on function public.append_doc_update(uuid, text) from public, anon;
revoke all on function public.get_doc_updates(uuid, bigint) from public, anon;
revoke all on function public.compact_doc(uuid, bigint, text) from public, anon;
revoke all on function public.delete_doc(uuid) from public, anon;
grant execute on function public.create_doc(uuid, text, text, uuid) to authenticated;
grant execute on function public.list_docs() to authenticated;
grant execute on function public.rename_doc(uuid, text) to authenticated;
grant execute on function public.append_doc_update(uuid, text) to authenticated;
grant execute on function public.get_doc_updates(uuid, bigint) to authenticated;
grant execute on function public.compact_doc(uuid, bigint, text) to authenticated;
grant execute on function public.delete_doc(uuid) to authenticated;
