-- Devices editing one document relay encrypted changes to each other over a
-- Realtime Broadcast channel named 'doc:<id>'. Nothing sent there is stored; the
-- durable path stays append_doc_update. The channel is private: only the owner of
-- the document may listen or send, so others cannot even observe editing activity.
create function public.can_use_doc_channel(p_topic text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.docs d
    where d.owner_id = auth.uid() and d.state = 'active' and p_topic = 'doc:' || d.id::text
  );
$$;
revoke all on function public.can_use_doc_channel(text) from public, anon;
grant execute on function public.can_use_doc_channel(text) to authenticated;

do $$
begin
  -- Absent in databases that carry only the application schema (disposable test copies).
  if to_regclass('realtime.messages') is null or to_regprocedure('realtime.topic()') is null then
    raise notice 'Realtime authorization tables are absent; live document channels stay closed.';
    return;
  end if;
  create policy dtsync_doc_live_read on realtime.messages for select to authenticated
    using (public.can_use_doc_channel((select realtime.topic())));
  create policy dtsync_doc_live_write on realtime.messages for insert to authenticated
    with check (public.can_use_doc_channel((select realtime.topic())));
end;
$$;
