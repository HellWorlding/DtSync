-- Invite-only sign-up.
--
-- A new account is created only when the request carries an invite code that an
-- administrator issued. The code is 32 random bytes chosen on the administrator's
-- device; the server stores its SHA-256 only, so reading this table does not yield
-- a usable code. Each code admits a fixed number of accounts (one by default),
-- expires, can be withdrawn, and can be tied to one address or one mail domain.
--
-- The auth service calls hook_before_user_created for every public sign-up. The
-- hook is not called for accounts an operator creates through the admin API.
-- The hook must be enabled wherever public sign-up is enabled; DOCS/DEPLOY.md
-- lists the check that proves it.

create table public.admins (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

create table public.invites (
  id uuid primary key default gen_random_uuid(),
  code_hash bytea not null unique check (octet_length(code_hash) = 32),
  created_by uuid references auth.users (id) on delete set null,
  -- Null admits any address; 'name@host' admits that address; '@host' admits that domain.
  email_rule text check (email_rule is null or (char_length(email_rule) between 4 and 254
                                               and email_rule = lower(email_rule)
                                               and email_rule ~ '^[^@\s]*@[^@\s]+\.[^@\s]+$')),
  max_uses integer not null default 1 check (max_uses between 1 and 100),
  used_count integer not null default 0 check (used_count >= 0 and used_count <= max_uses),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index invites_created_by_idx on public.invites (created_by, created_at desc);

create table public.invite_uses (
  invite_id uuid not null references public.invites (id) on delete cascade,
  -- Not a foreign key: the hook runs before the account row exists.
  user_id uuid not null,
  used_at timestamptz not null default now(),
  primary key (invite_id, user_id)
);

alter table public.admins enable row level security;
alter table public.invites enable row level security;
alter table public.invite_uses enable row level security;
revoke all on public.admins, public.invites, public.invite_uses from public, anon, authenticated;

create function public.is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.admins a where a.user_id = auth.uid());
$$;

create function public.create_invite(p_code_hash text, p_max_uses integer, p_expires_in_seconds integer, p_email_rule text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); rule text := nullif(lower(btrim(coalesce(p_email_rule, ''))), ''); created public.invites;
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if not exists (select 1 from public.admins a where a.user_id = actor) then
    raise exception using errcode = '42501', message = 'FORBIDDEN';
  end if;
  if p_code_hash is null or p_code_hash !~ '^[0-9a-f]{64}$'
     or p_max_uses is null or p_max_uses < 1 or p_max_uses > 100
     or p_expires_in_seconds is null or p_expires_in_seconds < 600 or p_expires_in_seconds > 7776000
     or (rule is not null and (char_length(rule) < 4 or char_length(rule) > 254 or rule !~ '^[^@\s]*@[^@\s]+\.[^@\s]+$')) then
    raise exception using errcode = '22023', message = 'INVALID_INVITE';
  end if;
  -- Spent, expired and withdrawn codes older than 90 days are dropped here, so the
  -- table cannot grow without bound.
  delete from public.invites i
  where i.created_at < now() - interval '90 days'
    and (i.revoked_at is not null or i.expires_at < now() or i.used_count >= i.max_uses);
  if (select count(*) from public.invites) >= 500 then
    raise exception using errcode = 'P0001', message = 'QUOTA_EXCEEDED';
  end if;
  begin
    insert into public.invites (code_hash, created_by, email_rule, max_uses, expires_at)
    values (decode(p_code_hash, 'hex'), actor, rule, p_max_uses, now() + make_interval(secs => p_expires_in_seconds))
    returning * into created;
  exception when unique_violation then
    -- The same request sent again. A different administrator's code is not revealed.
    select * into created from public.invites i where i.code_hash = decode(p_code_hash, 'hex') and i.created_by = actor;
    if not found or created.max_uses <> p_max_uses or created.email_rule is distinct from rule then
      raise exception using errcode = '22023', message = 'INVALID_INVITE';
    end if;
  end;
  return jsonb_build_object('id', created.id, 'expires_at', created.expires_at);
end;
$$;

create function public.list_invites()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := auth.uid();
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if not exists (select 1 from public.admins a where a.user_id = actor) then
    raise exception using errcode = '42501', message = 'FORBIDDEN';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', i.id, 'email_rule', i.email_rule, 'max_uses', i.max_uses, 'used_count', i.used_count,
      'expires_at', i.expires_at, 'revoked_at', i.revoked_at, 'created_at', i.created_at)
      order by i.created_at desc, i.id)
    from (select * from public.invites order by created_at desc, id limit 200) i), '[]'::jsonb);
end;
$$;

create function public.revoke_invite(p_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid();
begin
  if actor is null then raise exception using errcode = '28000', message = 'AUTH_REQUIRED'; end if;
  if not exists (select 1 from public.admins a where a.user_id = actor) then
    raise exception using errcode = '42501', message = 'FORBIDDEN';
  end if;
  update public.invites i set revoked_at = coalesce(i.revoked_at, now()) where i.id = p_id;
  if not found then raise exception using errcode = 'P0002', message = 'NOT_FOUND'; end if;
  return jsonb_build_object('id', p_id);
end;
$$;

-- Called by the auth service only. Every refusal reads the same, so a caller learns
-- nothing about why a code did not work.
create function public.hook_before_user_created(event jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  refusal constant jsonb := jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', 'INVITE_INVALID'));
  code text := event->'user'->'user_metadata'->>'invite_code';
  email text := lower(coalesce(event->'user'->>'email', ''));
  user_id uuid;
  invite_id uuid;
begin
  if coalesce(event->'user'->'app_metadata'->>'provider', '') <> 'email'
     or coalesce((event->'user'->>'is_anonymous')::boolean, false)
     or email = '' or code is null or code !~ '^[A-Za-z0-9_-]{43}$' then
    return refusal;
  end if;
  begin
    user_id := (event->'user'->>'id')::uuid;
  exception when others then
    return refusal;
  end;
  if user_id is null then return refusal; end if;
  -- One statement: two sign-ups racing for the last use cannot both take it.
  update public.invites i set used_count = i.used_count + 1
  where i.code_hash = sha256(convert_to(code, 'UTF8'))
    and i.revoked_at is null and i.expires_at > now() and i.used_count < i.max_uses
    and (i.email_rule is null
         or (left(i.email_rule, 1) = '@' and right(email, char_length(i.email_rule)) = i.email_rule)
         or (left(i.email_rule, 1) <> '@' and email = i.email_rule))
  returning i.id into invite_id;
  if invite_id is null then return refusal; end if;
  insert into public.invite_uses (invite_id, user_id) values (invite_id, user_id) on conflict do nothing;
  return '{}'::jsonb;
end;
$$;

revoke all on function public.is_admin() from public, anon;
revoke all on function public.create_invite(text, integer, integer, text) from public, anon;
revoke all on function public.list_invites() from public, anon;
revoke all on function public.revoke_invite(uuid) from public, anon;
revoke all on function public.hook_before_user_created(jsonb) from public, anon, authenticated;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.create_invite(text, integer, integer, text) to authenticated;
grant execute on function public.list_invites() to authenticated;
grant execute on function public.revoke_invite(uuid) to authenticated;
grant usage on schema public to supabase_auth_admin;
grant execute on function public.hook_before_user_created(jsonb) to supabase_auth_admin;
