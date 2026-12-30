-- Invite codes: only administrators issue them, each admits a fixed number of
-- accounts, and the sign-up hook refuses everything else with one answer.
-- All codes and addresses are synthetic.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(1);
insert into auth.users (id, email) values
  ('a0000000-0000-4000-8000-000000000001', 'invite-admin@example.test'),
  ('a0000000-0000-4000-8000-000000000002', 'invite-member@example.test');
insert into public.admins (user_id) values ('a0000000-0000-4000-8000-000000000001');

create function pg_temp.event(p_code text, p_email text, p_id uuid, p_provider text default 'email')
returns jsonb language sql as $$
  select jsonb_build_object('metadata', jsonb_build_object('name', 'before-user-created'),
    'user', jsonb_build_object('id', p_id, 'email', p_email, 'is_anonymous', false,
      'app_metadata', jsonb_build_object('provider', p_provider),
      'user_metadata', case when p_code is null then '{}'::jsonb else jsonb_build_object('invite_code', p_code) end));
$$;

-- A member cannot issue, list or withdraw, and cannot reach the tables or the hook.
select set_config('request.jwt.claim.sub', 'a0000000-0000-4000-8000-000000000002', true);
set local role authenticated;
do $$
begin
  if public.is_admin() then raise exception 'member reported as administrator'; end if;
  begin
    perform public.create_invite(repeat('a', 64), 1, 3600, null);
    raise exception 'member issued an invite';
  exception when insufficient_privilege then if sqlerrm <> 'FORBIDDEN' then raise; end if; end;
  begin
    perform public.list_invites();
    raise exception 'member listed invites';
  exception when insufficient_privilege then if sqlerrm <> 'FORBIDDEN' then raise; end if; end;
  begin
    perform public.revoke_invite(gen_random_uuid());
    raise exception 'member withdrew an invite';
  exception when insufficient_privilege then if sqlerrm <> 'FORBIDDEN' then raise; end if; end;
  begin
    perform 1 from public.invites;
    raise exception 'member read the invite table';
  exception when insufficient_privilege then null; end;
  begin
    perform 1 from public.admins;
    raise exception 'member read the administrator table';
  exception when insufficient_privilege then null; end;
  begin
    perform public.hook_before_user_created('{}'::jsonb);
    raise exception 'member called the sign-up hook';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

-- The administrator issues codes; malformed requests are refused.
select set_config('request.jwt.claim.sub', 'a0000000-0000-4000-8000-000000000001', true);
set local role authenticated;
do $$
declare
  single text := repeat('A', 43);
  shared text := repeat('B', 43);
  pinned text := repeat('C', 43);
  domain text := repeat('D', 43);
  first jsonb;
  again jsonb;
begin
  if not public.is_admin() then raise exception 'administrator not recognized'; end if;
  first := public.create_invite(encode(sha256(convert_to(single, 'UTF8')), 'hex'), 1, 3600, null);
  again := public.create_invite(encode(sha256(convert_to(single, 'UTF8')), 'hex'), 1, 3600, null);
  if first->>'id' <> again->>'id' then raise exception 'a repeated request made a second invite'; end if;
  begin
    perform public.create_invite(encode(sha256(convert_to(single, 'UTF8')), 'hex'), 5, 3600, null);
    raise exception 'a reused code with other terms was accepted';
  exception when invalid_parameter_value then if sqlerrm <> 'INVALID_INVITE' then raise; end if; end;
  perform public.create_invite(encode(sha256(convert_to(shared, 'UTF8')), 'hex'), 2, 3600, null);
  perform public.create_invite(encode(sha256(convert_to(pinned, 'UTF8')), 'hex'), 1, 3600, '  Pinned@Example.Test ');
  perform public.create_invite(encode(sha256(convert_to(domain, 'UTF8')), 'hex'), 5, 3600, '@corp.example.test');

  begin perform public.create_invite('zz', 1, 3600, null); raise exception 'short hash accepted';
  exception when invalid_parameter_value then null; end;
  begin perform public.create_invite(upper(encode(sha256(convert_to('x', 'UTF8')), 'hex')), 1, 3600, null); raise exception 'uppercase hash accepted';
  exception when invalid_parameter_value then null; end;
  begin perform public.create_invite(repeat('1', 64), 0, 3600, null); raise exception 'zero uses accepted';
  exception when invalid_parameter_value then null; end;
  begin perform public.create_invite(repeat('1', 64), 101, 3600, null); raise exception 'too many uses accepted';
  exception when invalid_parameter_value then null; end;
  begin perform public.create_invite(repeat('1', 64), 1, 599, null); raise exception 'too short a lifetime accepted';
  exception when invalid_parameter_value then null; end;
  begin perform public.create_invite(repeat('1', 64), 1, 7776001, null); raise exception 'too long a lifetime accepted';
  exception when invalid_parameter_value then null; end;
  begin perform public.create_invite(repeat('1', 64), 1, 3600, 'not-an-address'); raise exception 'bad address rule accepted';
  exception when invalid_parameter_value then null; end;
  begin perform public.create_invite(repeat('1', 64), 1, 3600, 'a@b@c.test'); raise exception 'double @ accepted';
  exception when invalid_parameter_value then null; end;

  if jsonb_array_length(public.list_invites()) <> 4 then raise exception 'unexpected invite count'; end if;
  if public.list_invites()::text like '%code_hash%' then raise exception 'the list exposes hashes'; end if;
end $$;
reset role;

-- The hook, with the events the auth service sends.
do $$
declare
  refused constant text := 'INVITE_INVALID';
  single text := repeat('A', 43);
  shared text := repeat('B', 43);
  pinned text := repeat('C', 43);
  domain text := repeat('D', 43);
  result jsonb;
  target uuid;
