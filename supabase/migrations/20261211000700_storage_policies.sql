insert into storage.buckets (id, name, public, file_size_limit)
values ('inbox-files', 'inbox-files', false, 20971520)
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit;

-- Pending rows are deliberately invisible to direct SELECT, so this narrow helper
-- checks the caller's ownership for the Storage insert policy.
create function public.can_upload_file(p_object_key text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.items i where i.owner_id = auth.uid()
    and i.object_key = p_object_key and i.kind = 'file' and i.state = 'pending');
$$;
revoke all on function public.can_upload_file(text) from public, anon;
grant execute on function public.can_upload_file(text) to authenticated;

create policy inbox_files_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'inbox-files' and public.can_upload_file(name));
create policy inbox_files_read on storage.objects for select to authenticated
  using (bucket_id = 'inbox-files' and exists (
    select 1 from public.items i where i.owner_id = auth.uid() and i.kind = 'file'
      and i.state = 'ready' and i.object_key = name
  ));
