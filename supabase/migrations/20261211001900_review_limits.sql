-- Limits found missing in the security review. The server cannot inspect encrypted
-- content, so every path that stores bytes or rows needs its own bound.

-- 1. Compaction could add one large snapshot per sequence number, each below the
--    last, and grow a document without limit. A snapshot may now only be written at
--    or beyond the newest one, so a document holds a single snapshot.
create or replace function public.compact_doc(p_id uuid, p_upto_seq bigint, p_enc_snapshot text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); doc public.docs%rowtype; remaining bigint;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if p_enc_snapshot is not null and char_length(p_enc_snapshot) > 2796204 then
    raise exception using errcode = '22023', message = 'UPDATE_TOO_LARGE';
  end if;
  if not public.is_envelope(p_enc_snapshot, 2796204) then
    raise exception using errcode = '22023', message = 'INVALID_ENVELOPE';
  end if;
  select * into doc from public.docs d where d.id = p_id and d.owner_id = actor and d.state = 'active' for update;
  if not found then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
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

-- 2. Deleting an item removed it from the quota at once while its object and its
--    marker row stayed. Files awaiting cleanup and marker rows are now counted, so a
--    send-and-delete loop cannot outrun the cleanup worker.
create or replace function public.enforce_item_quota()
returns trigger language plpgsql set search_path = '' as $$
declare
  all_rows bigint;
  live_items bigint;
  pending_files bigint;
  uncleaned_files bigint;
  file_bytes bigint;
begin
  perform 1 from public.inbox_versions v where v.owner_id = new.owner_id for update;
  if exists (select 1 from public.items i where i.owner_id = new.owner_id and i.request_id = new.request_id) then
    return new;
  end if;
  select count(*),
         count(*) filter (where i.state <> 'deleted'),
         count(*) filter (where i.kind = 'file' and i.state = 'pending'),
         count(*) filter (where i.kind = 'file' and i.state = 'deleted' and i.cleanup_completed_at is null),
         coalesce(sum(i.expected_bytes) filter (where i.kind = 'file' and i.state <> 'deleted'), 0)
    into all_rows, live_items, pending_files, uncleaned_files, file_bytes
  from public.items i where i.owner_id = new.owner_id;
  if live_items >= 5000 or all_rows >= 20000
     or (new.kind = 'file' and (pending_files >= 20 or uncleaned_files >= 200
                                or file_bytes + new.expected_bytes > 2147483648)) then
    raise exception using errcode = 'P0001', message = 'QUOTA_EXCEEDED';
  end if;
  return new;
end;
$$;

-- 3. Markers of deleted documents were never removed and were not counted. Old ones
--    are dropped when the account next creates a document, and the total is capped.
create function public.enforce_doc_quota()
returns trigger language plpgsql set search_path = '' as $$
begin
  delete from public.docs d
  where d.owner_id = new.owner_id and d.state = 'deleted' and d.deleted_at < now() - interval '7 days';
  if (select count(*) from public.docs d where d.owner_id = new.owner_id) >= 2000 then
    raise exception using errcode = 'P0001', message = 'QUOTA_EXCEEDED';
  end if;
  return new;
end;
$$;
revoke all on function public.enforce_doc_quota() from public, anon, authenticated;
create trigger enforce_doc_quota before insert on public.docs
  for each row execute function public.enforce_doc_quota();