begin
  if not has_function_privilege('supabase_auth_admin', 'public.hook_before_user_created(jsonb)', 'execute') then raise exception 'the auth service cannot call the hook'; end if;
  if has_function_privilege('authenticated', 'public.hook_before_user_created(jsonb)', 'execute')
     or has_function_privilege('anon', 'public.hook_before_user_created(jsonb)', 'execute') then raise exception 'the hook is callable through the API'; end if;
  -- No code, a malformed code, an unknown code, another provider.
  if public.hook_before_user_created(pg_temp.event(null, 'n1@example.test', gen_random_uuid()))->'error'->>'message' <> refused then raise exception 'missing code admitted'; end if;
  if public.hook_before_user_created(pg_temp.event('short', 'n1@example.test', gen_random_uuid()))->'error'->>'message' <> refused then raise exception 'malformed code admitted'; end if;
  if public.hook_before_user_created(pg_temp.event(repeat('Z', 43), 'n1@example.test', gen_random_uuid()))->'error'->>'message' <> refused then raise exception 'unknown code admitted'; end if;
  if public.hook_before_user_created(pg_temp.event(single, 'n1@example.test', gen_random_uuid(), 'github'))->'error'->>'message' <> refused then raise exception 'another provider admitted'; end if;
  if public.hook_before_user_created('{}'::jsonb)->'error'->>'message' <> refused then raise exception 'empty event admitted'; end if;
  if (public.hook_before_user_created(pg_temp.event(single, 'n1@example.test', gen_random_uuid(), 'github'))->'error'->>'http_code')::int <> 403 then raise exception 'unexpected status'; end if;

  -- One use, then spent.
  result := public.hook_before_user_created(pg_temp.event(single, 'n1@example.test', gen_random_uuid()));
  if result <> '{}'::jsonb then raise exception 'valid code refused: %', result; end if;
  if public.hook_before_user_created(pg_temp.event(single, 'n2@example.test', gen_random_uuid()))->'error'->>'message' <> refused then raise exception 'spent code admitted'; end if;

  -- Two uses, then spent.
  if public.hook_before_user_created(pg_temp.event(shared, 's1@example.test', gen_random_uuid())) <> '{}'::jsonb then raise exception 'first shared use refused'; end if;
  if public.hook_before_user_created(pg_temp.event(shared, 's2@example.test', gen_random_uuid())) <> '{}'::jsonb then raise exception 'second shared use refused'; end if;
  if public.hook_before_user_created(pg_temp.event(shared, 's3@example.test', gen_random_uuid()))->'error'->>'message' <> refused then raise exception 'third shared use admitted'; end if;

  -- Tied to one address (compared without regard to case) or to one domain.
  if public.hook_before_user_created(pg_temp.event(pinned, 'other@example.test', gen_random_uuid()))->'error'->>'message' <> refused then raise exception 'pinned code admitted another address'; end if;
  if public.hook_before_user_created(pg_temp.event(pinned, 'PINNED@example.test', gen_random_uuid())) <> '{}'::jsonb then raise exception 'pinned code refused its address'; end if;
  if public.hook_before_user_created(pg_temp.event(domain, 'x@evilcorp.example.test', gen_random_uuid()))->'error'->>'message' <> refused then raise exception 'domain rule matched a longer host'; end if;
  if public.hook_before_user_created(pg_temp.event(domain, 'x@corp.example.test.evil.test', gen_random_uuid()))->'error'->>'message' <> refused then raise exception 'domain rule matched a prefix'; end if;
  if public.hook_before_user_created(pg_temp.event(domain, 'x@corp.example.test', gen_random_uuid())) <> '{}'::jsonb then raise exception 'domain rule refused its domain'; end if;

  -- Expired and withdrawn codes stop working; refused attempts consumed nothing.
  update public.invites set expires_at = now() - interval '1 second' where code_hash = sha256(convert_to(domain, 'UTF8'));
  if public.hook_before_user_created(pg_temp.event(domain, 'y@corp.example.test', gen_random_uuid()))->'error'->>'message' <> refused then raise exception 'expired code admitted'; end if;
  if (select used_count from public.invites where code_hash = sha256(convert_to(domain, 'UTF8'))) <> 1 then raise exception 'refused attempts changed the count'; end if;
  if (select count(*) from public.invite_uses) <> 5 then raise exception 'unexpected use records'; end if;

  update public.invites set expires_at = now() + interval '1 hour', used_count = 0 where code_hash = sha256(convert_to(domain, 'UTF8'));
  select id into target from public.invites where code_hash = sha256(convert_to(domain, 'UTF8'));
  perform set_config('request.jwt.claim.sub', 'a0000000-0000-4000-8000-000000000001', true);
  set local role authenticated;
  perform public.revoke_invite(target);
  perform public.revoke_invite(target);
  begin
    perform public.revoke_invite(gen_random_uuid());
    raise exception 'withdrawing an unknown invite succeeded';
  exception when no_data_found then if sqlerrm <> 'NOT_FOUND' then raise; end if; end;
  reset role;
  if public.hook_before_user_created(pg_temp.event(domain, 'z@corp.example.test', gen_random_uuid()))->'error'->>'message' <> refused then raise exception 'withdrawn code admitted'; end if;
end $$;

-- Signed out: nothing is reachable.
set local role anon;
do $$
begin
  begin perform public.is_admin(); raise exception 'anonymous is_admin allowed';
  exception when insufficient_privilege then null; end;
  begin perform public.create_invite(repeat('a', 64), 1, 3600, null); raise exception 'anonymous issue allowed';
  exception when insufficient_privilege then null; end;
  begin perform public.hook_before_user_created('{}'::jsonb); raise exception 'anonymous hook call allowed';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
select pass('invite assertions passed');
select * from finish();
rollback;
