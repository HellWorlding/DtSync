-- Reject a write if the browser's displayed account changed before authentication.
-- Existing unchecked RPCs are not callable by browser roles after this migration.
alter function public.send_text(uuid, text, text) rename to send_text_unchecked;
revoke all on function public.send_text_unchecked(uuid, text, text) from public, anon, authenticated;

create function public.send_text(p_request_id uuid, p_source_label text, p_body text, p_expected_owner uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or p_expected_owner is distinct from auth.uid() then
    raise exception using errcode = '28000', message = 'ACCOUNT_CHANGED';
  end if;
  return public.send_text_unchecked(p_request_id, p_source_label, p_body);
end;
$$;
revoke all on function public.send_text(uuid, text, text, uuid) from public, anon;
grant execute on function public.send_text(uuid, text, text, uuid) to authenticated;

alter function public.begin_file(uuid, text, text, bigint, text) rename to begin_file_unchecked;
revoke all on function public.begin_file_unchecked(uuid, text, text, bigint, text) from public, anon, authenticated;

create function public.begin_file(p_request_id uuid, p_source_label text, p_original_name text,
  p_expected_bytes bigint, p_media_type text, p_expected_owner uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or p_expected_owner is distinct from auth.uid() then
    raise exception using errcode = '28000', message = 'ACCOUNT_CHANGED';
  end if;
  return public.begin_file_unchecked(p_request_id, p_source_label, p_original_name, p_expected_bytes, p_media_type);
end;
$$;
revoke all on function public.begin_file(uuid, text, text, bigint, text, uuid) from public, anon;
grant execute on function public.begin_file(uuid, text, text, bigint, text, uuid) to authenticated;
