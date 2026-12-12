-- pgTAP 테스트: `supabase test db` 로 실행한다. 실패한 검사는 예외로 중단되어 계획한 개수를 채우지 못한다.
-- All fixture rows and session settings are rolled back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(3);

insert into auth.users (id, email)
values ('10000000-0000-4000-8000-000000000001', 'pr02-a@example.test'),
       ('10000000-0000-4000-8000-000000000002', 'pr02-b@example.test');

select set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', true);
set local role authenticated;

do $$
declare
  first_result jsonb;
  replay_result jsonb;
  original text := E'\n  한글\n\n  npm run dev\n';
  saved_body text;
  saved_title text;
begin
  first_result := public.send_text('20000000-0000-4000-8000-000000000001', '맥북', original);
  replay_result := public.send_text('20000000-0000-4000-8000-000000000001', '맥북', original);
  if first_result <> replay_result or (first_result->>'revision')::bigint <> 1 then
    raise exception 'retry response changed: %, %', first_result, replay_result;
  end if;
  select body, title into saved_body, saved_title from public.items where id = (first_result->>'id')::uuid;
  if saved_title is distinct from '  한글' then
    raise exception 'first non-empty line was not preserved';
  end if;
  if saved_body is distinct from original then
    raise exception 'original text was altered';
  end if;

  begin
    perform public.send_text('20000000-0000-4000-8000-000000000001', '맥북', 'changed');
    raise exception 'conflicting request was accepted';
  exception when unique_violation then
    if sqlerrm <> 'REQUEST_CONFLICT' then raise; end if;
  end;

  perform public.send_text('20000000-0000-4000-8000-000000000002', null, repeat('한', 43690) || 'ab');
  begin
    perform public.send_text('20000000-0000-4000-8000-000000000003', null, repeat('한', 43691));
    raise exception 'oversized text was accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'BODY_TOO_LARGE' then raise; end if;
  end;
  begin
    perform public.send_text('20000000-0000-4000-8000-000000000004', null, E' \t\n');
    raise exception 'whitespace-only text was accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'EMPTY_BODY' then raise; end if;
  end;
  begin
    insert into public.items (owner_id, request_id, request_hash, kind, state)
    values ('10000000-0000-4000-8000-000000000001', gen_random_uuid(), '\\x00', 'text', 'pending');
    raise exception 'direct write was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.items set body = 'changed' where owner_id = '10000000-0000-4000-8000-000000000001';
    raise exception 'direct update was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.inbox_versions set revision = 0;
    raise exception 'direct revision update was allowed';
  exception when insufficient_privilege then null;
  end;
end $$;
select pass('재시도는 같은 응답, 원문·제목 보존, 128 KiB 경계, 빈 본문·초과·직접 쓰기 거절');

select set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000002', true);
do $$
begin
  if exists (select 1 from public.items) then
    raise exception 'another account can read items';
  end if;
  if exists (select 1 from public.inbox_versions where owner_id <> auth.uid()) then
    raise exception 'another account can read revisions';
  end if;
end $$;
select pass('다른 계정은 항목과 revision을 볼 수 없다');

reset role;
set local role anon;
do $$
begin
  begin
    perform public.send_text('20000000-0000-4000-8000-000000000005', null, 'text');
    raise exception 'anonymous call was allowed';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
select pass('비인증 호출은 거절된다');
select * from finish();
rollback;
