-- pgTAP 테스트: PR-10 검색과 쪽 이동. 가상 사용자 두 명과 가상 메모만 쓰고 트랜잭션을 되돌린다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(3);

insert into auth.users (id, email) values
  ('a1000000-0000-4000-8000-00000000000a', 'pr10-a@example.test'),
  ('a1000000-0000-4000-8000-00000000000b', 'pr10-b@example.test');

create temporary table pr10_pages (q text, page integer, ids uuid[], next jsonb) on commit drop;
grant all on pr10_pages to authenticated;

set local role authenticated;
select set_config('request.jwt.claim.role', 'authenticated', true);

-- A: 회의록 36개(본문에 기호 100%_완료), 비슷하지만 다른 기호 6개, 파일 이름 검색용 1개, 장보기 2개
select set_config('request.jwt.claim.sub', 'a1000000-0000-4000-8000-00000000000a', true);
do $$
declare
  n integer;
  r jsonb;
begin
  for n in 1..36 loop
    perform public.send_text(gen_random_uuid(), null, '주간 회의록 ' || n || E'\n진행률 100%_완료, 경로 C:\\작업\\' || n);
  end loop;
  for n in 1..6 loop
    perform public.send_text(gen_random_uuid(), null, '다른 기록 ' || n || E'\n진행률 100a완료 1000x완료');
  end loop;
  perform public.send_text(gen_random_uuid(), null, E'장보기\n우유');
  perform public.send_text(gen_random_uuid(), null, E'Hello 회의\n대소문자');
  r := public.begin_file(gen_random_uuid(), null, '견적서(최종) v2.PDF', 3, null);
  insert into storage.objects (bucket_id, name, owner_id, metadata)
  values ('inbox-files', r->>'object_key', 'a1000000-0000-4000-8000-00000000000a', '{"size": 3}');
  perform public.finish_file((r->>'id')::uuid);
end;
$$;

-- B: A와 같은 낱말을 쓴 메모. A의 검색에 나오면 안 된다.
select set_config('request.jwt.claim.sub', 'a1000000-0000-4000-8000-00000000000b', true);
select public.send_text(gen_random_uuid(), null, '주간 회의록 B' || E'\n100%_완료');

select set_config('request.jwt.claim.sub', 'a1000000-0000-4000-8000-00000000000a', true);

-- 검색어마다 10개씩 끝까지 넘긴다.
do $$
declare
  q text;
  cursor_value jsonb;
  page jsonb;
  n integer;
begin
  foreach q in array array['회의', '100%_완료', 'c:\작업\3', '(최종) V2.pdf', 'hello 회'] loop
    cursor_value := null;
    n := 0;
    loop
      n := n + 1;
      page := public.list_items(q, cursor_value, 10);
      insert into pr10_pages values (q, n,
        array(select (e->>'id')::uuid from jsonb_array_elements(page->'items') e), page->'next_cursor');
      cursor_value := page->'next_cursor';
      exit when cursor_value is null or jsonb_typeof(cursor_value) = 'null' or n > 20;
    end loop;
  end loop;
end;
$$;

reset role;

-- 1. 한글 부분 문자열은 제목·본문에서 찾고, 쪽을 넘겨도 겹치거나 빠지지 않는다(36 + 1).
do $$
declare
  total integer;
  distinct_total integer;
  pages integer;
begin
  select count(*), count(distinct item_id), max(page) into total, distinct_total, pages
  from pr10_pages, unnest(ids) as u(item_id) where q = '회의';
  if total <> 37 or distinct_total <> 37 or pages <> 4 then
    raise exception '회의: % rows, % distinct, % pages', total, distinct_total, pages;
  end if;
  if exists (select 1 from pr10_pages, unnest(ids) as u(item_id) join public.items i on i.id = u.item_id
             where q = '회의' and i.owner_id <> 'a1000000-0000-4000-8000-00000000000a') then
    raise exception 'other account appeared in search';
  end if;
end;
$$;
select pass('한글 부분 문자열로 37개를 10개씩 4쪽에 겹치지 않게 찾고 다른 계정은 나오지 않는다');

-- 2. 기호는 문자 그대로 찾는다. %와 _는 아무 글자를 뜻하지 않고(100a완료는 빠짐), 역슬래시도 그대로다(3, 30~36번 8개).
do $$
begin
  if (select count(*) from pr10_pages, unnest(ids) where q = '100%_완료') <> 36 then
    raise exception '100%%_완료 count wrong';
  end if;
  if (select count(*) from pr10_pages, unnest(ids) where q = 'c:\작업\3') <> 8 then
    raise exception 'backslash path count wrong: %', (select count(*) from pr10_pages, unnest(ids) where q = 'c:\작업\3');
  end if;
end;
$$;
select pass('%, _, 역슬래시는 문자 그대로 찾는다');

-- 3. 파일은 원래 이름으로, 대소문자는 가리지 않고 찾는다.
do $$
declare
  found_title text;
begin
  select i.original_name into found_title from pr10_pages, unnest(ids) as u(item_id) join public.items i on i.id = u.item_id
  where q = '(최종) V2.pdf';
  if found_title is distinct from '견적서(최종) v2.PDF' then raise exception 'file not found by name: %', found_title; end if;
  if (select count(*) from pr10_pages, unnest(ids) where q = 'hello 회') <> 1 then
    raise exception 'case-insensitive search failed';
  end if;
end;
$$;
select pass('파일 원래 이름과 대소문자가 다른 검색어로도 찾는다');

select * from finish();
rollback;
