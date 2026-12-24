-- Changing the passphrase replaces the wrapped copy of the account key, not the
-- key: the device unwraps it with the current passphrase and wraps the same key
-- again under the new one. The swap happens only if the stored record is still
-- the one that device read, so two devices cannot overwrite each other's change.
alter table public.account_keys add column updated_at timestamptz;

create function public.replace_account_key(p_old_wrapped_key text, p_salt text, p_iterations integer, p_wrapped_key text, p_expected_owner uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); current_wrapped text; result jsonb;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if p_expected_owner is distinct from actor then
    raise exception using errcode = '28000', message = 'ACCOUNT_CHANGED';
  end if;
  if p_salt is null or p_salt !~ '^[A-Za-z0-9+/]{22,44}={0,2}$'
     or p_iterations is null or p_iterations < 100000 or p_iterations > 10000000
     or not public.is_envelope(p_wrapped_key, 128) or not public.is_envelope(p_old_wrapped_key, 128) then
    raise exception using errcode = '22023', message = 'INVALID_ACCOUNT_KEY';
  end if;
  select k.wrapped_key into current_wrapped from public.account_keys k where k.owner_id = actor for update;
  if not found then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  if current_wrapped <> p_old_wrapped_key then
    raise exception using errcode = 'P0001', message = 'KEY_CHANGED_ELSEWHERE';
  end if;
  update public.account_keys k
  set salt = p_salt, iterations = p_iterations, wrapped_key = p_wrapped_key, updated_at = now()
  where k.owner_id = actor;
  select jsonb_build_object('salt', k.salt, 'iterations', k.iterations, 'wrapped_key', k.wrapped_key)
    into result from public.account_keys k where k.owner_id = actor;
  return result;
end;
$$;

revoke all on function public.replace_account_key(text, text, integer, text, uuid) from public, anon;
grant execute on function public.replace_account_key(text, text, integer, text, uuid) to authenticated;
