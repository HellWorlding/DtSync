alter table public.items
  add column original_name text,
  add column object_key text unique,
  add column expected_bytes bigint,
  add column stored_bytes bigint,
  add column media_type text;

alter table public.items add constraint items_kind_fields_check check (
  (kind = 'text' and original_name is null and object_key is null and expected_bytes is null and stored_bytes is null and media_type is null)
  or (kind = 'file' and body is null and title is null and object_key is not null
      and expected_bytes is not null and expected_bytes between 0 and 20971520
      and (state = 'deleted' or original_name is not null)
      and (state <> 'ready' or (stored_bytes is not null and stored_bytes = expected_bytes)))
);

-- Deleted file names are erased immediately; the object key remains for cleanup.
create or replace function public.delete_item(p_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_owner uuid := auth.uid(); v_state text;
begin
  if v_owner is null then raise exception using errcode = '28000', message = 'UNAUTHENTICATED'; end if;
  select i.state into v_state from public.items i where i.id = p_id and i.owner_id = v_owner for update;
  if v_state is null then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  if v_state <> 'deleted' then
    update public.items set state = 'deleted', body = null, title = null, original_name = null where id = p_id and owner_id = v_owner;
    if v_state = 'ready' then
      insert into public.inbox_versions (owner_id, revision) values (v_owner, 1)
      on conflict (owner_id) do update set revision = public.inbox_versions.revision + 1;
    end if;
  end if;
  return jsonb_build_object('id', p_id, 'state', 'deleted');
end;
$$;

-- All results and the revision are read by the same SQL statement.
create or replace function public.list_items(
  p_q text default null,
  p_cursor jsonb default null,
  p_limit integer default 30
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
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
    select i.id, i.kind, coalesce(i.title, i.original_name) as title, left(i.body, 200) as preview, i.stored_bytes,
           i.source_label, i.ready_at
    from public.items i
    where i.owner_id = v_owner
      and i.state = 'ready'
      and (v_cursor_time is null or (i.ready_at, i.id) < (v_cursor_time, v_cursor_id))
      and (p_q is null or p_q = ''
           or strpos(lower(coalesce(i.title, '')), lower(p_q)) > 0
           or strpos(lower(coalesce(i.original_name, '')), lower(p_q)) > 0
           or strpos(lower(coalesce(i.body, '')), lower(p_q)) > 0)
    order by i.ready_at desc, i.id desc
    limit v_limit + 1
  ),
  page as materialized (
    select * from matched order by ready_at desc, id desc limit v_limit
  )
  select jsonb_build_object(
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', id, 'kind', kind, 'title', title, 'preview', preview,
        'source_label', source_label, 'ready_at', ready_at, 'stored_bytes', stored_bytes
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
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_owner uuid := auth.uid();
  v_item jsonb;
begin
  if v_owner is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  select jsonb_build_object(
    'id', i.id, 'kind', i.kind, 'title', i.title, 'body', i.body,
    'source_label', i.source_label, 'ready_at', i.ready_at,
    'original_name', i.original_name, 'object_key', i.object_key,
    'stored_bytes', i.stored_bytes, 'media_type', i.media_type
  ) into v_item
  from public.items i
  where i.id = p_id and i.owner_id = v_owner and i.state = 'ready';
  if v_item is null then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  return v_item;
end;
$$;

revoke all on function public.list_items(text, jsonb, integer) from public, anon;
revoke all on function public.get_item(uuid) from public, anon;
grant execute on function public.list_items(text, jsonb, integer) to authenticated;
grant execute on function public.get_item(uuid) to authenticated;
