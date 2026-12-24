-- The server cannot inspect encrypted content, so it bounds what one account can
-- hold instead. A stolen session or a runaway client then cannot fill storage or
-- grow the inbox past what a device can read back and search.
create function public.enforce_item_quota()
returns trigger language plpgsql set search_path = '' as $$
declare
  live_items bigint;
  pending_files bigint;
  file_bytes bigint;
begin
  -- Serializes inserts of one account so two requests cannot both pass the check.
  perform 1 from public.inbox_versions v where v.owner_id = new.owner_id for update;
  -- A retry of a stored request is answered from the existing row, never refused here.
  if exists (select 1 from public.items i where i.owner_id = new.owner_id and i.request_id = new.request_id) then
    return new;
  end if;
  select count(*) filter (where i.state <> 'deleted'),
         count(*) filter (where i.kind = 'file' and i.state = 'pending'),
         coalesce(sum(i.expected_bytes) filter (where i.kind = 'file' and i.state <> 'deleted'), 0)
    into live_items, pending_files, file_bytes
  from public.items i where i.owner_id = new.owner_id;
  if live_items >= 5000
     or (new.kind = 'file' and (pending_files >= 20 or file_bytes + new.expected_bytes > 2147483648)) then
    raise exception using errcode = 'P0001', message = 'QUOTA_EXCEEDED';
  end if;
  return new;
end;
$$;
revoke all on function public.enforce_item_quota() from public, anon, authenticated;

create trigger enforce_item_quota before insert on public.items
  for each row execute function public.enforce_item_quota();
