-- PR-12: Chrome 확장 로그인용 일회성 연결 코드.
-- 웹에서 로그인한 사용자가 확인하면 create_extension_link가 2분짜리 코드를 만든다.
-- 확장은 PKCE 검증값과 함께 Edge Function(extension-exchange)에 코드를 내고,
-- 함수는 service_role로 redeem_extension_link를 불러 소유자를 확인한 뒤 확장 전용 새 세션을 만든다.
-- 코드 원문은 저장하지 않고 SHA-256만 둔다.
create extension if not exists pgcrypto with schema extensions;

create table private.extension_links (
  code_hash bytea primary key,
  owner_id uuid not null references auth.users (id) on delete cascade,
  challenge text not null,
  redirect_uri text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);
create index extension_links_owner_idx on private.extension_links (owner_id, expires_at);
revoke all on private.extension_links from public, anon, authenticated;

create function public.create_extension_link(p_challenge text, p_redirect_uri text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  v_code text;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  -- S256 challenge: base64url(sha256(verifier)), 패딩 없이 43자.
  if p_challenge is null or p_challenge !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception using errcode = '22023', message = 'INVALID_CHALLENGE';
  end if;
  -- chrome.identity.getRedirectURL()의 모양만 받는다.
  if p_redirect_uri is null or p_redirect_uri !~ '^https://[a-p]{32}\.chromiumapp\.org/$' then
    raise exception using errcode = '22023', message = 'INVALID_REDIRECT';
  end if;

  delete from private.extension_links where owner_id = actor and (expires_at < now() or used_at is not null);
  if (select count(*) from private.extension_links where owner_id = actor) >= 5 then
    raise exception using errcode = '54000', message = 'TOO_MANY_LINKS';
  end if;

  v_code := rtrim(translate(encode(extensions.gen_random_bytes(32), 'base64'), '+/', '-_'), '=');
  insert into private.extension_links (code_hash, owner_id, challenge, redirect_uri, expires_at)
  values (sha256(convert_to(v_code, 'UTF8')), actor, p_challenge, p_redirect_uri, now() + interval '2 minutes');
  return v_code;
end;
$$;

-- 코드를 한 번만 쓴다. 검증값이나 리디렉션이 틀려도 코드는 소모되고 null을 돌려준다.
create function public.redeem_extension_link(p_code text, p_verifier text, p_redirect_uri text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  link private.extension_links%rowtype;
  expected text;
begin
  if p_code is null or p_verifier is null or p_redirect_uri is null then
    return null;
  end if;
  update private.extension_links
  set used_at = now()
  where code_hash = sha256(convert_to(p_code, 'UTF8')) and used_at is null and expires_at > now()
  returning * into link;
  if not found then
    return null;
  end if;

  expected := rtrim(translate(encode(sha256(convert_to(p_verifier, 'UTF8')), 'base64'), '+/', '-_'), '=');
  if expected <> link.challenge or p_redirect_uri <> link.redirect_uri then
    return null;
  end if;
  return link.owner_id;
end;
$$;

revoke all on function public.create_extension_link(text, text) from public, anon;
grant execute on function public.create_extension_link(text, text) to authenticated;
revoke all on function public.redeem_extension_link(text, text, text) from public, anon, authenticated;
grant execute on function public.redeem_extension_link(text, text, text) to service_role;
