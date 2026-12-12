-- pgTAP 테스트: `supabase test db` 로 실행한다. 실패한 검사는 예외로 중단되어 계획한 개수를 채우지 못한다.
-- 가상 사용자 A/B와 가상 파일 메타데이터만 쓰고, 트랜잭션을 되돌린다.
-- Storage 업로드는 Storage API가 하는 것처럼 사용자 권한으로 storage.objects에 행을 넣어 흉내 낸다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(6);

insert into auth.users (id, email) values
  ('50000000-0000-4000-8000-00000000000a', 'pr05-a@example.test'),
  ('50000000-0000-4000-8000-00000000000b', 'pr05-b@example.test');

create temporary table pr05_ids (label text primary key, id uuid, object_key text) on commit drop;
grant all on pr05_ids to authenticated;

-- 1. 버킷은 비공개이고 20 MiB 상한을 가진다.
do $$
begin
  if not exists (
    select 1 from storage.buckets
    where id = 'inbox-files' and public = false and file_size_limit = 20971520
  ) then
    raise exception 'inbox-files bucket is not private with a 20 MiB limit';
  end if;
end;
$$;
select pass('inbox-files 버킷은 비공개이고 20 MiB 상한이다');

select set_config('request.jwt.claim.sub', '50000000-0000-4000-8000-00000000000a', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
set local role authenticated;

-- 2. 예약: 서버가 owner_id/item_id 경로를 배정하고, 같은 요청은 같은 결과, 다른 입력은 충돌.
do $$
declare
  first_result jsonb;
  repeat_result jsonb;
  twin_result jsonb;
  err text;
  bad record;
begin
  first_result := public.begin_file('50000000-0000-4000-8000-000000000101', '맥북', '보고서.pdf', 11, 'application/pdf');
  if first_result->>'state' <> 'pending'
     or first_result->>'object_key' <> '50000000-0000-4000-8000-00000000000a/' || (first_result->>'id') then
    raise exception 'begin_file did not reserve owner/item path: %', first_result;
  end if;

  repeat_result := public.begin_file('50000000-0000-4000-8000-000000000101', '맥북', '보고서.pdf', 11, 'application/pdf');
  if repeat_result <> first_result then
    raise exception 'repeated begin_file returned a different reservation';
  end if;

  begin
    perform public.begin_file('50000000-0000-4000-8000-000000000101', '맥북', '보고서.pdf', 12, 'application/pdf');
    raise exception 'conflicting request was accepted';
  exception when others then
    get stacked diagnostics err = message_text;
    if err <> 'REQUEST_CONFLICT' then raise; end if;
  end;

  -- 같은 이름의 다른 파일은 다른 키를 받는다.
  twin_result := public.begin_file('50000000-0000-4000-8000-000000000102', '맥북', '보고서.pdf', 11, 'application/pdf');
  if twin_result->>'object_key' = first_result->>'object_key' then
    raise exception 'two files with the same name share a key';
  end if;

  for bad in
    select * from (values
      ('50000000-0000-4000-8000-000000000103'::uuid, '큰.bin', 20971521::bigint, 'FILE_TOO_LARGE'),
      ('50000000-0000-4000-8000-000000000104'::uuid, '음수.bin', -1::bigint, 'INVALID_FILE_SIZE'),
      ('50000000-0000-4000-8000-000000000105'::uuid, '   ', 1::bigint, 'EMPTY_FILE_NAME'),
      ('50000000-0000-4000-8000-000000000106'::uuid, repeat('가', 256), 1::bigint, 'FILE_NAME_TOO_LONG')
    ) as t(request_id, file_name, bytes, code)
  loop
    begin
      perform public.begin_file(bad.request_id, null, bad.file_name, bad.bytes, null);
      raise exception '% was accepted', bad.code;
    exception when others then
      get stacked diagnostics err = message_text;
      if err <> bad.code then raise exception 'expected %, got %', bad.code, err; end if;
    end;
  end loop;

  -- 20 MiB 정확히는 허용한다.
  perform public.begin_file('50000000-0000-4000-8000-000000000107', null, '경계.bin', 20971520, null);

  insert into pr05_ids values
    ('main', (first_result->>'id')::uuid, first_result->>'object_key'),
    ('twin', (twin_result->>'id')::uuid, twin_result->>'object_key');
end;
$$;
select pass('begin_file은 소유자 경로를 배정하고 중복·충돌·크기·이름을 검사한다');

-- 3. 업로드 전 확정은 pending 유지. 잘못된 경로·다른 계정·다른 소유자 표시는 Storage가 거절.
do $$
declare
  main_id uuid;
  main_key text;
  result jsonb;
  state_code text;
begin
  select id, object_key into main_id, main_key from pr05_ids where label = 'main';

  result := public.finish_file(main_id);
  if result->>'state' <> 'pending' or result->'revision' <> 'null'::jsonb then
    raise exception 'finish_file before upload changed state: %', result;
  end if;
  if jsonb_array_length(public.list_items()->'items') <> 0 then
    raise exception 'pending file appeared in the list';
  end if;

  -- 예약하지 않은 경로
  begin
    insert into storage.objects (bucket_id, name, owner_id, metadata)
    values ('inbox-files', '50000000-0000-4000-8000-00000000000a/' || gen_random_uuid(),
            '50000000-0000-4000-8000-00000000000a', '{"size": 11}');
    raise exception 'object outside a reservation was created';
  exception when others then
    get stacked diagnostics state_code = returned_sqlstate;
    if state_code <> '42501' then raise; end if;
  end;

  -- 자기 경로라도 다른 소유자로 기록된 객체
  begin
    insert into storage.objects (bucket_id, name, owner_id, metadata)
    values ('inbox-files', main_key, '50000000-0000-4000-8000-00000000000b', '{"size": 11}');
    raise exception 'object with a foreign owner was created';
  exception when others then
    get stacked diagnostics state_code = returned_sqlstate;
    if state_code <> '42501' then raise; end if;
  end;

  -- 다른 계정 B가 A의 예약 경로에 생성
  perform set_config('request.jwt.claim.sub', '50000000-0000-4000-8000-00000000000b', true);
  begin
    insert into storage.objects (bucket_id, name, owner_id, metadata)
    values ('inbox-files', main_key, '50000000-0000-4000-8000-00000000000b', '{"size": 11}');
    raise exception 'another account wrote into the reservation';
  exception when others then
    get stacked diagnostics state_code = returned_sqlstate;
    if state_code <> '42501' then raise; end if;
  end;
  -- B는 A의 항목을 확정할 수 없다(없는 ID와 같은 응답).
  begin
    perform public.finish_file(main_id);
    raise exception 'another account finished the file';
  exception when others then
    get stacked diagnostics state_code = message_text;
    if state_code <> 'NOT_FOUND' then raise; end if;
  end;
  perform set_config('request.jwt.claim.sub', '50000000-0000-4000-8000-00000000000a', true);
end;
$$;
select pass('업로드 전 확정은 pending이고, 예약 밖 경로·다른 계정·다른 소유자 객체는 거절된다');

-- 4. 크기가 다른 객체는 확정하지 않는다.
do $$
declare
  twin_id uuid;
  twin_key text;
  err text;
begin
  select id, object_key into twin_id, twin_key from pr05_ids where label = 'twin';
  insert into storage.objects (bucket_id, name, owner_id, metadata)
  values ('inbox-files', twin_key, '50000000-0000-4000-8000-00000000000a', '{"size": 10}');
  begin
    perform public.finish_file(twin_id);
    raise exception 'size mismatch was accepted';
  exception when others then
    get stacked diagnostics err = message_text;
    if err <> 'FILE_SIZE_MISMATCH' then raise; end if;
  end;
  reset role;
  if (select state from public.items where id = twin_id) <> 'pending' then
    raise exception 'size mismatch changed the state';
  end if;
  set local role authenticated;
end;
$$;
select pass('실제 크기가 예약과 다르면 FILE_SIZE_MISMATCH로 거절하고 pending을 유지한다');

-- 5. 업로드 후 확정은 ready·revision 증가, 두 번 호출해도 같은 결과. 덮어쓰기는 막힌다.
do $$
declare
  main_id uuid;
  main_key text;
  first_finish jsonb;
  second_finish jsonb;
  listed jsonb;
  state_code text;
  changed integer;
begin
  select id, object_key into main_id, main_key from pr05_ids where label = 'main';
  insert into storage.objects (bucket_id, name, owner_id, metadata)
  values ('inbox-files', main_key, '50000000-0000-4000-8000-00000000000a', '{"size": 11}');

  first_finish := public.finish_file(main_id);
  second_finish := public.finish_file(main_id);
  if first_finish->>'state' <> 'ready' or (first_finish->>'revision')::bigint <> 1 then
    raise exception 'finish_file did not make the file ready: %', first_finish;
  end if;
  if second_finish <> first_finish then
    raise exception 'second finish_file returned %, first %', second_finish, first_finish;
  end if;

  listed := public.list_items('보고서');
  if jsonb_array_length(listed->'items') <> 1
     or listed->'items'->0->>'title' <> '보고서.pdf'
     or (listed->'items'->0->>'stored_bytes')::bigint <> 11
     or (listed->>'revision')::bigint <> 1 then
    raise exception 'ready file is not listed correctly: %', listed;
  end if;
  if public.get_item(main_id)->>'object_key' <> main_key then
    raise exception 'get_item does not return the object key';
  end if;

  -- 확정한 경로에 다시 만들기
  begin
    insert into storage.objects (bucket_id, name, owner_id, metadata)
    values ('inbox-files', main_key, '50000000-0000-4000-8000-00000000000a', '{"size": 99}');
    raise exception 'ready object was created again';
  exception when others then
    get stacked diagnostics state_code = returned_sqlstate;
    if state_code not in ('42501', '23505') then raise; end if;
  end;
  -- 확정한 객체 갱신(upsert 경로)
  update storage.objects set metadata = '{"size": 99}'
  where bucket_id = 'inbox-files' and name = main_key;
  get diagnostics changed = row_count;
  if changed <> 0 then
    raise exception 'ready object was overwritten';
  end if;
  if (select (metadata->>'size')::bigint from storage.objects where name = main_key) <> 11 then
    raise exception 'object metadata changed';
  end if;
end;
$$;
select pass('업로드 후 확정은 ready로 바꾸고 중복 호출은 같은 결과이며 확정 객체는 덮어쓸 수 없다');

-- 6. 소유자는 받기 허가가 있을 때만 읽고, 다른 계정은 읽지 못하며, 삭제 직후 소유자도 읽지 못한다. 삭제 표식은 객체 키를 남긴다.
do $$
declare
  main_id uuid;
  main_key text;
  err text;
begin
  select id, object_key into main_id, main_key from pr05_ids where label = 'main';
  -- PR-23: 소유자도 받기 허가(authorize_download) 없이는 읽지 못한다.
  if exists (select 1 from storage.objects where name = main_key) then
    raise exception 'owner can read without a download grant';
  end if;
  perform public.authorize_download(main_id);
  if not exists (select 1 from storage.objects where name = main_key) then
    raise exception 'owner cannot read the ready object';
  end if;

  perform set_config('request.jwt.claim.sub', '50000000-0000-4000-8000-00000000000b', true);
  if exists (select 1 from storage.objects where name = main_key) then
    raise exception 'another account can read the object';
  end if;
  perform set_config('request.jwt.claim.sub', '50000000-0000-4000-8000-00000000000a', true);

  perform public.delete_item(main_id);
  if exists (select 1 from storage.objects where name = main_key) then
    raise exception 'deleted file is still readable';
  end if;
  begin
    perform public.get_item(main_id);
    raise exception 'deleted file detail is readable';
  exception when others then
    get stacked diagnostics err = message_text;
    if err <> 'NOT_FOUND' then raise; end if;
  end;
  if public.finish_file(main_id)->>'state' <> 'deleted' then
    raise exception 'finish_file revived a deleted file';
  end if;

  reset role;
  if not exists (
    select 1 from public.items
    where id = main_id and state = 'deleted' and object_key = main_key and original_name is null
  ) then
    raise exception 'deleted marker lost its object key or kept its name';
  end if;
  -- 텍스트 행에 파일 열을 섞을 수 없다.
  begin
    insert into public.items (owner_id, request_id, request_hash, kind, state, body, title, ready_at, object_key)
    values ('50000000-0000-4000-8000-00000000000a', gen_random_uuid(), '\x00', 'text', 'ready', 'x', 'x', now(), 'k');
    raise exception 'text row accepted a file column';
  exception when check_violation then
    null;
  end;
end;
$$;
select pass('받기 허가가 있을 때만 소유자가 읽고, 다른 계정과 삭제 직후의 읽기를 거절하며 삭제 표식은 객체 키를 유지한다');

select * from finish();
rollback;
