-- pgTAP 테스트: `supabase test db` 로 실행한다. 실패한 검사는 예외로 중단되어 계획한 개수를 채우지 못한다.
-- 가상 사용자와 가상 객체 행만 쓰고 트랜잭션을 되돌린다. Storage 객체 제거는 storage.objects 행 삭제로 흉내 낸다.
begin;
create extension if not exists pgtap with schema extensions;
select plan(6);

-- Storage가 직접 DELETE를 막는 버전에서도 테스트 안에서는 행을 지울 수 있게 한다.
select set_config('storage.allow_delete_query', 'true', true);

insert into auth.users (id, email) values
  ('90000000-0000-4000-8000-00000000000a', 'pr08-a@example.test');

create temporary table pr08 (label text primary key, id uuid, object_key text) on commit drop;
grant all on pr08 to authenticated;

select set_config('request.jwt.claim.sub', '90000000-0000-4000-8000-00000000000a', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
set local role authenticated;

-- 가상 파일 네 개: 오래된 pending, 오래됐지만 업로드를 마친 pending, 최근 pending, 삭제할 ready.
do $$
declare
  r jsonb;
  v_label text;
begin
  foreach v_label in array array['old', 'racing', 'fresh', 'trash'] loop
    r := public.begin_file(gen_random_uuid(), null, v_label || '.bin', 3, null);
    insert into pr08 values (v_label, (r->>'id')::uuid, r->>'object_key');
  end loop;
  insert into storage.objects (bucket_id, name, owner_id, metadata)
  select 'inbox-files', object_key, '90000000-0000-4000-8000-00000000000a', '{"size": 3}'
  from pr08 where label in ('racing', 'trash');
  perform public.finish_file((select id from pr08 where label = 'trash'));
  perform public.delete_item((select id from pr08 where label = 'trash'));
end;
$$;

-- 1. 사용자 역할은 정리 함수를 실행할 수 없다.
do $$
begin
  begin
    perform public.cleanup_expire_pending();
    raise exception 'authenticated ran cleanup_expire_pending';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.cleanup_claim_deleted();
    raise exception 'authenticated ran cleanup_claim_deleted';
  exception when insufficient_privilege then null;
  end;
end;
$$;
select pass('사용자 역할은 정리 함수를 실행할 수 없다');

reset role;
update public.items set created_at = now() - interval '25 hours'
where id in (select id from pr08 where label in ('old', 'racing'));

-- 2. 만료는 24시간 지난 pending만 바꾸고, 만료된 행은 finish_file로 되살아나지 않는다.
--    (finish_file이 먼저 잠근 경우는 SKIP LOCKED로 건너뛴다. 동시 실행은 storage-integration에서 확인한다.)
do $$
declare
  expired integer;
begin
  set local role service_role;
  expired := public.cleanup_expire_pending();
  reset role;
  if expired <> 2 then raise exception 'expected 2 expired rows, got %', expired; end if;
  if (select state from public.items where id = (select id from pr08 where label = 'fresh')) <> 'pending' then
    raise exception 'fresh pending row expired';
  end if;
  if exists (select 1 from public.items where id in (select id from pr08 where label in ('old', 'racing'))
             and (state <> 'deleted' or original_name is not null or deleted_at is null)) then
    raise exception 'expired rows are not deleted markers';
  end if;
  set local role authenticated;
  if public.finish_file((select id from pr08 where label = 'racing'))->>'state' <> 'deleted' then
    raise exception 'finish_file revived an expired upload';
  end if;
  reset role;
end;
$$;
select pass('24시간 지난 pending만 만료하고 만료 뒤 확정은 deleted를 돌려준다');

-- 3. 선점은 삭제된 파일만 가져가고 임대 중에는 다시 가져가지 않는다.
do $$
declare
  claimed text[];
  again integer;
begin
  set local role service_role;
  select array_agg(object_key order by object_key) into claimed from public.cleanup_claim_deleted(50);
  select count(*) into again from public.cleanup_claim_deleted(50);
  reset role;
  if claimed is distinct from (select array_agg(object_key order by object_key) from pr08 where label in ('old', 'racing', 'trash')) then
    raise exception 'unexpected claim %', claimed;
  end if;
  if again <> 0 then raise exception 'leased rows were claimed again'; end if;
end;
$$;
select pass('삭제된 파일만 선점하고 임대 중에는 다시 선점하지 않는다');

-- 4. 객체가 아직 남은 키는 완료되지 않고, 임대가 끝나면 다시 선점된다(삭제 응답 유실 복구).
do $$
declare
  done integer;
  retry integer;
  trash_key text := (select object_key from pr08 where label = 'trash');
  racing_key text := (select object_key from pr08 where label = 'racing');
  old_key text := (select object_key from pr08 where label = 'old');
begin
  -- Storage가 trash만 지웠고 racing은 실패했다고 가정한다. old는 처음부터 객체가 없다.
  delete from storage.objects where bucket_id = 'inbox-files' and name = trash_key;
  set local role service_role;
  perform public.cleanup_fail(racing_key, 'storage backend unavailable');
  done := public.cleanup_complete(array[trash_key, racing_key, old_key]);
  reset role;
  if done <> 2 then raise exception 'expected 2 completed, got %', done; end if;
  if (select object_removed_at from public.items where object_key = racing_key) is not null
     or (select cleanup_error from public.items where object_key = racing_key) <> 'storage backend unavailable' then
    raise exception 'failed key was completed or lost its error';
  end if;

  update public.items set cleanup_next_at = now() - interval '1 second' where object_key = racing_key;
  set local role service_role;
  select count(*) into retry from public.cleanup_claim_deleted(50) c where c.object_key = racing_key and c.attempts = 2;
  reset role;
  if retry <> 1 then raise exception 'failed key was not claimed again after the lease'; end if;
  if (select cleanup_next_at from public.items where object_key = racing_key) < now() + interval '19 minutes' then
    raise exception 'retry interval did not grow';
  end if;
end;
$$;
select pass('사라진 객체만 완료로 기록하고 실패한 키는 남겨 간격을 늘려 다시 시도한다');

-- 5. 행이 없거나 정리가 끝난 행의 객체는 유예 시간이 지나면 고아로 찾고, 위치를 저장하며 훑는다.
do $$
declare
  first_page text[];
  second_page text[];
  orphan_name text := '90000000-0000-4000-8000-00000000000a/' || gen_random_uuid();
  young_name text := '90000000-0000-4000-8000-00000000000a/' || gen_random_uuid();
  all_found text[];
begin
  insert into storage.objects (bucket_id, name, owner_id, metadata, created_at) values
    ('inbox-files', orphan_name, '90000000-0000-4000-8000-00000000000a', '{"size": 1}', now() - interval '2 hours'),
    ('inbox-files', young_name, '90000000-0000-4000-8000-00000000000a', '{"size": 1}', now());
  -- 정리가 끝난 trash 경로에 객체가 다시 생긴 경우
  insert into storage.objects (bucket_id, name, owner_id, metadata, created_at)
  values ('inbox-files', (select object_key from pr08 where label = 'trash'), '90000000-0000-4000-8000-00000000000a', '{"size": 1}', now() - interval '2 hours');

  set local role service_role;
  -- 객체 네 개를 두 개씩 훑으면 두 쪽을 읽고, 세 번째 호출에서 끝을 확인해 처음으로 돌아간다.
  first_page := public.cleanup_scan_orphans(2);
  reset role;
  if (select position from private.cleanup_cursor where name = 'orphans') = '' then
    raise exception 'cursor was not saved after a full page';
  end if;
  set local role service_role;
  second_page := public.cleanup_scan_orphans(2);
  all_found := first_page || second_page || public.cleanup_scan_orphans(2);
  reset role;
  if not (orphan_name = any(all_found)) or not ((select object_key from pr08 where label = 'trash') = any(all_found)) then
    raise exception 'orphans not found: %', all_found;
  end if;
  if young_name = any(all_found) then raise exception 'object inside the grace period was reported'; end if;
  if (select object_key from pr08 where label = 'racing') = any(all_found) then
    raise exception 'object awaiting cleanup was reported as orphan';
  end if;
  if (select position from private.cleanup_cursor where name = 'orphans') <> '' then
    raise exception 'cursor did not wrap after the last page';
  end if;
end;
$$;
select pass('고아 객체는 유예 뒤 찾고 정리 대기 객체와 새 객체는 건드리지 않으며 위치를 저장한다');

-- 6. 7일 지난 삭제 표식은 정리가 끝난 파일과 텍스트만 지운다.
do $$
declare
  text_id uuid;
  purged integer;
begin
  set local role authenticated;
  text_id := (public.send_text(gen_random_uuid(), null, '가상 메모')->>'id')::uuid;
  perform public.delete_item(text_id);
  reset role;
  update public.items set deleted_at = now() - interval '8 days'
  where id = text_id or id in (select id from pr08 where label in ('trash', 'racing'));
  set local role service_role;
  purged := public.cleanup_purge_markers();
  reset role;
  if purged <> 2 then raise exception 'expected 2 purged, got %', purged; end if;
  if exists (select 1 from public.items where id = text_id or id = (select id from pr08 where label = 'trash')) then
    raise exception 'old markers remain';
  end if;
  if not exists (select 1 from public.items where id = (select id from pr08 where label = 'racing')) then
    raise exception 'marker with an unremoved object was purged';
  end if;
  if not exists (select 1 from public.items where id = (select id from pr08 where label = 'old')) then
    raise exception 'recent marker was purged';
  end if;
end;
$$;
select pass('7일 지난 표식 중 객체 정리가 끝난 것만 지운다');

select * from finish();
rollback;
