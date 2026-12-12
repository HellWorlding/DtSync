-- pgTAP 테스트: PR-12 확장 연결 코드. 가상 사용자 두 명만 쓰고 트랜잭션을 되돌린다.
-- PKCE 값은 RFC 7636 부록 B의 공개 예시다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(5);

insert into auth.users (id, email) values
  ('a1200000-0000-4000-8000-00000000000a', 'pr12-a@example.test'),
  ('a1200000-0000-4000-8000-00000000000b', 'pr12-b@example.test');

create temporary table pr12_codes (label text primary key, code text) on commit drop;
grant all on pr12_codes to authenticated, service_role;

-- 1. 로그인하지 않은 호출과 잘못된 리디렉션·challenge는 거절한다.
set local role anon;
do $$
begin
  begin
    perform public.create_extension_link('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/');
    raise exception 'anon should be denied';
  exception when insufficient_privilege then null;
  end;
end;
$$;
reset role;
set local role authenticated;
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config('request.jwt.claim.sub', 'a1200000-0000-4000-8000-00000000000a', true);
do $$
declare
  bad text[] := array[
    'https://evil.example.test/',
    'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org.evil.test/',
    'https://abcdefghijklmnopabcdefghijklmnoz.chromiumapp.org/',
    'http://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/'];
  uri text;
begin
  foreach uri in array bad loop
    begin
      perform public.create_extension_link('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', uri);
      raise exception 'accepted redirect %', uri;
    exception when sqlstate '22023' then
      if sqlerrm <> 'INVALID_REDIRECT' then raise; end if;
    end;
  end loop;
  begin
    perform public.create_extension_link('짧음', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/');
    raise exception 'accepted short challenge';
  exception when sqlstate '22023' then
    if sqlerrm <> 'INVALID_CHALLENGE' then raise; end if;
  end;
end;
$$;
select pass('로그인하지 않은 호출, 다른 리디렉션, 잘못된 challenge를 거절한다');

-- 2. 코드를 만든다: 43자 base64url이고 원문은 저장하지 않는다. 다른 사용자는 소모할 수 없다.
insert into pr12_codes values
  ('good', public.create_extension_link('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/')),
  ('wrong-verifier', public.create_extension_link('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/')),
  ('wrong-redirect', public.create_extension_link('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/')),
  ('expired', public.create_extension_link('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/'));
do $$
begin
  if exists (select 1 from pr12_codes where code !~ '^[A-Za-z0-9_-]{43}$') then
    raise exception 'unexpected code shape';
  end if;
  begin
    perform public.redeem_extension_link((select code from pr12_codes where label = 'good'),
      'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/');
    raise exception 'authenticated should not redeem';
  exception when insufficient_privilege then null;
  end;
end;
$$;
reset role;
do $$
begin
  if exists (select 1 from private.extension_links l join pr12_codes c on l.code_hash = convert_to(c.code, 'UTF8')) then
    raise exception 'raw code stored';
  end if;
  if (select count(*) from private.extension_links where owner_id = 'a1200000-0000-4000-8000-00000000000a') <> 4 then
    raise exception 'expected four links';
  end if;
end;
$$;
select pass('코드는 43자 base64url이고 해시만 저장하며 사용자 토큰으로는 소모할 수 없다');

-- 3. 맞는 verifier·리디렉션이면 소유자를 한 번만 돌려준다.
update private.extension_links set expires_at = now() - interval '1 second'
where code_hash = sha256(convert_to((select code from pr12_codes where label = 'expired'), 'UTF8'));
set local role service_role;
do $$
declare
  owner uuid;
begin
  owner := public.redeem_extension_link((select code from pr12_codes where label = 'good'),
    'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/');
  if owner is distinct from 'a1200000-0000-4000-8000-00000000000a' then raise exception 'first redeem gave %', owner; end if;
  owner := public.redeem_extension_link((select code from pr12_codes where label = 'good'),
    'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/');
  if owner is not null then raise exception 'second redeem gave %', owner; end if;
end;
$$;
select pass('맞는 코드는 소유자를 한 번만 돌려준다');

-- 4. 틀린 verifier나 리디렉션은 null이고, 그 뒤 맞는 값으로도 다시 쓸 수 없다. 만료 코드도 null이다.
do $$
begin
  if public.redeem_extension_link((select code from pr12_codes where label = 'wrong-verifier'),
      'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXX', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/') is not null
    or public.redeem_extension_link((select code from pr12_codes where label = 'wrong-verifier'),
      'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/') is not null then
    raise exception 'wrong verifier accepted or code reusable';
  end if;
  if public.redeem_extension_link((select code from pr12_codes where label = 'wrong-redirect'),
      'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'https://bbcdefghijklmnopabcdefghijklmnop.chromiumapp.org/') is not null
    or public.redeem_extension_link((select code from pr12_codes where label = 'wrong-redirect'),
      'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/') is not null then
    raise exception 'wrong redirect accepted or code reusable';
  end if;
  if public.redeem_extension_link((select code from pr12_codes where label = 'expired'),
      'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/') is not null then
    raise exception 'expired accepted';
  end if;
end;
$$;
select pass('틀린 verifier·리디렉션은 코드를 소모하고, 만료 코드는 쓸 수 없다');

-- 5. 아직 쓰지 않은 코드는 계정마다 다섯 개까지다. 쓴 코드와 만료 코드는 다음 생성 때 지운다.
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', 'a1200000-0000-4000-8000-00000000000b', true);
do $$
declare
  n integer;
begin
  for n in 1..5 loop
    perform public.create_extension_link('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/');
  end loop;
  begin
    perform public.create_extension_link('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/');
    raise exception 'sixth link accepted';
  exception when sqlstate '54000' then null;
  end;
end;
$$;
select set_config('request.jwt.claim.sub', 'a1200000-0000-4000-8000-00000000000a', true);
select public.create_extension_link('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/') is not null;
reset role;
do $$
begin
  if (select count(*) from private.extension_links where owner_id = 'a1200000-0000-4000-8000-00000000000a') <> 1 then
    raise exception 'used and expired links were not pruned';
  end if;
end;
$$;
select pass('아직 쓰지 않은 코드는 다섯 개까지이고 쓴 코드는 다음 생성 때 지운다');

select * from finish();
rollback;
