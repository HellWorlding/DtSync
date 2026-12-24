-- The wrapped account key is written once and readable only by its owner through RPC.
-- Values are synthetic base64 strings, not key material.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(1);
insert into auth.users (id, email) values
  ('90000000-0000-4000-8000-000000000001', 'key-a@example.test'),
  ('90000000-0000-4000-8000-000000000002', 'key-b@example.test');
select set_config('request.jwt.claim.sub', '90000000-0000-4000-8000-000000000001', true);
set local role authenticated;
do $$
declare
  salt text := repeat('A', 22) || '==';
  wrapped text := repeat('A', 84);
  first jsonb;
  second jsonb;
  other jsonb;
begin
  if public.get_account_key() is not null then raise exception 'key exists before setup'; end if;

  begin
    perform public.init_account_key(salt, 600000, wrapped, '90000000-0000-4000-8000-000000000002');
    raise exception 'account change accepted';
  exception when invalid_authorization_specification then
    if sqlerrm <> 'ACCOUNT_CHANGED' then raise; end if;
  end;
  begin
    perform public.init_account_key(salt, 99999, wrapped, auth.uid());
    raise exception 'weak iteration count accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ACCOUNT_KEY' then raise; end if; end;
  begin
    perform public.init_account_key(salt, 10000001, wrapped, auth.uid());
    raise exception 'excessive iteration count accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ACCOUNT_KEY' then raise; end if; end;
  begin
    perform public.init_account_key(salt, null, wrapped, auth.uid());
    raise exception 'missing iteration count accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ACCOUNT_KEY' then raise; end if; end;
  begin
    perform public.init_account_key('short', 600000, wrapped, auth.uid());
    raise exception 'short salt accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ACCOUNT_KEY' then raise; end if; end;
  begin
    perform public.init_account_key(repeat('!', 24), 600000, wrapped, auth.uid());
    raise exception 'non-base64 salt accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ACCOUNT_KEY' then raise; end if; end;
  begin
    perform public.init_account_key(null, 600000, wrapped, auth.uid());
    raise exception 'missing salt accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ACCOUNT_KEY' then raise; end if; end;
  begin
    perform public.init_account_key(salt, 600000, repeat('A', 36), auth.uid());
    raise exception 'short wrapped key accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ACCOUNT_KEY' then raise; end if; end;
  begin
    perform public.init_account_key(salt, 600000, repeat('A', 132), auth.uid());
    raise exception 'oversized wrapped key accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ACCOUNT_KEY' then raise; end if; end;
  begin
    perform public.init_account_key(salt, 600000, repeat('!', 84), auth.uid());
    raise exception 'non-base64 wrapped key accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ACCOUNT_KEY' then raise; end if; end;
  begin
    perform public.init_account_key(salt, 600000, null, auth.uid());
    raise exception 'missing wrapped key accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_ACCOUNT_KEY' then raise; end if; end;
  if public.get_account_key() is not null then raise exception 'rejected input was stored'; end if;

  first := public.init_account_key(salt, 600000, wrapped, auth.uid());
  if first is distinct from jsonb_build_object('salt', salt, 'iterations', 600000, 'wrapped_key', wrapped) then
    raise exception 'stored key differs from the request: %', first;
  end if;
  -- A second device that raced must receive the first row, never replace it.
  second := public.init_account_key(repeat('B', 22) || '==', 700000, repeat('B', 84), auth.uid());
  if second is distinct from first then raise exception 'account key was overwritten: %', second; end if;
  if public.get_account_key() is distinct from first then raise exception 'read differs from the stored key'; end if;

  begin
    perform 1 from public.account_keys;
    raise exception 'direct read was allowed';
  exception when insufficient_privilege then null; end;
  begin
    insert into public.account_keys (owner_id, salt, iterations, wrapped_key)
    values ('90000000-0000-4000-8000-000000000002', salt, 600000, wrapped);
    raise exception 'direct write was allowed';
  exception when insufficient_privilege then null; end;
  begin
    update public.account_keys set wrapped_key = repeat('C', 84);
    raise exception 'direct update was allowed';
  exception when insufficient_privilege then null; end;
  begin
    delete from public.account_keys;
    raise exception 'direct delete was allowed';
  exception when insufficient_privilege then null; end;

  perform set_config('request.jwt.claim.sub', '90000000-0000-4000-8000-000000000002', true);
  if public.get_account_key() is not null then raise exception 'another account read the key'; end if;
  other := public.init_account_key(repeat('C', 22) || '==', 650000, repeat('C', 84), auth.uid());
  if other->>'wrapped_key' <> repeat('C', 84) or (other->>'iterations')::integer <> 650000 then
    raise exception 'second account did not get its own key: %', other;
  end if;
  perform set_config('request.jwt.claim.sub', '90000000-0000-4000-8000-000000000001', true);
  if public.get_account_key() is distinct from first then raise exception 'another account changed the key'; end if;
end $$;
reset role;
do $$
begin
  if (select count(*) from public.account_keys
      where owner_id in ('90000000-0000-4000-8000-000000000001', '90000000-0000-4000-8000-000000000002')) <> 2 then
    raise exception 'expected exactly one key row per account';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.account_keys'::regclass) then
    raise exception 'row level security is off for account keys';
  end if;
end $$;
set local role anon;
do $$
begin
  begin
    perform public.get_account_key();
    raise exception 'anonymous read was allowed';
  exception when insufficient_privilege then null; end;
  begin
    perform public.init_account_key(repeat('A', 22) || '==', 600000, repeat('A', 84), null);
    raise exception 'anonymous setup was allowed';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
select pass('account key assertions passed');
select * from finish();
rollback;
