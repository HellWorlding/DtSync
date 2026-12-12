-- PR-05: 파일 항목 열과 텍스트·파일 열의 배타 제약. 조회·삭제 RPC가 파일을 다룬다.
alter table public.items
  add column original_name text,
  add column object_key text,
  add column expected_bytes bigint,
  add column stored_bytes bigint,
  add column media_type text;

alter table public.items
  add constraint items_object_key_unique unique (object_key),
  add constraint items_file_sizes check (
    (expected_bytes is null or expected_bytes between 0 and 20971520)
    and (stored_bytes is null or stored_bytes between 0 and 20971520)
  ),
  add constraint items_original_name_length check (
    original_name is null or char_length(original_name) between 1 and 255
  ),
  add constraint items_media_type_length check (
    media_type is null or char_length(media_type) <= 255
  ),
  -- 텍스트 행은 파일 열을 쓰지 않는다.
  add constraint items_text_has_no_file_columns check (
    kind <> 'text' or (original_name is null and object_key is null and expected_bytes is null
                       and stored_bytes is null and media_type is null)
  ),
  -- 파일 행은 본문이 없고, 삭제 뒤에도 정리용 객체 키와 예상 크기를 유지한다.
  add constraint items_file_columns check (
    kind <> 'file' or (
      body is null and object_key is not null and expected_bytes is not null
      and (state = 'deleted' or original_name is not null)
      and (state <> 'ready' or stored_bytes = expected_bytes)
    )
  );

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
    select i.id, i.kind,
           case when i.kind = 'file' then i.original_name else i.title end as title,
           left(i.body, 200) as preview,
           i.source_label, i.ready_at, i.stored_bytes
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
  select case when i.kind = 'file' then jsonb_build_object(
      'id', i.id, 'kind', i.kind, 'title', i.original_name, 'body', null,
      'source_label', i.source_label, 'ready_at', i.ready_at,
      'original_name', i.original_name, 'object_key', i.object_key,
      'media_type', i.media_type, 'stored_bytes', i.stored_bytes)
    else jsonb_build_object(
      'id', i.id, 'kind', i.kind, 'title', i.title, 'body', i.body,
      'source_label', i.source_label, 'ready_at', i.ready_at)
    end into v_item
  from public.items i
  where i.id = p_id and i.owner_id = v_owner and i.state = 'ready';
  if v_item is null then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  return v_item;
end;
$$;

-- 삭제는 본문·제목·원래 이름을 비우고, 정리 작업(PR-08)이 쓸 object_key는 남긴다.
create or replace function public.delete_item(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid := auth.uid();
  v_state text;
begin
  if v_owner is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;

  select i.state into v_state
  from public.items i
  where i.id = p_id and i.owner_id = v_owner
  for update;

  if v_state is null then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;

  if v_state <> 'deleted' then
    update public.items
    set state = 'deleted', body = null, title = null, original_name = null
    where id = p_id and owner_id = v_owner;

    if v_state = 'ready' then
      insert into public.inbox_versions (owner_id, revision)
      values (v_owner, 1)
      on conflict (owner_id) do update
        set revision = public.inbox_versions.revision + 1;
    end if;
  end if;
  return jsonb_build_object('id', p_id, 'state', 'deleted');
end;
$$;
