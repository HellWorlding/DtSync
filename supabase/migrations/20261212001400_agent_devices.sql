-- PR-16: 작업을 맡길 맥(실행기)과 그 맥의 프로젝트 등록.
-- 서버는 실행기 ID·소유자·프로젝트 별칭만 안다. 프로젝트의 로컬 경로와 CLI 로그인 정보는 실행기에만 있다.
-- 실행기는 사용자 JWT 없이 공개 키(anon)로 부르고, 요청마다 기기 비밀로 인증한다. 서버는 비밀의 SHA-256만 둔다.

create table public.agent_devices (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 40 and name !~ '[[:cntrl:]]'),
  secret_hash bytea not null unique,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);
create index agent_devices_owner_idx on public.agent_devices (owner_id, created_at);

create table public.agent_pairing_codes (
  code_hash bytea primary key,
  owner_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  device_id uuid references public.agent_devices (id) on delete set null
);
create index agent_pairing_codes_owner_idx on public.agent_pairing_codes (owner_id, created_at);

create table public.agent_projects (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  device_id uuid not null references public.agent_devices (id) on delete cascade,
  -- 사람이 알아보는 이름일 뿐 경로가 아니다. 경로 구분자와 제어 문자는 받지 않는다.
  alias text not null check (char_length(alias) between 1 and 40 and alias !~ '[/\\[:cntrl:]]' and alias !~ '^\.'),
  created_at timestamptz not null default now(),
  unique (device_id, alias)
);

alter table public.agent_devices enable row level security;
alter table public.agent_pairing_codes enable row level security;
alter table public.agent_projects enable row level security;
revoke all on public.agent_devices, public.agent_pairing_codes, public.agent_projects from public, anon, authenticated;

-- 등록 코드: 혼동 문자(I, L, O, U)를 뺀 32자에서 12자, 60비트. 표시는 XXXX-XXXX-XXXX.
create function private.agent_code_digest(p_code text)
returns bytea
language sql
immutable
set search_path = ''
as $$
  select sha256(convert_to(upper(replace(replace(coalesce(p_code, ''), '-', ''), ' ', '')), 'UTF8'));
$$;

create function public.create_agent_pairing_code()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  raw bytea;
  plain text := '';
  expires timestamptz := now() + interval '10 minutes';
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  -- 아직 쓰지 않은 코드가 많으면 새로 만들지 않는다.
  if (select count(*) from public.agent_pairing_codes
      where owner_id = actor and used_at is null and expires_at > now()) >= 3 then
    raise exception using errcode = '54000', message = 'TOO_MANY_CODES';
  end if;
  delete from public.agent_pairing_codes where owner_id = actor and expires_at < now() - interval '1 day';

  raw := extensions.gen_random_bytes(12);
  for i in 0..11 loop
    plain := plain || substr(alphabet, (get_byte(raw, i) % 32) + 1, 1);
  end loop;
  insert into public.agent_pairing_codes (code_hash, owner_id, expires_at)
  values (private.agent_code_digest(plain), actor, expires);
  return jsonb_build_object(
    'code', substr(plain, 1, 4) || '-' || substr(plain, 5, 4) || '-' || substr(plain, 9, 4),
    'expires_at', expires);
end;
$$;

-- 실행기가 코드를 한 번 바꿔 기기 ID와 비밀을 받는다. 비밀은 이 응답에만 나온다.
-- 코드 행을 조건부 update로 소모하므로 같은 코드를 동시에 내도 한 요청만 기기를 만든다.
create function public.exchange_agent_pairing_code(p_code text, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  code public.agent_pairing_codes%rowtype;
  secret text;
  new_device uuid;
begin
  update public.agent_pairing_codes
  set used_at = now()
  where code_hash = private.agent_code_digest(p_code) and used_at is null and expires_at > now()
  returning * into code;
  if not found then
    raise exception using errcode = '28000', message = 'INVALID_CODE';
  end if;

  secret := encode(extensions.gen_random_bytes(32), 'hex');
  begin
    insert into public.agent_devices (owner_id, name, secret_hash)
    values (code.owner_id, btrim(coalesce(p_name, '')), sha256(convert_to(secret, 'UTF8')))
    returning id into new_device;
  exception when check_violation then
    -- 예외로 끝나므로 위의 코드 소모도 되돌려진다. 이름을 고쳐 같은 코드로 다시 할 수 있다.
    raise exception using errcode = '22023', message = 'INVALID_NAME';
  end;
  update public.agent_pairing_codes set device_id = new_device
  where code_hash = code.code_hash;
  return jsonb_build_object('device_id', new_device, 'device_secret', secret);
end;
$$;

-- 기기 인증. 없는 기기·틀린 비밀·해지된 기기를 모두 같게 거절한다.
create function private.agent_device(p_device_id uuid, p_secret text)
returns public.agent_devices
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.agent_devices%rowtype;
begin
  select * into device from public.agent_devices
  where id = p_device_id and secret_hash = sha256(convert_to(coalesce(p_secret, ''), 'UTF8')) and revoked_at is null
  for update;
  if not found then
    raise exception using errcode = '28000', message = 'DEVICE_UNAUTHORIZED';
  end if;
  update public.agent_devices set last_seen_at = now() where id = device.id;
  return device;
end;
$$;

create function private.agent_device_json(p_device public.agent_devices)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_device.id, 'name', p_device.name, 'created_at', p_device.created_at,
    'last_seen_at', p_device.last_seen_at, 'revoked_at', p_device.revoked_at,
    'projects', coalesce((
      select jsonb_agg(jsonb_build_object('id', p.id, 'alias', p.alias, 'created_at', p.created_at) order by p.created_at, p.id)
      from public.agent_projects p where p.device_id = p_device.id), '[]'::jsonb));
