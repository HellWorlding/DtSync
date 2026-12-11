-- Run against an isolated local Supabase database after applying the migrations.
-- All fixture rows and session settings are rolled back.
begin;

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
end $$;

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
rollback;
