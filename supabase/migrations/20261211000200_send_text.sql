create function public.send_text(p_request_id uuid, p_source_label text, p_body text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  normalized_label text := nullif(btrim($2), '');
  content_hash bytea;
  first_line text;
  stored public.items%rowtype;
  current_revision bigint;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  if $1 is null then
    raise exception using errcode = '22023', message = 'REQUEST_ID_REQUIRED';
  end if;
  if $3 is null or $3 !~ '[^[:space:]]' then
    raise exception using errcode = '22023', message = 'EMPTY_BODY';
  end if;
  if octet_length($3) > 131072 then
    raise exception using errcode = '22023', message = 'BODY_TOO_LARGE';
  end if;
  if normalized_label is not null and char_length(normalized_label) > 80 then
    raise exception using errcode = '22023', message = 'SOURCE_LABEL_TOO_LONG';
  end if;

  content_hash := sha256(convert_to(jsonb_build_array('text', normalized_label, $3)::text, 'UTF8'));
  select left(line, 80) into first_line
  from unnest(string_to_array($3, E'\n')) with ordinality as lines(line, line_number)
  where line ~ '[^[:space:]]'
  order by line_number
  limit 1;

  insert into public.items (owner_id, request_id, request_hash, kind, state, source_label, body, title, ready_at)
  values (actor, $1, content_hash, 'text', 'ready', normalized_label, $3, first_line, now())
  on conflict (owner_id, request_id) do nothing
  returning * into stored;

  if found then
    insert into public.inbox_versions (owner_id, revision) values (actor, 1)
    on conflict (owner_id) do update set revision = public.inbox_versions.revision + 1
    returning revision into current_revision;

    update public.items set created_revision = current_revision where id = stored.id;
    return jsonb_build_object('id', stored.id, 'state', stored.state, 'revision', current_revision);
  end if;

  select * into stored from public.items
  where owner_id = actor and items.request_id = $1;

  if stored.request_hash is distinct from content_hash then
    raise exception using errcode = '23505', message = 'REQUEST_CONFLICT';
  end if;
  return jsonb_build_object('id', stored.id, 'state', stored.state, 'revision', stored.created_revision);
end;
$$;

revoke all on function public.send_text(uuid, text, text) from public, anon;
grant execute on function public.send_text(uuid, text, text) to authenticated;