$$;

-- 실행기: 자기 정보와 등록된 프로젝트(별칭만).
create function public.agent_whoami(p_device_id uuid, p_secret text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.agent_devices%rowtype := private.agent_device(p_device_id, p_secret);
begin
  return private.agent_device_json(device);
end;
$$;

-- 실행기: 로컬에서 고른 프로젝트를 별칭으로 등록하고 ID를 받는다. 경로는 받지 않는다.
create function public.agent_add_project(p_device_id uuid, p_secret text, p_alias text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.agent_devices%rowtype := private.agent_device(p_device_id, p_secret);
  project public.agent_projects%rowtype;
begin
  if (select count(*) from public.agent_projects where device_id = device.id) >= 50 then
    raise exception using errcode = '54000', message = 'TOO_MANY_PROJECTS';
  end if;
  begin
    insert into public.agent_projects (owner_id, device_id, alias)
    values (device.owner_id, device.id, btrim(coalesce(p_alias, '')))
    returning * into project;
  exception
    when unique_violation then
      raise exception using errcode = '23505', message = 'ALIAS_TAKEN';
    when check_violation then
      raise exception using errcode = '22023', message = 'INVALID_ALIAS';
  end;
  return jsonb_build_object('id', project.id, 'alias', project.alias, 'created_at', project.created_at);
end;
$$;

-- 실행기: 자기 프로젝트 등록을 지운다. 없으면 조용히 끝난다.
create function public.agent_remove_project(p_device_id uuid, p_secret text, p_project_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.agent_devices%rowtype := private.agent_device(p_device_id, p_secret);
begin
  delete from public.agent_projects where id = p_project_id and device_id = device.id;
  return found;
end;
$$;

-- 사용자: 자기 실행기 목록(해지된 기기 포함, 최근 등록 순).
create function public.list_agent_devices()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  return coalesce((
    select jsonb_agg(private.agent_device_json(d) order by d.created_at desc, d.id)
    from public.agent_devices d where d.owner_id = actor), '[]'::jsonb);
end;
$$;

-- 사용자: 실행기를 해지한다. 그 뒤 기기 비밀은 쓸 수 없다. 이미 해지했으면 그대로 돌려준다.
create function public.revoke_agent_device(p_device_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  device public.agent_devices%rowtype;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  update public.agent_devices set revoked_at = coalesce(revoked_at, now())
  where id = p_device_id and owner_id = actor
  returning * into device;
  if not found then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  return private.agent_device_json(device);
end;
$$;

revoke execute on function private.agent_code_digest(text), private.agent_device(uuid, text),
  private.agent_device_json(public.agent_devices) from public, anon, authenticated;
revoke execute on function public.create_agent_pairing_code(), public.exchange_agent_pairing_code(text, text),
  public.agent_whoami(uuid, text), public.agent_add_project(uuid, text, text),
  public.agent_remove_project(uuid, text, uuid), public.list_agent_devices(), public.revoke_agent_device(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.create_agent_pairing_code(), public.list_agent_devices(), public.revoke_agent_device(uuid)
  to authenticated;
-- 실행기는 사용자 세션이 없다. 코드나 기기 비밀이 곧 인증이다.
grant execute on function public.exchange_agent_pairing_code(text, text), public.agent_whoami(uuid, text),
  public.agent_add_project(uuid, text, text), public.agent_remove_project(uuid, text, uuid)
  to anon, authenticated;
