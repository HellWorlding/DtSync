-- Run against an isolated local Supabase database after applying the migrations.
-- All fixture rows and session settings are rolled back. Envelopes are synthetic
-- base64 strings, not real ciphertext: the server only checks their shape.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(1);

insert into auth.users (id, email)
values ('10000000-0000-4000-8000-000000000001', 'pr02-a@example.test'),
       ('10000000-0000-4000-8000-000000000002', 'pr02-b@example.test');

do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'items'
      and column_name in ('body', 'title', 'source_label', 'original_name', 'media_type')
  ) then
    raise exception 'plaintext columns remain on items';
  end if;
  if to_regprocedure('public.send_text_unchecked(uuid,text,text)') is not null
     or to_regprocedure('public.begin_file_unchecked(uuid,text,text,bigint,text)') is not null
     or to_regprocedure('public.begin_file(uuid,text,text,bigint,text,uuid)') is not null
     or to_regprocedure('public.list_items(text,jsonb,integer)') is not null then
    raise exception 'a plaintext function still exists';
  end if;
end $$;

select set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', true);
set local role authenticated;

do $$
declare
  first_result jsonb;
  replay_result jsonb;
  meta text := repeat('Ab+/', 10) || 'AA==';
  body text := repeat('Zy/+', 12) || 'AA==';
  other text := repeat('B', 40);
  saved_meta text;
  saved_body text;
  bad text;
begin
  begin
    perform public.send_text(gen_random_uuid(), meta, body, '10000000-0000-4000-8000-000000000002');
    raise exception 'account change accepted';
  exception when invalid_authorization_specification then
    if sqlerrm <> 'ACCOUNT_CHANGED' then raise; end if;
  end;
  begin
    perform public.send_text(null, meta, body, auth.uid());
    raise exception 'missing request id accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'REQUEST_ID_REQUIRED' then raise; end if;
  end;

  first_result := public.send_text('20000000-0000-4000-8000-000000000001', meta, body, auth.uid());
  replay_result := public.send_text('20000000-0000-4000-8000-000000000001', meta, body, auth.uid());
  if first_result <> replay_result or (first_result->>'revision')::bigint <> 1
     or first_result->>'state' <> 'ready' then
    raise exception 'retry response changed: %, %', first_result, replay_result;
  end if;
  select enc_meta, enc_body into saved_meta, saved_body
  from public.items where id = (first_result->>'id')::uuid;
  if saved_meta is distinct from meta or saved_body is distinct from body then
    raise exception 'stored envelopes differ from the request';
  end if;

  begin
    perform public.send_text('20000000-0000-4000-8000-000000000001', meta, other, auth.uid());
    raise exception 'conflicting body was accepted';
  exception when unique_violation then
    if sqlerrm <> 'REQUEST_CONFLICT' then raise; end if;
  end;
  begin
    perform public.send_text('20000000-0000-4000-8000-000000000001', other, body, auth.uid());
    raise exception 'conflicting metadata was accepted';
  exception when unique_violation then
    if sqlerrm <> 'REQUEST_CONFLICT' then raise; end if;
  end;

  -- 174804 characters is a 128 KiB body plus the envelope overhead.
  perform public.send_text('20000000-0000-4000-8000-000000000002', meta, repeat('A', 174804), auth.uid());
  begin
    perform public.send_text('20000000-0000-4000-8000-000000000003', meta, repeat('A', 174808), auth.uid());
    raise exception 'oversized body was accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'BODY_TOO_LARGE' then raise; end if;
  end;
  begin
    perform public.send_text('20000000-0000-4000-8000-000000000003', repeat('A', 8196), body, auth.uid());
    raise exception 'oversized metadata was accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'INVALID_ENVELOPE' then raise; end if;
  end;

  -- Not base64, shorter than an empty envelope, wrong length, misplaced padding.
  foreach bad in array array[repeat('!', 40), repeat('A', 36), repeat('A', 41), repeat('A', 20) || '==' || repeat('A', 18), '가상 평문 본문'] loop
    begin
      perform public.send_text('20000000-0000-4000-8000-000000000004', meta, bad, auth.uid());
      raise exception 'malformed body accepted: %', left(bad, 12);
    exception when invalid_parameter_value then
      if sqlerrm <> 'INVALID_ENVELOPE' then raise; end if;
    end;
    begin
      perform public.send_text('20000000-0000-4000-8000-000000000004', bad, body, auth.uid());
      raise exception 'malformed metadata accepted: %', left(bad, 12);
    exception when invalid_parameter_value then
      if sqlerrm <> 'INVALID_ENVELOPE' then raise; end if;
    end;
  end loop;
  begin
    perform public.send_text('20000000-0000-4000-8000-000000000004', meta, null, auth.uid());
    raise exception 'missing body accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'INVALID_ENVELOPE' then raise; end if;
  end;
  begin
    perform public.send_text('20000000-0000-4000-8000-000000000004', null, body, auth.uid());
    raise exception 'missing metadata accepted';
  exception when invalid_parameter_value then
    if sqlerrm <> 'INVALID_ENVELOPE' then raise; end if;
  end;
  if exists (select 1 from public.items where request_id in (
    '20000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000004')) then
    raise exception 'a rejected request left a row';
  end if;
  if (select revision from public.inbox_versions where owner_id = auth.uid()) <> 2 then
    raise exception 'revision does not match the two stored items';
  end if;

  begin
    insert into public.items (owner_id, request_id, request_hash, kind, state)
    values ('10000000-0000-4000-8000-000000000001', gen_random_uuid(), '\x00', 'text', 'pending');
    raise exception 'direct write was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.items set enc_body = other where id = (first_result->>'id')::uuid;
    raise exception 'direct update was allowed';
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
    perform public.send_text('20000000-0000-4000-8000-000000000005', repeat('A', 40), repeat('A', 40), auth.uid());
    raise exception 'anonymous call was allowed';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
select pass('send_text assertions passed');
select * from finish();
rollback;
