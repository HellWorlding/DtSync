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
    set state = 'deleted', body = null, title = null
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

revoke all on function public.delete_item(uuid) from public, anon;
grant execute on function public.delete_item(uuid) to authenticated;
